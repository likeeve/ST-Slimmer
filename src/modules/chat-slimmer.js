/**
 * 会话瘦身核心引擎 (Chat Slimmer Engine)
 * - Token 级安全解析器（跳过代码块、检测未闭合标签与注释、防空正文保护）
 * - 自动扫描发现会话中的 <xxx> 标签生成快捷胶囊
 * - 支持清理 swipes 未选中版本与 extra.reasoning 隐藏原生思维链
 * - 支持当前会话即时真删、跨角色后台历史旧档直剪、以及满 K 楼 (100+n) 滑动窗口自动真删
 */

import { assertUnchanged, chatStamp, confirmTrim } from '../core/trim-backup.js';
import { createReview, createReviewList, isLargeCut, reviewedPlan } from '../core/trim-review.js';
import { createPurposePicker, createRangeCard, describeTrimRange, trimRangeOptions } from '../core/trim-range.js';
import {
    apiPost,
    bumpArchiveCacheEpoch,
    byteLength,
    escapeHtml,
    escapeRegExp,
    formatBytes,
    getActiveChatTarget,
    getSTContext,
    isGenerating,
    isTargetActiveChat,
    notify,
    sanitizeFileName,
} from '../core/context.js';
import {
    DEFAULT_TRIM_OPTIONS,
    getEffectiveChatSlimConfig,
    getSettings,
    saveSettings,
    updateCharacterSlimProfile,
} from '../core/settings.js';
import { confirmModal, createCustomSelect, createHelpTipToggle, createNumberStepper, openModal } from '../core/ui-modal.js';

// 内置常见冗余标签库（全部小写匹配）
export const BUILTIN_STORY_TAGS = new Map([
    // 思维链与规划
    ['think', 'thinking'],
    ['thinking', 'thinking'],
    ['thought', 'thinking'],

    // 总结与记忆块
    ['summy', 'summary'],
    ['summary', 'summary'],
    ['memo', 'summary'],
    // 状态栏
    ['status', 'status'],
    ['状态栏', 'status'],
    ['status_bar', 'status'],
    // 选项、小剧场与插件附加块
    ['options', 'other'],
    ['选项', 'other'],
    ['theater', 'other'],
    ['mini_theater', 'other'],
    ['小剧场', 'other'],
    ['comment', 'other'],
    ['background', 'other'],
    ['image', 'other'],
]);

// 对齐 SillyTavern reasoning.js 完整思维链字段（含展示缓存、加密签名及反代详情，避免删后残留孤立签名导致重发校验报错）
const REASONING_EXTRA_KEYS = [
    'reasoning',
    'reasoning_duration',
    'reasoning_type',
    'reasoning_display_text',
    'reasoning_signature',
    'reasoning_details',
];

// SillyTavern 官方原生消息顶层与 extra 标准字段白名单（零第三方硬编码，用于动态反查未知插件塞入的大体积隐藏数据）
const NATIVE_TOP_MESSAGE_KEYS = new Set([
    'name', 'is_user', 'is_system', 'is_name', 'send_date', 'mes',
    'swipes', 'swipe_id', 'swipe_info', 'extra', 'force_avatar', 'original_avatar',
    'title', 'gen_started', 'gen_finished', 'timer', 'created_at',
    'id', 'cid', 'uid', 'character_avatar', 'group_id',
]);

const NATIVE_EXTRA_MESSAGE_KEYS = new Set([
    ...REASONING_EXTRA_KEYS,
    'api', 'model', 'token_count', 'time_taken', 'gen_id', 'bias', 'isSmallSys',
    'append_title', 'display_text', 'display_mode', 'character_id', 'group_id', 'swipe_id',
    'image', 'inline_image', 'image_swipes', 'title', 'media', 'media_display', 'media_index',
    'audio', 'video', 'file', 'files', 'fileLength', 'memory', 'note', 'translate',
    'tts', 'objective', 'variables', 'custom_model', 'proxy', 'include_in_prompt', 'exclude_from_prompt',
]);

const PROTECTED_STATE_KEYS = ['TavernDB_ACU_IsolatedData', 'TavernDB_ACU_NativeSwipeState'];

function selectableField(scope, key) {
    if (!key || PROTECTED_STATE_KEYS.includes(key)) return false;
    if (scope === 'top') return !NATIVE_TOP_MESSAGE_KEYS.has(key);
    return scope === 'extra' && (!NATIVE_EXTRA_MESSAGE_KEYS.has(key) || key === 'reasoning_signature');
}

const XML_TAG_SOURCE = /<\/?[\p{L}\p{N}_][\p{L}\p{N}_.:-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?\s*>/u.source;
const BRACKET_TAG_SOURCE = /\[\/?[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,24}\]|【\/?[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,24}】/u.source;

// 匹配超过约 768 字节的内嵌图片/音频/视频 Data URI（避开 1x1 透明占位小图标；严格限定合法 Base64 段与末尾 = 填充，不吞空格/HTML 属性/后续段落）
const BASE64_BODY_SOURCE = '(?:[A-Za-z0-9+/]{4,}\\r?\\n)*[A-Za-z0-9+/]{2,}={0,2}';
const DATA_URI_IMAGE_RE = new RegExp(`data:image\\/(png|jpe?g|webp|gif|bmp|avif);base64,(${BASE64_BODY_SOURCE})`, 'gi');
const DATA_URI_ANY_MEDIA_RE = new RegExp(`data:(?:image|audio|video)\\/[a-z0-9.+-]+;base64,${BASE64_BODY_SOURCE}`, 'gi');
const MD_INLINE_DATA_MEDIA_RE = new RegExp(`!\\[[^\\]]*\\]\\(\\s*(data:(?:image|audio|video)\\/[a-z0-9.+-]+;base64,${BASE64_BODY_SOURCE})(?:\\s+["'][^"']*["'])?\\s*\\)`, 'gi');
const HTML_TAG_DATA_MEDIA_RE = new RegExp(`<(?:img|audio|video|source)\\b[^>]*?\\bsrc=(["'])(data:(?:image|audio|video)\\/[a-z0-9.+-]+;base64,${BASE64_BODY_SOURCE})\\1[^>]*>`, 'gi');

function normalizeUploadImageFormat(rawFmt) {
    const lower = String(rawFmt || '').toLowerCase();
    if (lower === 'jpeg') return 'jpg';
    return lower;
}

/**
 * 在规划阶段对单楼消息中的巨型 Base64 内嵌媒体进行同步标记或剥离：
 * - mode === 'strip'：直接剥离内嵌 Base64 Data URI（正文中连同包裹它的 Markdown/HTML 媒体标签一并移除，避免残留破损空图框）
 * - mode === 'externalize'：生成占位上传任务，实际提交落盘前调用 /api/images/upload 无损转存为本地图片文件！
 */
function planMessageInlineMedia(nextMsg, mode, pendingUploads, floorIdx) {
    if (mode !== 'externalize' && mode !== 'strip') return false;
    let changed = false;
    const floorPayloadToToken = new Map();

    const processDataUriString = (str, allowExternalize = true, isProse = false) => {
        if (typeof str !== 'string' || !str.includes('base64,')) return str;
        if (mode === 'strip' || !allowExternalize) {
            let stripped = str;
            if (isProse) {
                MD_INLINE_DATA_MEDIA_RE.lastIndex = 0;
                stripped = stripped.replace(MD_INLINE_DATA_MEDIA_RE, (full, uri) => (uri.length >= 1060 ? '' : full));
                HTML_TAG_DATA_MEDIA_RE.lastIndex = 0;
                stripped = stripped.replace(HTML_TAG_DATA_MEDIA_RE, (full, _q, uri) => (uri.length >= 1060 ? '' : full));
            }
            DATA_URI_ANY_MEDIA_RE.lastIndex = 0;
            stripped = stripped.replace(DATA_URI_ANY_MEDIA_RE, full => (full.length >= 1060 ? '' : full));
            if (stripped === str) return str;
            changed = true;
            return isProse
                ? stripped.replace(/(?:[ \t]*\r?\n){3,}/g, m => (m.includes('\r') ? '\r\n\r\n' : '\n\n')).trim()
                : stripped;
        }

        // externalize 模式：把 data:image/...;base64,... 提取为上传令牌，提交时替换为真实 /user/images/... 路径
        // 同一楼层的 mes / swipes / extra.image 常包含完全相同的 Base64 图，按内容去重复用同一令牌避免重复上传多份文件
        DATA_URI_IMAGE_RE.lastIndex = 0;
        return str.replace(DATA_URI_IMAGE_RE, (full, rawFmt, b64Body) => {
            const cleanB64 = b64Body.replace(/\s+/g, '');
            if (cleanB64.length < 1024) return full;
            const normFmt = normalizeUploadImageFormat(rawFmt);
            const dedupKey = `${normFmt}:${cleanB64}`;
            const existingToken = floorPayloadToToken.get(dedupKey);
            if (existingToken) {
                changed = true;
                return existingToken;
            }
            const token = `__STS_IMG_UPLOAD_${floorIdx}_${pendingUploads.length}__`;
            floorPayloadToToken.set(dedupKey, token);
            pendingUploads.push({
                token,
                format: normFmt,
                base64: cleanB64,
                originalDataUri: full,
            });
            changed = true;
            return token;
        });
    };

    // 1. 正文 mes（例如 Markdown ![](data:image/...) 或 HTML <img src="data:image/...">）
    if (typeof nextMsg.mes === 'string' && nextMsg.mes.includes('base64,')) {
        const nextMes = processDataUriString(nextMsg.mes, true, true);
        if (nextMes !== nextMsg.mes) nextMsg.mes = nextMes;
    }

    // 2. swipes 数组内的重生成正文
    if (Array.isArray(nextMsg.swipes)) {
        let swChanged = false;
        const nextSw = nextMsg.swipes.map((sw) => {
            if (typeof sw !== 'string' || !sw.includes('base64,')) return sw;
            const out = processDataUriString(sw, true, true);
            if (out !== sw) swChanged = true;
            return out;
        });
        if (swChanged) nextMsg.swipes = nextSw;
    }

    // 3. extra 中的媒体字段 (extra.image / inline_image / image_swipes / media / audio)
    if (nextMsg.extra && typeof nextMsg.extra === 'object' && !Array.isArray(nextMsg.extra)) {
        let extCopy = null;
        const ensureExt = () => {
            if (!extCopy) extCopy = { ...nextMsg.extra };
            return extCopy;
        };

        for (const key of ['image', 'inline_image', 'audio', 'video']) {
            const val = nextMsg.extra[key];
            if (typeof val === 'string' && val.startsWith('data:') && val.includes('base64,')) {
                const canImg = key === 'image' || key === 'inline_image';
                const replaced = processDataUriString(val, canImg);
                if (replaced !== val) {
                    const target = ensureExt();
                    if (!replaced) delete target[key];
                    else target[key] = replaced;
                }
            }
        }

        if (Array.isArray(nextMsg.extra.image_swipes)) {
            let arrChanged = false;
            const nextImgSwipes = nextMsg.extra.image_swipes.map((u) => {
                if (typeof u !== 'string' || !u.startsWith('data:')) return u;
                const rep = processDataUriString(u, true);
                if (rep !== u) arrChanged = true;
                return rep;
            }).filter(Boolean);
            if (arrChanged) ensureExt().image_swipes = nextImgSwipes;
        }

        if (Array.isArray(nextMsg.extra.media)) {
            let mediaChanged = false;
            const nextMedia = [];
            for (const item of nextMsg.extra.media) {
                if (!item || typeof item !== 'object' || typeof item.url !== 'string' || !item.url.startsWith('data:')) {
                    nextMedia.push(item);
                    continue;
                }
                const rep = processDataUriString(item.url, item.type !== 'audio' && item.type !== 'video');
                if (rep !== item.url) {
                    mediaChanged = true;
                    if (rep) nextMedia.push({ ...item, url: rep });
                } else {
                    nextMedia.push(item);
                }
            }
            if (mediaChanged) ensureExt().media = nextMedia;
        }

        if (extCopy) nextMsg.extra = extCopy;
    }

    return changed;
}

/**
 * 在正式写盘前执行所有待上传的 Base64 图片转存（调用酒馆官方 POST /api/images/upload）
 * 若某张图片上传失败，自动无损回退恢复原 data:image URI，并重新校准实际节省字节数与变更楼层！
 */
async function materializePendingMediaUploads(plan, charName = '') {
    const edits = plan?.edits;
    if (!Array.isArray(edits) || !edits.length) return 0;
    const tokenToUrl = new Map();
    const uploadedByPayload = new Map();
    const cleanFolder = sanitizeFileName(String(charName || 'slimmer').replace(/^👥\s*/, '').trim(), 'slimmer');
    let uploadedCount = 0;
    let failedCount = 0;

    for (const edit of edits) {
        if (!Array.isArray(edit.pendingUploads) || !edit.pendingUploads.length) continue;
        for (const task of edit.pendingUploads) {
            const payloadKey = `${task.format}:${task.base64}`;
            if (uploadedByPayload.has(payloadKey)) {
                tokenToUrl.set(task.token, uploadedByPayload.get(payloadKey));
                continue;
            }
            try {
                const res = await apiPost('/api/images/upload', {
                    image: task.base64,
                    format: task.format,
                    ch_name: cleanFolder,
                    filename: `slim_f${edit.floor}_${Date.now()}_${uploadedCount}`,
                });
                if (typeof res?.path === 'string' && res.path) {
                    uploadedByPayload.set(payloadKey, res.path);
                    tokenToUrl.set(task.token, res.path);
                    uploadedCount++;
                } else {
                    tokenToUrl.set(task.token, task.originalDataUri);
                    failedCount++;
                }
            } catch (err) {
                console.warn(`[ST-Slimmer] 第 ${edit.floor} 楼 Base64 图片转存失败，已保留原内嵌数据:`, err);
                tokenToUrl.set(task.token, task.originalDataUri);
                failedCount++;
            }
        }
    }

    if (!tokenToUrl.size) return 0;

    const replaceTokensInValue = (val) => {
        if (typeof val === 'string') {
            let out = val;
            for (const [tk, url] of tokenToUrl) {
                if (out.includes(tk)) out = out.split(tk).join(url);
            }
            return out;
        }
        if (Array.isArray(val)) return val.map(replaceTokensInValue);
        if (val && typeof val === 'object') {
            const copy = { ...val };
            for (const k of Object.keys(copy)) copy[k] = replaceTokensInValue(copy[k]);
            return copy;
        }
        return val;
    };

    for (const edit of edits) {
        if (!Array.isArray(edit.pendingUploads) || !edit.pendingUploads.length) continue;
        edit.nextMsg = replaceTokensInValue(edit.nextMsg);
        edit.afterMes = edit.nextMsg.mes;
    }

    if (failedCount > 0) {
        const keptEdits = [];
        let totalSaved = 0;
        for (const edit of edits) {
            if (edit.pendingUploads?.length) {
                const beforeJson = JSON.stringify(edit.sourceMsg);
                const afterJson = JSON.stringify(edit.nextMsg);
                if (beforeJson === afterJson) continue;
                edit.deltaBytes = Math.max(0, byteLength(beforeJson) - byteLength(afterJson));
            }
            totalSaved += edit.deltaBytes;
            keptEdits.push(edit);
        }
        plan.edits = keptEdits;
        plan.changedFloors = keptEdits.length;
        plan.savedBytes = totalSaved;
        notify('warning', `${failedCount} 张内嵌 Base64 图片转存失败，已自动保留原图数据`);
    }
    return uploadedCount;
}

function parseXmlTagToken(raw) {
    const m = /^<(\/?)([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)/u.exec(raw);
    if (!m) return null;
    return {
        name: m[2],
        isClose: Boolean(m[1]),
        isSelfClosing: /\/\s*>$/.test(raw),
    };
}

/**
 * 词法扫描生成器：自动跳过 Markdown 多行围栏代码块与单行反引号内联代码
 * （遵循 CommonMark：反引号围栏信息串不可含反引号，行首单行 ```状态``` 按行内代码段闭合，不会误吃后续全文）
 */
export function* tokenizeStory(text, extraPatternSource = '') {
    const mdFence = /^[ \t]{0,3}(?:(?<btFence>`{3,})(?<btTail>[^`\r\n]*)|(?<tlFence>~{3,})(?<tlTail>[^\r\n]*))(?=\r?$)|(?<ticks>`+)/;
    const markup = /(?<comment><!--|<!––)|^[ \t]*\[[Ss][Tt][Aa][Tt][Uu][Ss]_(?<status>[Bb][Ee][Gg][Ii][Nn]|[Ee][Nn][Dd])\][ \t]*(?=\r?$)/;
    const combined = new RegExp(
        mdFence.source +
        (extraPatternSource ? `|(?<custom>${extraPatternSource})` : '') +
        `|${markup.source}`,
        'gmu',
    );

    let activeFence = '';
    let match;
    while ((match = combined.exec(text)) !== null) {
        const { btFence, btTail, tlFence, tlTail, ticks, comment } = match.groups;
        const fenceRun = btFence || tlFence;
        const fenceTail = btFence ? btTail : tlTail;
        if (fenceRun && (!activeFence || (fenceRun[0] === activeFence[0] && fenceRun.length >= activeFence.length && !fenceTail.trim()))) {
            activeFence = activeFence ? '' : fenceRun;
            continue;
        }
        if (activeFence) continue;

        if (ticks) {
            // 仅截取当前行剩余部分查找同长度闭合反引号（避免对超长正文反复整段 slice/split）
            const lineEnd = text.indexOf('\n', combined.lastIndex);
            const restLine = text.slice(combined.lastIndex, lineEnd < 0 ? text.length : lineEnd);
            const closingTick = [...restLine.matchAll(/`+/g)].find(m => m[0].length === ticks.length);
            if (closingTick) {
                combined.lastIndex += closingTick.index + closingTick[0].length;
            }
            continue;
        }

        if (comment) {
            const closeMarker = comment === '<!––' ? '––>' : '-->';
            const closeIdx = text.indexOf(closeMarker, combined.lastIndex);
            if (closeIdx < 0) {
                yield { unclosedComment: true, start: match.index };
                return;
            }
            combined.lastIndex = closeIdx + closeMarker.length;
        }

        yield { ...match.groups, start: match.index, end: combined.lastIndex };
    }
}

