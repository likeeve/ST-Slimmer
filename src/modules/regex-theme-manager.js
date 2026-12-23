/**
 * 正则与 UI 美化主题管家 v1.4
 * 1. 正则分域查重 + 高危回溯(ReDoS)/语法损坏体检 + 漏网脏标签补齐（去重打分自动扣减损坏与高危回溯项）；
 * 2. 前端正则 & 美化 CSS 双通道外链体检（同时覆盖外部图床与 @import/woff2 外链字体阻塞检测，支持「✂️ 剥离坏链 / ⏸ 禁用 / 🗑 删除」）；
 * 3. 切换预设/正则后 2.5s 静止防抖静默单次排查（指纹记忆每套配置只扫一次、弹窗互斥防撞车）；
 * 4. 同源美化 & 同名多版本正则「新旧双向覆盖合并」（智能置顶 :root 变量与 0↔1 显隐常驻开关差异）；
 * 5. 美化极简角落沙盒试穿胶囊（还原 / 删掉 / 应用）与免切换外链缩略图查错窗。
 */

import {
    apiPost,
    byteLength,
    downloadTextFile,
    escapeHtml,
    formatBytes,
    getSTContext,
    isGenerating,
    notify,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
    sanitizeFileName,
} from '../core/context.js';
import {
    analyzeRegexScriptRisk,
    applyCssSelectedOverrides,
    computeActiveRegexFingerprint,
    diffCssKeyTweaks,
    extractExternalAssets,
    fnv1aHash,
    parseRegexLiteral,
    recordCssBaseline,
    stripBrokenUrlsFromCode,
} from '../core/css-merge.js';
import { getSettings, saveSettings } from '../core/settings.js';
import {
    evaluatePreparedThemeSimilarity,
    evaluateThemeSimilarity,
    isSameResourceName,
    normalizeSkeletonName,
    prepareThemeFingerprint,
} from '../core/similarity.js';
import {
    applySafeThemeVariables,
    confirmModal,
    createCheckboxRow,
    openModal,
    refreshAllOpenModalThemes,
    renderMultiDeleteView,
} from '../core/ui-modal.js';
import { fetchAllChatCompletionPresets, saveChatCompletionPreset } from './preset-manager.js';

const POWER_USER_MODULE = '../../../../../power-user.js';

const PLACEMENT_NAMES = {
    0: 'MD显示',
    1: '用户输入',
    2: 'AI输出',
    3: '快捷命令',
    5: '世界书',
    6: '思维链',
};

function normalizeDepth(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function regexItemKey(script, idx) {
    return `${script?.id ?? ''}#${idx}`;
}

function appendHtml(el, html) {
    el.insertAdjacentHTML('beforeend', html);
}

// 常见容易漏发给 AI 浪费 Token 的冗余块特征规则
export const PROMPT_LEAK_RULES = [
    {
        id: 'html_comment',
        label: 'HTML 注释 <!-- -->',
        scriptName: '瘦身管家-不发送正文注释',
        findRegex: '/<!--[\\s\\S]*?-->/g',
    },
    {
        id: 'alt_comment',
        label: '异体注释 <-! > / <!- ->',
        scriptName: '瘦身管家-不发送异体注释',
        findRegex: '/(?:<-[!][^>]*?>|<!-(?!-)[\\s\\S]*?->)/g',
    },
    {
        id: 'thinking_tag',
        label: '<think>/<thinking> 思考块',
        scriptName: '瘦身管家-不发送thinking思考',
        findRegex: '/<think(?:ing)?\\b[\\s\\S]*?<\\/think(?:ing)?>/gi',
    },
    {
        id: 'style_tag',
        label: '<style> 美化样式块',
        scriptName: '瘦身管家-不发送style样式',
        findRegex: '/<style\\b[\\s\\S]*?<\\/style>/gi',
    },
    {
        id: 'image_tag',
        label: '<image> 生图提示块',
        scriptName: '瘦身管家-不发送image标签',
        findRegex: '/<image\\b[\\s\\S]*?<\\/image>/gi',
    },
].map((rule) => {
    const lit = parseRegexLiteral(rule.findRegex);
    return { ...rule, testRe: new RegExp(lit.source, lit.flags) };
});

export function buildRegexGroupSignature(script) {
    if (!script || typeof script !== 'object') return '';
    const rawFind = String(script.findRegex || '').trim();
    if (!rawFind) return '';
    const lit = parseRegexLiteral(rawFind);
    const corePattern = (lit ? lit.source : rawFind).replace(/\s+/g, ' ').trim();
    const flags = lit ? [...new Set(lit.flags.toLowerCase())].sort().join('') : '';
    const rep = String(script.replaceString ?? '').replace(/\r\n/g, '\n').trim();
    const modeTag = `${Boolean(script.markdownOnly)}:${Boolean(script.promptOnly)}`;
    const placement = Array.isArray(script.placement)
        ? [...new Set(script.placement.map(Number))].sort((a, b) => a - b).join(',')
        : '';
    const depthTag = `${normalizeDepth(script.minDepth) ?? ''}~${normalizeDepth(script.maxDepth) ?? ''}`;
    return `${corePattern}/${flags}@@${rep}@@${modeTag}@@${placement}@@${depthTag}`;
}

export function scoreRegexScriptQuality(script, indexInList = 0) {
    let score = 0;
    const reasons = [];

    // 联动健康风险评估：损坏或高危嵌套回溯正则大幅扣分，绝不在同名去重时被误推荐为保留项！
    const risk = analyzeRegexScriptRisk(script, { runMicroBench: false });
    if (risk.level === 'broken') {
        score -= 60;
        reasons.push(`${risk.tag}`);
    } else if (risk.level === 'warn') {
        score -= 28;
        reasons.push(`${risk.tag}`);
    }

    if (!script.disabled) {
        score += 25;
        reasons.push('启用中');
    }
    const findStr = String(script.findRegex || '');
    if (risk.level === 'ok' && /\[\\s\\S\]|\(\?:|\|/.test(findStr)) {
        score += 12;
        reasons.push('分支完善');
    }
    if (parseRegexLiteral(findStr)?.flags.toLowerCase().includes('i')) score += 4;
    if (Array.isArray(script.placement) && script.placement.length > 0) {
        score += 10 + Math.min(6, script.placement.length * 2);
        reasons.push('范围明确');
    }
    if (script.markdownOnly || script.promptOnly) {
        score += 10;
        reasons.push(script.markdownOnly ? '仅显示' : '仅发送');
    }
    if (normalizeDepth(script.minDepth) !== null || normalizeDepth(script.maxDepth) !== null) {
        score += 8;
        reasons.push('含深度');
    }
    if (Array.isArray(script.trimStrings) && script.trimStrings.filter(Boolean).length > 0) {
        score += 6;
    }
    const verMatch = /(?:v|ver)\s*(\d+)(?:\.(\d+))?/i.exec(String(script.scriptName || ''));
    if (verMatch) {
        const major = parseInt(verMatch[1], 10) || 0;
        const minor = parseInt(verMatch[2] || '0', 10) || 0;
        score += Math.min(20, major * 5 + Math.min(4.9, minor * 0.1));
        reasons.push(`v${major}${verMatch[2] ? '.' + minor : ''}`);
    }
    score += Math.min(10, indexInList * 0.25);
    return {
        score: Math.round(score * 10) / 10,
        reasonText: reasons.slice(0, 3).join(' · ') || '较新项',
        risk,
    };
}

export function detectDuplicateRegexGroups(regexList) {
    const list = Array.isArray(regexList) ? regexList : [];
    const bySig = new Map();
    const bySkeleton = new Map();

    list.forEach((script, idx) => {
        if (!script || typeof script !== 'object') return;
        const sig = buildRegexGroupSignature(script);
        if (!sig) return;
        if (!bySig.has(sig)) bySig.set(sig, []);
        bySig.get(sig).push({ script, idx });
    });

    const alreadyGroupedIdx = new Set();
    const groups = [];

    for (const [, entries] of bySig) {
        if (entries.length < 2) continue;
        entries.forEach(e => alreadyGroupedIdx.add(e.idx));
        groups.push({ matchType: '完全一致', entries });
    }

    // 同骨架名（去版本号后一致）的多版本正则归为同源组，支持一键去重或双向合并
    list.forEach((script, idx) => {
        if (!script || typeof script !== 'object' || alreadyGroupedIdx.has(idx)) return;
        const skel = normalizeSkeletonName(script.scriptName || '');
        if (!skel || skel.length < 2) return;
        if (!bySkeleton.has(skel)) bySkeleton.set(skel, []);
        bySkeleton.get(skel).push({ script, idx });
    });

    for (const [, entries] of bySkeleton) {
        if (entries.length < 2) continue;
        groups.push({ matchType: '同名多版本', entries });
    }

    return groups.map((grp, gIdx) => {
        const scored = grp.entries.map(({ script, idx }) => ({
            script,
            idx,
            key: regexItemKey(script, idx),
            eval: scoreRegexScriptQuality(script, idx),
        }));
        scored.sort((a, b) => b.eval.score - a.eval.score || b.idx - a.idx);
        return {
            groupId: `grp_${gIdx}`,
            matchType: grp.matchType,
            recommendedKey: scored[0].key,
            items: scored,
        };
    });
}

export function detectGlobalRedundantAgainstPreset(globalRegexList, presetRegexList) {
    const presetSigs = new Map();
    for (const pr of (Array.isArray(presetRegexList) ? presetRegexList : [])) {
        const sig = buildRegexGroupSignature(pr);
        if (sig && !presetSigs.has(sig)) presetSigs.set(sig, pr);
    }
    const redundant = [];
    (Array.isArray(globalRegexList) ? globalRegexList : []).forEach((gr, idx) => {
        const sig = buildRegexGroupSignature(gr);
        if (sig && presetSigs.has(sig)) {
            redundant.push({
                globalScript: gr,
                idx,
                key: regexItemKey(gr, idx),
                matchedPresetScript: presetSigs.get(sig),
            });
        }
    });
    return redundant;
}

export async function auditActiveChatPromptLeaks() {
    const ctx = getSTContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chat.length) return [];

    const regexEngine = await safeImport('../../../../regex/engine.js');
    const getRegexedString = regexEngine?.getRegexedString;

    const sendable = chat.filter(m => m && !m.is_system && typeof m.mes === 'string');
    const sentTexts = sendable.map((m, j) => {
        if (!m.mes || typeof getRegexedString !== 'function') return m.mes;
        try {
            const out = getRegexedString(m.mes, m.is_user ? 1 : 2, { isPrompt: true, depth: sendable.length - 1 - j });
            return typeof out === 'string' ? out : m.mes;
        } catch {
            return m.mes;
        }
    });

    const leaks = [];
    for (const rule of PROMPT_LEAK_RULES) {
        let floorHits = 0;
        let wastedBytes = 0;
        for (const sentText of sentTexts) {
            if (!sentText) continue;
            const matches = sentText.match(rule.testRe);
            if (matches && matches.length) {
                floorHits++;
                wastedBytes += matches.reduce((s, x) => s + byteLength(x), 0);
            }
        }
        if (floorHits > 0 && wastedBytes >= 24) {
            leaks.push({ ...rule, floorHits, wastedBytes });
        }
    }
    return leaks;
}

function getGlobalRegexArray() {
    const ctx = getSTContext();
    if (!ctx?.extensionSettings) return [];
    if (!Array.isArray(ctx.extensionSettings.regex)) ctx.extensionSettings.regex = [];
    return ctx.extensionSettings.regex;
}

function getActiveCharacterRegexMeta() {
    const ctx = getSTContext();
    const charId = ctx?.characterId;
    const charObj = (charId != null && !ctx?.groupId) ? ctx?.characters?.[charId] : null;
    if (!charObj?.avatar) return null;
    const scripts = charObj.data?.extensions?.regex_scripts;
    return {
        characterId: charId,
        avatar: charObj.avatar,
        name: charObj.name || charObj.avatar,
        scripts: Array.isArray(scripts) ? scripts : [],
    };
}

async function saveCharacterRegexList(charMeta, nextScripts) {
    const ctx = getSTContext();
    const charObj = ctx?.characters?.[charMeta.characterId];
    if (charObj?.data) {
        charObj.data.extensions = { ...(charObj.data.extensions || {}), regex_scripts: nextScripts };
    }
    if (typeof ctx?.writeExtensionField === 'function') {
        await ctx.writeExtensionField(charMeta.characterId, 'regex_scripts', nextScripts);
    } else {
        await apiPost('/api/characters/merge-attributes', {
            avatar: charMeta.avatar,
            data: { extensions: { regex_scripts: nextScripts } },
        });
    }
}

// ============================================================================
// 外链探测缓存与图片/字体双通道并发体检器（正则与美化共用）
// ============================================================================

const LEGACY_URL_CACHE_STORAGE_KEY = 'st_slimmer_theme_url_cache_v1';
const URL_CACHE_STORAGE_KEY = 'st_slimmer_url_hash_cache_v2';
const URL_CACHE_MAX = 600;

/**
 * 紧凑型 URL 连通性哈希缓存：仅持久化 8 字符 FNV-1a 指纹而非数百字符完整 URL，
 * 将 localStorage 占用从 ~150KB 压缩至 <8KB，并自动迁移清理旧版 v1 缓存键。
 */
const urlProbeCache = (() => {
    const map = new Map();
    const toKey = u => (/^[0-9a-f]{8}$/.test(String(u || '')) ? String(u) : fnv1aHash(String(u || '')));
    try {
        const ls = globalThis.localStorage;
        const rawV2 = ls?.getItem(URL_CACHE_STORAGE_KEY);
        if (rawV2) {
            const parsed = JSON.parse(rawV2);
            if (Array.isArray(parsed)) {
                for (const entry of parsed) {
                    if (Array.isArray(entry) && entry[0] && ['ok', 'bad', 'warn'].includes(entry[1])) {
                        map.set(String(entry[0]), entry[1]);
                    }
                }
            }
        }
        const rawV1 = ls?.getItem(LEGACY_URL_CACHE_STORAGE_KEY);
        if (rawV1) {
            try {
                const legacy = JSON.parse(rawV1);
                if (Array.isArray(legacy)) {
                    for (const entry of legacy) {
                        if (Array.isArray(entry) && entry[0] && ['ok', 'bad', 'warn'].includes(entry[1])) {
                            map.set(toKey(entry[0]), entry[1]);
                        }
                    }
                }
            } catch {}
            ls.removeItem(LEGACY_URL_CACHE_STORAGE_KEY);
            if (map.size > 0) {
                ls.setItem(URL_CACHE_STORAGE_KEY, JSON.stringify([...map.entries()].slice(-URL_CACHE_MAX)));
            }
        }
    } catch {}
    return {
        get size() { return map.size; },
        has(url) { return map.has(toKey(url)); },
        get(url) { return map.get(toKey(url)); },
        set(url, state) {
            const k = toKey(url);
            map.delete(k);
            map.set(k, state);
        },
        delete(url) { return map.delete(toKey(url)); },
        clear() { map.clear(); },
        entries() { return map.entries(); },
        [Symbol.iterator]() { return map.entries(); },
    };
})();

function setUrlProbeResult(url, state) {
    urlProbeCache.set(url, state);
}

function persistUrlProbeCache() {
    try {
        if (urlProbeCache.size === 0) {
            globalThis.localStorage?.removeItem(URL_CACHE_STORAGE_KEY);
            return;
        }
        const entries = [...urlProbeCache.entries()].slice(-URL_CACHE_MAX);
        globalThis.localStorage?.setItem(URL_CACHE_STORAGE_KEY, JSON.stringify(entries));
    } catch {}
}

function probeSingleImageUrl(url, timeoutMs = 3000, signal = null) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve('pending');
            return;
        }
        if (typeof Image === 'undefined') {
            resolve('warn');
            return;
        }
        const img = new Image();
        let done = false;
        let timer = null;
        const finish = (state) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
            img.onload = img.onerror = null;
            if (state !== 'ok') img.removeAttribute('src');
            resolve(state);
        };
        const onAbort = () => finish('pending');
        signal?.addEventListener?.('abort', onAbort, { once: true });
        timer = setTimeout(() => finish('timeout'), timeoutMs);
        img.referrerPolicy = 'no-referrer';
        img.onload = () => finish(img.naturalWidth > 0 ? 'ok' : 'warn');
        img.onerror = async () => {
            if (signal?.aborted) {
                finish('pending');
                return;
            }
            try {
                const ctrl = new AbortController();
                const t2 = setTimeout(() => ctrl.abort(), 1600);
                const res = await fetch(url, {
                    method: 'HEAD',
                    mode: 'cors',
                    credentials: 'omit',
                    referrerPolicy: 'no-referrer',
                    signal: ctrl.signal,
                }).finally(() => clearTimeout(t2));
                if (res.status === 404 || res.status === 410) {
                    finish('bad');
                    return;
                }
            } catch {}
            finish('warn');
        };
        img.src = url;
    });
}

