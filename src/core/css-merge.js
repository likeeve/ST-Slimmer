/**
 * 按需懒加载：CSS / 前端正则结构化差异提取、双向补丁合并、高危回溯正则检测与外链提取引擎
 * 启动期 0 加载，仅在打开正则/美化体检或触发同源新旧合并时动态载入。
 */

import { fnv1aHash } from './context.js';

const BASELINE_STORAGE_KEY = 'st_slimmer_asset_baselines_v1';

export { fnv1aHash };

// ============================================================================
// 1. 高危回溯正则 (ReDoS) 与语法损坏静态+微基准检测
// ============================================================================

export function parseRegexLiteral(raw) {
    const m = /^\/([\s\S]+)\/([dgimsuvy]*)$/.exec(String(raw || '').trim());
    return m ? { source: m[1], flags: m[2] } : null;
}

/**
 * 扫描正则源码是否包含真正的指数级嵌套量词，如 (\s*[^\n]+)+、((?:.|\n)+)+、([^<]+|<[^>]*>)*
 * 绝不误报酒馆常规的 /<tag>[\s\S]*?<\/tag>/g！
 */
export function hasNestedUnboundedQuantifier(source) {
    const s = String(source || '');
    if (!s || s.length > 8000) return false;

    const isUnboundedAfter = (pos) => {
        if (pos >= s.length) return false;
        const ch = s[pos];
        if (ch === '+' || ch === '*') return true;
        if (ch === '{') {
            const m = /^\{\d+,\s*\}/.exec(s.slice(pos));
            return Boolean(m);
        }
        return false;
    };

    // 栈帧记录当前括号分组内是否已出现过非转义无界量词 (+ / * / {n,}) 或重叠多分支
    const groupStack = [];
    let inCharClass = false;

    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (inCharClass) {
            if (ch === ']') inCharClass = false;
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            continue;
        }
        if (ch === '(') {
            groupStack.push({ hasInnerUnbounded: false });
            continue;
        }
        if ((ch === '+' || ch === '*') && groupStack.length > 0) {
            groupStack[groupStack.length - 1].hasInnerUnbounded = true;
            continue;
        }
        if (ch === '{' && groupStack.length > 0 && /^\{\d+,\s*\}/.test(s.slice(i))) {
            groupStack[groupStack.length - 1].hasInnerUnbounded = true;
            continue;
        }
        if (ch === ')' && groupStack.length > 0) {
            const closed = groupStack.pop();
            const outerUnbounded = isUnboundedAfter(i + 1);
            if (outerUnbounded && closed.hasInnerUnbounded) {
                return true;
            }
            // 内层无界量词向上传递到外层未闭合括号，捕获 ((a+))+ 等多层嵌套
            if (closed.hasInnerUnbounded && groupStack.length > 0) {
                groupStack[groupStack.length - 1].hasInnerUnbounded = true;
            }
        }
    }
    return false;
}

function tryCompileCandidatePattern(rawPattern) {
    const lit = parseRegexLiteral(rawPattern);
    if (lit) {
        if (/[^gimsu]/.test(lit.flags) || new Set(lit.flags).size !== lit.flags.length) return false;
        try {
            new RegExp(lit.source, lit.flags);
            return true;
        } catch {
            return false;
        }
    }
    try {
        new RegExp(rawPattern, 'g');
        return true;
    } catch {
        return false;
    }
}

function hasStructuralYenEscapeProof(source) {
    // 1. 成对互补字符组（如 [¥s¥S] / [¥d¥D] / [¥w¥W]）
    if (/\[[^[\]]*(?:[¥￥]s[¥￥]S|[¥￥]S[¥￥]s|[¥￥]d[¥￥]D|[¥￥]D[¥￥]d|[¥￥]w[¥￥]W|[¥￥]W[¥￥]w)[^[\]]*\]/.test(source)) {
        return true;
    }
    // 2. HTML/XML 闭合标签斜杠前（如 <¥/div>）
    return /<[¥￥]\/[A-Za-z_][\w:-]*>/.test(source);
}

