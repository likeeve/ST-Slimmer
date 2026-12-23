/**
 * 预设管家 (Preset Manager)
 * - 导入预设静默拦截查重：名称去版本号骨架 + 内部提示词条目 identifier/name 双重指纹识别
 * - 智能迁移向导：支持将旧预设的条目开关状态 (enabled) 与顺序覆盖到新预设，并挑选旧预设独有私货条目并入新预设后删掉旧预设
 * - 独立防误触多选批量删除小窗口
 */

import {
    apiPost,
    escapeHtml,
    getSTContext,
    notify,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
} from '../core/context.js';
import { analyzeRegexScriptRisk } from '../core/css-merge.js';
import { getSettings } from '../core/settings.js';
import {
    BUILTIN_PROMPT_IDS,
    evaluatePreparedPresetSimilarity,
    isSameResourceName,
    normalizeSkeletonName,
    preparePresetFingerprint,
} from '../core/similarity.js';
import { createCheckItem, openModal, renderMultiDeleteView } from '../core/ui-modal.js';

const OPENAI_MODULE = '../../../../../openai.js';
/** 酒馆对话补全预设下拉框 */
const PRESET_SELECT_ID = 'settings_preset_openai';
/** 酒馆 prompt_order 中的全局（默认人设）分组 id，优先级最高 */
const GLOBAL_PROMPT_ORDER_ID = 100001;

function parsePresetObj(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch { return null; }
    }
    return typeof raw === 'object' ? raw : null;
}

function getPresetSelectEl() {
    if (typeof document === 'undefined') return null;
    const sel = document.getElementById(PRESET_SELECT_ID);
    return sel instanceof HTMLSelectElement ? sel : null;
}

/**
 * 读取当前酒馆所有对话补全 (Chat Completion / OpenAI 兼容格式) 预设清单与数据
 * 兼容内存 openai.js 模块与 /api/settings/get 返回的 JSON 字符串数组格式
 */
export async function fetchAllChatCompletionPresets() {
    const oaiMod = await safeImport(OPENAI_MODULE);
    const ctx = getSTContext();
    let activeName = '';
    const list = [];

    const sel = getPresetSelectEl();
    if (sel) {
        activeName = sel.options[sel.selectedIndex]?.textContent?.trim() || '';
    }
    if (!activeName) {
        try { activeName = ctx?.getPresetManager?.('openai')?.getSelectedPresetName?.() || ''; } catch {}
    }
    if (!activeName && typeof oaiMod?.oai_settings?.preset_settings_openai === 'string') {
        activeName = oaiMod.oai_settings.preset_settings_openai;
    }

    const seen = new Set();
    const collectFromNamesAndArray = (namesObj, arr) => {
        if (!namesObj || !Array.isArray(arr)) return;
        const pushOne = (name, raw) => {
            const parsed = parsePresetObj(raw);
            const n = String(name ?? '');
            if (!n || !parsed || seen.has(n)) return;
            seen.add(n);
            list.push({ name: n, data: parsed });
        };
        if (Array.isArray(namesObj)) {
            namesObj.forEach((n, idx) => pushOne(n, arr[idx]));
        } else if (typeof namesObj === 'object') {
            for (const [name, idx] of Object.entries(namesObj)) pushOne(name, arr[idx]);
        }
    };

    if (oaiMod?.openai_settings && oaiMod?.openai_setting_names) {
        collectFromNamesAndArray(oaiMod.openai_setting_names, oaiMod.openai_settings);
    }

    if (!list.length) {
        try {
            const s = await apiPost('/api/settings/get', {});
            collectFromNamesAndArray(s?.openai_setting_names || {}, s?.openai_settings || []);
            if (!activeName) {
                // /api/settings/get 返回的 settings 字段是 JSON 字符串，需要先解析
                const stSettings = parsePresetObj(s?.settings);
                const savedName = stSettings?.oai_settings?.preset_settings_openai ?? stSettings?.preset_settings_openai;
                if (savedName) activeName = String(savedName);
            }
        } catch {}
    }

    return { list, activeName };
}

/**
 * 将保存/删除结果同步到酒馆内存中的预设表与下拉框（不切换当前选中预设），
 * 否则酒馆界面要刷新页面后才能看到变化，且本插件重新读取时会读到已删除的预设
 */