const DB_START = '<本轮用户输入>';
const DB_END = '</本轮用户输入>';

export function extractUserInput(text, opts) {
    const start = (opts.userStart ?? DB_START).trim();
    const end = (opts.userEnd ?? DB_END).trim();
    const skip = reason => ({ skipped: true, reason, text, changed: false });
    if (!start || !end || start === end) return skip('请填写两个不同的起止标记');
    const pattern = [start, end].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
    const markers = [];
    for (const token of tokenizeStory(text, pattern)) {
        if (token.unclosedComment) return skip('注释未闭合');
        if (token.custom) markers.push(token);
        if (markers.length > 2) return skip('输入标记重复或嵌套');
    }
    if (!markers.length) return skip('未匹配输入标记');
    const [left, right] = markers;
    if (left.custom !== start || right?.custom !== end) return skip('输入标记不完整或顺序异常');
    const inner = text.slice(left.end, right.start);
    if (!hasVisibleStoryText(inner)) return skip('输入区间为空');
    const only = opts.userOnly !== false;
    if (only && start === DB_START && end === DB_END) {
        const prefix = text.slice(0, left.start).trim();
        const tail = text.slice(right.end).trim();
        if ((prefix && prefix !== '以下是用户的本轮输入：') ||
            (tail && !/^以下输入的代码为(?:既定事实记忆的对应索引编码|接下来剧情相关记忆条目的对应的索引编码)/u.test(tail))) {
            return skip('输入区间外有未知文字，保留整楼');
        }
    }
    const unwrap = opts.userUnwrap !== false;
    const cuts = [];
    if (only) {
        const lo = unwrap ? left.end + inner.length - inner.trimStart().length : left.start;
        const hi = unwrap ? right.start - (inner.length - inner.trimEnd().length) : right.end;
        if (lo) cuts.push({ start: 0, end: lo });
        if (hi < text.length) cuts.push({ start: hi, end: text.length });
    } else if (unwrap) {
        cuts.push({ start: left.start, end: left.end }, { start: right.start, end: right.end });
    }
    // 保留输入中的空行与代码排版。
    let result = text;
    for (let i = cuts.length - 1; i >= 0; i--) {
        result = result.slice(0, cuts[i].start) + result.slice(cuts[i].end);
    }
    return { text: result, cutRanges: cuts, changed: result !== text };
}

export function hasVisibleStoryText(text) {
    return Boolean(
        String(text || '')
            .replace(/<!--[\s\S]*?-->|<!––[\s\S]*?––>|<[^>]*>/g, '')
            .trim(),
    );
}

function mergeCutRanges(ranges) {
    if (!Array.isArray(ranges) || !ranges.length) return [];
    const sorted = [...ranges]
        .filter(r => r && r.start < r.end)
        .sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [];
    for (const r of sorted) {
        const prev = merged.at(-1);
        if (prev && r.start <= prev.end && !prev.mediaLabel && !r.mediaLabel) {
            prev.end = Math.max(prev.end, r.end);
        } else if (prev && r.start >= prev.start && r.end <= prev.end) {
            continue;
        } else {
            merged.push(r.mediaLabel ? { start: r.start, end: r.end, mediaLabel: r.mediaLabel } : { start: r.start, end: r.end });
        }
    }
    return merged;
}

function findInlineBase64SpansInProse(str, mode) {
    if (typeof str !== 'string' || !str.includes('base64,') || (mode !== 'externalize' && mode !== 'strip')) {
        return [];
    }
    const spans = [];
    if (mode === 'strip') {
        for (const re of [MD_INLINE_DATA_MEDIA_RE, HTML_TAG_DATA_MEDIA_RE]) {
            re.lastIndex = 0;
            let m;
            while ((m = re.exec(str)) !== null) {
                const uri = m[2] || m[1] || '';
                if (uri.length >= 1060) {
                    spans.push({
                        start: m.index,
                        end: m.index + m[0].length,
                        mediaLabel: `移除内嵌 Base64 媒体 (${formatBytes(byteLength(m[0]))})`,
                    });
                }
            }
        }
        DATA_URI_ANY_MEDIA_RE.lastIndex = 0;
        let m;
        while ((m = DATA_URI_ANY_MEDIA_RE.exec(str)) !== null) {
            if (m[0].length >= 1060) {
                spans.push({
                    start: m.index,
                    end: m.index + m[0].length,
                    mediaLabel: `移除内嵌 Base64 媒体 (${formatBytes(byteLength(m[0]))})`,
                });
            }
        }
    } else {
        DATA_URI_IMAGE_RE.lastIndex = 0;
        let m;
        while ((m = DATA_URI_IMAGE_RE.exec(str)) !== null) {
            const cleanB64 = (m[2] || '').replace(/\s+/g, '');
            if (cleanB64.length >= 1024) {
                spans.push({
                    start: m.index,
                    end: m.index + m[0].length,
                    mediaLabel: `内嵌 Base64 图 (${formatBytes(byteLength(m[0]))}) → 转存本地图片`,
                });
            }
        }
    }
    return mergeCutRanges(spans);
}

function applyCutRanges(text, ranges) {
    if (!ranges.length) return text;
    const merged = mergeCutRanges(ranges);
    let out = '';
    let cursor = 0;
    for (const { start, end } of merged) {
        out += text.slice(cursor, start);
        cursor = end;
    }
    out += text.slice(cursor);
    // 折叠裁剪后残留的连续空行（兼容 CRLF 换行），首尾空白由 trim 统一处理
    return out
        .replace(/(?:[ \t]*\r?\n){3,}/g, m => (m.includes('\r') ? '\r\n\r\n' : '\n\n'))
        .trim();
}

function parseBracketTagToken(raw) {
    const sq = /^\[(\/?)([\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,24})\]$/u.exec(raw);
    if (sq) return { kind: 'sq', name: sq[2], isClose: Boolean(sq[1]), openWrap: '[', closeWrap: ']' };
    const cjk = /^【(\/?)([\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,24})】$/u.exec(raw);
    if (cjk) return { kind: 'cjk', name: cjk[2], isClose: Boolean(cjk[1]), openWrap: '【', closeWrap: '】' };
    return null;
}

/**
 * 自动扫描一组消息文本中出现的成对/自闭合标签（支持 <tag>...</tag>、[tag]...[/tag]、【tag】...【/tag】）
 */
export function discoverXmlTagsInMessages(messages, { startFloor = 0, endFloor = messages.length - 1, includeUser = true, includeAi = true } = {}) {
    const discovered = new Map();
    const scanPattern = `${XML_TAG_SOURCE}|${BRACKET_TAG_SOURCE}`;
    const hi = Math.min(endFloor, messages.length - 1);
    for (let i = Math.max(0, startFloor); i <= hi; i++) {
        const msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;
        if (msg.is_user && !includeUser) continue;
        if (!msg.is_user && !includeAi) continue;
        const text = typeof msg.mes === 'string' ? msg.mes : '';
        if (!text || text.length > 500000) continue;

        const stack = [];
        let broken = false;
        const localFound = new Map();
        for (const tok of tokenizeStory(text, scanPattern)) {
            if (tok.unclosedComment) {
                broken = true;
                break;
            }
            if (!tok.custom) continue;

            const br = parseBracketTagToken(tok.custom);
            if (br) {
                const lower = br.name.toLowerCase();
                if (!br.isClose) {
                    stack.push({ kind: br.kind, lower, name: br.name, openWrap: br.openWrap, closeWrap: br.closeWrap });
                } else {
                    let openIdx = -1;
                    for (let s = stack.length - 1; s >= 0; s--) {
                        if (stack[s].kind === br.kind && stack[s].lower === lower) {
                            openIdx = s;
                            break;
                        }
                    }
                    if (openIdx < 0) continue;
                    const opened = stack[openIdx];
                    stack.length = openIdx;
                    const disp = `${opened.openWrap}${opened.name}${opened.closeWrap}`;
                    localFound.set(`${br.kind}:${lower}`, {
                        kind: br.kind,
                        name: opened.name,
                        display: disp,
                        start: disp,
                        end: `${opened.openWrap}/${opened.name}${opened.closeWrap}`,
                        single: false,
                    });
                }
                continue;
            }

            const parsed = parseXmlTagToken(tok.custom);
            if (!parsed) continue;
            const lower = parsed.name.toLowerCase();
            if (parsed.isSelfClosing) {
                localFound.set(`xml:${lower}/`, {
                    kind: 'xml',
                    name: parsed.name,
                    display: `<${parsed.name}/>`,
                    start: `<${parsed.name}/>`,
                    end: `<${parsed.name}/>`,
                    single: true,
                });
            } else if (!parsed.isClose) {
                stack.push({ kind: 'xml', lower, name: parsed.name });
            } else {
                // 自栈顶向下寻找同名起始标签：中间未闭合的 <br>/<img> 等 HTML 空元素直接丢弃，
                // 找不到同名起始标签的游离闭合标签忽略，避免错误弹栈导致外层成对标签漏检
                let openIdx = -1;
                for (let s = stack.length - 1; s >= 0; s--) {
                    if (stack[s].kind === 'xml' && stack[s].lower === lower) {
                        openIdx = s;
                        break;
                    }
                }
                if (openIdx < 0) continue;
                stack.length = openIdx;
                localFound.set(`xml:${lower}`, {
                    kind: 'xml',
                    name: parsed.name,
                    display: `<${parsed.name}>`,
                    start: `<${parsed.name}>`,
                    end: `</${parsed.name}>`,
                    single: false,
                });
            }
        }
        if (!broken) {
            for (const [k, v] of localFound) {
                const prev = discovered.get(k);
                if (prev) prev.floors = (prev.floors || 1) + 1;
                else discovered.set(k, { ...v, floors: 1 });
            }
        }
    }
    return discovered;
}

/**
 * 抽样扫描单份或多份会话的前段与近期楼层，聚合检出标签并按命中楼层数降序排列
 */
export function sampleDiscoverTagsInMessages(messagesOrBatches, { includeUser = true } = {}) {
    const batches = Array.isArray(messagesOrBatches) && Array.isArray(messagesOrBatches[0])
        ? messagesOrBatches
        : (Array.isArray(messagesOrBatches) ? [messagesOrBatches] : []);
    const merged = new Map();
    const mergeIn = (subMap) => {
        for (const [k, v] of subMap) {
            const prev = merged.get(k);
            if (prev) prev.floors += (v.floors || 1);
            else merged.set(k, { ...v, floors: v.floors || 1 });
        }
    };
    for (const msgs of batches) {
        if (!Array.isArray(msgs) || !msgs.length) continue;
        const len = msgs.length;
        const headEnd = Math.min(len - 1, 149);
        mergeIn(discoverXmlTagsInMessages(msgs, { includeUser, startFloor: 0, endFloor: headEnd }));
        const tailStart = Math.max(headEnd + 1, len - 200);
        if (tailStart <= len - 1) {
            mergeIn(discoverXmlTagsInMessages(msgs, { includeUser, startFloor: tailStart, endFloor: len - 1 }));
        }
    }
    return new Map([...merged.entries()].sort((a, b) => (b[1].floors || 0) - (a[1].floors || 0)));
}

/**
 * 在跳过 Markdown 代码块与注释的前提下，扫描单边标记在文本中的所有命中位置
 */