/**
 * 综合评估单条正则的健康与回溯风险：
 * - 'broken': 语法报错 / 空正则 / 有明确语法铁证的反斜杠误输
 * - 'warn': 嵌套无界量词高危回溯、微基准超时、或无语法铁证的可疑转义字符
 * - 'ok': 正常（含正常货币符号匹配）
 */
export function analyzeRegexScriptRisk(script, { runMicroBench = true } = {}) {
    if (!script || typeof script !== 'object') return { level: 'ok', tag: '', detail: '' };
    const pat = String(script.findRegex || '').trim();
    if (!pat) {
        return { level: 'broken', tag: '空正则', detail: '查找式为空' };
    }
    const lit = parseRegexLiteral(pat);
    const rawSource = lit ? lit.source : pat;
    const hasYen = /[¥￥]/.test(rawSource);
    const hasBackslash = rawSource.includes('\\');
    const canSuggestLiteralFix = !Number(script.substituteRegex);
    let compiled = null;
    try {
        compiled = lit ? new RegExp(lit.source, lit.flags) : new RegExp(pat, 'g');
    } catch (err) {
        let suggestedFindRegex = null;
        if (canSuggestLiteralFix && hasYen && !hasBackslash) {
            const candidate = pat.replace(/[¥￥]/g, '\\');
            if (candidate !== pat && tryCompileCandidatePattern(candidate)) {
                suggestedFindRegex = candidate;
            }
        }
        return {
            level: 'broken',
            tag: '语法报错',
            detail: err.message,
            ...(suggestedFindRegex ? { suggestedFindRegex } : {}),
        };
    }

    if (hasYen && !hasBackslash) {
        if (hasStructuralYenEscapeProof(rawSource)) {
            const candidate = pat.replace(/[¥￥]/g, '\\');
            const suggestedFindRegex = (canSuggestLiteralFix && tryCompileCandidatePattern(candidate)) ? candidate : null;
            return {
                level: 'broken',
                tag: '误输 ¥',
                detail: '反斜杠位置出现了 ¥，会导致标签或字符组匹配失效',
                ...(suggestedFindRegex ? { suggestedFindRegex } : {}),
            };
        }
        if (/[¥￥][dDsSwWbBntr/]/.test(rawSource)) {
            return {
                level: 'warn',
                tag: '含可疑 ¥',
                detail: '若非匹配货币符号，请核对是否将反斜杠误输为 ¥',
            };
        }
    }

    if (hasNestedUnboundedQuantifier(rawSource)) {
        return { level: 'warn', tag: '生成时可能卡顿', detail: '回复还没写完时，这条正则可能反复尝试不同的匹配方式（回溯），让页面卡住。' };
    }

    // 对含有多个通配量词的正则做一次极短微基准采样（模拟流式生成到一半未闭合文本）
    if (runMicroBench && (rawSource.match(/[*+]/g) || []).length >= 3) {
        const probeSample = '<div class="msg">' + '这是一段流式生成尚未闭合的测试正文段落，包含若干标点与换行。\n'.repeat(55);
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        compiled.lastIndex = 0;
        compiled.test(probeSample);
        const cost = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        if (cost > 22) {
            return { level: 'warn', tag: `耗时 ${Math.round(cost)}ms`, detail: `单次匹配耗时 ${Math.round(cost)}ms，长对话易掉帧` };
        }
    }

    return { level: 'ok', tag: '', detail: '' };
}

// ============================================================================
// 2. 前端正则 & 美化 CSS 外链图床 / 字体 / 脚本提取与坏链剥离
// ============================================================================

