/**
 * 会话瘦身核心引擎 (Chat Slimmer Engine)
 * - Token 级安全解析器（跳过代码块、检测未闭合标签与注释、防空正文保护）
 * - 自动扫描发现会话中的 <xxx> 标签生成快捷胶囊
 * - 支持清理 swipes 未选中版本、extra.reasoning 隐藏原生思维链及插件残留字段
 * - 支持当前会话即时真删、跨角色后台历史旧档直剪、以及满 K 楼 (100+n) 滑动窗口自动真删
 */

import {
    apiPost,
    bumpArchiveCacheEpoch,
    byteLength,
    escapeHtml,
    formatBytes,
    getActiveChatTarget,
    getSTContext,
    isGenerating,
    notify,
} from '../core/context.js';
import {
    DEFAULT_TRIM_OPTIONS,
    getEffectiveChatSlimConfig,
    getSettings,
    saveSettings,
    updateCharacterSlimProfile,
} from '../core/settings.js';
import { confirmModal, openModal } from '../core/ui-modal.js';

// 内置常见冗余标签库（全部小写匹配）
export const BUILTIN_STORY_TAGS = new Map([
    // 思维链与规划
    ['think', 'thinking'],
    ['thinking', 'thinking'],
    ['think_nya', 'thinking'],
    ['thought', 'thinking'],
    ['wave_plan', 'thinking'],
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
    ['wave_options', 'other'],
    ['lin_options', 'other'],
    ['选项', 'other'],
    ['theater', 'other'],
    ['mini_theater', 'other'],
    ['小剧场', 'other'],
    ['wave_parallel', 'other'],
    ['wave_comment', 'other'],
    ['comment', 'other'],
    ['background', 'other'],
    ['bbi_image', 'other'],
    ['image', 'other'],
]);

export const EXTRA_CLEANABLE_ITEMS = [
    { id: 'provider_replay', label: '供应商回放报文', keys: ['provider_replay'] },
    { id: 'vertex_paygo_cost', label: 'Vertex 费用明细', keys: ['vertex_paygo_cost'] },
    { id: 'reasoning_signature', label: '思维链签名', keys: ['reasoning_signature'] },
    { id: 'starmap_illust', label: '星图插画记录', keys: ['starmap_illust'] },
    { id: 'bbiImage', label: '绘图记录数据', keys: ['bbiImage'] },
    { id: 'gouhua_snapshot', label: '勾画快照数据', keys: ['gouhua_snapshot'] },
    { id: 'native_parts', label: '原生附件报文', keys: ['native', 'native_parts'] },
    { id: 'qrf_plot', label: '剧情任务残留', keys: ['qrf_plot', 'qrf_plot_tasks'], topLevel: true },
];