function findSingleMarkerHits(text, marker) {
    if (!marker) return [];
    // 若用户填写的分界符本身就包含反引号、波浪线围栏或注释符号，直接在原文扫描字面量
    if (/[`~]|<!--|<!––/.test(marker)) {
        const hits = [];
        let pos = 0;
        while (pos <= text.length - marker.length) {
            const idx = text.indexOf(marker, pos);
            if (idx < 0) break;
            hits.push({ start: idx, end: idx + marker.length });
            pos = idx + marker.length;
        }
        return hits;
    }

    const xmlM = parseXmlTagToken(marker);
    const isPlainXmlTag = Boolean(
        xmlM && !xmlM.isSelfClosing
        && marker.toLowerCase() === `<${xmlM.isClose ? '/' : ''}${xmlM.name.toLowerCase()}>`,
    );
    const brM = !isPlainXmlTag ? parseBracketTagToken(marker) : null;
    const pattern = isPlainXmlTag ? XML_TAG_SOURCE : (brM ? BRACKET_TAG_SOURCE : escapeRegExp(marker));
    const targetNameLower = isPlainXmlTag ? xmlM.name.toLowerCase() : (brM ? brM.name.toLowerCase() : '');
    const hits = [];

    for (const tok of tokenizeStory(text, pattern)) {
        if (tok.unclosedComment || !tok.custom) continue;
        if (isPlainXmlTag) {
            const parsed = parseXmlTagToken(tok.custom);
            if (parsed && !parsed.isSelfClosing && parsed.isClose === xmlM.isClose && parsed.name.toLowerCase() === targetNameLower) {
                hits.push({ start: tok.start, end: tok.end });
            }
        } else if (brM) {
            const parsedBr = parseBracketTagToken(tok.custom);
            if (parsedBr && parsedBr.kind === brM.kind && parsedBr.isClose === brM.isClose && parsedBr.name.toLowerCase() === targetNameLower) {
                hits.push({ start: tok.start, end: tok.end });
            }
        } else if (tok.custom === marker) {
            hits.push({ start: tok.start, end: tok.end });
        }
    }
    return hits;
}

/**
 * 对单条消息正文执行安全裁剪（纯函数，可用于预览、真删、或 TXT 导出清洗）
 * 支持双边区间（前+后）、单边剪前面（前空+后填，默认按末个）、单边剪后面（前填+后空，默认按首个），以及空正文报错拦截保护
 * @returns {{ text: string, changed: boolean, skipped: boolean, emptyBlocked?: boolean, blockedRuleIndices?: number[], reason?: string }}
 */
export function trimSingleMessageText(rawText, { useBuiltInTags = true, stripComments = true, tagRules = [] } = {}) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        return { text: rawText, changed: false, skipped: false };
    }

    const indexedRules = [];
    (Array.isArray(tagRules) ? tagRules : []).forEach((r, idx) => {
        if (!r || r.enabled === false) return;
        const start = String(r.start || '').trim();
        const end = String(r.end || '').trim();
        if (!start && !end) return;
        indexedRules.push({ rule: r, ruleIdx: idx, start, end });
    });

    const beforeEndRules = indexedRules.filter(x => !x.start && x.end);
    const afterStartRules = indexedRules.filter(x => x.start && !x.end);
    const pairedRules = indexedRules.filter(x => x.start && x.end);

    const touchedRuleIndices = new Set();
    let prefixCutEnd = 0;
    for (const br of beforeEndRules) {
        const hits = findSingleMarkerHits(rawText, br.end);
        if (!hits.length) continue;
        // 前空后填：默认按最后一个标签截断前面内容（含该标签），允许用户显式选 'first'
        const pickFirst = br.rule.anchor === 'first';
        const chosen = pickFirst ? hits[0] : hits[hits.length - 1];
        if (chosen.end > prefixCutEnd) prefixCutEnd = chosen.end;
        touchedRuleIndices.add(br.ruleIdx);
    }

    let suffixCutStart = rawText.length;
    for (const ar of afterStartRules) {
        const hits = findSingleMarkerHits(rawText, ar.start);
        if (!hits.length) continue;
        // 前填后空：默认按第一个标签截断后面内容（含该标签），允许用户显式选 'last'
        const pickLast = ar.rule.anchor === 'last';
        const chosen = pickLast ? hits[hits.length - 1] : hits[0];
        if (chosen.start < suffixCutStart) suffixCutStart = chosen.start;
        touchedRuleIndices.add(ar.ruleIdx);
    }

    if (prefixCutEnd >= suffixCutStart) {
        if (hasVisibleStoryText(rawText)) {
            return {
                text: rawText,
                changed: false,
                skipped: true,
                emptyBlocked: true,
                blockedRuleIndices: [...touchedRuleIndices],
                reason: '裁剪后正文将为空，已报错拦截并保留原文',
            };
        }
        return { text: rawText, changed: false, skipped: false };
    }

    const midText = (prefixCutEnd > 0 || suffixCutStart < rawText.length)
        ? rawText.slice(prefixCutEnd, suffixCutStart)
        : rawText;

    // 收集双边成对自定义起止标记对（使用数组桶承载共用同一闭合/起始分隔符的多条规则，如多条规则共用 "---" 结尾）
    const ruleMarkers = new Map(); // markerStr -> Array<Descriptor>
    const addRuleMarker = (markerStr, desc) => {
        const bucket = ruleMarkers.get(markerStr);
        if (bucket) bucket.push(desc);
        else ruleMarkers.set(markerStr, [desc]);
    };
    const xmlRuleMap = new Map(); // tagNameLower -> { ...rule, _ruleIdx }
    const bracketRuleMap = new Map(); // `${kind}:${nameLower}` -> { ...rule, _ruleIdx }

    for (const { rule: r, ruleIdx, start, end } of pairedRules) {
        const taggedRule = { ...r, _ruleIdx: ruleIdx };
        const parsedStart = parseXmlTagToken(start);
        const parsedEnd = parseXmlTagToken(end);
        const brStart = !parsedStart ? parseBracketTagToken(start) : null;
        const brEnd = !parsedEnd ? parseBracketTagToken(end) : null;
        if (
            parsedStart && parsedEnd && !parsedStart.isClose && parsedEnd.isClose
            && start === `<${parsedStart.name}>` && end === `</${parsedEnd.name}>`
            && parsedStart.name.toLowerCase() === parsedEnd.name.toLowerCase()
        ) {
            xmlRuleMap.set(parsedStart.name.toLowerCase(), taggedRule);
        } else if (parsedStart?.isSelfClosing && start === end) {
            xmlRuleMap.set(`${parsedStart.name.toLowerCase()}/`, { ...taggedRule, single: true });
        } else if (
            brStart && brEnd && !brStart.isClose && brEnd.isClose
            && brStart.kind === brEnd.kind
            && brStart.name.toLowerCase() === brEnd.name.toLowerCase()
        ) {
            bracketRuleMap.set(`${brStart.kind}:${brStart.name.toLowerCase()}`, taggedRule);
        } else if (
            parsedStart && !parsedStart.isClose && !parsedStart.isSelfClosing
            && parsedEnd?.isClose && !parsedEnd.isSelfClosing
            && parsedStart.name.toLowerCase() === parsedEnd.name.toLowerCase()
            && end === `</${parsedEnd.name}>`
        ) {
            // 带属性的 HTML/XML 起始标签（如 <div class="status"> ... </div>）：起始按精确字面量入栈，闭合交由同名 XML 标签深度追踪
            addRuleMarker(start, {
                rule: taggedRule,
                isEnd: false,
                single: false,
                xmlCloseTag: parsedStart.name.toLowerCase(),
            });
        } else if (start === end) {
            // 前后填写相同分隔符（如 === 与 ===）：按成对开关栈匹配并裁剪两分隔符之间的内容
            addRuleMarker(start, { rule: taggedRule, symmetric: true, single: false });
        } else {
            addRuleMarker(start, { rule: taggedRule, isEnd: false, single: false });
            addRuleMarker(end, { rule: taggedRule, isEnd: true, single: false });
        }
    }

    const literalPatterns = [...ruleMarkers.keys()]
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp);
    const tokenPattern = [
        ...literalPatterns,
        ...(bracketRuleMap.size > 0 ? [BRACKET_TAG_SOURCE] : []),
        XML_TAG_SOURCE,
    ].filter(Boolean).join('|');

    const stack = [];
    const matchedBlocks = [];
    const commentRanges = [];

    for (const tok of tokenizeStory(midText, tokenPattern)) {
        if (tok.unclosedComment) {
            return { text: rawText, changed: false, skipped: true, reason: '包含未闭合的注释标记' };
        }
        if (tok.comment) {
            if (stripComments) commentRanges.push({ start: tok.start, end: tok.end });
            continue;
        }
        if (tok.status) {
            if (!useBuiltInTags) continue;
            const isEnd = tok.status.toUpperCase() === 'END';
            if (!isEnd) {
                stack.push({ key: '[status]', mode: 'remove', start: tok.start, innerStart: tok.end });
            } else {
                const top = stack.at(-1);
                if (!top || top.key !== '[status]') {
                    return { text: rawText, changed: false, skipped: true, reason: '[STATUS] 状态栏起止不匹配' };
                }
                stack.pop();
                matchedBlocks.push({ ...top, innerEnd: tok.start, end: tok.end });
            }
            continue;
        }
        if (!tok.custom) continue;

        const litList = ruleMarkers.get(tok.custom);
        if (litList) {
            const top = stack.at(-1);
            const closeDesc = top?.rule ? litList.find(d => (d.isEnd || d.symmetric) && d.rule === top.rule) : null;
            if (closeDesc) {
                stack.pop();
                matchedBlocks.push({ ...top, innerEnd: tok.start, end: tok.end });
                continue;
            }
            const singleDesc = litList.find(d => d.single);
            if (singleDesc) {
                matchedBlocks.push({
                    key: tok.custom,
                    mode: singleDesc.rule.mode || 'remove',
                    ruleIdx: singleDesc.rule._ruleIdx,
                    start: tok.start,
                    innerStart: tok.start,
                    innerEnd: tok.end,
                    end: tok.end,
                    single: true,
                });
                continue;
            }
            const openDesc = litList.find(d => !d.isEnd || d.symmetric);
            if (openDesc) {
                stack.push({
                    key: openDesc.rule.start,
                    rule: openDesc.rule,
                    ruleIdx: openDesc.rule._ruleIdx,
                    mode: openDesc.rule.mode || 'remove',
                    xmlCloseTag: openDesc.xmlCloseTag || '',
                    innerDepth: 0,
                    start: tok.start,
                    innerStart: tok.end,
                });
                continue;
            }
            return { text: rawText, changed: false, skipped: true, reason: `自定义标记 ${litList[0].rule.start} 未成对闭合` };
        }

        const br = bracketRuleMap.size > 0 ? parseBracketTagToken(tok.custom) : null;
        if (br) {
            const brLower = br.name.toLowerCase();
            const brRule = bracketRuleMap.get(`${br.kind}:${brLower}`);
            if (brRule) {
                const stackKey = `${br.openWrap}${brLower}${br.closeWrap}`;
                const mode = brRule.mode || 'remove';
                if (!br.isClose) {
                    stack.push({
                        key: stackKey,
                        mode,
                        ruleIdx: brRule._ruleIdx,
                        start: tok.start,
                        innerStart: tok.end,
                    });
                } else {
                    const top = stack.at(-1);
                    if (!top || top.key !== stackKey) {
                        return { text: rawText, changed: false, skipped: true, reason: `标签 ${tok.custom} 边界未闭合或嵌套交错` };
                    }
                    stack.pop();
                    matchedBlocks.push({ ...top, innerEnd: tok.start, end: tok.end });
                }
            }
            continue;
        }

        const xml = parseXmlTagToken(tok.custom);
        if (!xml) continue;
        const lowerName = xml.name.toLowerCase();

        if (xml.isSelfClosing) {
            const selfRule = xmlRuleMap.get(`${lowerName}/`);
            if (selfRule && (selfRule.mode || 'remove') === 'remove') {
                matchedBlocks.push({
                    key: lowerName,
                    mode: 'remove',
                    ruleIdx: selfRule._ruleIdx,
                    start: tok.start,
                    innerStart: tok.start,
                    innerEnd: tok.end,
                    end: tok.end,
                    single: true,
                });
            }
            continue;
        }

        const topItem = stack.at(-1);
        if (topItem?.xmlCloseTag === lowerName) {
            if (!xml.isClose) {
                topItem.innerDepth++;
            } else if (topItem.innerDepth > 0) {
                topItem.innerDepth--;
            } else {
                stack.pop();
                matchedBlocks.push({ ...topItem, innerEnd: tok.start, end: tok.end });
            }
            continue;
        }

        const customXmlRule = xmlRuleMap.get(lowerName);
        const builtInKind = useBuiltInTags ? BUILTIN_STORY_TAGS.get(lowerName) : null;
        if (!customXmlRule && !builtInKind) {
            continue;
        }

        const mode = customXmlRule ? (customXmlRule.mode || 'remove') : 'remove';
        if (!xml.isClose) {
            stack.push({
                key: lowerName,
                mode,
                ruleIdx: customXmlRule?._ruleIdx,
                start: tok.start,
                innerStart: tok.end,
            });
        } else {
            let matchIdx = -1;
            for (let s = stack.length - 1; s >= 0; s--) {
                if (stack[s].key === lowerName && !stack[s].rule && !stack[s].xmlCloseTag) {
                    matchIdx = s;
                    break;
                }
            }
            if (matchIdx === -1) {
                return { text: rawText, changed: false, skipped: true, reason: `标签 <${xml.name}> 边界未闭合或嵌套交错` };
            }
            // 若闭合外层标签时栈顶存在未闭合的内层标签名提及（如在 <think> 思考草稿里顺带写到 <status> 示例），仅在被跨过项全为 remove 时安全丢弃内层孤立开标签，绝不误吞 keep/unwrap 块
            if (matchIdx < stack.length - 1) {
                const canDropUnclosedInner = stack.slice(matchIdx + 1).every(item => item.mode === 'remove' && !item.rule && !item.xmlCloseTag);
                if (!canDropUnclosedInner) {
                    return { text: rawText, changed: false, skipped: true, reason: `标签 <${xml.name}> 边界未闭合或嵌套交错` };
                }
                stack.length = matchIdx + 1;
            }
            const closed = stack.pop();
            matchedBlocks.push({ ...closed, innerEnd: tok.start, end: tok.end });
        }
    }

    if (stack.length > 0) {
        const k = stack[0].key;
        const label = (stack[0].rule || /^[<\[【]/.test(k)) ? k : `<${k}>`;
        return { text: rawText, changed: false, skipped: true, reason: `标记 ${label} 缺少结束标签` };
    }

    const protectedSpans = matchedBlocks.filter(b => b.mode === 'keep' || b.mode === 'unwrap');
    // 仅当删除外层块 blk 会吞掉其内部受保护的 keep / unwrap 子块时跳过 blk；外层 unwrap（如 <content> 去壳）绝不阻断其内部 <think> 等块的删除
    const swallowsProtected = (blk, p) => blk.start <= p.start && p.end <= blk.end;

    const cutRanges = [];
    for (const blk of matchedBlocks) {
        if (blk.mode === 'remove') {
            const touchesProtected = protectedSpans.some(p => p !== blk && swallowsProtected(blk, p));
            if (!touchesProtected) {
                cutRanges.push({ start: blk.start, end: blk.end });
                if (blk.ruleIdx !== undefined) touchedRuleIndices.add(blk.ruleIdx);
            }
        } else if (blk.mode === 'unwrap' && !blk.single) {
            cutRanges.push({ start: blk.start, end: blk.innerStart });
            cutRanges.push({ start: blk.innerEnd, end: blk.end });
            if (blk.ruleIdx !== undefined) touchedRuleIndices.add(blk.ruleIdx);
        }
    }
    cutRanges.push(...commentRanges);

    const hasSingleCut = prefixCutEnd > 0 || suffixCutStart < rawText.length;
    const nextText = cutRanges.length
        ? applyCutRanges(midText, cutRanges)
        : (hasSingleCut ? applyCutRanges(midText, [{ start: 0, end: 0 }]) : rawText);

    // 防误吞兜底报错保护：原本有可见文字，但裁剪后正文完全变空，则拒绝裁剪并标红上报！
    if (nextText !== rawText && !hasVisibleStoryText(nextText) && hasVisibleStoryText(rawText)) {
        return {
            text: rawText,
            changed: false,
            skipped: true,
            emptyBlocked: true,
            blockedRuleIndices: [...touchedRuleIndices],
            reason: '裁剪后正文将为空，已报错拦截并保留原文',
        };
    }

    const rawCutCandidates = [];
    if (prefixCutEnd > 0) rawCutCandidates.push({ start: 0, end: prefixCutEnd });
    for (const r of cutRanges) {
        rawCutCandidates.push({ start: prefixCutEnd + r.start, end: prefixCutEnd + r.end });
    }
    if (suffixCutStart < rawText.length) rawCutCandidates.push({ start: suffixCutStart, end: rawText.length });
    const rawCutRanges = mergeCutRanges(rawCutCandidates);

    return {
        text: nextText,
        changed: nextText !== rawText,
        skipped: false,
        cutRanges: nextText !== rawText ? rawCutRanges : [],
    };
}

/**
 * 解析用户输入的楼层范围字符串（例如 "0-50, 80-120"），返回闭区间数组
 */
export function parseFloorRanges(rangeStr, maxLength, clampEnd = false) {
    if (!maxLength || maxLength <= 0) return [];
    const parts = String(rangeStr || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (!parts.length) throw new Error('请输入有效的楼层范围，例如 0-50');
    const spans = [];
    for (const p of parts) {
        const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(p);
        if (!m) throw new Error(`楼层范围格式有误: "${p}"`);
        const a = Number(m[1]);
        const b = m[2] !== undefined ? Number(m[2]) : a;
        if (a > b) {
            throw new Error(`楼层范围 ${a}-${b} 起点大于终点，请写成 ${b}-${a}`);
        }
        if (clampEnd) {
            if (a >= maxLength) continue;
            spans.push([a, Math.min(b, maxLength - 1)]);
        } else {
            if (b >= maxLength) {
                throw new Error(`楼层范围 ${a}-${b} 超出当前会话总楼层 (0 ~ ${maxLength - 1})`);
            }
            spans.push([a, b]);
        }
    }
    spans.sort((x, y) => x[0] - y[0]);
    return spans;
}

/**
 * 针对整个消息数组生成无副作用的裁剪计划与预估节省体积
 * @param {Array<Object>} messages 消息数组（不含 JSONL 首行 header）
 * @param {Object} options
 * @param {'all'|'custom'} [options.scope='all']
 * @param {string} [options.rangeText='']
 * @param {number} [options.protectRecentFloors=0] 保护末尾最近 N 楼不剪（旧档整档全剪时传 0）
 * @param {boolean} [options.clampCustomRange=false] 多档批处理时自动将超出单档末楼的区间上限截断至末楼
 * @param {Object} [options.trimOptions]
 * @param {Array} [options.tagRules]
 */
export function planChatMessagesTrim(messages, {
    scope = 'all',
    rangeText = '',
    protectRecentFloors = 0,
    clampCustomRange = false,
    trimOptions = DEFAULT_TRIM_OPTIONS,
    tagRules = [],
} = {}) {
    const opts = { ...DEFAULT_TRIM_OPTIONS, ...trimOptions };
    const totalLen = Array.isArray(messages) ? messages.length : 0;
    const protect = Math.max(0, Number(protectRecentFloors) || 0);
    const maxAllowedFloor = totalLen - protect - 1;

    if (totalLen === 0 || maxAllowedFloor < 0) {
        return { edits: [], changedFloors: 0, savedBytes: 0, skippedReport: [], emptyBlockedFloors: [], emptyBlockedByRule: new Map() };
    }

    const spans = scope === 'custom'
        ? parseFloorRanges(rangeText, totalLen, clampCustomRange)
        : [[0, maxAllowedFloor]];

    // 原生思维链 extra 字段 + 用户动态勾选的非原生附加字段清理
    const dynTargets = Array.isArray(opts.dynamicExtraTargets) ? opts.dynamicExtraTargets : [];
    const selectedKeys = scope => dynTargets
        .filter(id => typeof id === 'string' && id.startsWith(scope + ':'))
        .map(id => id.slice(scope.length + 1))
        .filter(key => selectableField(scope, key));
    const dynTopKeys = selectedKeys('top');
    const dynExtraKeys = selectedKeys('extra');
    const fullExtraKeysToRemove = [...new Set([
        ...(opts.stripReasoningExtra ? REASONING_EXTRA_KEYS : []),
        ...dynExtraKeys,
    ])];
    // User 的原生备注与 AI 思维链无关，仅响应单独勾选的字段。
    const userFloorExtraKeys = dynExtraKeys;

    const trimAi = text => trimSingleMessageText(text, {
        useBuiltInTags: opts.useBuiltInTags, stripComments: opts.stripComments, tagRules,
    });
    const extracting = opts.trimUserText && opts.userMode === 'extract';
    const trimUser = text => extracting ? extractUserInput(text, opts) : trimSingleMessageText(text, {
        useBuiltInTags: false, stripComments: opts.userStripComments === true, tagRules: opts.userRules || [],
    });
    const edits = [];
    const skippedReport = [];
    const emptyBlockedFloors = [];
    const emptyBlockedByRule = new Map(); // ruleIdx -> count
    let savedBytes = 0;
    let lastVisited = -1;

    for (const [lo, hi] of spans) {
        const end = Math.min(hi, maxAllowedFloor);
        for (let idx = Math.max(lastVisited + 1, lo); idx <= end; idx++) {
            lastVisited = idx;
            const msg = messages[idx];
            if (!msg || typeof msg !== 'object') continue;

            // 保护含有数据库隔离状态快照的特殊楼层不删 swipes
            const hasDbGuard = PROTECTED_STATE_KEYS.some(key => Object.hasOwn(msg, key));

            const nextMsg = { ...msg };
            const isUserMsg = nextMsg.is_user === true;
            const extraKeysForFloor = isUserMsg
                ? userFloorExtraKeys
                : fullExtraKeysToRemove;
            let extracted = null;
            if (isUserMsg && extracting) {
                extracted = extractUserInput(typeof msg.mes === 'string' ? msg.mes : '', opts);
                if (extracted.skipped) {
                    skippedReport.push({ floor: idx, reason: extracted.reason });
                    continue;
                }
            }
            let floorChanged = false;
            const extraNotes = [];
            const removedDynFields = new Set();
            let strippedReasoning = false;
            let deletedSwipes = 0;
            let syncedSwipes = 0;
            let floorCutRanges = [];
            const reasoningKeySet = new Set(REASONING_EXTRA_KEYS);

            for (const tk of dynTopKeys) {
                if (Object.prototype.hasOwnProperty.call(nextMsg, tk)) {
                    delete nextMsg[tk];
                    removedDynFields.add(tk);
                    floorChanged = true;
                }
            }

            // 1. extra 原生思维链与勾选的动态隐藏字段清理
            const stripExtraObj = (ext) => {
                if (!ext || typeof ext !== 'object' || Array.isArray(ext) || !extraKeysForFloor.length) return ext;
                let copied = null;
                for (const ek of extraKeysForFloor) {
                    if (Object.prototype.hasOwnProperty.call(ext, ek)) {
                        if (!copied) copied = { ...ext };
                        delete copied[ek];
                        if (reasoningKeySet.has(ek) && !dynExtraKeys.includes(ek)) strippedReasoning = true;
                        else removedDynFields.add('extra.' + ek);
                    }
                }
                return copied || ext;
            };

            const cleanedExtra = stripExtraObj(nextMsg.extra);
            if (cleanedExtra !== nextMsg.extra) {
                nextMsg.extra = cleanedExtra;
                floorChanged = true;
            }

            // 3. Swipes 未选中重生成版本清理
            const hasSwipes = Array.isArray(nextMsg.swipes) && nextMsg.swipes.length > 0;
            let activeSwipeIdx = nextMsg.swipe_id ?? (nextMsg.swipes?.length === 1 ? 0 : -1);
            const aligned = hasSwipes && Number.isInteger(activeSwipeIdx) && activeSwipeIdx >= 0
                && activeSwipeIdx < nextMsg.swipes.length && typeof msg.mes === 'string'
                && nextMsg.swipes[activeSwipeIdx] === msg.mes
                && (msg.swipe_info === undefined || (Array.isArray(msg.swipe_info)
                    && msg.swipe_info.length === msg.swipes.length));
            const unsafeVersions = (hasSwipes || msg.swipe_info != null) && !aligned;
            if (unsafeVersions) {
                skippedReport.push({ floor: idx, reason: '版本索引、正文或版本信息不一致，保留正文和版本数据' });
            }

            if (opts.swipesMode === 'delete' && aligned && nextMsg.swipes.length > 1) {
                if (hasDbGuard) {
                    skippedReport.push({ floor: idx, reason: '存在数据库状态保护字段，已跳过删除重roll版本' });
                } else {
                    deletedSwipes = nextMsg.swipes.length - 1;
                    nextMsg.swipes = [msg.mes];
                    nextMsg.swipe_id = 0;
                    if (Array.isArray(nextMsg.swipe_info)) {
                        nextMsg.swipe_info = [nextMsg.swipe_info[activeSwipeIdx]];
                    }
                    activeSwipeIdx = 0;
                    floorChanged = true;
                }
            }

            // 清理 swipe_info 中的 extra
            if (aligned && Array.isArray(nextMsg.swipe_info) && extraKeysForFloor.length > 0) {
                let swipeInfoChanged = false;
                const nextInfo = nextMsg.swipe_info.map((info, sIdx) => {
                    if (opts.swipesMode !== 'sync' && sIdx !== activeSwipeIdx) {
                        return info;
                    }
                    if (!info || typeof info !== 'object') return info;
                    const ce = stripExtraObj(info.extra);
                    if (ce !== info.extra) {
                        swipeInfoChanged = true;
                        return { ...info, extra: ce };
                    }
                    return info;
                });
                if (swipeInfoChanged) {
                    nextMsg.swipe_info = nextInfo;
                    floorChanged = true;
                }
            }

            // 4. 正文裁剪（区分 AI 回复与 User 消息）
            const isAiMsg = nextMsg.is_user === false && (nextMsg.is_system !== true || Boolean(nextMsg.extra?.api) || Array.isArray(nextMsg.swipes));
            const shouldTrimText = (isAiMsg && opts.trimAiText) || (isUserMsg && opts.trimUserText);

            if (!unsafeVersions && shouldTrimText && typeof nextMsg.mes === 'string' && nextMsg.mes.trim()) {
                // 若存在独立 display_text 覆盖显示，跳过以免显示错位
                const hasDisplay = extra => typeof extra?.display_text === 'string' && extra.display_text.trim();
                if (hasDisplay(nextMsg.extra) || hasDisplay(nextMsg.swipe_info?.[activeSwipeIdx]?.extra)) {
                    skippedReport.push({ floor: idx, reason: '存在独立 display_text，跳过正文修剪' });
                } else {
                    const trimText = isUserMsg ? trimUser : trimAi;
                    const mainTrim = extracted || trimText(nextMsg.mes);
                    if (mainTrim.skipped) {
                        const reportEntry = {
                            floor: idx,
                            reason: mainTrim.reason || '标签边界异常',
                            emptyBlocked: Boolean(mainTrim.emptyBlocked),
                        };
                        skippedReport.push(reportEntry);
                        if (mainTrim.emptyBlocked) {
                            emptyBlockedFloors.push(reportEntry);
                            for (const rIdx of (isUserMsg ? [] : mainTrim.blockedRuleIndices || [])) {
                                emptyBlockedByRule.set(rIdx, (emptyBlockedByRule.get(rIdx) || 0) + 1);
                            }
                        }
                    } else if (mainTrim.changed) {
                        nextMsg.mes = mainTrim.text;
                        floorCutRanges = mainTrim.cutRanges || [];
                        floorChanged = true;
                    }

                    if (Array.isArray(nextMsg.swipes) && nextMsg.swipes.length > 0) {
                        const currentActive = activeSwipeIdx;
                        let swipesUpdated = false;
                        const nextSwipes = nextMsg.swipes.map((swText, sIdx) => {
                            if (sIdx === currentActive) {
                                if (mainTrim.changed && !mainTrim.skipped && swText !== nextMsg.mes) {
                                    swipesUpdated = true;
                                    return nextMsg.mes;
                                }
                                return swText;
                            }
                            if (opts.swipesMode !== 'sync' || typeof swText !== 'string') return swText;
                            if (hasDisplay(nextMsg.swipe_info?.[sIdx]?.extra)) {
                                skippedReport.push({ floor: idx, reason: `版本 ${sIdx + 1} 有独立显示文本，保留该版本正文` });
                                return swText;
                            }
                            const subRes = trimText(swText);
                            if (!subRes.skipped && subRes.changed) {
                                swipesUpdated = true;
                                syncedSwipes++;
                                return subRes.text;
                            }
                            return swText;
                        });
                        if (swipesUpdated) {
                            nextMsg.swipes = nextSwipes;
                            floorChanged = true;
                        }
                    }
                }
            }

            // 5. 内嵌巨型 Base64 媒体转存本地文件或直接剥离
            const pendingUploads = [];
            let mediaChanged = false;
            if (!unsafeVersions && opts.inlineMediaMode && opts.inlineMediaMode !== 'keep') {
                if (planMessageInlineMedia(nextMsg, opts.inlineMediaMode, pendingUploads, idx)) {
                    mediaChanged = true;
                    floorChanged = true;
                    const proseMediaSpans = findInlineBase64SpansInProse(msg.mes, opts.inlineMediaMode);
                    if (proseMediaSpans.length) {
                        floorCutRanges = mergeCutRanges([...floorCutRanges, ...proseMediaSpans]);
                    }
                }
            }

            if (floorChanged) {
                if (strippedReasoning) extraNotes.push('原生思维链');
                if (deletedSwipes > 0) extraNotes.push(`未选中重roll ×${deletedSwipes}`);
                else if (syncedSwipes > 0) extraNotes.push(`同步修剪重roll ×${syncedSwipes}`);
                if (mediaChanged) {
                    extraNotes.push(pendingUploads.length > 0 ? `转存 Base64 图 ×${pendingUploads.length}` : '移除 Base64 媒体');
                }
                if (removedDynFields.size) extraNotes.push(`附加字段 ${[...removedDynFields].join('、')}`);

                const delta = Math.max(0, estimateValueBytes(msg, 0) - estimateValueBytes(nextMsg, 0));
                savedBytes += delta;
                edits.push({
                    floor: idx,
                    isUser: isUserMsg,
                    sender: msg.name || (isUserMsg ? 'User' : 'AI'),
                    beforeMes: msg.mes,
                    afterMes: nextMsg.mes,
                    cutRanges: floorCutRanges,
                    extraNotes,
                    sourceMsg: msg,
                    nextMsg,
                    pendingUploads,
                    deltaBytes: delta,
                });
            }
        }
    }

    return {
        edits,
        changedFloors: edits.length,
        savedBytes,
        skippedReport,
        emptyBlockedFloors,
        emptyBlockedByRule,
    };
}

/**
 * 将单条编辑结果原地写回酒馆内存中的消息对象（保持对象引用不变，删除已被清理的键）
 */
function applyEditInPlace(targetMsg, nextMsg) {
    for (const k of Object.keys(targetMsg)) {
        if (!Object.prototype.hasOwnProperty.call(nextMsg, k)) {
            delete targetMsg[k];
        }
    }
    // 活跃消息长期存活，旧缓存会连带持有已裁掉的正文、版本和附加字段。
    msgRootByteCache.delete(targetMsg);
    Object.assign(targetMsg, nextMsg);
}

export function liveStamp(ctx) {
    return chatStamp(ctx.chat, ctx.chatMetadata, true);
}

function diskStamp(data) {
    return chatStamp(data.messages, data.header);
}

// 活跃会话以当前内存为准，保留原档头和最新聊天元数据。
export async function readTrimBackup(target, expected) {
    if (isGenerating()) throw new Error('请等待生成结束');
    const live = isTargetActiveChat(target);
    const disk = await fetchSavedChatData(target);
    if (live !== isTargetActiveChat(target) || isGenerating()) throw new Error('会话已切换或正在生成');
    const diskVersion = diskStamp(disk);
    if (!live) {
        assertUnchanged(expected, diskVersion);
        return { ...disk, guard: { version: diskVersion } };
    }
    const ctx = getSTContext();
    const version = liveStamp(ctx);
    assertUnchanged(expected, version);
    const header = disk.header || ctx.chatMetadata
        ? { ...disk.header, chat_metadata: ctx.chatMetadata ?? disk.header?.chat_metadata }
        : null;
    return {
        header, messages: ctx.chat,
        guard: { version, diskVersion },
    };
}

function actualSavings(plan) {
    let total = 0;
    for (const edit of plan.edits) {
        total += byteLength(JSON.stringify(edit.sourceMsg)) - byteLength(JSON.stringify(edit.nextMsg));
    }
    plan.savedBytes = Math.max(0, total);
}

async function saveLiveEdits(ctx, plan) {
    const rollback = [];
    try {
        for (const edit of plan.edits) {
            const msg = ctx.chat[edit.floor];
            rollback.push({ msg, original: { ...msg }, written: chatStamp([edit.nextMsg]) });
            applyEditInPlace(msg, edit.nextMsg);
        }
        const result = await ctx.saveChat();
        if (result === false || result?.ok === false || result?.error) throw new Error('酒馆未确认保存');
    } catch (error) {
        // 若等待期间其他扩展已修改该楼层，避免覆盖后来写入的数据。
        for (const { msg, original, written } of rollback) {
            if (chatStamp([msg]) === written) applyEditInPlace(msg, original);
        }
        throw new Error(`保存未确认，请核对存档后重新预览。 ${error.message}`);
    }
    bumpArchiveCacheEpoch();
}

export async function commitTrimToActiveChat(plan, guard = {}) {
    const ctx = getSTContext();
    if (!Array.isArray(ctx?.chat) || typeof ctx.saveChat !== 'function') throw new Error('无法访问当前会话保存接口');
    if (!plan?.edits?.length) return 0;
    const sourceChat = ctx.chat;
    const activeTarget = guard.target || getActiveChatTarget();
    const version = guard.version ?? plan.version ?? liveStamp(ctx);
    const validate = () => {
        const current = getSTContext();
        if (isGenerating() || current?.chat !== sourceChat || (activeTarget && !isTargetActiveChat(activeTarget))) {
            throw new Error('会话已切换或正在生成，请重新预览');
        }
        assertUnchanged(version, liveStamp(current));
        for (const edit of plan.edits) {
            const msg = sourceChat[edit.floor];
            if (!msg || msg !== edit.sourceMsg || msg.mes !== edit.beforeMes) {
                throw new Error(`第 ${edit.floor} 楼已变化，请重新预览`);
            }
        }
    };
    validate();
    await materializePendingMediaUploads(plan, activeTarget?.charName || ctx.name2 || '');
    if (!plan.edits.length) return 0;
    if (guard.diskVersion) assertUnchanged(guard.diskVersion, diskStamp(await fetchSavedChatData(activeTarget)));
    validate();
    actualSavings(plan);
    await saveLiveEdits(ctx, plan);
    if (typeof ctx.reloadCurrentChat === 'function' && getSTContext()?.chat === sourceChat
        && (!activeTarget || isTargetActiveChat(activeTarget)) && !isGenerating()) {
        try {
            await ctx.reloadCurrentChat();
        } catch {
            notify('warning', '裁剪已保存，当前会话重载失败，请手动刷新');
        }
    }
    return plan.edits.length;
}

/**
 * 读取任意未打开（或已打开）的存档完整数据（兼容单聊与群聊）
 * 返回 { header: Object|null, messages: Array<Object>, cleanFile: string }
 */
export async function fetchSavedChatData({ isGroup = false, chatId, avatar = '', charName = '' }) {
    const cleanFile = String(chatId || '').replace(/\.jsonl$/i, '');
    let arr;
    if (isGroup) {
        arr = await apiPost('/api/chats/group/get', { id: cleanFile });
    } else {
        arr = await apiPost('/api/chats/get', {
            ch_name: charName,
            file_name: cleanFile,
            avatar_url: avatar,
        });
    }
    if (!Array.isArray(arr)) {
        throw new Error('读取会话存档返回格式异常');
    }
    const hasHeader = arr.length > 0 && arr[0] && typeof arr[0] === 'object' &&
        !Object.prototype.hasOwnProperty.call(arr[0], 'mes') &&
        (Object.prototype.hasOwnProperty.call(arr[0], 'chat_metadata') || Object.prototype.hasOwnProperty.call(arr[0], 'create_date') || Object.prototype.hasOwnProperty.call(arr[0], 'user_name'));

    return {
        header: hasHeader ? arr[0] : null,
        messages: hasHeader ? arr.slice(1) : arr,
        cleanFile,
    };
}

/**
 * 后台跨角色直接裁剪任意历史存档（免切换角色、免渲染大档）
 * 若该存档恰好是当前打开的活跃会话，则改为直接修改内存并 saveChat()，
 * 避免后台写盘后被酒馆内存中的旧数据（防抖保存/下一次发送）回写覆盖。
 */
export async function trimSavedChatFile(targetInfo, trimPlanOptions, review, guard = {}) {
    const prepare = messages => reviewedPlan(planChatMessagesTrim(messages, trimPlanOptions), review);
    if (isGenerating()) {
        throw new Error('酒馆正在流式生成中，请稍后再执行清理');
    }
    const cleanTarget = String(targetInfo?.chatId || '').replace(/\.jsonl$/i, '');
    const ctx = getSTContext();
    if (isTargetActiveChat({ ...targetInfo, chatId: cleanTarget })) {
        if (!Array.isArray(ctx?.chat) || typeof ctx.saveChat !== 'function') throw new Error('无法保存当前会话');
        assertUnchanged(guard.version, liveStamp(ctx));
        const totalFloors = ctx.chat.length;
        const plan = prepare(ctx.chat);
        if (plan.changedFloors) {
            const committed = await commitTrimToActiveChat(plan, { ...guard, target: targetInfo });
            return { changedFloors: committed, savedBytes: committed ? plan.savedBytes : 0, totalFloors, heldFloors: plan.heldFloors };
        }
        return { changedFloors: 0, savedBytes: 0, totalFloors, heldFloors: plan.heldFloors };
    }

    const disk = await fetchSavedChatData(targetInfo);
    const { header, messages, cleanFile } = disk;
    const version = diskStamp(disk);
    assertUnchanged(guard.version, version);
    const plan = prepare(messages);
    if (!plan.changedFloors) {
        return { changedFloors: 0, savedBytes: 0, totalFloors: messages.length, heldFloors: plan.heldFloors };
    }

    await materializePendingMediaUploads(plan, targetInfo.charName || '');
    if (!plan.edits.length) {
        return { changedFloors: 0, savedBytes: 0, totalFloors: messages.length };
    }

    assertUnchanged(version, diskStamp(await fetchSavedChatData(targetInfo)));
    if (isGenerating() || isTargetActiveChat(targetInfo)) throw new Error('已切入该存档或正在生成，请重新预览');
    actualSavings(plan);
    const updatedMessages = messages.slice();
    for (const edit of plan.edits) {
        updatedMessages[edit.floor] = edit.nextMsg;
    }
    const payloadChat = header ? [header, ...updatedMessages] : updatedMessages;

    const result = targetInfo.isGroup
        ? await apiPost('/api/chats/group/save', { id: cleanFile, chat: payloadChat })
        : await apiPost('/api/chats/save', {
            ch_name: targetInfo.charName, file_name: cleanFile, chat: payloadChat, avatar_url: targetInfo.avatar,
        });
    if (result === false || result?.error || result?.ok === false) throw new Error('酒馆拒绝保存，请重新核对存档');
    bumpArchiveCacheEpoch();

    // 写盘期间用户可能切换到了该存档：若是当前活跃会话则重载，防止内存旧数据回写覆盖
    // 写盘已成功，重载失败只提示，不应让上层误报整个裁剪失败
    if (isTargetActiveChat({ ...targetInfo, chatId: cleanFile })) {
        const activeCtx = getSTContext();
        if (typeof activeCtx?.reloadCurrentChat === 'function') {
            try {
                await activeCtx.reloadCurrentChat();
            } catch (err) {
                console.warn('[ST-Slimmer] 存档已裁剪，但重载当前会话失败:', err);
                notify('warning', '存档已裁剪成功，但当前会话重载失败，请手动刷新聊天');
            }
        }
    }

    return {
        changedFloors: plan.changedFloors,
        savedBytes: plan.savedBytes,
        heldFloors: plan.heldFloors,
        totalFloors: messages.length,
    };
}

/**
 * 滑动窗口自动裁剪钩子：在 GENERATION_ENDED 后自动检查 100+n 阈值并增量真删滑出保护窗口的旧楼层
 */
let autoTrimRunning = false;
export async function runAutoSlidingTrimIfNeeded() {
    if (autoTrimRunning || isGenerating()) return;
    const active = getActiveChatTarget();
    if (!active) return;

    const eff = getEffectiveChatSlimConfig(active.profileKey);
    if (!eff.autoEnabled) return;

    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.chat) || typeof ctx.saveChat !== 'function') return;

    const total = ctx.chat.length;
    if (total <= eff.keepFloors) return;

    autoTrimRunning = true;
    const sourceChat = ctx.chat;
    try {
        // 仅扫描滑出保护窗口的楼层 [0 .. total - eff.keepFloors - 1]
        const plan = reviewedPlan(planChatMessagesTrim(sourceChat, {
            scope: 'all',
            protectRecentFloors: eff.keepFloors,
            trimOptions: eff.trimOptions,
            tagRules: eff.tagRules,
        }));
        if (!plan.changedFloors) return;

        const version = liveStamp(ctx);
        await materializePendingMediaUploads(plan, active.charName || '');
        if (!plan.edits.length) return;

        // 图片转存异步返回后校验会话未切换且未进入新一轮流式生成
        const liveCtx = getSTContext();
        const curActive = getActiveChatTarget();
        if (isGenerating() || !liveCtx || liveCtx.chat !== sourceChat || !curActive || curActive.profileKey !== active.profileKey || curActive.chatId !== active.chatId) {
            return;
        }

        assertUnchanged(version, liveStamp(liveCtx));
        await saveLiveEdits(liveCtx, plan);
        if (!isTargetActiveChat(active) || getSTContext()?.chat !== sourceChat) return;
        for (const edit of plan.edits) {
            const msg = sourceChat[edit.floor];
            // 若该旧楼层在当前页面 DOM 已渲染，顺手触发酒馆单楼重绘并收起已清空的原生思考折叠条
            const mesEl = typeof document !== 'undefined' ? document.querySelector(`#chat .mes[mesid="${edit.floor}"]`) : null;
            if (typeof liveCtx.updateMessageBlock === 'function' && mesEl) {
                try {
                    liveCtx.updateMessageBlock(edit.floor, msg);
                    if (!msg.extra?.reasoning) {
                        const detailsEl = mesEl.querySelector('.mes_reasoning_details');
                        if (detailsEl) {
                            detailsEl.removeAttribute('open');
                            detailsEl.dataset.hasContent = 'false';
                        }
                    }
                } catch {}
            }
        }
        console.log(`[ST-Slimmer] 自动滑动裁剪完成：清理 ${plan.edits.length} 楼，预计释放 ${formatBytes(plan.savedBytes)}`);
    } catch (err) {
        console.warn('[ST-Slimmer] 自动滑动裁剪跳过:', err);
    } finally {
        autoTrimRunning = false;
    }
}