/**
 * 探测外链字体 / @import 样式表 / 外部脚本的连通性与渲染阻塞耗时（Image 对象不可测字体）
 */
async function probeNonImageAssetUrl(url, timeoutMs = 3000, signal = null) {
    if (signal?.aborted) return 'pending';
    if (typeof fetch !== 'function') return 'warn';

    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort();
    signal?.addEventListener?.('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

    try {
        try {
            const res = await fetch(url, {
                method: 'GET',
                mode: 'cors',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal: ctrl.signal,
            });
            try { res.body?.cancel?.(); } catch {}
            if (res.status === 404 || res.status === 410) return 'bad';
            if (!res.ok && res.status >= 500) return 'warn';
            const cost = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            return cost > 2200 ? 'warn' : 'ok';
        } catch (err) {
            if (signal?.aborted) return 'pending';
            if (ctrl.signal.aborted) return 'warn'; // 已超时阻塞
            // 部分字体源未配 CORS 头：回退 no-cors 验证真实握手是否阻塞或断联
            await fetch(url, {
                method: 'GET',
                mode: 'no-cors',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal: ctrl.signal,
            });
            const cost = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            return cost > 2200 ? 'warn' : 'ok';
        }
    } catch {
        return signal?.aborted ? 'pending' : 'warn';
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onParentAbort);
    }
}

async function probeAssetQueue(assetQueue, { ctrl, isAlive, onProgress }) {
    const hostStats = new Map();
    const getHost = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
    let finished = 0;
    const total = assetQueue.length;
    let cursor = 0;

    const worker = async () => {
        while (!ctrl.signal.aborted && cursor < assetQueue.length) {
            if (!isAlive()) {
                ctrl.abort();
                break;
            }
            const { url, kind } = assetQueue[cursor++];
            const host = getHost(url);
            if (host && !hostStats.has(host)) hostStats.set(host, { ok: 0, fail: 0 });
            const hs = hostStats.get(host) || { ok: 0, fail: 0 };

            if (host && hs.ok === 0 && hs.fail >= 2) {
                setUrlProbeResult(url, 'warn');
            } else {
                const res = kind === 'image'
                    ? await probeSingleImageUrl(url, 3000, ctrl.signal)
                    : await probeNonImageAssetUrl(url, 3000, ctrl.signal);
                if (ctrl.signal.aborted || res === 'pending') break;
                if (res === 'ok') {
                    hs.ok++;
                    setUrlProbeResult(url, 'ok');
                } else if (res === 'bad') {
                    setUrlProbeResult(url, 'bad');
                } else {
                    hs.fail++;
                    setUrlProbeResult(url, 'warn');
                }
            }
            finished++;
            if (!ctrl.signal.aborted) onProgress?.(finished, total);
        }
    };

    try {
        await Promise.all(Array.from({ length: Math.min(6, assetQueue.length) }, () => worker()));
    } finally {
        persistUrlProbeCache();
    }
    return finished;
}

function summarizeAssetHealth(assets) {
    if (!assets.length) return { state: 'none', badCount: 0, warnCount: 0, checkedCount: 0, total: 0 };
    let badCount = 0;
    let warnCount = 0;
    let checkedCount = 0;
    for (const { url } of assets) {
        const st = urlProbeCache.get(url);
        if (!st) continue;
        checkedCount++;
        if (st === 'bad') badCount++;
        else if (st === 'warn') warnCount++;
    }
    if (checkedCount === 0) return null;
    const state = badCount > 0 ? 'bad' : warnCount > 0 ? 'warn' : (checkedCount === assets.length ? 'ok' : 'partial');
    return { state, badCount, warnCount, checkedCount, total: assets.length };
}

// ============================================================================
// 切换预设/正则后静默单次排查（2.5s 静止防抖 + 指纹记忆只扫一次 + 弹窗互斥锁）
// ============================================================================

let presetImportInProgress = false;
let silentGuardTimer = null;
let silentGuardSeq = 0;

export function setPresetImportInProgress(flag) {
    presetImportInProgress = Boolean(flag);
    if (presetImportInProgress && silentGuardTimer) {
        clearTimeout(silentGuardTimer);
        silentGuardTimer = null;
    }
}

export function isAnyModalOrPopupOpen() {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('.sts-modal-overlay, #sts-theme-tryon-pill, dialog.popup[open]')) return true;
    for (const el of document.querySelectorAll('.popup:not(dialog), #dialogue_popup')) {
        if (el.getClientRects().length > 0) {
            const cs = getComputedStyle(el);
            if (cs.display !== 'none' && cs.visibility !== 'hidden') return true;
        }
    }
    return false;
}

function rememberScannedFingerprint(fp) {
    if (!fp) return;
    const settings = getSettings();
    if (!Array.isArray(settings.scannedRegexFingerprints)) settings.scannedRegexFingerprints = [];
    if (settings.scannedRegexFingerprints.includes(fp)) return;
    settings.scannedRegexFingerprints.push(fp);
    if (settings.scannedRegexFingerprints.length > 80) {
        settings.scannedRegexFingerprints.splice(0, settings.scannedRegexFingerprints.length - 80);
    }
    saveSettings();
}

async function collectCurrentActiveRegexContext() {
    const ctx = getSTContext();
    const globals = getGlobalRegexArray();
    const charMeta = getActiveCharacterRegexMeta();
    let activePresetName = '';
    let presetScripts = [];

    // 优先通过酒馆内存 PresetManager 直接读取当前选中预设及其 regex_scripts（0 网络请求、免解析其余几十份预设 JSON）
    const pm = ctx?.getPresetManager?.('openai') || ctx?.getPresetManager?.();
    if (typeof document !== 'undefined') {
        const sel = document.getElementById('settings_preset_openai');
        if (sel instanceof HTMLSelectElement) {
            activePresetName = sel.options[sel.selectedIndex]?.textContent?.trim() || '';
        }
    }
    if (!activePresetName && pm) {
        try { activePresetName = pm.getSelectedPresetName?.() || ''; } catch {}
    }

    let gotFromPm = false;
    if (pm && typeof pm.readPresetExtensionField === 'function') {
        try {
            const raw = pm.readPresetExtensionField({ path: 'regex_scripts' });
            if (Array.isArray(raw)) presetScripts = raw;
            gotFromPm = true;
        } catch {}
    }

    if (!gotFromPm) {
        try {
            const res = await fetchAllChatCompletionPresets();
            activePresetName = activePresetName || res?.activeName || '';
            const found = (res?.list || []).find(p => p.name === activePresetName);
            if (Array.isArray(found?.data?.extensions?.regex_scripts)) {
                presetScripts = found.data.extensions.regex_scripts;
            }
        } catch {}
    }

    const allEnabled = [
        ...globals.filter(s => s && !s.disabled),
        ...presetScripts.filter(s => s && !s.disabled),
        ...(charMeta?.scripts || []).filter(s => s && !s.disabled),
    ];
    const scopeKey = `p:${activePresetName}|c:${charMeta?.avatar || ''}`;
    const fingerprint = computeActiveRegexFingerprint(scopeKey, allEnabled);
    return { globals, activePresetName, presetScripts, charMeta, fingerprint };
}

/**
 * 供预设导入合并完成后直接标记当前指纹为「已检」，防止导入后二次弹窗
 */
export async function markCurrentRegexStateScanned() {
    try {
        const { fingerprint } = await collectCurrentActiveRegexContext();
        rememberScannedFingerprint(fingerprint);
    } catch {}
}

/**
 * 调度 2.5s 静止防抖的后台正则静默检测（快速连续切预设时中间状态 0 扫描）
 */
export function scheduleSilentActiveRegexGuard(delayMs = 2500) {
    clearTimeout(silentGuardTimer);
    silentGuardTimer = null;
    if (!getSettings().silentRegexGuard || presetImportInProgress) return;

    const mySeq = ++silentGuardSeq;
    silentGuardTimer = setTimeout(() => {
        silentGuardTimer = null;
        const invoke = () => {
            if (mySeq !== silentGuardSeq) return;
            runSilentActiveRegexGuard(mySeq).catch(() => {});
        };
        if (typeof globalThis.requestIdleCallback === 'function') {
            globalThis.requestIdleCallback(invoke, { timeout: 2000 });
        } else {
            invoke();
        }
    }, delayMs);
}

async function runSilentActiveRegexGuard(seq) {
    const settings = getSettings();
    if (!settings.silentRegexGuard || presetImportInProgress || isGenerating()) return;
    // 当前有任何弹窗（如导入查重向导、酒馆原生启用绑定正则询问框）正在显示时礼让顺延，绝不抢弹双窗！
    if (isAnyModalOrPopupOpen()) {
        scheduleSilentActiveRegexGuard(2600);
        return;
    }

    const state = await collectCurrentActiveRegexContext();
    if (seq !== silentGuardSeq || presetImportInProgress || isAnyModalOrPopupOpen()) return;

    if (Array.isArray(settings.scannedRegexFingerprints) && settings.scannedRegexFingerprints.includes(state.fingerprint)) {
        return; // 该预设与启用正则组合已检测过且未发生变更，0 打扰秒过！
    }

    const findings = []; // { scopeLabel, script, tag, badgeType }
    const checkScope = (list, scopeLabel) => {
        for (const s of list) {
            if (!s || s.disabled) continue;
            const risk = analyzeRegexScriptRisk(s, { runMicroBench: true });
            if (risk.level === 'broken') {
                findings.push({ scopeLabel, script: s, tag: risk.tag, badgeType: 'danger' });
            } else if (risk.level === 'warn') {
                findings.push({ scopeLabel, script: s, tag: risk.tag, badgeType: 'warn' });
            }
        }
    };

    checkScope(state.globals, '全局');
    if (state.activePresetName) checkScope(state.presetScripts, `预设:${state.activePresetName}`);
    if (state.charMeta) checkScope(state.charMeta.scripts, `角色:${state.charMeta.name}`);

    // 检测全局与当前预设同时开启、且含非空替换内容（会重复包裹 HTML 导致前端卡片错乱）的冲突正则
    const activePresetSigs = new Set(
        state.presetScripts
            .filter(s => s && !s.disabled && String(s.replaceString || '').trim())
            .map(buildRegexGroupSignature)
            .filter(Boolean),
    );
    for (const gs of state.globals) {
        if (!gs || gs.disabled || !String(gs.replaceString || '').trim()) continue;
        const sig = buildRegexGroupSignature(gs);
        if (sig && activePresetSigs.has(sig)) {
            findings.push({ scopeLabel: '全局', script: gs, tag: '与当前预设重复生效', badgeType: 'warn' });
        }
    }

    // 无论有无问题均立即记入已扫指纹：没问题绝不吭声，有问题也只提醒这一次！
    rememberScannedFingerprint(state.fingerprint);

    if (!findings.length || seq !== silentGuardSeq || isAnyModalOrPopupOpen()) return;

    const { body, footer, close } = openModal({
        id: 'sts-modal-regex-guard',
        title: '<i class="fa-solid fa-triangle-exclamation"></i><span>启用正则异常</span>',
        size: 'compact',
    });

    const listHtml = findings.slice(0, 8).map(f => `
        <div class="sts-list-item">
            <div class="sts-list-main">
                <div class="sts-list-title">
                    <span class="sts-badge">${escapeHtml(f.scopeLabel)}</span>
                    <span>${escapeHtml(f.script.scriptName || '未命名')}</span>
                    <span class="sts-badge sts-badge-${f.badgeType}">${escapeHtml(f.tag)}</span>
                </div>
            </div>
        </div>
    `).join('');

    body.innerHTML = `
        <div class="sts-hint" style="margin-bottom:6px;" title="同一配置只提醒一次">发现 ${findings.length} 项异常：</div>
        <div class="sts-list" style="max-height:210px;">${listHtml}</div>
    `;

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';

    const ignoreBtn = document.createElement('button');
    ignoreBtn.type = 'button';
    ignoreBtn.className = 'sts-btn';
    ignoreBtn.textContent = '忽略';
    ignoreBtn.onclick = close;

    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = 'sts-btn';
    detailBtn.textContent = '打开体检';
    detailBtn.onclick = () => {
        close();
        openRegexCleanupModal('health');
    };

    const disableBtn = document.createElement('button');
    disableBtn.type = 'button';
    disableBtn.className = 'sts-btn sts-btn-primary';
    disableBtn.textContent = `禁用异常项 (${findings.length})`;
    disableBtn.onclick = safeAsync(async () => {
        disableBtn.disabled = true;
        let touchedPreset = false;
        let touchedChar = false;
        for (const f of findings) {
            f.script.disabled = true;
            if (f.scopeLabel.startsWith('预设:')) touchedPreset = true;
            if (f.scopeLabel.startsWith('角色:')) touchedChar = true;
        }
        getSTContext()?.saveSettingsDebounced?.();
        if (touchedPreset && state.activePresetName) {
            const res = await fetchAllChatCompletionPresets();
            const p = (res?.list || []).find(x => x.name === state.activePresetName);
            if (p?.data) await saveChatCompletionPreset(p.name, p.data);
        }
        if (touchedChar && state.charMeta) {
            await saveCharacterRegexList(state.charMeta, state.charMeta.scripts);
        }
        await markCurrentRegexStateScanned();
        notify('success', `已禁用 ${findings.length} 条异常/冲突正则`);
        close();
    }, '禁用异常正则失败');

    actions.append(ignoreBtn, detailBtn, disableBtn);
    footer.appendChild(actions);
}

