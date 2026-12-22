/**
 * 正则与 UI 美化主题管家 v1.2
 * 升级特性：
 * 1. 正则查重 + 病态/漏网体检（学习自 ST-TokenLens）：
 *    - 严格隔离【全局正则】与【预设绑定正则】；
 *    - 新增「🩺 失效与漏网体检」：自动检出编译报错、误输 ¥ 反斜杠的失效正则，以及当前聊天未被正则拦截的漏网注释/标签，支持一键补齐防发送正则。
 * 2. UI 美化主题管家（学习自《美化分诊台》）：
 *    - 面板内一键「预览」实时切换美化、手动「🔒 上锁」保护、删前一键「📦 导出选中 (支持自动打包 ZIP)」；
 *    - 一键「🩺 图床体检」排查所有美化 CSS 中的失效 404 外链背景图。
 */

import {
    apiPost,
    byteLength,
    downloadTextFile,
    escapeHtml,
    formatBytes,
    getSTContext,
    notify,
    safeAsync,
    safeImport,
    sanitizeFileName,
} from '../core/context.js';
import { getSettings, saveSettings } from '../core/settings.js';
import { evaluateThemeSimilarity, normalizeSkeletonName } from '../core/similarity.js';
import {
    applySafeThemeVariables,
    confirmModal,
    openModal,
    renderMultiDeleteView,
} from '../core/ui-modal.js';
import { fetchAllChatCompletionPresets, saveChatCompletionPreset } from './preset-manager.js';

const PLACEMENT_NAMES = {
    0: 'MD显示',
    1: '用户输入',
    2: 'AI输出',
    3: '快捷命令',
    5: '世界书',
    6: '思维链',
};

/**
 * 解析 `/pattern/flags` 形式的正则字面量字符串（与酒馆 regexFromString 一致，仅识别合法小写修饰符），非字面量形式返回 null
 */
function parseRegexLiteral(raw) {
    const m = /^\/([\s\S]+)\/([dgimsuvy]*)$/.exec(String(raw || '').trim());
    return m ? { source: m[1], flags: m[2] } : null;
}

/**
 * 深度字段归一化：null / undefined / '' / 非数字 均视为「未设置」
 */
function normalizeDepth(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/**
 * 正则条目唯一键：id + 下标组合，防止导入副本共用同一 id 时误删全部同 id 条目
 */
function regexItemKey(script, idx) {
    return `${script?.id ?? ''}#${idx}`;
}

/** 安全追加 HTML 片段（不会像 innerHTML += 那样重建已有子节点并丢失事件监听） */
function appendHtml(el, html) {
    el.insertAdjacentHTML('beforeend', html);
}

// 常见容易漏发给 AI 浪费 Token 的冗余块特征规则（testRe 由 findRegex 自动编译，保证二者永远一致）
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
        // <!-(?!-) 排除标准 <!-- --> 注释，避免与上一条规则重复计数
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
    // flags 影响匹配语义（i 大小写 / g 全局替换），需纳入签名；排序去重后比较
    const flags = lit ? [...new Set(lit.flags.toLowerCase())].sort().join('') : '';
    const rep = String(script.replaceString ?? '').replace(/\r\n/g, '\n').trim();
    const modeTag = `${Boolean(script.markdownOnly)}:${Boolean(script.promptOnly)}`;
    // 作用位置与深度不同的同式正则（如一条只管用户输入、一条只管 AI 输出）并非重复，不应被当作多余删除
    const placement = Array.isArray(script.placement)
        ? [...new Set(script.placement.map(Number))].sort((a, b) => a - b).join(',')
        : '';
    const depthTag = `${normalizeDepth(script.minDepth) ?? ''}~${normalizeDepth(script.maxDepth) ?? ''}`;
    return `${corePattern}/${flags}@@${rep}@@${modeTag}@@${placement}@@${depthTag}`;
}