const REASONING_EXTRA_KEYS = ['reasoning', 'reasoning_duration', 'reasoning_type'];
const XML_TAG_SOURCE = /<\/?[\p{L}\p{N}_][\p{L}\p{N}_.:-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?\s*>/u.source;

// 匹配超过约 768 字节的内嵌图片/音频/视频 Data URI（避开 1x1 透明占位小图标；严格限定合法 Base64 段与末尾 = 填充，不吞空格/HTML 属性/后续段落）
const BASE64_BODY_SOURCE = '(?:[A-Za-z0-9+/]{4,}\\r?\\n)*[A-Za-z0-9+/]{2,}={0,2}';
const DATA_URI_IMAGE_RE = new RegExp(`data:image\\/(png|jpe?g|webp|gif|bmp|avif);base64,(${BASE64_BODY_SOURCE})`, 'gi');
const DATA_URI_ANY_MEDIA_RE = new RegExp(`data:(?:image|audio|video)\\/[a-z0-9.+-]+;base64,${BASE64_BODY_SOURCE}`, 'gi');

function normalizeUploadImageFormat(rawFmt) {
    const lower = String(rawFmt || '').toLowerCase();
    if (lower === 'jpeg') return 'jpg';
    return lower;
}

/**
 * 在规划阶段对单楼消息中的巨型 Base64 内嵌媒体进行同步标记或剥离：
 * - mode === 'strip'：直接剥离内嵌 Base64 Data URI（保留普通外链/本地路径）
 * - mode === 'externalize'：生成占位上传任务，实际提交落盘前调用 /api/images/upload 无损转存为本地图片文件！
 */
function planMessageInlineMedia(nextMsg, mode, pendingUploads, floorIdx) {
    if (mode !== 'externalize' && mode !== 'strip') return false;
    let changed = false;

    const processDataUriString = (str, allowExternalize = true) => {
        if (typeof str !== 'string' || !str.includes('base64,')) return str;
        if (mode === 'strip' || !allowExternalize) {
            DATA_URI_ANY_MEDIA_RE.lastIndex = 0;
            const stripped = str.replace(DATA_URI_ANY_MEDIA_RE, full => (full.length >= 1060 ? '' : full));
            if (stripped === str) return str;
            changed = true;
            return stripped;
        }

        // externalize 模式：把 data:image/...;base64,... 提取为上传令牌，提交时替换为真实 /user/images/... 路径
        DATA_URI_IMAGE_RE.lastIndex = 0;
        return str.replace(DATA_URI_IMAGE_RE, (full, rawFmt, b64Body) => {
            const cleanB64 = b64Body.replace(/\s+/g, '');
            if (cleanB64.length < 1024) return full;
            const token = `__STS_IMG_UPLOAD_${floorIdx}_${pendingUploads.length}__`;
            pendingUploads.push({
                token,
                format: normalizeUploadImageFormat(rawFmt),
                base64: cleanB64,
                originalDataUri: full,
            });
            changed = true;
            return token;
        });
    };

    // 1. 正文 mes（例如 Markdown ![](data:image/...) 或 HTML <img src="data:image/...">）
    if (typeof nextMsg.mes === 'string' && nextMsg.mes.includes('base64,')) {
        const nextMes = processDataUriString(nextMsg.mes, true);
        if (nextMes !== nextMsg.mes) nextMsg.mes = nextMes;
    }

    // 2. swipes 数组内的重生成正文
    if (Array.isArray(nextMsg.swipes)) {
        let swChanged = false;
        const nextSw = nextMsg.swipes.map((sw) => {
            if (typeof sw !== 'string' || !sw.includes('base64,')) return sw;
            const out = processDataUriString(sw, true);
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
    const cleanFolder = String(charName || 'slimmer').replace(/^👥\s*/, '').trim() || 'slimmer';
    let uploadedCount = 0;
    let failedCount = 0;

    for (const edit of edits) {
        if (!Array.isArray(edit.pendingUploads) || !edit.pendingUploads.length) continue;
        for (const task of edit.pendingUploads) {
            try {
                const res = await apiPost('/api/images/upload', {
                    image: task.base64,
                    format: task.format,
                    ch_name: cleanFolder,
                    filename: `slim_f${edit.floor}_${Date.now()}_${uploadedCount}`,
                });
                if (typeof res?.path === 'string' && res.path) {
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

export function hasVisibleStoryText(text) {
    return Boolean(
        String(text || '')
            .replace(/<!--[\s\S]*?-->|<!––[\s\S]*?––>|<[^>]*>/g, '')
            .trim(),
    );
}

function applyCutRanges(text, ranges) {
    if (!ranges.length) return text;
    const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [];
    for (const r of sorted) {
        if (r.start >= r.end) continue;
        const prev = merged.at(-1);
        if (prev && r.start <= prev.end) {
            prev.end = Math.max(prev.end, r.end);
        } else {
            merged.push({ start: r.start, end: r.end });
        }
    }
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

/**
 * 自动扫描一组消息文本中出现的成对/自闭合 XML 标签
 */
export function discoverXmlTagsInMessages(messages, { startFloor = 0, endFloor = messages.length - 1, includeUser = true, includeAi = true } = {}) {
    const discovered = new Map();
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
        for (const tok of tokenizeStory(text, XML_TAG_SOURCE)) {
            if (tok.unclosedComment) {
                broken = true;
                break;
            }
            if (!tok.custom) continue;
            const parsed = parseXmlTagToken(tok.custom);
            if (!parsed) continue;
            if (parsed.isSelfClosing) {
                localFound.set(`${parsed.name}/`, { name: parsed.name, start: `<${parsed.name}/>`, end: `<${parsed.name}/>`, single: true });
            } else if (!parsed.isClose) {
                stack.push(parsed.name);
            } else {
                // 自栈顶向下寻找同名起始标签：中间未闭合的 <br>/<img> 等 HTML 空元素直接丢弃，
                // 找不到同名起始标签的游离闭合标签忽略，避免错误弹栈导致外层成对标签漏检
                const openIdx = stack.lastIndexOf(parsed.name);
                if (openIdx < 0) continue;
                stack.length = openIdx;
                localFound.set(parsed.name, { name: parsed.name, start: `<${parsed.name}>`, end: `</${parsed.name}>`, single: false });
            }
        }
        if (!broken) {
            for (const [k, v] of localFound) discovered.set(k, v);
        }
    }
    return discovered;
}

/**
 * 对单条消息正文执行安全裁剪（纯函数，可用于预览、真删、或 TXT 导出清洗）
 * @returns {{ text: string, changed: boolean, skipped: boolean, reason?: string }}
 */
export function trimSingleMessageText(rawText, { useBuiltInTags = true, stripComments = true, tagRules = [] } = {}) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        return { text: rawText, changed: false, skipped: false };
    }

    const activeRules = (Array.isArray(tagRules) ? tagRules : []).filter(
        r => r && r.enabled !== false && String(r.start || '').trim() && String(r.end || '').trim(),
    );

    // 收集自定义起止标记对
    const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ruleMarkers = new Map();
    const xmlRuleMap = new Map(); // tagNameLower -> rule

    for (const r of activeRules) {
        const start = r.start.trim();
        const end = r.end.trim();
        const parsedStart = parseXmlTagToken(start);
        const parsedEnd = parseXmlTagToken(end);
        if (parsedStart && start === `<${parsedStart.name}>` && end === `</${parsedStart.name}>`) {
            xmlRuleMap.set(parsedStart.name.toLowerCase(), r);
        } else if (parsedStart?.isSelfClosing && start === end) {
            xmlRuleMap.set(`${parsedStart.name.toLowerCase()}/`, { ...r, single: true });
        } else if (
            parsedStart && !parsedStart.isClose && !parsedStart.isSelfClosing
            && parsedEnd?.isClose && !parsedEnd.isSelfClosing
            && parsedStart.name.toLowerCase() === parsedEnd.name.toLowerCase()
            && end === `</${parsedEnd.name}>`
        ) {
            // 带属性的 HTML/XML 起始标签（如 <div class="status"> ... </div>）：起始按精确字面量入栈，闭合交由同名 XML 标签深度追踪
            ruleMarkers.set(start, {
                rule: r,
                isEnd: false,
                single: false,
                xmlCloseTag: parsedStart.name.toLowerCase(),
            });
        } else {
            ruleMarkers.set(start, { rule: r, isEnd: false, single: start === end });
            if (start !== end) {
                ruleMarkers.set(end, { rule: r, isEnd: true, single: false });
            }
        }
    }

    const literalPatterns = [...ruleMarkers.keys()]
        .sort((a, b) => b.length - a.length)
        .map(escapeRe);
    const tokenPattern = [...literalPatterns, XML_TAG_SOURCE].filter(Boolean).join('|');

    const stack = [];
    const matchedBlocks = [];
    const commentRanges = [];

    for (const tok of tokenizeStory(rawText, tokenPattern)) {
        if (tok.unclosedComment) {
            return { text: rawText, changed: false, skipped: true, reason: '包含未闭合的注释标记' };
        }
        if (tok.comment) {
            // 词法器已自动跳过代码块内的注释，此处只收集正文中的完整注释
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

        // 优先匹配非标准字面量自定义标记
        const lit = ruleMarkers.get(tok.custom);
        if (lit) {
            if (lit.single) {
                matchedBlocks.push({ key: tok.custom, mode: lit.rule.mode || 'remove', start: tok.start, innerStart: tok.start, innerEnd: tok.end, end: tok.end, single: true });
                continue;
            }
            const top = stack.at(-1);
            if (!lit.isEnd) {
                // 起始标记一律入栈（允许同一规则自身嵌套），不再把重复出现的起始标记误当作结束标记
                stack.push({
                    key: lit.rule.start,
                    rule: lit.rule,
                    mode: lit.rule.mode || 'remove',
                    xmlCloseTag: lit.xmlCloseTag || '',
                    innerDepth: 0,
                    start: tok.start,
                    innerStart: tok.end,
                });
            } else {
                if (top?.rule !== lit.rule) {
                    return { text: rawText, changed: false, skipped: true, reason: `自定义标记 ${lit.rule.start} 未成对闭合` };
                }
                stack.pop();
                matchedBlocks.push({ ...top, innerEnd: tok.start, end: tok.end });
            }
            continue;
        }

        // XML 标准标签匹配（支持带属性的起始标签 <think attr="1">）
        const xml = parseXmlTagToken(tok.custom);
        if (!xml) continue;
        const lowerName = xml.name.toLowerCase();

        if (xml.isSelfClosing) {
            const selfRule = xmlRuleMap.get(`${lowerName}/`);
            if (selfRule && (selfRule.mode || 'remove') === 'remove') {
                matchedBlocks.push({ key: lowerName, mode: 'remove', start: tok.start, innerStart: tok.start, innerEnd: tok.end, end: tok.end, single: true });
            }
            continue;
        }

        // 若栈顶正在等待带属性 HTML/XML 规则的闭合标签（如 <div class="status"> 等待对应的 </div>），按嵌套深度精确配对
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
            // 普通无关标签不入裁剪栈，避免误判非裁剪类的普通 HTML 标签
            continue;
        }

        const mode = customXmlRule ? (customXmlRule.mode || 'remove') : 'remove';
        if (!xml.isClose) {
            stack.push({ key: lowerName, mode, start: tok.start, innerStart: tok.end });
        } else {
            // 闭合标签必须与栈顶同名，否则视为边界交错，整楼安全跳过
            const top = stack.at(-1);
            if (!top || top.key !== lowerName) {
                return { text: rawText, changed: false, skipped: true, reason: `标签 <${xml.name}> 边界未闭合或嵌套交错` };
            }
            stack.pop();
            matchedBlocks.push({ ...top, innerEnd: tok.start, end: tok.end });
        }
    }

    if (stack.length > 0) {
        const k = stack[0].key;
        const label = /^[<\[]/.test(k) ? k : `<${k}>`;
        return { text: rawText, changed: false, skipped: true, reason: `标记 ${label} 缺少结束标签` };
    }

    // 计算保留保护区 (keep / unwrap)
    const protectedSpans = matchedBlocks.filter(b => b.mode === 'keep' || b.mode === 'unwrap');
    const overlaps = (a, b) => a.start < b.end && b.start < a.end;

    const cutRanges = [];
    for (const blk of matchedBlocks) {
        if (blk.mode === 'remove') {
            // 与受保护块存在重叠（包含或被包含）时，不跨越保护区硬切
            const touchesProtected = protectedSpans.some(p => p !== blk && overlaps(p, blk));
            if (!touchesProtected) {
                cutRanges.push({ start: blk.start, end: blk.end });
            }
        } else if (blk.mode === 'unwrap' && !blk.single) {
            cutRanges.push({ start: blk.start, end: blk.innerStart });
            cutRanges.push({ start: blk.innerEnd, end: blk.end });
        }
    }
    // 注释与标签区间合并一次性裁剪（代码块内的注释示例原样保留，不再因代码块里的未闭合注释误跳过整楼）
    cutRanges.push(...commentRanges);

    const nextText = cutRanges.length ? applyCutRanges(rawText, cutRanges) : rawText;

    // 防误吞保护：原本有可见文字，但裁剪后正文完全变空，则拒绝裁剪该楼！
    if (nextText !== rawText && !hasVisibleStoryText(nextText) && hasVisibleStoryText(rawText)) {
        return { text: rawText, changed: false, skipped: true, reason: '裁剪后将无剩余正文，已自动保护跳过' };
    }

    return {
        text: nextText,
        changed: nextText !== rawText,
        skipped: false,
    };
}

/**
 * 解析用户输入的楼层范围字符串（例如 "0-50, 80-120"），返回闭区间数组
 */
export function parseFloorRanges(rangeStr, maxLength) {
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
        if (b >= maxLength) {
            throw new Error(`楼层范围 ${a}-${b} 超出当前会话总楼层 (0 ~ ${maxLength - 1})`);
        }
        spans.push([a, b]);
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
 * @param {Object} [options.trimOptions]
 * @param {Array} [options.tagRules]
 */
export function planChatMessagesTrim(messages, {
    scope = 'all',
    rangeText = '',
    protectRecentFloors = 0,
    trimOptions = DEFAULT_TRIM_OPTIONS,
    tagRules = [],
} = {}) {
    const opts = { ...DEFAULT_TRIM_OPTIONS, ...trimOptions };
    const totalLen = Array.isArray(messages) ? messages.length : 0;
    const protect = Math.max(0, Number(protectRecentFloors) || 0);
    const maxAllowedFloor = totalLen - protect - 1;

    if (totalLen === 0 || maxAllowedFloor < 0) {
        return { edits: [], changedFloors: 0, savedBytes: 0, skippedReport: [] };
    }

    const spans = scope === 'custom'
        ? parseFloorRanges(rangeText, totalLen)
        : [[0, maxAllowedFloor]];

    // 汇总需要清理的 extra / topLevel 字段名
    const cleanKeySet = new Set(opts.extraCleanKeys || []);
    const extraKeysToRemove = [];
    const topKeysToRemove = [];
    for (const item of EXTRA_CLEANABLE_ITEMS) {
        if (cleanKeySet.has(item.id) || item.keys.some(k => cleanKeySet.has(k))) {
            extraKeysToRemove.push(...item.keys);
            if (item.topLevel) topKeysToRemove.push(...item.keys);
        }
    }
    if (opts.stripReasoningExtra) {
        extraKeysToRemove.push(...REASONING_EXTRA_KEYS);
    }

    const edits = [];
    const skippedReport = [];
    let savedBytes = 0;
    let lastVisited = -1;

    for (const [lo, hi] of spans) {
        const end = Math.min(hi, maxAllowedFloor);
        for (let idx = Math.max(lastVisited + 1, lo); idx <= end; idx++) {
            lastVisited = idx;
            const msg = messages[idx];
            if (!msg || typeof msg !== 'object') continue;

            // 保护含有数据库隔离状态快照的特殊楼层不删 swipes
            const hasDbGuard = Object.prototype.hasOwnProperty.call(msg, 'TavernDB_ACU_IsolatedData') ||
                Object.prototype.hasOwnProperty.call(msg, 'TavernDB_ACU_NativeSwipeState');

            const nextMsg = { ...msg };
            let floorChanged = false;

            // 1. 顶层残留键清理
            for (const tk of topKeysToRemove) {
                if (Object.prototype.hasOwnProperty.call(nextMsg, tk)) {
                    delete nextMsg[tk];
                    floorChanged = true;
                }
            }

            // 2. extra 字段清理
            const stripExtraObj = (ext) => {
                if (!ext || typeof ext !== 'object' || Array.isArray(ext)) return ext;
                let copied = null;
                for (const ek of extraKeysToRemove) {
                    if (Object.prototype.hasOwnProperty.call(ext, ek)) {
                        if (!copied) copied = { ...ext };
                        delete copied[ek];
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
            let activeSwipeIdx = hasSwipes
                ? (Number.isInteger(nextMsg.swipe_id) && nextMsg.swipe_id >= 0 && nextMsg.swipe_id < nextMsg.swipes.length ? nextMsg.swipe_id : 0)
                : 0;

            if (opts.swipesMode === 'delete' && hasSwipes && nextMsg.swipes.length > 1) {
                if (hasDbGuard) {
                    skippedReport.push({ floor: idx, reason: '存在数据库状态保护字段，已跳过删除重roll版本' });
                } else {
                    // mes 才是酒馆实际显示的当前版本正文，优先以其为准
                    const activeText = typeof nextMsg.mes === 'string' ? nextMsg.mes : nextMsg.swipes[activeSwipeIdx];
                    nextMsg.swipes = [activeText];
                    nextMsg.swipe_id = 0;
                    if (Array.isArray(nextMsg.swipe_info)) {
                        // swipe_info 必须与 swipes 等长对齐，缺失对应项时置空，避免残留多余条目
                        nextMsg.swipe_info = activeSwipeIdx < nextMsg.swipe_info.length ? [nextMsg.swipe_info[activeSwipeIdx]] : [];
                    }
                    activeSwipeIdx = 0;
                    floorChanged = true;
                }
            }

            // 清理 swipe_info 中的 extra
            if (Array.isArray(nextMsg.swipe_info) && extraKeysToRemove.length > 0) {
                let swipeInfoChanged = false;
                const nextInfo = nextMsg.swipe_info.map((info, sIdx) => {
                    if (opts.swipesMode === 'keep' && sIdx !== activeSwipeIdx) {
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
            const isUserMsg = nextMsg.is_user === true;
            const isAiMsg = nextMsg.is_user === false && (nextMsg.is_system !== true || Boolean(nextMsg.extra?.api) || Array.isArray(nextMsg.swipes));
            const shouldTrimText = (isAiMsg && opts.trimAiText) || (isUserMsg && opts.trimUserText);

            if (shouldTrimText && typeof nextMsg.mes === 'string' && nextMsg.mes.trim()) {
                // 若存在独立 display_text 覆盖显示，跳过以免显示错位
                if (typeof nextMsg.extra?.display_text === 'string' && nextMsg.extra.display_text.trim()) {
                    skippedReport.push({ floor: idx, reason: '存在独立 display_text，跳过正文修剪' });
                } else {
                    const ruleArg = {
                        useBuiltInTags: opts.useBuiltInTags,
                        stripComments: opts.stripComments,
                        tagRules,
                    };
                    const mainTrim = trimSingleMessageText(nextMsg.mes, ruleArg);
                    if (mainTrim.skipped) {
                        skippedReport.push({ floor: idx, reason: mainTrim.reason || '标签边界异常' });
                    } else if (mainTrim.changed) {
                        nextMsg.mes = mainTrim.text;
                        floorChanged = true;
                    }

                    if (Array.isArray(nextMsg.swipes) && nextMsg.swipes.length > 0) {
                        const currentActive = activeSwipeIdx;
                        let swipesUpdated = false;
                        const nextSwipes = nextMsg.swipes.map((swText, sIdx) => {
                            if (sIdx === currentActive) {
                                if (swText !== nextMsg.mes && !mainTrim.skipped) {
                                    swipesUpdated = true;
                                    return nextMsg.mes;
                                }
                                return swText;
                            }
                            if (opts.swipesMode !== 'sync' || typeof swText !== 'string') return swText;
                            const subRes = trimSingleMessageText(swText, ruleArg);
                            if (!subRes.skipped && subRes.changed) {
                                swipesUpdated = true;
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
            if (opts.inlineMediaMode && opts.inlineMediaMode !== 'keep') {
                if (planMessageInlineMedia(nextMsg, opts.inlineMediaMode, pendingUploads, idx)) {
                    floorChanged = true;
                }
            }

            if (floorChanged) {
                const beforeBytes = byteLength(JSON.stringify(msg));
                const afterBytes = byteLength(JSON.stringify(nextMsg));
                const delta = Math.max(0, beforeBytes - afterBytes);
                savedBytes += delta;
                edits.push({
                    floor: idx,
                    isUser: isUserMsg,
                    beforeMes: msg.mes,
                    afterMes: nextMsg.mes,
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
    Object.assign(targetMsg, nextMsg);
}

/**
 * 将裁剪计划直接原地应用到当前打开的会话内存中并调用 saveChat() 落盘（无备份真删）
 */
export async function commitTrimToActiveChat(plan) {
    if (isGenerating()) {
        throw new Error('酒馆正在生成回复，请等待回复结束后再执行裁剪');
    }
    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.chat) || typeof ctx.saveChat !== 'function') {
        throw new Error('无法访问当前会话保存接口');
    }
    if (!plan?.edits?.length) return 0;

    // 落盘前先整体校验：预览生成后若会话已切换、被自动裁剪或楼层被编辑，拒绝用过期计划覆盖
    for (const edit of plan.edits) {
        const targetMsg = ctx.chat[edit.floor];
        const stale = !targetMsg ||
            (edit.sourceMsg && targetMsg !== edit.sourceMsg) ||
            targetMsg.mes !== edit.beforeMes;
        if (stale) {
            throw new Error(`第 ${edit.floor} 楼内容已发生变化（会话可能已切换或被修改），请重新生成预览后再裁剪`);
        }
    }

    const activeTarget = getActiveChatTarget();
    await materializePendingMediaUploads(plan, activeTarget?.charName || ctx.name2 || '');
    if (!plan.edits.length) return 0;

    for (const edit of plan.edits) {
        applyEditInPlace(ctx.chat[edit.floor], edit.nextMsg);
    }

    await ctx.saveChat();
    bumpArchiveCacheEpoch();
    if (typeof ctx.reloadCurrentChat === 'function') {
        try {
            await ctx.reloadCurrentChat();
        } catch {
            // 若重载不可用，内存与磁盘已完成同步
        }
    }
    return plan.edits.length;
}

/**
 * 判断目标存档是否恰好就是当前前台打开的活跃会话
 */
function isActiveChatTarget(targetInfo, cleanFile) {
    const active = getActiveChatTarget();
    if (!active || active.chatId !== cleanFile || active.isGroup !== Boolean(targetInfo.isGroup)) return false;
    if (active.isGroup) {
        return !targetInfo.groupId || active.groupId === targetInfo.groupId;
    }
    return active.avatar === targetInfo.avatar;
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
export async function trimSavedChatFile(targetInfo, trimPlanOptions) {
    if (isGenerating()) {
        throw new Error('酒馆正在流式生成中，请稍后再执行清理');
    }
    const cleanTarget = String(targetInfo?.chatId || '').replace(/\.jsonl$/i, '');
    const ctx = getSTContext();
    if (isActiveChatTarget(targetInfo, cleanTarget) && Array.isArray(ctx?.chat) && typeof ctx.saveChat === 'function') {
        const totalFloors = ctx.chat.length;
        const plan = planChatMessagesTrim(ctx.chat, trimPlanOptions);
        if (plan.changedFloors) {
            await commitTrimToActiveChat(plan);
        }
        return { changedFloors: plan.changedFloors, savedBytes: plan.savedBytes, totalFloors };
    }

    const { header, messages, cleanFile } = await fetchSavedChatData(targetInfo);
    const plan = planChatMessagesTrim(messages, trimPlanOptions);
    if (!plan.changedFloors) {
        return { changedFloors: 0, savedBytes: 0, totalFloors: messages.length };
    }

    await materializePendingMediaUploads(plan, targetInfo.charName || '');
    if (!plan.edits.length) {
        return { changedFloors: 0, savedBytes: 0, totalFloors: messages.length };
    }

    const updatedMessages = messages.slice();
    for (const edit of plan.edits) {
        updatedMessages[edit.floor] = edit.nextMsg;
    }
    const payloadChat = header ? [header, ...updatedMessages] : updatedMessages;

    if (targetInfo.isGroup) {
        await apiPost('/api/chats/group/save', {
            id: cleanFile,
            chat: payloadChat,
            force: true,
        });
    } else {
        await apiPost('/api/chats/save', {
            ch_name: targetInfo.charName,
            file_name: cleanFile,
            chat: payloadChat,
            avatar_url: targetInfo.avatar,
            force: true,
        });
    }

    // 写盘期间用户可能切换到了该存档：若是当前活跃会话则重载，防止内存旧数据回写覆盖
    // 写盘已成功，重载失败只提示，不应让上层误报整个裁剪失败
    if (isActiveChatTarget(targetInfo, cleanFile)) {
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
    try {
        // 仅扫描滑出保护窗口的楼层 [0 .. total - eff.keepFloors - 1]
        const plan = planChatMessagesTrim(ctx.chat, {
            scope: 'all',
            protectRecentFloors: eff.keepFloors,
            trimOptions: eff.trimOptions,
            tagRules: eff.tagRules,
        });
        if (!plan.changedFloors) return;

        await materializePendingMediaUploads(plan, active.charName || '');
        if (!plan.edits.length) return;

        for (const edit of plan.edits) {
            const msg = ctx.chat[edit.floor];
            if (!msg) continue;
            applyEditInPlace(msg, edit.nextMsg);

            // 若该旧楼层在当前页面 DOM 已渲染，顺手触发酒馆单楼重绘以保持一致（未渲染楼层跳过，避免酒馆内部报错）
            if (typeof ctx.updateMessageBlock === 'function' && document.querySelector(`#chat .mes[mesid="${edit.floor}"]`)) {
                try { ctx.updateMessageBlock(edit.floor, msg); } catch {}
            }
        }
        await ctx.saveChat();
        bumpArchiveCacheEpoch();
        console.log(`[ST-Slimmer] 自动滑动裁剪完成：清理 ${plan.changedFloors} 楼，释放 ${formatBytes(plan.savedBytes)}`);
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

/**
 * 渲染通用标签规则与扫描配置子面板（供当前会话面板和总控台共用）
 */
export function renderTrimRuleConfigurator(container, { trimOptions, tagRules, messagesForScan = null, onChange }) {
    container.replaceChildren();

    // 已扫描出的标签胶囊状态刷新函数（规则或内置开关变化时统一重绘）
    const chipSyncers = [];
    // 文本输入框逐字触发预览重算开销较大，做轻量防抖
    let textChangeTimer = null;
    const debouncedTextChange = () => {
        clearTimeout(textChangeTimer);
        textChangeTimer = setTimeout(() => {
            for (const sync of chipSyncers) sync();
            onChange?.();
        }, 250);
    };

    const sec = document.createElement('div');
    sec.className = 'sts-card';
    sec.innerHTML = `<div class="sts-section-title">裁剪项勾选</div>`;

    const grid = document.createElement('div');
    grid.className = 'sts-check-grid';

    const addToggle = (label, key, hint = '') => {
        const lbl = document.createElement('label');
        lbl.className = 'sts-check-item';
        if (hint) lbl.title = hint;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(trimOptions[key]);
        cb.onchange = () => {
            trimOptions[key] = cb.checked;
            for (const sync of chipSyncers) sync();
            onChange?.();
        };
        const sp = document.createElement('span');
        sp.textContent = label;
        lbl.append(cb, sp);
        grid.appendChild(lbl);
    };

    addToggle('修剪 AI 回复正文标签', 'trimAiText');
    addToggle('修剪 User 消息正文标签', 'trimUserText');
    addToggle('启用内置标签规则 (<think>/<summy>/状态栏等)', 'useBuiltInTags');
    addToggle('彻底删除 <!-- 注释 -->', 'stripComments');
    addToggle('清理独立原生思维链 (extra.reasoning)', 'stripReasoningExtra');

    sec.appendChild(grid);

    // Swipes 处理模式
    const swipeRow = document.createElement('div');
    swipeRow.className = 'sts-row';
    swipeRow.style.marginTop = '8px';
    const swipeLabel = document.createElement('span');
    swipeLabel.textContent = '未选中的重生成版本 (Swipes)：';
    swipeLabel.style.fontSize = '13px';
    const swipeSelect = document.createElement('select');
    swipeSelect.className = 'sts-select';
    for (const [val, txt] of [
        ['keep', '保留不动'],
        ['sync', '同步修剪其他版本正文'],
        ['delete', '直接删除未选中废稿（大幅瘦身）'],
    ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = txt;
        if (trimOptions.swipesMode === val) opt.selected = true;
        swipeSelect.appendChild(opt);
    }
    swipeSelect.onchange = () => {
        trimOptions.swipesMode = swipeSelect.value;
        onChange?.();
    };
    swipeRow.append(swipeLabel, swipeSelect);
    sec.appendChild(swipeRow);

    // 内嵌 Base64 大图处理模式（外置落盘 vs 直接剥离）
    const mediaRow = document.createElement('div');
    mediaRow.className = 'sts-row';
    mediaRow.style.marginTop = '6px';
    const mediaLabel = document.createElement('span');
    mediaLabel.textContent = '内嵌 Base64 大图/媒体：';
    mediaLabel.style.fontSize = '13px';
    const mediaSelect = document.createElement('select');
    mediaSelect.className = 'sts-select';
    for (const [val, txt] of [
        ['keep', '保留不动'],
        ['externalize', '无损转存为本地图片文件（图片照常显示，存档缩小 99%）'],
        ['strip', '直接移除内嵌 Base64 数据'],
    ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = txt;
        if ((trimOptions.inlineMediaMode || 'keep') === val) opt.selected = true;
        mediaSelect.appendChild(opt);
    }
    mediaSelect.onchange = () => {
        trimOptions.inlineMediaMode = mediaSelect.value;
        onChange?.();
    };
    mediaRow.append(mediaLabel, mediaSelect);
    sec.appendChild(mediaRow);

    // Extra 附加垃圾折叠区
    const extraDetails = document.createElement('details');
    extraDetails.style.marginTop = '8px';
    const extraSummary = document.createElement('summary');
    extraSummary.className = 'sts-hint';
    extraSummary.style.cursor = 'pointer';
    extraSummary.textContent = '展开选择要一并清理的插件隐藏附加数据 (extra)';
    extraDetails.appendChild(extraSummary);

    const extraGrid = document.createElement('div');
    extraGrid.className = 'sts-check-grid';
    extraGrid.style.marginTop = '6px';
    const extraSet = new Set(trimOptions.extraCleanKeys || []);
    for (const item of EXTRA_CLEANABLE_ITEMS) {
        const lbl = document.createElement('label');
        lbl.className = 'sts-check-item';
        lbl.style.fontSize = '12.5px';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = extraSet.has(item.id) || item.keys.some(k => extraSet.has(k));
        cb.onchange = () => {
            if (cb.checked) {
                extraSet.add(item.id);
            } else {
                // 规划器同时识别条目 id 与字段名，取消勾选时需一并移除，否则仍会被清理
                extraSet.delete(item.id);
                for (const k of item.keys) extraSet.delete(k);
            }
            trimOptions.extraCleanKeys = [...extraSet];
            onChange?.();
        };
        const sp = document.createElement('span');
        sp.textContent = item.label;
        lbl.append(cb, sp);
        extraGrid.appendChild(lbl);
    }
    extraDetails.appendChild(extraGrid);
    sec.appendChild(extraDetails);
    container.appendChild(sec);

    // 标签扫描与自定义规则卡
    const tagCard = document.createElement('div');
    tagCard.className = 'sts-card';
    const tagHeader = document.createElement('div');
    tagHeader.className = 'sts-row';
    tagHeader.style.justifyContent = 'space-between';
    tagHeader.innerHTML = `<span class="sts-section-title" style="margin:0;">自定义标签裁剪规则</span>`;

    const btnGroup = document.createElement('div');
    btnGroup.className = 'sts-row';
    btnGroup.style.margin = '0';

    if (Array.isArray(messagesForScan) && messagesForScan.length > 0) {
        const scanBtn = document.createElement('button');
        scanBtn.type = 'button';
        scanBtn.className = 'sts-btn sts-btn-sm';
        scanBtn.textContent = '🔍 扫描当前聊天中的标签';
        btnGroup.appendChild(scanBtn);

        const chipsWrap = document.createElement('div');
        chipsWrap.className = 'sts-chips';

        scanBtn.onclick = () => {
            const found = discoverXmlTagsInMessages(messagesForScan, {
                startFloor: 0,
                endFloor: Math.min(messagesForScan.length - 1, 299),
            });
            chipsWrap.replaceChildren();
            chipSyncers.length = 0;
            if (!found.size) {
                const empty = document.createElement('span');
                empty.className = 'sts-hint';
                empty.textContent = '前 300 楼内未发现成对 XML 标签。';
                chipsWrap.appendChild(empty);
                return;
            }
            for (const [, info] of found) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'sts-chip';
                const isBuiltInTag = !info.single && BUILTIN_STORY_TAGS.has(info.name.toLowerCase());

                // 无自定义规则时的默认生效模式：内置标签为删除，其余为忽略
                const defaultMode = () => (isBuiltInTag && trimOptions.useBuiltInTags ? 'remove' : 'ignore');
                const findRuleIdx = () => tagRules.findIndex(r => sameRuleAsTag(r, info));
                const currentMode = () => {
                    const rule = tagRules[findRuleIdx()];
                    return rule && rule.enabled !== false ? (rule.mode || 'remove') : defaultMode();
                };

                const syncChipState = () => {
                    const mode = currentMode();
                    chip.setAttribute('data-mode', mode);
                    const prefix = mode === 'remove' ? '🗑️删 ' : mode === 'keep' ? '🛡️留 ' : mode === 'unwrap' ? '✂️去壳 ' : '';
                    chip.textContent = `${prefix}<${info.name}>`;
                    chip.title = info.single
                        ? '点击切换：整段删除 ↔ 忽略'
                        : '点击切换：整段删除 → 保留内容 → 去标签外壳留文字 → 忽略';
                };

                chip.onclick = () => {
                    const cycle = info.single ? ['remove', 'ignore'] : ['remove', 'keep', 'unwrap', 'ignore'];
                    const def = defaultMode();
                    // 内置标签在没有自定义规则时本身就会被删除，「忽略」状态无法表达，故从循环中剔除
                    const effCycle = def === 'remove' ? cycle.filter(m => m !== 'ignore') : cycle;
                    const curMode = currentMode();
                    const nextMode = effCycle[(effCycle.indexOf(curMode) + 1) % effCycle.length];
                    const idx = findRuleIdx();
                    if (nextMode === def) {
                        // 回到默认模式时直接移除自定义规则，避免产生冗余规则
                        if (idx >= 0) tagRules.splice(idx, 1);
                    } else if (idx >= 0) {
                        tagRules[idx].mode = nextMode;
                        tagRules[idx].enabled = true;
                    } else {
                        tagRules.push({ enabled: true, start: info.start, end: info.end, mode: nextMode });
                    }
                    renderRulesList();
                    onChange?.();
                };

                syncChipState();
                chipSyncers.push(syncChipState);
                chipsWrap.appendChild(chip);
            }
        };
        tagCard.append(tagHeader, chipsWrap);
    } else {
        tagCard.appendChild(tagHeader);
    }

    const addRuleBtn = document.createElement('button');
    addRuleBtn.type = 'button';
    addRuleBtn.className = 'sts-btn sts-btn-sm';
    addRuleBtn.textContent = '＋ 手动添加标记';
    btnGroup.appendChild(addRuleBtn);
    tagHeader.appendChild(btnGroup);

    const rulesListEl = document.createElement('div');
    tagCard.appendChild(rulesListEl);

    function renderRulesList() {
        rulesListEl.replaceChildren();
        // 规则增删改后同步刷新已扫描出的标签胶囊状态
        for (const sync of chipSyncers) sync();
        if (!tagRules.length) {
            const hint = document.createElement('div');
            hint.className = 'sts-hint';
            hint.style.marginTop = '4px';
            hint.textContent = '暂无额外自定义标记（内置规则已涵盖 <think>、<summy>、<status>、<options>、<小剧场> 等常见标签）。';
            rulesListEl.appendChild(hint);
            return;
        }
        tagRules.forEach((rule, rIdx) => {
            const row = document.createElement('div');
            row.className = 'sts-row';
            row.style.marginTop = '6px';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = rule.enabled !== false;
            cb.onchange = () => {
                rule.enabled = cb.checked;
                for (const sync of chipSyncers) sync();
                onChange?.();
            };

            const sIn = document.createElement('input');
            sIn.className = 'sts-input';
            sIn.placeholder = '起始如 <小剧场>';
            sIn.style.width = '130px';
            sIn.value = rule.start || '';
            sIn.oninput = () => { rule.start = sIn.value; debouncedTextChange(); };

            const eIn = document.createElement('input');
            eIn.className = 'sts-input';
            eIn.placeholder = '结束如 </小剧场>';
            eIn.style.width = '135px';
            eIn.value = rule.end || '';
            eIn.oninput = () => { rule.end = eIn.value; debouncedTextChange(); };

            const modeSel = document.createElement('select');
            modeSel.className = 'sts-select';
            for (const [mv, ml] of [
                ['remove', '整段删除(含标签)'],
                ['keep', '保护保留'],
                ['unwrap', '仅去标签留文字'],
            ]) {
                const o = document.createElement('option');
                o.value = mv;
                o.textContent = ml;
                if (rule.mode === mv) o.selected = true;
                modeSel.appendChild(o);
            }
            modeSel.onchange = () => {
                rule.mode = modeSel.value;
                for (const sync of chipSyncers) sync();
                onChange?.();
            };

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'sts-btn sts-btn-sm sts-btn-danger';
            delBtn.textContent = '移除';
            delBtn.onclick = () => {
                tagRules.splice(rIdx, 1);
                renderRulesList();
                onChange?.();
            };

            row.append(cb, sIn, eIn, modeSel, delBtn);
            rulesListEl.appendChild(row);
        });
    }

    addRuleBtn.onclick = () => {
        tagRules.push({ enabled: true, start: '', end: '', mode: 'remove' });
        renderRulesList();
    };

    renderRulesList();
    container.appendChild(tagCard);
}

/**
 * 快速递归估算消息对象的 UTF-8 字节体积，避免对含百万字重roll或 Base64 大图的楼层反复执行巨型 JSON.stringify 分配
 */
function estimateValueBytes(val, depth = 0) {
    if (val == null) return 4;
    const t = typeof val;
    if (t === 'string') return byteLength(val) + 2;
    if (t === 'number' || t === 'boolean') return 6;
    if (depth > 5) return 16;
    if (Array.isArray(val)) {
        let sum = 2;
        for (let i = 0; i < val.length; i++) sum += estimateValueBytes(val[i], depth + 1) + 1;
        return sum;
    }
    if (t === 'object') {
        let sum = 2;
        for (const k of Object.keys(val)) {
            sum += k.length + 3 + estimateValueBytes(val[k], depth + 1) + 1;
        }
        return sum;
    }
    return 8;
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
        const hasReasoning = Boolean(m.extra?.reasoning);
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

/**
 * 原地渲染「当前会话瘦身 & 单卡自动滑动裁剪」视图（支持总控台单窗口平滑切换）
 */
export function renderCurrentChatSlimmerView(body, footer, { onClose, onStateChanged } = {}) {
    const active = getActiveChatTarget();
    const ctx = getSTContext();
    body.replaceChildren();
    footer.replaceChildren();

    if (!active || !Array.isArray(ctx?.chat)) {
        body.innerHTML = `<div class="sts-view-stage"><div class="sts-empty">请先进入一个聊天会话，或切换到「📊 全馆存档」清理历史记录。</div></div>`;
        return;
    }

    const settings = getSettings();
    const eff = getEffectiveChatSlimConfig(active.profileKey);
    const workingTrimOptions = structuredClone(eff.trimOptions);
    const workingTagRules = structuredClone(eff.tagRules);

    let scopeMode = 'all';
    let protectFloors = settings.protectRecentFloorsManual ?? 1;
    let customRangeText = `0-${Math.max(0, ctx.chat.length - 2)}`;
    let currentPlan = null;

    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    const tabs = document.createElement('div');
    tabs.className = 'sts-tabs';
    const tabManual = document.createElement('button');
    tabManual.type = 'button';
    tabManual.className = 'sts-tab active';
    tabManual.textContent = `立即裁剪 (${active.charName} · ${ctx.chat.length} 楼)`;
    const tabAuto = document.createElement('button');
    tabAuto.type = 'button';
    tabAuto.className = 'sts-tab';
    const refreshAutoTabLabel = () => {
        const cur = getEffectiveChatSlimConfig(active.profileKey);
        tabAuto.textContent = `自动滑动裁剪 (100+n) ${cur.autoEnabled ? '🟢已开启' : '⚪默认关'}`;
    };
    refreshAutoTabLabel();
    tabs.append(tabManual, tabAuto);

    const contentWrap = document.createElement('div');
    stage.append(tabs, contentWrap);
    body.appendChild(stage);

    const footerStatus = document.createElement('span');
    footerStatus.style.cssText = 'font-size:13px;color:var(--sts-muted);';
    const footerActions = document.createElement('div');
    footerActions.className = 'sts-footer-actions';
    footer.append(footerStatus, footerActions);

    function persistWorkingRules() {
        if (eff.customRulesEnabled) {
            updateCharacterSlimProfile(active.profileKey, {
                trimOptions: structuredClone(workingTrimOptions),
                tagRules: structuredClone(workingTagRules),
            });
        } else {
            settings.trimOptions = structuredClone(workingTrimOptions);
            settings.tagRules = structuredClone(workingTagRules);
            saveSettings();
        }
    }

    // 切换「本卡独立规则 / 全局规则」后，从新的有效配置原地重载工作副本（保持对象引用，供各闭包继续使用）
    function reloadWorkingRulesFromEffective() {
        const fresh = getEffectiveChatSlimConfig(active.profileKey);
        for (const k of Object.keys(workingTrimOptions)) delete workingTrimOptions[k];
        Object.assign(workingTrimOptions, structuredClone(fresh.trimOptions));
        workingTagRules.splice(0, workingTagRules.length, ...structuredClone(fresh.tagRules));
    }

    function renderManualTab() {
        contentWrap.replaceChildren();
        footerActions.replaceChildren();

        const warn = document.createElement('div');
        warn.className = 'sts-alert sts-alert-warn';
        warn.innerHTML = '⚠️ <strong>裁剪模式</strong>：将直接从聊天记录中移除选中的冗余内容（不生成备份、不可恢复），仅保留干净正文。';
        contentWrap.appendChild(warn);

        // 范围设置卡片
        const rangeCard = document.createElement('div');
        rangeCard.className = 'sts-card';
        rangeCard.innerHTML = `<div class="sts-section-title">裁剪楼层范围（共 0 ~ ${Math.max(0, ctx.chat.length - 1)} 楼）</div>`;

        const rRow = document.createElement('div');
        rRow.className = 'sts-row';

        const scopeSel = document.createElement('select');
        scopeSel.className = 'sts-select';
        scopeSel.innerHTML = `<option value="all">全部历史楼层</option><option value="custom">自定义指定楼层区间</option>`;
        scopeSel.value = scopeMode;

        const rangeIn = document.createElement('input');
        rangeIn.type = 'text';
        rangeIn.className = 'sts-input';
        rangeIn.placeholder = '例如 0-50, 80-100';
        rangeIn.value = customRangeText;
        rangeIn.style.display = scopeMode === 'custom' ? '' : 'none';

        const protLbl = document.createElement('label');
        protLbl.className = 'sts-row';
        protLbl.style.marginLeft = 'auto';
        protLbl.innerHTML = `<span>保护末尾最近</span>`;
        const protIn = document.createElement('input');
        protIn.type = 'number';
        protIn.min = '0';
        protIn.className = 'sts-input';
        protIn.style.width = '72px';
        protIn.value = String(protectFloors);
        const protTail = document.createElement('span');
        protTail.textContent = '楼不剪 (填 0 则整档全剪)';
        protLbl.append(protIn, protTail);

        rRow.append(scopeSel, rangeIn, protLbl);
        rangeCard.appendChild(rRow);

        // 重灾巨无霸楼层占位容器：延后到弹窗首帧绘制完成后再扫描挂载，避免百/千楼长对话点击瞬间卡顿
        const heavyHolder = document.createElement('div');
        rangeCard.appendChild(heavyHolder);

        const mountHeavyFloors = () => {
            if (!heavyHolder.isConnected) return;
            const heavyFloors = findHeaviestChatFloors(ctx.chat, 8);
            if (!heavyFloors.length) return;
            const heavyFold = document.createElement('details');
            heavyFold.style.marginTop = '8px';
            heavyFold.innerHTML = `<summary class="sts-hint" style="cursor:pointer;">🏋️ 查看占用体积最高的重灾楼层 Top ${heavyFloors.length}（支持一键跳转查看或单独指定裁剪）</summary>`;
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
                        <span>#${hf.floor} 楼 · ${escapeHtml(hf.sender)}</span>
                        <span class="sts-badge sts-badge-warn">${formatBytes(hf.totalBytes)}</span>
                        ${hf.swipeCount > 1 ? `<span class="sts-badge">${hf.swipeCount} 个重roll</span>` : ''}
                        ${hf.hasReasoning ? `<span class="sts-badge">含原生思考</span>` : ''}
                    </div>
                    <div class="sts-list-sub">${escapeHtml(hf.snippet || '(无可见正文)')}</div>
                `;
                const pickOneBtn = document.createElement('button');
                pickOneBtn.type = 'button';
                pickOneBtn.className = 'sts-btn sts-btn-sm';
                pickOneBtn.textContent = '仅选此楼';
                pickOneBtn.onclick = () => {
                    scopeMode = 'custom';
                    customRangeText = String(hf.floor);
                    protectFloors = 0;
                    scopeSel.value = 'custom';
                    rangeIn.value = customRangeText;
                    rangeIn.style.display = '';
                    protIn.value = '0';
                    recomputePreview(false);
                };
                const jumpBtn = document.createElement('button');
                jumpBtn.type = 'button';
                jumpBtn.className = 'sts-btn sts-btn-sm';
                jumpBtn.textContent = '📍 跳转';
                jumpBtn.onclick = () => {
                    if (jumpToChatFloorAndHighlight(hf.floor)) {
                        onClose?.();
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

        const previewBox = document.createElement('div');
        previewBox.className = 'sts-card';
        previewBox.innerHTML = `<div class="sts-hint" style="font-size:13px;">正在分析当前会话可释放空间…</div>`;
        contentWrap.appendChild(previewBox);

        // 执行按钮需在预览计算前创建，避免 recomputePreview 引用尚未初始化的常量
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'sts-btn';
        closeBtn.textContent = '关闭';
        closeBtn.onclick = () => onClose?.();

        const execBtn = document.createElement('button');
        execBtn.type = 'button';
        execBtn.className = 'sts-btn sts-btn-danger';
        const EXEC_LABEL = '✂️ 立即彻底裁剪（无备份）';
        execBtn.textContent = EXEC_LABEL;
        execBtn.disabled = true;
        footerStatus.textContent = '正在分析会话…';

        let previewTimer = null;
        const recomputePreview = (shouldPersist = true) => {
            clearTimeout(previewTimer);
            previewTimer = null;
            if (!previewBox.isConnected) return;
            if (shouldPersist) persistWorkingRules();
            try {
                currentPlan = planChatMessagesTrim(ctx.chat, {
                    scope: scopeMode,
                    rangeText: customRangeText,
                    protectRecentFloors: protectFloors,
                    trimOptions: workingTrimOptions,
                    tagRules: workingTagRules,
                });
                const skipped = currentPlan.skippedReport;
                // 安全跳过明细（最多列出 30 条，便于排查哪些楼层因边界异常未被裁剪）
                const skippedHtml = skipped.length ? `
                    <details style="margin-top:8px;">
                        <summary class="sts-hint" style="cursor:pointer;">查看安全跳过明细（${skipped.length} 条）</summary>
                        <div class="sts-list" style="margin-top:6px;max-height:150px;">
                            ${skipped.slice(0, 30).map(s => `<div class="sts-kv"><span>#${s.floor} 楼</span><span>${escapeHtml(s.reason)}</span></div>`).join('')}
                            ${skipped.length > 30 ? `<div class="sts-hint">… 其余 ${skipped.length - 30} 条省略</div>` : ''}
                        </div>
                    </details>` : '';
                if (!currentPlan.changedFloors) {
                    previewBox.innerHTML = `<div class="sts-hint" style="font-size:13px;">当前范围内没有检测到可裁剪的冗余内容。${skipped.length ? `（安全跳过 ${skipped.length} 楼）` : ''}</div>${skippedHtml}`;
                    footerStatus.textContent = '无可裁剪楼层';
                    execBtn.disabled = true;
                } else {
                    // 优先挑选正文确有变化的楼层作为差异示例（仅清理 extra/swipes 的楼层正文前后相同，示例无意义）
                    const sample = currentPlan.edits.find(e => e.beforeMes !== e.afterMes) || currentPlan.edits[0];
                    const clip = s => String(s || '').length > 260 ? String(s || '').slice(0, 260) + '…' : String(s || '');
                    previewBox.innerHTML = `
                        <div style="font-weight:600;color:var(--sts-good);">
                            预计清理 ${currentPlan.changedFloors} 个楼层 · 释放体积约 ${formatBytes(currentPlan.savedBytes)}
                            ${skipped.length ? `<span class="sts-badge sts-badge-warn" style="margin-left:6px;">安全保护跳过 ${skipped.length} 楼</span>` : ''}
                        </div>
                        <details style="margin-top:8px;">
                            <summary class="sts-hint" style="cursor:pointer;">查看示例差异（第 ${sample.floor} 楼）</summary>
                            <div class="sts-diff-grid">
                                <div><small style="color:var(--sts-danger);">裁剪前</small><pre class="sts-pre">${escapeHtml(clip(sample.beforeMes))}</pre></div>
                                <div><small style="color:var(--sts-good);">裁剪后</small><pre class="sts-pre">${escapeHtml(clip(sample.afterMes))}</pre></div>
                            </div>
                        </details>
                        ${skippedHtml}
                    `;
                    footerStatus.textContent = `命中 ${currentPlan.changedFloors} 楼 · 预计瘦身 ${formatBytes(currentPlan.savedBytes)}`;
                    execBtn.disabled = false;
                }
            } catch (err) {
                currentPlan = null;
                previewBox.innerHTML = `<div style="color:var(--sts-danger);font-size:13px;">${escapeHtml(err.message)}</div>`;
                footerStatus.textContent = err.message;
                execBtn.disabled = true;
            }
        };
        // 文本输入逐字重算整档计划开销较大，做轻量防抖
        const schedulePreview = () => {
            clearTimeout(previewTimer);
            previewTimer = setTimeout(recomputePreview, 250);
        };

        scopeSel.onchange = () => {
            scopeMode = scopeSel.value;
            rangeIn.style.display = scopeMode === 'custom' ? '' : 'none';
            recomputePreview();
        };
        rangeIn.oninput = () => {
            customRangeText = rangeIn.value;
            schedulePreview();
        };
        protIn.oninput = () => {
            protectFloors = Math.max(0, parseInt(protIn.value, 10) || 0);
            settings.protectRecentFloorsManual = protectFloors;
            saveSettings();
            schedulePreview();
        };

        renderTrimRuleConfigurator(ruleHolder, {
            trimOptions: workingTrimOptions,
            tagRules: workingTagRules,
            messagesForScan: ctx.chat,
            onChange: recomputePreview,
        });

        execBtn.onclick = async () => {
            // 若仍有待执行的防抖预览，先同步刷新，确保按最新输入生成计划
            if (previewTimer) recomputePreview();
            if (!currentPlan?.changedFloors) return;
            const plan = currentPlan;
            execBtn.disabled = true; // 确认框打开期间防止重复点击叠加多个确认框
            const ok = await confirmModal({
                title: '⚠️ 确认执行裁剪',
                messageHtml: `即将裁剪当前会话的 <strong>${plan.changedFloors}</strong> 个楼层（预计释放 <strong>${formatBytes(plan.savedBytes)}</strong>）。<br><br>本次操作<strong>不会创建备份且无法恢复</strong>，确认执行吗？`,
                confirmText: '确认裁剪',
                danger: true,
            });
            if (!ok) {
                execBtn.disabled = false;
                return;
            }
            execBtn.textContent = '正在裁剪保存…';
            try {
                const count = await commitTrimToActiveChat(plan);
                notify('success', `成功瘦身 ${count} 个楼层，释放约 ${formatBytes(plan.savedBytes)}`);
                onClose?.();
            } catch (err) {
                notify('error', err.message);
                execBtn.disabled = false;
                execBtn.textContent = EXEC_LABEL;
            }
        };

        footerActions.append(closeBtn, execBtn);
        // 首帧先立即把弹窗绘制出来，下一宏任务再执行全楼层扫描与预计体积计算，彻底消除打开卡顿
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
        card.innerHTML = `
            <div class="sts-section-title">当前角色/群聊：自动滑动窗口裁剪（100+n 模式）</div>
            <div class="sts-hint" style="margin-bottom:10px;">
                开启后，当聊天超过设定保留楼层数 K（如 100 楼）时，每新增回复会自动将滑出窗口的前面旧楼层冗余内容裁剪掉，保留最近 K 楼完整不变。默认全部关闭。
            </div>
        `;

        const modeRow = document.createElement('div');
        modeRow.className = 'sts-row';
        modeRow.innerHTML = `<span style="min-width:110px;">本卡自动开关：</span>`;
        const modeSel = document.createElement('select');
        modeSel.className = 'sts-select';
        for (const [val, label] of [
            ['inherit', `跟随全局默认（当前全局：${settings.autoTrimGlobalEnabled ? '开启' : '关闭'}）`],
            ['on', '🟢 本卡独立强制开启'],
            ['off', '🛡️ 本卡强制关闭（豁免保护）'],
        ]) {
            const opt = document.createElement('option');
            opt.value = val;
            opt.textContent = label;
            if (curEff.autoMode === val) opt.selected = true;
            modeSel.appendChild(opt);
        }
        modeRow.appendChild(modeSel);

        const floorRow = document.createElement('div');
        floorRow.className = 'sts-row';
        floorRow.innerHTML = `<span style="min-width:110px;">滑动保留最近：</span>`;
        const keepIn = document.createElement('input');
        keepIn.type = 'number';
        keepIn.min = '5';
        keepIn.className = 'sts-input';
        keepIn.style.width = '90px';
        keepIn.value = String(curEff.keepFloors);
        const floorHint = document.createElement('span');
        floorHint.className = 'sts-hint';
        floorHint.textContent = '楼完整不剪（达到 K + n 楼时，自动剪掉前 n 楼冗余内容）';
        floorRow.append(keepIn, floorHint);

        const customRuleRow = document.createElement('label');
        customRuleRow.className = 'sts-row';
        customRuleRow.style.cursor = 'pointer';
        const customRuleCb = document.createElement('input');
        customRuleCb.type = 'checkbox';
        customRuleCb.checked = curEff.customRulesEnabled;
        const customRuleText = document.createElement('span');
        customRuleText.textContent = '为这张角色卡单独保存一套专属标签/裁剪规则（不与其他卡共用全局规则）';
        customRuleRow.append(customRuleCb, customRuleText);

        // 全局默认快捷开关
        const globalRow = document.createElement('label');
        globalRow.className = 'sts-row';
        globalRow.style.cssText = 'margin-top:10px;padding-top:10px;border-top:1px solid var(--sts-border);cursor:pointer;font-size:13px;';
        const globalCb = document.createElement('input');
        globalCb.type = 'checkbox';
        globalCb.checked = settings.autoTrimGlobalEnabled === true;
        const globalSp = document.createElement('span');
        globalSp.textContent = '开启【全局默认】自动滑动裁剪（所有未单独豁免的角色卡都会自动生效，请谨慎勾选）';
        globalRow.append(globalCb, globalSp);

        card.append(modeRow, floorRow, customRuleRow, globalRow);
        contentWrap.appendChild(card);

        const refreshAutoStatus = () => {
            const cur = getEffectiveChatSlimConfig(active.profileKey);
            footerStatus.textContent = cur.autoEnabled
                ? `🟢 当前会话自动裁剪已激活（保留最近 ${cur.keepFloors} 楼）`
                : '⚪ 当前会话自动裁剪处于关闭状态';
            refreshAutoTabLabel();
        };

        // 记录最近一次成功保存的模式，取消确认时回退到它（而非首次渲染时的旧值）
        let lastSavedMode = curEff.autoMode;
        modeSel.onchange = async () => {
            if (modeSel.value === 'on') {
                const ok = await confirmModal({
                    title: '开启本卡自动滑动裁剪？',
                    messageHtml: `开启后，每次回复结束若总楼层超过保留楼层数，会自动裁剪早期旧楼层中的冗余标签与数据（不可恢复）。确认对 <strong>${escapeHtml(active.charName)}</strong> 开启吗？`,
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
                keepFloors: Math.max(5, parseInt(keepIn.value, 10) || 100),
            });
            lastSavedMode = modeSel.value;
            refreshAutoStatus();
            onStateChanged?.();
        };

        keepIn.onchange = () => {
            const val = Math.max(5, parseInt(keepIn.value, 10) || 100);
            keepIn.value = String(val);
            updateCharacterSlimProfile(active.profileKey, { keepFloors: val });
            settings.autoTrimKeepFloors = val;
            saveSettings();
            refreshAutoStatus();
        };

        customRuleCb.onchange = () => {
            eff.customRulesEnabled = customRuleCb.checked;
            updateCharacterSlimProfile(active.profileKey, {
                customRulesEnabled: customRuleCb.checked,
                trimOptions: structuredClone(workingTrimOptions),
                tagRules: structuredClone(workingTagRules),
            });
            // 关闭独立规则后必须改用全局规则作为工作副本，否则后续预览会把本卡规则误写进全局配置
            reloadWorkingRulesFromEffective();
            notify('info', customRuleCb.checked ? '已切换为本卡独立裁剪规则' : '已恢复使用全局裁剪规则');
        };

        globalCb.onchange = async () => {
            if (globalCb.checked) {
                const ok = await confirmModal({
                    title: '⚠️ 确认开启全局自动滑动裁剪？',
                    messageHtml: '开启全局默认后，所有跟随全局的角色卡在超过设定楼层后都会自动执行不可逆裁剪。建议优先使用「本卡独立开启」。确定要开启全局开关吗？',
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

        const doneBtn = document.createElement('button');
        doneBtn.type = 'button';
        doneBtn.className = 'sts-btn';
        doneBtn.textContent = '关闭';
        doneBtn.onclick = () => onClose?.();
        footerActions.appendChild(doneBtn);
    }

    tabManual.onclick = () => {
        tabManual.classList.add('active');
        tabAuto.classList.remove('active');
        renderManualTab();
    };

    tabAuto.onclick = () => {
        tabAuto.classList.add('active');
        tabManual.classList.remove('active');
        renderAutoTab();
    };

    renderManualTab();
}

export function openCurrentChatSlimmerModal({ onStateChanged } = {}) {
    const { body, footer, close } = openModal({ title: '✂️ 会话瘦身', size: 'wide' });
    renderCurrentChatSlimmerView(body, footer, { onClose: close, onStateChanged });
}