async function syncPresetMemory(name, presetData) {
    const oaiMod = await safeImport(OPENAI_MODULE);
    const names = oaiMod?.openai_setting_names;
    const arr = oaiMod?.openai_settings;
    const sel = getPresetSelectEl();
    if (!names || typeof names !== 'object' || Array.isArray(names) || !Array.isArray(arr)) return;

    if (presetData === null) {
        delete names[name];
        if (sel) {
            for (const opt of [...sel.options]) {
                if (opt.textContent?.trim() === name && !opt.selected) opt.remove();
            }
        }
        return;
    }

    if (Object.prototype.hasOwnProperty.call(names, name) && Number.isInteger(names[name])) {
        arr[names[name]] = presetData;
        // 若改的是当前正在使用的预设，同步其扩展字段（如预设绑定正则 regex_scripts）到实时设置，
        // 否则酒馆下次保存设置/更新预设时会把已删除的绑定正则写回去
        const live = oaiMod?.oai_settings;
        if (live && live.preset_settings_openai === name && presetData?.extensions && typeof presetData.extensions === 'object') {
            live.extensions = structuredClone(presetData.extensions);
            getSTContext()?.saveSettingsDebounced?.();
        }
        return;
    }
    const idx = arr.length;
    arr.push(presetData);
    names[name] = idx;
    if (sel && ![...sel.options].some(o => o.textContent?.trim() === name)) {
        const usesNameAsValue = [...sel.options].some(o => o.value && o.value === o.textContent?.trim() && !/^\d+$/.test(o.value));
        const opt = document.createElement('option');
        opt.value = usesNameAsValue ? name : String(idx);
        opt.textContent = name;
        sel.appendChild(opt);
    }
}

/**
 * 若刚覆盖或被删旧替新的正是当前正在使用的预设，自动切换到新预设并通知酒馆刷新内存配置
 */
function activatePresetInSelectIfNeeded(targetName, deletedOldName = '') {
    const sel = getPresetSelectEl();
    if (!sel) return false;
    const newOpt = [...sel.options].find(o => o.textContent?.trim() === targetName);
    if (!newOpt) return false;

    sel.value = newOpt.value;
    newOpt.selected = true;
    if (deletedOldName && !isSameResourceName(deletedOldName, targetName)) {
        for (const opt of [...sel.options]) {
            if (opt.textContent?.trim() === deletedOldName) opt.remove();
        }
    }
    const $ = globalThis.jQuery;
    if (typeof $ === 'function') $(sel).trigger('change');
    else sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
}

export async function saveChatCompletionPreset(name, presetData) {
    const res = await apiPost('/api/presets/save', {
        apiId: 'openai',
        name,
        preset: presetData,
    });
    // 后端会对文件名做净化，以返回的实际名称为准
    const savedName = typeof res?.name === 'string' && res.name ? res.name : name;
    try { await syncPresetMemory(savedName, presetData); } catch {}
    return savedName;
}

export async function deleteChatCompletionPreset(name) {
    await apiPost('/api/presets/delete', {
        apiId: 'openai',
        name,
    });
    try { await syncPresetMemory(name, null); } catch {}
}

/**
 * 提取预设中每个条目的开关状态映射表
 */
function extractPromptSwitchMap(preset) {
    const byId = new Map();
    const byName = new Map();
    if (!preset || typeof preset !== 'object') return { byId, byName };

    const prompts = Array.isArray(preset.prompts) ? preset.prompts : [];
    const idToName = new Map();
    for (const p of prompts) {
        if (!p) continue;
        const skel = normalizeSkeletonName(p.name || '');
        if (p.identifier && skel) idToName.set(p.identifier, skel);
        if (typeof p.enabled === 'boolean') {
            if (p.identifier) byId.set(p.identifier, p.enabled);
            if (skel) byName.set(skel, p.enabled);
        }
    }

    if (Array.isArray(preset.prompt_order)) {
        // 全局分组 (100001) 排在最后以最高优先级覆盖
        const isGlobal = (g) => Number(g?.character_id) === GLOBAL_PROMPT_ORDER_ID;
        const groups = [...preset.prompt_order].sort((a, b) => Number(isGlobal(a)) - Number(isGlobal(b)));
        for (const grp of groups) {
            if (!Array.isArray(grp?.order)) continue;
            for (const item of grp.order) {
                if (!item?.identifier || typeof item.enabled !== 'boolean') continue;
                byId.set(item.identifier, item.enabled);
                const skel = idToName.get(item.identifier);
                if (skel) byName.set(skel, item.enabled);
            }
        }
    }

    return { byId, byName };
}

/** 旧预设条目在「迁移勾选」中使用的唯一键 */
function getPromptCarryKey(prompt) {
    return String(prompt?.identifier || prompt?.name || '');
}