/**
 * 判断自定义规则是否对应某个扫描出的标签（与裁剪引擎一致：去首尾空白、XML 标签名不区分大小写）
 */
function sameRuleAsTag(rule, info) {
    if (!rule) return false;
    const norm = s => String(s || '').trim().toLowerCase();
    return norm(rule.start) === info.start.toLowerCase() && norm(rule.end) === info.end.toLowerCase();
}

export const RANGE_TRIM_HELP_HTML = `
    <ul>
        <li><b>前后都填</b>：剪掉两标签之间的内容（含标签）。</li>
        <li><b>前空后填</b>：剪掉后标签<b>之前</b>的内容（默认按<b>末个</b>，可点按钮切首个）。</li>
        <li><b>前填后空</b>：剪掉前标签<b>之后</b>的内容（默认按<b>首个</b>，可点按钮切末个）。</li>
        <li><b>防空保护</b>：裁剪后整楼变空时自动拦截不执行并标红。</li>
    </ul>
`;

/**
 * 渲染通用「前/后双框区间裁剪规则列表」（供会话瘦身与 TXT 导出共用，支持单边首/末锚点自选与致空原地标红）
 */
export function renderDualBoxRangeRulesList(rulesListEl, {
    rules,
    allowModeSelect = true,
    emptyHintText = '暂无额外自定义区间规则。',
    onTextDebounced,
    onImmediateChange,
}) {
    let blockedMap = new Map(); // ruleIdx -> count
    let rowHolders = [];

    function applyBlockedHighlights() {
        rowHolders.forEach((holder, idx) => {
            if (!holder) return;
            const count = blockedMap.get(idx) || 0;
            holder.row.classList.toggle('sts-rule-row-danger', count > 0);
            if (count > 0) {
                holder.errBadge.hidden = false;
                holder.errBadge.textContent = `致空拦截 ${count} 楼`;
            } else {
                holder.errBadge.hidden = true;
                holder.errBadge.textContent = '';
            }
        });
    }

    function render() {
        rulesListEl.replaceChildren();
        rowHolders = [];
        if (!rules.length) {
            if (emptyHintText) {
                const hint = document.createElement('div');
                hint.className = 'sts-hint';
                hint.style.marginTop = '4px';
                hint.textContent = emptyHintText;
                rulesListEl.appendChild(hint);
            }
            return;
        }

        rules.forEach((rule, rIdx) => {
            const row = document.createElement('div');
            row.className = 'sts-row';
            row.style.marginTop = '6px';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = rule.enabled !== false;
            cb.onchange = () => {
                rule.enabled = cb.checked;
                onImmediateChange?.();
            };

            const sIn = document.createElement('input');
            sIn.className = 'sts-input';
            sIn.placeholder = '前标签（可留空=剪前面）';
            sIn.style.cssText = 'flex:1 1 135px;min-width:115px;';
            sIn.value = rule.start || '';

            const eIn = document.createElement('input');
            eIn.className = 'sts-input';
            eIn.placeholder = '后标签（可留空=剪后面）';
            eIn.style.cssText = 'flex:1 1 135px;min-width:115px;';
            eIn.value = rule.end || '';

            const modeSel = allowModeSelect
                ? createCustomSelect({
                    options: [
                        ['remove', '整段删除(含标签)'],
                        ['keep', '保护保留'],
                        ['unwrap', '仅去标签留文字'],
                    ],
                    value: rule.mode || 'remove',
                    onChange: (val) => {
                        rule.mode = val;
                        onImmediateChange?.();
                    },
                })
                : document.createElement('span');

            const anchorBtn = document.createElement('button');
            anchorBtn.type = 'button';
            anchorBtn.className = 'sts-btn sts-anchor-btn';

            const syncRowModeControls = () => {
                const hasS = Boolean(String(rule.start || '').trim());
                const hasE = Boolean(String(rule.end || '').trim());
                const isBeforeEnd = !hasS && hasE;
                const isAfterStart = hasS && !hasE;
                if (isBeforeEnd) {
                    modeSel.style.display = 'none';
                    anchorBtn.style.display = '';
                    const isFirst = rule.anchor === 'first';
                    anchorBtn.textContent = isFirst ? '剪前面 · 按首个' : '剪前面 · 按末个';
                    anchorBtn.title = '前空后填：剪掉该标签之前的内容（含标签）。点击切换遇到多个同名标签时按「末个（默认）」还是「首个」截断';
                } else if (isAfterStart) {
                    modeSel.style.display = 'none';
                    anchorBtn.style.display = '';
                    const isLast = rule.anchor === 'last';
                    anchorBtn.textContent = isLast ? '剪后面 · 按末个' : '剪后面 · 按首个';
                    anchorBtn.title = '前填后空：剪掉该标签之后的内容（含标签）。点击切换遇到多个同名标签时按「首个（默认）」还是「末个」截断';
                } else {
                    anchorBtn.style.display = 'none';
                    modeSel.style.display = allowModeSelect ? '' : 'none';
                }
            };

            anchorBtn.onclick = () => {
                const hasS = Boolean(String(rule.start || '').trim());
                const hasE = Boolean(String(rule.end || '').trim());
                if (!hasS && hasE) {
                    rule.anchor = rule.anchor === 'first' ? 'last' : 'first';
                } else if (hasS && !hasE) {
                    rule.anchor = rule.anchor === 'last' ? 'first' : 'last';
                }
                syncRowModeControls();
                onImmediateChange?.();
            };

            sIn.oninput = () => {
                rule.start = sIn.value;
                syncRowModeControls();
                onTextDebounced?.();
            };
            eIn.oninput = () => {
                rule.end = eIn.value;
                syncRowModeControls();
                onTextDebounced?.();
            };

            const errBadge = document.createElement('span');
            errBadge.className = 'sts-badge sts-badge-danger';
            errBadge.hidden = true;

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'sts-btn sts-btn-sm sts-btn-danger';
            delBtn.textContent = '移除';
            delBtn.onclick = () => {
                rules.splice(rIdx, 1);
                const shifted = new Map();
                for (const [k, v] of blockedMap) {
                    if (k < rIdx) shifted.set(k, v);
                    else if (k > rIdx) shifted.set(k - 1, v);
                }
                blockedMap = shifted;
                render();
                onImmediateChange?.();
            };

            syncRowModeControls();
            row.append(cb, sIn, eIn);
            if (allowModeSelect) row.appendChild(modeSel);
            row.append(anchorBtn, errBadge, delBtn);
            rulesListEl.appendChild(row);
            rowHolders[rIdx] = { row, errBadge };
        });

        applyBlockedHighlights();
    }

    render();

    return {
        rerender: render,
        setEmptyBlockedRules(nextMap) {
            blockedMap = nextMap instanceof Map ? nextMap : new Map();
            applyBlockedHighlights();
        },
    };
}