const FONT_EXT_RE = /\.(?:woff2?|ttf|otf|eot)(?:$|[?#])/i;
const STYLE_EXT_RE = /\.css(?:$|[?#])/i;
const SCRIPT_EXT_RE = /\.m?js(?:$|[?#])/i;
const FONT_HOST_RE = /(?:fonts\.googleapis\.com|fonts\.gstatic\.com|zeoseven\.com|font\.sec\.miui\.com|at\.alicdn\.com|use\.typekit\.net)/i;
const EXTRACT_IMPORT_RE = /@import\s+(?:url\(\s*)?(?:"(?!data:)([^"\r\n]{1,2048})"|'(?!data:)([^'\r\n]{1,2048})'|(?!data:)([^\s)'";]{1,2048}))\s*\)?/gi;
const EXTRACT_CSS_URL_RE = /url\(\s*(?:"(?!data:)([^"\r\n]{1,2048})"|'(?!data:)([^'\r\n]{1,2048})'|(?!data:)([^\s)'"]{1,2048}))\s*\)/gi;
const EXTRACT_TAG_ATTR_RE = /<(link|script|img|source)\b[^>]*?\b(?:href|src)\s*=\s*(?:"(?!data:)([^"\r\n]{1,2048})"|'(?!data:)([^'\r\n]{1,2048})'|(?!data:)([^\s>"']{1,2048}))/gi;

/**
 * 从 CSS 或前端正则 HTML/替换模板中提取所有外部 http(s) 资源并分类为 image / font / script
 */
export function extractExternalAssets(rawText, { includeImages = true, includeFonts = true, includeScripts = true } = {}) {
    if (typeof rawText !== 'string' || !rawText.includes('http')) return [];
    const stripped = rawText
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ');

    const found = new Map(); // href -> 'font' | 'script' | 'image'
    const record = (rawUrl, hintKind = '') => {
        const cleaned = String(rawUrl || '').trim().replace(/&amp;/gi, '&');
        if (!/^https?:\/\//i.test(cleaned)) return;
        // 跳过含有正则捕获占位符或模板花括号的动态半成品 URL
        if (/[$][1-9&]|{{|\$\{/.test(cleaned)) return;
        let u;
        try { u = new URL(cleaned); } catch { return; }
        if (/\.(?:mp[34]|ogg|webm|wav|json)$/i.test(u.pathname)) return;

        let kind = hintKind;
        if (FONT_EXT_RE.test(u.pathname) || FONT_HOST_RE.test(u.hostname)) {
            kind = 'font';
        } else if (STYLE_EXT_RE.test(u.pathname)) {
            kind = 'font'; // 外部 CSS 在酒馆前端里 95% 是字体表或阻塞渲染表，统一归入字体/样式阻塞检测
        } else if (SCRIPT_EXT_RE.test(u.pathname)) {
            kind = 'script';
        } else if (!kind) {
            kind = 'image';
        }

        if (kind === 'image' && !includeImages) return;
        if (kind === 'font' && !includeFonts) return;
        if (kind === 'script' && !includeScripts) return;
        if (!found.has(u.href)) found.set(u.href, kind);
    };

    // 1. @import "..." / @import url(...)（零回溯跳过 data: Base64 大串并限制合法 URL 长度）
    EXTRACT_IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = EXTRACT_IMPORT_RE.exec(stripped)) !== null) {
        record(m[1] || m[2] || m[3], 'font');
    }

    // 2. CSS url(...)（直接忽略内嵌 data:image/... 百万字符 Base64，避免大字符串拷贝卡死主线程）
    EXTRACT_CSS_URL_RE.lastIndex = 0;
    while ((m = EXTRACT_CSS_URL_RE.exec(stripped)) !== null) {
        record(m[1] || m[2] || m[3], '');
    }

    // 3. HTML <link href="..."> / <script src="..."> / <img src="...">
    EXTRACT_TAG_ATTR_RE.lastIndex = 0;
    while ((m = EXTRACT_TAG_ATTR_RE.exec(stripped)) !== null) {
        const tag = m[1].toLowerCase();
        const url = m[2] || m[3] || m[4];
        const hint = tag === 'link' ? 'font' : tag === 'script' ? 'script' : 'image';
        record(url, hint);
    }

    return [...found.entries()].map(([url, kind]) => ({ url, kind }));
}

/**
 * 仅从文本（前端正则 replaceString 或美化 custom_css）中安全剥离指定的失效/阻塞外链，保留其余排版结构！
 */
export function stripBrokenUrlsFromCode(rawCode, badUrlSet) {
    if (typeof rawCode !== 'string' || !badUrlSet?.size) return { code: rawCode, strippedCount: 0 };
    let out = rawCode;
    let strippedCount = 0;

    const matchesBad = (raw) => {
        const cleaned = String(raw || '').trim().replace(/&amp;/gi, '&');
        if (!cleaned) return false;
        if (badUrlSet.has(cleaned) || badUrlSet.has(fnv1aHash(cleaned))) return true;
        try {
            const href = new URL(cleaned).href;
            return badUrlSet.has(href) || badUrlSet.has(fnv1aHash(href));
        } catch {
            return false;
        }
    };

    // 1. 移除整条失效 @import 语句
    out = out.replace(/@import\s+(?:url\(\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s)'";]+))\s*\)?[^;\r\n]*;?[ \t]*\r?\n?/gi, (full, a, b, c) => {
        if (matchesBad(a || b || c)) {
            strippedCount++;
            return '';
        }
        return full;
    });

    // 2. 移除失效 <link ...>、<source ...> 与 <script src="..."></script>（兼容单双引号与无引号属性）
    out = out.replace(/<(?:link|source)\b[^>]*?\b(?:href|src)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s>"']+))[^>]*\/?>[ \t]*\r?\n?/gi, (full, a, b, c) => {
        if (matchesBad(a || b || c)) {
            strippedCount++;
            return '';
        }
        return full;
    });
    out = out.replace(/<script\b[^>]*?\bsrc\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s>"']+))[^>]*>\s*<\/script>[ \t]*\r?\n?/gi, (full, a, b, c) => {
        if (matchesBad(a || b || c)) {
            strippedCount++;
            return '';
        }
        return full;
    });

    // 3. 先处理 @font-face src 列表中的 url(坏链) format(...) / tech(...)，避免产出无效的 `none format(...)` 破坏后备字体
    out = out.replace(
        /url\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s)'"]+))\s*\)(?:\s+(?:format|tech)\([^)]*\))+/gi,
        (full, a, b, c) => {
            if (matchesBad(a || b || c)) {
                strippedCount++;
                return '';
            }
            return full;
        },
    ).replace(/(\bsrc\s*:\s*),(?:\s*,)*/gi, '$1').replace(/,(\s*,)+/g, ',').replace(/,\s*(?=[;}])/g, '');

    // 3b. 将其余 CSS url(坏链) 替换为 none（既不报 404/阻塞，也不破坏 CSS 语法结构）
    out = out.replace(/url\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s)'"]+))\s*\)/gi, (full, a, b, c) => {
        if (matchesBad(a || b || c)) {
            strippedCount++;
            return 'none';
        }
        return full;
    });

    // 4. 将 HTML <img src=坏链> 的 src 清空避免请求卡死（兼容单双引号与无引号属性）
    out = out.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s>"']+))/gi, (full, prefix, a, b, c) => {
        if (matchesBad(a || b || c)) {
            strippedCount++;
            return `${prefix}""`;
        }
        return full;
    });

    return { code: out, strippedCount };
}