export function findUniqueOldPresetPrompts(newPreset, oldPreset) {
    const newPrompts = Array.isArray(newPreset?.prompts) ? newPreset.prompts : [];
    const oldPrompts = Array.isArray(oldPreset?.prompts) ? oldPreset.prompts : [];

    const newIds = new Set();
    const newNames = new Set();
    for (const np of newPrompts) {
        if (!np) continue;
        if (np.identifier) newIds.add(np.identifier);
        const sk = normalizeSkeletonName(np.name || '');
        if (sk) newNames.add(sk);
    }

    const oldSwitches = extractPromptSwitchMap(oldPreset);

    return oldPrompts.filter((op) => {
        if (!op || BUILTIN_PROMPT_IDS.has(op.identifier) || op.marker === true) return false;
        if (op.identifier && newIds.has(op.identifier)) return false;
        const sk = normalizeSkeletonName(op.name || '');
        if (sk && newNames.has(sk)) return false;
        return Boolean(op.name || op.content);
    }).map(op => ({
        prompt: op,
        wasEnabled: oldSwitches.byId.get(op.identifier) ?? (op.enabled !== false),
    }));
}

/**
 * 找出新旧预设中同名/同ID但提示词正文内容发生变化的条目（供用户勾选保留旧版手改内容）
 */
export function findModifiedMatchingPrompts(newPreset, oldPreset) {
    const newPrompts = Array.isArray(newPreset?.prompts) ? newPreset.prompts : [];
    const oldPrompts = Array.isArray(oldPreset?.prompts) ? oldPreset.prompts : [];
    const oldById = new Map();
    const oldBySkel = new Map();
    for (const op of oldPrompts) {
        if (!op || op.marker === true) continue;
        if (op.identifier) oldById.set(op.identifier, op);
        const sk = normalizeSkeletonName(op.name || '');
        if (sk && !oldBySkel.has(sk)) oldBySkel.set(sk, op);
    }

    const diffs = [];
    for (const np of newPrompts) {
        if (!np || np.marker === true) continue;
        const sk = normalizeSkeletonName(np.name || '');
        const matched = (np.identifier && oldById.get(np.identifier)) || (sk && oldBySkel.get(sk));
        if (!matched) continue;
        const newText = String(np.content || '').trim();
        const oldText = String(matched.content || '').trim();
        if (newText !== oldText && (newText || oldText)) {
            diffs.push({ key: getPromptCarryKey(np), newPrompt: np, oldPrompt: matched });
        }
    }
    return diffs;
}