// ============================================================================
// 正则同源双向覆盖合并弹窗（针对同名多版本正则组 & 导入同名正则）
// ============================================================================

export function mergeTwoRegexScripts(newScript, oldScript, {
    direction = 'new_base', // 'new_base' | 'old_base'
    inheritSwitchAndDepth = true,
    cssOverrides = new Map(),
    appendNewCssBlocks = true,
} = {}) {
    if (direction === 'old_base') {
        const out = structuredClone(oldScript);
        const { newOnlyBlocks } = diffCssKeyTweaks(newScript.replaceString || '', oldScript.replaceString || '');
        if (appendNewCssBlocks && newOnlyBlocks.length > 0 && /<style\b/i.test(out.replaceString || '')) {
            out.replaceString = applyCssSelectedOverrides(out.replaceString, null, newOnlyBlocks);
        }
        return out;
    }

    const out = structuredClone(newScript);
    if (inheritSwitchAndDepth) {
        if (typeof oldScript.disabled === 'boolean') out.disabled = oldScript.disabled;
        if (normalizeDepth(oldScript.minDepth) !== null) out.minDepth = oldScript.minDepth;
        if (normalizeDepth(oldScript.maxDepth) !== null) out.maxDepth = oldScript.maxDepth;
        if (Array.isArray(oldScript.placement) && oldScript.placement.length) out.placement = structuredClone(oldScript.placement);
    }
    if (cssOverrides.size > 0 && out.replaceString) {
        out.replaceString = applyCssSelectedOverrides(out.replaceString, cssOverrides);
    }
    return out;
}

function openRegexBidirectionalMergeModal({ itemA, itemB, onCommit }) {
    // 默认把列表后方（较新导入）或评分更高项作为「新」，另一项作为「旧」，支持一键互换
    let newer = itemA.idx >= itemB.idx ? itemA : itemB;
    let older = newer === itemA ? itemB : itemA;
    let direction = 'new_base';
    let inheritMeta = true;
    let appendBlocks = true;
    const pickedOverrides = new Map();
    let overridesSeeded = false;

    const { body, footer, close } = openModal({
        id: 'sts-modal-regex-merge',
        title: '<i class="fa-solid fa-layer-group"></i><span>同名正则合并</span>',
        size: 'wide',
    });

    const render = () => {
        body.replaceChildren();
        footer.replaceChildren();

        const cssDiff = diffCssKeyTweaks(newer.script.replaceString || '', older.script.replaceString || '');
        if (!overridesSeeded) {
            overridesSeeded = true;
            for (const d of cssDiff.diffs) {
                if (d.confirmedUserEdit) {
                    pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                }
            }
        }

        const roleBar = document.createElement('div');
        roleBar.className = 'sts-card';
        roleBar.innerHTML = `
            <div class="sts-row" style="justify-content:space-between;">
                <div style="font-size:13px;">
                    <strong>新版</strong>：${escapeHtml(newer.script.scriptName || '未命名')} &nbsp;｜&nbsp;
                    <strong>旧版</strong>：${escapeHtml(older.script.scriptName || '未命名')}
                </div>
                <button type="button" id="sts-swap-regex-role" class="sts-btn sts-btn-sm">⇄ 互换新旧</button>
            </div>
        `;
        roleBar.querySelector('#sts-swap-regex-role').onclick = () => {
            [newer, older] = [older, newer];
            pickedOverrides.clear();
            overridesSeeded = false;
            render();
        };
        body.appendChild(roleBar);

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

        const optCard = document.createElement('div');
        optCard.className = 'sts-card';

        if (direction === 'new_base') {
            const metaRow = createCheckboxRow('继承旧版开关、深度与作用位置', inheritMeta);
            metaRow.cb.onchange = () => { inheritMeta = metaRow.cb.checked; };
            optCard.appendChild(metaRow.lbl);

            if (cssDiff.diffs.length > 0) {
                const sub = document.createElement('div');
                sub.className = 'sts-section-title';
                sub.style.marginTop = '8px';
                sub.textContent = '样式差异（勾选保留旧值）：';
                optCard.appendChild(sub);

                const list = document.createElement('div');
                list.className = 'sts-list';
                list.style.maxHeight = '180px';
                for (const d of cssDiff.diffs) {
                    const row = document.createElement('label');
                    row.className = 'sts-list-item';
                    row.style.cursor = 'pointer';
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.checked = pickedOverrides.has(d.key);
                    cb.onchange = () => {
                        if (cb.checked) pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                        else pickedOverrides.delete(d.key);
                    };
                    const main = document.createElement('div');
                    main.className = 'sts-list-main';
                    main.innerHTML = `
                        <div class="sts-list-title">
                            <span class="sts-badge ${d.priority <= 1 ? 'sts-badge-warn' : ''}">${escapeHtml(d.badge)}</span>
                            <code>${escapeHtml(d.selector)} → ${escapeHtml(d.prop)}</code>
                        </div>
                        <div class="sts-list-sub">旧：<code>${escapeHtml(d.oldVal.slice(0, 50))}</code> ｜ 新：<code>${escapeHtml(d.newVal.slice(0, 50))}</code></div>
                    `;
                    row.append(cb, main);
                    list.appendChild(row);
                }
                optCard.appendChild(list);
            }
        } else {
            const info = document.createElement('div');
            info.className = 'sts-hint';
            info.textContent = '保留旧版正则与设置，删除多余新版。';
            optCard.appendChild(info);
            if (cssDiff.newOnlyBlocks.length > 0) {
                const addRow = createCheckboxRow(`并入新版新增样式块 (${cssDiff.newOnlyBlocks.length})`, appendBlocks);
                addRow.cb.onchange = () => { appendBlocks = addRow.cb.checked; };
                optCard.appendChild(addRow.lbl);
            }
        }
        body.appendChild(optCard);

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = close;

        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'sts-btn sts-btn-primary';
        okBtn.textContent = direction === 'new_base' ? '合并至新版并删旧' : '保留旧版并删新';
        okBtn.onclick = safeAsync(async () => {
            okBtn.disabled = true;
            const mergedScript = mergeTwoRegexScripts(newer.script, older.script, {
                direction,
                inheritSwitchAndDepth: inheritMeta,
                cssOverrides: pickedOverrides,
                appendNewCssBlocks: appendBlocks,
            });
            const keepTarget = direction === 'new_base' ? newer : older;
            const removeTarget = direction === 'new_base' ? older : newer;
            await onCommit({ keepIdx: keepTarget.idx, removeIdx: removeTarget.idx, mergedScript });
            close();
        }, '正则合并失败');

        actions.append(cancelBtn, okBtn);
        footer.appendChild(actions);
    };

    render();
}

function formatRegexDetailHtml(script) {
    const placements = (Array.isArray(script.placement) ? script.placement : [])
        .map(p => PLACEMENT_NAMES[p] || `位置${p}`)
        .join('、') || '默认';
    const minD = normalizeDepth(script.minDepth);
    const maxD = normalizeDepth(script.maxDepth);
    const flags = [
        script.disabled ? '已禁用' : '启用中',
        script.markdownOnly ? '仅显示' : '',
        script.promptOnly ? '仅发送' : '',
        (minD !== null || maxD !== null) ? `深度:${minD ?? 0}~${maxD ?? '∞'}` : '',
    ].filter(Boolean).join(' ｜ ');

    return `
        <div class="sts-hint" style="margin:4px 0;">位置：${escapeHtml(placements)} ｜ ${escapeHtml(flags)}</div>
        <div class="sts-diff-grid">
            <div><small class="sts-hint">查找正则</small><pre class="sts-pre">${escapeHtml(script.findRegex || '')}</pre></div>
            <div><small class="sts-hint">替换内容</small><pre class="sts-pre">${escapeHtml(script.replaceString || '（空）')}</pre></div>
        </div>
    `;
}

function createKeyCheckbox(keySet, key, onToggle) {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = keySet.has(key);
    cb.onchange = () => {
        if (cb.checked) keySet.add(key);
        else keySet.delete(key);
        onToggle();
    };
    return cb;
}

/**
 * 原地渲染「正则分域查重、前端外链/字体阻塞体检与高危回溯排查」视图
 */
