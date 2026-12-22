/**
 * 预设管家 (Preset Manager)
 * - 导入预设静默拦截查重：名称去版本号骨架 + 内部提示词条目 identifier/name 双重指纹识别
 * - 智能迁移向导：支持将旧预设的条目开关状态 (enabled) 与顺序覆盖到新预设，并挑选旧预设独有私货条目并入新预设后删掉旧预设
 * - 独立防误触多选批量删除小窗口
 */

import {
    apiPost,
    bindFileInputInterceptor,
    escapeHtml,
    getSTContext,
    notify,
    resumeNativeFileInput,
    safeImport,
} from '../core/context.js';
import { getSettings } from '../core/settings.js';
import {
    BUILTIN_PROMPT_IDS,
    evaluatePresetSimilarity,
    isSameResourceName,
    normalizeSkeletonName,
} from '../core/similarity.js';
import { createCheckboxRow, openModal, renderMultiDeleteView } from '../core/ui-modal.js';

const OPENAI_MODULE = '../../../../../openai.js';
/** 酒馆对话补全预设下拉框 */
const PRESET_SELECT_ID = 'settings_preset_openai';
/** 酒馆对话补全预设导入 file input（不同版本原生监听 input 或 change 事件，两者都需拦截） */
const PRESET_IMPORT_INPUT_IDS = new Set(['openai_preset_import_file']);
const PRESET_IMPORT_EXT_RE = /\.(json|settings)$/i;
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

