/**
 * 纯净小说 TXT 导出器 (Novel Reader TXT Exporter)
 * - 严格只读取每层楼当前唯一激活的消息版本，绝不导出未选中的 swipes 废稿！
 * - 非破坏性清洗：即使原存档未开启真删，导出时也会按默认勾选项剥离注释、思维链、状态栏、代码块与 HTML 美化代码
 * - 双自定义规则区（均配 ? 功能说明）：
 *   1. 自定义区间裁剪区（双填剪中间 / 前空后填剪前面[默认末个] / 前填后空剪后面[默认首个] + 空正文报错拦截标红）
 *   2. 自定义纯去标签区（双填剥掉前后外壳留正文 / 单填删全部该标签，词法级精确区分 `内容` 与 ```内容```、`*` 与 `**`）
 */

import {
    downloadTextFile,
    escapeHtml,
    escapeRegExp,
    getActiveChatTarget,
    getSTContext,
    notify,
    sanitizeFileName,
} from '../core/context.js';
import {
    DEFAULT_TXT_EXPORT_CONFIG,
    getEffectiveChatSlimConfig,
    getSettings,
    saveSettings,
} from '../core/settings.js';
import { createHelpTipToggle, openModal } from '../core/ui-modal.js';
import {
    BUILTIN_STORY_TAGS,
    RANGE_TRIM_HELP_HTML,
    fetchSavedChatData,
    hasVisibleStoryText,
    renderDualBoxRangeRulesList,
    trimSingleMessageText,
} from './chat-slimmer.js';

const FALLBACK_BUILTIN_TAG_RE = new RegExp(
    `<(${[...BUILTIN_STORY_TAGS.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?=[\\s>])(?![^>]*\\/>)[^>]*>[\\s\\S]*?<\\/\\1>`,
    'gi',
);