/**
 * 渲染通用标签规则与扫描配置子面板（供当前会话面板和总控台共用）
 */
function createUserRules(opts, onChange, onText) {
    const el = document.createElement('div');
    el.className = 'sts-user-rules';
    const custom = document.createElement('div');
    const extract = document.createElement('div');
    const mode = createCustomSelect({
        options: [['custom', 'User · 自定义区间'], ['extract', 'User · 提取输入']],
        value: opts.userMode || 'custom',
        onChange(value) {
            opts.userMode = value;
            sync();
            onChange?.();
        },
    });
    function sync() {
        el.hidden = !opts.trimUserText;
        custom.hidden = opts.userMode === 'extract';
        extract.hidden = !custom.hidden;
    }
    function check(key, title, fallback) {
        const label = document.createElement('label');
        label.className = 'sts-check-item';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = opts[key] ?? fallback;
        box.onchange = () => {
            opts[key] = box.checked;
            onChange?.();
        };
        label.append(box, title);
        return label;
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'sts-btn sts-btn-sm';
    add.textContent = '＋ 添加 User 区间';
    const rows = document.createElement('div');
    const rules = opts.userRules ??= [];
    const list = renderDualBoxRangeRulesList(rows, {
        rules, emptyHintText: '', onImmediateChange: onChange, onTextDebounced: onText,
    });
    add.onclick = () => {
        rules.push({ start: '', end: '', mode: 'remove', enabled: true, anchor: 'auto' });
        list.rerender();
    };
    const actions = document.createElement('div');
    actions.className = 'sts-row';
    actions.append(add, check('userStripComments', '删除 User HTML 注释', false));
    custom.append(actions, rows);

    function marker(key, label, fallback) {
        const input = document.createElement('input');
        input.className = 'sts-input';
        input.placeholder = label;
        input.setAttribute('aria-label', label);
        input.value = opts[key] ?? fallback;
        input.oninput = () => { opts[key] = input.value; onText(); };
        return input;
    }
    const start = marker('userStart', 'User 开始标记', DB_START);
    const end = marker('userEnd', 'User 结束标记', DB_END);
    const preset = document.createElement('button');
    preset.type = 'button';
    preset.className = 'sts-btn sts-btn-sm';
    preset.textContent = '使用数据库默认标记';
    preset.onclick = () => {
        start.value = opts.userStart = DB_START;
        end.value = opts.userEnd = DB_END;
        onChange?.();
    };
    const fields = document.createElement('div');
    fields.className = 'sts-form-grid';
    fields.append(start, end);
    const toggles = document.createElement('div');
    toggles.className = 'sts-row';
    toggles.append(check('userOnly', '仅保留区间内的内容', true), check('userUnwrap', '去除起止标记', true));
    const help = document.createElement('div');
    help.className = 'sts-hint';
    help.textContent = '仅匹配一对完整标记。自定义标记时请确认区间外没有要保留的文字。未匹配、重复或输入为空时保留整楼。';
    extract.append(preset, fields, toggles, help);
    el.append(mode, custom, extract);
    sync();
    return { el, sync };
}

export function renderTrimRuleConfigurator(container, {
    trimOptions,
    tagRules,
    messagesForScan = null,
    compactMode = true,
    foldTagRules = false,
    onChange,
}) {
    container.replaceChildren();

    const chipSyncers = [];
    let textChangeTimer = null;
    const debouncedTextChange = () => {
        clearTimeout(textChangeTimer);
        textChangeTimer = setTimeout(() => {
            textChangeTimer = null;
            if (!container.isConnected) return;
            for (const sync of chipSyncers) sync();
            onChange?.();
        }, 250);
    };

    const sec = document.createElement('div');
    sec.className = 'sts-card';
    const secHead = document.createElement('div');
    secHead.className = 'sts-row';
    secHead.style.cssText = 'justify-content:space-between;margin:0 0 7px;';
    const secTitle = document.createElement('span');
    secTitle.className = 'sts-hint';
    secTitle.style.fontWeight = '600';
    secTitle.textContent = '要清理的内容';
    const { btn: ruleOverviewHelpBtn, panel: ruleOverviewHelpPanel } = createHelpTipToggle(`
        <ul>
            <li><b>内置标签 / 原生思维链</b>：清掉 AI 的思考草稿（<code>&lt;think&gt;</code> 和折叠思考框）与旧状态栏，正文对话不会动。</li>
            <li><b>未选中 Swipes（重roll废稿）</b>：同一楼点重生成刷出来的其它没选中的回复，选「直接删除」最省空间。</li>
            <li><b>Base64 媒体 → 转存本地图片</b>：把塞进聊天文件里的大图存成独立图片文件，<b>图照常能看，存档立马变小</b>。</li>
        </ul>
    `);
    secHead.append(secTitle, ruleOverviewHelpBtn);
    sec.append(secHead, ruleOverviewHelpPanel);

    const grid = document.createElement('div');
    grid.className = 'sts-check-grid sts-check-grid-compact';

    const userPanel = createUserRules(trimOptions, onChange, debouncedTextChange);
    const addToggle = (label, key, hint = '') => {
        const lbl = document.createElement('label');
        lbl.className = 'sts-check-item';
        if (hint) lbl.title = hint;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(trimOptions[key]);
        cb.onchange = () => {
            trimOptions[key] = cb.checked;
            if (key === 'trimUserText') userPanel.sync();
            for (const sync of chipSyncers) sync();
            onChange?.();
        };
        const sp = document.createElement('span');
        sp.textContent = label;
        lbl.append(cb, sp);
        grid.appendChild(lbl);
    };

    addToggle('AI 回复', 'trimAiText');
    addToggle('User 消息', 'trimUserText');
    addToggle('AI 内置标签', 'useBuiltInTags', '<think>、<summy>、状态栏、小剧场等常见冗余标签');
    addToggle('AI HTML 注释', 'stripComments');
    addToggle('原生思维链（含签名）', 'stripReasoningExtra', '清除思维链及其签名，可能影响切回原模型后继续对话');

    sec.append(grid, userPanel.el);

    const formGrid = document.createElement('div');
    formGrid.className = 'sts-form-grid';
    formGrid.style.marginTop = '8px';

    // Swipes 处理模式
    const swipeRow = document.createElement('div');
    swipeRow.className = 'sts-field';
    const swipeLabel = document.createElement('span');
    swipeLabel.className = 'sts-field-label';
    swipeLabel.textContent = '未选中 Swipes';
    const swipeSelect = createCustomSelect({
        options: [
            ['keep', '保留'],
            ['sync', '同步修剪'],
            ['delete', '直接删除'],
        ],
        value: trimOptions.swipesMode,
        onChange: (val) => {
            trimOptions.swipesMode = val;
            onChange?.();
        },
    });
    swipeLabel.onclick = () => { if (!swipeSelect.disabled) swipeSelect.click(); };
    swipeRow.append(swipeLabel, swipeSelect);
    formGrid.appendChild(swipeRow);

    // 内嵌 Base64 大图处理模式
    const mediaRow = document.createElement('div');
    mediaRow.className = 'sts-field';
    mediaRow.title = '转存：图片照常显示，存档体积大幅缩小';
    const mediaLabel = document.createElement('span');
    mediaLabel.className = 'sts-field-label';
    mediaLabel.textContent = 'Base64 媒体';
    const mediaSelect = createCustomSelect({
        options: [
            ['keep', '保留'],
            ['externalize', '转存本地图片'],
            ['strip', '直接移除'],
        ],
        value: trimOptions.inlineMediaMode || 'keep',
        onChange: (val) => {
            trimOptions.inlineMediaMode = val;
            onChange?.();
        },
    });
    mediaLabel.onclick = () => { if (!mediaSelect.disabled) mediaSelect.click(); };
    mediaRow.append(mediaLabel, mediaSelect);
    formGrid.appendChild(mediaRow);
    sec.appendChild(formGrid);

    // 动态检出区：1. 档内成对标签快捷胶囊（自动嗅探直出，免记忆手敲） 2. 非原生第三方隐藏大数据字段
    const discoveredTagsHolder = document.createElement('div');
    const dynHolder = document.createElement('div');
    sec.append(discoveredTagsHolder, dynHolder);

    let rangeListCtrl = null;
    let syncTagSummaryText = () => {};

    // 批量扫描只累计统计值，已浏览存档的正文可随切换释放。
    const tags = new Map();
    const fields = new Map();
    function renderSampledDetections(messages, append = false) {
        if (!sec.isConnected) return;
        if (!append) {
            tags.clear();
            fields.clear();
        }
        for (const [id, tag] of sampleDiscoverTagsInMessages(messages, { includeUser: false })) {
            const prev = tags.get(id);
            if (prev) prev.floors += tag.floors;
            else tags.set(id, tag);
        }
        for (const item of discoverNonNativeExtraBloat(messages, { includeSmall: true })) {
            const prev = fields.get(item.id);
            if (prev) {
                prev.floors += item.floors;
                prev.totalBytes += item.totalBytes;
            } else fields.set(item.id, item);
        }

        // 1. 自动扫描并渲染检出标签胶囊
        discoveredTagsHolder.replaceChildren();
        chipSyncers.length = 0;
        const found = new Map([...tags].sort((a, b) => b[1].floors - a[1].floors));
        if (found.size > 0) {
            const tagBox = document.createElement('div');
            tagBox.className = 'sts-discovered-tags';

            const head = document.createElement('div');
            head.className = 'sts-discovered-tags-head';
            const headLbl = document.createElement('span');
            headLbl.className = 'sts-hint';
            headLbl.textContent = 'AI 检出标签（点击胶囊切换 删 / 留 / 去壳）';
            const { btn: chipHelpBtn, panel: chipHelpPanel } = createHelpTipToggle(
                '点一下标签胶囊就能切换：<b>删</b> = 连标签带里面的字全删；<b>留</b> = 保护起来不删；<b>去壳</b> = 只撕掉外面的 <code>&lt;标签&gt;</code> 符号、留住里面的正文。',
            );
            head.append(headLbl, chipHelpBtn);
            tagBox.append(head, chipHelpPanel);

            const chipsWrap = document.createElement('div');
            chipsWrap.className = 'sts-chips';

            for (const [, info] of found) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'sts-chip';
                const isBuiltInTag = (!info.kind || info.kind === 'xml') && !info.single && BUILTIN_STORY_TAGS.has(info.name.toLowerCase());

                const defaultMode = () => (isBuiltInTag && trimOptions.useBuiltInTags ? 'remove' : 'ignore');
                const findRuleIdx = () => tagRules.findIndex(r => sameRuleAsTag(r, info));
                const currentMode = () => {
                    const rule = tagRules[findRuleIdx()];
                    return rule && rule.enabled !== false ? (rule.mode || 'remove') : defaultMode();
                };

                const syncChipState = () => {
                    const mode = currentMode();
                    chip.setAttribute('data-mode', mode);
                    const prefix = mode === 'remove' ? '删 · ' : mode === 'keep' ? '留 · ' : mode === 'unwrap' ? '去壳 · ' : '';
                    const floorCnt = info.floors > 0 ? ` (${info.floors})` : '';
                    chip.textContent = `${prefix}${info.display || `<${info.name}>`}${floorCnt}`;
                    chip.title = info.single
                        ? '点击切换：整段删除 ↔ 忽略'
                        : '点击切换：整段删除 → 保留内容 → 去标签外壳留文字 → 忽略';
                };

                chip.onclick = () => {
                    const cycle = info.single ? ['remove', 'ignore'] : ['remove', 'keep', 'unwrap', 'ignore'];
                    const def = defaultMode();
                    const effCycle = def === 'remove' ? cycle.filter(m => m !== 'ignore') : cycle;
                    const curMode = currentMode();
                    const nextMode = effCycle[(effCycle.indexOf(curMode) + 1) % effCycle.length];
                    const idx = findRuleIdx();
                    if (nextMode === def) {
                        if (idx >= 0) tagRules.splice(idx, 1);
                    } else if (idx >= 0) {
                        tagRules[idx].mode = nextMode;
                        tagRules[idx].enabled = true;
                    } else {
                        tagRules.push({ enabled: true, start: info.start, end: info.end, mode: nextMode });
                    }
                    rangeListCtrl?.rerender();
                    syncTagSummaryText();
                    for (const sync of chipSyncers) sync();
                    onChange?.();
                };

                syncChipState();
                chipSyncers.push(syncChipState);
                chipsWrap.appendChild(chip);
            }
            tagBox.appendChild(chipsWrap);
            discoveredTagsHolder.appendChild(tagBox);
        }

        // 2. 零硬编码动态反查第三方插件附加大数据字段
        renderFields([...fields.values()].sort((a, b) => b.totalBytes - a.totalBytes));
    }

    function renderFields(bloatItems) {
        const open = dynHolder.firstElementChild?.open ?? false;
        dynHolder.replaceChildren();
        if (!bloatItems.length) return;
        const dynFold = document.createElement('details');
        dynFold.open = open;
        dynFold.style.marginTop = '8px';
        const dynSum = document.createElement('summary');
        dynSum.className = 'sts-hint';
        dynSum.textContent = `存档附加字段 (${bloatItems.length})`;
        const dynTip = document.createElement('div');
        dynTip.className = 'sts-hint';
        dynTip.style.marginTop = '4px';
        dynTip.textContent = '按扫描样本统计。勾选后会清理目标范围内的同名字段，可能丢失插件状态。批量操作会应用到全部所选存档。';
        dynFold.append(dynSum, dynTip);
        const dynGrid = document.createElement('div');
        dynGrid.className = 'sts-check-grid';
        dynGrid.style.marginTop = '6px';
        const pickedDyn = new Set(Array.isArray(trimOptions.dynamicExtraTargets) ? trimOptions.dynamicExtraTargets : []);
        for (const item of bloatItems) {
            const lbl = document.createElement('label');
            lbl.className = 'sts-check-item';
            lbl.style.fontSize = '12.5px';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = pickedDyn.has(item.id);
            cb.onchange = () => {
                if (cb.checked) pickedDyn.add(item.id);
                else pickedDyn.delete(item.id);
                trimOptions.dynamicExtraTargets = [...pickedDyn];
                onChange?.();
            };
            const sp = document.createElement('span');
            sp.textContent = `${item.label} (${item.floors}楼 · ${formatBytes(item.totalBytes)})`;
            if (item.id === 'extra:reasoning_signature') {
                sp.append(document.createElement('br'), '勾选原生思维链时已包含签名。单独勾选此项可只删签名。');
            }
            lbl.append(cb, sp);
            dynGrid.appendChild(lbl);
        }
        dynFold.appendChild(dynGrid);
        dynHolder.appendChild(dynFold);
    }

    if (Array.isArray(messagesForScan) && messagesForScan.length > 0) {
        requestAnimationFrame(() => {
            setTimeout(() => renderSampledDetections(messagesForScan), 0);
        });
    }

    // 自定义区间规则折叠区（已有规则时在单会话下默认展开，平时收起以保一屏紧凑）
    const tagFold = document.createElement('details');
    tagFold.style.marginTop = '8px';
    if (!foldTagRules && Array.isArray(tagRules) && tagRules.length > 0) {
        tagFold.open = true;
    }
    const tagSummary = document.createElement('summary');
    syncTagSummaryText = () => {
        const activeRuleCnt = (Array.isArray(tagRules) ? tagRules : []).filter(r => r && r.enabled !== false && (r.start || r.end)).length;
        tagSummary.textContent = activeRuleCnt > 0 ? `AI 自定义区间 (${activeRuleCnt})` : 'AI 自定义区间';
    };
    syncTagSummaryText();
    tagFold.appendChild(tagSummary);

    const tagInner = document.createElement('div');
    tagInner.style.marginTop = '8px';

    const tagHeader = document.createElement('div');
    tagHeader.className = 'sts-row';
    tagHeader.style.cssText = 'justify-content:space-between;margin:0 0 6px;';

    const { btn: helpBtn, panel: helpPanel } = createHelpTipToggle(RANGE_TRIM_HELP_HTML);
    const btnGroup = document.createElement('div');
    btnGroup.className = 'sts-row';
    btnGroup.style.margin = '0';

    const addRuleBtn = document.createElement('button');
    addRuleBtn.type = 'button';
    addRuleBtn.className = 'sts-btn sts-btn-sm';
    addRuleBtn.textContent = '＋ 添加区间';
    btnGroup.append(addRuleBtn, helpBtn);
    tagHeader.appendChild(btnGroup);
    tagInner.append(tagHeader, helpPanel);

    const rulesListEl = document.createElement('div');
    tagInner.appendChild(rulesListEl);

    rangeListCtrl = renderDualBoxRangeRulesList(rulesListEl, {
        rules: tagRules,
        allowModeSelect: true,
        emptyHintText: '',
        onTextDebounced: () => {
            syncTagSummaryText();
            debouncedTextChange();
        },
        onImmediateChange: () => {
            syncTagSummaryText();
            for (const sync of chipSyncers) sync();
            onChange?.();
        },
    });

    addRuleBtn.onclick = () => {
        tagRules.push({ enabled: true, start: '', end: '', mode: 'remove', anchor: 'auto' });
        rangeListCtrl.rerender();
        syncTagSummaryText();
    };

    tagFold.appendChild(tagInner);
    sec.appendChild(tagFold);
    container.appendChild(sec);

    return {
        setSampledMessages: (messages, { loadingText = '', append = false } = {}) => {
            if (loadingText) {
                discoveredTagsHolder.innerHTML = `<div class="sts-hint" style="margin-top:8px;">${escapeHtml(loadingText)}</div>`;
                return;
            }
            renderSampledDetections(messages, append);
        },
        setEmptyBlockedRules: (map) => {
            if (map instanceof Map && map.size > 0) tagFold.open = true;
            rangeListCtrl?.setEmptyBlockedRules(map);
        },
        flush: () => {
            if (!textChangeTimer) return;
            clearTimeout(textChangeTimer);
            textChangeTimer = null;
            syncTagSummaryText();
            for (const sync of chipSyncers) sync();
            onChange?.();
        },
    };
}

