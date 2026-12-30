/**
 * 预设管家 (Preset Manager)
 * - 导入预设静默拦截查重：名称去版本号骨架 + 内部提示词条目 identifier/name 双重指纹识别
 * - 智能迁移向导：支持将旧预设的条目开关状态 (enabled) 与顺序覆盖到新预设，并挑选旧预设独有私货条目并入新预设后删掉旧预设
 * - 独立防误触多选批量删除小窗口
 */

import {
    apiPost,
    byteLength,
    escapeHtml,
    fnv1aHash,
    getSTContext,
    notify,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
} from '../core/context.js';
import { analyzeRegexScriptRisk } from '../core/css-merge.js';
import { setPresetImportInProgress } from '../core/interceptors.js';
import { deleteScanSnapshot, readScanSnapshot, writeScanSnapshot } from '../core/scan-store.js';
import { getSettings } from '../core/settings.js';
import {
    BUILTIN_PROMPT_IDS,
    clusterSimilarItems,
    evaluatePreparedPresetSimilarity,
    extractSeriesDisplayName,
    isSameResourceName,
    normalizeSkeletonName,
    preparePresetFingerprint,
} from '../core/similarity.js';
import {
    createCheckItem,
    createFrameYielder,
    openModal,
    renderManualScanStandby,
    renderMergeGroupSelector,
    renderMultiDeleteView,
} from '../core/ui-modal.js';

const OPENAI_MODULE = '../../../../../openai.js';
/** 酒馆对话补全预设下拉框 */
const PRESET_SELECT_ID = 'settings_preset_openai';
/** 酒馆 prompt_order 中的全局（默认人设）分组 id，优先级最高 */
const GLOBAL_PROMPT_ORDER_ID = 100001;

function isPlainObject(val) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
    const proto = Object.getPrototypeOf(val);
    return proto === Object.prototype || proto === null;
}

const OPENAI_EXCLUSIVE_KEYS = [
    'prompt_order', 'chat_completion_source', 'openai_max_context', 'openai_max_tokens',
    'openai_model', 'claude_model', 'google_model', 'vertexai_model', 'deepseek_model',
    'openrouter_model', 'ai21_model', 'mistralai_model', 'cohere_model', 'perplexity_model',
    'groq_model', 'siliconflow_model', 'minimax_model', 'xai_model', 'moonshot_model',
    'custom_model', 'custom_url', 'custom_prompt_post_processing', 'impersonation_prompt',
    'new_chat_prompt', 'new_group_chat_prompt', 'new_example_chat_prompt', 'continue_nudge_prompt',
    'group_nudge_prompt', 'wi_format', 'scenario_format', 'personality_format',
    'assistant_prefill', 'assistant_impersonation', 'use_sysprompt', 'claude_use_sysprompt',
    'use_makersuite_sysprompt', 'squash_system_messages', 'names_behavior', 'names_in_completion',
    'bias_preset_selected', 'media_inlining', 'image_inlining', 'function_calling',
    'reasoning_effort', 'show_thoughts', 'stream_openai', 'max_context_unlocked',
];

const OPENAI_SAMPLING_KEYS = [
    'temperature', 'frequency_penalty', 'presence_penalty',
    'top_p', 'top_k', 'top_a', 'min_p', 'repetition_penalty', 'seed', 'n',
];

const TEXTGEN_KEYS = [
    'temp', 'temperature', 'top_k', 'top_p', 'top_a', 'min_p', 'rep_pen',
    'rep_pen_range', 'max_new_tokens', 'max_length', 'typical_p', 'typical', 'tfs',
];

const KOBOLD_KEYS = [
    'temp', 'rep_pen', 'rep_pen_range', 'rep_pen_slope', 'top_p', 'top_k',
    'top_a', 'typical', 'tfs', 'sampler_order', 'genamt', 'max_length',
];

const NOVEL_KEYS = [
    'temperature', 'repetition_penalty', 'top_k', 'top_p', 'top_a',
    'tail_free_sampling', 'min_length', 'max_length', 'preamble', 'order',
];

function hasForeignNonPresetSignature(data) {
    if (typeof data.spec === 'string' && /^chara_card_/i.test(data.spec)) return true;
    if (typeof data.first_mes === 'string' && (typeof data.description === 'string' || typeof data.personality === 'string')) return true;
    if (isPlainObject(data.data) && typeof data.data.first_mes === 'string') return true;
    if ((Array.isArray(data.entries) || isPlainObject(data.entries)) && !Object.hasOwn(data, 'prompts')) return true;
    if (typeof data.findRegex === 'string' && Object.hasOwn(data, 'replaceString')) return true;
    if (Array.isArray(data.qrList)) return true;
    if (typeof data.custom_css === 'string' || (typeof data.main_text_color === 'string' && typeof data.chat_tint_color === 'string')) return true;
    return false;
}

function isValidPromptEntryObject(entry) {
    if (!isPlainObject(entry)) return false;
    return typeof entry.identifier === 'string'
        || typeof entry.name === 'string'
        || typeof entry.content === 'string'
        || typeof entry.role === 'string'
        || typeof entry.marker === 'boolean';
}

/**
 * 校验导入文本是否符合目标入口的预设/模板结构（仅拒绝无效或错位文件，不猜测其他类型）
 */