export function mergePresetData(newPreset, oldPreset, {
    inheritSwitchState = true,
    keepSamplingParams = false,
    carryPromptIds = new Set(),
} = {}) {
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

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 个对话补全预设。当前激活预设已默认加锁防误删。`,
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
    const { body, footer, close } = openModal({ title: '⚙️ 预设批量管理', size: 'wide' });
    await renderPresetCleanupView(body, footer, { onClose: close });
}

function openPresetSimilarityModal({ newName, newPreset, candidates }) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        let chosenOld = candidates[0];
        // 切换候选旧预设重绘时保留用户已调整的选项
        let inheritSwitch = true;
        let keepParams = false;
        const { body, footer, close } = openModal({
            title: '⚙️ 检测到相似预设 / 预设版本更新',
            size: 'wide',
            onClose: () => finish({ action: 'coexist' }),
        });

        const render = () => {
            body.replaceChildren();
            const uniqueOlds = findUniqueOldPresetPrompts(newPreset, chosenOld.data);

            const tip = document.createElement('div');
            tip.className = 'sts-alert sts-alert-warn';
            tip.innerHTML = `正在导入预设 <strong>${escapeHtml(newName)}</strong>，发现与现有预设高度相似。你可以一键将旧预设的条目开关状态与自建条目迁移过来并删掉旧预设：`;
            body.appendChild(tip);

            const matchCard = document.createElement('div');
            matchCard.className = 'sts-card';
            const matchTitle = document.createElement('div');
            matchTitle.className = 'sts-section-title';
            matchTitle.textContent = '识别到的现有旧预设';
            const sel = document.createElement('select');
            sel.className = 'sts-select';
            sel.style.width = '100%';
            candidates.forEach((c, idx) => {
                const o = document.createElement('option');
                o.value = String(idx);
                o.textContent = `${c.name} —— ${c.sim.reason}`;
                if (c === chosenOld) o.selected = true;
                sel.appendChild(o);
            });
            sel.onchange = () => {
                chosenOld = candidates[Number(sel.value)] || candidates[0];
                render();
            };
            matchCard.append(matchTitle, sel);
            body.appendChild(matchCard);

            const migCard = document.createElement('div');
            migCard.className = 'sts-card';
            const migTitle = document.createElement('div');
            migTitle.className = 'sts-section-title';
            migTitle.textContent = '条目开关覆盖与私货条目合并（选「迁移并删旧」时生效）';
            migCard.appendChild(migTitle);

            const swRow = createCheckboxRow('把旧预设所有同名/同ID条目的开关情况覆盖继承到新预设', inheritSwitch);
            swRow.cb.onchange = () => { inheritSwitch = swRow.cb.checked; };
            migCard.appendChild(swRow.lbl);

            const paramRow = createCheckboxRow('保留旧预设调好的温度、Top P/K 与最大上下文/回复长度参数', keepParams);
            paramRow.cb.onchange = () => { keepParams = paramRow.cb.checked; };
            migCard.appendChild(paramRow.lbl);

            const carryIds = new Set();
            if (uniqueOlds.length > 0) {
                const uHead = document.createElement('div');
                uHead.className = 'sts-section-title';
                uHead.style.marginTop = '10px';
                uHead.textContent = `发现旧预设中有 ${uniqueOlds.length} 个新预设没有的独有条目（勾选可一并转移到新预设）：`;
                migCard.appendChild(uHead);

                const uList = document.createElement('div');
                uList.className = 'sts-list';
                uList.style.maxHeight = '165px';
                for (const { prompt, wasEnabled } of uniqueOlds) {
                    const key = getPromptCarryKey(prompt);
                    const r = document.createElement('label');
                    r.className = 'sts-list-item';
                    r.style.cursor = 'pointer';
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.onchange = () => {
                        if (cb.checked) carryIds.add(key);
                        else carryIds.delete(key);
                    };
                    const main = document.createElement('div');
                    main.className = 'sts-list-main';
                    const snippet = String(prompt.content || '').replace(/\s+/g, ' ').slice(0, 75);
                    main.innerHTML = `
                        <div class="sts-list-title">
                            <span>${escapeHtml(prompt.name || prompt.identifier)}</span>
                            <span class="sts-badge ${wasEnabled ? 'sts-badge-good' : ''}">${wasEnabled ? '原开启' : '原关闭'}</span>
                        </div>
                        <div class="sts-list-sub">${escapeHtml(snippet || '(空内容条目)')}</div>
                    `;
                    r.append(cb, main);
                    uList.appendChild(r);
                }
                migCard.appendChild(uList);
            }
            body.appendChild(migCard);

            footer.replaceChildren();
            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const coexistBtn = document.createElement('button');
            coexistBtn.type = 'button';
            coexistBtn.className = 'sts-btn';
            coexistBtn.textContent = '保留旧预设（共存导入）';
            coexistBtn.onclick = () => { finish({ action: 'coexist' }); close(); };

            const directReplaceBtn = document.createElement('button');
            directReplaceBtn.type = 'button';
            directReplaceBtn.className = 'sts-btn sts-btn-danger';
            directReplaceBtn.textContent = '直接导入新预设并删旧';
            directReplaceBtn.onclick = () => {
                finish({ action: 'replace_only', oldName: chosenOld.name });
                close();
            };

            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-primary';
            mergeBtn.textContent = '✨ 迁移开关/勾选条目并删旧预设';
            mergeBtn.onclick = () => {
                finish({
                    action: 'merge_and_delete',
                    oldName: chosenOld.name,
                    oldData: chosenOld.data,
                    inheritSwitchState: inheritSwitch,
                    keepSamplingParams: keepParams,
                    carryPromptIds: carryIds,
                });
                close();
            };

            actions.append(coexistBtn, directReplaceBtn, mergeBtn);
            footer.appendChild(actions);
        };

        render();
    });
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
    const candidates = [];
    for (const oldItem of list) {
        if (oldItem.name === 'Default') continue;
        const sim = evaluatePresetSimilarity(newPreset, newName, oldItem.data, oldItem.name);
        if (sim.isExactName || sim.score >= threshold) {
            candidates.push({ ...oldItem, sim });
        }
    }
    candidates.sort((a, b) => b.sim.score - a.sim.score || a.name.localeCompare(b.name));
    return { newName, newPreset, candidates, activeName };
}

async function processPresetImport(input, file) {
    const settings = getSettings();
    let plan = null;
    try {
        plan = await scanPresetImportCandidates(file, settings);
    } catch (err) {
        // 查重环节出错时绝不吞掉用户的导入，直接交还原生流程
        console.warn('[ST-Slimmer] 预设导入查重失败，已放行原生导入:', err);
    }
    if (!plan || !plan.candidates.length) {
        resumeNativeFileInput(input);
        return;
    }

    const { newName, newPreset, candidates, activeName } = plan;
    const decision = await openPresetSimilarityModal({ newName, newPreset, candidates });
    if (decision.action === 'coexist') {
        resumeNativeFileInput(input);
        return;
    }

    const finalPreset = decision.action === 'replace_only'
        ? newPreset
        : mergePresetData(newPreset, decision.oldData, {
            inheritSwitchState: decision.inheritSwitchState,
            keepSamplingParams: decision.keepSamplingParams,
            carryPromptIds: decision.carryPromptIds,
        });

    input.value = '';
    const savedName = await saveChatCompletionPreset(newName, finalPreset);
    // 仅大小写不同的名字在 Windows/macOS 上是同一个文件：此时不能再删「旧预设」，否则会把刚写入的新预设删掉
    const sameFile = isSameResourceName(decision.oldName, savedName) || isSameResourceName(decision.oldName, newName);
    const wasActiveOld = Boolean(activeName) && (isSameResourceName(decision.oldName, activeName) || isSameResourceName(savedName, activeName));

    if (!sameFile) {
        await deleteChatCompletionPreset(decision.oldName);
    }
    const autoSwitched = wasActiveOld && activatePresetInSelectIfNeeded(savedName, sameFile ? '' : decision.oldName);
    const tipSuffix = autoSwitched ? '（已自动切换生效）' : '（重选预设即可生效）';

    if (decision.action === 'replace_only') {
        notify('success', sameFile
            ? `已覆盖导入预设「${savedName}」${tipSuffix}`
            : `已导入预设「${savedName}」并删除旧预设「${decision.oldName}」${tipSuffix}`);
    } else {
        notify('success', sameFile
            ? `已将原有设置迁移至「${savedName}」${tipSuffix}`
            : `已将「${decision.oldName}」的设置迁移至「${savedName}」并清理旧预设${tipSuffix}`);
    }
}

let presetInterceptorBound = false;

export function initPresetImportInterceptor() {
    if (typeof document === 'undefined' || presetInterceptorBound) return;
    presetInterceptorBound = true;

    bindFileInputInterceptor({
        inputIds: PRESET_IMPORT_INPUT_IDS,
        extRegex: PRESET_IMPORT_EXT_RE,
        isEnabled: () => Boolean(getSettings().interceptPresetImport),
        onFile: processPresetImport,
        errorLabel: '预设导入查重处理异常',
    });
}