// 按楼层统计，手动选择时也显示小字段。
export function discoverNonNativeExtraBloat(messages, { includeSmall = false } = {}) {
    if (!Array.isArray(messages) || !messages.length) return [];
    const stats = new Map(); // id ('extra:k' | 'top:k') -> { id, scope, key, label, floors, totalBytes }

    const addHit = (scope, key, val, floorSeenSet) => {
        const id = `${scope}:${key}`;
        const bytes = estimateValueBytes(val, 0);
        let rec = stats.get(id);
        if (!rec) {
            rec = {
                id,
                scope,
                key,
                label: scope === 'extra' ? `extra.${key}` : key,
                floors: 0,
                totalBytes: 0,
            };
            stats.set(id, rec);
        }
        rec.totalBytes += bytes;
        if (!floorSeenSet.has(id)) {
            floorSeenSet.add(id);
            rec.floors++;
        }
    };

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        const floorSeen = new Set();
        for (const k of Object.keys(msg)) {
            if (selectableField('top', k) && msg[k] !== undefined && msg[k] !== null) {
                addHit('top', k, msg[k], floorSeen);
            }
        }
        if (msg.extra && typeof msg.extra === 'object' && !Array.isArray(msg.extra)) {
            for (const ek of Object.keys(msg.extra)) {
                if (selectableField('extra', ek) && msg.extra[ek] !== undefined && msg.extra[ek] !== null) {
                    addHit('extra', ek, msg.extra[ek], floorSeen);
                }
            }
        }
        if (Array.isArray(msg.swipe_info)) {
            for (const info of msg.swipe_info) {
                const sExt = info?.extra;
                if (!sExt || typeof sExt !== 'object' || Array.isArray(sExt)) continue;
                for (const ek of Object.keys(sExt)) {
                    if (selectableField('extra', ek) && sExt[ek] !== undefined && sExt[ek] !== null) {
                        addHit('extra', ek, sExt[ek], floorSeen);
                    }
                }
            }
        }
    }

    return [...stats.values()]
        .filter(item => includeSmall || item.totalBytes >= 1024 || (item.floors >= 3 && item.totalBytes >= 256))
        .sort((a, b) => b.totalBytes - a.totalBytes);
}
const msgRootByteCache = new WeakMap(); // msgObj -> { mesRef, swipesLen, swipesRef, extraRef, bytes }

function estimateValueBytesInner(val, depth = 0) {
    if (val == null) return 4;
    const t = typeof val;
    if (t === 'string') return byteLength(val) + 2;
    if (t === 'number' || t === 'boolean') return 6;
    if (depth > 8) return 16;
    if (Array.isArray(val)) {
        let sum = 2;
        for (let i = 0; i < val.length; i++) sum += estimateValueBytesInner(val[i], depth + 1) + 1;
        return sum;
    }
    if (t === 'object') {
        let sum = 2;
        for (const k of Object.keys(val)) {
            sum += k.length + 3 + estimateValueBytesInner(val[k], depth + 1) + 1;
        }
        return sum;
    }
    return 8;
}

function estimateValueBytes(val, depth = 0) {
    if (depth === 0 && val && typeof val === 'object' && !Array.isArray(val)) {
        const sw = Array.isArray(val.swipes) ? val.swipes : null;
        const cached = msgRootByteCache.get(val);
        if (
            cached
            && cached.mesRef === val.mes
            && cached.swipesRef === sw
            && cached.swipesLen === (sw ? sw.length : -1)
            && cached.extraRef === val.extra
        ) {
            return cached.bytes;
        }
        const bytes = estimateValueBytesInner(val, 0);
        msgRootByteCache.set(val, {
            mesRef: val.mes,
            swipesRef: sw,
            swipesLen: sw ? sw.length : -1,
            extraRef: val.extra,
            bytes,
        });
        return bytes;
    }
    return estimateValueBytesInner(val, depth);
}

/**
 * 找出会话中体积占用最高的前 N 个巨无霸重灾楼层（学习自 ST-TokenLens）
 */
export function findHeaviestChatFloors(messages, topN = 10) {
    if (!Array.isArray(messages)) return [];
    const ranked = messages.map((m, idx) => {
        if (!m || typeof m !== 'object') return null;
        const totalBytes = estimateValueBytes(m, 0);
        const mesBytes = byteLength(m.mes || '');
        const swipeCount = Array.isArray(m.swipes) ? m.swipes.length : 1;
        const hasReasoning = Boolean(m.extra?.reasoning || m.extra?.reasoning_signature || m.extra?.reasoning_details);
        return {
            floor: idx,
            sender: m.name || (m.is_user ? 'User' : 'AI'),
            isUser: Boolean(m.is_user),
            totalBytes,
            mesBytes,
            swipeCount,
            hasReasoning,
            snippet: String(m.mes || '').slice(0, 120).replace(/\s+/g, ' ').trim().slice(0, 48),
        };
    }).filter(Boolean);

    ranked.sort((a, b) => b.totalBytes - a.totalBytes);
    return ranked.slice(0, topN);
}

/**
 * 一键滚动跳转到聊天对应楼层并播放高亮脉冲动画
 */
export function jumpToChatFloorAndHighlight(floorIndex) {
    if (typeof document === 'undefined') return false;
    const el = document.querySelector(`#chat .mes[mesid="${floorIndex}"]`);
    if (!el) {
        notify('info', `#${floorIndex} 楼当前未渲染在可视区（可能被懒加载折叠，请向上滚动加载更多聊天）`);
        return false;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('sts-jump-highlight');
    void el.offsetWidth;
    el.classList.add('sts-jump-highlight');
    // 连续点击同一楼层时清掉上一次的定时器，避免旧定时器提前移除新一轮高亮
    clearTimeout(jumpHighlightTimers.get(el));
    jumpHighlightTimers.set(el, setTimeout(() => {
        el.classList.remove('sts-jump-highlight');
        jumpHighlightTimers.delete(el);
    }, 2200));
    return true;
}
const jumpHighlightTimers = new WeakMap();

function abbreviateBase64InText(str) {
    if (typeof str !== 'string' || !str.includes('base64,')) return String(str ?? '');
    DATA_URI_ANY_MEDIA_RE.lastIndex = 0;
    return str.replace(DATA_URI_ANY_MEDIA_RE, (full) => {
        if (full.length < 600) return full;
        const head = full.slice(0, full.indexOf('base64,') + 7);
        return `[${head}… (${formatBytes(byteLength(full))})]`;
    });
}

function appendFoldableKeptText(parent, rawChunk, { isLeading = false, isTrailing = false } = {}) {
    const text = abbreviateBase64InText(rawChunk);
    if (!text) return;
    if (text.length <= 155) {
        parent.appendChild(document.createTextNode(text));
        return;
    }
    const headLen = isLeading ? 48 : (isTrailing ? 84 : 52);
    const tailLen = isLeading ? 68 : (isTrailing ? 44 : 52);
    const hiddenLen = text.length - headLen - tailLen;
    if (hiddenLen <= 24) {
        parent.appendChild(document.createTextNode(text));
        return;
    }
    const headNode = document.createTextNode(text.slice(0, headLen));
    const tailNode = document.createTextNode(text.slice(-tailLen));
    const foldBtn = document.createElement('button');
    foldBtn.type = 'button';
    foldBtn.className = 'sts-diff-fold';
    const posLabel = isLeading ? '前文保留' : (isTrailing ? '后文保留' : '中间保留');
    foldBtn.textContent = `…${posLabel} ${hiddenLen} 字…`;
    foldBtn.title = '点击展开完整保留文本';
    foldBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const fullNode = document.createTextNode(text);
        parent.insertBefore(fullNode, headNode);
        headNode.remove();
        foldBtn.remove();
        tailNode.remove();
    };
    parent.append(headNode, foldBtn, tailNode);
}