export async function renderRegexCleanupView(body, footer, { onClose, initialTab = 'global' } = {}) {
    body.innerHTML = `<div class="sts-view-stage sts-empty">正在扫描正则配置…</div>`;
    footer.replaceChildren();

    const ctx = getSTContext();
    let presets = [];
    let activePresetName = '';
    try {
        const res = await fetchAllChatCompletionPresets();
        presets = Array.isArray(res?.list) ? res.list : [];
        activePresetName = res?.activeName || '';
    } catch {}
    if (!body.isConnected) return;
    const presetsWithRegex = presets.filter(p => Array.isArray(p.data?.extensions?.regex_scripts) && p.data.extensions.regex_scripts.length > 0);

    let scopeTab = initialTab || 'global'; // 'global' | 'global_vs_preset' | 'preset_internal' | 'assets' | 'health'
    let selectedPresetName = presetsWithRegex.find(p => p.name === activePresetName)?.name || presetsWithRegex[0]?.name || '';
    const toDeleteKeys = new Set();
    let renderSeq = 0;
    let busy = false;
    let assetScanCtrl = null;

    body.replaceChildren();
    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    const tabs = document.createElement('div');
    tabs.className = 'sts-tabs';
    const tabDefs = [
        ['global', '全局查重'],
        ['global_vs_preset', '预设残留'],
        ['preset_internal', '预设内查重'],
        ['assets', '外链/字体'],
        ['health', '异常/回溯'],
    ];
    for (const [val, label] of tabDefs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `sts-tab ${scopeTab === val ? 'active' : ''}`;
        b.textContent = label;
        b.onclick = () => {
            if (busy) return;
            assetScanCtrl?.abort();
            scopeTab = val;
            toDeleteKeys.clear();
            for (const c of tabs.children) c.classList.remove('active');
            b.classList.add('active');
            renderView();
        };
        tabs.appendChild(b);
    }

    const contentWrap = document.createElement('div');
    stage.append(tabs, contentWrap);
    body.appendChild(stage);

    const statusSpan = document.createElement('span');
    statusSpan.className = 'sts-footer-status';
    const footerActions = document.createElement('div');
    footerActions.className = 'sts-footer-actions';

    const autoPickBtn = document.createElement('button');
    autoPickBtn.type = 'button';
    autoPickBtn.className = 'sts-btn sts-btn-sm';
    autoPickBtn.textContent = '勾选多余项';

    const stripUrlsBtn = document.createElement('button');
    stripUrlsBtn.type = 'button';
    stripUrlsBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
    stripUrlsBtn.style.display = 'none';
    stripUrlsBtn.textContent = '剥离坏链';
    stripUrlsBtn.title = '保留排版，仅移除选中正则里的失效/阻塞外链';

    const disableSelBtn = document.createElement('button');
    disableSelBtn.type = 'button';
    disableSelBtn.className = 'sts-btn sts-btn-sm';
    disableSelBtn.style.display = 'none';
    disableSelBtn.textContent = '禁用勾选';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-btn';
    closeBtn.textContent = '关闭';
    closeBtn.onclick = () => {
        assetScanCtrl?.abort();
        onClose?.();
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'sts-btn sts-btn-danger';
    delBtn.disabled = true;

    footerActions.append(autoPickBtn, stripUrlsBtn, disableSelBtn, closeBtn, delBtn);
    footer.append(statusSpan, footerActions);

    // 跨作用域条目表（供 assets 与 health 页按统一复合键批量禁用/剥离/删除）
    let scopedEntryLookup = new Map(); // compositeKey -> { scope: 'global'|'preset'|'char', presetObj?, charMeta?, script, idx }

    function updateFooterCount() {
        const cnt = toDeleteKeys.size;
        statusSpan.textContent = `已选 ${cnt} 条`;
        delBtn.textContent = cnt > 0 ? `删除 (${cnt})` : '删除勾选';
        delBtn.disabled = busy || cnt === 0;
        disableSelBtn.disabled = busy || cnt === 0;
        stripUrlsBtn.disabled = busy || cnt === 0;
    }

    function appendEmptyCard(text) {
        const card = document.createElement('div');
        card.className = 'sts-card sts-empty';
        card.textContent = text;
        contentWrap.appendChild(card);
    }

    async function persistScopedChanges(touchedScopes, { deletedCompositeKeys = null } = {}) {
        if (deletedCompositeKeys?.size) {
            if (touchedScopes.has('global')) {
                const globals = getGlobalRegexArray();
                for (let i = globals.length - 1; i >= 0; i--) {
                    if (deletedCompositeKeys.has(`global:${regexItemKey(globals[i], i)}`)) globals.splice(i, 1);
                }
            }
            for (const pName of touchedScopes) {
                if (!pName.startsWith('preset:')) continue;
                const realName = pName.slice(7);
                const pObj = presetsWithRegex.find(p => p.name === realName);
                const arr = pObj?.data?.extensions?.regex_scripts;
                if (Array.isArray(arr)) {
                    const kept = arr.filter((s, idx) => !deletedCompositeKeys.has(`preset:${realName}:${regexItemKey(s, idx)}`));
                    const nextData = { ...pObj.data, extensions: { ...pObj.data.extensions, regex_scripts: kept } };
                    await saveChatCompletionPreset(pObj.name, nextData);
                    pObj.data = nextData;
                }
            }
            if (touchedScopes.has('char')) {
                const charMeta = getActiveCharacterRegexMeta();
                if (charMeta) {
                    const kept = charMeta.scripts.filter((s, idx) => !deletedCompositeKeys.has(`char:${regexItemKey(s, idx)}`));
                    await saveCharacterRegexList(charMeta, kept);
                }
            }
        } else {
            for (const sc of touchedScopes) {
                if (sc.startsWith('preset:')) {
                    const pObj = presetsWithRegex.find(p => p.name === sc.slice(7));
                    if (pObj?.data) await saveChatCompletionPreset(pObj.name, pObj.data);
                } else if (sc === 'char') {
                    const charMeta = getActiveCharacterRegexMeta();
                    if (charMeta) await saveCharacterRegexList(charMeta, charMeta.scripts);
                }
            }
        }
        if (touchedScopes.has('global')) ctx?.saveSettingsDebounced?.();
        await markCurrentRegexStateScanned();
    }

    function renderDuplicateGroupsUI(groups, scopeNoticeHtml, onCommitPairMerge) {
        contentWrap.replaceChildren();
        const notice = document.createElement('div');
        notice.className = 'sts-alert';
        notice.innerHTML = scopeNoticeHtml;
        contentWrap.appendChild(notice);

        if (!groups.length) {
            appendEmptyCard('当前作用域内无重复正则');
            autoPickBtn.style.display = 'none';
            updateFooterCount();
            return;
        }

        autoPickBtn.style.display = '';
        autoPickBtn.onclick = () => {
            toDeleteKeys.clear();
            for (const g of groups) {
                for (const it of g.items) {
                    if (it.key !== g.recommendedKey) toDeleteKeys.add(it.key);
                }
            }
            renderView();
        };

        for (const grp of groups) {
            const card = document.createElement('div');
            card.className = 'sts-card';
            const head = document.createElement('div');
            head.className = 'sts-row';
            head.style.justifyContent = 'space-between';
            head.innerHTML = `<div class="sts-section-title" style="margin:0;">重复组（${grp.items.length} 条）· <span class="sts-hint" style="font-weight:400;">${escapeHtml(grp.matchType)}</span></div>`;

            // 同名多版本组提供「🔄 双向合并」按钮
            if (grp.items.length >= 2 && typeof onCommitPairMerge === 'function') {
                const mergePairBtn = document.createElement('button');
                mergePairBtn.type = 'button';
                mergePairBtn.className = 'sts-btn sts-btn-sm';
                mergePairBtn.textContent = '双向合并';
                mergePairBtn.onclick = () => {
                    openRegexBidirectionalMergeModal({
                        itemA: grp.items[0],
                        itemB: grp.items[1],
                        onCommit: onCommitPairMerge,
                    });
                };
                head.appendChild(mergePairBtn);
            }
            card.appendChild(head);

            for (const item of grp.items) {
                const isRec = item.key === grp.recommendedKey;
                const risk = item.eval.risk;
                const boxWrap = document.createElement('div');
                boxWrap.style.cssText = 'border-top:1px solid var(--sts-border);padding:7px 0;';

                const lbl = document.createElement('label');
                lbl.className = 'sts-row';
                lbl.style.cursor = 'pointer';

                const cb = createKeyCheckbox(toDeleteKeys, item.key, updateFooterCount);
                const riskBadge = risk?.level === 'broken'
                    ? `<span class="sts-badge sts-badge-danger">${escapeHtml(risk.tag)}</span>`
                    : (risk?.level === 'warn' ? `<span class="sts-badge sts-badge-warn">${escapeHtml(risk.tag)}</span>` : '');

                const titleHtml = document.createElement('span');
                titleHtml.className = 'sts-list-title';
                titleHtml.innerHTML = `
                    <span>${escapeHtml(item.script.scriptName || '未命名正则')}</span>
                    ${isRec ? `<span class="sts-badge sts-badge-good" title="${escapeHtml(item.eval.reasonText)}">推荐</span>` : `<span class="sts-badge">评分 ${item.eval.score}</span>`}
                    ${riskBadge}
                `;
                lbl.append(cb, titleHtml);

                const detailFold = document.createElement('details');
                detailFold.innerHTML = `<summary class="sts-hint">查看详情</summary>${formatRegexDetailHtml(item.script)}`;

                boxWrap.append(lbl, detailFold);
                card.appendChild(boxWrap);
            }
            contentWrap.appendChild(card);
        }
        updateFooterCount();
    }

    function renderPresetPickerBar() {
        const bar = document.createElement('div');
        bar.className = 'sts-row';
        bar.style.marginBottom = '8px';
        bar.innerHTML = `<span class="sts-section-title" style="margin:0;">预设：</span>`;
        const sel = document.createElement('select');
        sel.className = 'sts-select';
        sel.style.flex = '1';
        for (const p of presetsWithRegex) {
            const o = document.createElement('option');
            o.value = p.name;
            o.textContent = `${p.name}${p.name === activePresetName ? ' (当前)' : ''} · ${p.data.extensions.regex_scripts.length} 条`;
            if (p.name === selectedPresetName) o.selected = true;
            sel.appendChild(o);
        }
        sel.onchange = () => {
            selectedPresetName = sel.value;
            toDeleteKeys.clear();
            renderView();
        };
        bar.appendChild(sel);
        return bar;
    }

    function collectAllScopedRegexEntries() {
        const entries = [];
        scopedEntryLookup = new Map();

        getGlobalRegexArray().forEach((s, idx) => {
            if (!s || typeof s !== 'object') return;
            const cKey = `global:${regexItemKey(s, idx)}`;
            const obj = { cKey, scope: 'global', scopeTag: '全局', scopeKey: 'global', script: s, idx };
            scopedEntryLookup.set(cKey, obj);
            entries.push(obj);
        });

        const activeP = presetsWithRegex.find(p => p.name === (selectedPresetName || activePresetName));
        if (activeP) {
            (activeP.data?.extensions?.regex_scripts || []).forEach((s, idx) => {
                if (!s || typeof s !== 'object') return;
                const cKey = `preset:${activeP.name}:${regexItemKey(s, idx)}`;
                const obj = { cKey, scope: 'preset', scopeTag: `预设:${activeP.name}`, scopeKey: `preset:${activeP.name}`, presetObj: activeP, script: s, idx };
                scopedEntryLookup.set(cKey, obj);
                entries.push(obj);
            });
        }

        const charMeta = getActiveCharacterRegexMeta();
        if (charMeta) {
            charMeta.scripts.forEach((s, idx) => {
                if (!s || typeof s !== 'object') return;
                const cKey = `char:${regexItemKey(s, idx)}`;
                const obj = { cKey, scope: 'char', scopeTag: `角色:${charMeta.name}`, scopeKey: 'char', charMeta, script: s, idx };
                scopedEntryLookup.set(cKey, obj);
                entries.push(obj);
            });
        }
        return entries;
    }

    function renderAssetsTab() {
        contentWrap.replaceChildren();
        autoPickBtn.style.display = 'none';
        stripUrlsBtn.style.display = '';
        disableSelBtn.style.display = '';

        if (presetsWithRegex.length > 0) {
            contentWrap.appendChild(renderPresetPickerBar());
        }

        const allScoped = collectAllScopedRegexEntries();
        const assetRows = [];
        const uniqueAssetsMap = new Map(); // url -> kind

        for (const entry of allScoped) {
            const assets = extractExternalAssets(entry.script.replaceString || '');
            if (!assets.length) continue;
            for (const a of assets) {
                if (!uniqueAssetsMap.has(a.url)) uniqueAssetsMap.set(a.url, a.kind);
            }
            const health = summarizeAssetHealth(assets);
            assetRows.push({ ...entry, assets, health });
        }

        const allAssets = [...uniqueAssetsMap.entries()].map(([url, kind]) => ({ url, kind }));
        const unchecked = allAssets.filter(a => !urlProbeCache.has(a.url));

        const toolBar = document.createElement('div');
        toolBar.className = 'sts-row';
        toolBar.style.cssText = 'justify-content:space-between;margin-bottom:8px;';
        const infoSpan = document.createElement('span');
        infoSpan.className = 'sts-hint';
        infoSpan.textContent = allAssets.length
            ? `共 ${allAssets.length} 条外链（已检 ${allAssets.length - unchecked.length}）`
            : '正则中无外部图床或字体';

        const btnBox = document.createElement('div');
        btnBox.className = 'sts-row';
        btnBox.style.margin = '0';

        const probeBtn = document.createElement('button');
        probeBtn.type = 'button';
        probeBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        probeBtn.disabled = allAssets.length === 0;
        probeBtn.textContent = unchecked.length > 0 ? `检测外链 (${unchecked.length})` : '重新检测';

        const pickBadBtn = document.createElement('button');
        pickBadBtn.type = 'button';
        pickBadBtn.className = 'sts-btn sts-btn-sm';
        pickBadBtn.textContent = '勾选异常项';
        pickBadBtn.onclick = () => {
            toDeleteKeys.clear();
            for (const r of assetRows) {
                if (r.health?.state === 'bad' || r.health?.state === 'warn') toDeleteKeys.add(r.cKey);
            }
            renderAssetsTab();
        };

        btnBox.append(probeBtn, pickBadBtn);
        toolBar.append(infoSpan, btnBox);
        contentWrap.appendChild(toolBar);

        probeBtn.onclick = safeAsync(async () => {
            if (assetScanCtrl) {
                assetScanCtrl.abort();
                return;
            }
            if (unchecked.length === 0) {
                for (const a of allAssets) urlProbeCache.delete(a.url);
            }
            const queue = allAssets.filter(a => !urlProbeCache.has(a.url));
            if (!queue.length) return;

            const ctrl = new AbortController();
            assetScanCtrl = ctrl;
            probeBtn.textContent = `停止 (0/${queue.length})`;
            try {
                await probeAssetQueue(queue, {
                    ctrl,
                    isAlive: () => toolBar.isConnected && scopeTab === 'assets',
                    onProgress: (done, total) => {
                        probeBtn.textContent = `停止 (${done}/${total})`;
                    },
                });
            } finally {
                if (assetScanCtrl === ctrl) assetScanCtrl = null;
            }
            if (toolBar.isConnected && scopeTab === 'assets') renderAssetsTab();
        }, '前端外链体检异常');

        if (!assetRows.length) {
            appendEmptyCard('没有含外链的前端正则');
            updateFooterCount();
            return;
        }

        const listCard = document.createElement('div');
        listCard.className = 'sts-list';
        for (const r of assetRows) {
            const fontCnt = r.assets.filter(a => a.kind === 'font').length;
            const imgCnt = r.assets.filter(a => a.kind === 'image').length;
            const row = document.createElement('div');
            row.className = 'sts-list-item';

            const cb = createKeyCheckbox(toDeleteKeys, r.cKey, updateFooterCount);
            const main = document.createElement('div');
            main.className = 'sts-list-main';

            const h = r.health;
            const healthBadge = h?.state === 'bad'
                ? `<span class="sts-badge sts-badge-danger">失效 ${h.badCount}</span>`
                : h?.state === 'warn'
                    ? `<span class="sts-badge sts-badge-warn">阻塞 ${h.warnCount}</span>`
                    : h?.state === 'ok'
                        ? `<span class="sts-badge sts-badge-good">正常</span>`
                        : '';

            const urlLines = r.assets.map((a) => {
                const st = urlProbeCache.get(a.url);
                const icon = st === 'bad' ? '<span class="sts-dot sts-dot-danger"></span>' : st === 'warn' ? '<span class="sts-dot sts-dot-warn"></span>' : st === 'ok' ? '<span class="sts-dot sts-dot-on"></span>' : '<span class="sts-dot sts-dot-off"></span>';
                const kindTag = a.kind === 'font' ? '[字体/CSS]' : a.kind === 'script' ? '[脚本]' : '[图床]';
                return `<div>${icon} <b>${kindTag}</b> ${escapeHtml(a.url)}</div>`;
            }).join('');

            main.innerHTML = `
                <div class="sts-list-title">
                    <span class="sts-badge">${escapeHtml(r.scopeTag)}</span>
                    <span>${escapeHtml(r.script.scriptName || '未命名前端正则')}</span>
                    ${r.script.disabled ? '<span class="sts-badge">已禁用</span>' : ''}
                    ${fontCnt ? `<span class="sts-badge">字体 ${fontCnt}</span>` : ''}
                    ${imgCnt ? `<span class="sts-badge">图 ${imgCnt}</span>` : ''}
                    ${healthBadge}
                </div>
                <details style="margin-top:3px;">
                    <summary class="sts-hint">外链明细 (${r.assets.length})</summary>
                    <div class="sts-hint" style="margin-top:4px;word-break:break-all;">${urlLines}</div>
                </details>
            `;
            row.append(cb, main);
            listCard.appendChild(row);
        }
        contentWrap.appendChild(listCard);
        updateFooterCount();
    }

    async function renderHealthTab(seq) {
        contentWrap.replaceChildren();
        autoPickBtn.style.display = 'none';
        stripUrlsBtn.style.display = 'none';
        disableSelBtn.style.display = '';

        if (presetsWithRegex.length > 0) {
            contentWrap.appendChild(renderPresetPickerBar());
        }

        const allScoped = collectAllScopedRegexEntries();
        const riskyItems = [];
        for (const entry of allScoped) {
            const risk = analyzeRegexScriptRisk(entry.script, { runMicroBench: !entry.script.disabled });
            if (risk.level === 'broken' || (risk.level === 'warn' && !entry.script.disabled)) {
                riskyItems.push({ ...entry, risk });
            }
        }

        const riskCard = document.createElement('div');
        riskCard.className = 'sts-card';
        riskCard.innerHTML = `<div class="sts-section-title" title="范围：全局 + 当前预设 + 当前角色">损坏与高危回溯正则</div>`;
        if (!riskyItems.length) {
            appendHtml(riskCard, `<div style="font-size:13px;color:var(--sts-good);">未发现语法报错或高危回溯正则。</div>`);
        } else {
            for (const item of riskyItems) {
                const row = document.createElement('label');
                row.className = 'sts-list-item';
                row.style.cursor = 'pointer';
                const cb = createKeyCheckbox(toDeleteKeys, item.cKey, updateFooterCount);
                const isBroken = item.risk.level === 'broken';
                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title">
                        <span class="sts-badge">${escapeHtml(item.scopeTag)}</span>
                        <span>${escapeHtml(item.script.scriptName || '未命名')}</span>
                        <span class="sts-badge sts-badge-${isBroken ? 'danger' : 'warn'}">${escapeHtml(item.risk.tag)}</span>
                    </div>
                    <div class="sts-list-sub">${escapeHtml(item.risk.detail)} · <code>${escapeHtml((item.script.findRegex || '(空)').slice(0, 90))}</code></div>
                `;
                row.append(cb, main);
                riskCard.appendChild(row);
            }
        }
        contentWrap.appendChild(riskCard);
        updateFooterCount();

        // 2. 当前会话漏网标签扫描
        const leakCard = document.createElement('div');
        leakCard.className = 'sts-card';
        leakCard.innerHTML = `<div class="sts-section-title">当前聊天漏发标签</div>`;
        let leaks = [];
        try {
            leaks = await auditActiveChatPromptLeaks();
        } catch {}
        if (seq !== renderSeq || !contentWrap.isConnected) return;

        if (!ctx?.chat?.length) {
            appendHtml(leakCard, `<div class="sts-hint">进入聊天后可检测。</div>`);
        } else if (!leaks.length) {
            appendHtml(leakCard, `<div style="font-size:13px;color:var(--sts-good);">发送上下文中无漏发标签。</div>`);
        } else {
            for (const lk of leaks) {
                const row = document.createElement('div');
                row.className = 'sts-list-item';
                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title">
                        <span>${escapeHtml(lk.label)}</span>
                        <span class="sts-badge sts-badge-warn">漏发 ${lk.floorHits} 楼 · ${formatBytes(lk.wastedBytes)}</span>
                    </div>
                `;
                const addFixBtn = document.createElement('button');
                addFixBtn.type = 'button';
                addFixBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
                addFixBtn.textContent = '＋ 补防发正则';
                addFixBtn.onclick = () => {
                    if (!ctx?.extensionSettings) return;
                    addFixBtn.disabled = true;
                    const globals = getGlobalRegexArray();
                    const existing = globals.find(s => s && s.promptOnly === true && String(s.findRegex || '').trim() === lk.findRegex);
                    if (existing) {
                        if (existing.disabled) {
                            existing.disabled = false;
                            ctx.saveSettingsDebounced?.();
                            toDeleteKeys.clear();
                            notify('success', `已重新启用：${existing.scriptName || lk.scriptName}`);
                            renderView();
                        } else {
                            addFixBtn.disabled = false;
                            notify('info', '该防发正则已存在并启用，若仍检出漏发请确认酒馆内置 Regex 扩展未被关闭');
                        }
                        return;
                    }
                    const uid = globalThis.crypto?.randomUUID?.() || `sts_leak_${lk.id}_${Date.now()}`;
                    globals.push({
                        id: uid,
                        scriptName: lk.scriptName,
                        findRegex: lk.findRegex,
                        replaceString: '',
                        trimStrings: [],
                        placement: [1, 2],
                        disabled: false,
                        markdownOnly: false,
                        promptOnly: true,
                        runOnEdit: false,
                        substituteRegex: 0,
                        minDepth: null,
                        maxDepth: null,
                    });
                    ctx.saveSettingsDebounced?.();
                    toDeleteKeys.clear();
                    notify('success', `已添加：${lk.scriptName}`);
                    renderView();
                };
                row.append(main, addFixBtn);
                leakCard.appendChild(row);
            }
        }
        contentWrap.appendChild(leakCard);
    }

    function renderView() {
        const seq = ++renderSeq;
        delBtn.style.display = '';
        stripUrlsBtn.style.display = 'none';
        disableSelBtn.style.display = 'none';

        if (scopeTab === 'assets') {
            renderAssetsTab();
            return;
        }
        if (scopeTab === 'health') {
            renderHealthTab(seq).catch(err => console.error('[ST-Slimmer] 体检页渲染失败:', err));
            return;
        }

        if (scopeTab === 'global') {
            const globals = getGlobalRegexArray();
            renderDuplicateGroupsUI(
                detectDuplicateRegexGroups(globals),
                `扫描 <strong>全局正则（${globals.length} 条）</strong>，不含预设正则。`,
                async ({ keepIdx, removeIdx, mergedScript }) => {
                    globals[keepIdx] = mergedScript;
                    globals.splice(removeIdx, 1);
                    toDeleteKeys.clear();
                    ctx?.saveSettingsDebounced?.();
                    await markCurrentRegexStateScanned();
                    notify('success', '已合并同名全局正则并清理多余项');
                    renderView();
                },
            );
            return;
        }

        if (!presetsWithRegex.length) {
            contentWrap.replaceChildren();
            appendEmptyCard('馆内暂无附带绑定正则的预设。');
            autoPickBtn.style.display = 'none';
            updateFooterCount();
            return;
        }

        const targetPreset = presetsWithRegex.find(p => p.name === selectedPresetName) || presetsWithRegex[0];
        selectedPresetName = targetPreset.name;
        const presetScripts = targetPreset.data.extensions.regex_scripts || [];

        if (scopeTab === 'preset_internal') {
            renderDuplicateGroupsUI(
                detectDuplicateRegexGroups(presetScripts),
                `检查预设 <strong>${escapeHtml(targetPreset.name)}</strong> 内部 ${presetScripts.length} 条绑定正则。`,
                async ({ keepIdx, removeIdx, mergedScript }) => {
                    const nextArr = presetScripts.slice();
                    nextArr[keepIdx] = mergedScript;
                    nextArr.splice(removeIdx, 1);
                    toDeleteKeys.clear();
                    const newData = { ...targetPreset.data, extensions: { ...targetPreset.data.extensions, regex_scripts: nextArr } };
                    await saveChatCompletionPreset(targetPreset.name, newData);
                    targetPreset.data = newData;
                    await markCurrentRegexStateScanned();
                    notify('success', '已合并预设内同名正则并清理多余项');
                    renderView();
                },
            );
            contentWrap.prepend(renderPresetPickerBar());
            return;
        }

        contentWrap.replaceChildren();
        contentWrap.appendChild(renderPresetPickerBar());
        const crossRedundant = detectGlobalRedundantAgainstPreset(getGlobalRegexArray(), presetScripts);

        const tip = document.createElement('div');
        tip.className = 'sts-alert sts-alert-warn';
        tip.innerHTML = `仅清理<strong>全局正则</strong>中已被预设「${escapeHtml(targetPreset.name)}」自带正则覆盖的重复项。`;
        contentWrap.appendChild(tip);

        if (!crossRedundant.length) {
            appendEmptyCard('全局正则中无此预设的重复残留。');
            autoPickBtn.style.display = 'none';
            updateFooterCount();
            return;
        }

        autoPickBtn.style.display = '';
        autoPickBtn.onclick = () => {
            toDeleteKeys.clear();
            for (const r of crossRedundant) toDeleteKeys.add(r.key);
            renderView();
        };

        for (const r of crossRedundant) {
            const card = document.createElement('div');
            card.className = 'sts-card';
            const lbl = document.createElement('label');
            lbl.className = 'sts-row';
            lbl.style.cursor = 'pointer';
            const cb = createKeyCheckbox(toDeleteKeys, r.key, updateFooterCount);
            const span = document.createElement('span');
            span.className = 'sts-list-title';
            span.innerHTML = `<span>[全局残留] ${escapeHtml(r.globalScript.scriptName || '未命名')}</span><span class="sts-badge sts-badge-good">预设已自带</span>`;
            lbl.append(cb, span);
            card.appendChild(lbl);
            contentWrap.appendChild(card);
        }
        updateFooterCount();
    }

    stripUrlsBtn.onclick = safeAsync(async () => {
        if (busy || !toDeleteKeys.size) return;
        const badSet = new Set();
        for (const [u, st] of urlProbeCache) {
            if (st === 'bad' || st === 'warn') badSet.add(u);
        }
        if (!badSet.size) {
            notify('info', '请先「检测外链」，再剥离异常链接');
            return;
        }

        const touchedScopes = new Set();
        let totalStripped = 0;
        for (const k of toDeleteKeys) {
            const entry = scopedEntryLookup.get(k);
            if (!entry?.script?.replaceString) continue;
            const { code, strippedCount } = stripBrokenUrlsFromCode(entry.script.replaceString, badSet);
            if (strippedCount > 0) {
                entry.script.replaceString = code;
                totalStripped += strippedCount;
                touchedScopes.add(entry.scopeKey);
            }
        }
        if (!totalStripped) {
            notify('info', '所选正则中未命中已检出的失效/阻塞链接');
            return;
        }
        await persistScopedChanges(touchedScopes);
        toDeleteKeys.clear();
        notify('success', `已从选中正则中剥离 ${totalStripped} 处失效/阻塞外链`);
        renderView();
    }, '剥离外链失败');

    disableSelBtn.onclick = safeAsync(async () => {
        if (busy || !toDeleteKeys.size) return;
        const touchedScopes = new Set();
        let count = 0;
        for (const k of toDeleteKeys) {
            const entry = scopedEntryLookup.get(k);
            if (entry && !entry.script.disabled) {
                entry.script.disabled = true;
                touchedScopes.add(entry.scopeKey);
                count++;
            }
        }
        if (count > 0) await persistScopedChanges(touchedScopes);
        toDeleteKeys.clear();
        notify('success', count ? `已禁用 ${count} 条正则` : '所选正则均已是禁用状态');
        renderView();
    }, '禁用正则失败');

    delBtn.onclick = safeAsync(async () => {
        if (busy || !toDeleteKeys.size) return;
        const ok = await confirmModal({
            title: '确认删除选中正则',
            messageHtml: `将删除已勾选的 <strong>${toDeleteKeys.size}</strong> 条正则。`,
            confirmText: `确认删除 (${toDeleteKeys.size})`,
            danger: true,
        });
        if (!ok) return;

        busy = true;
        updateFooterCount();
        try {
            if (scopeTab === 'assets' || scopeTab === 'health') {
                const touchedScopes = new Set();
                for (const k of toDeleteKeys) {
                    const entry = scopedEntryLookup.get(k);
                    if (entry) touchedScopes.add(entry.scopeKey);
                }
                await persistScopedChanges(touchedScopes, { deletedCompositeKeys: toDeleteKeys });
                notify('success', `已删除 ${toDeleteKeys.size} 条正则`);
            } else if (scopeTab === 'global' || scopeTab === 'global_vs_preset') {
                const globals = getGlobalRegexArray();
                let removed = 0;
                for (let i = globals.length - 1; i >= 0; i--) {
                    if (toDeleteKeys.has(regexItemKey(globals[i], i))) {
                        globals.splice(i, 1);
                        removed++;
                    }
                }
                ctx?.saveSettingsDebounced?.();
                await markCurrentRegexStateScanned();
                notify('success', `已清理 ${removed} 条全局正则`);
            } else {
                const targetPreset = presetsWithRegex.find(p => p.name === selectedPresetName);
                const scripts = targetPreset?.data?.extensions?.regex_scripts;
                if (Array.isArray(scripts)) {
                    const kept = scripts.filter((s, idx) => !toDeleteKeys.has(regexItemKey(s, idx)));
                    const removed = scripts.length - kept.length;
                    const newData = { ...targetPreset.data, extensions: { ...targetPreset.data.extensions, regex_scripts: kept } };
                    await saveChatCompletionPreset(targetPreset.name, newData);
                    targetPreset.data = newData;
                    await markCurrentRegexStateScanned();
                    notify('success', `已从预设「${targetPreset.name}」清理 ${removed} 条绑定正则`);
                }
            }
            toDeleteKeys.clear();
        } finally {
            busy = false;
            renderView();
        }
    }, '删除正则失败');

    renderView();
    return () => { assetScanCtrl?.abort(); };
}

export async function openRegexCleanupModal(initialTab = 'global') {
    let cleanup = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-regex',
        title: '<i class="fa-solid fa-code"></i><span>正则查重与体检</span>',
        size: 'wide',
        onClose: () => { try { cleanup?.(); } catch {} },
    });
    cleanup = await renderRegexCleanupView(body, footer, { onClose: close, initialTab });
}