// ============================================================================
// 3. 美化 CSS & 前端正则样式结构化差异对比与双向覆盖（重点识别 0↔1 常驻 / 显隐 / 图床）
// ============================================================================

const VISIBILITY_PROP_RE = /^(?:opacity|display|visibility|pointer-events|max-height|transform)$/i;
const VISIBILITY_VAL_SWITCH_RE = /^(?:0|1|0?\.\d+|none|block|flex|inline-flex|grid|hidden|visible|auto)$/i;

/**
 * 扫描顶层样式规则块（自动跳过 @import/@charset/@namespace 分号语句以及 @keyframes/@media 等 @ 规则块）
 */
function scanTopLevelCssBlocks(cssNoComments, onBlock) {
    const len = cssNoComments.length;
    let cursor = 0;

    while (cursor < len) {
        while (cursor < len && /\s/.test(cssNoComments[cursor])) cursor++;
        if (cursor >= len) break;

        let pos = cursor;
        let inQuote = '';
        while (pos < len) {
            const ch = cssNoComments[pos];
            if (inQuote) {
                if (ch === '\\') { pos += 2; continue; }
                if (ch === inQuote) inQuote = '';
                pos++;
                continue;
            }
            if (ch === '"' || ch === "'") {
                inQuote = ch;
                pos++;
                continue;
            }
            if (ch === ';' || ch === '{' || ch === '}') break;
            pos++;
        }

        if (pos >= len) break;
        const term = cssNoComments[pos];

        if (term === ';' || term === '}') {
            cursor = pos + 1;
            continue;
        }

        // term === '{'：寻找配对的闭合 '}'
        const rawPrelude = cssNoComments.slice(cursor, pos);
        const bodyStart = pos + 1;
        let depth = 1;
        let bPos = bodyStart;
        inQuote = '';
        while (bPos < len && depth > 0) {
            const ch = cssNoComments[bPos];
            if (inQuote) {
                if (ch === '\\') { bPos += 2; continue; }
                if (ch === inQuote) inQuote = '';
                bPos++;
                continue;
            }
            if (ch === '"' || ch === "'") {
                inQuote = ch;
                bPos++;
                continue;
            }
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
            bPos++;
        }

        if (depth !== 0) break;
        const bodyEnd = bPos - 1;
        const selector = rawPrelude.replace(/\x00STS_CMT_\d+\x00/g, ' ').replace(/\s+/g, ' ').trim();
        if (selector && !selector.startsWith('@')) {
            onBlock({
                selector,
                body: cssNoComments.slice(bodyStart, bodyEnd),
                blockStart: cursor,
                bodyStart,
                bodyEnd,
                blockEnd: bPos,
            });
        }
        cursor = bPos;
    }
}