export function parseValidPresetForApi(rawText, apiId = 'openai') {
    if (typeof rawText !== 'string') return null;
    let data;
    try {
        data = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    } catch {
        return null;
    }
    if (!isPlainObject(data) || hasForeignNonPresetSignature(data)) return null;

    const targetApi = String(apiId || 'openai').toLowerCase();
    if (targetApi === 'instruct') {
        return (typeof data.input_sequence === 'string' && typeof data.output_sequence === 'string') ? data : null;
    }
    if (targetApi === 'context') {
        return typeof data.story_string === 'string' ? data : null;
    }
    if (targetApi === 'sysprompt') {
        return (typeof data.name === 'string' && typeof data.content === 'string' && !Object.hasOwn(data, 'prompts')) ? data : null;
    }
    if (targetApi === 'reasoning') {
        return (typeof data.prefix === 'string' && typeof data.suffix === 'string') ? data : null;
    }
    if (targetApi === 'textgenerationwebui') {
        if (Object.hasOwn(data, 'prompts') || typeof data.story_string === 'string' || typeof data.input_sequence === 'string') return null;
        const hits = TEXTGEN_KEYS.filter(k => Object.hasOwn(data, k) && ['number', 'boolean', 'string'].includes(typeof data[k]));
        return hits.length >= 2 ? data : null;
    }
    if (targetApi === 'kobold' || targetApi === 'koboldhorde') {
        if (Object.hasOwn(data, 'prompts') || typeof data.story_string === 'string' || typeof data.input_sequence === 'string') return null;
        const hits = KOBOLD_KEYS.filter(k => Object.hasOwn(data, k));
        return hits.length >= 2 ? data : null;
    }
    if (targetApi === 'novel') {
        if (Object.hasOwn(data, 'prompts') || typeof data.story_string === 'string' || typeof data.input_sequence === 'string') return null;
        if (isPlainObject(data.parameters) && Object.hasOwn(data, 'presetVersion')) return data;
        const hits = NOVEL_KEYS.filter(k => Object.hasOwn(data, k));
        return hits.length >= 2 ? data : null;
    }

    // 默认：对话补全预设 (openai)
    if (typeof data.input_sequence === 'string' || typeof data.story_string === 'string') return null;
    if (typeof data.prefix === 'string' && typeof data.suffix === 'string' && typeof data.separator === 'string' && !Object.hasOwn(data, 'prompts')) {
        return null;
    }
    if (Object.hasOwn(data, 'prompts')) {
        if (!Array.isArray(data.prompts)) return null;
        if (!data.prompts.every(isValidPromptEntryObject)) return null;
        if (Object.hasOwn(data, 'prompt_order') && !Array.isArray(data.prompt_order)) return null;
        return data;
    }
    // 兼容无 prompts 数组的纯参数型或旧版对话补全预设
    if (Object.hasOwn(data, 'rep_pen') && Object.hasOwn(data, 'temp') && !OPENAI_EXCLUSIVE_KEYS.some(k => Object.hasOwn(data, k))) {
        return null;
    }
    const hasExclusive = OPENAI_EXCLUSIVE_KEYS.some(k => Object.hasOwn(data, k));
    const samplingHits = OPENAI_SAMPLING_KEYS.filter(k => typeof data[k] === 'number' || typeof data[k] === 'boolean');
    return (hasExclusive || samplingHits.length >= 2) ? data : null;
}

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
export async function fetchAllChatCompletionPresets({ forceFresh = false } = {}) {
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

    if (!forceFresh && oaiMod?.openai_settings && oaiMod?.openai_setting_names) {
        collectFromNamesAndArray(oaiMod.openai_setting_names, oaiMod.openai_settings);
    }

    if (!list.length) {
        try {
            const s = await apiPost('/api/settings/get', {});
            if (forceFresh && (!Array.isArray(s?.openai_settings) || !s?.openai_setting_names)) {
                throw new Error('酒馆未返回有效的预设列表');
            }
            collectFromNamesAndArray(s?.openai_setting_names || {}, s?.openai_settings || []);
            if (!activeName) {
                // /api/settings/get 返回的 settings 字段是 JSON 字符串，需要先解析
                const stSettings = parsePresetObj(s?.settings);
                const savedName = stSettings?.oai_settings?.preset_settings_openai ?? stSettings?.preset_settings_openai;
                if (savedName) activeName = String(savedName);
            }
        } catch (err) {
            if (forceFresh) throw err;
        }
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

    if (presetData === null) {
        if (Array.isArray(names)) {
            const idx = names.indexOf(name);
            if (idx !== -1) names[idx] = '';
        } else if (names && typeof names === 'object') {
            delete names[name];
        }
        if (sel) {
            let wasSelected = false;
            for (const opt of [...sel.options]) {
                if (opt.textContent?.trim() === name) {
                    if (opt.selected) wasSelected = true;
                    opt.remove();
                }
            }
            if (wasSelected && sel.options.length > 0) {
                const defOpt = [...sel.options].find(o => o.textContent?.trim() === 'Default') || sel.options[0];
                sel.value = defOpt.value;
                defOpt.selected = true;
                const $ = globalThis.jQuery;
                if (typeof $ === 'function') $(sel).trigger('change');
                else sel.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
        return;
    }

    const syncLiveActiveExtensions = () => {
        const live = oaiMod?.oai_settings;
        if (live && live.preset_settings_openai === name && presetData?.extensions && typeof presetData.extensions === 'object') {
            live.extensions = structuredClone(presetData.extensions);
            getSTContext()?.saveSettingsDebounced?.();
        }
    };

    if (!names || typeof names !== 'object' || !Array.isArray(arr)) return;
    if (Array.isArray(names)) {
        const existingIdx = names.indexOf(name);
        if (existingIdx !== -1) {
            arr[existingIdx] = presetData;
            syncLiveActiveExtensions();
        } else {
            const idx = arr.length;
            arr.push(presetData);
            names.push(name);
            if (sel && ![...sel.options].some(o => o.textContent?.trim() === name)) {
                const opt = document.createElement('option');
                opt.value = String(idx);
                opt.textContent = name;
                sel.appendChild(opt);
            }
        }
        return;
    }

    if (Object.prototype.hasOwnProperty.call(names, name) && Number.isInteger(names[name])) {
        arr[names[name]] = presetData;
        // 若改的是当前正在使用的预设，同步其扩展字段（如预设绑定正则 regex_scripts）到实时设置，
        // 否则酒馆下次保存设置/更新预设时会把已删除的绑定正则写回去
        syncLiveActiveExtensions();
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
    cachedPresetScan = null;
    let syncedMem = false;
    try { syncedMem = Boolean(await syncPresetMemory(savedName, presetData)); } catch {}
    if (!syncedMem) {
        deleteScanSnapshot(PRESET_SNAPSHOT_KEY).catch(() => {});
    }
    return savedName;
}

async function deleteChatCompletionPreset(name) {
    await apiPost('/api/presets/delete', {
        apiId: 'openai',
        name,
    });
    try { await syncPresetMemory(name, null); } catch {}
    await prunePresetSnapshotByNames([name]);
}

function buildUniqueSkeletonSet(prompts) {
    const counts = new Map();
    for (const p of (Array.isArray(prompts) ? prompts : [])) {
        if (!p || p.marker === true) continue;
        const sk = normalizeSkeletonName(p.name || '');
        if (sk) counts.set(sk, (counts.get(sk) || 0) + 1);
    }
    const uniques = new Set();
    for (const [sk, cnt] of counts) {
        if (cnt === 1) uniques.add(sk);
    }
    return uniques;
}

/**
 * 提取预设中每个条目的开关状态映射表（同名多编号条目如「规则 (1)」「规则 (2)」优先按精确名匹配，仅唯一骨架名才允许跨版本模糊匹配）
 */
function extractPromptSwitchMap(preset) {
    const byId = new Map();
    const byExactName = new Map();
    const byName = new Map();
    if (!preset || typeof preset !== 'object') return { byId, byExactName, byName };

    const prompts = Array.isArray(preset.prompts) ? preset.prompts : [];
    const uniqueSkels = buildUniqueSkeletonSet(prompts);
    const idToExact = new Map();
    const idToSkel = new Map();
    for (const p of prompts) {
        if (!p) continue;
        const exact = String(p.name || '').trim().toLowerCase();
        const skel = normalizeSkeletonName(p.name || '');
        const safeSkel = (skel && uniqueSkels.has(skel)) ? skel : '';
        if (p.identifier) {
            if (exact) idToExact.set(p.identifier, exact);
            if (safeSkel) idToSkel.set(p.identifier, safeSkel);
        }
        if (typeof p.enabled === 'boolean') {
            if (p.identifier) byId.set(p.identifier, p.enabled);
            if (exact) byExactName.set(exact, p.enabled);
            if (safeSkel) byName.set(safeSkel, p.enabled);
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
                const exact = idToExact.get(item.identifier);
                if (exact) byExactName.set(exact, item.enabled);
                const skel = idToSkel.get(item.identifier);
                if (skel) byName.set(skel, item.enabled);
            }
        }
    }

    return { byId, byExactName, byName };
}

/** 旧预设条目在「迁移勾选」中使用的唯一键（对无 identifier 且无标题的纯正文条目用哈希兜底） */
function getPromptCarryKey(prompt) {
    if (prompt?.identifier) return `id:${prompt.identifier}`;
    const name = String(prompt?.name || '').trim();
    if (name) return `name:${name}`;
    const content = String(prompt?.content || '').trim();
    return content ? `hash:${fnv1aHash(content)}` : '';
}

function findUniqueOldPresetPrompts(newPreset, oldPreset) {
    const newPrompts = Array.isArray(newPreset?.prompts) ? newPreset.prompts : [];
    const oldPrompts = Array.isArray(oldPreset?.prompts) ? oldPreset.prompts : [];
    const newUniqueSkels = buildUniqueSkeletonSet(newPrompts);
    const oldUniqueSkels = buildUniqueSkeletonSet(oldPrompts);

    const newIds = new Set();
    const newExactNames = new Set();
    const newUniqueNames = new Set();
    for (const np of newPrompts) {
        if (!np) continue;
        if (np.identifier) newIds.add(np.identifier);
        const exact = String(np.name || '').trim().toLowerCase();
        if (exact) newExactNames.add(exact);
        const sk = normalizeSkeletonName(np.name || '');
        if (sk && newUniqueSkels.has(sk)) newUniqueNames.add(sk);
    }

    const oldSwitches = extractPromptSwitchMap(oldPreset);

    return oldPrompts.filter((op) => {
        if (!op || BUILTIN_PROMPT_IDS.has(op.identifier) || op.marker === true) return false;
        if (op.identifier && newIds.has(op.identifier)) return false;
        const exact = String(op.name || '').trim().toLowerCase();
        if (exact && newExactNames.has(exact)) return false;
        const sk = normalizeSkeletonName(op.name || '');
        if (sk && oldUniqueSkels.has(sk) && newUniqueNames.has(sk)) return false;
        return Boolean(op.name || String(op.content || '').trim());
    }).map(op => ({
        prompt: op,
        wasEnabled: oldSwitches.byId.get(op.identifier) ?? (op.enabled !== false),
    }));
}

/**
 * 找出新旧预设中同名/同ID但提示词正文内容发生变化的条目（供用户勾选保留旧版手改内容）
 */
function findModifiedMatchingPrompts(newPreset, oldPreset) {
    const newPrompts = Array.isArray(newPreset?.prompts) ? newPreset.prompts : [];
    const oldPrompts = Array.isArray(oldPreset?.prompts) ? oldPreset.prompts : [];
    const newUniqueSkels = buildUniqueSkeletonSet(newPrompts);
    const oldUniqueSkels = buildUniqueSkeletonSet(oldPrompts);
    const oldById = new Map();
    const oldByExact = new Map();
    const oldBySkel = new Map();
    for (const op of oldPrompts) {
        if (!op || op.marker === true) continue;
        if (op.identifier) oldById.set(op.identifier, op);
        const exact = String(op.name || '').trim().toLowerCase();
        if (exact && !oldByExact.has(exact)) oldByExact.set(exact, op);
        const sk = normalizeSkeletonName(op.name || '');
        if (sk && oldUniqueSkels.has(sk) && !oldBySkel.has(sk)) oldBySkel.set(sk, op);
    }

    const diffs = [];
    for (const np of newPrompts) {
        if (!np || np.marker === true) continue;
        const exact = String(np.name || '').trim().toLowerCase();
        const sk = normalizeSkeletonName(np.name || '');
        const matched = (np.identifier && oldById.get(np.identifier))
            || (exact && oldByExact.get(exact))
            || (sk && newUniqueSkels.has(sk) && oldBySkel.get(sk));
        if (!matched) continue;
        const newText = String(np.content || '').trim();
        const oldText = String(matched.content || '').trim();
        if (newText !== oldText && (newText || oldText)) {
            const key = getPromptCarryKey(np);
            if (key) diffs.push({ key, newPrompt: np, oldPrompt: matched });
        }
    }
    return diffs;
}

function mergePresetData(newPreset, oldPreset, {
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
    const mergedUniqueSkels = buildUniqueSkeletonSet(merged.prompts);

    const oldSwitches = extractPromptSwitchMap(oldPreset);
    const lookupSwitch = (identifier, exact, skel) => {
        if (identifier && oldSwitches.byId.has(identifier)) return oldSwitches.byId.get(identifier);
        if (exact && oldSwitches.byExactName.has(exact)) return oldSwitches.byExactName.get(exact);
        if (skel && oldSwitches.byName.has(skel)) return oldSwitches.byName.get(skel);
        return undefined;
    };

    if (inheritSwitchState) {
        const newIdToExact = new Map();
        const newIdToSkel = new Map();
        for (const np of merged.prompts) {
            if (!np) continue;
            const exact = String(np.name || '').trim().toLowerCase();
            const sk = normalizeSkeletonName(np.name || '');
            const safeSk = (sk && mergedUniqueSkels.has(sk)) ? sk : '';
            if (np.identifier) {
                if (exact) newIdToExact.set(np.identifier, exact);
                if (safeSk) newIdToSkel.set(np.identifier, safeSk);
            }
            const matchedSwitch = lookupSwitch(np.identifier, exact, safeSk);
            if (typeof matchedSwitch === 'boolean' && typeof np.enabled === 'boolean') {
                np.enabled = matchedSwitch;
            }
        }

        if (Array.isArray(merged.prompt_order)) {
            for (const grp of merged.prompt_order) {
                if (!Array.isArray(grp?.order)) continue;
                for (const item of grp.order) {
                    if (!item?.identifier) continue;
                    const matchedSwitch = lookupSwitch(
                        item.identifier,
                        newIdToExact.get(item.identifier),
                        newIdToSkel.get(item.identifier),
                    );
                    if (typeof matchedSwitch === 'boolean') {
                        item.enabled = matchedSwitch;
                    }
                }
            }
        }
    }

    if (keepOldContentIds && keepOldContentIds.size > 0) {
        const oldPrompts = Array.isArray(oldPreset?.prompts) ? oldPreset.prompts : [];
        const oldUniqueSkels = buildUniqueSkeletonSet(oldPrompts);
        const oldById = new Map();
        const oldByExact = new Map();
        const oldBySkel = new Map();
        for (const op of oldPrompts) {
            if (!op) continue;
            if (op.identifier) oldById.set(op.identifier, op);
            const exact = String(op.name || '').trim().toLowerCase();
            if (exact && !oldByExact.has(exact)) oldByExact.set(exact, op);
            const sk = normalizeSkeletonName(op.name || '');
            if (sk && oldUniqueSkels.has(sk) && !oldBySkel.has(sk)) oldBySkel.set(sk, op);
        }
        for (const np of merged.prompts) {
            if (!np || !keepOldContentIds.has(getPromptCarryKey(np))) continue;
            const exact = String(np.name || '').trim().toLowerCase();
            const sk = normalizeSkeletonName(np.name || '');
            const matched = (np.identifier && oldById.get(np.identifier))
                || (exact && oldByExact.get(exact))
                || (sk && mergedUniqueSkels.has(sk) && oldBySkel.get(sk));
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

const PRESET_SNAPSHOT_KEY = 'presets_v1';
let cachedPresetScan = null;

function summarizePresetDataStats(data) {
    const d = data || {};
    const prompts = Array.isArray(d.prompts) ? d.prompts.filter(pr => pr && !pr.marker) : [];
    const switches = extractPromptSwitchMap(d);
    let enabledCount = 0;
    for (const pr of prompts) {
        const sw = switches.byId.get(pr.identifier);
        if (sw !== undefined ? sw : pr.enabled !== false) enabledCount++;
    }
    const boundRegexCount = Array.isArray(d?.extensions?.regex_scripts) ? d.extensions.regex_scripts.length : 0;
    const sizeBytes = byteLength(JSON.stringify(d));
    const tempVal = d.temperature ?? d.temp ?? '-';
    const maxCtxVal = d.openai_max_context ?? d.max_context ?? '-';
    const maxTokVal = d.openai_max_tokens ?? d.max_tokens ?? '-';
    return {
        d,
        promptCount: prompts.length,
        enabledCount,
        boundRegexCount,
        sizeBytes,
        tempVal,
        maxCtxVal,
        maxTokVal,
    };
}

function buildSinglePresetListItem(p, activeName) {
    const isDefault = p.name === 'Default';
    const isActive = p.name === activeName;
    const {
        d,
        promptCount,
        enabledCount,
        boundRegexCount,
        sizeBytes,
        tempVal,
        maxCtxVal,
        maxTokVal,
    } = summarizePresetDataStats(p.data);

    const badges = [];
    if (isDefault) badges.push({ text: '默认', type: '' });
    if (isActive) badges.push({ text: '使用中', type: 'em' });
    if (promptCount) badges.push({ text: `${promptCount} 条目 · 开 ${enabledCount}`, type: '' });
    if (boundRegexCount) badges.push({ text: `正则 ${boundRegexCount}`, type: 'good' });

    return {
        id: p.name,
        name: p.name,
        sub: `温度 ${tempVal} · 上下文 ${maxCtxVal} · 回复 ${maxTokVal}`,
        badges,
        inUse: isActive,
        systemLocked: isDefault,
        sizeBytes,
        promptCount,
        enabledCount,
        boundRegexCount,
        rawData: d,
    };
}

function syncPresetItemsActiveLock(items, activeName) {
    let changed = false;
    for (const it of (Array.isArray(items) ? items : [])) {
        const isAct = it.name === activeName;
        if (Boolean(it.inUse) !== isAct) changed = true;
        it.inUse = isAct;
        const hadBadge = Array.isArray(it.badges) && it.badges.some(b => b.text === '使用中');
        if (isAct && !hadBadge) {
            it.badges = Array.isArray(it.badges) ? [...it.badges] : [];
            const insertIdx = it.badges[0]?.text === '默认' ? 1 : 0;
            it.badges.splice(insertIdx, 0, { text: '使用中', type: 'em' });
            changed = true;
        } else if (!isAct && hadBadge) {
            it.badges = it.badges.filter(b => b.text !== '使用中');
            changed = true;
        }
    }
    return changed;
}

function persistPresetSnapshot() {
    if (!cachedPresetScan) return;
    // 持久化至 IndexedDB 时剥离大体积 rawData（打开时零请求直连酒馆内存 openai_settings 按需补回）
    const lightItems = cachedPresetScan.items.map(({ rawData, ...rest }) => rest);
    const lightClusters = (cachedPresetScan.similarClusters || []).map(cl => ({
        id: cl.id,
        title: cl.title,
        reason: cl.reason,
        tier: cl.tier || '',
        autoSelectCleanup: cl.autoSelectCleanup !== false,
        memberNames: (cl.members || []).map(m => m.name).filter(Boolean),
    }));
    writeScanSnapshot(PRESET_SNAPSHOT_KEY, {
        items: lightItems,
        clusterGroups: lightClusters,
        activeName: cachedPresetScan.activeName || '',
    }).catch(() => {});
}

async function prunePresetSnapshotByNames(deletedNames = []) {
    const delSet = new Set((Array.isArray(deletedNames) ? deletedNames : []).filter(Boolean));
    if (!delSet.size) return;
    if (!cachedPresetScan) {
        const snap = await readScanSnapshot(PRESET_SNAPSHOT_KEY);
        if (snap?.data && Array.isArray(snap.data.items)) {
            const items = snap.data.items.filter(it => !delSet.has(it.name));
            const itemMap = new Map(items.map(it => [it.name, it]));
            const similarClusters = (Array.isArray(snap.data.clusterGroups) ? snap.data.clusterGroups : [])
                .map((g) => {
                    const members = (g.memberNames || []).filter(n => !delSet.has(n)).map(n => itemMap.get(n)).filter(Boolean);
                    return members.length >= 2 ? {
                        id: g.id,
                        title: g.title,
                        reason: g.reason,
                        tier: g.tier || '',
                        autoSelectCleanup: g.autoSelectCleanup !== false,
                        members,
                    } : null;
                })
                .filter(Boolean);
            cachedPresetScan = {
                items,
                similarClusters,
                activeName: snap.data.activeName || '',
            };
            persistPresetSnapshot();
            return;
        }
        return;
    }
    cachedPresetScan.items = cachedPresetScan.items.filter(it => !delSet.has(it.name));
    cachedPresetScan.similarClusters = (cachedPresetScan.similarClusters || [])
        .map(cl => ({ ...cl, members: cl.members.filter(m => !delSet.has(m.name)) }))
        .filter(cl => cl.members.length >= 2);
    persistPresetSnapshot();
}

async function hydrateAndReconcilePresetScan() {
    let rawSnapClusters = null;
    if (!cachedPresetScan) {
        const snap = await readScanSnapshot(PRESET_SNAPSHOT_KEY);
        if (!snap?.data || !Array.isArray(snap.data.items)) return false;
        rawSnapClusters = Array.isArray(snap.data.clusterGroups) ? snap.data.clusterGroups : [];
        cachedPresetScan = {
            items: snap.data.items,
            similarClusters: [],
            activeName: snap.data.activeName || '',
        };
    }

    const oaiMod = await safeImport(OPENAI_MODULE);
    const hasMemPresets = Boolean(oaiMod?.openai_settings && oaiMod?.openai_setting_names);
    const liveInfo = readLiveActivePresetInfo();
    const activeName = liveInfo.active || cachedPresetScan.activeName || '';

    if (hasMemPresets) {
        const { list } = await fetchAllChatCompletionPresets();
        if (list.length > 0) {
            const oldByName = new Map(cachedPresetScan.items.map(it => [it.name, it]));
            const nextItems = [];
            let contentMutated = false;
            let activeChanged = activeName !== cachedPresetScan.activeName;

            for (const p of list) {
                const prev = oldByName.get(p.name);
                const freshItem = buildSinglePresetListItem(p, activeName);
                if (!prev
                    || prev.sizeBytes !== freshItem.sizeBytes
                    || prev.promptCount !== freshItem.promptCount
                    || prev.enabledCount !== freshItem.enabledCount
                    || prev.boundRegexCount !== freshItem.boundRegexCount) {
                    contentMutated = true;
                }
                if (prev && Boolean(prev.inUse) !== freshItem.inUse) {
                    activeChanged = true;
                }
                nextItems.push(freshItem);
            }
            if (nextItems.length !== cachedPresetScan.items.length) contentMutated = true;
            cachedPresetScan.items = nextItems;

            if (contentMutated) {
                const threshold = Math.max(0.68, Number(getSettings().similarityThreshold) || 0.68);
                const nonDefault = nextItems.filter(it => it.name && !it.systemLocked);
                cachedPresetScan.similarClusters = await clusterSimilarItems(nonDefault, {
                    getFingerprint: (it) => preparePresetFingerprint(it.rawData, it.name),
                    evaluateSimilarity: (fpA, fpB) => evaluatePreparedPresetSimilarity(fpA, fpB),
                    getName: (it) => it.name,
                    isPinned: (it) => it.inUse,
                    threshold,
                });
            } else {
                const itemMap = new Map(nextItems.map(it => [it.name, it]));
                const sourceGroups = rawSnapClusters
                    || (cachedPresetScan.similarClusters || []).map(cl => ({
                        id: cl.id,
                        title: cl.title,
                        reason: cl.reason,
                        tier: cl.tier || '',
                        autoSelectCleanup: cl.autoSelectCleanup !== false,
                        memberNames: (cl.members || []).map(m => m.name),
                    }));
                cachedPresetScan.similarClusters = sourceGroups
                    .map((g) => {
                        const members = (g.memberNames || []).map(n => itemMap.get(n)).filter(Boolean);
                        return members.length >= 2 ? {
                            id: g.id,
                            title: g.title,
                            reason: g.reason,
                            tier: g.tier || '',
                            autoSelectCleanup: g.autoSelectCleanup !== false,
                            members,
                        } : null;
                    })
                    .filter(Boolean);
            }

            cachedPresetScan.activeName = activeName;
            if (contentMutated || activeChanged) persistPresetSnapshot();
            return true;
        }
    }

    const lockChanged = syncPresetItemsActiveLock(cachedPresetScan.items, activeName);
    if (rawSnapClusters) {
        const itemMap = new Map(cachedPresetScan.items.map(it => [it.name, it]));
        cachedPresetScan.similarClusters = rawSnapClusters
            .map((g) => {
                const members = (g.memberNames || []).map(n => itemMap.get(n)).filter(Boolean);
                return members.length >= 2 ? {
                    id: g.id,
                    title: g.title,
                    reason: g.reason,
                    tier: g.tier || '',
                    autoSelectCleanup: g.autoSelectCleanup !== false,
                    members,
                } : null;
            })
            .filter(Boolean);
    }
    cachedPresetScan.activeName = activeName;
    if (lockChanged) persistPresetSnapshot();
    return true;
}

function readLiveActivePresetInfo() {
    const sel = getPresetSelectEl();
    let active = sel ? (sel.options[sel.selectedIndex]?.textContent?.trim() || '') : '';
    if (!active) {
        try { active = getSTContext()?.getPresetManager?.('openai')?.getSelectedPresetName?.() || ''; } catch {}
    }
    return { active };
}

/**
 * 原地渲染预设多选删除视图（首次扫描后持久化记忆 + 零请求实时对齐 + 手动重扫）
 */
export async function renderPresetCleanupView(bodyEl, footerEl, { onClose, forceScan = false } = {}) {
    footerEl.replaceChildren();
    let activeAbort = null;

    const executeScan = async ({ progress, shouldAbort }) => {
        const yieldIfNeeded = createFrameYielder(12);
        progress.setIndeterminate('读取预设列表…');
        const { list, activeName } = await fetchAllChatCompletionPresets({ forceFresh: forceScan });
        if (shouldAbort()) return;

        const items = [];
        const total = Math.max(1, list.length);
        for (let i = 0; i < list.length; i++) {
            if (shouldAbort()) return;
            items.push(buildSinglePresetListItem(list[i], activeName));
            if (i % 8 === 0 || i === list.length - 1) {
                progress.update(Math.round(((i + 1) / total) * 55), 100, `解析预设 ${i + 1}/${total}`);
            }
            await yieldIfNeeded();
        }

        const threshold = Math.max(0.68, Number(getSettings().similarityThreshold) || 0.68);
        const nonDefault = items.filter(it => it.name && !it.systemLocked);
        const similarClusters = await clusterSimilarItems(nonDefault, {
            getFingerprint: (it) => preparePresetFingerprint(it.rawData, it.name),
            evaluateSimilarity: (fpA, fpB) => evaluatePreparedPresetSimilarity(fpA, fpB),
            getName: (it) => it.name,
            isPinned: (it) => it.inUse,
            threshold,
            yieldIfNeeded,
            shouldAbort,
            onProgress: (done, tot) => {
                progress.update(55 + Math.round((done / Math.max(1, tot)) * 45), 100, `聚类同源预设 ${done}/${tot}`);
            },
        });

        if (!shouldAbort()) {
            const liveInfo = readLiveActivePresetInfo();
            cachedPresetScan = {
                items,
                similarClusters,
                activeName: liveInfo.active || activeName,
            };
            persistPresetSnapshot();
            renderScannedList();
            if (forceScan) notify('success', `已重扫 ${items.length} 个预设`);
        }
    };

    const renderScannedList = () => {
        if (!bodyEl.isConnected || !cachedPresetScan) return;
        const { items, similarClusters } = cachedPresetScan;
        const liveInfo = readLiveActivePresetInfo();
        const activeName = liveInfo.active || cachedPresetScan.activeName || '';
        cachedPresetScan.activeName = activeName;
        syncPresetItemsActiveLock(items, activeName);

        const extraHeaderActions = document.createElement('div');
        extraHeaderActions.className = 'sts-row';
        extraHeaderActions.style.cssText = 'justify-content:flex-end;margin:0 0 8px;gap:6px;';

        const rescanBtn = document.createElement('button');
        rescanBtn.type = 'button';
        rescanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        rescanBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>重扫</span>';
        rescanBtn.onclick = () => {
            cachedPresetScan = null;
            renderPresetCleanupView(bodyEl, footerEl, { onClose, forceScan: true });
        };
        extraHeaderActions.appendChild(rescanBtn);

        if (similarClusters.length > 0) {
            const mergeGroupBtn = document.createElement('button');
            mergeGroupBtn.type = 'button';
            mergeGroupBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
            mergeGroupBtn.innerHTML = `<i class="fa-solid fa-layer-group"></i><span>同源去重 (${similarClusters.length} 组)</span>`;
            mergeGroupBtn.onclick = safeAsync(async () => {
                // 若部分成员刚从快照恢复且尚未挂载 rawData，按需补齐一次
                if (similarClusters.some(cl => cl.members.some(m => !m.rawData))) {
                    const { list } = await fetchAllChatCompletionPresets();
                    const map = new Map(list.map(p => [p.name, p.data]));
                    for (const cl of similarClusters) {
                        for (const m of cl.members) {
                            if (!m.rawData && map.has(m.name)) m.rawData = map.get(m.name);
                        }
                    }
                }
                const changed = await openPresetGroupMergeModal({
                    clusters: similarClusters,
                    activeName,
                    isImport: false,
                });
                if (changed) {
                    await hydrateAndReconcilePresetScan();
                    renderScannedList();
                }
            }, '同源预设合并失败');
            extraHeaderActions.appendChild(mergeGroupBtn);
        }

        renderMultiDeleteView(bodyEl, footerEl, {
            extraHeaderActions,
            sortOptions: [
                { value: 'size', label: '体积 ↓', compare: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0) },
                { value: 'prompts', label: '条目数 ↓', compare: (a, b) => (b.promptCount || 0) - (a.promptCount || 0) },
                { value: 'name', label: '名称 A-Z', compare: (a, b) => a.name.localeCompare(b.name) },
            ],
            defaultSort: 'size',
            items,
            onClose,
            onReload: () => renderPresetCleanupView(bodyEl, footerEl, { onClose, forceScan: false }),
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
    };

    if (!forceScan) {
        const hasSnap = await hydrateAndReconcilePresetScan();
        if (!bodyEl.isConnected) return () => {};
        if (hasSnap && cachedPresetScan) {
            renderScannedList();
            return () => {};
        }
    }

    const sel = getPresetSelectEl();
    const domCount = sel ? [...sel.options].filter(o => o.value !== '' && o.textContent?.trim()).length : 0;
    const ctrl = renderManualScanStandby(bodyEl, {
        summaryHtml: domCount > 0 ? `<b>${domCount}</b> 个预设` : '',
        buttonText: '扫描预设与查重',
        buttonIcon: 'fa-magnifying-glass',
        onStart: executeScan,
    });
    activeAbort = ctrl.abort;
    if (forceScan) ctrl.trigger();

    return () => { activeAbort?.(); };
}

export async function openPresetCleanupModal() {
    let closed = false;
    let cleanup = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-presets',
        title: '<i class="fa-solid fa-sliders"></i><span>预设批量管理</span>',
        size: 'wide',
        onClose: () => {
            closed = true;
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderPresetCleanupView(body, footer, { onClose: close });
    if (closed) {
        try { cleanup?.(); } catch {}
    }
    return { close };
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

function buildPresetClusterMemberMeta(name, data, { isActive = false, isIncoming = false, id = '', sim = null } = {}) {
    const {
        d,
        promptCount,
        enabledCount,
        boundRegexCount,
        sizeBytes,
        tempVal,
        maxCtxVal,
    } = summarizePresetDataStats(data);
    const badges = [];
    if (isIncoming) badges.push({ text: '本次导入', type: 'em' });
    if (isActive) badges.push({ text: '使用中', type: 'good' });
    if (sim?.tier === 'suspected_series') badges.push({ text: '仅名称相近', type: 'warn' });
    else if (sim?.tier === 'duplicate') badges.push({ text: '内容重复', type: 'em' });
    if (promptCount) badges.push({ text: `${promptCount} 条目 · 开 ${enabledCount}`, type: '' });
    if (boundRegexCount) badges.push({ text: `正则 ${boundRegexCount}`, type: '' });

    return {
        id: id || (isIncoming ? '__incoming__' : name),
        name,
        rawData: d,
        isIncoming,
        isActive,
        sim,
        sizeBytes,
        badges,
        sub: `温度 ${tempVal} · 上下文 ${maxCtxVal}`,
    };
}

/**
 * 同源预设聚类去重与合并弹窗（无“新版/旧版”假设：用户直接点击任意一项作为「保留」，勾选其余项执行清理或差异并入）
 * 返回：
 * - isImport === false: Promise<boolean>（是否有执行过任何合并或删除）
 * - isImport === true:  Promise<{ handled: boolean }>（handled=false 表示放行共存导入）
 */
function openPresetGroupMergeModal({ clusters, activeName = '', isImport = false }) {
    return new Promise((resolve) => {
        let settled = false;
        let anyApplied = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };

        const workingClusters = clusters.map(cl => ({
            ...cl,
            members: cl.members.map(m => (m.rawData && m.badges
                ? { ...m }
                : buildPresetClusterMemberMeta(m.name, m.rawData || m.data, {
                    isActive: m.inUse || m.name === activeName,
                    isIncoming: Boolean(m.isIncoming),
                    id: m.id,
                }))),
        }));

        let clusterIdx = 0;
        let clusterSearch = '';
        let baseId = '';
        const checkedIds = new Set();
        let inheritSwitch = false;
        let keepParams = false;
        let disableRiskyRegex = true;
        const carryIds = new Set();
        const keepSourceContentIds = new Set();
        let busy = false;

        const toScopedCarryKey = (sourceId, prompt) => {
            const rawKey = getPromptCarryKey(prompt);
            return rawKey ? `${sourceId}@@${rawKey}` : '';
        };

        const initClusterSelection = (idx) => {
            clusterIdx = Math.max(0, Math.min(idx, workingClusters.length - 1));
            const cl = workingClusters[clusterIdx];
            if (!cl) return;
            const defBase = cl.members.find(m => m.isIncoming)
                || cl.members.find(m => m.isActive)
                || cl.members[0];
            baseId = defBase?.id || '';
            syncCheckedForBase(cl);
        };

        const shouldAutoSelectMember = (cl, baseMember, targetMember) => {
            if (!baseMember || !targetMember || baseMember.id === targetMember.id) return false;
            if (baseMember.isIncoming && targetMember.sim) {
                return targetMember.sim.autoSelectCleanup !== false;
            }
            if (targetMember.isIncoming && baseMember.sim) {
                return baseMember.sim.autoSelectCleanup !== false;
            }
            if (baseMember.rawData && targetMember.rawData) {
                const pairSim = evaluatePreparedPresetSimilarity(
                    preparePresetFingerprint(baseMember.rawData, baseMember.name),
                    preparePresetFingerprint(targetMember.rawData, targetMember.name),
                );
                return pairSim.autoSelectCleanup !== false;
            }
            return cl.autoSelectCleanup !== false;
        };

        const syncCheckedForBase = (cl) => {
            checkedIds.clear();
            carryIds.clear();
            keepSourceContentIds.clear();
            const baseMember = cl.members.find(m => m.id === baseId);
            for (const m of cl.members) {
                if (m.id === baseId) continue;
                const allowAuto = shouldAutoSelectMember(cl, baseMember, m);
                if (!allowAuto) continue;
                if (isImport && !baseMember?.isIncoming) {
                    // 导入场景下若以馆内现有项为保留基准，仅默认勾选「本次导入」作为合并来源，不擅自顺带勾选其他馆内版本
                    if (m.isIncoming) checkedIds.add(m.id);
                } else {
                    checkedIds.add(m.id);
                }
            }
            inheritSwitch = Boolean(baseMember?.isIncoming && checkedIds.size > 0);
            keepParams = false;
            // 若以馆内已有预设为保留，且勾选了本次导入文件，默认预选导入文件的新增独有条目
            if (isImport && !baseMember?.isIncoming) {
                const inc = cl.members.find(m => m.isIncoming && checkedIds.has(m.id));
                if (inc && baseMember) {
                    for (const u of findUniqueOldPresetPrompts(baseMember.rawData, inc.rawData)) {
                        const sk = toScopedCarryKey(inc.id, u.prompt);
                        if (sk) carryIds.add(sk);
                    }
                }
            }
        };

        initClusterSelection(0);

        const { body, footer, close } = openModal({
            id: 'sts-modal-preset-merge',
            title: '<i class="fa-solid fa-layer-group"></i><span>同源预设去重与合并</span>',
            size: 'wide',
            onClose: () => finish(isImport ? { action: 'cancel' } : anyApplied),
        });

        const render = () => {
            body.replaceChildren();
            footer.replaceChildren();

            const cl = workingClusters[clusterIdx];
            if (!cl) {
                close();
                return;
            }

            const baseMember = cl.members.find(m => m.id === baseId) || cl.members[0];
            baseId = baseMember.id;

            const uiMembers = cl.members.map(m => ({
                ...m,
                lockedSource: Boolean(isImport && !baseMember.isIncoming && m.isIncoming),
            }));

            const hasSuspectedOnly = cl.tier === 'suspected_series'
                || uiMembers.some(m => m.id !== baseId && !shouldAutoSelectMember(cl, baseMember, m));
            const uiMembersWithLock = uiMembers.map(m => ({
                ...m,
                lockedSource: Boolean(isImport && !baseMember.isIncoming && m.isIncoming && shouldAutoSelectMember(cl, baseMember, m)),
            }));

            const stage = document.createElement('div');
            stage.className = 'sts-view-stage';

            if (hasSuspectedOnly) {
                const warnHint = document.createElement('div');
                warnHint.className = 'sts-hint';
                warnHint.style.marginBottom = '6px';
                warnHint.textContent = '仅名称相近但内部条目差异较大时，不会自动勾选旧预设（可能为大幅重构或不同作者同名预设）。若无需合并，建议直接选择「共存导入」。';
                stage.appendChild(warnHint);
            }

            renderMergeGroupSelector(stage, {
                clusters: workingClusters,
                activeClusterIdx: clusterIdx,
                clusterSearch,
                onClusterSearch: (q) => {
                    clusterSearch = q;
                },
                onSelectCluster: (idx) => {
                    initClusterSelection(idx);
                    render();
                },
                reasonText: cl.reason,
                members: uiMembersWithLock,
                baseId,
                checkedIds,
                onChangeBase: (nextBaseId) => {
                    baseId = nextBaseId;
                    syncCheckedForBase(cl);
                    render();
                },
                onToggleCheck: (id, nextChecked) => {
                    if (nextChecked) checkedIds.add(id);
                    else checkedIds.delete(id);
                    carryIds.clear();
                    keepSourceContentIds.clear();
                    render();
                },
            });

            const checkedSources = uiMembersWithLock.filter(m => m.id !== baseId && (m.lockedSource || checkedIds.has(m.id)));
            const deletableSources = checkedSources.filter(m => !m.isIncoming);
            const riskyRegexCount = countRiskyPresetRegexes(baseMember.rawData);

            // 聚合已勾选来源项中的独有条目（按来源隔离 carry key，按标题+正文指纹跨来源去重）与正文差异
            const uniquePool = [];
            const seenPromptSigs = new Set();
            for (const src of checkedSources) {
                for (const u of findUniqueOldPresetPrompts(baseMember.rawData, src.rawData)) {
                    const rawKey = getPromptCarryKey(u.prompt);
                    if (!rawKey) continue;
                    const dedupSig = `${String(u.prompt.name || u.prompt.identifier || '').trim().toLowerCase()}@@${fnv1aHash(String(u.prompt.content || '').trim())}`;
                    if (seenPromptSigs.has(dedupSig)) continue;
                    seenPromptSigs.add(dedupSig);
                    uniquePool.push({ ...u, key: `${src.id}@@${rawKey}`, sourceName: src.name });
                }
            }
            const primarySource = checkedSources[0] || null;
            const modifiedMatches = primarySource
                ? findModifiedMatchingPrompts(baseMember.rawData, primarySource.rawData)
                : [];

            if (checkedSources.length > 0) {
                const migCard = document.createElement('div');
                migCard.className = 'sts-card';

                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                migCard.appendChild(checkGrid);

                const swRow = createCheckItem('继承待清理项的条目开关', inheritSwitch);
                swRow.cb.onchange = () => { inheritSwitch = swRow.cb.checked; };
                checkGrid.appendChild(swRow.lbl);

                const paramRow = createCheckItem('沿用待清理项的温度与上下文参数', keepParams);
                paramRow.cb.onchange = () => { keepParams = paramRow.cb.checked; };
                checkGrid.appendChild(paramRow.lbl);

                if (riskyRegexCount > 0) {
                    const rxRow = createCheckItem(`禁用保留项中的异常正则 (${riskyRegexCount})`, disableRiskyRegex);
                    rxRow.lbl.style.color = 'var(--sts-warn)';
                    rxRow.cb.onchange = () => { disableRiskyRegex = rxRow.cb.checked; };
                    checkGrid.appendChild(rxRow.lbl);
                }

                if (uniquePool.length > 0) {
                    const uHead = document.createElement('div');
                    uHead.className = 'sts-section-title';
                    uHead.style.marginTop = '8px';
                    uHead.textContent = `并入其他版本独有条目 (${uniquePool.length})`;
                    migCard.appendChild(uHead);

                    const uList = document.createElement('div');
                    uList.className = 'sts-list';
                    uList.style.maxHeight = '150px';
                    for (const { prompt, wasEnabled, key, sourceName } of uniquePool) {
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cz = document.createElement('span');
                        cz.className = 'sts-check-zone';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = carryIds.has(key);
                        cb.onchange = () => {
                            if (cb.checked) carryIds.add(key);
                            else carryIds.delete(key);
                        };
                        cz.appendChild(cb);

                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        const snippet = String(prompt.content || '').replace(/\s+/g, ' ').slice(0, 64);
                        main.innerHTML = `
                            <div class="sts-list-title">
                                <span>${escapeHtml(prompt.name || prompt.identifier)}</span>
                                <span class="sts-badge ${wasEnabled ? 'sts-badge-good' : ''}">${wasEnabled ? '开' : '关'}</span>
                                ${checkedSources.length > 1 ? `<span class="sts-badge">${escapeHtml(sourceName)}</span>` : ''}
                            </div>
                            <div class="sts-list-sub">${escapeHtml(snippet || '(空)')}</div>
                        `;
                        r.append(cz, main);
                        uList.appendChild(r);
                    }
                    migCard.appendChild(uList);
                }

                if (modifiedMatches.length > 0) {
                    const modFold = document.createElement('details');
                    modFold.style.marginTop = '8px';
                    modFold.innerHTML = `<summary class="sts-hint">同名条目正文差异（${modifiedMatches.length} 条，勾选采用「${escapeHtml(primarySource.name)}」正文）</summary>`;
                    const mList = document.createElement('div');
                    mList.className = 'sts-list';
                    mList.style.cssText = 'margin-top:6px;max-height:140px;';
                    for (const m of modifiedMatches) {
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cz = document.createElement('span');
                        cz.className = 'sts-check-zone';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = keepSourceContentIds.has(m.key);
                        cb.onchange = () => {
                            if (cb.checked) keepSourceContentIds.add(m.key);
                            else keepSourceContentIds.delete(m.key);
                        };
                        cz.appendChild(cb);
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        main.innerHTML = `<div class="sts-list-title"><span>${escapeHtml(m.oldPrompt.name || m.key)}</span></div>`;
                        r.append(cz, main);
                        mList.appendChild(r);
                    }
                    modFold.appendChild(mList);
                    migCard.appendChild(modFold);
                }

                stage.appendChild(migCard);
            }

            body.appendChild(stage);

            const statusSpan = document.createElement('span');
            statusSpan.className = 'sts-footer-status';
            statusSpan.textContent = checkedSources.length > 0
                ? `保留「${baseMember.name}」${deletableSources.length > 0 ? ` · 清理 ${deletableSources.length} 项` : ''}`
                : '请勾选至少 1 个待处理项';

            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'sts-btn';
            cancelBtn.textContent = isImport ? '取消' : '关闭';
            cancelBtn.onclick = () => {
                finish(isImport ? { action: 'cancel' } : anyApplied);
                close();
            };
            actions.appendChild(cancelBtn);

            if (isImport) {
                const coexistBtn = document.createElement('button');
                coexistBtn.type = 'button';
                coexistBtn.className = checkedSources.length === 0 ? 'sts-btn sts-btn-primary' : 'sts-btn';
                coexistBtn.disabled = busy;
                coexistBtn.textContent = '共存导入';
                coexistBtn.onclick = () => {
                    finish({ action: 'coexist' });
                    close();
                };
                actions.appendChild(coexistBtn);
            }

            const executeGroupCommit = async ({ mergeOptions }) => {
                if (busy || checkedSources.length === 0) return;
                busy = true;
                render();
                try {
                    let finalData = structuredClone(baseMember.rawData);
                    if (mergeOptions) {
                        for (let i = 0; i < checkedSources.length; i++) {
                            const src = checkedSources[i];
                            const srcPrefix = `${src.id}@@`;
                            const srcCarryIds = new Set();
                            for (const ck of carryIds) {
                                if (ck.startsWith(srcPrefix)) srcCarryIds.add(ck.slice(srcPrefix.length));
                            }
                            finalData = mergePresetData(finalData, src.rawData, {
                                direction: 'new_base',
                                inheritSwitchState: i === 0 ? inheritSwitch : false,
                                keepSamplingParams: i === 0 ? keepParams : false,
                                carryPromptIds: srcCarryIds,
                                keepOldContentIds: i === 0 ? keepSourceContentIds : new Set(),
                                disableRiskyRegexes: riskyRegexCount > 0 && disableRiskyRegex,
                            });
                        }
                    } else if (baseMember.isIncoming && riskyRegexCount > 0 && disableRiskyRegex) {
                        finalData = mergePresetData(finalData, null, {
                            direction: 'new_base',
                            inheritSwitchState: false,
                            disableRiskyRegexes: true,
                        });
                    }

                    const needSaveBase = mergeOptions || baseMember.isIncoming;
                    const savedName = needSaveBase
                        ? await saveChatCompletionPreset(baseMember.name, finalData)
                        : baseMember.name;

                    let deletedCount = 0;
                    let wasActiveDeleted = false;
                    for (const delItem of deletableSources) {
                        if (isSameResourceName(delItem.name, savedName)) continue;
                        if (activeName && isSameResourceName(delItem.name, activeName)) {
                            wasActiveDeleted = true;
                        }
                        await deleteChatCompletionPreset(delItem.name);
                        deletedCount++;
                    }

                    if (wasActiveDeleted || (activeName && isSameResourceName(savedName, activeName) && needSaveBase)) {
                        activatePresetInSelectIfNeeded(savedName, wasActiveDeleted ? activeName : '');
                        activeName = savedName;
                    }

                    anyApplied = true;
                    notify('success', `已保留「${savedName}」${deletedCount > 0 ? `并清理 ${deletedCount} 个同源预设` : ''}`);

                    if (isImport) {
                        finish({ action: 'merged', handled: true });
                        close();
                        return;
                    }

                    // 馆内多组连续清理：若当前组仍有未勾选成员且 >=2 则更新组，否则直接移除已处理组并跳到下一组
                    const deletedIds = new Set(deletableSources.map(d => d.id));
                    const remainingMembers = cl.members.filter(m => !deletedIds.has(m.id)).map(m => (
                        m.id === baseMember.id ? buildPresetClusterMemberMeta(savedName, finalData, { isActive: m.isActive || wasActiveDeleted }) : m
                    ));
                    if (remainingMembers.length >= 2) {
                        cl.members = remainingMembers;
                        initClusterSelection(clusterIdx);
                    } else {
                        workingClusters.splice(clusterIdx, 1);
                        if (!workingClusters.length) {
                            finish(true);
                            close();
                            return;
                        }
                        initClusterSelection(Math.min(clusterIdx, workingClusters.length - 1));
                    }
                } finally {
                    busy = false;
                }
                if (body.isConnected) render();
            };

            if (deletableSources.length > 0) {
                const directCleanBtn = document.createElement('button');
                directCleanBtn.type = 'button';
                directCleanBtn.className = 'sts-btn sts-btn-danger';
                directCleanBtn.disabled = busy;
                directCleanBtn.textContent = `仅删勾选 (${deletableSources.length})`;
                directCleanBtn.onclick = safeAsync(() => executeGroupCommit({ mergeOptions: false }), '删除重复预设失败');
                actions.appendChild(directCleanBtn);
            }

            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-primary';
            mergeBtn.disabled = busy || checkedSources.length === 0;
            mergeBtn.textContent = deletableSources.length > 0 ? '合并并清理' : '合并至保留项';
            mergeBtn.onclick = safeAsync(() => executeGroupCommit({ mergeOptions: true }), '合并同源预设失败');
            actions.appendChild(mergeBtn);

            footer.append(statusSpan, actions);
        };

        render();
    });
}

async function scanPresetImportCandidates(newPreset, newName, settings) {
    const { list, activeName } = await fetchAllChatCompletionPresets();
    const threshold = Math.max(0.68, Number(settings.similarityThreshold) || 0.68);
    const hasPrompts = Array.isArray(newPreset.prompts);
    const fpNew = hasPrompts ? preparePresetFingerprint(newPreset, newName) : null;
    const candidates = [];
    for (const oldItem of list) {
        if (oldItem.name === 'Default') continue;
        if (!hasPrompts) {
            if (isSameResourceName(newName, oldItem.name)) {
                candidates.push({
                    ...oldItem,
                    sim: {
                        score: 1,
                        bodyScore: 1,
                        isExactName: true,
                        tier: 'duplicate',
                        autoSelectCleanup: true,
                        matchKind: 'exact',
                        reason: '内容重复 · 同名预设',
                    },
                });
            }
            continue;
        }
        const sim = evaluatePreparedPresetSimilarity(fpNew, preparePresetFingerprint(oldItem.data, oldItem.name));
        if (sim.isExactName || sim.score >= threshold) {
            candidates.push({ ...oldItem, sim });
        }
    }
    candidates.sort((a, b) => (
        Number(b.name === activeName) - Number(a.name === activeName)
        || Number(b.sim.autoSelectCleanup !== false) - Number(a.sim.autoSelectCleanup !== false)
        || b.sim.score - a.sim.score
        || b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' })
    ));
    return { newName, newPreset, candidates, activeName };
}

export async function processAuxiliaryPresetImport(input, file) {
    const apiId = input?.dataset?.presetManagerFile || '';
    let valid = null;
    try {
        valid = parseValidPresetForApi(await file.text(), apiId);
    } catch {
        valid = null;
    }
    if (!valid) {
        input.value = '';
        notify('warning', '不是有效的预设文件');
        return;
    }
    resumeNativeFileInput(input, ['change']);
}

export async function processPresetImport(input, file) {
    let rawText = '';
    try {
        rawText = await file.text();
    } catch {
        input.value = '';
        notify('warning', '读取预设文件失败');
        return;
    }
    const newPreset = parseValidPresetForApi(rawText, 'openai');
    const newName = String(file?.name || '').replace(/\.[^/.]+$/, '').trim();
    if (!newPreset || !newName) {
        input.value = '';
        notify('warning', '不是有效的预设文件');
        return;
    }

    const settings = getSettings();
    let plan = null;
    try {
        plan = await scanPresetImportCandidates(newPreset, newName, settings);
    } catch (err) {
        console.warn('[ST-Slimmer] 预设导入查重失败，已放行原生导入:', err);
    }
    if (!plan || !plan.candidates.length) {
        // 酒馆通过 input 读取预设文件，按原生顺序恢复 input 和 change。
        resumeNativeFileInput(input);
        return;
    }

    setPresetImportInProgress(true);
    try {
        const { candidates, activeName } = plan;
        const primarySim = candidates[0].sim;
        const cluster = {
            id: 'import_preset_cluster',
            title: extractSeriesDisplayName(newName),
            reason: primarySim.reason,
            tier: primarySim.tier || '',
            autoSelectCleanup: candidates.some(c => c.sim.autoSelectCleanup !== false),
            members: [
                buildPresetClusterMemberMeta(newName, newPreset, { isIncoming: true, id: '__incoming__' }),
                ...candidates.map(c => buildPresetClusterMemberMeta(c.name, c.data, {
                    isActive: c.name === activeName,
                    sim: c.sim,
                })),
            ],
        };

        const res = await openPresetGroupMergeModal({
            clusters: [cluster],
            activeName,
            isImport: true,
        });
        if (res?.action === 'coexist') {
            resumeNativeFileInput(input);
            return;
        }

        input.value = '';
        if (res?.handled) {
            cachedPresetScan = null;
        }
    } finally {
        setPresetImportInProgress(false);
    }
}