// ============================================================================
// UI 美化主题管家（沙盒试穿、外链图床+字体双检、坏链剥离、ZIP备份、同源双向覆盖合并）
// ============================================================================

let cachedUiThemes = null;
// 记录本次会话内由本插件新增或修改写盘的主题（因酒馆 power-user.js 内部 themes 数组未导出，切换或试穿时需补刷最新字段）
const sessionSavedThemes = new Map();

async function fetchAllUiThemes({ useCache = false } = {}) {
    let themes = [];
    let activeTheme = '';
    const sel = typeof document !== 'undefined' ? document.getElementById('themes') : null;
    if (sel instanceof HTMLSelectElement && sel.value) {
        activeTheme = sel.value;
    }

    if (useCache && Array.isArray(cachedUiThemes)) {
        return { themes: cachedUiThemes, activeTheme };
    }

    try {
        const data = await apiPost('/api/settings/get', {});
        if (Array.isArray(data?.themes)) {
            themes = data.themes;
            cachedUiThemes = themes;
        }
        if (!activeTheme) {
            let parsed = data?.settings;
            if (typeof parsed === 'string') {
                try { parsed = JSON.parse(parsed); } catch { parsed = null; }
            }
            activeTheme = parsed?.power_user?.theme || '';
        }
    } catch (err) {
        console.warn('[ST-Slimmer] 读取美化主题列表失败:', err);
        if (Array.isArray(cachedUiThemes)) themes = cachedUiThemes;
    }

    return { themes, activeTheme };
}