const STYLE_TAG_BLOCK_RE = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;

function extractCssSegments(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) return [];
    if (!/<style\b/i.test(rawText)) return [rawText];
    const segments = [];
    STYLE_TAG_BLOCK_RE.lastIndex = 0;
    let m;
    while ((m = STYLE_TAG_BLOCK_RE.exec(rawText)) !== null) {
        if (m[2]?.trim()) segments.push(m[2]);
    }
    return segments.length ? segments : [rawText];
}

/**
 * 跳过引号与圆括号内部的 `;`（如 data:image/...;base64,...），精确切分规则块内的各条属性声明
 */
function scanCssDeclarations(body, onDecl) {
    const len = body.length;
    let declStart = 0;
    let inQuote = '';
    let parenDepth = 0;

    const emit = (endIdx) => {
        const raw = body.slice(declStart, endIdx);
        const colon = raw.indexOf(':');
        if (colon <= 0) return;
        const rawProp = raw.slice(0, colon).replace(/\x00STS_CMT_\d+\x00/g, ' ').trim();
        if (!rawProp) return;
        // CSS 自定义属性 (--*) 区分大小写，标准属性统一转小写
        const prop = rawProp.startsWith('--') ? rawProp : rawProp.toLowerCase();
        let vPos = declStart + colon + 1;
        while (vPos < endIdx && /[ \t]/.test(body[vPos])) vPos++;
        const rawVal = body.slice(vPos, endIdx);
        const cleanVal = rawVal.replace(/\x00STS_CMT_\d+\x00/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanVal) return;
        const tailMatch = /(?:\s|\x00STS_CMT_\d+\x00)+$/.exec(rawVal);
        const valueEnd = tailMatch ? endIdx - tailMatch[0].length : endIdx;
        onDecl({ prop, value: cleanVal, valueStart: vPos, valueEnd });
    };

    for (let i = 0; i < len; i++) {
        const ch = body[i];
        if (inQuote) {
            if (ch === '\\') { i++; continue; }
            if (ch === inQuote) inQuote = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            inQuote = ch;
            continue;
        }
        if (ch === '(') {
            parenDepth++;
            continue;
        }
        if (ch === ')' && parenDepth > 0) {
            parenDepth--;
            continue;
        }
        if (ch === ';' && parenDepth === 0) {
            emit(i);
            declStart = i + 1;
        }
    }
    if (declStart < len) emit(len);
}

/**
 * 轻量解析 CSS 中的重要属性声明：`selector -> Map<prop, value>`（包括 `:root` 自定义变量；自动兼容前端正则 `<style>` 模板）
 */
