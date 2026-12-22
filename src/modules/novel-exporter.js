/**
 * 纯净小说 TXT 导出器 (Novel Reader TXT Exporter)
 * - 严格只读取每层楼当前唯一激活的消息版本，绝不导出未选中的 swipes 废稿！
 * - 非破坏性清洗：即使原存档未开启真删，导出时也会自动剥离思维链、状态栏、注释、代码块与 HTML 美化代码
 * - 支持智能首行缩进（防预设自带缩进叠加）、心理描写包裹符（** / ` / 自定义规则）清洗、自动分章目录生成
 */

import {
    downloadTextFile,
    escapeHtml,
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
import { openModal } from '../core/ui-modal.js';
import { BUILTIN_STORY_TAGS, fetchSavedChatData, trimSingleMessageText } from './chat-slimmer.js';

const FALLBACK_BUILTIN_TAG_RE = new RegExp(
    `<(${[...BUILTIN_STORY_TAGS.keys()].sort((a, b) => b.length - a.length).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=[\\s>])(?![^>]*\\/>)[^>]*>[\\s\\S]*?<\\/\\1>`,
    'gi',
);

/**
 * 严格提取某层楼当前唯一展示的正文版本，绝不导出其他 swipes 重生成分支！
 */
export function extractActiveMessageOnly(msg) {
    if (!msg || typeof msg !== 'object') return '';
    // 若同时存在 swipes 与合法的 swipe_id，严格锁定当前激活的 swipe_id 对应文本或 mes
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
        // 数字实体（如 &#8212; / &#x2014;），须在 &amp; 之前解码以免二次解码
        .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => fromCode(parseInt(hex, 16)))
        .replace(/&#(\d{1,7});/g, (_, dec) => fromCode(parseInt(dec, 10)))
        .replace(/&amp;/gi, '&');
}

/**
 * 剥离聊天美化残留的 HTML/CSS/SVG/代码块，转为干净自然换行段落
 */
export function stripMarkupForNovel(text, { stripCodeFences = true, stripHtmlTags = true } = {}) {
    let out = String(text ?? '');

    // 先永远清掉完整注释
    out = out.replace(/<!--[\s\S]*?-->|<!––[\s\S]*?––>/g, '');

    if (stripCodeFences) {
        out = out.replace(/^[ \t]{0,3}(?:`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/gm, '');
    }

    if (stripHtmlTags) {
        // 整块移除 style / script / svg / head / button 等非正文块
        out = out.replace(/<(style|script|svg|head|button|nav|iframe|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
        // 将块级换行标签转为换行符
        out = out.replace(/<br\s*\/?>/gi, '\n');
        out = out.replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, '\n');
        // 剥离剩余所有 HTML/XML 标签外壳
        out = out.replace(/<\/?[a-zA-Z][\w:-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g, '');
        out = decodeHtmlEntities(out);
    }

    // 清理 Markdown 分割线
    out = out.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '');
    return out;
}

// 自定义正则编译缓存：导出长存档时每楼都会执行替换，避免逐楼重复 new RegExp
const customRegexCache = new Map();
function getCustomRegex(pattern) {
    if (customRegexCache.has(pattern)) return customRegexCache.get(pattern);
    let re = null;
    try {
        re = new RegExp(pattern, 'gm');
    } catch {
        // 忽略用户填写未完成的非法正则
    }
    if (customRegexCache.size > 64) customRegexCache.clear();
    customRegexCache.set(pattern, re);
    return re;
}

/**
 * 清洗心理描写/动作包裹符号与用户自定义替换规则
 */
export function applyNovelSymbolRules(text, config) {
    let out = String(text ?? '');

    // 1. 先执行用户自定义替换规则（例如将 `心理` 转为 （心理） 或自定义去除特定符号）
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

    // 2. 内置常用行内包裹符清洗（兼容旧版细分字段，统一归并到 stripWrapSymbols；特殊符号交由自定义替换处理）
    const cleanWraps = config?.stripWrapSymbols !== undefined
        ? Boolean(config.stripWrapSymbols)
        : Boolean(config?.stripAsterisks || config?.stripBackticks || config?.stripTildes);
    if (cleanWraps) {
        out = out.replace(/\*\*([^\n*]+)\*\*/g, '$1');
        out = out.replace(/\*([^\n*]+)\*/g, '$1');
        out = out.replace(/`+([^`\n]+)`+/g, '$1');
        out = out.replace(/~~([^\n~]+)~~/g, '$1');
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
            // 压缩连续多余空行，最多留 1 个空行
            if (processed.length > 0 && processed.at(-1) !== '') {
                processed.push('');
            }
            continue;
        }

        if (indentMode === 'strip') {
            processed.push(rawLine.replace(/^[\s\u3000]+/, '').trimEnd());
        } else if (indentMode === 'smart') {
            // 无论原行是否自带全角空格 / 半角空格 / Tab 缩进，一律归一化为标准两个全角空格，防止预设自带缩进叠加成四格！
            processed.push('　　' + rawLine.replace(/^[\s\u3000]+/, '').trimEnd());
        } else {
            // 'keep' 保持原样
            processed.push(rawLine.trimEnd());
        }
    }

    while (processed.length && processed[0] === '') processed.shift();
    while (processed.length && processed.at(-1) === '') processed.pop();
    return processed.join('\n');
}

/**
 * 将消息列表转换为纯净小说阅读器 TXT 全文
 */
export function convertMessagesToNovelTxt(messages, exportConfig = DEFAULT_TXT_EXPORT_CONFIG, trimRuleConfig = null, meta = {}) {
    const cfg = { ...DEFAULT_TXT_EXPORT_CONFIG, ...exportConfig };
    const blocks = [];
    let exportedCount = 0;

    if (meta.bookTitle) {
        blocks.push(meta.bookTitle);
        blocks.push('');
    }

    const total = Array.isArray(messages) ? messages.length : 0;
    for (let i = 0; i < total; i++) {
        if (i === 0 && cfg.skipFirstFloor) continue;
        const msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;

        const isUser = msg.is_user === true;
        if (isNonStorySystemMessage(msg)) continue;
        if (isUser && !cfg.includeUser) continue;
        if (!isUser && !cfg.includeAi) continue;

        // 严格只提取当前展示版本，绝不触碰未选中的 swipes！
        let text = extractActiveMessageOnly(msg);
        if (!text || !text.trim()) continue;

        // 1. 按会话瘦身规则剥离 <think> / <summy> / 状态栏 / 小剧场 / 自定义标签
        if (cfg.applyTrimRules) {
            const ruleOpts = {
                useBuiltInTags: trimRuleConfig?.trimOptions?.useBuiltInTags !== false,
                stripComments: true,
                tagRules: trimRuleConfig?.tagRules || [],
            };
            const trimmed = trimSingleMessageText(text, ruleOpts);
            if (!trimmed.skipped) {
                text = trimmed.text;
            } else {
                // 即使该楼某标签未闭合跳过严格模式，小说导出也兜底剥离全部已知闭合的内置冗余标签
                FALLBACK_BUILTIN_TAG_RE.lastIndex = 0;
                text = text.replace(FALLBACK_BUILTIN_TAG_RE, '');
            }
        }

        // 2. 剥离代码块与 HTML 美化元素（界面合并为同一开关 stripHtmlTags，旧版单独关过 stripCodeFences 时仍兼容）
        text = stripMarkupForNovel(text, {
            stripCodeFences: cfg.stripHtmlTags && cfg.stripCodeFences !== false,
            stripHtmlTags: cfg.stripHtmlTags,
        });

        // 3. 心理描写与特殊符号清洗
        text = applyNovelSymbolRules(text, cfg);

        // 4. 段落首行缩进处理
        text = applyParagraphIndentation(text, cfg.indentMode);
        if (!text.trim()) continue;

        // 5. 自动章节标题插入（方便小说阅读器自动生成左侧目录）
        if (cfg.chapterEveryN > 0 && exportedCount % cfg.chapterEveryN === 0) {
            const chapNum = Math.floor(exportedCount / cfg.chapterEveryN) + 1;
            blocks.push(`第 ${chapNum} 章`);
        }

        exportedCount++;

        // 6. 说话人前缀格式
        const speakerName = msg.name || (isUser ? (meta.userName || '你') : (meta.charName || '角色'));
        if (cfg.speakerMode === 'name') {
            blocks.push(`${speakerName}：\n${text}`);
        } else if (cfg.speakerMode === 'bracket') {
            blocks.push(`【${speakerName}】\n${text}`);
        } else {
            blocks.push(text);
        }
    }

    const gap = '\n'.repeat(Math.max(1, (Number(cfg.floorGapLines) || 1) + 1));
    // 注意：不能直接 .trim()，否则会把首段开头的全角缩进「　　」一并剥掉
    return blocks.join(gap).replace(/^\n+/, '').trimEnd() + '\n';
}

/**
 * 判断是否为酒馆界面系统消息（帮助/欢迎/旁白/注释等），这类消息不属于小说正文。
 * 被 /hide 隐藏的普通楼层同样带 is_system=true，但仍是故事正文，必须保留（尤其是没有 swipes 的 User 楼层）。
 */
function isNonStorySystemMessage(msg) {
    if (msg.is_system !== true || msg.is_user === true) return false;
    if (msg.extra?.type) return true;
    return !msg.extra?.api && !Array.isArray(msg.swipes);
}

/**
 * 原地渲染纯净小说 TXT 导出设置与实时预览视图（支持单窗口平滑切换）
 */
export async function renderNovelExportView(body, footer, { externalTarget = null, onBack = null, onClose = null } = {}) {
    body.innerHTML = `<div class="sts-view-stage sts-empty">正在读取会话正文…</div>`;
    footer.replaceChildren();

    let messages = null;
    let charName = '';
    let chatId = '';
    let profileKey = '';

    if (externalTarget) {
        try {
            const loaded = await fetchSavedChatData(externalTarget);
            messages = loaded.messages;
            charName = externalTarget.charName || '会话';
            chatId = loaded.cleanFile;
            profileKey = externalTarget.isGroup ? `group:${externalTarget.groupId}` : `char:${externalTarget.avatar}`;
        } catch (err) {
            body.innerHTML = `<div class="sts-alert sts-alert-danger">读取存档失败：${escapeHtml(err?.message || err)}</div>`;
            return;
        }
    } else {
        const active = getActiveChatTarget();
        const ctx = getSTContext();
        if (!active || !Array.isArray(ctx?.chat)) {
            body.innerHTML = `<div class="sts-view-stage sts-empty">当前未打开聊天，请在「📊 全馆存档」列表中点击任意存档右侧的 📖 TXT 导出。</div>`;
            return;
        }
        messages = ctx.chat;
        charName = active.charName;
        chatId = active.chatId;
        profileKey = active.profileKey;
    }

    const settings = getSettings();
    const cfg = structuredClone({ ...DEFAULT_TXT_EXPORT_CONFIG, ...settings.txtExport });
    const trimCfg = getEffectiveChatSlimConfig(profileKey);
    const userName = String(getSTContext()?.name1 || '');

    body.replaceChildren();
    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    if (typeof onBack === 'function') {
        const backBar = document.createElement('div');
        backBar.className = 'sts-toolbar';
        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'sts-btn sts-btn-sm';
        backBtn.textContent = '‹ 返回存档排行';
        backBtn.onclick = onBack;
        const targetInfo = document.createElement('span');
        targetInfo.style.cssText = 'font-size:13px;font-weight:600;';
        targetInfo.textContent = `导出目标：${charName} · ${chatId} (${messages.length} 楼)`;
        backBar.append(backBtn, targetInfo);
        stage.appendChild(backBar);
    }

    const saveCfg = () => {
        settings.txtExport = structuredClone(cfg);
        saveSettings();
        refreshPreview();
    };

    // 兼容旧配置：若用户旧存档里未定义 stripWrapSymbols，按旧字段推导一次
    if (settings.txtExport && settings.txtExport.stripWrapSymbols === undefined) {
        cfg.stripWrapSymbols = settings.txtExport.stripAsterisks !== false || settings.txtExport.stripBackticks !== false;
    }

    const formCard = document.createElement('div');
    formCard.className = 'sts-card';
    formCard.innerHTML = `<div class="sts-section-title">排版与清洗设置 <span class="sts-hint" style="font-weight:400;">（仅导出当前选中回复，不改动原存档）</span></div>`;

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
    makeCb('按瘦身规则剥离标签/注释', 'applyTrimRules', '自动应用会话瘦身中的思维链、状态栏与自定义标签剥离规则');
    makeCb('剥离 HTML 与代码块', 'stripHtmlTags', '清理 HTML 美化标签与 ``` 代码块状态框');
    makeCb('去除包裹符号 (* / ` / ~~)', 'stripWrapSymbols', '去除常见 Markdown 强调/心理包裹符；其他特殊符号可在下方自定义规则中添加');

    formCard.appendChild(toggleGrid);

    // 下拉参数行
    const optRow = document.createElement('div');
    optRow.className = 'sts-row';
    optRow.style.marginTop = '10px';

    const makeSelect = (labelText, key, pairs) => {
        const wrap = document.createElement('label');
        wrap.className = 'sts-row';
        const sp = document.createElement('span');
        sp.style.fontSize = '13px';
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

    makeSelect('首行缩进：', 'indentMode', [
        ['smart', '智能补齐（已有缩进不重复加）'],
        ['keep', '保持原样（适合自带缩进预设）'],
        ['strip', '清除所有首行缩进'],
    ]);

    makeSelect('角色名字显示：', 'speakerMode', [
        ['hide', '完全隐藏（纯连贯小说正文）'],
        ['bracket', '【角色名】分段'],
        ['name', '角色名：分段'],
    ]);

    const chapWrap = document.createElement('label');
    chapWrap.className = 'sts-row';
    chapWrap.innerHTML = `<span style="font-size:13px;">自动插章节目录：每</span>`;
    const chapIn = document.createElement('input');
    chapIn.type = 'number';
    chapIn.min = '0';
    chapIn.className = 'sts-input';
    chapIn.style.width = '68px';
    chapIn.value = String(cfg.chapterEveryN || 0);
    chapIn.oninput = () => {
        cfg.chapterEveryN = Math.max(0, parseInt(chapIn.value, 10) || 0);
        saveCfg();
    };
    const chapTail = document.createElement('span');
    chapTail.className = 'sts-hint';
    chapTail.textContent = '楼插一章 (0 为不插)';
    chapWrap.append(chapIn, chapTail);
    optRow.appendChild(chapWrap);

    formCard.appendChild(optRow);

    // 用户自定义符号替换规则表
    const customDetails = document.createElement('details');
    customDetails.style.marginTop = '10px';
    const customSum = document.createElement('summary');
    customSum.style.cssText = 'cursor:pointer;font-size:13px;font-weight:550;';
    customSum.textContent = '自定义符号清洗 / 心理描写转换规则（自由填写）';
    customDetails.appendChild(customSum);

    const customList = document.createElement('div');
    customList.style.marginTop = '6px';
    const addCustomBtn = document.createElement('button');
    addCustomBtn.type = 'button';
    addCustomBtn.className = 'sts-btn sts-btn-sm';
    addCustomBtn.style.marginTop = '6px';
    addCustomBtn.textContent = '＋ 添加自定义替换（例如把 `心理` 换成 （心理））';

    function renderCustomRules() {
        customList.replaceChildren();
        if (!Array.isArray(cfg.customReplacements)) cfg.customReplacements = [];
        cfg.customReplacements.forEach((r, idx) => {
            const row = document.createElement('div');
            row.className = 'sts-row';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = r.enabled !== false;
            cb.onchange = () => { r.enabled = cb.checked; saveCfg(); };

            const pat = document.createElement('input');
            pat.className = 'sts-input';
            pat.placeholder = '查找符号或正则，如 `([^`]+)`';
            pat.style.flex = '1';
            pat.value = r.pattern || '';
            pat.oninput = () => { r.pattern = pat.value; saveCfg(); };

            const rep = document.createElement('input');
            rep.className = 'sts-input';
            rep.placeholder = '替换为（留空即删除，或填 （$1））';
            rep.style.flex = '1';
            rep.value = r.replace || '';
            rep.oninput = () => { r.replace = rep.value; saveCfg(); };

            const reLbl = document.createElement('label');
            reLbl.className = 'sts-row';
            reLbl.style.fontSize = '12px';
            const reCb = document.createElement('input');
            reCb.type = 'checkbox';
            reCb.checked = Boolean(r.isRegex);
            reCb.onchange = () => { r.isRegex = reCb.checked; saveCfg(); };
            reLbl.append(reCb, document.createTextNode('正则'));

            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'sts-btn sts-btn-sm sts-btn-danger';
            del.textContent = '删';
            del.onclick = () => {
                cfg.customReplacements.splice(idx, 1);
                renderCustomRules();
                saveCfg();
            };

            row.append(cb, pat, rep, reLbl, del);
            customList.appendChild(row);
        });
    }

    addCustomBtn.onclick = () => {
        cfg.customReplacements.push({ enabled: true, pattern: '`([^`\\n]+)`', replace: '（$1）', isRegex: true });
        renderCustomRules();
        saveCfg();
    };
    renderCustomRules();
    customDetails.append(customList, addCustomBtn);
    formCard.appendChild(customDetails);

    // 实时小说排版预览卡片
    const previewCard = document.createElement('div');
    previewCard.className = 'sts-card';
    previewCard.innerHTML = `<div class="sts-section-title">小说排版实时预览（前 10 楼效果）</div>`;
    const previewPre = document.createElement('pre');
    previewPre.className = 'sts-pre';
    previewPre.style.maxHeight = '210px';
    previewPre.style.fontSize = '13.5px';
    previewCard.appendChild(previewPre);

    stage.append(formCard, previewCard);
    body.appendChild(stage);

    function refreshPreview() {
        const sampleSlice = messages.slice(0, Math.min(10, messages.length));
        const txt = convertMessagesToNovelTxt(sampleSlice, cfg, trimCfg, { charName, userName });
        previewPre.textContent = txt.trim() ? txt.trimEnd() : '（当前筛选下前 10 楼无可显示纯文本）';
    }

    const statusEl = document.createElement('span');
    statusEl.className = 'sts-footer-status';
    statusEl.textContent = `${charName} · 共 ${messages.length} 楼`;

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-btn';
    closeBtn.textContent = onBack ? '返回' : '关闭';
    closeBtn.onclick = () => (onBack ? onBack() : onClose?.());

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'sts-btn sts-btn-primary';
    exportBtn.textContent = '📥 导出纯净 TXT';
    exportBtn.onclick = () => {
        const fullTxt = convertMessagesToNovelTxt(messages, cfg, trimCfg, {
            bookTitle: `《${charName}》`,
            charName,
            userName,
        });
        const safeName = sanitizeFileName(`${charName}-${chatId}`.slice(0, 90), 'chat');
        downloadTextFile(fullTxt, `${safeName}-纯净小说版.txt`);
        notify('success', `已导出纯净小说 TXT（共 ${fullTxt.length} 字）`);
    };

    actions.append(closeBtn, exportBtn);
    footer.append(statusEl, actions);

    refreshPreview();
}

export async function openNovelExportModal(externalTarget = null) {
    const { body, footer, close } = openModal({ title: '📖 导出纯净小说 TXT', size: 'wide' });
    await renderNovelExportView(body, footer, { externalTarget, onClose: close });
}