export async function saveUiThemeData(themeObj) {
    if (!themeObj?.name) throw new Error('美化主题缺少名称');
    await apiPost('/api/themes/save', themeObj);
    recordCssBaseline(themeObj.name, themeObj.custom_css || '');

    const cloned = structuredClone(themeObj);
    sessionSavedThemes.set(themeObj.name, cloned);
    if (Array.isArray(cachedUiThemes)) {
        const idx = cachedUiThemes.findIndex(t => t?.name === themeObj.name);
        if (idx >= 0) cachedUiThemes[idx] = cloned;
        else cachedUiThemes.push(cloned);
    }

    if (typeof document !== 'undefined') {
        const sel = document.getElementById('themes');
        if (sel instanceof HTMLSelectElement && ![...sel.options].some(o => o.value === themeObj.name)) {
            const opt = document.createElement('option');
            opt.value = themeObj.name;
            opt.textContent = themeObj.name;
            sel.appendChild(opt);
        }
    }
}

async function deleteUiThemeByName(name) {
    await apiPost('/api/themes/delete', { name });
    sessionSavedThemes.delete(name);
    if (Array.isArray(cachedUiThemes)) {
        const idx = cachedUiThemes.findIndex(t => t?.name === name);
        if (idx >= 0) cachedUiThemes.splice(idx, 1);
    }

    if (typeof document !== 'undefined') {
        const sel = document.getElementById('themes');
        if (sel instanceof HTMLSelectElement) {
            const wasSelected = sel.value === name;
            for (const opt of [...sel.options]) {
                if (opt.value === name || opt.textContent?.trim() === name) opt.remove();
            }
            if (wasSelected && sel.options.length > 0) {
                sel.selectedIndex = 0;
                applyTavernThemeByName(sel.value);
                document.querySelectorAll('.sts-modal-overlay').forEach(applySafeThemeVariables);
            }
        }
    }
}

// 轻量零依赖纯前端 ZIP 打包器
let crcTableCache = null;
function computeCrc32(bytes) {
    if (!crcTableCache) {
        crcTableCache = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            crcTableCache[i] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = crcTableCache[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

export function buildSimpleZipBytes(files) {
    const enc = new TextEncoder();
    const localParts = [];
    const cdParts = [];
    let offset = 0;
    let cdSize = 0;

    for (const f of files) {
        const nameBytes = enc.encode(f.name);
        const dataBytes = enc.encode(String(f.content || ''));
        const crc = computeCrc32(dataBytes);

        const lh = new DataView(new ArrayBuffer(30));
        lh.setUint32(0, 0x04034b50, true);
        lh.setUint16(4, 20, true);
        lh.setUint16(6, 0x0800, true);
        lh.setUint32(14, crc, true);
        lh.setUint32(18, dataBytes.length, true);
        lh.setUint32(22, dataBytes.length, true);
        lh.setUint16(26, nameBytes.length, true);
        localParts.push(new Uint8Array(lh.buffer), nameBytes, dataBytes);

        const cd = new DataView(new ArrayBuffer(46));
        cd.setUint32(0, 0x02014b50, true);
        cd.setUint16(4, 20, true);
        cd.setUint16(6, 20, true);
        cd.setUint16(8, 0x0800, true);
        cd.setUint32(16, crc, true);
        cd.setUint32(20, dataBytes.length, true);
        cd.setUint32(24, dataBytes.length, true);
        cd.setUint16(28, nameBytes.length, true);
        cd.setUint32(42, offset, true);
        cdParts.push(new Uint8Array(cd.buffer), nameBytes);

        offset += 30 + nameBytes.length + dataBytes.length;
        cdSize += 46 + nameBytes.length;
    }

    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, files.length, true);
    eocd.setUint16(10, files.length, true);
    eocd.setUint32(12, cdSize, true);
    eocd.setUint32(16, offset, true);

    const totalLen = offset + cdSize + 22;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const part of [...localParts, ...cdParts, new Uint8Array(eocd.buffer)]) {
        out.set(part, pos);
        pos += part.length;
    }
    return out;
}

const themeRenderSeqs = new WeakMap();
const themeScanCtrls = new WeakMap();

const THEME_COLOR_VAR_MAP = [
    ['main_text_color', '--SmartThemeBodyColor'],
    ['italics_text_color', '--SmartThemeEmColor'],
    ['underline_text_color', '--SmartThemeUnderlineColor'],
    ['quote_text_color', '--SmartThemeQuoteColor'],
    ['blur_tint_color', '--SmartThemeBlurTintColor'],
    ['chat_tint_color', '--SmartThemeChatTintColor'],
    ['user_mes_blur_tint_color', '--SmartThemeUserMesBlurTintColor'],
    ['bot_mes_blur_tint_color', '--SmartThemeBotMesBlurTintColor'],
    ['shadow_color', '--SmartThemeShadowColor'],
    ['border_color', '--SmartThemeBorderColor'],
];

function applyTavernThemeByName(targetName) {
    if (typeof document === 'undefined' || !targetName) return false;
    const sel = document.getElementById('themes');
    if (!(sel instanceof HTMLSelectElement)) {
        notify('warning', '未找到酒馆原生主题下拉框 #themes');
        return false;
    }
    if (![...sel.options].some(o => o.value === targetName)) {
        notify('warning', `酒馆主题下拉框中没有「${targetName}」，请刷新页面后重试`);
        return false;
    }
    sel.value = targetName;
    const $ = globalThis.jQuery;
    if (typeof $ === 'function') {
        $(sel).val(targetName).trigger('change');
    } else {
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // 若该主题在本次会话中刚经本插件新建、合并或剥离坏链，同步刷写最新字段到 power_user 与页面样式
    const freshTheme = sessionSavedThemes.get(targetName);
    if (freshTheme) {
        safeImport(POWER_USER_MODULE).then((puMod) => {
            const pu = puMod?.power_user;
            if (!pu || pu.theme !== targetName) return;
            for (const [k, v] of Object.entries(freshTheme)) {
                if (k !== 'name' && v !== undefined) pu[k] = structuredClone(v);
            }
            const rootStyle = document.documentElement?.style;
            if (rootStyle) {
                for (const [propKey, cssVar] of THEME_COLOR_VAR_MAP) {
                    if (typeof pu[propKey] === 'string' && pu[propKey]) {
                        rootStyle.setProperty(cssVar, pu[propKey]);
                    }
                }
            }
            puMod.applyPowerUserSettings?.();
            getSTContext()?.saveSettingsDebounced?.();
        }).catch(() => {});
    }
    return true;
}

/**
 * 合并两套同源美化主题的数据（支持「以新为主保留旧常驻/变量/面板参数」与「以旧为主仅补新增样式块」）
 */
export function mergeUiThemeData(newTheme, oldTheme, {
    direction = 'new_base', // 'new_base' | 'old_base'
    keepOldPanelProps = false,
    cssOverrides = new Map(),
    keepOldExtraBlocks = false,
    appendNewExtraBlocks = true,
} = {}) {
    const cssDiff = diffCssKeyTweaks(newTheme?.custom_css || '', oldTheme?.custom_css || '', oldTheme?.name || '');

    if (direction === 'old_base') {
        const out = structuredClone(oldTheme);
        if (appendNewExtraBlocks && cssDiff.newOnlyBlocks.length > 0) {
            out.custom_css = applyCssSelectedOverrides(out.custom_css || '', null, cssDiff.newOnlyBlocks);
        }
        return out;
    }

    const out = structuredClone(newTheme);
    if (keepOldPanelProps && oldTheme) {
        for (const [k, v] of Object.entries(oldTheme)) {
            if (k === 'name' || k === 'custom_css') continue;
            out[k] = structuredClone(v);
        }
    }
    out.custom_css = applyCssSelectedOverrides(
        out.custom_css || '',
        cssOverrides,
        keepOldExtraBlocks ? cssDiff.oldOnlyBlocks : [],
    );
    return out;
}

/**
 * 自动识别馆内已共存的同源/同系列美化组（仅相似度 >= 0.7 的才归组，明显不同的绝不归组）
 */
function detectSimilarThemePairs(themes) {
    const pairs = [];
    const list = (Array.isArray(themes) ? themes : []).filter(t => t?.name && t.name !== 'Default');
    const fps = list.map(prepareThemeFingerprint);
    for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
            const sim = evaluatePreparedThemeSimilarity(fps[j], fps[i]);
            if (sim.score >= 0.7) {
                pairs.push({ newTheme: list[j], oldTheme: list[i], sim });
            }
        }
    }
    pairs.sort((a, b) => b.sim.score - a.sim.score);
    return pairs;
}

/**
 * 美化新旧双向覆盖合并弹窗（导入同源美化 & 面板同源组共用）
 */
function openThemeBidirectionalMergeModal({ newTheme, candidates, isImport = false }) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        let chosenIdx = 0;
        let swapped = false;
        let direction = 'new_base';
        let keepPanelProps = false;
        let keepOldBlocks = false;
        let appendNewBlocks = true;
        const pickedOverrides = new Map();
        let overridesSeeded = false;

        const { body, footer, close } = openModal({
            id: 'sts-modal-theme-merge',
            title: '<i class="fa-solid fa-layer-group"></i><span>同源美化合并</span>',
            size: 'wide',
            onClose: () => finish({ action: 'cancel' }),
        });

        const render = () => {
            body.replaceChildren();
            footer.replaceChildren();

            const cand = candidates[chosenIdx] || candidates[0];
            const effNew = swapped ? cand.oldTheme : (cand.newTheme || newTheme);
            const effOld = swapped ? (cand.newTheme || newTheme) : cand.oldTheme;
            const cssDiff = diffCssKeyTweaks(effNew?.custom_css || '', effOld?.custom_css || '', effOld?.name || '');
            if (!overridesSeeded) {
                overridesSeeded = true;
                for (const d of cssDiff.diffs) {
                    if (d.confirmedUserEdit) {
                        pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                    }
                }
            }

            let panelDiffCount = 0;
            for (const k of Object.keys(effOld || {})) {
                if (k === 'name' || k === 'custom_css') continue;
                if (JSON.stringify(effOld[k]) !== JSON.stringify(effNew?.[k])) panelDiffCount++;
            }

            const topCard = document.createElement('div');
            topCard.className = 'sts-card';
            if (candidates.length > 1) {
                const sel = document.createElement('select');
                sel.className = 'sts-select';
                sel.style.cssText = 'width:100%;margin-bottom:6px;';
                candidates.forEach((c, i) => {
                    const o = document.createElement('option');
                    o.value = String(i);
                    const leftName = c.newTheme ? `${c.newTheme.name} ⇄ ${c.oldTheme.name}` : c.oldTheme.name;
                    o.textContent = `${leftName}（${c.sim.reason}）`;
                    if (i === chosenIdx) o.selected = true;
                    sel.appendChild(o);
                });
                sel.onchange = () => {
                    chosenIdx = Number(sel.value) || 0;
                    swapped = false;
                    pickedOverrides.clear();
                    overridesSeeded = false;
                    render();
                };
                topCard.appendChild(sel);
            }

            const roleRow = document.createElement('div');
            roleRow.className = 'sts-row';
            roleRow.style.justifyContent = 'space-between';
            roleRow.innerHTML = `
                <div style="font-size:13px;">
                    <strong>新版</strong>：${escapeHtml(effNew.name)} &nbsp;｜&nbsp;
                    <strong>旧版</strong>：${escapeHtml(effOld.name)}
                </div>
            `;
            if (!isImport) {
                const swapBtn = document.createElement('button');
                swapBtn.type = 'button';
                swapBtn.className = 'sts-btn sts-btn-sm';
                swapBtn.textContent = '⇄ 互换新旧';
                swapBtn.onclick = () => {
                    swapped = !swapped;
                    pickedOverrides.clear();
                    overridesSeeded = false;
                    render();
                };
                roleRow.appendChild(swapBtn);
            }
            topCard.appendChild(roleRow);
            body.appendChild(topCard);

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

            const optCard = document.createElement('div');
            optCard.className = 'sts-card';

            if (direction === 'new_base') {
                if (panelDiffCount > 0) {
                    const pRow = createCheckboxRow(`保留旧版面板字号与配色 (${panelDiffCount} 项)`, keepPanelProps);
                    pRow.cb.onchange = () => { keepPanelProps = pRow.cb.checked; };
                    optCard.appendChild(pRow.lbl);
                }
                if (cssDiff.oldOnlyBlocks.length > 0) {
                    const bRow = createCheckboxRow(`保留旧版独有 CSS 块 (${cssDiff.oldOnlyBlocks.length})`, keepOldBlocks);
                    bRow.cb.onchange = () => { keepOldBlocks = bRow.cb.checked; };
                    optCard.appendChild(bRow.lbl);
                }
                if (cssDiff.diffs.length > 0) {
                    const head = document.createElement('div');
                    head.className = 'sts-section-title';
                    head.style.marginTop = '6px';
                    head.textContent = 'CSS 差异（勾选保留旧值）：';
                    optCard.appendChild(head);

                    const list = document.createElement('div');
                    list.className = 'sts-list';
                    list.style.maxHeight = '195px';
                    for (const d of cssDiff.diffs) {
                        const row = document.createElement('label');
                        row.className = 'sts-list-item';
                        row.style.cursor = 'pointer';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = pickedOverrides.has(d.key);
                        cb.onchange = () => {
                            if (cb.checked) pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                            else pickedOverrides.delete(d.key);
                        };
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        main.innerHTML = `
                            <div class="sts-list-title">
                                <span class="sts-badge ${d.priority <= 1 ? 'sts-badge-warn' : ''}">${escapeHtml(d.badge)}</span>
                                <code>${escapeHtml(d.selector)} → ${escapeHtml(d.prop)}</code>
                            </div>
                            <div class="sts-list-sub">旧：<code>${escapeHtml(d.oldVal.slice(0, 56))}</code> ｜ 新：<code>${escapeHtml(d.newVal.slice(0, 56))}</code></div>
                        `;
                        row.append(cb, main);
                        list.appendChild(row);
                    }
                    optCard.appendChild(list);
                } else if (!panelDiffCount && !cssDiff.oldOnlyBlocks.length) {
                    optCard.innerHTML = `<div class="sts-hint">核心属性一致，将保留新版并删旧。</div>`;
                }
            } else {
                const hint = document.createElement('div');
                hint.className = 'sts-hint';
                hint.textContent = '保留旧版全部设置与改动，删除多余新版。';
                optCard.appendChild(hint);
                if (cssDiff.newOnlyBlocks.length > 0) {
                    const addRow = createCheckboxRow(`并入新版新增 CSS 块 (${cssDiff.newOnlyBlocks.length})`, appendNewBlocks);
                    addRow.cb.onchange = () => { appendNewBlocks = addRow.cb.checked; };
                    optCard.appendChild(addRow.lbl);
                }
            }
            body.appendChild(optCard);

            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'sts-btn';
            cancelBtn.textContent = isImport ? '共存导入' : '取消';
            cancelBtn.onclick = () => { finish({ action: isImport ? 'coexist' : 'cancel' }); close(); };

            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'sts-btn sts-btn-primary';
            okBtn.textContent = direction === 'new_base' ? '合并至新版并删旧' : '保留旧版并删新';
            okBtn.onclick = () => {
                const merged = mergeUiThemeData(effNew, effOld, {
                    direction,
                    keepOldPanelProps: keepPanelProps,
                    cssOverrides: pickedOverrides,
                    keepOldExtraBlocks: keepOldBlocks,
                    appendNewExtraBlocks: appendNewBlocks,
                });
                finish({
                    action: 'merge',
                    direction,
                    mergedTheme: merged,
                    keepName: merged.name,
                    deleteName: direction === 'new_base' ? effOld.name : effNew.name,
                });
                close();
            };

            actions.append(cancelBtn, okBtn);
            footer.appendChild(actions);
        };

        render();
    });
}