export function scoreRegexScriptQuality(script, indexInList = 0) {
    let score = 0;
    const reasons = [];
    if (!script.disabled) {
        score += 25;
        reasons.push('启用中');
    }
    const findStr = String(script.findRegex || '');
    if (/\[\\s\\S\]|\(\?:|\|/.test(findStr)) {
        score += 12;
        reasons.push('分支更完善');
    }
    if (parseRegexLiteral(findStr)?.flags.toLowerCase().includes('i')) score += 4;
    if (Array.isArray(script.placement) && script.placement.length > 0) {
        score += 10 + Math.min(6, script.placement.length * 2);
        reasons.push('范围明确');
    }
    if (script.markdownOnly || script.promptOnly) {
        score += 10;
        reasons.push(script.markdownOnly ? '仅格式显示' : '仅提示词发送');
    }
    if (normalizeDepth(script.minDepth) !== null || normalizeDepth(script.maxDepth) !== null) {
        score += 8;
        reasons.push('含深度控制');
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
        reasonText: reasons.slice(0, 3).join(' · ') || '较新导入项',
    };
}

export function detectDuplicateRegexGroups(regexList) {
    const list = Array.isArray(regexList) ? regexList : [];
    const bySig = new Map();
    const bySkeletonAndReplace = new Map();

    list.forEach((script, idx) => {
        if (!script || typeof script !== 'object') return;
        const sig = buildRegexGroupSignature(script);
        if (!sig) return;
        if (!bySig.has(sig)) bySig.set(sig, []);
        bySig.get(sig).push({ script, idx });
    });

    // 按下标记录已归组条目（id 可能重复或缺失，不能作为唯一依据）
    const alreadyGroupedIdx = new Set();
    const groups = [];

    for (const [, entries] of bySig) {
        if (entries.length < 2) continue;
        entries.forEach(e => alreadyGroupedIdx.add(e.idx));
        groups.push({ matchType: '正则式与替换设置一致', entries });
    }

    list.forEach((script, idx) => {
        if (!script || typeof script !== 'object' || alreadyGroupedIdx.has(idx)) return;
        const skel = normalizeSkeletonName(script.scriptName || '');
        if (!skel || skel.length < 2) return;
        const repNorm = String(script.replaceString ?? '').replace(/\s+/g, ' ').trim();
        const key = `${skel}@@${repNorm}`;
        if (!bySkeletonAndReplace.has(key)) bySkeletonAndReplace.set(key, []);
        bySkeletonAndReplace.get(key).push({ script, idx });
    });

    for (const [, entries] of bySkeletonAndReplace) {
        if (entries.length < 2) continue;
        groups.push({ matchType: '同名多版本正则', entries });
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

/**
 * 扫描病态或语法损坏的失效正则（吸收自 ST-TokenLens）
 */
export function auditBrokenRegexScripts(regexList) {
    const issues = [];
    (Array.isArray(regexList) ? regexList : []).forEach((script, idx) => {
        if (!script || typeof script !== 'object') return;
        const pat = String(script.findRegex || '').trim();
        const key = regexItemKey(script, idx);
        if (!pat) {
            issues.push({ script, idx, key, issue: '查找正则表达式为空（无效废条目）' });
            return;
        }
        if (pat.includes('¥')) {
            issues.push({ script, idx, key, issue: '包含全角 ¥ 符号（疑似反斜杠 \\ 输入法误打，导致无法生效）' });
        }
        const lit = parseRegexLiteral(pat);
        try {
            if (lit) new RegExp(lit.source, lit.flags);
            else new RegExp(pat, 'g');
        } catch (err) {
            issues.push({ script, idx, key, issue: `正则表达式语法报错：${err.message}` });
        }
    });
    return issues;
}

/**
 * 扫描当前会话经过现有正则过滤后仍漏发给 AI 的吃 Token 脏标签（吸收自 ST-TokenLens）
 */
export async function auditActiveChatPromptLeaks() {
    const ctx = getSTContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chat.length) return [];

    const regexEngine = await safeImport('../../../../regex/engine.js');
    const getRegexedString = regexEngine?.getRegexedString;

    // 酒馆组装提示词时会先剔除隐藏(is_system)楼层，深度按剩余楼层倒数计算；此处保持一致
    const sendable = chat.filter(m => m && !m.is_system && typeof m.mes === 'string');
    // 每楼只跑一次正则引擎，所有规则共用结果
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

function formatRegexDetailHtml(script) {
    const placements = (Array.isArray(script.placement) ? script.placement : [])
        .map(p => PLACEMENT_NAMES[p] || `位置${p}`)
        .join('、') || '默认';
    const minD = normalizeDepth(script.minDepth);
    const maxD = normalizeDepth(script.maxDepth);
    const flags = [
        script.disabled ? '🔴已禁用' : '🟢启用中',
        script.markdownOnly ? '仅格式显示' : '',
        script.promptOnly ? '仅提示词发送' : '',
        script.runOnEdit ? '编辑时运行' : '',
        (minD !== null || maxD !== null) ? `深度:${minD ?? 0}~${maxD ?? '∞'}` : '',
    ].filter(Boolean).join(' ｜ ');

    return `
        <div class="sts-hint" style="margin:4px 0;">位置：${escapeHtml(placements)} ｜ ${escapeHtml(flags)}</div>
        <div class="sts-diff-grid">
            <div><small class="sts-hint">查找正则</small><pre class="sts-pre">${escapeHtml(script.findRegex || '')}</pre></div>
            <div><small class="sts-hint">替换内容</small><pre class="sts-pre">${escapeHtml(script.replaceString || '（空 / 剔除）')}</pre></div>
        </div>
    `;
}

/** 生成带复选框、勾选状态同步到 keySet 的 checkbox */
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
 * 原地渲染「正则分域查重与病态/漏网体检」视图
 */
export async function renderRegexCleanupView(body, footer, { onClose } = {}) {
    body.innerHTML = `<div class="sts-view-stage sts-empty">正在扫描正则配置…</div>`;
    footer.replaceChildren();

    const ctx = getSTContext();
    const getGlobalRegexArray = () => {
        if (!ctx?.extensionSettings) return [];
        if (!Array.isArray(ctx.extensionSettings.regex)) ctx.extensionSettings.regex = [];
        return ctx.extensionSettings.regex;
    };

    let presets = [];
    let activePresetName = '';
    try {
        const res = await fetchAllChatCompletionPresets();
        presets = Array.isArray(res?.list) ? res.list : [];
        activePresetName = res?.activeName || '';
    } catch (err) {
        console.warn('[ST-Slimmer] 读取对话补全预设失败，预设相关查重将不可用:', err);
    }
    const presetsWithRegex = presets.filter(p => Array.isArray(p.data?.extensions?.regex_scripts) && p.data.extensions.regex_scripts.length > 0);

    let scopeTab = 'global'; // 'global' | 'global_vs_preset' | 'preset_internal' | 'health'
    let selectedPresetName = presetsWithRegex.find(p => p.name === activePresetName)?.name || presetsWithRegex[0]?.name || '';
    const toDeleteKeys = new Set();
    let renderSeq = 0; // 渲染序号：防止异步体检结果写入已切换走的标签页
    let busy = false;

    body.replaceChildren();
    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    const tabs = document.createElement('div');
    tabs.className = 'sts-tabs';
    const tabDefs = [
        ['global', '🌐 全局查重'],
        ['global_vs_preset', '🧹 全局 vs 预设残留'],
        ['preset_internal', '🔗 预设内查重'],
        ['health', '🩺 失效与漏网体检'],
    ];
    for (const [val, label] of tabDefs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `sts-tab ${scopeTab === val ? 'active' : ''}`;
        b.textContent = label;
        b.onclick = () => {
            if (busy) return;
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
    statusSpan.className = 'sts-hint';
    const footerActions = document.createElement('div');
    footerActions.className = 'sts-footer-actions';

    const autoPickBtn = document.createElement('button');
    autoPickBtn.type = 'button';
    autoPickBtn.className = 'sts-btn sts-btn-sm';
    autoPickBtn.textContent = '✨ 按推荐勾选多余项';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-btn';
    closeBtn.textContent = '关闭';
    closeBtn.onclick = () => onClose?.();

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'sts-btn sts-btn-danger';
    delBtn.disabled = true;

    footerActions.append(autoPickBtn, closeBtn, delBtn);
    footer.append(statusSpan, footerActions);

    function updateFooterCount() {
        const cnt = toDeleteKeys.size;
        statusSpan.textContent = `已选 ${cnt} 条正则`;
        delBtn.textContent = cnt > 0 ? `删除勾选 (${cnt})` : '删除勾选';
        delBtn.disabled = busy || cnt === 0;
    }

    function appendEmptyCard(text) {
        const card = document.createElement('div');
        card.className = 'sts-card sts-empty';
        card.textContent = text;
        contentWrap.appendChild(card);
    }

    function renderDuplicateGroupsUI(groups, scopeNoticeHtml) {
        contentWrap.replaceChildren();
        const notice = document.createElement('div');
        notice.className = 'sts-alert';
        notice.innerHTML = scopeNoticeHtml;
        contentWrap.appendChild(notice);

        if (!groups.length) {
            appendEmptyCard('✅ 当前作用域内未发现重复正则！');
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
            card.innerHTML = `<div class="sts-section-title">重复组（${grp.items.length} 条）· <span class="sts-hint" style="font-weight:400;">${escapeHtml(grp.matchType)}</span></div>`;

            for (const item of grp.items) {
                const isRec = item.key === grp.recommendedKey;
                const boxWrap = document.createElement('div');
                boxWrap.style.cssText = 'border-top:1px solid var(--sts-border);padding:7px 0;';

                const lbl = document.createElement('label');
                lbl.className = 'sts-row';
                lbl.style.cursor = 'pointer';

                const cb = createKeyCheckbox(toDeleteKeys, item.key, updateFooterCount);

                const titleHtml = document.createElement('span');
                titleHtml.className = 'sts-list-title';
                titleHtml.innerHTML = `
                    <span>${escapeHtml(item.script.scriptName || '未命名正则')}</span>
                    ${isRec ? `<span class="sts-badge sts-badge-good">⭐ 推荐保留 (${escapeHtml(item.eval.reasonText)})</span>` : `<span class="sts-badge">评分 ${item.eval.score}</span>`}
                `;
                lbl.append(cb, titleHtml);

                const detailFold = document.createElement('details');
                detailFold.innerHTML = `<summary class="sts-hint" style="cursor:pointer;">查看具体设置</summary>${formatRegexDetailHtml(item.script)}`;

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
        bar.innerHTML = `<span class="sts-section-title" style="margin:0;">选择预设：</span>`;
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

    async function renderHealthTab(seq) {
        contentWrap.replaceChildren();
        autoPickBtn.style.display = 'none';

        const globals = getGlobalRegexArray();
        const broken = auditBrokenRegexScripts(globals);

        // 1. 语法损坏与 ¥ 反斜杠异常检测
        const brokenCard = document.createElement('div');
        brokenCard.className = 'sts-card';
        brokenCard.innerHTML = `<div class="sts-section-title">🔧 全局失效 / 病态正则排查</div>`;
        if (!broken.length) {
            appendHtml(brokenCard, `<div style="font-size:13px;color:var(--sts-good);">✅ 全局正则全部语法正常，未发现损坏或全角 ¥ 误输入。</div>`);
            delBtn.style.display = 'none';
        } else {
            delBtn.style.display = '';
            for (const b of broken) {
                const row = document.createElement('label');
                row.className = 'sts-list-item';
                row.style.cursor = 'pointer';
                const cb = createKeyCheckbox(toDeleteKeys, b.key, updateFooterCount);
                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title"><span>${escapeHtml(b.script.scriptName || '未命名')}</span><span class="sts-badge sts-badge-danger">${escapeHtml(b.issue)}</span></div>
                    <div class="sts-list-sub">${escapeHtml(b.script.findRegex || '(空)')}</div>
                `;
                row.append(cb, main);
                brokenCard.appendChild(row);
            }
        }
        contentWrap.appendChild(brokenCard);
        updateFooterCount();

        // 2. 当前会话发送上下文漏网冗余标签体检
        const leakCard = document.createElement('div');
        leakCard.className = 'sts-card';
        leakCard.innerHTML = `<div class="sts-section-title">📡 当前聊天发送上下文「漏网脏标签」扫描</div>`;
        let leaks = [];
        try {
            leaks = await auditActiveChatPromptLeaks();
        } catch (err) {
            console.warn('[ST-Slimmer] 漏网标签扫描失败:', err);
        }
        // 等待期间用户已切换标签或关闭面板，丢弃过期结果
        if (seq !== renderSeq || !contentWrap.isConnected) return;

        if (!ctx?.chat?.length) {
            appendHtml(leakCard, `<div class="sts-hint">进入一个聊天会话后打开此页，可自动检测是否有注释或标签漏过正则被发给 AI 浪费 Token。</div>`);
        } else if (!leaks.length) {
            appendHtml(leakCard, `<div style="font-size:13px;color:var(--sts-good);">✅ 当前聊天发送文本很干净，未发现漏网的注释或思维链标签！</div>`);
        } else {
            for (const lk of leaks) {
                const row = document.createElement('div');
                row.className = 'sts-list-item';
                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title">
                        <span>${escapeHtml(lk.label)}</span>
                        <span class="sts-badge sts-badge-warn">漏发 ${lk.floorHits} 楼 · 约占 ${formatBytes(lk.wastedBytes)}</span>
                    </div>
                    <div class="sts-list-sub">这些内容未被仅发送正则剔除，正随上下文发给 AI 消耗 Token</div>
                `;
                const addFixBtn = document.createElement('button');
                addFixBtn.type = 'button';
                addFixBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
                addFixBtn.textContent = '➕ 补齐防发送正则';
                addFixBtn.onclick = () => {
                    if (!ctx?.extensionSettings) {
                        notify('warning', '未获取到酒馆扩展设置，无法添加正则');
                        return;
                    }
                    addFixBtn.disabled = true; // 防连点重复添加
                    const uid = globalThis.crypto?.randomUUID?.() || `sts_leak_${lk.id}_${Date.now()}`;
                    getGlobalRegexArray().push({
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
                    notify('success', `已添加全局仅发送过滤正则：${lk.scriptName}`);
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

        if (scopeTab === 'health') {
            renderHealthTab(seq).catch(err => console.error('[ST-Slimmer] 体检页渲染失败:', err));
            return;
        }

        if (scopeTab === 'global') {
            const globals = getGlobalRegexArray();
            renderDuplicateGroupsUI(
                detectDuplicateRegexGroups(globals),
                `🛡️ 仅扫描 <strong>全局正则（${globals.length} 条）</strong>，所有预设绑定的正则已安全隔离在外。`,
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
                `独立检查预设 <strong>${escapeHtml(targetPreset.name)}</strong> 内部的 ${presetScripts.length} 条绑定正则。`,
            );
            contentWrap.prepend(renderPresetPickerBar());
            return;
        }

        contentWrap.replaceChildren();
        contentWrap.appendChild(renderPresetPickerBar());
        const crossRedundant = detectGlobalRedundantAgainstPreset(getGlobalRegexArray(), presetScripts);

        const tip = document.createElement('div');
        tip.className = 'sts-alert sts-alert-warn';
        tip.innerHTML = `仅删除<strong>全局正则</strong>中已被预设「${escapeHtml(targetPreset.name)}」自带正则覆盖的旧副本，预设绑定正则保留不动。`;
        contentWrap.appendChild(tip);

        if (!crossRedundant.length) {
            // 注意：不可用 innerHTML +=，否则上方预设下拉框的 onchange 监听会被销毁
            appendEmptyCard('✅ 全局正则中无此预设的重复残留。');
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

    delBtn.onclick = safeAsync(async () => {
        if (busy || !toDeleteKeys.size) return;
        const ok = await confirmModal({
            title: '⚠️ 确认删除选中正则',
            messageHtml: `即将删除已勾选的 <strong>${toDeleteKeys.size}</strong> 条正则，确认继续？`,
            confirmText: `确认删除 (${toDeleteKeys.size})`,
            danger: true,
        });
        if (!ok) return;

        busy = true;
        updateFooterCount();
        try {
            if (scopeTab === 'global' || scopeTab === 'global_vs_preset' || scopeTab === 'health') {
                // 原地删除，保持 extensionSettings.regex 数组引用不变（酒馆正则扩展可能持有该引用）
                const globals = getGlobalRegexArray();
                let removed = 0;
                for (let i = globals.length - 1; i >= 0; i--) {
                    if (toDeleteKeys.has(regexItemKey(globals[i], i))) {
                        globals.splice(i, 1);
                        removed++;
                    }
                }
                ctx?.saveSettingsDebounced?.();
                notify('success', `已清理 ${removed} 条全局正则`);
            } else {
                const targetPreset = presetsWithRegex.find(p => p.name === selectedPresetName);
                const scripts = targetPreset?.data?.extensions?.regex_scripts;
                if (Array.isArray(scripts)) {
                    const kept = scripts.filter((s, idx) => !toDeleteKeys.has(regexItemKey(s, idx)));
                    const removed = scripts.length - kept.length;
                    const newData = { ...targetPreset.data, extensions: { ...targetPreset.data.extensions, regex_scripts: kept } };
                    // 先保存成功再更新内存副本，避免保存失败时界面与磁盘不一致
                    await saveChatCompletionPreset(targetPreset.name, newData);
                    targetPreset.data = newData;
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
}

export async function openRegexCleanupModal() {
    const { body, footer, close } = openModal({ title: '🧬 正则查重与体检', size: 'wide' });
    await renderRegexCleanupView(body, footer, { onClose: close });
}

// ============================================================================
// UI 美化主题管家（吸收《美化分诊台》：实时切换预览、上锁保护、ZIP导出备份、图床体检）
// ============================================================================

async function fetchAllUiThemes() {
    let themes = [];
    let activeTheme = '';
    try {
        const data = await apiPost('/api/settings/get', {});
        if (Array.isArray(data?.themes)) themes = data.themes;
        // 后端返回的 settings 是 settings.json 原文字符串，主题名位于 power_user.theme
        let parsed = data?.settings;
        if (typeof parsed === 'string') {
            try { parsed = JSON.parse(parsed); } catch { parsed = null; }
        }
        activeTheme = parsed?.power_user?.theme || '';
    } catch (err) {
        console.warn('[ST-Slimmer] 读取美化主题列表失败:', err);
    }

    if (typeof document !== 'undefined') {
        const sel = document.getElementById('themes');
        if (sel instanceof HTMLSelectElement && sel.value) {
            activeTheme = sel.value;
        }
    }
    return { themes, activeTheme };
}

async function deleteUiThemeByName(name) {
    await apiPost('/api/themes/delete', { name });
    if (typeof document !== 'undefined') {
        const sel = document.getElementById('themes');
        if (sel instanceof HTMLSelectElement) {
            const wasSelected = sel.value === name;
            for (const opt of [...sel.options]) {
                if (opt.value === name || opt.textContent?.trim() === name) opt.remove();
            }
            // 若删除的正是当前选中的主题，参照酒馆原生 deleteTheme 自动切到剩余首项并触发应用保存
            if (wasSelected && sel.options.length > 0) {
                sel.selectedIndex = 0;
                const $ = globalThis.jQuery;
                if (typeof $ === 'function') $(sel).trigger('change');
                else sel.dispatchEvent(new Event('change', { bubbles: true }));
                document.querySelectorAll('.sts-modal-overlay').forEach(applySafeThemeVariables);
            }
        }
    }
}

/**
 * 提取美化 Custom CSS 中的所有外部图床图片 URL（排除字体与非图片链接）
 */
export function extractThemeImageUrls(customCss) {
    if (typeof customCss !== 'string' || !customCss) return [];
    const stripped = customCss.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const re = /url\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s)'"]+))\s*\)/gi;
    const urls = new Set();
    let m;
    while ((m = re.exec(stripped)) !== null) {
        const raw = (m[1] || m[2] || m[3] || '').trim();
        if (!/^https?:\/\//i.test(raw)) continue;
        try {
            const u = new URL(raw);
            if (/\.(?:woff2?|ttf|otf|eot|css|js|json|mp[34]|ogg|webm|wav)$/i.test(u.pathname)) continue;
            if (/fonts\.googleapis\.com|fonts\.gstatic\.com|zeoseven\.com/i.test(u.hostname)) continue;
            urls.add(u.href);
        } catch {}
    }
    return [...urls];
}

function probeSingleImageUrl(url, timeoutMs = 3200, signal = null) {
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
                const t2 = setTimeout(() => ctrl.abort(), 1800);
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

// 轻量零依赖纯前端 ZIP 打包器（用于多选美化删前备份导出）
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
        lh.setUint16(6, 0x0800, true); // UTF-8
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

// 持久化图床 URL 体检缓存（按 URL 缓存 + 同域名熔断 + 增量续扫，避免每次重扫几十秒）
const URL_CACHE_STORAGE_KEY = 'st_slimmer_theme_url_cache_v1';
const URL_CACHE_MAX = 1500;
const urlProbeCache = (() => {
    const map = new Map();
    try {
        const raw = globalThis.localStorage?.getItem(URL_CACHE_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed)) {
            for (const entry of parsed) {
                if (!Array.isArray(entry)) continue;
                const [u, st] = entry;
                if (u && ['ok', 'bad', 'warn'].includes(st)) map.set(u, st);
            }
        }
    } catch {}
    return map;
})();

/** 写入缓存并刷新其插入顺序，保证截断持久化时保留的是最近检测的结果 */
function setUrlProbeResult(url, state) {
    urlProbeCache.delete(url);
    urlProbeCache.set(url, state);
}

function persistUrlProbeCache() {
    try {
        const entries = [...urlProbeCache.entries()].slice(-URL_CACHE_MAX);
        globalThis.localStorage?.setItem(URL_CACHE_STORAGE_KEY, JSON.stringify(entries));
    } catch {}
}

function summarizeThemeUrlHealth(urls) {
    if (!urls.length) return { state: 'none', badCount: 0, warnCount: 0, checkedCount: 0, total: 0 };
    let badCount = 0;
    let warnCount = 0;
    let checkedCount = 0;
    for (const u of urls) {
        const st = urlProbeCache.get(u);
        if (!st) continue;
        checkedCount++;
        if (st === 'bad') badCount++;
        else if (st === 'warn') warnCount++;
    }
    if (checkedCount === 0) return null;
    const state = badCount > 0 ? 'bad' : warnCount > 0 ? 'warn' : (checkedCount === urls.length ? 'ok' : 'partial');
    return { state, badCount, warnCount, checkedCount, total: urls.length };
}

// 每个容器的渲染序号与进行中的体检控制器：重渲染时中止旧体检，并丢弃过期的异步渲染
const themeRenderSeqs = new WeakMap();
const themeScanCtrls = new WeakMap();

/**
 * 原地渲染 UI 美化主题管理与极速图床体检视图
 * 极速策略：0ms 静态识别内嵌 Base64 巨型臃肿主题 + 全局 URL 去重 + 6 路并发 + 3.2s 快筛 + 同域名连续 2 次超时立即熔断 + 本地持久化缓存 + 随时可停止
 */
export async function renderThemeCleanupView(bodyEl, footerEl, { onClose } = {}) {
    const seq = (themeRenderSeqs.get(bodyEl) || 0) + 1;
    themeRenderSeqs.set(bodyEl, seq);
    themeScanCtrls.get(bodyEl)?.abort();
    themeScanCtrls.delete(bodyEl);

    bodyEl.innerHTML = `<div class="sts-view-stage sts-empty">正在读取美化主题…</div>`;
    footerEl.replaceChildren();

    const settings = getSettings();
    if (!Array.isArray(settings.lockedThemes)) settings.lockedThemes = [];
    const lockedSet = new Set(settings.lockedThemes);

    const { themes, activeTheme } = await fetchAllUiThemes();
    // 等待期间又触发了新的渲染（如连点上锁），本次结果作废
    if (themeRenderSeqs.get(bodyEl) !== seq) return;

    const rerender = () => renderThemeCleanupView(bodyEl, footerEl, { onClose });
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
        const urls = extractThemeImageUrls(cssStr);
        const health = summarizeThemeUrlHealth(urls);

        const badges = [];
        if (isActive) badges.push({ text: '使用中', type: 'em' });
        if (isLocked) badges.push({ text: '🔒 已上锁', type: 'warn' });
        if (hasHeavyBase64) {
            badges.push({ text: `🐘 内嵌大图 ${formatBytes(cssBytes)}`, type: 'danger' });
        } else if (cssBytes > 0) {
            badges.push({ text: `CSS ${formatBytes(cssBytes)}`, type: '' });
        }

        if (health) {
            if (health.state === 'bad') badges.push({ text: `❌ 失效图 (${health.badCount})`, type: 'danger' });
            else if (health.state === 'warn') badges.push({ text: `⚠️ 图床慢/受限 (${health.warnCount})`, type: 'warn' });
            else if (health.state === 'ok') badges.push({ text: `✅ 图床正常 (${health.total})`, type: 'good' });
            else if (health.state === 'partial') badges.push({ text: `已检 ${health.checkedCount}/${health.total}`, type: '' });
        } else if (urls.length > 0) {
            badges.push({ text: `外链 ${urls.length}`, type: '' });
        }

        const isAbnormal = health?.state === 'bad' || health?.state === 'warn';

        return {
            id: name,
            name,
            sub: cssBytes
                ? `体积: ${formatBytes(cssBytes)}${urls.length ? ` · 外链图 ${urls.length} 张` : ' · 无外链图'}${hasHeavyBase64 ? '（含 Base64 内嵌图，过多会拖慢酒馆启动）' : ''}`
                : '纯配色主题（无额外 CSS）',
            badges,
            inUse: isActive,
            userLocked: isLocked,
            filterGroup: isAbnormal ? 'abnormal' : (hasHeavyBase64 ? 'bloated' : (isLocked ? 'locked' : 'normal')),
            urls,
            cssBytes,
        };
    }).filter(Boolean);

    const allUniqueUrls = [...new Set(items.flatMap(it => it.urls))];
    const uncheckedUrls = allUniqueUrls.filter(u => !urlProbeCache.has(u));

    // 顶部极速图床体检工具栏
    const headerTools = document.createElement('div');
    headerTools.className = 'sts-row';
    headerTools.style.cssText = 'justify-content:space-between;margin-bottom:8px;';
    const scanInfo = document.createElement('span');
    scanInfo.className = 'sts-hint';
    scanInfo.textContent = allUniqueUrls.length
        ? `全局去重共 ${allUniqueUrls.length} 条外链图（已缓存 ${allUniqueUrls.length - uncheckedUrls.length} 条，同死链域名自动熔断秒过）`
        : '所有美化均无外链图片';
    // 视图是否仍在显示（面板关闭或切到其他模块后 headerTools 会脱离文档）
    const isViewAlive = () => headerTools.isConnected && themeRenderSeqs.get(bodyEl) === seq;

    const btnWrap = document.createElement('div');
    btnWrap.className = 'sts-row';
    btnWrap.style.margin = '0';

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
    scanBtn.textContent = uncheckedUrls.length > 0
        ? (uncheckedUrls.length < allUniqueUrls.length ? `🩺 增量续检 (${uncheckedUrls.length})` : `🩺 极速体检 (${allUniqueUrls.length})`)
        : '🔄 重新体检';
    scanBtn.disabled = allUniqueUrls.length === 0;
    btnWrap.appendChild(scanBtn);

    if (urlProbeCache.size > 0) {
        const clearCacheBtn = document.createElement('button');
        clearCacheBtn.type = 'button';
        clearCacheBtn.className = 'sts-btn sts-btn-sm';
        clearCacheBtn.textContent = '清缓存';
        clearCacheBtn.title = '清空本机保存的图床体检结果缓存';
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
    exportBtn.textContent = '📦 导出选中';
    exportBtn.disabled = true;

    let currentSelectedIds = [];

    exportBtn.onclick = () => {
        const picked = currentSelectedIds.map(n => themeByName.get(n)).filter(Boolean);
        if (!picked.length) return;
        if (picked.length === 1) {
            const safe = sanitizeFileName(picked[0].name, 'theme');
            downloadTextFile(JSON.stringify(picked[0], null, 2), `${safe}.json`, 'application/json');
            notify('success', `已导出美化：${safe}.json`);
        } else {
            // 清洗后可能重名（如 a/b 与 a_b），追加序号避免 ZIP 内同名文件互相覆盖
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
            notify('success', `已打包导出 ${picked.length} 套美化至 ZIP`);
        }
    };

    scanBtn.onclick = safeAsync(async () => {
        // 若正在体检中，点击立即中止并保留已测出的结果！
        const running = themeScanCtrls.get(bodyEl);
        if (running) {
            running.abort();
            return;
        }
        if (uncheckedUrls.length === 0) {
            for (const u of allUniqueUrls) urlProbeCache.delete(u);
        }
        const queue = allUniqueUrls.filter(u => !urlProbeCache.has(u));
        if (!queue.length) return;

        const ctrl = new AbortController();
        themeScanCtrls.set(bodyEl, ctrl);
        scanBtn.textContent = `⏹ 停止 (0/${queue.length})`;

        // 同域名连续超时/失败熔断统计：某个死链/被墙域名失败 >= 2 次且 0 成功时，该域名剩余图片直接秒判 warn！
        const hostStats = new Map(); // hostname -> { ok: 0, fail: 0 }
        const getHost = (u) => { try { return new URL(u).hostname; } catch { return ''; } };

        let finished = 0;
        const total = queue.length;
        let cursor = 0;

        const worker = async () => {
            while (!ctrl.signal.aborted && cursor < queue.length) {
                // 面板已关闭或切到其他模块：自动停止后台探测
                if (!headerTools.isConnected) {
                    ctrl.abort();
                    break;
                }
                const url = queue[cursor++];
                const host = getHost(url);
                if (host && !hostStats.has(host)) hostStats.set(host, { ok: 0, fail: 0 });
                const hs = hostStats.get(host) || { ok: 0, fail: 0 };

                // 熔断快跳：同域名已连续卡死 2 张且无 1 张成功，0ms 直接标记跳过！
                if (host && hs.ok === 0 && hs.fail >= 2) {
                    setUrlProbeResult(url, 'warn');
                } else {
                    const res = await probeSingleImageUrl(url, 3200, ctrl.signal);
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
                if (!ctrl.signal.aborted) {
                    scanBtn.textContent = `⏹ 停止 (${finished}/${total})`;
                    scanInfo.textContent = `极速检测中 ${finished}/${total}（支持随时点停止并保留进度）`;
                }
            }
        };

        // 启动 6 路并发池
        try {
            await Promise.all(Array.from({ length: Math.min(6, queue.length) }, () => worker()));
        } finally {
            persistUrlProbeCache();
            if (themeScanCtrls.get(bodyEl) === ctrl) themeScanCtrls.delete(bodyEl);
        }
        if (!isViewAlive()) return; // 已被其他渲染取代或面板已关闭
        notify('info', ctrl.signal.aborted ? `已暂停体检，保留本次已检测的 ${finished} 条记录` : '美化图床极速体检完成');
        await rerender();
    }, '图床体检异常');

    const countGroup = (g) => items.filter(i => i.filterGroup === g).length;
    const abnormalCount = countGroup('abnormal');
    const bloatedCount = countGroup('bloated');
    const lockedCount = countGroup('locked');

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 套美化${abnormalCount ? ` · 图床异常 <strong>${abnormalCount}</strong> 套` : ''}${bloatedCount ? ` · 巨型 Base64 主题 <strong>${bloatedCount}</strong> 套` : ''}。`,
        extraHeaderActions: headerTools,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'abnormal', label: `❌ 图床异常 (${abnormalCount})` },
            { value: 'bloated', label: `🐘 体积臃肿 (${bloatedCount})` },
            { value: 'locked', label: `🔒 已上锁 (${lockedCount})` },
        ],
        items,
        extraFooterButtons: [exportBtn],
        onSelectionChange: (selIds) => {
            currentSelectedIds = selIds;
            exportBtn.disabled = selIds.length === 0;
            exportBtn.textContent = selIds.length > 0 ? `📦 导出选中 (${selIds.length})` : '📦 导出选中';
        },
        renderRowExtraActions: (it) => {
            const box = document.createElement('div');
            box.className = 'sts-row';
            box.style.margin = '0';
            box.style.flexShrink = '0';

            const previewBtn = document.createElement('button');
            previewBtn.type = 'button';
            previewBtn.className = 'sts-btn sts-btn-sm';
            previewBtn.textContent = it.inUse ? '当前' : '预览';
            previewBtn.disabled = it.inUse;
            previewBtn.title = '立即切换到该美化查看效果（窗口保持打开）';
            previewBtn.onclick = (e) => {
                e.stopPropagation();
                const sel = document.getElementById('themes');
                if (!(sel instanceof HTMLSelectElement)) {
                    notify('warning', '未找到酒馆原生主题下拉框 #themes');
                    return;
                }
                if (![...sel.options].some(o => o.value === it.name)) {
                    notify('warning', `酒馆主题下拉框中没有「${it.name}」，请刷新页面后重试`);
                    return;
                }
                sel.value = it.name;
                const $ = globalThis.jQuery;
                if (typeof $ === 'function') {
                    $(sel).val(it.name).trigger('change');
                } else {
                    sel.dispatchEvent(new Event('input', { bubbles: true }));
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                }
                setTimeout(() => {
                    if (!isViewAlive()) return;
                    document.querySelectorAll('.sts-modal-overlay').forEach(applySafeThemeVariables);
                    rerender();
                }, 180);
            };

            const lockBtn = document.createElement('button');
            lockBtn.type = 'button';
            lockBtn.className = 'sts-btn sts-btn-sm';
            lockBtn.textContent = lockedSet.has(it.name) ? '🔒' : '🔓';
            lockBtn.title = lockedSet.has(it.name) ? '已上锁保护（点击解锁）' : '点击上锁保护（全选跳过）';
            lockBtn.onclick = (e) => {
                e.stopPropagation();
                if (lockedSet.has(it.name)) lockedSet.delete(it.name);
                else lockedSet.add(it.name);
                settings.lockedThemes = [...lockedSet];
                saveSettings();
                rerender();
            };

            box.append(previewBtn, lockBtn);
            return box;
        },
        onClose: () => {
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
            // 已删除主题同步移出上锁名单，避免残留
            if (settings.lockedThemes.length !== lockedSet.size) {
                settings.lockedThemes = [...lockedSet];
                saveSettings();
            }
            if (count) notify('success', `已删除 ${count} 套 UI 美化主题`);
            if (failed.length) notify('error', `${failed.length} 套美化删除失败：${failed.slice(0, 3).join('、')}${failed.length > 3 ? '…' : ''}`);
        },
    });

    return () => {
        themeScanCtrls.get(bodyEl)?.abort();
        themeScanCtrls.delete(bodyEl);
    };
}

export async function openThemeCleanupModal() {
    let bodyRef = null;
    const { body, footer, close } = openModal({
        title: '🎨 美化主题管理与图床体检',
        size: 'wide',
        onClose: () => {
            if (bodyRef) {
                themeScanCtrls.get(bodyRef)?.abort();
                themeScanCtrls.delete(bodyRef);
            }
        },
    });
    bodyRef = body;
    await renderThemeCleanupView(body, footer, { onClose: close });
}

let themeImportInterceptorBound = false;

/**
 * 监听导入新 UI 美化主题，检测重复旧美化后询问删除
 */
export function initThemeImportInterceptor() {
    if (typeof document === 'undefined' || themeImportInterceptorBound) return;
    themeImportInterceptorBound = true; // 防止重复初始化导致同一次导入弹出多次询问

    document.addEventListener('change', safeAsync(async (event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== 'file') return;
        if (!['ui_preset_import_file', 'theme_import_file'].includes(input.id)) return;

        const settings = getSettings();
        if (!settings.interceptThemeImport) return;
        if (!input.files || input.files.length !== 1) return;

        const file = input.files[0];
        let newTheme;
        try {
            newTheme = JSON.parse(await file.text());
        } catch {
            return;
        }
        if (!newTheme || typeof newTheme !== 'object' || !newTheme.name) return;

        const { themes } = await fetchAllUiThemes();
        const matches = [];
        for (const oldTheme of themes) {
            if (!oldTheme?.name || oldTheme.name === newTheme.name) continue;
            const sim = evaluateThemeSimilarity(newTheme, oldTheme);
            if (sim.score >= 0.7) {
                matches.push({ oldTheme, sim });
            }
        }
        matches.sort((a, b) => b.sim.score - a.sim.score);
        if (!matches.length) return;

        setTimeout(safeAsync(async () => {
            const top = matches[0];
            const ok = await confirmModal({
                title: '🎨 发现相似的旧版美化主题',
                messageHtml: `已导入美化 <strong>${escapeHtml(newTheme.name)}</strong>。<br>检测到高度相似的旧美化：<strong>${escapeHtml(top.oldTheme.name)}</strong>（${escapeHtml(top.sim.reason)}）。<br><br>是否顺手删除旧美化？`,
                confirmText: '删除旧美化',
                cancelText: '保留两者',
                danger: true,
            });
            if (ok) {
                await deleteUiThemeByName(top.oldTheme.name);
                notify('success', `已清理旧美化主题「${top.oldTheme.name}」`);
            }
        }, '删除旧美化失败'), 600);
    }, '美化导入查重异常'), true);
}