function applyFallbackTrimRules(text, ruleOpts) {
    const candidate = withProtectedCodeFences(text, (work) => {
        let out = work;
        const tagRules = Array.isArray(ruleOpts?.tagRules) ? ruleOpts.tagRules : [];
        const overriddenBuiltIns = new Map(); // lowerTag -> mode

        for (const r of tagRules) {
            if (!r || r.enabled === false) continue;
            const s = String(r.start || '').trim();
            const e = String(r.end || '').trim();
            const mStart = /^<([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)>$/u.exec(s);
            const mEnd = /^<\/([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)>$/u.exec(e);
            if (mStart && mEnd && mStart[1].toLowerCase() === mEnd[1].toLowerCase()) {
                const lower = mStart[1].toLowerCase();
                const mode = r.mode || 'remove';
                if (BUILTIN_STORY_TAGS.has(lower)) overriddenBuiltIns.set(lower, mode);
                const esc = escapeRegExp(lower);
                if (mode === 'remove') {
                    out = out.replace(new RegExp(`<(${esc})(?=[\\s>])(?![^>]*\\/>)[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi'), '');
                } else if (mode === 'unwrap') {
                    out = out.replace(new RegExp(`<(${esc})(?=[\\s>])(?![^>]*\\/>)[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi'), (_, _tag, inner) => inner);
                }
            }
        }

        if (ruleOpts?.useBuiltInTags !== false) {
            const removable = [...BUILTIN_STORY_TAGS.keys()]
                .filter(t => (overriddenBuiltIns.get(t) || 'remove') === 'remove')
                .sort((a, b) => b.length - a.length)
                .map(escapeRegExp);
            if (removable.length === BUILTIN_STORY_TAGS.size) {
                FALLBACK_BUILTIN_TAG_RE.lastIndex = 0;
                out = out.replace(FALLBACK_BUILTIN_TAG_RE, '');
            } else if (removable.length > 0) {
                const dynRe = new RegExp(`<(${removable.join('|')})(?=[\\s>])(?![^>]*\\/>)[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi');
                out = out.replace(dynRe, '');
            }
        }
        return out;
    });

    if (candidate !== text && !hasVisibleStoryText(candidate) && hasVisibleStoryText(text)) {
        return text;
    }
    return candidate;
}

export const TXT_UNWRAP_HELP_HTML = `
    <ul>
        <li><b>前后都填</b>（如 <code>\`</code> 与 <code>\`</code>、<code>**</code> 与 <code>**</code>）：剥掉前后标签，保留文字。</li>
        <li><b>只填一个</b>：删掉全文所有该标签，不删文字。</li>
        <li><b>长度区分</b>：填 <code>\`</code> 只剥 <code>\`内容\`</code>，不会拆 <code>\`\`\`内容\`\`\`</code>。</li>
    </ul>
`;

/**
 * 严格提取某层楼当前唯一展示的正文版本，绝不导出其他 swipes 重生成分支！
 */
export function extractActiveMessageOnly(msg) {
    if (!msg || typeof msg !== 'object') return '';
    if (typeof msg.mes === 'string' && msg.mes.length > 0) {
        return msg.mes;
    }
    if (Array.isArray(msg.swipes) && msg.swipes.length > 0) {
        const activeIdx = Number.isInteger(msg.swipe_id) && msg.swipe_id >= 0 && msg.swipe_id < msg.swipes.length
            ? msg.swipe_id
            : 0;
        return typeof msg.swipes[activeIdx] === 'string' ? msg.swipes[activeIdx] : '';
    }
    return '';
}

function decodeHtmlEntities(str) {
    const fromCode = (code) => {
        try { return String.fromCodePoint(code); } catch { return ''; }
    };
    return str
        .replace(/&nbsp;/gi, ' ')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => fromCode(parseInt(hex, 16)))
        .replace(/&#(\d{1,7});/g, (_, dec) => fromCode(parseInt(dec, 10)))
        .replace(/&amp;/gi, '&');
}

/**
 * 剥离聊天美化残留的注释 / 代码块 / HTML / SVG，转为干净自然换行段落
 */
export function stripMarkupForNovel(text, { stripCodeFences = true, stripHtmlTags = true, stripComments = true } = {}) {
    let out = String(text ?? '');

    if (stripComments) {
        out = out.replace(/<!--[\s\S]*?-->|<!––[\s\S]*?––>/g, '');
    }

    if (stripCodeFences) {
        // 1. 多行标准围栏代码块（严格反向引用同种围栏符，避免代码块内部的 ~~~ 分割线将外层 ``` 提前闭合而误吞后续正文）
        out = out.replace(/^[ \t]{0,3}(`{3,})[^`\r\n]*\r?\n[\s\S]*?^[ \t]{0,3}\1[ \t]*$/gm, '');
        out = out.replace(/^[ \t]{0,3}(~{3,})[^\r\n]*\r?\n[\s\S]*?^[ \t]{0,3}\1[ \t]*$/gm, '');
        // 2. 单行或非行首三反引号/三波浪线包裹状态框（如 ```状态```）
        out = out.replace(/(`{3,}|~{3,})[\s\S]*?\1/g, '');
    }

    if (stripHtmlTags) {
        out = out.replace(/<(style|script|svg|head|button|nav|iframe|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
        out = out.replace(/<br\s*\/?>/gi, '\n');
        out = out.replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, '\n');
        out = out.replace(/<\/?[a-zA-Z][\w:-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g, '');
        out = decodeHtmlEntities(out);
    }

    // 清理独立成行的 Markdown 分割线
    out = out.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '');
    return out;
}

const BOUNDARY_PUNCT_SET = new Set([...'`*~_-=|#+^!@$%&?:;.,/\\<>[]']);

/**
 * 为符号/标签生成严格同长度边界正则片段：
 * 例如输入 ` 时生成 (?<!`)`(?!`)，确保只命中单反引号，绝不触碰 `` 或 ```！
 */
export function buildExactTokenPattern(rawToken) {
    const tok = String(rawToken || '');
    if (!tok) return '';
    const esc = escapeRegExp(tok);
    const first = tok[0];
    const last = tok[tok.length - 1];
    const pre = BOUNDARY_PUNCT_SET.has(first) ? `(?<!${escapeRegExp(first)})` : '';
    const post = BOUNDARY_PUNCT_SET.has(last) ? `(?!${escapeRegExp(last)})` : '';
    return `${pre}${esc}${post}`;
}

/**
 * 在保护三反引号/三波浪线代码块不被内部孤立单符号串扰的前提下执行回调变换
 */
function withProtectedCodeFences(text, fn) {
    if (!text.includes('```') && !text.includes('~~~')) return fn(text);
    const stash = [];
    const masked = text.replace(/(`{3,}|~{3,})[\s\S]*?\1/g, (full) => {
        const token = `\x00STS_FENCE_${stash.length}\x00`;
        stash.push(full);
        return token;
    });
    let result = fn(masked);
    if (stash.length) {
        result = result.replace(/\x00STS_FENCE_(\d+)\x00/g, (_, idx) => stash[Number(idx)] ?? '');
    }
    return result;
}

const unwrapRegexCache = new Map();
function getCachedUnwrapRegex(key, factory) {
    if (unwrapRegexCache.has(key)) return unwrapRegexCache.get(key);
    const re = factory();
    if (unwrapRegexCache.size > 96) unwrapRegexCache.clear();
    unwrapRegexCache.set(key, re);
    return re;
}

/**
 * 执行 TXT 专属「纯去标签 / 符号清洗」规则（只删标签不删内容，严格区分 `内容` 与 ```内容```）
 */
export function applyTxtUnwrapRules(text, unwrapRules) {
    let out = String(text ?? '');
    if (!out || !Array.isArray(unwrapRules) || !unwrapRules.length) return out;

    for (const rule of unwrapRules) {
        if (!rule || rule.enabled === false) continue;
        const start = String(rule.start || '').trim();
        const end = String(rule.end || '').trim();
        if (!start && !end) continue;

        const targetsTripleFence = /`{3,}|~{3,}/.test(start) || /`{3,}|~{3,}/.test(end);
        const applyOne = (work) => {
            if (start && end) {
                const key = `pair@@${start}@@${end}`;
                const re = getCachedUnwrapRegex(key, () => new RegExp(
                    `${buildExactTokenPattern(start)}([\\s\\S]*?)${buildExactTokenPattern(end)}`,
                    'g',
                ));
                re.lastIndex = 0;
                return work.replace(re, (_, inner) => inner);
            }
            const single = start || end;
            const key = `single@@${single}`;
            const re = getCachedUnwrapRegex(key, () => new RegExp(buildExactTokenPattern(single), 'g'));
            re.lastIndex = 0;
            return work.replace(re, '');
        };

        out = targetsTripleFence ? applyOne(out) : withProtectedCodeFences(out, applyOne);
    }
    return out;
}

// 兼容旧版自定义正则编译缓存
const customRegexCache = new Map();
function getCustomRegex(pattern) {
    if (customRegexCache.has(pattern)) return customRegexCache.get(pattern);
    let re = null;
    try {
        re = new RegExp(pattern, 'gm');
    } catch {}
    if (customRegexCache.size > 64) customRegexCache.clear();
    customRegexCache.set(pattern, re);
    return re;
}

/**
 * 清洗常见默认行内包裹符号与自定义纯去标签规则
 */
export function applyNovelSymbolRules(text, config) {
    let out = String(text ?? '');

    // 1. 执行双框纯去标签规则
    if (Array.isArray(config?.unwrapRules) && config.unwrapRules.length > 0) {
        out = applyTxtUnwrapRules(out, config.unwrapRules);
    }

    // 2. 兼容旧版用户已保存的自定义替换规则
    if (Array.isArray(config?.customReplacements)) {
        for (const rule of config.customReplacements) {
            if (!rule || rule.enabled === false || !rule.pattern) continue;
            if (rule.isRegex) {
                const re = getCustomRegex(rule.pattern);
                if (re) {
                    re.lastIndex = 0;
                    out = out.replace(re, rule.replace ?? '');
                }
            } else {
                out = out.split(rule.pattern).join(rule.replace ?? '');
            }
        }
    }

    // 3. 默认可勾选常见行内包裹符清洗（精确长度匹配：单/双反引号绝不误拆 ```内容``` 代码块）
    const cleanWraps = config?.stripWrapSymbols !== undefined
        ? Boolean(config.stripWrapSymbols)
        : Boolean(config?.stripAsterisks || config?.stripBackticks || config?.stripTildes);
    if (cleanWraps) {
        out = withProtectedCodeFences(out, (work) => work
            .replace(/(?<!\*)\*\*([^\n*]+)\*\*(?!\*)/g, (_, s) => s)
            .replace(/(?<!\*)\*([^\n*]+)\*(?!\*)/g, (_, s) => s)
            .replace(/(?<!`)``([^`\n]+)``(?!`)/g, (_, s) => s)
            .replace(/(?<!`)`([^`\n]+)`(?!`)/g, (_, s) => s)
            .replace(/(?<!~)~~([^\n~]+)~~(?!~)/g, (_, s) => s));
    }

    return out;
}

/**
 * 应用段落首行缩进策略（支持智能防重复缩进）
 */
export function applyParagraphIndentation(text, indentMode = 'smart') {
    const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
    const processed = [];

    for (const rawLine of lines) {
        if (!rawLine.trim()) {
            if (processed.length > 0 && processed.at(-1) !== '') {
                processed.push('');
            }
            continue;
        }

        if (indentMode === 'strip') {
            processed.push(rawLine.replace(/^[\s\u3000]+/, '').trimEnd());
        } else if (indentMode === 'smart') {
            processed.push('　　' + rawLine.replace(/^[\s\u3000]+/, '').trimEnd());
        } else {
            processed.push(rawLine.trimEnd());
        }
    }

    while (processed.length && processed[0] === '') processed.shift();
    while (processed.length && processed.at(-1) === '') processed.pop();
    return processed.join('\n');
}

function isNonStorySystemMessage(msg) {
    if (msg.is_system !== true || msg.is_user === true) return false;
    if (msg.extra?.type) return true;
    return !msg.extra?.api && !Array.isArray(msg.swipes);
}

/**
 * 将消息列表转换为纯净小说 TXT，并附带自定义区间防空正文报错拦截统计
 */
export function convertMessagesToNovelTxtWithReport(messages, exportConfig = DEFAULT_TXT_EXPORT_CONFIG, trimRuleConfig = null, meta = {}) {
    const cfg = { ...DEFAULT_TXT_EXPORT_CONFIG, ...exportConfig };
    const stripComments = cfg.stripComments !== false;
    const hasCustomRanges = Array.isArray(cfg.rangeRules) && cfg.rangeRules.some(
        r => r && r.enabled !== false && (String(r.start || '').trim() || String(r.end || '').trim()),
    );

    const blocks = [];
    const previewBlocks = [];
    const emptyBlockedFloors = [];
    const emptyBlockedByRule = new Map();
    let exportedCount = 0;
    const maxExported = Number(meta.maxExportedFloors) > 0 ? Number(meta.maxExportedFloors) : 0;
    const previewCap = Number(meta.previewFloorCap) > 0 ? Number(meta.previewFloorCap) : 0;

    if (meta.bookTitle) {
        blocks.push(meta.bookTitle);
    }

    const total = Array.isArray(messages) ? messages.length : 0;
    for (let i = 0; i < total; i++) {
        if (maxExported > 0 && exportedCount >= maxExported) break;
        if (i === 0 && cfg.skipFirstFloor) continue;
        const msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;

        const isUser = msg.is_user === true;
        if (isNonStorySystemMessage(msg)) continue;
        if (isUser && !cfg.includeUser) continue;
        if (!isUser && !cfg.includeAi) continue;

        let text = extractActiveMessageOnly(msg);
        if (!text || !text.trim()) continue;

        // 1. 按会话瘦身规则剥离 <think> / <summy> / 状态栏 / 小剧场 / 会话自定义标签
        if (cfg.applyTrimRules) {
            const ruleOpts = {
                useBuiltInTags: trimRuleConfig?.trimOptions?.useBuiltInTags !== false,
                stripComments,
                tagRules: trimRuleConfig?.tagRules || [],
            };
            const trimmed = trimSingleMessageText(text, ruleOpts);
            if (!trimmed.skipped) {
                text = trimmed.text;
            } else if (!trimmed.emptyBlocked) {
                text = applyFallbackTrimRules(text, ruleOpts);
            }
        }

        // 2. 执行 TXT 界面独立的自定义双框区间裁剪（含空正文报错拦截与规则标红记录）
        if (hasCustomRanges && text.trim()) {
            const rangeRes = trimSingleMessageText(text, {
                useBuiltInTags: false,
                stripComments: false,
                tagRules: cfg.rangeRules,
            });
            if (rangeRes.emptyBlocked) {
                emptyBlockedFloors.push({ floor: i, reason: rangeRes.reason || '裁剪后正文将为空，已拦截保护' });
                for (const rIdx of (rangeRes.blockedRuleIndices || [])) {
                    emptyBlockedByRule.set(rIdx, (emptyBlockedByRule.get(rIdx) || 0) + 1);
                }
            } else if (!rangeRes.skipped && rangeRes.changed) {
                text = rangeRes.text;
            }
        }

        // 3. 剥离注释、代码块与 HTML 美化元素
        text = stripMarkupForNovel(text, {
            stripComments,
            stripCodeFences: cfg.stripCodeFences !== undefined ? Boolean(cfg.stripCodeFences) : Boolean(cfg.stripHtmlTags),
            stripHtmlTags: Boolean(cfg.stripHtmlTags),
        });

        // 4. 纯去标签双框清洗与常见包裹符清洗
        text = applyNovelSymbolRules(text, cfg);

        // 5. 段落首行缩进处理
        text = applyParagraphIndentation(text, cfg.indentMode);
        if (!text.trim()) continue;

        // 6. 自动章节标题插入
        let chapTitle = '';
        if (cfg.chapterEveryN > 0 && exportedCount % cfg.chapterEveryN === 0) {
            const chapNum = Math.floor(exportedCount / cfg.chapterEveryN) + 1;
            chapTitle = `第 ${chapNum} 章`;
            blocks.push(chapTitle);
        }

        exportedCount++;

        // 7. 说话人前缀格式
        const speakerName = msg.name || (isUser ? (meta.userName || '你') : (meta.charName || '角色'));
        let formattedBlock = text;
        if (cfg.speakerMode === 'name') {
            formattedBlock = `${speakerName}：\n${text}`;
        } else if (cfg.speakerMode === 'bracket') {
            formattedBlock = `【${speakerName}】\n${text}`;
        }
        blocks.push(formattedBlock);
        if (previewCap > 0 && exportedCount <= previewCap) {
            if (chapTitle) previewBlocks.push(chapTitle);
            previewBlocks.push(formattedBlock);
        }
    }

    const rawGap = Number(cfg.floorGapLines);
    const gapLines = Number.isFinite(rawGap) ? Math.max(0, rawGap) : 1;
    const gap = '\n'.repeat(gapLines + 1);
    const finalTxt = blocks.length ? (blocks.join(gap).replace(/^\n+/, '').trimEnd() + '\n') : '';
    const previewTxt = previewBlocks.length ? (previewBlocks.join(gap).replace(/^\n+/, '').trimEnd() + '\n') : '';
    return {
        text: finalTxt,
        previewText: previewCap > 0 ? previewTxt : finalTxt,
        emptyBlockedFloors,
        emptyBlockedByRule,
    };
}

/**
 * 将消息列表转换为纯净小说阅读器 TXT 全文
 */
export function convertMessagesToNovelTxt(messages, exportConfig = DEFAULT_TXT_EXPORT_CONFIG, trimRuleConfig = null, meta = {}) {
    return convertMessagesToNovelTxtWithReport(messages, exportConfig, trimRuleConfig, meta).text;
}

/**
 * 原地渲染纯净小说 TXT 导出设置与实时预览视图
 */
export async function renderNovelExportView(body, footer, { externalTarget = null, onBack = null } = {}) {
    body.innerHTML = `<div class="sts-view-stage sts-empty">正在读取会话正文…</div>`;
    footer.replaceChildren();

    let messages = null;
    let charName = '';
    let chatId = '';
    let profileKey = '';

    if (externalTarget) {
        try {
            const loaded = await fetchSavedChatData(externalTarget);
            if (!body.isConnected) return;
            messages = loaded.messages;
            charName = externalTarget.charName || '会话';
            chatId = loaded.cleanFile;
            profileKey = externalTarget.isGroup ? `group:${externalTarget.groupId}` : `char:${externalTarget.avatar}`;
        } catch (err) {
            if (body.isConnected) {
                body.innerHTML = `<div class="sts-alert sts-alert-danger">读取存档失败：${escapeHtml(err?.message || err)}</div>`;
            }
            return;
        }
    } else {
        const active = getActiveChatTarget();
        const ctx = getSTContext();
        if (!active || !Array.isArray(ctx?.chat)) {
            body.innerHTML = `<div class="sts-view-stage sts-empty">当前未打开聊天。可在「全馆存档」列表中对任意存档使用 TXT 导出。</div>`;
            return;
        }
        messages = ctx.chat;
        charName = active.charName;
        chatId = active.chatId;
        profileKey = active.profileKey;
    }

    const settings = getSettings();
    const cfg = structuredClone({ ...DEFAULT_TXT_EXPORT_CONFIG, ...settings.txtExport });
    if (!Array.isArray(cfg.rangeRules)) cfg.rangeRules = [];
    if (!Array.isArray(cfg.unwrapRules)) cfg.unwrapRules = [];
    if (settings.txtExport && settings.txtExport.stripWrapSymbols === undefined) {
        cfg.stripWrapSymbols = settings.txtExport.stripAsterisks !== false || settings.txtExport.stripBackticks !== false;
    }
    if (settings.txtExport && settings.txtExport.stripComments === undefined) {
        cfg.stripComments = true;
    }

    const trimCfg = getEffectiveChatSlimConfig(profileKey);
    const userName = String(getSTContext()?.name1 || '');

    body.replaceChildren();
    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    if (externalTarget) {
        const targetBanner = document.createElement('div');
        targetBanner.className = 'sts-wizard-summary';
        targetBanner.innerHTML = `<i class="fa-solid fa-book-open"></i><span>导出目标：${escapeHtml(charName)} · ${escapeHtml(chatId)} (${messages.length} 楼)</span>`;
        stage.appendChild(targetBanner);
    }

    let textDebounceTimer = null;
    const persistOnly = () => {
        settings.txtExport = structuredClone(cfg);
        saveSettings();
    };
    const saveCfg = () => {
        clearTimeout(textDebounceTimer);
        persistOnly();
        refreshPreview();
    };
    const saveCfgDebounced = () => {
        clearTimeout(textDebounceTimer);
        textDebounceTimer = setTimeout(() => {
            persistOnly();
            refreshPreview();
        }, 250);
    };

    // 1. 默认排版与清洗勾选卡片
    const formCard = document.createElement('div');
    formCard.className = 'sts-card';
    formCard.innerHTML = `<div class="sts-section-title">排版与清洗 <span class="sts-hint" style="font-weight:400;">仅导出当前选中回复，不改动原存档</span></div>`;

    const toggleGrid = document.createElement('div');
    toggleGrid.className = 'sts-check-grid';

    const makeCb = (label, key, title = '') => {
        const l = document.createElement('label');
        l.className = 'sts-check-item';
        if (title) l.title = title;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(cfg[key]);
        cb.onchange = () => { cfg[key] = cb.checked; saveCfg(); };
        const sp = document.createElement('span');
        sp.textContent = label;
        l.append(cb, sp);
        toggleGrid.appendChild(l);
    };

    makeCb('包含 AI 回复', 'includeAi');
    makeCb('包含 User 输入', 'includeUser');
    makeCb('跳过第 0 楼开场白', 'skipFirstFloor');
    makeCb('剥离 <!-- 注释 -->', 'stripComments', '清理 HTML 注释与异体注释块');
    makeCb('同步瘦身标签规则', 'applyTrimRules', '剥离 <think>、<summy>、状态栏、小剧场及会话瘦身规则');
    makeCb('剥离 HTML 美化标签', 'stripHtmlTags', '清理 style/svg/div/span 等排版标签');
    makeCb('剥离 ``` 代码块', 'stripCodeFences', '清理 ```...``` 与 ~~~...~~~ 围栏代码块');
    makeCb('去除包裹符 ** * ` ~~', 'stripWrapSymbols', '去除行内强调/心理包裹符（精确匹配长度，不误拆 ``` 代码块）');

    formCard.appendChild(toggleGrid);

    const optRow = document.createElement('div');
    optRow.className = 'sts-form-grid';
    optRow.style.marginTop = '10px';

    const makeSelect = (labelText, key, pairs) => {
        const wrap = document.createElement('label');
        wrap.className = 'sts-field';
        const sp = document.createElement('span');
        sp.className = 'sts-field-label';
        sp.textContent = labelText;
        const sel = document.createElement('select');
        sel.className = 'sts-select';
        for (const [v, t] of pairs) {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = t;
            if (cfg[key] === v) o.selected = true;
            sel.appendChild(o);
        }
        sel.onchange = () => { cfg[key] = sel.value; saveCfg(); };
        wrap.append(sp, sel);
        optRow.appendChild(wrap);
    };

    makeSelect('首行缩进', 'indentMode', [
        ['smart', '智能补齐（不重复缩进）'],
        ['keep', '保持原样'],
        ['strip', '全部清除'],
    ]);

    makeSelect('角色名显示', 'speakerMode', [
        ['hide', '隐藏（纯正文）'],
        ['bracket', '【角色名】分段'],
        ['name', '角色名：分段'],
    ]);

    const chapWrap = document.createElement('label');
    chapWrap.className = 'sts-field';
    chapWrap.title = '每 N 楼插入一个章节标题，0 为不插';
    chapWrap.innerHTML = `<span class="sts-field-label">每 N 楼插一章（0 = 不插）</span>`;
    const chapIn = document.createElement('input');
    chapIn.type = 'number';
    chapIn.min = '0';
    chapIn.className = 'sts-input';
    chapIn.value = String(cfg.chapterEveryN || 0);
    chapIn.oninput = () => {
        cfg.chapterEveryN = Math.max(0, parseInt(chapIn.value, 10) || 0);
        saveCfgDebounced();
    };
    chapWrap.append(chapIn);
    optRow.appendChild(chapWrap);

    formCard.appendChild(optRow);

    // 2. 自定义区域 ①：前后双框区间裁剪（删标签及区间内容 + 防空标红）
    const rangeCard = document.createElement('div');
    rangeCard.className = 'sts-card';
    const rangeHeader = document.createElement('div');
    rangeHeader.className = 'sts-row';
    rangeHeader.style.justifyContent = 'space-between';
    const rangeTitle = document.createElement('span');
    rangeTitle.className = 'sts-section-title';
    rangeTitle.style.margin = '0';
    rangeTitle.textContent = '区间裁剪';
    const { btn: rangeHelpBtn, panel: rangeHelpPanel } = createHelpTipToggle(RANGE_TRIM_HELP_HTML);
    rangeTitle.appendChild(rangeHelpBtn);

    const addRangeBtn = document.createElement('button');
    addRangeBtn.type = 'button';
    addRangeBtn.className = 'sts-btn sts-btn-sm';
    addRangeBtn.textContent = '＋ 添加区间';
    addRangeBtn.title = '删除标签及区间内的内容';
    rangeHeader.append(rangeTitle, addRangeBtn);

    const rangeListEl = document.createElement('div');
    const rangeListCtrl = renderDualBoxRangeRulesList(rangeListEl, {
        rules: cfg.rangeRules,
        allowModeSelect: false,
        emptyHintText: '',
        onTextDebounced: saveCfgDebounced,
        onImmediateChange: saveCfg,
    });
    addRangeBtn.onclick = () => {
        cfg.rangeRules.push({ enabled: true, start: '', end: '', mode: 'remove', anchor: 'auto' });
        rangeListCtrl.rerender();
        persistOnly();
    };
    rangeCard.append(rangeHeader, rangeHelpPanel, rangeListEl);

    // 3. 自定义区域 ②：纯去标签 / 包裹符号（只删标签不删内容，区分 ` 与 ```）
    const unwrapCard = document.createElement('div');
    unwrapCard.className = 'sts-card';
    const unwrapHeader = document.createElement('div');
    unwrapHeader.className = 'sts-row';
    unwrapHeader.style.justifyContent = 'space-between';
    const unwrapTitle = document.createElement('span');
    unwrapTitle.className = 'sts-section-title';
    unwrapTitle.style.margin = '0';
    unwrapTitle.textContent = '去标签（保留正文）';
    const { btn: unwrapHelpBtn, panel: unwrapHelpPanel } = createHelpTipToggle(TXT_UNWRAP_HELP_HTML);
    unwrapTitle.appendChild(unwrapHelpBtn);

    const addUnwrapBtn = document.createElement('button');
    addUnwrapBtn.type = 'button';
    addUnwrapBtn.className = 'sts-btn sts-btn-sm';
    addUnwrapBtn.textContent = '＋ 添加标签';
    unwrapHeader.append(unwrapTitle, addUnwrapBtn);

    const unwrapListEl = document.createElement('div');
    function renderUnwrapList() {
        unwrapListEl.replaceChildren();
        if (!cfg.unwrapRules.length) return;
        cfg.unwrapRules.forEach((rule, idx) => {
            const row = document.createElement('div');
            row.className = 'sts-row';
            row.style.marginTop = '6px';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = rule.enabled !== false;
            cb.onchange = () => { rule.enabled = cb.checked; saveCfg(); };

            const sIn = document.createElement('input');
            sIn.className = 'sts-input';
            sIn.placeholder = '前标签，如 ` ** 『';
            sIn.style.cssText = 'flex:1 1 140px;min-width:115px;';
            sIn.value = rule.start || '';
            sIn.oninput = () => { rule.start = sIn.value; saveCfgDebounced(); };

            const eIn = document.createElement('input');
            eIn.className = 'sts-input';
            eIn.placeholder = '后标签（留空则删全部前标签）';
            eIn.style.cssText = 'flex:1 1 140px;min-width:115px;';
            eIn.value = rule.end || '';
            eIn.oninput = () => { rule.end = eIn.value; saveCfgDebounced(); };

            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'sts-btn sts-btn-sm sts-btn-danger';
            del.textContent = '移除';
            del.onclick = () => {
                cfg.unwrapRules.splice(idx, 1);
                renderUnwrapList();
                saveCfg();
            };

            row.append(cb, sIn, eIn, del);
            unwrapListEl.appendChild(row);
        });
    }
    addUnwrapBtn.onclick = () => {
        cfg.unwrapRules.push({ enabled: true, start: '', end: '' });
        renderUnwrapList();
        persistOnly();
    };
    renderUnwrapList();
    unwrapCard.append(unwrapHeader, unwrapHelpPanel, unwrapListEl);

    // 若旧版用户曾配置过高级正则替换，保留折叠区兼容编辑
    if (Array.isArray(cfg.customReplacements) && cfg.customReplacements.length > 0) {
        const legacyFold = document.createElement('details');
        legacyFold.style.marginTop = '8px';
        legacyFold.innerHTML = `<summary class="sts-hint">旧版正则替换规则（${cfg.customReplacements.length}）</summary>`;
        const legacyList = document.createElement('div');
        const renderLegacy = () => {
            legacyList.replaceChildren();
            cfg.customReplacements.forEach((r, idx) => {
                const row = document.createElement('div');
                row.className = 'sts-row';
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = r.enabled !== false;
                cb.onchange = () => { r.enabled = cb.checked; saveCfg(); };
                const pat = document.createElement('input');
                pat.className = 'sts-input';
                pat.style.flex = '1';
                pat.value = r.pattern || '';
                pat.oninput = () => { r.pattern = pat.value; saveCfgDebounced(); };
                const rep = document.createElement('input');
                rep.className = 'sts-input';
                rep.style.flex = '1';
                rep.value = r.replace || '';
                rep.oninput = () => { r.replace = rep.value; saveCfgDebounced(); };
                const del = document.createElement('button');
                del.type = 'button';
                del.className = 'sts-btn sts-btn-sm sts-btn-danger';
                del.textContent = '移除';
                del.onclick = () => { cfg.customReplacements.splice(idx, 1); renderLegacy(); saveCfg(); };
                row.append(cb, pat, rep, del);
                legacyList.appendChild(row);
            });
        };
        renderLegacy();
        legacyFold.appendChild(legacyList);
        unwrapCard.appendChild(legacyFold);
    }

    // 4. 实时小说排版预览卡片（含空正文报错标红横幅）
    const previewCard = document.createElement('div');
    previewCard.className = 'sts-card';
    previewCard.innerHTML = `<div class="sts-section-title">预览 <span class="sts-hint" style="font-weight:400;">前 10 楼</span></div>`;
    const emptyGuardAlert = document.createElement('div');
    emptyGuardAlert.className = 'sts-alert sts-alert-danger';
    emptyGuardAlert.hidden = true;
    const previewPre = document.createElement('pre');
    previewPre.className = 'sts-pre';
    previewPre.style.maxHeight = '210px';
    previewPre.style.fontSize = '13.5px';
    previewCard.append(emptyGuardAlert, previewPre);

    stage.append(formCard, rangeCard, unwrapCard, previewCard);
    body.appendChild(stage);

    function refreshPreview() {
        const hasActiveRangeRules = Array.isArray(cfg.rangeRules) && cfg.rangeRules.some(
            r => r && r.enabled !== false && (String(r.start || '').trim() || String(r.end || '').trim()),
        );
        // 仅当启用了自定义区间裁剪规则时扫描前 300 楼检测防空拦截（同趟收集前 10 个有效导出块），平时仅按需格式化前 10 个有效楼层！
        const checkSlice = hasActiveRangeRules
            ? messages.slice(0, Math.min(300, messages.length))
            : messages;
        const checkReport = convertMessagesToNovelTxtWithReport(checkSlice, cfg, trimCfg, {
            charName,
            userName,
            maxExportedFloors: hasActiveRangeRules ? 0 : 10,
            previewFloorCap: 10,
        });
        rangeListCtrl.setEmptyBlockedRules(checkReport.emptyBlockedByRule);

        if (checkReport.emptyBlockedFloors.length > 0) {
            const floorsText = checkReport.emptyBlockedFloors.slice(0, 8).map(e => `#${e.floor}`).join('、');
            emptyGuardAlert.hidden = false;
            emptyGuardAlert.innerHTML = `<strong>已拦截 ${checkReport.emptyBlockedFloors.length} 楼</strong>：第 ${floorsText}${checkReport.emptyBlockedFloors.length > 8 ? ' 等' : ''} 楼按标红区间裁剪后正文为空，该区间不执行，保留原文。`;
        } else {
            emptyGuardAlert.hidden = true;
            emptyGuardAlert.textContent = '';
        }

        const sampleTxt = checkReport.previewText || '';
        previewPre.textContent = sampleTxt.trim() ? sampleTxt.trimEnd() : '（无可显示文本）';
    }

    const statusEl = document.createElement('span');
    statusEl.className = 'sts-footer-status';
    statusEl.textContent = `${charName} · 共 ${messages.length} 楼`;

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';

    if (typeof onBack === 'function') {
        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'sts-btn';
        backBtn.textContent = '← 返回';
        backBtn.onclick = () => onBack();
        actions.appendChild(backBtn);
    }

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'sts-btn sts-btn-primary';
    exportBtn.innerHTML = '<i class="fa-solid fa-file-arrow-down"></i><span>导出 TXT</span>';
    exportBtn.onclick = () => {
        try {
            if (textDebounceTimer) {
                clearTimeout(textDebounceTimer);
                textDebounceTimer = null;
                persistOnly();
            }
            const fullRes = convertMessagesToNovelTxtWithReport(messages, cfg, trimCfg, {
                bookTitle: `《${charName}》`,
                charName,
                userName,
            });
            const safeName = sanitizeFileName(`${charName}-${chatId}`.slice(0, 90), 'chat');
            downloadTextFile(fullRes.text, `${safeName}-纯净小说版.txt`);
            if (fullRes.emptyBlockedFloors.length > 0) {
                notify('warning', `已导出 TXT（${fullRes.emptyBlockedFloors.length} 楼裁剪后为空，已保留原文）`);
            } else {
                notify('success', `已导出 TXT（共 ${fullRes.text.length} 字）`);
            }
        } catch (err) {
            console.error('[ST-Slimmer] 导出小说 TXT 失败:', err);
            notify('error', `导出 TXT 失败：${err?.message || err}`);
        }
    };

    actions.appendChild(exportBtn);
    footer.append(statusEl, actions);

    refreshPreview();
    return () => {
        if (textDebounceTimer) {
            clearTimeout(textDebounceTimer);
            textDebounceTimer = null;
            persistOnly();
        }
    };
}

export async function openNovelExportModal(externalTarget = null) {
    let closed = false;
    let cleanup = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-novel-txt',
        title: '<i class="fa-solid fa-book-open"></i><span>导出小说 TXT</span>',
        size: 'wide',
        onClose: () => {
            closed = true;
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderNovelExportView(body, footer, { externalTarget });
    if (closed) {
        try { cleanup?.(); } catch {}
    }
    return { close };
}