export function parseCssDeclarationMap(cssText) {
    const map = new Map(); // key: `${selector}@@${prop}` -> { selector, prop, value, isVar, isVisibility, isAsset }
    const uniqueBlocks = []; // { selector, rawBlock }
    const segments = extractCssSegments(cssText);
    if (!segments.length) return { map, uniqueBlocks };

    for (const seg of segments) {
        const noComments = seg.replace(/\/\*[\s\S]*?\*\//g, '');
        scanTopLevelCssBlocks(noComments, ({ selector, body }) => {
            uniqueBlocks.push({ selector, rawBlock: `${selector} {${body}}` });

            scanCssDeclarations(body, ({ prop, value }) => {
                const isVar = prop.startsWith('--');
                const isVisibility = VISIBILITY_PROP_RE.test(prop)
                    || (isVar && (VISIBILITY_VAL_SWITCH_RE.test(value) || /show|hide|opacity|pin|hover|sticky|always|open/i.test(prop)));
                const isAsset = /url\(|font-family/i.test(value);
                map.set(`${selector}@@${prop}`, { selector, prop, value, isVar, isVisibility, isAsset });
            });
        });
    }
    return { map, uniqueBlocks };
}

function loadBaselines() {
    try {
        const raw = globalThis.localStorage?.getItem(BASELINE_STORAGE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

/**
 * 记录导入时的原始字段哈希快照（几百字节），下次更新同系列美化时可 100% 识别哪项是用户后来手改的
 */
export function recordCssBaseline(assetId, cssText) {
    if (!assetId || typeof cssText !== 'string') return;
    try {
        const { map } = parseCssDeclarationMap(cssText);
        const snap = {};
        let count = 0;
        for (const [k, item] of map) {
            if (item.isVar || item.isVisibility || item.isAsset) {
                snap[k] = fnv1aHash(item.value);
                if (++count >= 160) break;
            }
        }
        const store = loadBaselines();
        const keys = Object.keys(store);
        if (keys.length > 40) delete store[keys[0]];
        store[assetId] = snap;
        globalThis.localStorage?.setItem(BASELINE_STORAGE_KEY, JSON.stringify(store));
    } catch {}
}

/**
 * 对比新旧 CSS（或前端正则样式），提取关键差异并置顶「用户高频魔改项（:root 变量 / 0↔1 显隐常驻 / 图床字体）」
 */
export function diffCssKeyTweaks(newCss, oldCss, oldBaselineId = '') {
    const parsedNew = parseCssDeclarationMap(newCss);
    const parsedOld = parseCssDeclarationMap(oldCss);
    const baseline = oldBaselineId ? (loadBaselines()[oldBaselineId] || null) : null;

    const diffs = [];
    for (const [key, oldItem] of parsedOld.map) {
        const newItem = parsedNew.map.get(key);
        if (!newItem || newItem.value === oldItem.value) continue;

        const confirmedUserEdit = Boolean(baseline && baseline[key] && baseline[key] !== fnv1aHash(oldItem.value));
        const isZeroOneToggle = VISIBILITY_VAL_SWITCH_RE.test(oldItem.value.replace(/!important/i, '').trim())
            && VISIBILITY_VAL_SWITCH_RE.test(newItem.value.replace(/!important/i, '').trim());

        let category = 'other';
        let badge = '样式';
        let priority = 3;
        if (confirmedUserEdit) {
            category = 'user_edit';
            badge = '你曾手改';
            priority = 0;
        } else if (oldItem.isVisibility || isZeroOneToggle) {
            category = 'visibility';
            badge = '显隐/常驻';
            priority = 1;
        } else if (oldItem.isVar) {
            category = 'var';
            badge = '变量';
            priority = 1;
        } else if (oldItem.isAsset) {
            category = 'asset';
            badge = '图床/字体';
            priority = 2;
        }

        diffs.push({
            key,
            selector: oldItem.selector,
            prop: oldItem.prop,
            oldVal: oldItem.value,
            newVal: newItem.value,
            category,
            badge,
            priority,
            confirmedUserEdit,
        });
    }

    diffs.sort((a, b) => a.priority - b.priority);

    // 找出一方独有的完整选择器块（供「以新为主保留旧自增块」或「以旧为主吸纳新增块」使用）
    const newSelectors = new Set(parsedNew.uniqueBlocks.map(b => b.selector));
    const oldSelectors = new Set(parsedOld.uniqueBlocks.map(b => b.selector));
    const oldOnlyBlocks = parsedOld.uniqueBlocks.filter(b => !newSelectors.has(b.selector));
    const newOnlyBlocks = parsedNew.uniqueBlocks.filter(b => !oldSelectors.has(b.selector));

    return {
        diffs: diffs.slice(0, 60),
        oldOnlyBlocks,
        newOnlyBlocks,
    };
}

function applyOverridesToPureCss(pureCss, bySelector) {
    if (!pureCss || !bySelector.size) return pureCss;
    const comments = [];
    const masked = pureCss.replace(/\/\*[\s\S]*?\*\//g, (c) => {
        const tk = `\x00STS_CMT_${comments.length}\x00`;
        comments.push(c);
        return tk;
    });

    const edits = [];
    scanTopLevelCssBlocks(masked, ({ selector, body, bodyStart, bodyEnd }) => {
        const rules = bySelector.get(selector.toLowerCase());
        if (!rules?.length) return;
        const propToVal = new Map();
        for (const item of rules) {
            const normProp = item.prop.startsWith('--') ? item.prop : item.prop.toLowerCase();
            propToVal.set(normProp, item.keepVal);
        }
        const declEdits = [];
        scanCssDeclarations(body, ({ prop, valueStart, valueEnd }) => {
            if (propToVal.has(prop)) {
                declEdits.push({ start: valueStart, end: valueEnd, replacement: propToVal.get(prop) });
            }
        });
        if (!declEdits.length) return;
        let nextBody = '';
        let bCursor = 0;
        for (const de of declEdits) {
            nextBody += body.slice(bCursor, de.start) + de.replacement;
            bCursor = de.end;
        }
        nextBody += body.slice(bCursor);
        if (nextBody !== body) {
            edits.push({ start: bodyStart, end: bodyEnd, replacement: nextBody });
        }
    });

    if (!edits.length) return pureCss;
    let rebuilt = '';
    let cursor = 0;
    for (const ed of edits) {
        rebuilt += masked.slice(cursor, ed.start) + ed.replacement;
        cursor = ed.end;
    }
    rebuilt += masked.slice(cursor);
    return comments.length
        ? rebuilt.replace(/\x00STS_CMT_(\d+)\x00/g, (_, idx) => comments[Number(idx)] ?? '')
        : rebuilt;
}

/**
 * 将用户勾选要保留的 `selector@@prop -> targetVal` 精确写回目标 CSS 文本（免疫块内复杂注释干扰，兼容前端正则 `<style>`），并追加勾选的独有规则块
 */
export function applyCssSelectedOverrides(baseCss, overrideMap, extraBlocks = []) {
    let out = String(baseCss ?? '');
    if (overrideMap && overrideMap.size > 0) {
        const bySelector = new Map();
        for (const [, item] of overrideMap) {
            if (!item?.selector || !item?.prop) continue;
            const k = item.selector.replace(/\s+/g, ' ').trim().toLowerCase();
            if (!bySelector.has(k)) bySelector.set(k, []);
            bySelector.get(k).push(item);
        }
        if (/<style\b/i.test(out)) {
            STYLE_TAG_BLOCK_RE.lastIndex = 0;
            out = out.replace(STYLE_TAG_BLOCK_RE, (_, openTag, innerCss, closeTag) => (
                `${openTag}${applyOverridesToPureCss(innerCss, bySelector)}${closeTag}`
            ));
        } else {
            out = applyOverridesToPureCss(out, bySelector);
        }
    }
    if (Array.isArray(extraBlocks) && extraBlocks.length > 0) {
        const extraCss = `/* ST-Slimmer 合并保留块 */\n${extraBlocks.map(b => b.rawBlock).join('\n')}`;
        if (/<\/style>/i.test(out)) {
            out = out.replace(/<\/style>(?![\s\S]*<\/style>)/i, m => `\n${extraCss}\n${m}`);
        } else {
            out = `${out.trimEnd()}\n\n${extraCss}\n`;
        }
    }
    return out;
}