let activeTryOnAbort = null;

function startThemeSandboxTryOn({
    tryThemeName,
    originThemeName,
    canDelete,
    overlayEl,
    onDeleteTheme,
    onFinished,
}) {
    activeTryOnAbort?.();
    if (!applyTavernThemeByName(tryThemeName)) return;

    overlayEl?.classList.add('sts-overlay-tryon-hidden');

    const pill = document.createElement('div');
    pill.id = 'sts-theme-tryon-pill';
    pill.className = 'sts-tryon-pill';
    applySafeThemeVariables(pill);

    const stopBubble = (ev) => ev.stopPropagation();
    pill.addEventListener('mousedown', stopBubble);
    pill.addEventListener('touchstart', stopBubble, { passive: true });
    pill.addEventListener('click', stopBubble);

    const nameTag = document.createElement('span');
    nameTag.className = 'sts-tryon-name';
    nameTag.textContent = `试穿：${tryThemeName}`;
    nameTag.title = `正在试穿：${tryThemeName}（原美化：${originThemeName || '无'}，按 Esc 还原）`;

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'sts-btn sts-btn-sm';
    backBtn.textContent = '↩ 还原';
    backBtn.title = `切回原美化「${originThemeName}」并返回列表`;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'sts-btn sts-btn-sm sts-btn-danger';
    delBtn.textContent = '删掉';
    delBtn.title = '切回原美化并删除这套美化';

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
    applyBtn.textContent = '✓ 应用';
    applyBtn.title = '正式保留并穿上这套美化';

    pill.append(nameTag, backBtn);
    if (canDelete) pill.appendChild(delBtn);
    pill.appendChild(applyBtn);

    let finished = false;
    let confirmingDelete = false;

    const teardown = (restoreOrigin = false, notifyFinish = true) => {
        if (finished) return;
        finished = true;
        activeTryOnAbort = null;
        document.removeEventListener('keydown', onEscKey, true);
        pill.remove();
        if (restoreOrigin && originThemeName && originThemeName !== tryThemeName) {
            applyTavernThemeByName(originThemeName);
        }
        overlayEl?.classList.remove('sts-overlay-tryon-hidden');
        setTimeout(() => {
            refreshAllOpenModalThemes();
            if (notifyFinish) onFinished?.();
        }, 140);
    };

    function onEscKey(e) {
        if (e.key !== 'Escape' || confirmingDelete) return;
        const visibleConfirm = [...document.querySelectorAll('.sts-modal-overlay')]
            .some(ov => ov !== overlayEl && !ov.classList.contains('sts-overlay-tryon-hidden'));
        if (visibleConfirm) return;
        e.preventDefault();
        e.stopPropagation();
        teardown(true, true);
    }

    document.addEventListener('keydown', onEscKey, true);
    (document.documentElement || document.body).appendChild(pill);

    setTimeout(() => {
        if (!finished && pill.isConnected) applySafeThemeVariables(pill);
    }, 180);

    backBtn.onclick = () => teardown(true, true);
    applyBtn.onclick = () => {
        notify('success', `已应用美化「${tryThemeName}」`);
        teardown(false, true);
    };
    delBtn.onclick = safeAsync(async () => {
        if (confirmingDelete || finished) return;
        confirmingDelete = true;
        delBtn.disabled = true;
        try {
            const ok = await confirmModal({
                title: '删除试穿美化',
                messageHtml: `删除 <strong>${escapeHtml(tryThemeName)}</strong> 并切回 <strong>${escapeHtml(originThemeName)}</strong>？`,
                confirmText: '删掉并还原',
                danger: true,
            });
            if (!ok) {
                delBtn.disabled = false;
                return;
            }
            if (originThemeName && originThemeName !== tryThemeName) {
                applyTavernThemeByName(originThemeName);
            }
            teardown(false, false);
            await onDeleteTheme?.(tryThemeName);
        } finally {
            confirmingDelete = false;
        }
    }, '删除试穿美化失败');

    activeTryOnAbort = () => teardown(true, false);
}

