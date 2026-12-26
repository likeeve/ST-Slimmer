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
    diffCssKeyTweaks,
    extractExternalAssets,
    fnv1aHash,
    parseRegexLiteral,
    recordCssBaseline,
    stripBrokenUrlsFromCode,
} from '../core/css-merge.js';
import { readRegexScope } from '../core/regex-scope.js';
import { analyzeCombinations, scopeEntries } from '../core/regex-combinations.js';
import { mountCombinationPanel } from './regex-health.js';
import { deleteScanSnapshot, readScanSnapshot, writeScanSnapshot } from '../core/scan-store.js';
import { getSettings, saveSettings } from '../core/settings.js';
import {
    GENERIC_ASSET_SKELETONS,
    clusterSimilarItems,
    diceTextSimilarity,
    evaluatePreparedThemeSimilarity,
    extractAssetSeriesKey,
    extractSeriesDisplayName,
    isSameResourceName,
    normalizeSkeletonName,
    prepareThemeFingerprint,
} from '../core/similarity.js';
import {
    applySafeThemeVariables,
    confirmModal,
    createCheckItem,
    createCustomSelect,
    createFrameYielder,
    createHelpTipToggle,
    createScanProgressBar,
    formatSizeHtml,
    openModal,
    refreshAllOpenModalThemes,
    renderManualScanStandby,
    renderMergeGroupSelector,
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
const PROMPT_LEAK_RULES = [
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

function buildRegexGroupSignature(script) {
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

function scoreRegexScriptQuality(script, indexInList = 0) {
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

function detectDuplicateRegexGroups(regexList) {
    const list = Array.isArray(regexList) ? regexList : [];
    const bySig = new Map();
    const bySeries = new Map();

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
        groups.push({
            title: extractSeriesDisplayName(entries[0].script.scriptName || '未命名正则'),
            matchType: '完全一致',
            entries,
        });
    }

    // 同系列名（去版本号后一致）的多版本正则归为同源组；对泛化短名（如“状态栏”“美化”）强制校验正则规则相关性，杜绝跨作者同名误归组
    list.forEach((script, idx) => {
        if (!script || typeof script !== 'object' || alreadyGroupedIdx.has(idx)) return;
        const seriesKey = extractAssetSeriesKey(script.scriptName || '') || normalizeSkeletonName(script.scriptName || '');
        if (!seriesKey || seriesKey.length < 2) return;
        if (!bySeries.has(seriesKey)) bySeries.set(seriesKey, []);
        bySeries.get(seriesKey).push({ script, idx });
    });

    const areRegexScriptsRelated = (a, b, isGenericName) => {
        const findA = String(a?.findRegex || '').trim();
        const findB = String(b?.findRegex || '').trim();
        if (findA && findA === findB) return true;
        const findSim = (findA && findB) ? diceTextSimilarity(findA.slice(0, 240), findB.slice(0, 240)) : 0;
        if (!isGenericName && findSim >= 0.18) return true;
        const repA = String(a?.replaceString || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const repB = String(b?.replaceString || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const repSim = (repA && repB) ? diceTextSimilarity(repA, repB) : 0;
        return isGenericName ? (findSim >= 0.42 || repSim >= 0.45) : (findSim >= 0.15 || repSim >= 0.22);
    };

    for (const [seriesKey, entries] of bySeries) {
        if (entries.length < 2) continue;
        const isGeneric = GENERIC_ASSET_SKELETONS.has(seriesKey) || seriesKey.length <= 2;
        if (isGeneric) {
            // 泛化名称组：拆分为真正规则相近的连通子组
            const anchorUsed = new Set();
            for (let i = 0; i < entries.length; i++) {
                if (anchorUsed.has(i)) continue;
                const cluster = [entries[i]];
                for (let j = i + 1; j < entries.length; j++) {
                    if (anchorUsed.has(j)) continue;
                    if (areRegexScriptsRelated(entries[i].script, entries[j].script, true)) {
                        anchorUsed.add(j);
                        cluster.push(entries[j]);
                    }
                }
                if (cluster.length >= 2) {
                    anchorUsed.add(i);
                    groups.push({
                        title: extractSeriesDisplayName(cluster[0].script.scriptName || seriesKey),
                        matchType: '同名多版本',
                        entries: cluster,
                    });
                }
            }
        } else {
            groups.push({
                title: extractSeriesDisplayName(entries[0].script.scriptName || seriesKey),
                matchType: '同名多版本',
                entries,
            });
        }
    }

    return groups.map((grp, gIdx) => {
        const scored = grp.entries.map(({ script, idx }) => ({
            script,
            idx,
            key: regexItemKey(script, idx),
            sizeBytes: byteLength(`${script.findRegex || ''}${script.replaceString || ''}`),
            eval: scoreRegexScriptQuality(script, idx),
        }));
        scored.sort((a, b) => b.eval.score - a.eval.score || b.idx - a.idx);
        return {
            groupId: `grp_${gIdx}`,
            title: grp.title,
            matchType: grp.matchType,
            recommendedKey: scored[0].key,
            items: scored,
        };
    });
}

function detectGlobalRedundantAgainstPreset(globalRegexList, presetRegexList) {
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

async function auditActiveChatPromptLeaks({ onProgress = null, shouldAbort = null } = {}) {
    const ctx = getSTContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chat.length) return [];

    const regexEngine = await safeImport('../../../../regex/engine.js');
    const getRegexedString = regexEngine?.getRegexedString;
    const yieldIfNeeded = createFrameYielder(12);

    const sendable = chat.filter(m => m && !m.is_system && typeof m.mes === 'string');
    const stats = PROMPT_LEAK_RULES.map(() => ({ floorHits: 0, wastedBytes: 0 }));

    for (let j = 0; j < sendable.length; j++) {
        if (shouldAbort?.()) return [];
        const m = sendable[j];
        let outText = m.mes;
        if (m.mes && typeof getRegexedString === 'function') {
            try {
                const out = getRegexedString(m.mes, m.is_user ? 1 : 2, { isPrompt: true, depth: sendable.length - 1 - j });
                if (typeof out === 'string') outText = out;
            } catch {}
        }
        if (outText) {
            for (let r = 0; r < PROMPT_LEAK_RULES.length; r++) {
                const matches = outText.match(PROMPT_LEAK_RULES[r].testRe);
                if (matches && matches.length) {
                    stats[r].floorHits++;
                    stats[r].wastedBytes += matches.reduce((s, x) => s + byteLength(x), 0);
                }
            }
        }
        if (j % 25 === 0) onProgress?.(j + 1, sendable.length);
        await yieldIfNeeded();
    }

    const leaks = [];
    for (let r = 0; r < PROMPT_LEAK_RULES.length; r++) {
        const { floorHits, wastedBytes } = stats[r];
        if (floorHits > 0 && wastedBytes >= 24) {
            leaks.push({ ...PROMPT_LEAK_RULES[r], floorHits, wastedBytes });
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
                const onParentAbort = () => ctrl.abort();
                signal?.addEventListener?.('abort', onParentAbort, { once: true });
                const t2 = setTimeout(() => ctrl.abort(), 1600);
                const res = await fetch(url, {
                    method: 'HEAD',
                    mode: 'cors',
                    credentials: 'omit',
                    referrerPolicy: 'no-referrer',
                    signal: ctrl.signal,
                }).finally(() => {
                    clearTimeout(t2);
                    signal?.removeEventListener?.('abort', onParentAbort);
                });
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
    const yieldIfNeeded = createFrameYielder(12);
    let finished = 0;
    const total = assetQueue.length;
    let cursor = 0;
    let lastEmitAt = 0;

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
            const now = Date.now();
            if (!ctrl.signal.aborted && (finished === 1 || finished === total || now - lastEmitAt >= 65)) {
                lastEmitAt = now;
                onProgress?.(finished, total);
            }
            await yieldIfNeeded();
        }
    };

    try {
        await Promise.all(Array.from({ length: Math.min(5, assetQueue.length) }, () => worker()));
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

function isAnyModalOrPopupOpen() {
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

/**
 * 供预设导入合并完成后直接标记当前指纹为「已检」，防止导入后二次弹窗
 */
export async function markCurrentRegexStateScanned() {
    try {
        const { fingerprint } = await readRegexScope();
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

function currentRegexFindings(state, settings) {
    const entries = scopeEntries(state.groups);
    const findings = [];
    for (const { active, script, group } of entries) {
        if (!active) continue;
        const risk = analyzeRegexScriptRisk(script, { runMicroBench: false });
        if (risk.level === 'broken' || risk.level === 'warn') {
            findings.push({ scopeLabel: group.label, script, tag: risk.tag, detail: risk.level === 'warn' ? risk.detail : '', badgeType: risk.level === 'broken' ? 'danger' : 'warn' });
        }
    }
    for (const issue of analyzeCombinations(entries, { ignored: settings.ignoredRegexIssues })) {
        if (!issue.ignored) findings.push({ scopeLabel: issue.entry.group.label, script: issue.entry.script, tag: issue.tag, detail: issue.detail, badgeType: 'warn' });
    }

    return findings;
}

async function runSilentActiveRegexGuard(seq) {
    const settings = getSettings();
    if (!settings.silentRegexGuard || presetImportInProgress || isGenerating()) return;
    // 当前有任何弹窗（如导入查重向导、酒馆原生启用绑定正则询问框）正在显示时礼让顺延，绝不抢弹双窗！
    if (isAnyModalOrPopupOpen()) {
        scheduleSilentActiveRegexGuard(2600);
        return;
    }

    const state = await readRegexScope();
    if (seq !== silentGuardSeq || presetImportInProgress || isAnyModalOrPopupOpen()) return;

    if (Array.isArray(settings.scannedRegexFingerprints) && settings.scannedRegexFingerprints.includes(state.fingerprint)) {
        return; // 该预设与启用正则组合已检测过且未发生变更，0 打扰秒过！
    }

    const findings = currentRegexFindings(state, settings);

    // 无论有无问题均立即记入已扫指纹：没问题绝不吭声，有问题也只提醒这一次！
    rememberScannedFingerprint(state.fingerprint);

    if (!findings.length || seq !== silentGuardSeq || isAnyModalOrPopupOpen()) return;

    const { body, footer, close } = openModal({
        id: 'sts-modal-regex-guard',
        title: '<i class="fa-solid fa-triangle-exclamation"></i><span>当前正则体检</span>',
        size: 'compact',
    });

    const visible = findings.slice(0, 8);
    const hints = new Set(visible.map(f => f.detail).filter(Boolean));
    const listHtml = visible.map(f => `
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
        <div class="sts-hint" style="margin-bottom:6px;" title="同一配置只提醒一次">发现 ${findings.length} 项待检查：</div>
        <div class="sts-list" style="max-height:210px;">${listHtml}</div>
        ${[...hints].map(hint => `<div class="sts-hint">${escapeHtml(hint)}</div>`).join('')}
    `;

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';

    const ignoreBtn = document.createElement('button');
    ignoreBtn.type = 'button';
    ignoreBtn.className = 'sts-btn';
    ignoreBtn.textContent = '暂不处理';
    ignoreBtn.onclick = close;

    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = 'sts-btn';
    detailBtn.textContent = '打开体检';
    detailBtn.onclick = () => {
        close();
        openRegexCleanupModal('health');
    };

    detailBtn.classList.add('sts-btn-primary');
    actions.append(ignoreBtn, detailBtn);
    footer.appendChild(actions);
}

// ============================================================================
// 正则同源双向覆盖合并弹窗（针对同名多版本正则组 & 导入同名正则）
// ============================================================================

function mergeTwoRegexScripts(newScript, oldScript, {
    inheritSwitchAndDepth = true,
    cssOverrides = new Map(),
} = {}) {
    const out = structuredClone(newScript);
    if (inheritSwitchAndDepth) {
        if (typeof oldScript.disabled === 'boolean') out.disabled = oldScript.disabled;
        if (normalizeDepth(oldScript.minDepth) !== null) out.minDepth = oldScript.minDepth;
        if (normalizeDepth(oldScript.maxDepth) !== null) out.maxDepth = oldScript.maxDepth;
        if (Array.isArray(oldScript.placement) && oldScript.placement.length) out.placement = structuredClone(oldScript.placement);
    }
    if (cssOverrides.size > 0 && /<style\b/i.test(out.replaceString || '')) {
        out.replaceString = applyCssSelectedOverrides(out.replaceString, cssOverrides);
    }
    return out;
}

function buildRegexGroupMemberMeta(item) {
    const s = item.script || {};
    const risk = item.eval?.risk;
    const badges = [];
    badges.push({ text: s.disabled ? '已禁用' : '启用中', type: s.disabled ? '' : 'good' });
    if (s.markdownOnly) badges.push({ text: '仅显示', type: '' });
    if (s.promptOnly) badges.push({ text: '仅发送', type: '' });
    if (risk?.level === 'broken') badges.push({ text: risk.tag, type: 'danger' });
    else if (risk?.level === 'warn') badges.push({ text: risk.tag, type: 'warn' });

    const findPreview = String(s.findRegex || '').replace(/\s+/g, ' ').trim().slice(0, 52);
    return {
        id: item.key,
        name: s.scriptName || '未命名正则',
        sub: findPreview ? `查找：${findPreview}` : '',
        badges,
        sizeBytes: item.sizeBytes || byteLength(`${s.findRegex || ''}${s.replaceString || ''}`),
        rawItem: item,
    };
}

function openRegexGroupMergeModal({ groupTitle = '', matchType = '', items = [], onCommit }) {
    if (!Array.isArray(items) || items.length < 2) return;

    const members = items.map(buildRegexGroupMemberMeta);
    let baseId = members[0].id;
    const checkedIds = new Set(members.slice(1).map(m => m.id));
    let inheritMeta = false;
    let keepExtraCssBlocks = false;
    const pickedOverrides = new Map();
    let overridesSeededForKey = '';
    let busy = false;

    const { body, footer, close } = openModal({
        id: 'sts-modal-regex-merge',
        title: '<i class="fa-solid fa-layer-group"></i><span>同源正则去重与合并</span>',
        size: 'wide',
    });

    const render = () => {
        body.replaceChildren();
        footer.replaceChildren();

        const baseMember = members.find(m => m.id === baseId) || members[0];
        baseId = baseMember.id;
        const checkedSources = members.filter(m => m.id !== baseId && checkedIds.has(m.id));
        const primarySource = checkedSources[0] || null;

        const baseReplace = baseMember.rawItem.script.replaceString || '';
        const hasBaseStyleTag = /<style\b/i.test(baseReplace);
        const canDiffPrimaryCss = Boolean(
            hasBaseStyleTag && primarySource && /<style\b/i.test(primarySource.rawItem.script.replaceString || ''),
        );
        const seedKey = `${baseId}|${primarySource?.id || ''}`;
        const cssDiff = canDiffPrimaryCss
            ? diffCssKeyTweaks(baseReplace, primarySource.rawItem.script.replaceString || '')
            : { diffs: [], oldOnlyBlocks: [], newOnlyBlocks: [] };

        const mergedExtraBlocks = [];
        if (hasBaseStyleTag && checkedSources.length > 0) {
            const seenSel = new Set();
            for (const src of checkedSources) {
                const srcRep = src.rawItem.script.replaceString || '';
                if (!/<style\b/i.test(srcRep)) continue;
                const d = src === primarySource ? cssDiff : diffCssKeyTweaks(baseReplace, srcRep);
                for (const blk of d.oldOnlyBlocks) {
                    const normSel = blk.selector.replace(/\s+/g, ' ').trim().toLowerCase();
                    if (normSel && !seenSel.has(normSel)) {
                        seenSel.add(normSel);
                        mergedExtraBlocks.push(blk);
                    }
                }
            }
        }

        if (overridesSeededForKey !== seedKey) {
            overridesSeededForKey = seedKey;
            pickedOverrides.clear();
            for (const d of cssDiff.diffs) {
                if (d.confirmedUserEdit) {
                    pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                }
            }
        }

        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';

        renderMergeGroupSelector(stage, {
            clusters: [{ title: groupTitle, members }],
            activeClusterIdx: 0,
            reasonText: matchType || '同名多版本',
            members,
            baseId,
            checkedIds,
            onChangeBase: (nextBaseId) => {
                baseId = nextBaseId;
                checkedIds.clear();
                for (const m of members) {
                    if (m.id !== baseId) checkedIds.add(m.id);
                }
                render();
            },
            onToggleCheck: (id, nextChecked) => {
                if (nextChecked) checkedIds.add(id);
                else checkedIds.delete(id);
                render();
            },
        });

        if (checkedSources.length > 0) {
            const optCard = document.createElement('div');
            optCard.className = 'sts-card';
            const checkGrid = document.createElement('div');
            checkGrid.className = 'sts-check-grid';
            optCard.appendChild(checkGrid);

            const metaRow = createCheckItem('继承待清理项的开关、深度与作用位置', inheritMeta);
            metaRow.cb.onchange = () => { inheritMeta = metaRow.cb.checked; };
            checkGrid.appendChild(metaRow.lbl);

            if (hasBaseStyleTag && mergedExtraBlocks.length > 0) {
                const addRow = createCheckItem(`并入待清理项独有样式块 (${mergedExtraBlocks.length})`, keepExtraCssBlocks);
                addRow.cb.onchange = () => { keepExtraCssBlocks = addRow.cb.checked; };
                checkGrid.appendChild(addRow.lbl);
            }

            if (cssDiff.diffs.length > 0) {
                const sub = document.createElement('div');
                sub.className = 'sts-section-title';
                sub.style.marginTop = '8px';
                sub.textContent = `样式属性差异（${cssDiff.diffs.length} 项，勾选采用「${primarySource.name}」的值）`;
                optCard.appendChild(sub);

                const list = document.createElement('div');
                list.className = 'sts-list';
                list.style.maxHeight = '170px';
                for (const d of cssDiff.diffs) {
                    const row = document.createElement('label');
                    row.className = 'sts-list-item';
                    row.style.cursor = 'pointer';
                    const cz = document.createElement('span');
                    cz.className = 'sts-check-zone';
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.checked = pickedOverrides.has(d.key);
                    cb.onchange = () => {
                        if (cb.checked) pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                        else pickedOverrides.delete(d.key);
                    };
                    cz.appendChild(cb);
                    const main = document.createElement('div');
                    main.className = 'sts-list-main';
                    main.innerHTML = `
                        <div class="sts-list-title">
                            <span class="sts-badge ${d.priority <= 1 ? 'sts-badge-warn' : ''}">${escapeHtml(d.badge)}</span>
                            <code>${escapeHtml(d.selector)} → ${escapeHtml(d.prop)}</code>
                        </div>
                        <div class="sts-list-sub">保留项：<code>${escapeHtml(d.newVal.slice(0, 48))}</code> ｜ 待清理项：<code>${escapeHtml(d.oldVal.slice(0, 48))}</code></div>
                    `;
                    row.append(cz, main);
                    list.appendChild(row);
                }
                optCard.appendChild(list);
            }
            stage.appendChild(optCard);
        }

        body.appendChild(stage);

        const statusSpan = document.createElement('span');
        statusSpan.className = 'sts-footer-status';
        statusSpan.textContent = checkedSources.length > 0
            ? `保留「${baseMember.name}」 · 清理 ${checkedSources.length} 条`
            : '请勾选至少 1 条待清理项';

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = close;
        actions.appendChild(cancelBtn);

        const runCommit = async (withMerge) => {
            if (busy || !checkedSources.length) return;
            busy = true;
            render();
            try {
                let mergedScript = structuredClone(baseMember.rawItem.script);
                if (withMerge && primarySource) {
                    mergedScript = mergeTwoRegexScripts(mergedScript, primarySource.rawItem.script, {
                        inheritSwitchAndDepth: inheritMeta,
                        cssOverrides: pickedOverrides,
                    });
                    if (keepExtraCssBlocks && mergedExtraBlocks.length > 0 && /<style\b/i.test(mergedScript.replaceString || '')) {
                        mergedScript.replaceString = applyCssSelectedOverrides(mergedScript.replaceString, null, mergedExtraBlocks);
                    }
                }
                const removeIndices = checkedSources.map(s => s.rawItem.idx);
                await onCommit({
                    keepIdx: baseMember.rawItem.idx,
                    removeIndices,
                    mergedScript,
                });
                close();
            } finally {
                busy = false;
                if (body.isConnected) render();
            }
        };

        if (checkedSources.length > 0) {
            const directDelBtn = document.createElement('button');
            directDelBtn.type = 'button';
            directDelBtn.className = 'sts-btn sts-btn-danger';
            directDelBtn.disabled = busy;
            directDelBtn.textContent = `仅删勾选 (${checkedSources.length})`;
            directDelBtn.onclick = safeAsync(() => runCommit(false), '删除重复正则失败');
            actions.appendChild(directDelBtn);
        }

        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'sts-btn sts-btn-primary';
        okBtn.disabled = busy || checkedSources.length === 0;
        okBtn.textContent = '合并并清理';
        okBtn.onclick = safeAsync(() => runCommit(true), '正则合并失败');
        actions.appendChild(okBtn);

        footer.append(statusSpan, actions);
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

// The silent popup and a user-requested scan have independent histories.
// A live count or a dismissed warning must never mark this page as scanned.
async function readRegexInventory(forceFresh = false) {
    const { list, activeName } = await fetchAllChatCompletionPresets({ forceFresh });
    const state = await readRegexScope();
    const active = state.groups.find(g => g.type === state.engine.SCRIPT_TYPES.PRESET);
    const currentName = active?.id[0] === 'openai' ? active.id[1] : activeName;
    const presets = list.map(p => {
        if (p.name !== currentName || active?.id[0] !== 'openai') return p;
        const extensions = { ...p.data.extensions, regex_scripts: active.scripts };
        return { ...p, data: { ...p.data, extensions } };
    });
    const rules = presets.map(p => [p.name, p.data.extensions?.regex_scripts])
        .filter(([, scripts]) => scripts?.length).sort(([a], [b]) => a.localeCompare(b));
    const signature = state.fingerprint + ':' + fnv1aHash(JSON.stringify([currentName, rules]));
    return { list: presets, activeName: currentName, signature, scope: state.fingerprint };
}

function saveRegexScan(signature) {
    return writeScanSnapshot('regex_v1', { scanned: true, signature });
}

/**
 * 原地渲染「正则分域查重、前端外链/字体阻塞体检与高危回溯排查」视图（首次手动触发 + 实时进度条）
 */
export async function renderRegexCleanupView(body, footer, { initialTab = 'global', forceScan = false } = {}) {
    footer.replaceChildren();
    const ctx = getSTContext();
    let standbyAbort = null;
    let assetScanCtrl = null;
    let healthAborted = false;

    const mountActiveRegexManager = (inventory, scannedSignature) => {
        let presets = inventory?.list;
        let activePresetName = inventory?.activeName || '';
        if (!body.isConnected) return;
        const hasRegex = p => Array.isArray(p.data?.extensions?.regex_scripts) && p.data.extensions.regex_scripts.length > 0;
        let presetsWithRegex = (presets || []).filter(hasRegex);

        let scopeTab = initialTab || 'global';
        let selectedPresetName = presetsWithRegex.find(p => p.name === activePresetName)?.name || presetsWithRegex[0]?.name || '';
        const toDeleteKeys = new Set();
        let renderSeq = 0;
        let busy = false;

        function applyPresetList(fresh) {
            const switched = activePresetName !== fresh.activeName;
            inventory = fresh;
            presets = fresh.list;
            activePresetName = fresh.activeName;
            presetsWithRegex = presets.filter(hasRegex);
            if (switched || !presetsWithRegex.some(p => p.name === selectedPresetName)) {
                selectedPresetName = presetsWithRegex.find(p => p.name === activePresetName)?.name || presetsWithRegex[0]?.name || '';
            }
        }

        async function syncInventoryAfterLocalEdit() {
            let state = await readRegexScope();
            const activeGroup = state.groups.find(g => g.type === state.engine.SCRIPT_TYPES.PRESET);
            const currentName = activeGroup?.id[0] === 'openai' ? activeGroup.id[1] : activePresetName;
            if (activeGroup?.id[0] === 'openai') {
                const editedCurrent = presets?.find(p => p.name === currentName);
                const nextScripts = editedCurrent?.data?.extensions?.regex_scripts;
                if (Array.isArray(nextScripts) && activeGroup.scripts !== nextScripts) {
                    activeGroup.scripts.splice(0, activeGroup.scripts.length, ...nextScripts);
                    state = await readRegexScope();
                }
            }
            const nextActive = state.groups.find(g => g.type === state.engine.SCRIPT_TYPES.PRESET);
            const nextList = (presets || []).map(p => {
                if (p.name !== currentName || nextActive?.id[0] !== 'openai') return p;
                return { ...p, data: { ...p.data, extensions: { ...p.data.extensions, regex_scripts: nextActive.scripts } } };
            });
            const rules = nextList.map(p => [p.name, p.data.extensions?.regex_scripts])
                .filter(([, scripts]) => scripts?.length).sort(([a], [b]) => a.localeCompare(b));
            const signature = state.fingerprint + ':' + fnv1aHash(JSON.stringify([currentName, rules]));
            applyPresetList({ list: nextList, activeName: currentName, signature, scope: state.fingerprint });
            scannedSignature = signature;
            await saveRegexScan(signature);
            rememberScannedFingerprint(state.fingerprint);
        }

        body.replaceChildren();
        footer.replaceChildren();
        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';

        const topBar = document.createElement('div');
        topBar.className = 'sts-row';
        topBar.style.cssText = 'justify-content:space-between;align-items:center;margin:0 0 8px;gap:6px;';

        const tabs = document.createElement('div');
        tabs.className = 'sts-tabs';
        tabs.style.cssText = 'margin-bottom:0;flex:1 1 auto;';
        const tabDefs = [
            ['global', '全局查重'],
            ['global_vs_preset', '预设残留'],
            ['preset_internal', '预设内查重'],
            ['assets', '外链/字体'],
            ['health', '正则体检'],
        ];
        for (const [val, label] of tabDefs) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `sts-tab ${scopeTab === val ? 'active' : ''}`;
            b.textContent = label;
            b.onclick = safeAsync(async () => {
                if (busy) return;
                if (val !== 'health') {
                    busy = true;
                    rescanBtn.disabled = true;
                    contentWrap.inert = true;
                    updateFooterCount();
                    try {
                        if (!inventory || inventory.scope !== (await readRegexScope()).fingerprint) {
                            const fresh = await readRegexInventory();
                            if (!stage.isConnected) return;
                            applyPresetList(fresh);
                        }
                    } finally {
                        busy = false;
                        rescanBtn.disabled = false;
                        contentWrap.inert = false;
                        updateFooterCount();
                    }
                }
                assetScanCtrl?.abort();
                healthAborted = true;
                viewProg.hide();
                scopeTab = val;
                toDeleteKeys.clear();
                for (const c of tabs.children) c.classList.remove('active');
                b.classList.add('active');
                renderView();
            }, '切换正则页面失败');
            tabs.appendChild(b);
        }

        const rescanBtn = document.createElement('button');
        rescanBtn.type = 'button';
        rescanBtn.className = 'sts-btn sts-btn-sm';
        rescanBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>重扫</span>';
        const rescanLabel = rescanBtn.innerHTML;
        rescanBtn.onclick = safeAsync(async () => {
            if (busy) return;
            busy = true;
            rescanBtn.disabled = true;
            rescanBtn.textContent = '重扫中…';
            contentWrap.inert = true;
            updateFooterCount();
            assetScanCtrl?.abort();
            assetScanCtrl = null;
            const seq = ++renderSeq;
            const current = () => stage.isConnected && renderSeq === seq;
            try {
                let summary;
                if (scopeTab === 'health') {
                    summary = await renderHealthTab(seq, true);
                    if (!current()) return;
                    if (!summary) {
                        notify('info', '已停止重扫');
                        return;
                    }
                } else {
                    const fresh = await readRegexInventory(true);
                    if (!current()) return;
                    applyPresetList(fresh);
                    toDeleteKeys.clear();
                    scannedSignature = fresh.signature;
                    renderView();
                    await saveRegexScan(scannedSignature);
                    if (!stage.isConnected) return;
                    summary = scopeTab === 'global' ? getGlobalRegexArray().length + ' 条全局正则'
                        : scopeTab === 'assets' ? '外链清单，链接可用性请点「检测外链」'
                        : selectedPresetName ? selectedPresetName + ' · ' + selectedScripts().length + ' 条正则' : '暂无预设正则';
                }
                notify('success', '已重扫 · ' + summary);
            } finally {
                busy = false;
                contentWrap.inert = false;
                rescanBtn.disabled = false;
                rescanBtn.innerHTML = rescanLabel;
                viewProg.hide();
                updateFooterCount();
            }
        }, '正则重扫失败');

        const { btn: regexHelpBtn, panel: regexHelpPanel } = createHelpTipToggle(`
            <ul>
                <li><b>预设残留</b>：预设内已自带同款正则，全局里旧的重复副本可清理避免跑两遍。</li>
                <li><b>剥离坏链</b>：只移除美化正则里失效卡顿的网图/字体链接，保留原排版。</li>
            </ul>
        `);
        const rightTools = document.createElement('div');
        rightTools.className = 'sts-row';
        rightTools.style.cssText = 'margin:0;gap:5px;flex-shrink:0;';
        rightTools.append(rescanBtn, regexHelpBtn);

        topBar.append(tabs, rightTools);

        const viewProg = createScanProgressBar();
        const contentWrap = document.createElement('div');
        stage.append(topBar, regexHelpPanel, viewProg.el, contentWrap);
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

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'sts-btn sts-btn-primary';
        delBtn.disabled = true;

        footerActions.append(autoPickBtn, stripUrlsBtn, disableSelBtn, delBtn);
        footer.append(statusSpan, footerActions);

        let scopedEntryLookup = new Map();
        let healthPanel;

    function updateFooterCount() {
        const cnt = toDeleteKeys.size;
        statusSpan.textContent = `已选 ${cnt} 条`;
        delBtn.textContent = cnt > 0 ? `清理选项 (${cnt})` : '清理选项';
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
        await syncInventoryAfterLocalEdit();
    }

    function renderDuplicateGroupsUI(groups, onCommitGroupMerge) {
        contentWrap.replaceChildren();

        if (!groups.length) {
            appendEmptyCard(scopeTab === 'global'
                ? '全局正则未发现重复。查看当前预设、角色和美化深度提醒，请点「正则体检」。'
                : '预设内查重 · ' + selectedScripts().length + ' 条正则中未发现重复。');
            autoPickBtn.style.display = 'none';
            updateFooterCount();
            return;
        }

        autoPickBtn.style.display = '';
        autoPickBtn.textContent = '勾选每组其余项';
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
            card.className = 'sts-card sts-dup-group-card';
            const head = document.createElement('div');
            head.className = 'sts-row';
            head.style.justifyContent = 'space-between';
            head.innerHTML = `
                <div class="sts-row" style="gap:6px;">
                    <span class="sts-section-title" style="margin:0;">${escapeHtml(grp.title || '重复组')}</span>
                    <span class="sts-badge ${grp.matchType === '完全一致' ? 'sts-badge-em' : ''}">${escapeHtml(grp.matchType)} · ${grp.items.length}</span>
                </div>
            `;

            if (grp.items.length >= 2 && typeof onCommitGroupMerge === 'function') {
                const mergeGroupBtn = document.createElement('button');
                mergeGroupBtn.type = 'button';
                mergeGroupBtn.className = 'sts-btn sts-btn-sm';
                mergeGroupBtn.innerHTML = '<i class="fa-solid fa-layer-group"></i><span>对比合并</span>';
                mergeGroupBtn.onclick = () => {
                    openRegexGroupMergeModal({
                        groupTitle: grp.title,
                        matchType: grp.matchType,
                        items: grp.items,
                        onCommit: onCommitGroupMerge,
                    });
                };
                head.appendChild(mergeGroupBtn);
            }
            card.appendChild(head);

            const listEl = document.createElement('div');
            listEl.className = 'sts-list';

            for (const item of grp.items) {
                const s = item.script;
                const risk = item.eval.risk;
                const row = document.createElement('div');
                row.className = `sts-list-item ${toDeleteKeys.has(item.key) ? 'is-selected' : ''}`.trim();

                const checkZone = document.createElement('label');
                checkZone.className = 'sts-check-zone';
                checkZone.onclick = (e) => e.stopPropagation();
                const cb = createKeyCheckbox(toDeleteKeys, item.key, () => {
                    row.classList.toggle('is-selected', toDeleteKeys.has(item.key));
                    updateFooterCount();
                });
                checkZone.appendChild(cb);

                const riskBadge = risk?.level === 'broken'
                    ? `<span class="sts-badge sts-badge-danger">${escapeHtml(risk.tag)}</span>`
                    : (risk?.level === 'warn' ? `<span class="sts-badge sts-badge-warn">${escapeHtml(risk.tag)}</span>` : '');

                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title">
                        <span>${escapeHtml(s.scriptName || '未命名正则')}</span>
                        <span class="sts-badge ${s.disabled ? '' : 'sts-badge-good'}">${s.disabled ? '已禁用' : '启用中'}</span>
                        ${s.markdownOnly ? '<span class="sts-badge">仅显示</span>' : ''}
                        ${s.promptOnly ? '<span class="sts-badge">仅发送</span>' : ''}
                        ${riskBadge}
                    </div>
                `;

                const detailFold = document.createElement('details');
                detailFold.style.marginTop = '2px';
                detailFold.onclick = (e) => e.stopPropagation();
                detailFold.innerHTML = `<summary class="sts-hint">规则详情</summary>${formatRegexDetailHtml(s)}`;
                main.appendChild(detailFold);

                row.style.cursor = 'pointer';
                row.onclick = () => {
                    cb.checked = !cb.checked;
                    cb.dispatchEvent(new Event('change'));
                };

                const sizeCol = document.createElement('div');
                sizeCol.className = 'sts-item-size';
                const sizeMain = document.createElement('div');
                sizeMain.className = 'sts-item-size-main';
                sizeMain.innerHTML = formatSizeHtml(formatBytes(item.sizeBytes || 0));
                sizeCol.appendChild(sizeMain);

                row.append(checkZone, main, sizeCol);
                listEl.appendChild(row);
            }
            card.appendChild(listEl);
            contentWrap.appendChild(card);
        }
        updateFooterCount();
    }

    function selectedScripts() {
        return presetsWithRegex.find(p => p.name === selectedPresetName)?.data.extensions.regex_scripts ?? [];
    }

    function renderPendingScan() {
        contentWrap.replaceChildren();
        autoPickBtn.style.display = 'none';
        delBtn.style.display = 'none';
        toDeleteKeys.clear();
        updateFooterCount();
        statusSpan.textContent = '待重扫';
        if (scopeTab !== 'global' && presetsWithRegex.length) contentWrap.appendChild(renderPresetPickerBar());
        const card = document.createElement('div');
        card.className = 'sts-card sts-empty';
        card.setAttribute('role', 'status');
        const title = document.createElement('strong');
        title.textContent = scannedSignature ? '正则配置已变化，待重扫' : '当前配置尚未扫描';
        const hint = document.createElement('p');
        hint.className = 'sts-hint';
        hint.textContent = '已读取当前数量。重扫后才会显示本次检查结果。';
        const scan = document.createElement('button');
        scan.type = 'button';
        scan.className = 'sts-btn sts-btn-primary';
        scan.textContent = '立即重扫';
        scan.onclick = () => rescanBtn.click();
        card.append(title, hint, scan);
        contentWrap.appendChild(card);
    }

    function renderPresetPickerBar() {
        const bar = document.createElement('div');
        bar.className = 'sts-row';
        bar.style.marginBottom = '8px';
        bar.innerHTML = `<span class="sts-section-title" style="margin:0;">预设：</span>`;
        const sel = createCustomSelect({
            options: presetsWithRegex.map(p => [
                p.name,
                `${p.name}${p.name === activePresetName ? ' (当前)' : ''} · ${p.data.extensions.regex_scripts.length} 条`,
            ]),
            value: selectedPresetName,
            onChange: (val) => {
                selectedPresetName = val;
                toDeleteKeys.clear();
                renderView();
            },
        });
        sel.style.flex = '1';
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
            probeBtn.textContent = '停止';
            viewProg.show(`检测外链 0/${queue.length}`, () => ctrl.abort());
            viewProg.update(0, queue.length);
            try {
                await probeAssetQueue(queue, {
                    ctrl,
                    isAlive: () => toolBar.isConnected && scopeTab === 'assets',
                    onProgress: (done, total) => {
                        probeBtn.textContent = `停止 (${done}/${total})`;
                        viewProg.update(done, total, `检测外链 ${done}/${total}`);
                    },
                });
            } finally {
                if (assetScanCtrl === ctrl) assetScanCtrl = null;
                viewProg.hide();
            }
            if (!busy && toolBar.isConnected && scopeTab === 'assets') renderAssetsTab();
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
            row.className = `sts-list-item ${toDeleteKeys.has(r.cKey) ? 'is-selected' : ''}`.trim();

            const checkZone = document.createElement('label');
            checkZone.className = 'sts-check-zone';
            checkZone.onclick = (e) => e.stopPropagation();
            const cb = createKeyCheckbox(toDeleteKeys, r.cKey, () => {
                row.classList.toggle('is-selected', toDeleteKeys.has(r.cKey));
                updateFooterCount();
            });
            checkZone.appendChild(cb);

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
            row.append(checkZone, main);
            listCard.appendChild(row);
        }
        contentWrap.appendChild(listCard);
        updateFooterCount();
    }

    async function renderHealthTab(seq, rescan = false) {
        // Assemble the refreshed report off-screen so cancellation keeps the previous report usable.
        const report = rescan ? document.createDocumentFragment() : contentWrap;
        if (!rescan) contentWrap.replaceChildren();
        autoPickBtn.style.display = 'none';
        stripUrlsBtn.style.display = 'none';
        disableSelBtn.style.display = '';
        healthAborted = false;
        const state = await readRegexScope();
        if (healthAborted || seq !== renderSeq || !contentWrap.isConnected) return;
        const entries = scopeEntries(state.groups);
        const totals = entries.length + ' 条正则 · ' + entries.filter(e => e.active).length + ' 条生效';
        const panel = mountCombinationPanel(report, state, entries, () => {
            inventory = null;
            toDeleteKeys.clear();
            renderView();
        });
        const lookup = new Map();
        function publish() {
            if (healthAborted || seq !== renderSeq || !contentWrap.isConnected) return;
            scopedEntryLookup = lookup;
            healthPanel = panel;
            if (rescan) {
                toDeleteKeys.clear();
                contentWrap.replaceChildren(report);
            }
            updateFooterCount();
            return totals;
        }
        const allScoped = entries.filter(e => e.group.allowed).map(e => {
            const item = { ...e, scopeTag: e.group.label, cKey: e.group.type + ':' + e.index };
            lookup.set(item.cKey, item);
            return item;
        });
        const yieldIfNeeded = createFrameYielder(12);
        const riskyItems = [];
        const totalScoped = Math.max(1, allScoped.length);
        viewProg.show(`排查卡顿风险 0/${allScoped.length}`, () => { healthAborted = true; });

        for (let i = 0; i < allScoped.length; i++) {
            if (healthAborted || seq !== renderSeq || !contentWrap.isConnected) {
                if (seq === renderSeq) viewProg.hide();
                return;
            }
            const entry = allScoped[i];
            const risk = analyzeRegexScriptRisk(entry.script, { runMicroBench: !entry.script.disabled });
            if (risk.level === 'broken' || (risk.level === 'warn' && !entry.script.disabled)) {
                riskyItems.push({ ...entry, risk });
            }
            if (i % 15 === 0 || i === allScoped.length - 1) {
                viewProg.update(i + 1, totalScoped, `排查卡顿风险 ${i + 1}/${allScoped.length}`);
            }
            await yieldIfNeeded();
        }

        const riskCard = document.createElement('div');
        riskCard.className = 'sts-card';
        riskCard.innerHTML = `<div class="sts-section-title" title="范围：全局 + 当前预设 + 当前角色">正则错误与卡顿风险</div>`;
        if (!riskyItems.length) {
            appendHtml(riskCard, `<div style="font-size:13px;color:var(--sts-good);">未发现正则错误或卡顿风险。</div>`);
        } else {
            for (const item of riskyItems) {
                const row = document.createElement('div');
                row.className = `sts-list-item ${!rescan && toDeleteKeys.has(item.cKey) ? 'is-selected' : ''}`.trim();
                const checkZone = document.createElement('label');
                checkZone.className = 'sts-check-zone';
                checkZone.onclick = (e) => e.stopPropagation();
                const cb = createKeyCheckbox(toDeleteKeys, item.cKey, () => {
                    row.classList.toggle('is-selected', toDeleteKeys.has(item.cKey));
                    updateFooterCount();
                });
                if (rescan) cb.checked = false;
                checkZone.appendChild(cb);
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
                panel.addControls(main, item);
                row.append(checkZone, main);
                riskCard.appendChild(row);
            }
        }
        report.appendChild(riskCard);
        if (!rescan) publish();

        // 2. 当前会话漏网标签扫描
        const leakCard = document.createElement('div');
        leakCard.className = 'sts-card';
        const leakHead = document.createElement('div');
        leakHead.className = 'sts-row';
        leakHead.style.cssText = 'justify-content:space-between;margin:0 0 6px;';
        const leakTitle = document.createElement('div');
        leakTitle.className = 'sts-section-title';
        leakTitle.style.margin = '0';
        leakTitle.textContent = '当前聊天 · 发送侧标签预览';
        const { btn: leakHelpBtn, panel: leakHelpPanel } = createHelpTipToggle(
            '仅模拟普通发送时的正则处理，实际上下文还受截断等设置影响。部分标签用于维持剧情，确认不需要后再过滤。',
        );
        leakHead.append(leakTitle, leakHelpBtn);
        leakCard.append(leakHead, leakHelpPanel);
        const liveChat = getSTContext()?.chat;
        if (!liveChat?.length || !state.enabled) {
            appendHtml(leakCard, '<div class="sts-hint">开启原生 Regex 并进入聊天后可检测。</div>');
            report.appendChild(leakCard);
            if (rescan) return publish();
            return;
        }
        let leaks = [];
        try {
            viewProg.update(0, liveChat.length, `检测发送侧标签 0/${liveChat.length}`);
            leaks = await auditActiveChatPromptLeaks({
                shouldAbort: () => healthAborted || seq !== renderSeq || !contentWrap.isConnected,
                onProgress: (done, tot) => viewProg.update(done, tot, `检测聊天漏发标签 ${done}/${tot}`),
            });
        } catch { leaks = null; }
        if (seq !== renderSeq || !contentWrap.isConnected) return;
        viewProg.hide();
        if (healthAborted) return;
        if (!leaks) {
            appendHtml(leakCard, '<div class="sts-hint">发送模拟未完成，请重扫。</div>');
        } else if (!leaks.length) {
            appendHtml(leakCard, `<div style="font-size:13px;color:var(--sts-good);">模拟发送时未发现已知标签。</div>`);
        } else {
            for (const lk of leaks) {
                const row = document.createElement('div');
                row.className = 'sts-list-item';
                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title">
                        <span>${escapeHtml(lk.label)}</span>
                        <span class="sts-badge sts-badge-warn">保留 ${lk.floorHits} 楼 · ${formatBytes(lk.wastedBytes)}</span>
                    </div>
                `;
                const addFixBtn = document.createElement('button');
                addFixBtn.type = 'button';
                addFixBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
                addFixBtn.textContent = '＋ 补防发正则';
                addFixBtn.onclick = safeAsync(() => panel.addPromptFilter(lk), '添加发送过滤失败');
                row.append(main, addFixBtn);
                leakCard.appendChild(row);
            }
        }
        report.appendChild(leakCard);
        if (rescan) return publish();
    }

    function renderView() {
        const seq = ++renderSeq;
        delBtn.style.display = '';
        stripUrlsBtn.style.display = 'none';
        disableSelBtn.style.display = 'none';

        if (scopeTab !== 'health' && (!inventory || inventory.signature !== scannedSignature)) {
            renderPendingScan();
            return;
        }
        if (scopeTab === 'assets') {
            renderAssetsTab();
            return;
        }
        if (scopeTab === 'health') {
            renderHealthTab(seq).catch(err => { if (seq === renderSeq) appendEmptyCard('体检失败 · ' + err.message); });
            return;
        }

        if (scopeTab === 'global') {
            const globals = getGlobalRegexArray();
            renderDuplicateGroupsUI(
                detectDuplicateRegexGroups(globals),
                async ({ keepIdx, removeIndices, mergedScript }) => {
                    globals[keepIdx] = mergedScript;
                    const toRemove = (Array.isArray(removeIndices) ? [...removeIndices] : [])
                        .filter(i => Number.isInteger(i) && i !== keepIdx)
                        .sort((a, b) => b - a);
                    for (const idx of toRemove) globals.splice(idx, 1);
                    toDeleteKeys.clear();
                    ctx?.saveSettingsDebounced?.();
                    await syncInventoryAfterLocalEdit();
                    notify('success', `已保留选中正则并清理 ${toRemove.length} 条重复项`);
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
                async ({ keepIdx, removeIndices, mergedScript }) => {
                    const nextArr = presetScripts.slice();
                    nextArr[keepIdx] = mergedScript;
                    const toRemove = (Array.isArray(removeIndices) ? [...removeIndices] : [])
                        .filter(i => Number.isInteger(i) && i !== keepIdx)
                        .sort((a, b) => b - a);
                    for (const idx of toRemove) nextArr.splice(idx, 1);
                    toDeleteKeys.clear();
                    const newData = { ...targetPreset.data, extensions: { ...targetPreset.data.extensions, regex_scripts: nextArr } };
                    await saveChatCompletionPreset(targetPreset.name, newData);
                    targetPreset.data = newData;
                    await syncInventoryAfterLocalEdit();
                    notify('success', `已保留选中正则并清理 ${toRemove.length} 条重复项`);
                    renderView();
                },
            );
            contentWrap.prepend(renderPresetPickerBar());
            return;
        }

        contentWrap.replaceChildren();
        contentWrap.appendChild(renderPresetPickerBar());
        const crossRedundant = detectGlobalRedundantAgainstPreset(getGlobalRegexArray(), presetScripts);

        if (!crossRedundant.length) {
            appendEmptyCard('全局正则中无此预设的重复残留。当前生效组合的提醒见「正则体检」。');
            autoPickBtn.style.display = 'none';
            updateFooterCount();
            return;
        }

        autoPickBtn.style.display = '';
        autoPickBtn.textContent = '全选残留项';
        autoPickBtn.onclick = () => {
            toDeleteKeys.clear();
            for (const r of crossRedundant) toDeleteKeys.add(r.key);
            renderView();
        };

        const listCard = document.createElement('div');
        listCard.className = 'sts-list';
        for (const r of crossRedundant) {
            const s = r.globalScript;
            const row = document.createElement('div');
            row.className = `sts-list-item ${toDeleteKeys.has(r.key) ? 'is-selected' : ''}`.trim();

            const checkZone = document.createElement('label');
            checkZone.className = 'sts-check-zone';
            checkZone.onclick = (e) => e.stopPropagation();
            const cb = createKeyCheckbox(toDeleteKeys, r.key, () => {
                row.classList.toggle('is-selected', toDeleteKeys.has(r.key));
                updateFooterCount();
            });
            checkZone.appendChild(cb);

            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(s.scriptName || '未命名')}</span>
                    <span class="sts-badge sts-badge-good">预设已自带</span>
                </div>
                <div class="sts-list-sub">全局残留 · 已被「${escapeHtml(targetPreset.name)}」内置同名规则覆盖</div>
            `;

            const sizeBytes = byteLength(`${s.findRegex || ''}${s.replaceString || ''}`);
            const sizeCol = document.createElement('div');
            sizeCol.className = 'sts-item-size';
            const sizeMain = document.createElement('div');
            sizeMain.className = 'sts-item-size-main';
            sizeMain.innerHTML = formatSizeHtml(formatBytes(sizeBytes));
            sizeCol.appendChild(sizeMain);

            row.style.cursor = 'pointer';
            row.onclick = () => {
                cb.checked = !cb.checked;
                cb.dispatchEvent(new Event('change'));
            };
            row.append(checkZone, main, sizeCol);
            listCard.appendChild(row);
        }
        contentWrap.appendChild(listCard);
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
        if (scopeTab === 'health') return healthPanel?.bulk([...toDeleteKeys].map(k => scopedEntryLookup.get(k)).filter(Boolean), false);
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
        if (scopeTab === 'health') return healthPanel?.bulk([...toDeleteKeys].map(k => scopedEntryLookup.get(k)).filter(Boolean), true);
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
            if (scopeTab === 'assets') {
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
                await syncInventoryAfterLocalEdit();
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
                    await syncInventoryAfterLocalEdit();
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
    };

    const previous = forceScan ? null : await readScanSnapshot('regex_v1');
    if (!body.isConnected) return () => {};
    if (initialTab === 'health' || previous?.data?.scanned) {
        const inventory = initialTab === 'health' ? null : await readRegexInventory();
        mountActiveRegexManager(inventory, previous?.data?.signature);
        return () => {
            assetScanCtrl?.abort();
            healthAborted = true;
        };
    }

    const globalCnt = getGlobalRegexArray().length;
    const ctrl = renderManualScanStandby(body, {
        summaryHtml: `<b>${globalCnt}</b> 条全局正则`,
        buttonText: '扫描正则与查重',
        buttonIcon: 'fa-magnifying-glass',
        onStart: async ({ progress, shouldAbort }) => {
            progress.setIndeterminate('读取预设绑定正则…');
            const inventory = await readRegexInventory(true);
            if (shouldAbort()) return;
            mountActiveRegexManager(inventory, inventory.signature);
            await saveRegexScan(inventory.signature);
        },
    });
    standbyAbort = ctrl.abort;
    if (forceScan) ctrl.trigger();

    return () => {
        standbyAbort?.();
        assetScanCtrl?.abort();
        healthAborted = true;
    };
}

export async function openRegexCleanupModal(initialTab = 'global') {
    let closed = false;
    let cleanup = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-regex',
        title: '<i class="fa-solid fa-code"></i><span>正则查重与体检</span>',
        size: 'wide',
        onClose: () => {
            closed = true;
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderRegexCleanupView(body, footer, { onClose: close, initialTab });
    if (closed) {
        try { cleanup?.(); } catch {}
    }
    return { close };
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

async function saveUiThemeData(themeObj) {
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
                refreshAllOpenModalThemes();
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

function buildSimpleZipBytes(files) {
    const enc = new TextEncoder();
    const localParts = [];
    const cdParts = [];
    let offset = 0;
    let cdSize = 0;

    const now = new Date();
    const dosYear = Math.max(0, Math.min(127, now.getFullYear() - 1980));
    const dosDate = (dosYear << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);

    for (const f of files) {
        const nameBytes = enc.encode(f.name);
        const dataBytes = enc.encode(String(f.content || ''));
        const crc = computeCrc32(dataBytes);

        const lh = new DataView(new ArrayBuffer(30));
        lh.setUint32(0, 0x04034b50, true);
        lh.setUint16(4, 20, true);
        lh.setUint16(6, 0x0800, true);
        lh.setUint16(10, dosTime, true);
        lh.setUint16(12, dosDate, true);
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
        cd.setUint16(12, dosTime, true);
        cd.setUint16(14, dosDate, true);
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
 * 合并同源美化主题的数据（以保留基准为主，选择性沿用旧面板参数、属性差异与勾选来源的独有 CSS 块）
 */
function mergeUiThemeData(newTheme, oldTheme, {
    keepOldPanelProps = false,
    cssOverrides = new Map(),
    extraOldBlocks = [],
} = {}) {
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
        extraOldBlocks,
    );
    return out;
}

function buildThemeClusterMemberMeta(themeObj, { isActive = false, isIncoming = false, id = '' } = {}) {
    const t = themeObj || {};
    const cssStr = String(t.custom_css || '');
    const cssBytes = byteLength(cssStr);
    const badges = [];
    if (isIncoming) badges.push({ text: '本次导入', type: 'em' });
    if (isActive) badges.push({ text: '使用中', type: 'good' });
    if (!cssBytes) badges.push({ text: '纯配色', type: '' });

    return {
        id: id || (isIncoming ? '__incoming__' : t.name),
        name: t.name || '未命名美化',
        rawData: t,
        isActive,
        isIncoming,
        sizeBytes: cssBytes || byteLength(JSON.stringify(t)),
        badges,
        sub: '',
    };
}

/**
 * 同源美化主题聚类去重与合并弹窗（无“新版/旧版”主观标签：直接选定「保留」基准，勾选其余项合并或清理）
 */
function openThemeGroupMergeModal({ clusters, activeTheme = '', isImport = false }) {
    return new Promise((resolve) => {
        let settled = false;
        let anyApplied = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        const workingClusters = clusters.map(cl => ({
            ...cl,
            members: cl.members.map(m => (m.rawData
                ? { ...m }
                : buildThemeClusterMemberMeta(m, { isActive: m.name === activeTheme }))),
        }));

        let clusterIdx = 0;
        let clusterSearch = '';
        let baseId = '';
        const checkedIds = new Set();
        let keepPanelProps = false;
        let keepExtraBlocks = false;
        const pickedOverrides = new Map();
        let overridesSeedKey = '';
        let busy = false;

        const syncCheckedForBase = (cl) => {
            checkedIds.clear();
            pickedOverrides.clear();
            overridesSeedKey = '';
            keepPanelProps = false;
            keepExtraBlocks = false;
            const baseMember = cl.members.find(m => m.id === baseId);
            for (const m of cl.members) {
                if (m.id === baseId) continue;
                if (isImport && !baseMember?.isIncoming) {
                    if (m.isIncoming) {
                        checkedIds.add(m.id);
                        keepExtraBlocks = true;
                    }
                } else {
                    checkedIds.add(m.id);
                }
            }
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

        initClusterSelection(0);

        const { body, footer, close } = openModal({
            id: 'sts-modal-theme-merge',
            title: '<i class="fa-solid fa-layer-group"></i><span>同源美化去重与合并</span>',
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

            const checkedSources = uiMembers.filter(m => m.id !== baseId && (m.lockedSource || checkedIds.has(m.id)));
            const deletableSources = checkedSources.filter(m => !m.isIncoming);
            const primarySource = checkedSources[0] || null;

            const baseCss = baseMember.rawData?.custom_css || '';
            const nextSeedKey = `${baseId}|${primarySource?.id || ''}`;
            const cssDiff = primarySource
                ? diffCssKeyTweaks(baseCss, primarySource.rawData?.custom_css || '', primarySource.name || '')
                : { diffs: [], oldOnlyBlocks: [], newOnlyBlocks: [] };

            const mergedExtraBlocks = [];
            if (checkedSources.length > 0) {
                const seenSel = new Set();
                for (const src of checkedSources) {
                    const d = src === primarySource
                        ? cssDiff
                        : diffCssKeyTweaks(baseCss, src.rawData?.custom_css || '', src.name || '');
                    for (const blk of d.oldOnlyBlocks) {
                        const normSel = blk.selector.replace(/\s+/g, ' ').trim().toLowerCase();
                        if (normSel && !seenSel.has(normSel)) {
                            seenSel.add(normSel);
                            mergedExtraBlocks.push(blk);
                        }
                    }
                }
            }

            if (overridesSeedKey !== nextSeedKey) {
                overridesSeedKey = nextSeedKey;
                pickedOverrides.clear();
                for (const d of cssDiff.diffs) {
                    if (d.confirmedUserEdit) {
                        pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                    }
                }
            }

            let panelDiffCount = 0;
            if (primarySource?.rawData) {
                for (const k of Object.keys(primarySource.rawData)) {
                    if (k === 'name' || k === 'custom_css') continue;
                    if (JSON.stringify(primarySource.rawData[k]) !== JSON.stringify(baseMember.rawData?.[k])) panelDiffCount++;
                }
            }

            const stage = document.createElement('div');
            stage.className = 'sts-view-stage';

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
                members: uiMembers,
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
                    pickedOverrides.clear();
                    overridesSeedKey = '';
                    render();
                },
            });

            if (checkedSources.length > 0 && (panelDiffCount > 0 || mergedExtraBlocks.length > 0 || cssDiff.diffs.length > 0)) {
                const optCard = document.createElement('div');
                optCard.className = 'sts-card';
                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                optCard.appendChild(checkGrid);

                if (panelDiffCount > 0) {
                    const pRow = createCheckItem(`沿用待清理项的面板字号与配色 (${panelDiffCount} 项)`, keepPanelProps);
                    pRow.cb.onchange = () => { keepPanelProps = pRow.cb.checked; };
                    checkGrid.appendChild(pRow.lbl);
                }
                if (mergedExtraBlocks.length > 0) {
                    const bRow = createCheckItem(`并入待清理项独有 CSS 块 (${mergedExtraBlocks.length})`, keepExtraBlocks);
                    bRow.cb.onchange = () => { keepExtraBlocks = bRow.cb.checked; };
                    checkGrid.appendChild(bRow.lbl);
                }

                if (cssDiff.diffs.length > 0) {
                    const head = document.createElement('div');
                    head.className = 'sts-section-title';
                    head.style.marginTop = (panelDiffCount > 0 || mergedExtraBlocks.length > 0) ? '8px' : '0';
                    head.textContent = `CSS 属性差异（${cssDiff.diffs.length} 项，勾选采用「${primarySource.name}」的值）`;
                    optCard.appendChild(head);

                    const list = document.createElement('div');
                    list.className = 'sts-list';
                    list.style.maxHeight = '185px';
                    for (const d of cssDiff.diffs) {
                        const row = document.createElement('label');
                        row.className = 'sts-list-item';
                        row.style.cursor = 'pointer';
                        const cz = document.createElement('span');
                        cz.className = 'sts-check-zone';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = pickedOverrides.has(d.key);
                        cb.onchange = () => {
                            if (cb.checked) pickedOverrides.set(d.key, { selector: d.selector, prop: d.prop, keepVal: d.oldVal });
                            else pickedOverrides.delete(d.key);
                        };
                        cz.appendChild(cb);
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        main.innerHTML = `
                            <div class="sts-list-title">
                                <span class="sts-badge ${d.priority <= 1 ? 'sts-badge-warn' : ''}">${escapeHtml(d.badge)}</span>
                                <code>${escapeHtml(d.selector)} → ${escapeHtml(d.prop)}</code>
                            </div>
                            <div class="sts-list-sub">保留项：<code>${escapeHtml(d.newVal.slice(0, 52))}</code> ｜ 待清理项：<code>${escapeHtml(d.oldVal.slice(0, 52))}</code></div>
                        `;
                        row.append(cz, main);
                        list.appendChild(row);
                    }
                    optCard.appendChild(list);
                }

                stage.appendChild(optCard);
            }

            body.appendChild(stage);

            const statusSpan = document.createElement('span');
            statusSpan.className = 'sts-footer-status';
            statusSpan.textContent = checkedSources.length > 0
                ? `保留「${baseMember.name}」${deletableSources.length > 0 ? ` · 清理 ${deletableSources.length} 套` : ''}`
                : '请勾选至少 1 套待处理美化';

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
                coexistBtn.className = 'sts-btn';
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
                    let finalTheme = structuredClone(baseMember.rawData);
                    if (mergeOptions && (primarySource || mergedExtraBlocks.length > 0)) {
                        finalTheme = mergeUiThemeData(finalTheme, primarySource?.rawData || null, {
                            keepOldPanelProps: keepPanelProps,
                            cssOverrides: pickedOverrides,
                            extraOldBlocks: keepExtraBlocks ? mergedExtraBlocks : [],
                        });
                    }

                    const needSaveBase = mergeOptions || baseMember.isIncoming;
                    if (needSaveBase) {
                        await saveUiThemeData(finalTheme);
                        themeParsedMetaCache.delete(finalTheme.name);
                        if (cachedThemeAudit?.themesMetaMap) {
                            const freshMeta = await getOrParseThemeMeta(finalTheme);
                            cachedThemeAudit.themesMetaMap.set(finalTheme.name, {
                                name: finalTheme.name,
                                cssBytes: freshMeta.cssBytes,
                                hasHeavyBase64: freshMeta.hasHeavyBase64,
                                assets: freshMeta.assets,
                            });
                        }
                    }

                    let deletedCount = 0;
                    let wasActiveDeleted = false;
                    for (const delItem of deletableSources) {
                        if (isSameResourceName(delItem.name, finalTheme.name)) continue;
                        if (activeTheme === delItem.name) {
                            wasActiveDeleted = true;
                        }
                        await deleteUiThemeByName(delItem.name);
                        themeParsedMetaCache.delete(delItem.name);
                        cachedThemeAudit?.themesMetaMap?.delete(delItem.name);
                        deletedCount++;
                    }
                    if (cachedThemeAudit?.themesMetaMap && (needSaveBase || deletedCount > 0)) {
                        persistThemeSnapshot();
                    }
                    if (wasActiveDeleted || (activeTheme === finalTheme.name && needSaveBase)) {
                        applyTavernThemeByName(finalTheme.name);
                        activeTheme = finalTheme.name;
                    }

                    anyApplied = true;
                    notify('success', `已保留「${finalTheme.name}」${deletedCount > 0 ? `并清理 ${deletedCount} 套同源美化` : ''}`);

                    if (isImport) {
                        finish({ action: 'merged', handled: true });
                        close();
                        return;
                    }

                    const deletedIds = new Set(deletableSources.map(d => d.id));
                    const remainingMembers = cl.members.filter(m => !deletedIds.has(m.id)).map(m => (
                        m.id === baseMember.id ? buildThemeClusterMemberMeta(finalTheme, { isActive: m.isActive || wasActiveDeleted }) : m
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
                const directDelBtn = document.createElement('button');
                directDelBtn.type = 'button';
                directDelBtn.className = 'sts-btn sts-btn-danger';
                directDelBtn.disabled = busy;
                directDelBtn.textContent = `仅删勾选 (${deletableSources.length})`;
                directDelBtn.onclick = safeAsync(() => executeGroupCommit({ mergeOptions: false }), '删除重复美化失败');
                actions.appendChild(directDelBtn);
            }

            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'sts-btn sts-btn-primary';
            okBtn.disabled = busy || checkedSources.length === 0;
            okBtn.textContent = deletableSources.length > 0 ? '合并并清理' : '合并至保留项';
            okBtn.onclick = safeAsync(() => executeGroupCommit({ mergeOptions: true }), '美化合并失败');
            actions.appendChild(okBtn);

            footer.append(statusSpan, actions);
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
        if (!finished && pill.isConnected) refreshAllOpenModalThemes();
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

const THEME_SNAPSHOT_KEY = 'themes_v1';
const themeParsedMetaCache = new Map(); // name -> { cssRef, cssBytes, hasHeavyBase64, assets, fp }
let cachedThemeAudit = null; // { similarClusters, themesMetaMap }

function readDomLiveThemesState() {
    let activeTheme = '';
    let liveNames = null;
    if (typeof document !== 'undefined') {
        const sel = document.getElementById('themes');
        if (sel instanceof HTMLSelectElement) {
            activeTheme = sel.value || '';
            const opts = [...sel.options].map(o => String(o.value || o.textContent || '').trim()).filter(Boolean);
            if (opts.length > 0) liveNames = opts;
        }
    }
    return { activeTheme, liveNames };
}

function persistThemeSnapshot() {
    if (!cachedThemeAudit?.themesMetaMap) return;
    const metaMap = cachedThemeAudit.themesMetaMap;
    const themesMeta = [...metaMap.entries()].map(([name, m]) => ({
        name,
        cssBytes: m.cssBytes || 0,
        hasHeavyBase64: Boolean(m.hasHeavyBase64),
        assets: Array.isArray(m.assets) ? m.assets : [],
    }));
    const clusterGroups = (cachedThemeAudit.clusterGroups || [])
        .map(g => ({
            id: g.id,
            title: g.title,
            reason: g.reason,
            memberNames: (g.memberNames || []).filter(n => n && metaMap.has(n)),
        }))
        .filter(g => g.memberNames.length >= 2);
    cachedThemeAudit.clusterGroups = clusterGroups;
    writeScanSnapshot(THEME_SNAPSHOT_KEY, { themesMeta, clusterGroups }).catch(() => {});
}

async function hydrateAndReconcileThemeSnapshot() {
    const { liveNames } = readDomLiveThemesState();

    if (!cachedThemeAudit) {
        const snap = await readScanSnapshot(THEME_SNAPSHOT_KEY);
        if (!snap?.data || !Array.isArray(snap.data.themesMeta)) return false;
        const themesMetaMap = new Map();
        for (const m of snap.data.themesMeta) {
            if (m?.name) themesMetaMap.set(m.name, m);
        }
        const rawClusterGroups = Array.isArray(snap.data.clusterGroups) ? snap.data.clusterGroups : [];
        cachedThemeAudit = {
            themesMetaMap,
            clusterGroups: rawClusterGroups,
        };
    }

    if (!cachedThemeAudit.themesMetaMap) {
        cachedThemeAudit.themesMetaMap = new Map();
    }

    if (Array.isArray(liveNames) && liveNames.length > 0) {
        const liveSet = new Set(liveNames);
        let mutated = false;
        for (const k of [...cachedThemeAudit.themesMetaMap.keys()]) {
            if (!liveSet.has(k)) {
                cachedThemeAudit.themesMetaMap.delete(k);
                mutated = true;
            }
        }
        const missingNames = liveNames.filter(n => !cachedThemeAudit.themesMetaMap.has(n));
        if (missingNames.length > 0) {
            const { themes } = await fetchAllUiThemes({ useCache: false });
            for (const t of themes) {
                if (t?.name && !cachedThemeAudit.themesMetaMap.has(t.name)) {
                    const meta = await getOrParseThemeMeta(t);
                    cachedThemeAudit.themesMetaMap.set(t.name, {
                        name: t.name,
                        cssBytes: meta.cssBytes,
                        hasHeavyBase64: meta.hasHeavyBase64,
                        assets: meta.assets,
                    });
                    mutated = true;
                }
            }
        }
        if (mutated) persistThemeSnapshot();
    }
    return cachedThemeAudit.themesMetaMap.size > 0;
}

async function getOrParseThemeMeta(theme, yieldIfNeeded = null) {
    const name = String(theme?.name || '');
    const cssStr = String(theme?.custom_css || '');
    const hit = themeParsedMetaCache.get(name);
    if (hit && hit.cssRef === cssStr) return hit;

    const cssBytes = byteLength(cssStr);
    const hasHeavyBase64 = cssBytes >= 200 * 1024 && /data:(?:image|font|application|octet-stream)\//i.test(cssStr);
    const assets = extractExternalAssets(cssStr);
    if (yieldIfNeeded) await yieldIfNeeded();
    const fp = name !== 'Default' ? prepareThemeFingerprint(theme) : null;
    if (yieldIfNeeded) await yieldIfNeeded();

    const meta = { cssRef: cssStr, cssBytes, hasHeavyBase64, assets, fp };
    if (themeParsedMetaCache.size > 300) themeParsedMetaCache.clear();
    themeParsedMetaCache.set(name, meta);
    return meta;
}

async function detectSimilarThemeClustersAsync(themes, activeTheme = '', { yieldIfNeeded, onProgress, shouldAbort } = {}) {
    const list = (Array.isArray(themes) ? themes : []).filter(t => t?.name && t.name !== 'Default');
    const fpByName = new Map();
    for (let i = 0; i < list.length; i++) {
        if (shouldAbort?.()) return [];
        const meta = await getOrParseThemeMeta(list[i], yieldIfNeeded);
        fpByName.set(list[i].name, meta.fp || prepareThemeFingerprint(list[i]));
        if (yieldIfNeeded) await yieldIfNeeded();
    }
    return clusterSimilarItems(list, {
        getFingerprint: (t) => fpByName.get(t.name) || prepareThemeFingerprint(t),
        evaluateSimilarity: (fpA, fpB) => evaluatePreparedThemeSimilarity(fpA, fpB),
        getName: (t) => t.name,
        isPinned: (t) => t.name === activeTheme,
        threshold: 0.74,
        yieldIfNeeded,
        onProgress,
        shouldAbort,
    });
}

export async function renderThemeCleanupView(bodyEl, footerEl, { onClose, useCache = false, forceScan = false } = {}) {
    const seq = (themeRenderSeqs.get(bodyEl) || 0) + 1;
    themeRenderSeqs.set(bodyEl, seq);
    themeScanCtrls.get(bodyEl)?.abort();
    themeScanCtrls.delete(bodyEl);
    footerEl.replaceChildren();

    let standbyAbort = null;

    const settings = getSettings();
    if (!Array.isArray(settings.lockedThemes)) settings.lockedThemes = [];
    const lockedSet = new Set(settings.lockedThemes);

    const runInitialThemeScan = async ({ progress, shouldAbort }) => {
        const yieldIfNeeded = createFrameYielder(12);
        progress.setIndeterminate('读取美化主题配置…');
        const { themes, activeTheme } = await fetchAllUiThemes({ useCache: false });
        if (shouldAbort()) return;

        const validThemes = themes.filter(t => t?.name);
        const total = Math.max(1, validThemes.length);
        const themesMetaMap = new Map();
        for (let i = 0; i < validThemes.length; i++) {
            if (shouldAbort()) return;
            const meta = await getOrParseThemeMeta(validThemes[i], yieldIfNeeded);
            themesMetaMap.set(validThemes[i].name, {
                name: validThemes[i].name,
                cssBytes: meta.cssBytes,
                hasHeavyBase64: meta.hasHeavyBase64,
                assets: meta.assets,
            });
            if (i % 3 === 0 || i === validThemes.length - 1) {
                progress.update(Math.round(((i + 1) / total) * 60), 100, `解析主题 CSS ${i + 1}/${total}`);
            }
            await yieldIfNeeded();
        }

        const similarClusters = await detectSimilarThemeClustersAsync(validThemes, activeTheme, {
            yieldIfNeeded,
            shouldAbort,
            onProgress: (done, tot) => {
                progress.update(60 + Math.round((done / Math.max(1, tot)) * 40), 100, `聚类同源美化 ${done}/${tot}`);
            },
        });
        if (shouldAbort()) return;

        cachedThemeAudit = {
            themesMetaMap,
            clusterGroups: similarClusters.map(cl => ({
                id: cl.id,
                title: cl.title,
                reason: cl.reason,
                memberNames: (cl.members || []).map(m => m.name),
            })),
        };
        persistThemeSnapshot();
        await renderScannedThemes();
    };

    const renderScannedThemes = async () => {
        if (!bodyEl.isConnected || themeRenderSeqs.get(bodyEl) !== seq) return;
        const yieldIfNeeded = createFrameYielder(12);
        const domState = readDomLiveThemesState();
        let activeTheme = domState.activeTheme;
        const themeByName = new Map();

        if (Array.isArray(cachedUiThemes)) {
            for (const t of cachedUiThemes) {
                if (t?.name) themeByName.set(t.name, t);
            }
        }

        const ensureFullThemesMap = async () => {
            if (themeByName.size > 0 && Array.isArray(cachedUiThemes)) return themeByName;
            const fetched = await fetchAllUiThemes({ useCache: true });
            if (!activeTheme && fetched.activeTheme) activeTheme = fetched.activeTheme;
            themeByName.clear();
            for (const t of fetched.themes) {
                if (t?.name) themeByName.set(t.name, t);
            }
            return themeByName;
        };

        const rerender = () => renderThemeCleanupView(bodyEl, footerEl, { onClose, useCache: true });
        const items = [];

        const sourceNames = Array.isArray(cachedUiThemes)
            ? cachedUiThemes.map(t => String(t?.name || '')).filter(Boolean)
            : [...(cachedThemeAudit?.themesMetaMap?.keys() || [])];

        for (const name of sourceNames) {
            const fullObj = themeByName.get(name) || null;
            const isActive = name === activeTheme;
            const isLocked = lockedSet.has(name);
            let meta = cachedThemeAudit?.themesMetaMap?.get(name) || null;
            if (fullObj) {
                meta = await getOrParseThemeMeta(fullObj, yieldIfNeeded);
                cachedThemeAudit?.themesMetaMap?.set(name, {
                    name,
                    cssBytes: meta.cssBytes,
                    hasHeavyBase64: meta.hasHeavyBase64,
                    assets: meta.assets,
                });
            }
            if (!meta) continue;
            const { cssBytes, hasHeavyBase64, assets } = meta;
            const fontCount = assets.filter(a => a.kind !== 'image').length;
            const imgCount = assets.length - fontCount;
            const health = summarizeAssetHealth(assets);

            const isDefault = name === 'Default';
            const badges = [];
            if (isDefault) badges.push({ text: '内置默认', type: '' });
            if (isActive) badges.push({ text: '使用中', type: 'em' });
            if (isLocked) badges.push({ text: '已锁', type: 'warn' });
            if (hasHeavyBase64) badges.push({ text: '内嵌大图', type: 'danger' });

            if (health) {
                if (health.state === 'bad') badges.push({ text: `失效 (${health.badCount})`, type: 'danger' });
                else if (health.state === 'warn') badges.push({ text: `阻塞 (${health.warnCount})`, type: 'warn' });
                else if (health.state === 'ok') badges.push({ text: '外链正常', type: 'good' });
                else if (health.state === 'partial') badges.push({ text: `已检 ${health.checkedCount}/${health.total}`, type: '' });
            } else if (assets.length > 0) {
                badges.push({ text: `外链 ${assets.length}`, type: '' });
            }

            const isAbnormal = health?.state === 'bad' || health?.state === 'warn';
            const subParts = [];
            if (imgCount) subParts.push(`图 ${imgCount}`);
            if (fontCount) subParts.push(`字体 ${fontCount}`);

            items.push({
                id: name,
                name,
                sub: subParts.join(' · ') || (cssBytes ? '' : '纯配色'),
                badges,
                inUse: isActive,
                systemLocked: isDefault,
                userLocked: isLocked,
                filterGroup: isAbnormal ? 'abnormal' : (hasHeavyBase64 ? 'bloated' : (isLocked ? 'locked' : 'normal')),
                assets,
                cssBytes,
                sizeBytes: cssBytes,
                hasHeavyBase64,
                isAbnormal,
            });
            await yieldIfNeeded();
        }

        const uniqueAssetMap = new Map();
        for (const it of items) {
            for (const a of it.assets) {
                if (!uniqueAssetMap.has(a.url)) uniqueAssetMap.set(a.url, a.kind);
            }
        }
        const allUniqueAssets = [...uniqueAssetMap.entries()].map(([url, kind]) => ({ url, kind }));
        const uncheckedAssets = allUniqueAssets.filter(a => !urlProbeCache.has(a.url));
        const activeThemeNameSet = new Set(items.map(i => i.id));
        const rawGroups = cachedThemeAudit?.clusterGroups
            || (cachedThemeAudit?.similarClusters || []).map(cl => ({
                id: cl.id,
                title: cl.title,
                reason: cl.reason,
                memberNames: (cl.members || []).map(m => m?.name || m),
            }));
        const activeClusterGroups = rawGroups
            .map(g => ({
                ...g,
                memberNames: (g.memberNames || []).filter(n => activeThemeNameSet.has(n)),
            }))
            .filter(g => g.memberNames.length >= 2);

        const headerContainer = document.createElement('div');
        const headerTools = document.createElement('div');
        headerTools.className = 'sts-row';
        headerTools.style.cssText = 'justify-content:space-between;margin:0 0 8px;';
        const scanInfo = document.createElement('span');
        scanInfo.className = 'sts-hint';
        scanInfo.textContent = allUniqueAssets.length
            ? `外链 ${allUniqueAssets.length}（已检 ${allUniqueAssets.length - uncheckedAssets.length}）`
            : '无外部链接';
        const isViewAlive = () => headerContainer.isConnected && themeRenderSeqs.get(bodyEl) === seq;

        const btnWrap = document.createElement('div');
        btnWrap.className = 'sts-row';
        btnWrap.style.cssText = 'margin:0;gap:6px;';

        const fullRescanBtn = document.createElement('button');
        fullRescanBtn.type = 'button';
        fullRescanBtn.className = 'sts-btn sts-btn-sm';
        fullRescanBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>重扫</span>';
        fullRescanBtn.onclick = () => {
            themeScanCtrls.get(bodyEl)?.abort();
            cachedThemeAudit = null;
            cachedUiThemes = null;
            themeParsedMetaCache.clear();
            renderThemeCleanupView(bodyEl, footerEl, { onClose, forceScan: true });
        };
        btnWrap.appendChild(fullRescanBtn);

        if (activeClusterGroups.length > 0) {
            const mergeSimBtn = document.createElement('button');
            mergeSimBtn.type = 'button';
            mergeSimBtn.className = 'sts-btn sts-btn-sm';
            mergeSimBtn.innerHTML = `<i class="fa-solid fa-layer-group"></i><span>同源去重 (${activeClusterGroups.length} 组)</span>`;
            mergeSimBtn.onclick = safeAsync(async () => {
                const fullMap = await ensureFullThemesMap();
                const hydratedClusters = activeClusterGroups
                    .map(g => ({
                        id: g.id,
                        title: g.title,
                        reason: g.reason,
                        members: g.memberNames.map(n => fullMap.get(n)).filter(Boolean),
                    }))
                    .filter(g => g.members.length >= 2);
                if (!hydratedClusters.length) return;
                const changed = await openThemeGroupMergeModal({
                    clusters: hydratedClusters,
                    activeTheme,
                    isImport: false,
                });
                if (changed) {
                    await hydrateAndReconcileThemeSnapshot();
                    if (isViewAlive()) await rerender();
                }
            }, '同源美化合并失败');
            btnWrap.appendChild(mergeSimBtn);
        }

        const scanBtn = document.createElement('button');
        scanBtn.type = 'button';
        scanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        scanBtn.textContent = uncheckedAssets.length > 0
            ? (uncheckedAssets.length < allUniqueAssets.length ? `续检外链 (${uncheckedAssets.length})` : `外链体检 (${allUniqueAssets.length})`)
            : '重检外链';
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
        const { btn: themeHelpBtn, panel: themeHelpPanel } = createHelpTipToggle(
            '<b>外链体检 → 查错 → 剥离坏链</b>：可移除失效卡顿的网图或字体链接，完整保留原本配色排版。',
        );
        btnWrap.appendChild(themeHelpBtn);
        headerTools.append(scanInfo, btnWrap);

        const probeProg = createScanProgressBar();
        headerContainer.append(headerTools, themeHelpPanel, probeProg.el);

        const exportBtn = document.createElement('button');
        exportBtn.type = 'button';
        exportBtn.className = 'sts-btn';
        exportBtn.textContent = '导出选中';
        exportBtn.disabled = true;

        let currentSelectedIds = [];

        exportBtn.onclick = safeAsync(async () => {
            const fullMap = await ensureFullThemesMap();
            const picked = currentSelectedIds.map(n => fullMap.get(n)).filter(Boolean);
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
        }, '导出美化失败');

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
            scanBtn.textContent = '停止';
            probeProg.show(`检测外链 0/${queue.length}`, () => ctrl.abort());
            probeProg.update(0, queue.length);

            let finished = 0;
            try {
                finished = await probeAssetQueue(queue, {
                    ctrl,
                    isAlive: () => headerContainer.isConnected,
                    onProgress: (done, total) => {
                        scanBtn.textContent = `停止 (${done}/${total})`;
                        scanInfo.textContent = `检测中 ${done}/${total}`;
                        probeProg.update(done, total, `检测外链 ${done}/${total}`);
                    },
                });
            } finally {
                if (themeScanCtrls.get(bodyEl) === ctrl) themeScanCtrls.delete(bodyEl);
                probeProg.hide();
            }
            if (!isViewAlive()) return;
            notify('info', ctrl.signal.aborted ? `已暂停，保留 ${finished} 条结果` : '外链体检完成');
            await rerender();
        }, '外链体检异常');

        const abnormalCount = items.filter(i => i.isAbnormal).length;
        const bloatedCount = items.filter(i => i.hasHeavyBase64).length;
        const lockedCount = items.filter(i => i.userLocked).length;

        renderMultiDeleteView(bodyEl, footerEl, {
            extraHeaderActions: headerContainer,
            filters: [
                { value: 'all', label: `全部 (${items.length})` },
                { value: 'abnormal', label: `外链异常 (${abnormalCount})`, match: i => i.isAbnormal },
                { value: 'bloated', label: `体积臃肿 (${bloatedCount})`, match: i => i.hasHeavyBase64 },
                { value: 'locked', label: `已上锁 (${lockedCount})`, match: i => i.userLocked },
            ],
            sortOptions: [
                { value: 'size', label: '体积 ↓', compare: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0) },
                { value: 'assets', label: '外链数 ↓', compare: (a, b) => (b.assets?.length || 0) - (a.assets?.length || 0) },
                { value: 'name', label: '名称 A-Z', compare: (a, b) => a.name.localeCompare(b.name) },
            ],
            defaultSort: 'size',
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
                    themeParsedMetaCache.delete(targetName);
                    cachedThemeAudit?.themesMetaMap?.delete(targetName);
                    persistThemeSnapshot();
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
                    themeParsedMetaCache.delete(updated.name);
                    const freshMeta = await getOrParseThemeMeta(updated);
                    cachedThemeAudit?.themesMetaMap?.set(updated.name, {
                        name: updated.name,
                        cssBytes: freshMeta.cssBytes,
                        hasHeavyBase64: freshMeta.hasHeavyBase64,
                        assets: freshMeta.assets,
                    });
                    persistThemeSnapshot();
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
                    detailBtn.onclick = safeAsync(async (e) => {
                        e.stopPropagation();
                        const fullMap = await ensureFullThemesMap();
                        openThemeAssetDetailModal(it, fullMap.get(it.name), {
                            canDelete: !it.inUse && !lockedSet.has(it.name) && it.name !== 'Default',
                            onDeleteTheme: deleteSingleTheme,
                            onStripThemeBrokenUrls: stripThemeBadUrls,
                        });
                    }, '查看主题外链失败');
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
                        themeParsedMetaCache.delete(name);
                        cachedThemeAudit?.themesMetaMap?.delete(name);
                        count++;
                        lockedSet.delete(name);
                    } catch (err) {
                        failed.push(name);
                        console.error(`[ST-Slimmer] 删除主题 ${name} 失败:`, err);
                    }
                }
                if (count > 0) persistThemeSnapshot();
                if (settings.lockedThemes.length !== lockedSet.size) {
                    settings.lockedThemes = [...lockedSet];
                    saveSettings();
                }
                if (count) notify('success', `已删除 ${count} 套美化主题`);
                if (failed.length) notify('error', `${failed.length} 套删除失败`);
            },
        });
    };

    if (!forceScan) {
        const hasSnap = (useCache && cachedThemeAudit?.themesMetaMap?.size > 0)
            || await hydrateAndReconcileThemeSnapshot();
        if (!bodyEl.isConnected || themeRenderSeqs.get(bodyEl) !== seq) return () => {};
        if (hasSnap) {
            await renderScannedThemes();
            return () => {
                activeTryOnAbort?.();
                themeScanCtrls.get(bodyEl)?.abort();
                themeScanCtrls.delete(bodyEl);
            };
        }
    }

    const liveCtx = getSTContext();
    let domThemeCnt = Array.isArray(liveCtx?.powerUserSettings?.themes) ? liveCtx.powerUserSettings.themes.length : 0;
    if (!domThemeCnt && typeof document !== 'undefined') {
        const tSel = document.getElementById('themes');
        if (tSel instanceof HTMLSelectElement) domThemeCnt = tSel.options.length;
    }

    const ctrl = renderManualScanStandby(bodyEl, {
        summaryHtml: domThemeCnt > 0 ? `<b>${domThemeCnt}</b> 套美化主题` : '',
        buttonText: '扫描美化主题',
        buttonIcon: 'fa-magnifying-glass',
        onStart: runInitialThemeScan,
    });
    standbyAbort = ctrl.abort;
    if (forceScan) ctrl.trigger();

    return () => {
        standbyAbort?.();
        activeTryOnAbort?.();
        themeScanCtrls.get(bodyEl)?.abort();
        themeScanCtrls.delete(bodyEl);
    };
}

export async function openThemeCleanupModal() {
    let closed = false;
    let cleanup = null;
    let bodyRef = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-themes',
        title: '<i class="fa-solid fa-palette"></i><span>美化主题管理</span>',
        size: 'wide',
        onClose: () => {
            closed = true;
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
    if (closed) {
        try { cleanup?.(); } catch {}
    }
    return { close };
}

/**
 * 拦截导入新 UI 美化主题：记录原始基线指纹，若发现同源旧美化则弹出「同源去重合并」向导
 */
export async function processThemeImport(input, file) {
    if (!getSettings().interceptThemeImport || !file) {
        resumeNativeFileInput(input, ['change']);
        return;
    }
    let newTheme;
    try {
        newTheme = JSON.parse(await file.text());
    } catch {
        resumeNativeFileInput(input, ['change']);
        return;
    }
    if (!newTheme || typeof newTheme !== 'object' || !newTheme.name) {
        resumeNativeFileInput(input, ['change']);
        return;
    }

    const { themes, activeTheme } = await fetchAllUiThemes();
    const newFp = prepareThemeFingerprint(newTheme);
    const candidates = [];
    for (const oldTheme of themes) {
        if (!oldTheme?.name || oldTheme.name === 'Default') continue;
        const exact = isSameResourceName(newTheme.name, oldTheme.name);
        if (exact) {
            candidates.push({ oldTheme, sim: { score: 1, reason: '同名美化主题' } });
            continue;
        }
        const sim = evaluatePreparedThemeSimilarity(newFp, prepareThemeFingerprint(oldTheme));
        if (sim.score >= 0.74) {
            candidates.push({ oldTheme, sim });
        }
    }
    candidates.sort((a, b) => b.sim.score - a.sim.score);

    if (!candidates.length) {
        recordCssBaseline(newTheme.name, newTheme.custom_css || '');
        resumeNativeFileInput(input, ['change']);
        return;
    }

    const cluster = {
        id: 'import_theme_cluster',
        title: extractSeriesDisplayName(newTheme.name),
        reason: candidates[0].sim.reason,
        members: [
            buildThemeClusterMemberMeta(newTheme, { isIncoming: true, id: '__incoming__' }),
            ...candidates.map(c => buildThemeClusterMemberMeta(c.oldTheme, { isActive: c.oldTheme.name === activeTheme })),
        ],
    };

    const res = await openThemeGroupMergeModal({
        clusters: [cluster],
        activeTheme,
        isImport: true,
    });
    if (res?.action === 'coexist') {
        recordCssBaseline(newTheme.name, newTheme.custom_css || '');
        resumeNativeFileInput(input, ['change']);
        return;
    }

    input.value = '';
    if (res?.handled) {
        cachedThemeAudit = null;
        deleteScanSnapshot(THEME_SNAPSHOT_KEY).catch(() => {});
    }
}