function renderSingleBoxInlineDiff(preEl, edit) {
    preEl.replaceChildren();
    const raw = String(edit?.beforeMes ?? '');
    const cuts = Array.isArray(edit?.cutRanges) ? edit.cutRanges : [];

    if (!cuts.length) {
        if (edit?.beforeMes === edit?.afterMes) {
            const note = document.createElement('div');
            note.className = 'sts-diff-unchanged-tip';
            note.textContent = '本楼可见正文未改动（仅清理上方隐藏字段 / 重roll）';
            preEl.appendChild(note);
            if (raw.trim()) {
                appendFoldableKeptText(preEl, raw, { isLeading: false, isTrailing: true });
            }
            return;
        }
        // 极端回退：若存在正文差异但未产出区间，直接展示修剪后正文
        appendFoldableKeptText(preEl, String(edit?.afterMes ?? ''), { isLeading: false, isTrailing: true });
        return;
    }

    let cursor = 0;
    for (let i = 0; i < cuts.length; i++) {
        const cut = cuts[i];
        if (cut.start > cursor) {
            appendFoldableKeptText(preEl, raw.slice(cursor, cut.start), {
                isLeading: cursor === 0,
                isTrailing: false,
            });
        }

        const delEl = document.createElement('del');
        delEl.className = 'sts-diff-cut';
        if (cut.mediaLabel) {
            delEl.textContent = `[${cut.mediaLabel}]`;
        } else {
            const cutStr = abbreviateBase64InText(raw.slice(cut.start, cut.end));
            if (cutStr.length <= 210) {
                delEl.textContent = cutStr;
            } else {
                const head = cutStr.slice(0, 92);
                const tail = cutStr.slice(-64);
                const hiddenLen = cutStr.length - head.length - tail.length;
                const hNode = document.createTextNode(head);
                const tNode = document.createTextNode(tail);
                const moreBtn = document.createElement('button');
                moreBtn.type = 'button';
                moreBtn.className = 'sts-diff-cut-more';
                moreBtn.textContent = `…已剪 ${hiddenLen} 字（点此展开）…`;
                moreBtn.onclick = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    delEl.textContent = cutStr;
                };
                delEl.append(hNode, moreBtn, tNode);
            }
        }
        preEl.appendChild(delEl);
        cursor = Math.max(cursor, cut.end);
    }

    if (cursor < raw.length) {
        appendFoldableKeptText(preEl, raw.slice(cursor), {
            isLeading: false,
            isTrailing: true,
        });
    }
}

/**
 * 构建单框原位标红裁剪预览 & 原始楼层源码查看器（供单会话瘦身与总控台存档裁剪共用）
 */
export function createTrimInspector({
    archives = [],
    initialArchiveUid = '',
    onSelectArchive = null,
    onSelection = () => {},
    defaultOpen = true,
    defaultOpenOnNoHit = false,
} = {}) {
    const root = document.createElement('div');
    root.className = 'sts-inspector-wrap';

    const alertBox = document.createElement('div');
    const detailsEl = document.createElement('details');
    detailsEl.className = 'sts-inspector';
    if (defaultOpen) detailsEl.open = true;

    const summaryEl = document.createElement('summary');
    summaryEl.className = 'sts-inspector-summary';

    const bodyEl = document.createElement('div');
    bodyEl.className = 'sts-inspector-body';

    const barEl = document.createElement('div');
    barEl.className = 'sts-inspector-bar';

    let archiveSel = null;
    if (Array.isArray(archives) && archives.length > 1) {
        archiveSel = createCustomSelect({
            options: archives.map(a => [
                a.uid,
                `${a.charName} · ${a.chatId} (${Number.isFinite(a.sizeBytes) ? formatBytes(a.sizeBytes) : a.sizeStr})`,
            ]),
            value: initialArchiveUid || archives[0]?.uid,
            className: 'sts-inspector-arch-select',
            title: '切换要预览或查看源码的已选存档',
            onChange: (uid) => onSelectArchive?.(uid),
        });
        barEl.appendChild(archiveSel);
    }

    const pagerEl = document.createElement('div');
    pagerEl.className = 'sts-inspector-pager';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'sts-btn sts-btn-sm sts-inspector-nav-btn';
    prevBtn.innerHTML = '<i class="fa-solid fa-chevron-left"></i>';
    prevBtn.title = '上一楼';

    const floorLabel = document.createElement('span');
    floorLabel.className = 'sts-inspector-floor-label';

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'sts-btn sts-btn-sm sts-inspector-nav-btn';
    nextBtn.innerHTML = '<i class="fa-solid fa-chevron-right"></i>';
    nextBtn.title = '下一楼';

    pagerEl.append(prevBtn, floorLabel, nextBtn);
    barEl.appendChild(pagerEl);

    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = 'sts-btn sts-btn-sm sts-inspector-mode-btn';
    barEl.appendChild(modeBtn);

    const notesEl = document.createElement('div');
    notesEl.className = 'sts-inspector-notes';
    notesEl.hidden = true;

    const preEl = document.createElement('pre');
    preEl.className = 'sts-pre sts-inspector-pre';

    const pickLabel = document.createElement('label');
    pickLabel.className = 'sts-check-item';
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    const pickText = document.createElement('span');
    pickLabel.append(pick, pickText);
    barEl.appendChild(pickLabel);
    const reviewBox = document.createElement('details');
    reviewBox.className = 'sts-review';
    const reviewTitle = document.createElement('summary');
    const list = createReviewList({
        inspect(edit) {
            viewMode = 'diff';
            diffEditIdx = statePlan.edits.indexOf(edit);
            paintInspectorContent();
            barEl.scrollIntoView({ block: 'nearest' });
        },
        onSelection(selected) {
            reviewTitle.textContent = `逐楼勾选 · 已选 ${selected.changedFloors} / ${statePlan.edits.length} 楼 · −${formatBytes(selected.savedBytes)}`;
            const focused = statePlan.edits[diffEditIdx];
            if (focused) pick.checked = list.isSelected(focused);
            onSelection(selected);
        },
    });
    pick.onchange = () => list.select(statePlan.edits[diffEditIdx], pick.checked);
    reviewBox.append(reviewTitle, list.el);
    bodyEl.append(barEl, notesEl, preEl, reviewBox);
    detailsEl.append(summaryEl, bodyEl);

    const skippedBox = document.createElement('div');
    root.append(alertBox, detailsEl, skippedBox);

    let stateMessages = [];
    let statePlan = null;
    let viewMode = 'diff'; // 'diff' | 'raw'
    let diffEditIdx = 0;
    let rawFloorIdx = 0;
    let pinnedFloor = -1;
    let loadingMsg = '';
    let userToggledOpen = false;

    detailsEl.addEventListener('toggle', () => {
        if (!loadingMsg) userToggledOpen = true;
    });

    function pickInitialRawFloor(msgs) {
        if (!Array.isArray(msgs) || !msgs.length) return 0;
        for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m && !m.is_user && typeof m.mes === 'string' && m.mes.trim()) return i;
        }
        return Math.max(0, msgs.length - 1);
    }

    function paintAlertsAndSkipped(plan, errorMsg) {
        if (errorMsg) {
            alertBox.innerHTML = `<div class="sts-alert sts-alert-danger">${escapeHtml(errorMsg)}</div>`;
            skippedBox.replaceChildren();
            return;
        }
        if (!plan) {
            alertBox.replaceChildren();
            skippedBox.replaceChildren();
            return;
        }
        const skipped = plan.skippedReport || [];
        const emptyFloors = plan.emptyBlockedFloors || [];
        alertBox.innerHTML = emptyFloors.length ? `
            <div class="sts-alert sts-alert-danger" style="margin-bottom:8px;">
                <strong>已拦截 ${emptyFloors.length} 楼</strong>：${emptyFloors.slice(0, 8).map(e => '#' + e.floor).join('、')}${emptyFloors.length > 8 ? ' 等' : ''} 裁剪后正文为空，已保留原文。
            </div>` : '';

        skippedBox.innerHTML = skipped.length ? `
            <details style="margin-top:6px;" ${emptyFloors.length ? 'open' : ''}>
                <summary class="sts-hint" style="${emptyFloors.length ? 'color:var(--sts-danger);font-weight:600;' : ''}">跳过与拦截明细 (${skipped.length})</summary>
                <div class="sts-list" style="margin-top:6px;max-height:150px;">
                    ${skipped.slice(0, 30).map(s => `<div class="sts-kv" style="padding:4px 10px;${s.emptyBlocked ? 'color:var(--sts-danger);font-weight:600;' : ''}"><span>#${s.floor} 楼</span><span style="${s.emptyBlocked ? 'color:var(--sts-danger);' : ''}">${escapeHtml(s.reason)}</span></div>`).join('')}
                    ${skipped.length > 30 ? `<div class="sts-hint" style="padding:4px 10px;">… 其余 ${skipped.length - 30} 条省略</div>` : ''}
                </div>
            </details>` : '';
    }

    function paintInspectorContent() {
        if (loadingMsg) {
            detailsEl.hidden = false;
            summaryEl.textContent = loadingMsg;
            pickLabel.hidden = true;
            pagerEl.hidden = true;
            modeBtn.hidden = true;
            notesEl.hidden = true;
            preEl.textContent = loadingMsg;
            return;
        }

        const edits = statePlan?.edits || [];
        const hasEdits = edits.length > 0;
        const totalMsgs = stateMessages.length;

        if (!hasEdits && !totalMsgs && !archiveSel) {
            detailsEl.hidden = true;
            return;
        }
        detailsEl.hidden = false;
        pagerEl.hidden = false;

        const effectiveMode = (viewMode === 'diff' && hasEdits) ? 'diff' : 'raw';
        pickLabel.hidden = effectiveMode !== 'diff';
        modeBtn.hidden = !(hasEdits && totalMsgs > 0);
        if (!modeBtn.hidden) {
            modeBtn.textContent = effectiveMode === 'diff' ? '查看原文' : '返回预览';
            modeBtn.title = effectiveMode === 'diff'
                ? '查看未渲染的楼层原始文本与标签格式（可直接选中复制）'
                : '切回原位标红裁剪效果预览';
        }

        if (effectiveMode === 'diff') {
            diffEditIdx = Math.max(0, Math.min(edits.length - 1, diffEditIdx));
            const edit = edits[diffEditIdx];
            pinnedFloor = edit.floor;
            pick.checked = list.isSelected(edit);
            pickText.textContent = isLargeCut(edit) ? '裁剪本楼 ⚠ 正文删减 ≥90%' : '裁剪本楼';

            summaryEl.textContent = `裁剪效果预览（命中 ${edits.length} 楼）`;
            floorLabel.textContent = `#${edit.floor} · ${edit.sender || (edit.isUser ? 'User' : 'AI')} (${diffEditIdx + 1}/${edits.length})`;
            prevBtn.disabled = edits.length <= 1;
            nextBtn.disabled = edits.length <= 1;

            if (Array.isArray(edit.extraNotes) && edit.extraNotes.length > 0) {
                notesEl.hidden = false;
                notesEl.textContent = `附加清理：${edit.extraNotes.join(' · ')}（本楼合计 −${formatBytes(edit.deltaBytes)}）`;
            } else {
                notesEl.hidden = true;
            }
            renderSingleBoxInlineDiff(preEl, edit);
        } else {
            rawFloorIdx = Math.max(0, Math.min(Math.max(0, totalMsgs - 1), rawFloorIdx));
            const msg = stateMessages[rawFloorIdx] || {};
            pinnedFloor = rawFloorIdx;
            const sender = msg.name || (msg.is_user ? 'User' : 'AI');
            const noHitNote = statePlan && !hasEdits ? ' · 当前规则无命中' : '';
            summaryEl.textContent = `楼层源码查看（共 ${totalMsgs} 楼${noHitNote}）`;
            floorLabel.textContent = `#${rawFloorIdx} · ${sender} (${rawFloorIdx + 1}/${totalMsgs})`;
            prevBtn.disabled = totalMsgs <= 1;
            nextBtn.disabled = totalMsgs <= 1;

            const rawMeta = [];
            if (msg.extra?.reasoning) rawMeta.push(`含原生思维链 (${formatBytes(byteLength(String(msg.extra.reasoning)))})`);
            if (Array.isArray(msg.swipes) && msg.swipes.length > 1) rawMeta.push(`共 ${msg.swipes.length} 个重roll版本`);
            if (rawMeta.length > 0) {
                notesEl.hidden = false;
                notesEl.textContent = `本楼信息：${rawMeta.join(' · ')}`;
            } else {
                notesEl.hidden = true;
            }
            const rawText = typeof msg.mes === 'string' ? abbreviateBase64InText(msg.mes) : '';
            preEl.textContent = rawText || '(本楼无可见文本)';
        }
    }

    prevBtn.onclick = () => {
        const edits = statePlan?.edits || [];
        const effectiveMode = (viewMode === 'diff' && edits.length > 0) ? 'diff' : 'raw';
        if (effectiveMode === 'diff') {
            diffEditIdx = (diffEditIdx - 1 + edits.length) % edits.length;
        } else if (stateMessages.length > 0) {
            rawFloorIdx = (rawFloorIdx - 1 + stateMessages.length) % stateMessages.length;
        }
        paintInspectorContent();
    };

    nextBtn.onclick = () => {
        const edits = statePlan?.edits || [];
        const effectiveMode = (viewMode === 'diff' && edits.length > 0) ? 'diff' : 'raw';
        if (effectiveMode === 'diff') {
            diffEditIdx = (diffEditIdx + 1) % edits.length;
        } else if (stateMessages.length > 0) {
            rawFloorIdx = (rawFloorIdx + 1) % stateMessages.length;
        }
        paintInspectorContent();
    };

    modeBtn.onclick = () => {
        const edits = statePlan?.edits || [];
        if (!edits.length) return;
        if (viewMode === 'diff') {
            viewMode = 'raw';
            if (pinnedFloor >= 0 && pinnedFloor < stateMessages.length) {
                rawFloorIdx = pinnedFloor;
            }
        } else {
            viewMode = 'diff';
            const hitIdx = edits.findIndex(e => e.floor === rawFloorIdx);
            if (hitIdx >= 0) diffEditIdx = hitIdx;
        }
        paintInspectorContent();
    };

    return {
        el: root,
        setLoading(text = '正在读取存档内容…') {
            stateMessages = [];
            statePlan = null;
            list.update(null, null);
            loadingMsg = text;
            reviewBox.hidden = true;
            alertBox.replaceChildren();
            skippedBox.replaceChildren();
            paintInspectorContent();
        },
        update({ messages = [], plan = null, review = createReview(), archiveUid = '', errorMsg = '' } = {}) {
            loadingMsg = '';
            const prevMessagesRef = stateMessages;
            stateMessages = Array.isArray(messages) ? messages : [];
            statePlan = plan;
            reviewBox.hidden = !plan?.edits.length;
            list.update(plan, review);
            if (archiveSel && archiveUid) archiveSel.value = archiveUid;

            paintAlertsAndSkipped(plan, errorMsg);
            if (errorMsg) {
                detailsEl.hidden = !archiveSel;
                if (archiveSel) {
                    loadingMsg = '可切换其他存档';
                    paintInspectorContent();
                }
                return;
            }

            const edits = plan?.edits || [];
            if (edits.length > 0) {
                if (prevMessagesRef !== stateMessages) {
                    viewMode = 'diff';
                    const firstTextDiff = edits.findIndex(e => (e.cutRanges && e.cutRanges.length > 0) || e.beforeMes !== e.afterMes);
                    diffEditIdx = firstTextDiff >= 0 ? firstTextDiff : 0;
                    rawFloorIdx = edits[diffEditIdx].floor;
                } else {
                    const keepHit = pinnedFloor >= 0 ? edits.findIndex(e => e.floor === pinnedFloor) : -1;
                    if (keepHit >= 0) {
                        diffEditIdx = keepHit;
                    } else {
                        const firstTextDiff = edits.findIndex(e => (e.cutRanges && e.cutRanges.length > 0) || e.beforeMes !== e.afterMes);
                        diffEditIdx = firstTextDiff >= 0 ? firstTextDiff : 0;
                    }
                }
                if (!userToggledOpen && defaultOpen) detailsEl.open = true;
            } else {
                if (prevMessagesRef !== stateMessages || rawFloorIdx >= stateMessages.length) {
                    rawFloorIdx = pickInitialRawFloor(stateMessages);
                }
                if (!userToggledOpen) {
                    detailsEl.open = Boolean(defaultOpenOnNoHit);
                }
            }
            paintInspectorContent();
        },
    };
}

/**
 * 原地渲染「当前会话瘦身 & 单卡自动滑动裁剪」视图（支持总控台单窗口平滑切换）
 */