function openThemeAssetDetailModal(it, themeObj, { canDelete, onDeleteTheme, onStripThemeBrokenUrls }) {
    const { body, footer, close } = openModal({
        id: 'sts-modal-theme-detail',
        title: `<i class="fa-solid fa-link"></i><span>外链详情：${escapeHtml(it.name)}</span>`,
        size: 'wide',
    });

    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    const imgAssets = it.assets.filter(a => a.kind === 'image');
    const fontAssets = it.assets.filter(a => a.kind !== 'image');

    const metaCard = document.createElement('div');
    metaCard.className = `sts-alert ${it.isAbnormal || it.hasHeavyBase64 ? 'sts-alert-warn' : ''}`;
    metaCard.innerHTML = `
        <div><strong>CSS 体积</strong>：${formatBytes(it.cssBytes)} ${it.hasHeavyBase64 ? '<span class="sts-badge sts-badge-danger">内嵌 Base64 大图</span>' : ''}</div>
        <div style="margin-top:3px;"><strong>外部资源</strong>：图床 ${imgAssets.length} 条 · 外链字体/样式 ${fontAssets.length} 条</div>
    `;
    stage.appendChild(metaCard);

    if (fontAssets.length > 0) {
        const fontCard = document.createElement('div');
        fontCard.className = 'sts-card';
        fontCard.innerHTML = `<div class="sts-section-title">外链字体 / @import 样式 (${fontAssets.length})</div>`;
        for (const fa of fontAssets) {
            const st = urlProbeCache.get(fa.url);
            const icon = st === 'bad' ? '失效' : st === 'warn' ? '阻塞' : st === 'ok' ? '正常' : '未检';
            const line = document.createElement('div');
            line.className = 'sts-hint';
            line.style.wordBreak = 'break-all';
            line.textContent = `${icon} ｜ ${fa.url}`;
            fontCard.appendChild(line);
        }
        stage.appendChild(fontCard);
    }

    if (!imgAssets.length && !fontAssets.length) {
        const empty = document.createElement('div');
        empty.className = 'sts-card sts-empty';
        empty.textContent = it.hasHeavyBase64 ? '大图片均以 Base64 内嵌在 CSS 中，无外部链接。' : '无外部链接。';
        stage.appendChild(empty);
    } else if (imgAssets.length > 0) {
        const sortedUrls = imgAssets.map(a => a.url).sort((a, b) => {
            const rank = (u) => {
                const st = urlProbeCache.get(u);
                return st === 'bad' ? 0 : st === 'warn' ? 1 : st === 'ok' ? 3 : 2;
            };
            return rank(a) - rank(b);
        });

        const thumbSlice = sortedUrls.slice(0, 12);
        const grid = document.createElement('div');
        grid.className = 'sts-thumb-grid';
        for (const u of thumbSlice) {
            const st = urlProbeCache.get(u);
            const card = document.createElement('div');
            card.className = 'sts-thumb-card';
            const badgeHtml = st === 'bad'
                ? '<span class="sts-badge sts-badge-danger">失效</span>'
                : st === 'warn'
                    ? '<span class="sts-badge sts-badge-warn">阻塞</span>'
                    : st === 'ok'
                        ? '<span class="sts-badge sts-badge-good">正常</span>'
                        : '<span class="sts-badge">未检</span>';

            const img = document.createElement('img');
            img.className = 'sts-thumb-img';
            img.loading = 'lazy';
            img.referrerPolicy = 'no-referrer';
            img.alt = '预览';
            img.src = u;
            img.onerror = () => {
                img.replaceWith(Object.assign(document.createElement('div'), {
                    className: 'sts-thumb-img sts-empty',
                    style: 'display:flex;align-items:center;justify-content:center;padding:4px;font-size:11.5px;color:var(--sts-danger);',
                    textContent: '加载失败',
                }));
            };

            let host = u;
            try { host = new URL(u).hostname; } catch {}
            const metaLine = document.createElement('div');
            metaLine.innerHTML = badgeHtml;

            const linkEl = document.createElement('a');
            linkEl.href = u;
            linkEl.target = '_blank';
            linkEl.rel = 'noopener noreferrer';
            linkEl.className = 'sts-hint';
            linkEl.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block;';
            linkEl.title = u;
            linkEl.textContent = host;

            card.append(img, metaLine, linkEl);
            grid.appendChild(card);
        }
        stage.appendChild(grid);
    }

    body.appendChild(stage);

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';

    const hasBadCached = it.assets.some(a => ['bad', 'warn'].includes(urlProbeCache.get(a.url)));
    if (hasBadCached && themeObj?.custom_css) {
        const fixBtn = document.createElement('button');
        fixBtn.type = 'button';
        fixBtn.className = 'sts-btn sts-btn-primary';
        fixBtn.innerHTML = '<i class="fa-solid fa-scissors"></i><span>剥离坏链</span>';
        fixBtn.onclick = safeAsync(async () => {
            fixBtn.disabled = true;
            await onStripThemeBrokenUrls?.(themeObj);
            close();
        }, '剥离美化坏链失败');
        actions.appendChild(fixBtn);
    }

    if (canDelete) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'sts-btn sts-btn-danger';
        delBtn.innerHTML = '<i class="fa-solid fa-trash-can"></i><span>删除此美化</span>';
        delBtn.onclick = safeAsync(async () => {
            const ok = await confirmModal({
                title: '确认删除美化',
                messageHtml: `彻底删除美化 <strong>${escapeHtml(it.name)}</strong>？`,
                confirmText: '确认删除',
                danger: true,
            });
            if (!ok) return;
            delBtn.disabled = true;
            await onDeleteTheme?.(it.name);
            close();
        }, '删除美化失败');
        actions.appendChild(delBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-btn';
    closeBtn.textContent = '关闭';
    closeBtn.onclick = close;
    actions.appendChild(closeBtn);
    footer.appendChild(actions);
}

export async function renderThemeCleanupView(bodyEl, footerEl, { onClose, useCache = false } = {}) {
    const seq = (themeRenderSeqs.get(bodyEl) || 0) + 1;
    themeRenderSeqs.set(bodyEl, seq);
    themeScanCtrls.get(bodyEl)?.abort();
    themeScanCtrls.delete(bodyEl);

    if (!useCache || !Array.isArray(cachedUiThemes)) {
        bodyEl.innerHTML = `<div class="sts-view-stage sts-empty">正在读取美化主题…</div>`;
        footerEl.replaceChildren();
    }

    const settings = getSettings();
    if (!Array.isArray(settings.lockedThemes)) settings.lockedThemes = [];
    const lockedSet = new Set(settings.lockedThemes);

    const { themes, activeTheme } = await fetchAllUiThemes({ useCache });
    if (!bodyEl.isConnected || themeRenderSeqs.get(bodyEl) !== seq) return;

    const rerender = () => renderThemeCleanupView(bodyEl, footerEl, { onClose, useCache: true });
    const themeByName = new Map();

    const items = themes.map((t) => {
        const name = String(t?.name || '');
        if (!name) return null;
        themeByName.set(name, t);
        const isActive = name === activeTheme;
        const isLocked = lockedSet.has(name);
        const cssStr = String(t?.custom_css || '');
        const cssBytes = byteLength(cssStr);
        const hasHeavyBase64 = cssBytes >= 200 * 1024 && /data:image\//i.test(cssStr);
        const assets = extractExternalAssets(cssStr);
        const urls = assets.map(a => a.url);
        const fontCount = assets.filter(a => a.kind !== 'image').length;
        const imgCount = assets.length - fontCount;
        const health = summarizeAssetHealth(assets);

        const badges = [];
        if (isActive) badges.push({ text: '使用中', type: 'em' });
        if (isLocked) badges.push({ text: '已锁', type: 'warn' });
        if (hasHeavyBase64) {
            badges.push({ text: `大图 ${formatBytes(cssBytes)}`, type: 'danger' });
        } else if (cssBytes > 0) {
            badges.push({ text: `CSS ${formatBytes(cssBytes)}`, type: '' });
        }

        if (health) {
            if (health.state === 'bad') badges.push({ text: `失效 (${health.badCount})`, type: 'danger' });
            else if (health.state === 'warn') badges.push({ text: `阻塞 (${health.warnCount})`, type: 'warn' });
            else if (health.state === 'ok') badges.push({ text: `外链正常`, type: 'good' });
            else if (health.state === 'partial') badges.push({ text: `已检 ${health.checkedCount}/${health.total}`, type: '' });
        } else if (assets.length > 0) {
            badges.push({ text: `外链 ${assets.length}`, type: '' });
        }

        const isAbnormal = health?.state === 'bad' || health?.state === 'warn';

        return {
            id: name,
            name,
            sub: cssBytes
                ? `体积 ${formatBytes(cssBytes)}${imgCount ? ` · 图 ${imgCount}` : ''}${fontCount ? ` · 字体 ${fontCount}` : ''}`
                : '纯配色主题',
            badges,
            inUse: isActive,
            userLocked: isLocked,
            filterGroup: isAbnormal ? 'abnormal' : (hasHeavyBase64 ? 'bloated' : (isLocked ? 'locked' : 'normal')),
            assets,
            urls,
            cssBytes,
            hasHeavyBase64,
            isAbnormal,
        };
    }).filter(Boolean);

    const uniqueAssetMap = new Map();
    for (const it of items) {
        for (const a of it.assets) {
            if (!uniqueAssetMap.has(a.url)) uniqueAssetMap.set(a.url, a.kind);
        }
    }
    const allUniqueAssets = [...uniqueAssetMap.entries()].map(([url, kind]) => ({ url, kind }));
    const uncheckedAssets = allUniqueAssets.filter(a => !urlProbeCache.has(a.url));
    const similarPairs = detectSimilarThemePairs(themes);

    const headerTools = document.createElement('div');
    headerTools.className = 'sts-row';
    headerTools.style.cssText = 'justify-content:space-between;margin-bottom:8px;';
    const scanInfo = document.createElement('span');
    scanInfo.className = 'sts-hint';
    scanInfo.textContent = allUniqueAssets.length
        ? `共 ${allUniqueAssets.length} 条外链（已检 ${allUniqueAssets.length - uncheckedAssets.length}）`
        : '所有美化均无外部链接';
    const isViewAlive = () => headerTools.isConnected && themeRenderSeqs.get(bodyEl) === seq;

    const btnWrap = document.createElement('div');
    btnWrap.className = 'sts-row';
    btnWrap.style.margin = '0';

    // 仅当馆内确实存在高度相似的同源新旧美化时才显示「合并同源」按钮
    if (similarPairs.length > 0) {
        const mergeSimBtn = document.createElement('button');
        mergeSimBtn.type = 'button';
        mergeSimBtn.className = 'sts-btn sts-btn-sm';
        mergeSimBtn.textContent = `合并同源 (${similarPairs.length})`;
        mergeSimBtn.onclick = safeAsync(async () => {
            const res = await openThemeBidirectionalMergeModal({
                newTheme: similarPairs[0].newTheme,
                candidates: similarPairs,
                isImport: false,
            });
            if (res.action !== 'merge') return;
            await saveUiThemeData(res.mergedTheme);
            const wasActiveDeleted = activeTheme === res.deleteName;
            if (!isSameResourceName(res.keepName, res.deleteName)) {
                if (wasActiveDeleted) applyTavernThemeByName(res.keepName);
                await deleteUiThemeByName(res.deleteName);
            } else if (activeTheme === res.keepName) {
                applyTavernThemeByName(res.keepName);
            }
            notify('success', `已合并保留「${res.keepName}」并清理「${res.deleteName}」`);
            if (isViewAlive()) await rerender();
        }, '同源美化合并失败');
        btnWrap.appendChild(mergeSimBtn);
    }

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
    scanBtn.textContent = uncheckedAssets.length > 0
        ? (uncheckedAssets.length < allUniqueAssets.length ? `续检 (${uncheckedAssets.length})` : `外链体检 (${allUniqueAssets.length})`)
        : '重检';
    scanBtn.disabled = allUniqueAssets.length === 0;
    btnWrap.appendChild(scanBtn);

    if (urlProbeCache.size > 0) {
        const clearCacheBtn = document.createElement('button');
        clearCacheBtn.type = 'button';
        clearCacheBtn.className = 'sts-btn sts-btn-sm';
        clearCacheBtn.textContent = '清缓存';
        clearCacheBtn.onclick = () => {
            themeScanCtrls.get(bodyEl)?.abort();
            urlProbeCache.clear();
            persistUrlProbeCache();
            rerender();
        };
        btnWrap.appendChild(clearCacheBtn);
    }
    headerTools.append(scanInfo, btnWrap);

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'sts-btn';
    exportBtn.textContent = '导出选中';
    exportBtn.disabled = true;

    let currentSelectedIds = [];

    exportBtn.onclick = () => {
        const picked = currentSelectedIds.map(n => themeByName.get(n)).filter(Boolean);
        if (!picked.length) return;
        if (picked.length === 1) {
            const safe = sanitizeFileName(picked[0].name, 'theme');
            downloadTextFile(JSON.stringify(picked[0], null, 2), `${safe}.json`, 'application/json');
            notify('success', `已导出：${safe}.json`);
        } else {
            const usedNames = new Set();
            const files = picked.map((th, idx) => {
                const base = sanitizeFileName(th.name, `theme_${idx}`);
                let fname = `${base}.json`;
                for (let n = 2; usedNames.has(fname.toLowerCase()); n++) fname = `${base} (${n}).json`;
                usedNames.add(fname.toLowerCase());
                return { name: fname, content: JSON.stringify(th, null, 2) };
            });
            const zipBytes = buildSimpleZipBytes(files);
            downloadTextFile(zipBytes, `酒馆美化备份_${picked.length}套.zip`, 'application/zip');
            notify('success', `已打包导出 ${picked.length} 套美化`);
        }
    };

    scanBtn.onclick = safeAsync(async () => {
        const running = themeScanCtrls.get(bodyEl);
        if (running) {
            running.abort();
            return;
        }
        if (uncheckedAssets.length === 0) {
            for (const a of allUniqueAssets) urlProbeCache.delete(a.url);
        }
        const queue = allUniqueAssets.filter(a => !urlProbeCache.has(a.url));
        if (!queue.length) return;

        const ctrl = new AbortController();
        themeScanCtrls.set(bodyEl, ctrl);
        scanBtn.textContent = `停止 (0/${queue.length})`;

        let finished = 0;
        try {
            finished = await probeAssetQueue(queue, {
                ctrl,
                isAlive: () => headerTools.isConnected,
                onProgress: (done, total) => {
                    scanBtn.textContent = `停止 (${done}/${total})`;
                    scanInfo.textContent = `检测中 ${done}/${total}`;
                },
            });
        } finally {
            if (themeScanCtrls.get(bodyEl) === ctrl) themeScanCtrls.delete(bodyEl);
        }
        if (!isViewAlive()) return;
        notify('info', ctrl.signal.aborted ? `已暂停，保留 ${finished} 条结果` : '外链体检完成');
        await rerender();
    }, '外链体检异常');

    const abnormalCount = items.filter(i => i.isAbnormal).length;
    const bloatedCount = items.filter(i => i.hasHeavyBase64).length;
    const lockedCount = items.filter(i => i.userLocked).length;

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 套美化${abnormalCount ? ` · 外链异常 <strong>${abnormalCount}</strong> 套` : ''}${bloatedCount ? ` · 内嵌大图 <strong>${bloatedCount}</strong> 套` : ''}。`,
        extraHeaderActions: headerTools,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'abnormal', label: `外链异常 (${abnormalCount})`, match: i => i.isAbnormal },
            { value: 'bloated', label: `体积臃肿 (${bloatedCount})`, match: i => i.hasHeavyBase64 },
            { value: 'locked', label: `已上锁 (${lockedCount})`, match: i => i.userLocked },
        ],
        items,
        extraFooterButtons: [exportBtn],
        onSelectionChange: (selIds) => {
            currentSelectedIds = selIds;
            exportBtn.disabled = selIds.length === 0;
            exportBtn.textContent = selIds.length > 0 ? `导出选中 (${selIds.length})` : '导出选中';
        },
        renderRowExtraActions: (it) => {
            const box = document.createElement('div');
            box.className = 'sts-row';
            box.style.margin = '0';
            box.style.flexShrink = '0';
            box.style.gap = '5px';

            const deleteSingleTheme = async (targetName) => {
                await deleteUiThemeByName(targetName);
                if (lockedSet.delete(targetName)) {
                    settings.lockedThemes = [...lockedSet];
                    saveSettings();
                }
                notify('success', `已删除美化「${targetName}」`);
                if (isViewAlive()) await rerender();
            };

            const stripThemeBadUrls = async (targetThemeObj) => {
                const badSet = new Set();
                for (const [u, st] of urlProbeCache) {
                    if (st === 'bad' || st === 'warn') badSet.add(u);
                }
                const { code, strippedCount } = stripBrokenUrlsFromCode(targetThemeObj.custom_css || '', badSet);
                if (!strippedCount) {
                    notify('info', '未命中可剥离的异常外链');
                    return;
                }
                const updated = { ...structuredClone(targetThemeObj), custom_css: code };
                await saveUiThemeData(updated);
                if (activeTheme === updated.name) applyTavernThemeByName(updated.name);
                notify('success', `已从「${updated.name}」剥离 ${strippedCount} 处失效/阻塞外链`);
                if (isViewAlive()) await rerender();
            };

            if (it.assets.length > 0 || it.hasHeavyBase64) {
                const detailBtn = document.createElement('button');
                detailBtn.type = 'button';
                detailBtn.className = `sts-btn sts-btn-sm ${it.isAbnormal ? 'sts-btn-danger' : ''}`.trim();
                detailBtn.textContent = it.isAbnormal ? '查错' : '查图';
                detailBtn.title = '查看外链缩略图、字体状态，可剥离坏链';
                detailBtn.onclick = (e) => {
                    e.stopPropagation();
                    openThemeAssetDetailModal(it, themeByName.get(it.name), {
                        canDelete: !it.inUse && !lockedSet.has(it.name) && it.name !== 'Default',
                        onDeleteTheme: deleteSingleTheme,
                        onStripThemeBrokenUrls: stripThemeBadUrls,
                    });
                };
                box.appendChild(detailBtn);
            }

            const tryBtn = document.createElement('button');
            tryBtn.type = 'button';
            tryBtn.className = 'sts-btn sts-btn-sm';
            tryBtn.textContent = it.inUse ? '当前' : '试穿';
            tryBtn.disabled = it.inUse;
            tryBtn.title = it.inUse ? '当前主题' : '收起窗口试穿（角落胶囊可还原或直接删掉）';
            tryBtn.onclick = (e) => {
                e.stopPropagation();
                startThemeSandboxTryOn({
                    tryThemeName: it.name,
                    originThemeName: activeTheme,
                    canDelete: !lockedSet.has(it.name) && it.name !== 'Default',
                    overlayEl: bodyEl.closest('.sts-modal-overlay'),
                    onDeleteTheme: deleteSingleTheme,
                    onFinished: () => { if (isViewAlive()) rerender(); },
                });
            };

            const lockBtn = document.createElement('button');
            lockBtn.type = 'button';
            lockBtn.className = 'sts-btn sts-btn-sm';
            lockBtn.innerHTML = lockedSet.has(it.name) ? '<i class="fa-solid fa-lock"></i>' : '<i class="fa-solid fa-lock-open"></i>';
            lockBtn.title = lockedSet.has(it.name) ? '已上锁，点击解锁' : '点击上锁保护';
            lockBtn.onclick = (e) => {
                e.stopPropagation();
                if (lockedSet.has(it.name)) lockedSet.delete(it.name);
                else lockedSet.add(it.name);
                settings.lockedThemes = [...lockedSet];
                saveSettings();
                rerender();
            };

            box.append(tryBtn, lockBtn);
            return box;
        },
        onClose: () => {
            activeTryOnAbort?.();
            themeScanCtrls.get(bodyEl)?.abort();
            onClose?.();
        },
        onReload: rerender,
        onDelete: async (selectedNames) => {
            let count = 0;
            const failed = [];
            for (const name of selectedNames) {
                try {
                    await deleteUiThemeByName(name);
                    count++;
                    lockedSet.delete(name);
                } catch (err) {
                    failed.push(name);
                    console.error(`[ST-Slimmer] 删除主题 ${name} 失败:`, err);
                }
            }
            if (settings.lockedThemes.length !== lockedSet.size) {
                settings.lockedThemes = [...lockedSet];
                saveSettings();
            }
            if (count) notify('success', `已删除 ${count} 套美化主题`);
            if (failed.length) notify('error', `${failed.length} 套删除失败`);
        },
    });

    return () => {
        activeTryOnAbort?.();
        themeScanCtrls.get(bodyEl)?.abort();
        themeScanCtrls.delete(bodyEl);
    };
}

export async function openThemeCleanupModal() {
    let cleanup = null;
    let bodyRef = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-themes',
        title: '<i class="fa-solid fa-palette"></i><span>美化主题管理</span>',
        size: 'wide',
        onClose: () => {
            try { cleanup?.(); } catch {}
            activeTryOnAbort?.();
            if (bodyRef) {
                themeScanCtrls.get(bodyRef)?.abort();
                themeScanCtrls.delete(bodyRef);
            }
        },
    });
    bodyRef = body;
    cleanup = await renderThemeCleanupView(body, footer, { onClose: close });
}

/**
 * 拦截导入新 UI 美化主题：记录原始基线指纹，若发现同源旧美化则弹出「新旧双向覆盖合并」向导
 */
export async function processThemeImport(input, file) {
    if (!getSettings().interceptThemeImport || !file) {
        resumeNativeFileInput(input);
        return;
    }
    let newTheme;
    try {
        newTheme = JSON.parse(await file.text());
    } catch {
        resumeNativeFileInput(input);
        return;
    }
    if (!newTheme || typeof newTheme !== 'object' || !newTheme.name) {
        resumeNativeFileInput(input);
        return;
    }

    const { themes, activeTheme } = await fetchAllUiThemes();
    const candidates = [];
    for (const oldTheme of themes) {
        if (!oldTheme?.name || oldTheme.name === 'Default') continue;
        const exact = isSameResourceName(newTheme.name, oldTheme.name);
        const sim = evaluateThemeSimilarity(newTheme, oldTheme);
        if (exact || sim.score >= 0.7) {
            candidates.push({ oldTheme, sim: exact ? { score: 1, reason: '同名覆盖更新' } : sim });
        }
    }
    candidates.sort((a, b) => b.sim.score - a.sim.score);

    if (!candidates.length) {
        recordCssBaseline(newTheme.name, newTheme.custom_css || '');
        resumeNativeFileInput(input);
        return;
    }

    const decision = await openThemeBidirectionalMergeModal({ newTheme, candidates, isImport: true });
    if (decision.action === 'coexist' || decision.action === 'cancel') {
        recordCssBaseline(newTheme.name, newTheme.custom_css || '');
        resumeNativeFileInput(input);
        return;
    }

    input.value = '';
    await saveUiThemeData(decision.mergedTheme);
    const sameFile = isSameResourceName(decision.keepName, decision.deleteName);
    // 导入场景下若选「以旧为主 (old_base)」，新文件从未落盘，不可调用后端删除接口
    const shouldDelete = !sameFile && decision.direction !== 'old_base';
    if (shouldDelete) {
        if (activeTheme === decision.deleteName) {
            applyTavernThemeByName(decision.keepName);
        }
        await deleteUiThemeByName(decision.deleteName);
    } else if (activeTheme === decision.keepName) {
        applyTavernThemeByName(decision.keepName);
    }
    notify('success', shouldDelete
        ? `已合并保留「${decision.keepName}」并清理「${decision.deleteName}」`
        : `已合并更新美化「${decision.keepName}」`);
}