export function mergePresetData(newPreset, oldPreset, {
    direction = 'new_base', // 'new_base' | 'old_base'
    inheritSwitchState = true,
    keepSamplingParams = false,
    carryPromptIds = new Set(),
    keepOldContentIds = new Set(),
    carryNewPromptIds = new Set(),
    disableRiskyRegexes = false,
} = {}) {
    if (direction === 'old_base') {
        const baseOld = structuredClone(oldPreset);
        if (!Array.isArray(baseOld.prompts)) baseOld.prompts = [];
        if (carryNewPromptIds && carryNewPromptIds.size > 0) {
            const existingIds = new Set(baseOld.prompts.map(p => p?.identifier).filter(Boolean));
            const uniqueNews = findUniqueOldPresetPrompts(baseOld, newPreset);
            for (const { prompt, wasEnabled } of uniqueNews) {
                if (!carryNewPromptIds.has(getPromptCarryKey(prompt))) continue;
                const copy = structuredClone(prompt);
                if (!copy.identifier || existingIds.has(copy.identifier)) {
                    copy.identifier = `sts_added_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                }
                existingIds.add(copy.identifier);
                baseOld.prompts.push(copy);
                if (Array.isArray(baseOld.prompt_order)) {
                    for (const grp of baseOld.prompt_order) {
                        if (Array.isArray(grp?.order) && !grp.order.some(o => o?.identifier === copy.identifier)) {
                            grp.order.push({ identifier: copy.identifier, enabled: wasEnabled });
                        }
                    }
                }
            }
        }
        return baseOld;
    }

    const merged = structuredClone(newPreset);
    if (!Array.isArray(merged.prompts)) merged.prompts = [];

    const oldSwitches = extractPromptSwitchMap(oldPreset);
    const lookupSwitch = (identifier, skel) => {
        if (identifier && oldSwitches.byId.has(identifier)) return oldSwitches.byId.get(identifier);
        if (skel && oldSwitches.byName.has(skel)) return oldSwitches.byName.get(skel);
        return undefined;
    };

    if (inheritSwitchState) {
        const newIdToSkel = new Map();
        for (const np of merged.prompts) {
            if (!np) continue;
            const sk = normalizeSkeletonName(np.name || '');
            if (np.identifier && sk) newIdToSkel.set(np.identifier, sk);
            const matchedSwitch = lookupSwitch(np.identifier, sk);
            if (typeof matchedSwitch === 'boolean' && typeof np.enabled === 'boolean') {
                np.enabled = matchedSwitch;
            }
        }

        if (Array.isArray(merged.prompt_order)) {
            for (const grp of merged.prompt_order) {
                if (!Array.isArray(grp?.order)) continue;
                for (const item of grp.order) {
                    if (!item?.identifier) continue;
                    const matchedSwitch = lookupSwitch(item.identifier, newIdToSkel.get(item.identifier));
                    if (typeof matchedSwitch === 'boolean') {
                        item.enabled = matchedSwitch;
                    }
                }
            }
        }
    }

    if (keepOldContentIds && keepOldContentIds.size > 0) {
        const oldById = new Map();
        const oldBySkel = new Map();
        for (const op of (Array.isArray(oldPreset?.prompts) ? oldPreset.prompts : [])) {
            if (!op) continue;
            if (op.identifier) oldById.set(op.identifier, op);
            const sk = normalizeSkeletonName(op.name || '');
            if (sk && !oldBySkel.has(sk)) oldBySkel.set(sk, op);
        }
        for (const np of merged.prompts) {
            if (!np || !keepOldContentIds.has(getPromptCarryKey(np))) continue;
            const sk = normalizeSkeletonName(np.name || '');
            const matched = (np.identifier && oldById.get(np.identifier)) || (sk && oldBySkel.get(sk));
            if (matched && matched.content !== undefined) {
                np.content = matched.content;
            }
        }
    }

    if (carryPromptIds && carryPromptIds.size > 0) {
        const existingIds = new Set(merged.prompts.map(p => p?.identifier).filter(Boolean));
        const uniques = findUniqueOldPresetPrompts(merged, oldPreset);
        for (const { prompt, wasEnabled } of uniques) {
            if (!carryPromptIds.has(getPromptCarryKey(prompt))) continue;
            const copy = structuredClone(prompt);
            if (!copy.identifier || existingIds.has(copy.identifier)) {
                copy.identifier = `sts_migrated_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            }
            existingIds.add(copy.identifier);
            merged.prompts.push(copy);

            if (Array.isArray(merged.prompt_order)) {
                for (const grp of merged.prompt_order) {
                    if (Array.isArray(grp?.order) && !grp.order.some(o => o?.identifier === copy.identifier)) {
                        grp.order.push({ identifier: copy.identifier, enabled: wasEnabled });
                    }
                }
            }
        }
    }

    if (keepSamplingParams && oldPreset) {
        for (const paramKey of ['temperature', 'openai_max_tokens', 'openai_max_context', 'top_p', 'top_k']) {
            if (oldPreset[paramKey] !== undefined) {
                merged[paramKey] = oldPreset[paramKey];
            }
        }
    }

    if (disableRiskyRegexes && Array.isArray(merged?.extensions?.regex_scripts)) {
        for (const s of merged.extensions.regex_scripts) {
            if (!s || s.disabled) continue;
            const risk = analyzeRegexScriptRisk(s, { runMicroBench: false });
            if (risk.level === 'broken' || risk.level === 'warn') {
                s.disabled = true;
            }
        }
    }

    return merged;
}

/**
 * 原地渲染预设多选删除视图
 */
export async function renderPresetCleanupView(bodyEl, footerEl, { onClose } = {}) {
    const placeholder = document.createElement('div');
    placeholder.className = 'sts-view-stage sts-empty';
    placeholder.textContent = '正在读取预设列表…';
    bodyEl.replaceChildren(placeholder);
    footerEl.replaceChildren();

    let list;
    let activeName;
    try {
        ({ list, activeName } = await fetchAllChatCompletionPresets());
    } catch (err) {
        console.error('[ST-Slimmer] 读取预设列表失败:', err);
        if (placeholder.isConnected) placeholder.textContent = `读取预设列表失败：${err?.message || err}`;
        return;
    }
    // 读取期间用户已切换到其他视图或关闭弹窗：放弃渲染
    if (!placeholder.isConnected) return;

    const items = list.map((p) => {
        const isDefault = p.name === 'Default';
        const isActive = p.name === activeName;
        const d = p.data || {};
        const prompts = Array.isArray(d.prompts) ? d.prompts.filter(pr => pr && !pr.marker) : [];
        const switches = extractPromptSwitchMap(d);
        let enabledCount = 0;
        for (const pr of prompts) {
            const sw = switches.byId.get(pr.identifier);
            if (sw !== undefined ? sw : pr.enabled !== false) enabledCount++;
        }
        const boundRegexCount = Array.isArray(d?.extensions?.regex_scripts) ? d.extensions.regex_scripts.length : 0;

        const badges = [];
        if (isDefault) badges.push({ text: '默认', type: '' });
        if (isActive) badges.push({ text: '使用中', type: 'em' });
        if (prompts.length) badges.push({ text: `${prompts.length} 条目 (开 ${enabledCount})`, type: '' });
        if (boundRegexCount) badges.push({ text: `绑定正则 ${boundRegexCount}`, type: 'good' });

        const tempVal = d.temperature ?? d.temp ?? '-';
        const maxCtxVal = d.openai_max_context ?? d.max_context ?? '-';
        const maxTokVal = d.openai_max_tokens ?? d.max_tokens ?? '-';

        return {
            id: p.name,
            name: p.name,
            sub: `温度: ${tempVal} ｜ 最大上下文: ${maxCtxVal} ｜ 最大回复: ${maxTokVal}`,
            badges,
            inUse: isActive,
            systemLocked: isDefault,
        };
    });

    const threshold = Number(getSettings().similarityThreshold) || 0.55;
    const similarPairs = [];
    const nonDefault = list.filter(p => p.name && p.name !== 'Default');
    const preparedFps = nonDefault.map(p => preparePresetFingerprint(p.data, p.name));
    for (let i = 0; i < nonDefault.length; i++) {
        for (let j = i + 1; j < nonDefault.length; j++) {
            const sim = evaluatePreparedPresetSimilarity(preparedFps[j], preparedFps[i]);
            if (sim.score >= threshold) {
                similarPairs.push({
                    newName: nonDefault[j].name,
                    newPreset: nonDefault[j].data,
                    name: nonDefault[i].name,
                    data: nonDefault[i].data,
                    sim,
                });
            }
        }
    }
    similarPairs.sort((a, b) => b.sim.score - a.sim.score);

    let extraHeaderActions = null;
    if (similarPairs.length > 0) {
        extraHeaderActions = document.createElement('div');
        extraHeaderActions.className = 'sts-row';
        extraHeaderActions.style.cssText = 'justify-content:space-between;margin-bottom:8px;';
        const tipSpan = document.createElement('span');
        tipSpan.className = 'sts-hint';
        tipSpan.textContent = `检测到 ${similarPairs.length} 组同源/多版本预设`;
        const mergePairBtn = document.createElement('button');
        mergePairBtn.type = 'button';
        mergePairBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        mergePairBtn.innerHTML = `<i class="fa-solid fa-layer-group"></i><span>合并同源预设 (${similarPairs.length})</span>`;
        mergePairBtn.onclick = safeAsync(async () => {
            const decision = await openPresetSimilarityModal({
                newName: similarPairs[0].newName,
                newPreset: similarPairs[0].newPreset,
                candidates: similarPairs,
                isImport: false,
            });
            if (decision.action === 'coexist') return;
            await applyPresetMergeDecision(decision, activeName);
            await renderPresetCleanupView(bodyEl, footerEl, { onClose });
        }, '同源预设合并失败');
        extraHeaderActions.append(tipSpan, mergePairBtn);
    }

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 个对话补全预设，当前激活的已锁定。`,
        extraHeaderActions,
        items,
        onClose,
        onReload: () => renderPresetCleanupView(bodyEl, footerEl, { onClose }),
        onDelete: async (selectedNames) => {
            let deleted = 0;
            for (const name of selectedNames) {
                try {
                    await deleteChatCompletionPreset(name);
                    deleted++;
                } catch (err) {
                    console.error(`[ST-Slimmer] 删除预设 ${name} 失败:`, err);
                }
            }
            const failCount = selectedNames.length - deleted;
            if (failCount > 0) notify('warning', `已清理 ${deleted} 个预设，${failCount} 个删除失败（详见控制台）`);
            else notify('success', `已清理 ${deleted} 个预设`);
        },
    });
}

export async function openPresetCleanupModal() {
    const { body, footer, close } = openModal({ id: 'sts-modal-presets', title: '<i class="fa-solid fa-sliders"></i><span>预设批量管理</span>', size: 'wide' });
    await renderPresetCleanupView(body, footer, { onClose: close });
}

function countRiskyPresetRegexes(presetObj) {
    const scripts = presetObj?.extensions?.regex_scripts;
    if (!Array.isArray(scripts)) return 0;
    let cnt = 0;
    for (const s of scripts) {
        if (!s || s.disabled) continue;
        const risk = analyzeRegexScriptRisk(s, { runMicroBench: false });
        if (risk.level === 'broken' || risk.level === 'warn') cnt++;
    }
    return cnt;
}

function openPresetSimilarityModal({ newName, newPreset, candidates, isImport = true }) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        let chosenIdx = 0;
        let swapped = false;
        let direction = 'new_base'; // 'new_base' | 'old_base'
        let inheritSwitch = true;
        let keepParams = false;
        let disableRiskyRegex = true;
        const carryIds = new Set();
        const keepOldContentIds = new Set();
        const carryNewIds = new Set();
        let newIdsSeeded = false;
        const resetSelections = () => {
            carryIds.clear();
            keepOldContentIds.clear();
            carryNewIds.clear();
            newIdsSeeded = false;
        };

        const { body, footer, close } = openModal({
            id: 'sts-modal-preset-merge',
            title: '<i class="fa-solid fa-layer-group"></i><span>同源预设合并</span>',
            size: 'wide',
            onClose: () => finish({ action: 'coexist' }),
        });

        const render = () => {
            body.replaceChildren();
            footer.replaceChildren();

            const cand = candidates[chosenIdx] || candidates[0];
            const rawNewName = cand.newName || newName;
            const rawNewData = cand.newPreset || newPreset;
            const effNewName = swapped ? cand.name : rawNewName;
            const effNewData = swapped ? cand.data : rawNewData;
            const effOldName = swapped ? rawNewName : cand.name;
            const effOldData = swapped ? rawNewData : cand.data;

            const uniqueOlds = findUniqueOldPresetPrompts(effNewData, effOldData);
            const uniqueNews = findUniqueOldPresetPrompts(effOldData, effNewData);
            const modifiedMatches = findModifiedMatchingPrompts(effNewData, effOldData);
            const riskyRegexCount = countRiskyPresetRegexes(effNewData);
            if (!newIdsSeeded) {
                newIdsSeeded = true;
                for (const u of uniqueNews) carryNewIds.add(getPromptCarryKey(u.prompt));
            }

            const matchCard = document.createElement('div');
            matchCard.className = 'sts-card';
            if (candidates.length > 1 || isImport) {
                const sel = document.createElement('select');
                sel.className = 'sts-select';
                sel.style.cssText = 'width:100%;margin-bottom:6px;';
                candidates.forEach((c, idx) => {
                    const o = document.createElement('option');
                    o.value = String(idx);
                    const label = c.newName ? `${c.newName} ⇄ ${c.name}` : c.name;
                    o.textContent = `${label}（${c.sim.reason}）`;
                    if (idx === chosenIdx) o.selected = true;
                    sel.appendChild(o);
                });
                sel.onchange = () => {
                    chosenIdx = Number(sel.value) || 0;
                    swapped = false;
                    resetSelections();
                    render();
                };
                matchCard.appendChild(sel);
            }

            const roleRow = document.createElement('div');
            roleRow.className = 'sts-row';
            roleRow.style.justifyContent = 'space-between';
            roleRow.innerHTML = `
                <div style="font-size:13px;">
                    <strong>新版</strong>：${escapeHtml(effNewName)} &nbsp;｜&nbsp;
                    <strong>旧版</strong>：${escapeHtml(effOldName)}
                </div>
            `;
            if (!isImport) {
                const swapBtn = document.createElement('button');
                swapBtn.type = 'button';
                swapBtn.className = 'sts-btn sts-btn-sm';
                swapBtn.textContent = '⇄ 互换新旧';
                swapBtn.onclick = () => { swapped = !swapped; resetSelections(); render(); };
                roleRow.appendChild(swapBtn);
            }
            matchCard.appendChild(roleRow);
            body.appendChild(matchCard);

            const dirTabs = document.createElement('div');
            dirTabs.className = 'sts-tabs';
            for (const [val, label] of [
                ['new_base', '以新为主（删旧）'],
                ['old_base', '以旧为主（删新）'],
            ]) {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = `sts-tab ${direction === val ? 'active' : ''}`;
                b.textContent = label;
                b.onclick = () => { direction = val; render(); };
                dirTabs.appendChild(b);
            }
            body.appendChild(dirTabs);

            const migCard = document.createElement('div');
            migCard.className = 'sts-card';

            if (direction === 'new_base') {
                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                migCard.appendChild(checkGrid);

                const swRow = createCheckItem('继承旧条目开关状态', inheritSwitch);
                swRow.cb.onchange = () => { inheritSwitch = swRow.cb.checked; };
                checkGrid.appendChild(swRow.lbl);

                const paramRow = createCheckItem('保留旧温度与上下文参数', keepParams);
                paramRow.cb.onchange = () => { keepParams = paramRow.cb.checked; };
                checkGrid.appendChild(paramRow.lbl);

                // 导入融合：新预设含损坏或高危回溯绑定正则时直接同窗提醒处置，避免导完二次弹窗
                if (riskyRegexCount > 0) {
                    const rxRow = createCheckItem(`禁用异常/高危正则 (${riskyRegexCount})`, disableRiskyRegex);
                    rxRow.lbl.style.color = 'var(--sts-warn)';
                    rxRow.cb.onchange = () => { disableRiskyRegex = rxRow.cb.checked; };
                    checkGrid.appendChild(rxRow.lbl);
                }

                if (uniqueOlds.length > 0) {
                    const uHead = document.createElement('div');
                    uHead.className = 'sts-section-title';
                    uHead.style.marginTop = '8px';
                    uHead.textContent = `旧版独有条目 (${uniqueOlds.length})`;
                    migCard.appendChild(uHead);

                    const uList = document.createElement('div');
                    uList.className = 'sts-list';
                    uList.style.maxHeight = '145px';
                    for (const { prompt, wasEnabled } of uniqueOlds) {
                        const key = getPromptCarryKey(prompt);
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = carryIds.has(key);
                        cb.onchange = () => {
                            if (cb.checked) carryIds.add(key);
                            else carryIds.delete(key);
                        };
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        const snippet = String(prompt.content || '').replace(/\s+/g, ' ').slice(0, 65);
                        main.innerHTML = `
                            <div class="sts-list-title">
                                <span>${escapeHtml(prompt.name || prompt.identifier)}</span>
                                <span class="sts-badge ${wasEnabled ? 'sts-badge-good' : ''}">${wasEnabled ? '原开' : '原关'}</span>
                            </div>
                            <div class="sts-list-sub">${escapeHtml(snippet || '(空)')}</div>
                        `;
                        r.append(cb, main);
                        uList.appendChild(r);
                    }
                    migCard.appendChild(uList);
                }

                if (modifiedMatches.length > 0) {
                    const modFold = document.createElement('details');
                    modFold.style.marginTop = '8px';
                    modFold.innerHTML = `<summary class="sts-hint">正文差异（${modifiedMatches.length} 条，勾选保留旧版）</summary>`;
                    const mList = document.createElement('div');
                    mList.className = 'sts-list';
                    mList.style.cssText = 'margin-top:6px;max-height:140px;';
                    for (const m of modifiedMatches) {
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = keepOldContentIds.has(m.key);
                        cb.onchange = () => {
                            if (cb.checked) keepOldContentIds.add(m.key);
                            else keepOldContentIds.delete(m.key);
                        };
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        main.innerHTML = `<div class="sts-list-title"><span>${escapeHtml(m.oldPrompt.name || m.key)}</span></div>`;
                        r.append(cb, main);
                        mList.appendChild(r);
                    }
                    modFold.appendChild(mList);
                    migCard.appendChild(modFold);
                }
            } else {
                const hint = document.createElement('div');
                hint.className = 'sts-hint';
                hint.textContent = '保留旧预设全部改动，仅并入勾选新增项。';
                migCard.appendChild(hint);

                if (uniqueNews.length > 0) {
                    const nHead = document.createElement('div');
                    nHead.className = 'sts-section-title';
                    nHead.style.marginTop = '8px';
                    nHead.textContent = `新版新增条目 (${uniqueNews.length})`;
                    migCard.appendChild(nHead);

                    const nList = document.createElement('div');
                    nList.className = 'sts-list';
                    nList.style.maxHeight = '160px';
                    for (const { prompt, wasEnabled } of uniqueNews) {
                        const key = getPromptCarryKey(prompt);
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = carryNewIds.has(key);
                        cb.onchange = () => {
                            if (cb.checked) carryNewIds.add(key);
                            else carryNewIds.delete(key);
                        };
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        const snippet = String(prompt.content || '').replace(/\s+/g, ' ').slice(0, 65);
                        main.innerHTML = `
                            <div class="sts-list-title">
                                <span>${escapeHtml(prompt.name || prompt.identifier)}</span>
                                <span class="sts-badge ${wasEnabled ? 'sts-badge-good' : ''}">${wasEnabled ? '开' : '关'}</span>
                            </div>
                            <div class="sts-list-sub">${escapeHtml(snippet || '(空)')}</div>
                        `;
                        r.append(cb, main);
                        nList.appendChild(r);
                    }
                    migCard.appendChild(nList);
                } else {
                    const noNew = document.createElement('div');
                    noNew.className = 'sts-hint';
                    noNew.style.marginTop = '6px';
                    noNew.textContent = '无新增条目，将直接保留旧版并删新。';
                    migCard.appendChild(noNew);
                }
            }
            body.appendChild(migCard);

            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const coexistBtn = document.createElement('button');
            coexistBtn.type = 'button';
            coexistBtn.className = 'sts-btn';
            coexistBtn.textContent = isImport ? '共存导入' : '取消';
            coexistBtn.onclick = () => { finish({ action: 'coexist' }); close(); };

            if (direction === 'new_base') {
                const directReplaceBtn = document.createElement('button');
                directReplaceBtn.type = 'button';
                directReplaceBtn.className = 'sts-btn sts-btn-danger';
                directReplaceBtn.textContent = '纯新版删旧';
                directReplaceBtn.onclick = () => {
                    finish({
                        action: 'replace_only',
                        newName: effNewName,
                        newData: effNewData,
                        oldName: effOldName,
                        disableRiskyRegexes: riskyRegexCount > 0 && disableRiskyRegex,
                    });
                    close();
                };
                actions.append(coexistBtn, directReplaceBtn);
            } else {
                actions.appendChild(coexistBtn);
            }

            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-primary';
            mergeBtn.textContent = direction === 'new_base' ? '合并至新版并删旧' : '并入旧版并删新';
            mergeBtn.onclick = () => {
                finish({
                    action: 'merge_and_delete',
                    direction,
                    newName: effNewName,
                    newData: effNewData,
                    oldName: effOldName,
                    oldData: effOldData,
                    inheritSwitchState: inheritSwitch,
                    keepSamplingParams: keepParams,
                    carryPromptIds: carryIds,
                    keepOldContentIds,
                    carryNewPromptIds: carryNewIds,
                    disableRiskyRegexes: riskyRegexCount > 0 && disableRiskyRegex,
                });
                close();
            };

            actions.appendChild(mergeBtn);
            footer.appendChild(actions);
        };

        render();
    });
}

async function applyPresetMergeDecision(decision, activeName, { isImport = false } = {}) {
    const isOldBase = decision.direction === 'old_base';
    const targetSaveName = isOldBase ? decision.oldName : decision.newName;
    const redundantDeleteName = isOldBase ? decision.newName : decision.oldName;

    let finalPreset;
    if (decision.action === 'replace_only') {
        finalPreset = mergePresetData(decision.newData, null, {
            inheritSwitchState: false,
            disableRiskyRegexes: decision.disableRiskyRegexes,
        });
    } else {
        finalPreset = mergePresetData(decision.newData, decision.oldData, {
            direction: decision.direction || 'new_base',
            inheritSwitchState: decision.inheritSwitchState,
            keepSamplingParams: decision.keepSamplingParams,
            carryPromptIds: decision.carryPromptIds,
            keepOldContentIds: decision.keepOldContentIds,
            carryNewPromptIds: decision.carryNewPromptIds,
            disableRiskyRegexes: decision.disableRiskyRegexes,
        });
    }

    const savedName = await saveChatCompletionPreset(targetSaveName, finalPreset);
    const sameFile = isSameResourceName(redundantDeleteName, savedName) || isSameResourceName(redundantDeleteName, targetSaveName);
    const shouldDeleteRedundant = !sameFile && !(isImport && isOldBase);
    const wasActive = Boolean(activeName) && (
        isSameResourceName(redundantDeleteName, activeName) || isSameResourceName(savedName, activeName)
    );

    if (shouldDeleteRedundant) {
        await deleteChatCompletionPreset(redundantDeleteName);
    }
    if (wasActive) {
        activatePresetInSelectIfNeeded(savedName, shouldDeleteRedundant ? redundantDeleteName : '');
    }
    notify('success', `已更新预设「${savedName}」${shouldDeleteRedundant ? `并清理「${redundantDeleteName}」` : ''}`);
}

async function scanPresetImportCandidates(file, settings) {
    let newPreset;
    try {
        newPreset = JSON.parse(await file.text());
    } catch {
        return null;
    }
    if (!newPreset || typeof newPreset !== 'object' || !Array.isArray(newPreset.prompts)) {
        return null;
    }

    // 与酒馆原生导入保持一致：去掉最后一个扩展名作为预设名
    const newName = file.name.replace(/\.[^/.]+$/, '').trim();
    if (!newName) return null;

    const { list, activeName } = await fetchAllChatCompletionPresets();
    const threshold = Number(settings.similarityThreshold) || 0.55;
    const fpNew = preparePresetFingerprint(newPreset, newName);
    const candidates = [];
    for (const oldItem of list) {
        if (oldItem.name === 'Default') continue;
        const sim = evaluatePreparedPresetSimilarity(fpNew, preparePresetFingerprint(oldItem.data, oldItem.name));
        if (sim.isExactName || sim.score >= threshold) {
            candidates.push({ ...oldItem, sim });
        }
    }
    candidates.sort((a, b) => b.sim.score - a.sim.score || a.name.localeCompare(b.name));
    return { newName, newPreset, candidates, activeName };
}

export async function processPresetImport(input, file) {
    const settings = getSettings();
    let regexMod = null;
    try {
        regexMod = await import('./regex-theme-manager.js');
        regexMod.setPresetImportInProgress?.(true);
    } catch {}

    try {
        let plan = null;
        try {
            plan = await scanPresetImportCandidates(file, settings);
        } catch (err) {
            console.warn('[ST-Slimmer] 预设导入查重失败，已放行原生导入:', err);
        }
        if (!plan || !plan.candidates.length) {
            resumeNativeFileInput(input);
            return;
        }

        const { newName, newPreset, candidates, activeName } = plan;
        const decision = await openPresetSimilarityModal({ newName, newPreset, candidates, isImport: true });
        if (decision.action === 'coexist') {
            resumeNativeFileInput(input);
            return;
        }

        input.value = '';
        await applyPresetMergeDecision(decision, activeName, { isImport: true });
        await regexMod?.markCurrentRegexStateScanned?.();
    } finally {
        regexMod?.setPresetImportInProgress?.(false);
    }
}