export function renderCurrentChatSlimmerView(body, footer, { onClose, onJumpClose = onClose, onStateChanged, setModalTitle = null } = {}) {
    const active = getActiveChatTarget();
    const ctx = getSTContext();
    body.replaceChildren();
    footer.replaceChildren();

    if (!active || !Array.isArray(ctx?.chat)) {
        body.innerHTML = `<div class="sts-view-stage"><div class="sts-empty">未进入聊天会话</div></div>`;
        return;
    }

    const settings = getSettings();
    const eff = getEffectiveChatSlimConfig(active.profileKey);
    const workingTrimOptions = structuredClone(eff.trimOptions);
    const workingTagRules = structuredClone(eff.tagRules);

    let manualRange = null;
    const manualReview = createReview();
    let currentPlan = null;

    const refreshHeaderMeta = () => {
        const floorLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
        if (typeof setModalTitle === 'function') {
            setModalTitle(`<i class="fa-solid fa-scissors"></i><span>${escapeHtml(active.charName)}</span><span class="sts-badge">${floorLen} 楼</span>`);
        } else if (headFloorBadge) {
            headFloorBadge.textContent = `${floorLen} 楼`;
        }
    };

    const stage = document.createElement('div');
    stage.className = 'sts-view-stage sts-chat-slimmer';
    let headFloorBadge = null;

    // 嵌入总控台时，顶栏显示模块名，此处以单行紧凑条显示角色名与总楼层
    if (typeof setModalTitle !== 'function') {
        const headRow = document.createElement('div');
        headRow.className = 'sts-chat-head-row';
        headRow.innerHTML = `
            <span class="sts-chat-head-name">
                <span class="sts-dot sts-dot-on"></span>
                <span>${escapeHtml(active.charName)}</span>
                <span class="sts-badge">${ctx.chat.length} 楼</span>
            </span>
        `;
        headFloorBadge = headRow.querySelector('.sts-badge');
        stage.appendChild(headRow);
    }
    refreshHeaderMeta();

    const tabs = document.createElement('div');
    tabs.className = 'sts-tabs sts-chat-tabs';
    const tabManual = document.createElement('button');
    tabManual.type = 'button';
    tabManual.className = 'sts-tab active';
    tabManual.textContent = '立即裁剪';
    const tabAuto = document.createElement('button');
    tabAuto.type = 'button';
    tabAuto.className = 'sts-tab';

    const refreshAutoTabLabel = () => {
        const cur = getEffectiveChatSlimConfig(active.profileKey);
        tabAuto.innerHTML = `<span>自动裁剪</span><span class="sts-badge ${cur.autoEnabled ? 'sts-badge-good' : ''}">${cur.autoEnabled ? '开启' : '未开启'}</span>`;
    };
    refreshAutoTabLabel();
    tabs.append(tabManual, tabAuto);

    const contentWrap = document.createElement('div');
    stage.append(tabs, contentWrap);
    body.appendChild(stage);

    const footerMeta = document.createElement('div');
    footerMeta.className = 'sts-footer-meta';
    const footerMain = document.createElement('span');
    footerMain.className = 'sts-footer-meta-main';
    const footerSub = document.createElement('span');
    footerSub.className = 'sts-footer-meta-sub';
    footerMeta.append(footerMain, footerSub);

    const footerActions = document.createElement('div');
    footerActions.className = 'sts-footer-actions';
    footer.append(footerMeta, footerActions);

    function persistWorkingRules() {
        const cleanOpts = structuredClone(workingTrimOptions);
        delete cleanOpts.dynamicExtraTargets;
        if (eff.customRulesEnabled) {
            updateCharacterSlimProfile(active.profileKey, {
                trimOptions: cleanOpts,
                tagRules: structuredClone(workingTagRules),
            });
        } else {
            settings.trimOptions = cleanOpts;
            settings.tagRules = structuredClone(workingTagRules);
            saveSettings();
        }
    }

    function reloadWorkingRulesFromEffective() {
        const fresh = getEffectiveChatSlimConfig(active.profileKey);
        for (const k of Object.keys(workingTrimOptions)) delete workingTrimOptions[k];
        Object.assign(workingTrimOptions, structuredClone(fresh.trimOptions));
        workingTagRules.splice(0, workingTagRules.length, ...structuredClone(fresh.tagRules));
    }

    function showManualPurpose(initial) {
        activePreviewFlush?.();
        activePreviewFlush = null;
        currentPlan = null;
        manualRange = null;
        const picker = createPurposePicker({
            initial,
            onNext(range) {
                manualRange = range;
                renderManualTab();
            },
        });
        contentWrap.replaceChildren(picker.el);
        footerMain.textContent = '选择存档用途';
        footerSub.textContent = '仅对本次手动裁剪生效';
        footerActions.replaceChildren(picker.next);
        body.scrollTop = 0;
    }

    function renderManualTab() {
        if (!manualRange) return showManualPurpose();
        contentWrap.replaceChildren();
        footerActions.replaceChildren();
        body.scrollTop = 0;

        const range = manualRange;
        const controls = createRangeCard(range, {
            floors: ctx.chat.length,
            onBack: () => showManualPurpose(range.purpose),
            onChange: immediate => immediate ? recomputePreview(false) : schedulePreview(),
        });
        const rangeCard = controls.el;
        const heavyHolder = document.createElement('div');
        rangeCard.appendChild(heavyHolder);

        const mountHeavyFloors = () => {
            if (!heavyHolder.isConnected) return;
            const heavyFloors = findHeaviestChatFloors(ctx.chat, 8);
            if (!heavyFloors.length) {
                heavyHolder.replaceChildren();
                return;
            }
            const heavyFold = document.createElement('details');
            heavyFold.style.marginTop = '6px';
            heavyFold.innerHTML = `<summary class="sts-hint">大体积楼层 Top ${heavyFloors.length}</summary>`;
            const hList = document.createElement('div');
            hList.className = 'sts-list';
            hList.style.marginTop = '6px';
            hList.style.maxHeight = '170px';
            for (const hf of heavyFloors) {
                const item = document.createElement('div');
                item.className = 'sts-list-item';
                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title">
                        <span>#${hf.floor} · ${escapeHtml(hf.sender)}</span>
                        <span class="sts-badge sts-badge-warn">${formatBytes(hf.totalBytes)}</span>
                        ${hf.swipeCount > 1 ? `<span class="sts-badge">${hf.swipeCount} 重roll</span>` : ''}
                        ${hf.hasReasoning ? `<span class="sts-badge">思维链</span>` : ''}
                    </div>
                    <div class="sts-list-sub">${escapeHtml(hf.snippet || '(无可见正文)')}</div>
                `;
                const pickOneBtn = document.createElement('button');
                pickOneBtn.type = 'button';
                pickOneBtn.className = 'sts-btn sts-btn-sm';
                pickOneBtn.textContent = '单选';
                pickOneBtn.onclick = () => controls.selectFloor(hf.floor);
                const jumpBtn = document.createElement('button');
                jumpBtn.type = 'button';
                jumpBtn.className = 'sts-btn sts-btn-sm';
                jumpBtn.textContent = '跳转';
                jumpBtn.onclick = () => {
                    if (jumpToChatFloorAndHighlight(hf.floor)) {
                        onJumpClose?.();
                    }
                };
                item.append(main, pickOneBtn, jumpBtn);
                hList.appendChild(item);
            }
            heavyFold.appendChild(hList);
            heavyHolder.replaceChildren(heavyFold);
        };

        contentWrap.appendChild(rangeCard);

        const ruleHolder = document.createElement('div');
        contentWrap.appendChild(ruleHolder);

        const inspector = createTrimInspector({
            onSelection(selected) {
                execBtn.disabled = !selected.changedFloors;
                if (selected.changedFloors) {
                    footerMain.textContent = `已选 ${selected.changedFloors} 楼 · 预计瘦身 ${formatBytes(selected.savedBytes)}`;
                } else if (selected.heldFloors) {
                    footerMain.textContent = `已保留全部 ${selected.heldFloors} 楼，可展开逐楼勾选`;
                } else if (range.protect && ctx.chat.length <= range.count) {
                    footerMain.textContent = '全部楼层受保护';
                } else {
                    const blocked = selected.emptyBlockedFloors.length;
                    footerMain.textContent = blocked ? `拦截 ${blocked} 楼（正文将空）` : '无可裁剪楼层';
                }
            },
            defaultOpen: true,
            defaultOpenOnNoHit: false,
        });
        contentWrap.appendChild(inspector.el);

        const execBtn = document.createElement('button');
        execBtn.type = 'button';
        execBtn.className = 'sts-btn sts-btn-primary';
        const EXEC_LABEL = '立即裁剪';
        execBtn.textContent = EXEC_LABEL;
        execBtn.disabled = true;

        footerMain.textContent = '分析中…';
        footerSub.textContent = '确认时可先下载备份';

        let previewTimer = null;
        let ruleConfigCtrl = null;
        const recomputePreview = (shouldPersist = true) => {
            clearTimeout(previewTimer);
            previewTimer = null;
            if (!inspector.el.isConnected) return;
            if (shouldPersist) persistWorkingRules();
            try {
                const plan = planChatMessagesTrim(ctx.chat, {
                    ...trimRangeOptions(range),
                    trimOptions: workingTrimOptions,
                    tagRules: workingTagRules,
                });
                plan.version = liveStamp(ctx);
                currentPlan = plan;
                ruleConfigCtrl?.setEmptyBlockedRules(plan.emptyBlockedByRule);
                inspector.update({ messages: ctx.chat, plan, review: manualReview });
            } catch (err) {
                currentPlan = null;
                ruleConfigCtrl?.setEmptyBlockedRules(new Map());
                inspector.update({ messages: ctx.chat, plan: null, errorMsg: err.message });
                footerMain.textContent = err.message;
                execBtn.disabled = true;
            }
        };

        const schedulePreview = () => {
            clearTimeout(previewTimer);
            previewTimer = setTimeout(recomputePreview, 250);
        };
        activePreviewFlush = () => {
            ruleConfigCtrl?.flush?.();
            if (previewTimer) {
                clearTimeout(previewTimer);
                previewTimer = null;
            }
            persistWorkingRules();
        };

        ruleConfigCtrl = renderTrimRuleConfigurator(ruleHolder, {
            trimOptions: workingTrimOptions,
            tagRules: workingTagRules,
            messagesForScan: ctx.chat,
            compactMode: true,
            onChange: recomputePreview,
        });

        execBtn.onclick = async () => {
            ruleConfigCtrl?.flush?.();
            if (previewTimer) recomputePreview();
            if (!currentPlan?.changedFloors) return;
            const plan = reviewedPlan(currentPlan, manualReview);
            if (!plan.changedFloors) return;
            execBtn.disabled = true;
            const decision = await confirmTrim({
                summary: `${describeTrimRange(trimRangeOptions(range))}。即将裁剪当前会话的 ${plan.changedFloors} 楼，预计释放 ${formatBytes(plan.savedBytes)}。`,
                targets: [active],
                read: target => readTrimBackup(target, plan.version),
                valid: () => execBtn.isConnected,
            });
            if (!decision || !execBtn.isConnected) {
                execBtn.disabled = false;
                return;
            }
            execBtn.textContent = '裁剪中…';
            try {
                const count = await commitTrimToActiveChat(plan, {
                    target: active, version: plan.version, ...decision.guards.get(active.uid),
                });
                if (!count) {
                    execBtn.textContent = EXEC_LABEL;
                    if (stage.isConnected) recomputePreview(false);
                    return;
                }
                notify('success', `成功瘦身 ${count} 个楼层，释放约 ${formatBytes(plan.savedBytes)}`);
                onStateChanged?.();
                if (typeof onClose === 'function') {
                    onClose();
                } else if (stage.isConnected) {
                    execBtn.textContent = EXEC_LABEL;
                    refreshHeaderMeta();
                    mountHeavyFloors();
                    recomputePreview(false);
                }
            } catch (err) {
                notify('error', err.message);
                if (execBtn.isConnected && isTargetActiveChat(active)) recomputePreview(false);
                else footerMain.textContent = '会话已切换，请重新打开裁剪窗口';
                execBtn.textContent = EXEC_LABEL;
            }
        };

        footerActions.appendChild(execBtn);
        requestAnimationFrame(() => {
            setTimeout(() => {
                mountHeavyFloors();
                recomputePreview(false);
            }, 0);
        });
    }

    function renderAutoTab() {
        contentWrap.replaceChildren();
        footerActions.replaceChildren();

        const curEff = getEffectiveChatSlimConfig(active.profileKey);
        const card = document.createElement('div');
        card.className = 'sts-card';

        const autoHead = document.createElement('div');
        autoHead.className = 'sts-row';
        autoHead.style.cssText = 'justify-content:space-between;margin:0 0 8px;';
        const autoTitle = document.createElement('span');
        autoTitle.className = 'sts-hint';
        autoTitle.style.fontWeight = '600';
        autoTitle.textContent = '自动滑动瘦身设置';
        const { btn: autoHelpBtn, panel: autoHelpPanel } = createHelpTipToggle(
            '开启后，每当聊天超过「保留最近楼层」（例如 100 楼），每次 AI 回复完都会自动帮更早的旧楼层清掉思考草稿和状态栏，聊再久也不容易卡。',
        );
        autoHead.append(autoTitle, autoHelpBtn);
        card.append(autoHead, autoHelpPanel);

        const formGrid = document.createElement('div');
        formGrid.className = 'sts-form-grid';

        const modeRow = document.createElement('div');
        modeRow.className = 'sts-field';
        const modeLbl = document.createElement('span');
        modeLbl.className = 'sts-field-label';
        modeLbl.textContent = '本卡状态';
        const modeSel = createCustomSelect({
            options: [
                ['inherit', `跟随全局 (${settings.autoTrimGlobalEnabled ? '开' : '关'})`],
                ['on', '本卡开启'],
                ['off', '本卡豁免'],
            ],
            value: curEff.autoMode,
        });
        modeLbl.onclick = () => { if (!modeSel.disabled) modeSel.click(); };
        modeRow.append(modeLbl, modeSel);

        const floorRow = document.createElement('div');
        floorRow.className = 'sts-field';
        floorRow.title = '超过此楼层数后，每次回复结束自动裁剪更早楼层的冗余内容';
        floorRow.innerHTML = `<span class="sts-field-label">保留最近楼层</span>`;
        const keepStepper = createNumberStepper({
            value: curEff.keepFloors,
            min: 5,
            step: 10,
            onChange: (val) => {
                updateCharacterSlimProfile(active.profileKey, { keepFloors: val });
                if (modeSel.value === 'inherit') {
                    settings.autoTrimKeepFloors = val;
                    saveSettings();
                }
                refreshAutoStatus();
                onStateChanged?.();
            },
        });
        floorRow.appendChild(keepStepper.el);
        formGrid.append(modeRow, floorRow);

        const customRuleRow = document.createElement('label');
        customRuleRow.className = 'sts-row';
        customRuleRow.style.cssText = 'cursor:pointer;margin-top:10px;';
        const customRuleCb = document.createElement('input');
        customRuleCb.type = 'checkbox';
        customRuleCb.checked = curEff.customRulesEnabled;
        const customRuleText = document.createElement('span');
        customRuleText.textContent = '本卡使用独立裁剪规则';
        customRuleRow.append(customRuleCb, customRuleText);

        const globalRow = document.createElement('label');
        globalRow.className = 'sts-row';
        globalRow.style.cssText = 'margin-top:10px;padding-top:10px;border-top:1px solid var(--sts-border-soft);cursor:pointer;font-size:13px;';
        const globalCb = document.createElement('input');
        globalCb.type = 'checkbox';
        globalCb.checked = settings.autoTrimGlobalEnabled === true;
        const globalSp = document.createElement('span');
        globalSp.textContent = '全局默认开启（未豁免角色均生效）';
        globalRow.append(globalCb, globalSp);

        card.append(formGrid, customRuleRow, globalRow);
        contentWrap.appendChild(card);

        const refreshAutoStatus = () => {
            const cur = getEffectiveChatSlimConfig(active.profileKey);
            footerMain.textContent = cur.autoEnabled
                ? `自动裁剪已开启 · 保留最近 ${cur.keepFloors} 楼`
                : '自动裁剪未开启';
            footerSub.textContent = '新回复超出保留楼层时自动修剪早期楼层';
            refreshAutoTabLabel();
        };

        let lastSavedMode = curEff.autoMode;
        modeSel.onchange = async () => {
            if (modeSel.value === 'on') {
                const ok = await confirmModal({
                    title: '开启本卡自动滑动裁剪？',
                    messageHtml: `开启后，每次回复结束若总楼层超过保留楼层数，会自动裁剪早期旧楼层中的冗余内容（不可恢复）。确认对 <strong>${escapeHtml(active.charName)}</strong> 开启？`,
                    confirmText: '确认开启',
                    danger: true,
                });
                if (!ok) {
                    modeSel.value = lastSavedMode;
                    return;
                }
            }
            updateCharacterSlimProfile(active.profileKey, {
                autoMode: modeSel.value,
                keepFloors: keepStepper.getValue(),
            });
            lastSavedMode = modeSel.value;
            refreshAutoStatus();
            onStateChanged?.();
        };

        customRuleCb.onchange = () => {
            eff.customRulesEnabled = customRuleCb.checked;
            const cleanOpts = structuredClone(workingTrimOptions);
            delete cleanOpts.dynamicExtraTargets;
            updateCharacterSlimProfile(active.profileKey, {
                customRulesEnabled: customRuleCb.checked,
                trimOptions: cleanOpts,
                tagRules: structuredClone(workingTagRules),
            });
            reloadWorkingRulesFromEffective();
            notify('info', customRuleCb.checked ? '已切换为本卡独立裁剪规则' : '已恢复使用全局裁剪规则');
        };

        globalCb.onchange = async () => {
            if (globalCb.checked) {
                const ok = await confirmModal({
                    title: '确认开启全局自动滑动裁剪？',
                    messageHtml: '所有跟随全局的角色卡超过设定楼层后，都会自动执行不可逆裁剪。建议优先使用「本卡开启」。',
                    confirmText: '仍要开启全局',
                    danger: true,
                });
                if (!ok) {
                    globalCb.checked = false;
                    return;
                }
            }
            settings.autoTrimGlobalEnabled = globalCb.checked;
            saveSettings();
            onStateChanged?.();
            renderAutoTab();
        };

        refreshAutoStatus();
    }

    let activePreviewFlush = null;

    tabManual.onclick = () => {
        if (tabManual.classList.contains('active')) return;
        tabManual.classList.add('active');
        tabAuto.classList.remove('active');
        renderManualTab();
    };

    tabAuto.onclick = () => {
        if (tabAuto.classList.contains('active')) return;
        activePreviewFlush?.();
        activePreviewFlush = null;
        tabAuto.classList.add('active');
        tabManual.classList.remove('active');
        renderAutoTab();
    };

    renderManualTab();
    return () => { activePreviewFlush?.(); };
}

export function openCurrentChatSlimmerModal({ onStateChanged } = {}) {
    let cleanup = null;
    const { body, footer, close, setTitle } = openModal({
        id: 'sts-modal-chat-slim',
        title: '<i class="fa-solid fa-scissors"></i><span>会话瘦身</span>',
        size: 'wide',
        onClose: () => { try { cleanup?.(); } catch {} },
    });
    cleanup = renderCurrentChatSlimmerView(body, footer, {
        onClose: close,
        onStateChanged,
        setModalTitle: setTitle,
    });
}
