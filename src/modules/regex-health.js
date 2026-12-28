import { escapeHtml, getSTContext, notify, safeAsync } from '../core/context.js';
import { getSettings, saveSettings } from '../core/settings.js';
import { confirmModal } from '../core/ui-modal.js';
import { readRegexScope } from '../core/regex-scope.js';
import { analyzeCombinations, FLOOR_CHOICES, historyCleaner, withFloorLimit, blockInfo, newRegexId, repairFlags } from '../core/regex-combinations.js';

let undo;
let saving = false;
const name = e => e.group.label + ' · ' + (e.script.scriptName || '未命名');
const lines = text => '<div style="white-space:pre-wrap;overflow-wrap:anywhere">' + escapeHtml(text) + '</div>';

function el(parent, tag, text, className = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    parent.appendChild(node);
    return node;
}

function button(parent, text, action) {
    const b = el(parent, 'button', text, 'sts-btn sts-btn-sm');
    b.type = 'button';
    b.onclick = safeAsync(action, '正则操作失败');
    return b;
}

// Preview one bounded, literal block. Do not execute arbitrary user regexes or HTML.
function samplePreview(s) {
    const block = blockInfo(s);
    if (!block) return '';
    const chat = getSTContext()?.chat || [];
    let depth = -1;
    for (let i = chat.length - 1; i >= 0 && depth < 100; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        depth++;
        if (depth < (Number(s.minDepth) || 0) || !Array.isArray(s.placement) || !s.placement.includes(m.is_user ? 1 : 2)) continue;
        const raw = String(m.mes || '').slice(0, 24000);
        const start = raw.indexOf('<' + block.tag + '>');
        const end = raw.indexOf('</' + block.tag + '>', start);
        if (start < 0 || end < start) continue;
        const left = raw.slice(Math.max(0, start - 45), start);
        const right = raw.slice(end + block.tag.length + 3, end + block.tag.length + 48);
        return '\n单个区块示例（深度 ' + depth + '，仅模拟此规则）\n原文  ' + left + '<' + block.tag + '>…</' + block.tag + '>' + right
            + '\n显示  ' + (left + right || '（此段为空）');
    }
    return '\n当前聊天近 100 层没有找到可预览的对应样本。';
}

export function mountCombinationPanel(root, state, entries, refresh, isCurrent, scannedIssues) {
    const card = el(root, 'div', '', 'sts-card sts-combo');
    // 切换到查重或外链时，体检卡片离开 DOM，但仍共用同一轮扫描。
    isCurrent ??= () => card.isConnected;
    const settings = getSettings();
    const ignored = new Set(settings.ignoredRegexIssues);
    const issues = scannedIssues ?? analyzeCombinations(entries, { manual: true });
    for (const issue of issues) issue.ignored = ignored.has(issue.key);
    const visible = issues.filter(i => !i.ignored);
    el(card, 'div', '正则组合 · ' + visible.length + ' 项待检查', 'sts-section-title');
    const blocked = state.groups.filter(g => !g.allowed);
    if (!state.enabled) el(card, 'div', '原生 Regex 扩展已关闭，当前没有生效的规则。', 'sts-hint');
    else if (blocked.length) el(card, 'div', '未授权 · ' + blocked.map(g => g.label).join(' / '), 'sts-hint');
    else if (!visible.length) el(card, 'div', '当前没有待检查的组合问题。', 'sts-hint');

    async function commit(changes, title, details, danger = false) {
        if (saving || !changes.size || !isCurrent()) return;
        const ok = await confirmModal({ title, messageHtml: lines(details), confirmText: '确认应用', danger });
        if (!ok || saving || !isCurrent()) return;
        saving = true;
        const before = new Map();
        try {
            let expected = state.fingerprint;
            for (const [type, scripts] of changes) {
                const current = await readRegexScope();
                if (current.fingerprint !== expected || !isCurrent()) {
                    throw new Error('配置已变化，请重扫后再操作');
                }
                const group = current.groups.find(g => g.type === type);
                if (!group?.allowed) throw new Error('该组未授权');
                const previous = structuredClone(group.scripts);
                group.scripts = scripts;
                const target = JSON.stringify(current.groups);
                await current.engine.saveScriptsByType(scripts, type);
                const after = await readRegexScope();
                if (JSON.stringify(after.groups) !== target) throw new Error('配置已变化或保存未生效，请重扫核对');
                expected = after.fingerprint;
                before.set(type, previous);
                undo = { fingerprint: expected, changes: before, title };
            }
            notify('success', '正则已更新，可在体检页撤销。原生列表或已显示消息未刷新时请重载酒馆。');
            return true;
        } finally {
            saving = false;
            if (isCurrent()) await refresh();
        }
    }

    if (undo?.fingerprint === state.fingerprint) {
        button(card, '撤销上次修改', () => commit(undo.changes, '恢复修改前的配置', undo.title, true));
    }
    function change(e, patch, title, detail) {
        const list = e.group.scripts.slice();
        list[e.index] = { ...e.script, ...patch };
        return commit(new Map([[e.group.type, list]]), title, name(e) + '\n' + detail);
    }
    function bulk(items, remove) {
        const chosen = items.filter(e => remove || !e.script.disabled);
        if (!chosen.length) return notify('info', '所选规则均已关闭');
        return applyEdits(new Map(chosen.map(e => [e, remove ? null : { ...e.script, disabled: true }])),
            remove ? '删除所选正则' : '关闭所选正则');
    }
    function applyEdits(edits, title) {
        const byGroup = new Map();
        const details = [];
        for (const [entry, next] of edits) {
            if (!entry?.group.allowed || !state.groups.includes(entry.group)) throw new Error('规则来源已变化，请重扫');
            if (!byGroup.has(entry.group)) byGroup.set(entry.group, new Map());
            byGroup.get(entry.group).set(entry.index, next);
            details.push((next === null ? '删除 · ' : '更新 · ') + name(entry));
        }
        const changes = new Map();
        for (const [group, replacements] of byGroup) {
            const scripts = group.scripts.map((s, i) => replacements.get(i) ?? s)
                .filter((_, i) => replacements.get(i) !== null);
            changes.set(group.type, scripts);
        }
        const { GLOBAL, PRESET } = state.engine.SCRIPT_TYPES;
        if (changes.has(GLOBAL) || changes.has(PRESET)) {
            details.push('\n全局规则或预设规则的修改也会影响使用它们的其他聊天。');
        }
        return commit(changes, title, details.join('\n'), true);
    }
    function addControls(parent, e) {
        const tools = el(parent, 'div', '', 'sts-combo-tools sts-rule-actions');
        const fixed = repairFlags(e.script);
        if (fixed) button(tools, '修正重复标志', () => change(e, { findRegex: fixed }, '去除重复的正则标志',
            '原式  ' + e.script.findRegex + '\n改为  ' + fixed + '\n匹配结果可能改变，请核对表达式。'));
        button(tools, '查看 / 编辑', () => {
            const form = el(parent, 'div', '', 'sts-combo-edit');
            const s = e.script;
            function field(label, value, numeric = false) {
                const wrap = el(form, 'label', label);
                const input = el(wrap, numeric ? 'input' : 'textarea', '', 'text_pole');
                if (numeric) { input.type = 'number'; input.min = '-1'; }
                input.value = value ?? '';
                return input;
            }
            const find = field('查找表达式', s.findRegex);
            const replace = field('替换内容', s.replaceString);
            const min = field('最小深度', s.minDepth, true);
            const max = field('最大深度', s.maxDepth, true);
            el(form, 'div', '留空不限制。深度从 0 开始。' + (s.promptOnly && s.markdownOnly ? '此规则同时影响显示与发送。' : ''), 'sts-hint');
            button(form, '预览修改', () => {
                if (!find.value || !min.checkValidity() || !max.checkValidity()) return notify('warning', '请检查表达式和深度');
                const nextMin = min.value === '' ? null : min.valueAsNumber;
                const nextMax = max.value === '' ? null : max.valueAsNumber;
                if (nextMax != null && nextMax >= 0 && (nextMin ?? 0) > nextMax) return notify('warning', '最小深度不能超过最大深度');
                const normDepth = v => (v === '' || v == null ? null : Number(v));
                const entriesDiff = [
                    ['findRegex', s.findRegex ?? '', find.value],
                    ['replaceString', s.replaceString ?? '', replace.value],
                    ['minDepth', normDepth(s.minDepth), nextMin],
                    ['maxDepth', normDepth(s.maxDepth), nextMax],
                ].filter(([, prevVal, nextVal]) => prevVal !== nextVal);
                if (!entriesDiff.length) return notify('info', '未修改任何字段');
                const patch = Object.fromEntries(entriesDiff.map(([k, , nextVal]) => [k, nextVal]));
                const diff = entriesDiff.map(([k, prevVal, nextVal]) =>
                    k + '\n− ' + (prevVal ?? '未设置') + '\n＋ ' + (nextVal ?? '未设置')).join('\n');
                return change(e, patch, '确认手动修改', diff);
            });
            button(form, '取消', () => { form.remove(); tools.hidden = false; });
            tools.hidden = true;
        });
        if (e.active) button(tools, '关闭', () => bulk([e], false));
        button(tools, '删除', () => bulk([e], true)).className += ' sts-btn-danger';
        return tools;
    }
    function toggleIgnore(issue) {
        const set = new Set(settings.ignoredRegexIssues);
        if (issue.ignored) {
            set.delete(issue.key);
            settings.scannedRegexFingerprints = settings.scannedRegexFingerprints.filter(k => k !== state.fingerprint);
        }
        else set.add(issue.key);
        settings.ignoredRegexIssues = [...set];
        saveSettings();
        refresh();
    }
    const canAdjust = ({ script }) => !script.promptOnly && !(script.minDepth >= FLOOR_CHOICES.at(-1));
    function depthTools(parent, e, batch) {
        if (!canAdjust(e)) {
            el(parent, 'div', e.script.promptOnly ? '同时影响发送，请手动核对深度。' : '起始深度超出快捷范围，请手动调整。', 'sts-hint');
            return;
        }
        const row = el(parent, 'div', '保留最近', 'sts-combo-tools sts-depth');
        let index = Math.max(1, FLOOR_CHOICES.findIndex(n => n > (e.script.minDepth ?? 0)));
        const check = batch && el(row, 'input', '');
        if (check) {
            check.type = 'checkbox';
            check.title = '勾选修改楼层 · ' + name(e);
            check.ariaLabel = check.title;
            check.onchange = () => batch.select(e, check.checked ? FLOOR_CHOICES[index] : null);
        }
        const stepper = el(row, 'div', '', 'sts-floor-stepper');
        const minus = button(stepper, '−', () => update(index - 1));
        const value = el(stepper, 'strong', '');
        const plus = button(stepper, '＋', () => update(index + 1));
        minus.ariaLabel = '减少保留楼层';
        plus.ariaLabel = '增加保留楼层';
        value.ariaLive = 'polite';
        function update(i, select = true) {
            index = i;
            value.textContent = FLOOR_CHOICES[i] + ' 层';
            minus.disabled = !i || FLOOR_CHOICES[i - 1] <= (e.script.minDepth ?? 0);
            plus.disabled = i === FLOOR_CHOICES.length - 1;
            if (select && check) {
                check.checked = true;
                check.onchange();
            }
        }
        update(index, false);
        if (!batch) button(row, '确认楼层', () => {
            const count = FLOOR_CHOICES[index];
            const next = withFloorLimit(e.script, count);
            if (next) return change(e, next, '调整显示深度', '最大深度从无限改为 ' + next.maxDepth + '。更早的消息不再执行这条美化，原文可能仍然显示。');
        }).className += ' sts-btn-primary';
    }

    function renderIssue(section, issue, batch) {
        const e = issue.entry;
        const row = el(section, 'div', '', 'sts-combo-row');
        el(row, 'strong', e.script.scriptName || '未命名');
        if (issue.kind === 'gap') {
            const { partner, start } = issue;
            el(row, 'div', name(partner) + ' 从深度 ' + partner.script.minDepth + ' 开始隐藏。若希望保留中间的原文，可以忽略。', 'sts-hint');
            if (!partner.script.promptOnly && JSON.stringify(partner.script.placement) === JSON.stringify(e.script.placement)) {
                button(row, '衔接深度', () => change(partner, { minDepth: start }, '调整历史隐藏范围',
                    '最小深度从 ' + partner.script.minDepth + ' 改为 ' + start + samplePreview({ ...partner.script, minDepth: start })));
            }
            addControls(row, partner);
        }
        for (const peer of issue.peers || []) {
            el(row, 'div', '匹配和深度与「' + name(peer) + '」重叠，实际效果取决于执行顺序。', 'sts-hint');
            addControls(row, peer);
        }
        for (const c of issue.candidates || []) {
            button(row, '检查并启用 · ' + name(c), () => change(c, { disabled: false }, '启用历史隐藏规则',
                c.script.findRegex + '\n从深度 ' + c.script.minDepth + ' 起隐藏匹配区块，仅影响显示。' + samplePreview(c.script)));
        }
        if (issue.kind === 'depth') depthTools(row, e, batch);
        const tools = addControls(row, e);
        button(tools, '永久忽略', () => toggleIgnore(issue)).className += ' sts-btn-ghost';
    }
    for (const group of state.groups) {
        const byTag = new Map();
        for (const issue of visible) {
            if (issue.entry.group !== group) continue;
            if (!byTag.has(issue.tag)) byTag.set(issue.tag, []);
            byTag.get(issue.tag).push(issue);
        }
        if (!byTag.size) continue;
        el(card, 'div', group.label, 'sts-section-title sts-combo-scope');
        for (const [tag, items] of byTag) {
            const section = el(card, 'section', '', 'sts-combo-group');
            el(section, 'strong', tag + ' · ' + items.length + ' 条');
            if (items[0].detail) el(section, 'div', items[0].detail, 'sts-hint');
            let batch;
            if (items[0].kind === 'depth' && items.filter(i => canAdjust(i.entry)).length > 1) {
                const chosen = new Map();
                const bar = el(section, 'div', '', 'sts-combo-tools sts-floor-bar');
                const apply = button(bar, '确认勾选楼层', () => {
                    const list = group.scripts.slice();
                    const preview = [group.label];
                    for (const [entry, count] of chosen) {
                        const next = withFloorLimit(entry.script, count);
                        if (!next) return notify('warning', '楼层范围无效，请重新选择');
                        list[entry.index] = next;
                        preview.push((entry.script.scriptName || '未命名') + ' · 最近 ' + count + ' 层（最大深度 ' + next.maxDepth + '）');
                    }
                    preview.push('更早的消息不再执行这些美化，原文可能仍然显示。');
                    if (chosen.size) return commit(new Map([[group.type, list]]), '确认修改楼层', preview.join('\n'));
                });
                apply.className += ' sts-btn-primary';
                apply.disabled = true;
                el(bar, 'span', '调整后自动勾选', 'sts-hint');
                batch = { select(entry, count) {
                    if (count == null) chosen.delete(entry);
                    else chosen.set(entry, count);
                    apply.disabled = !chosen.size;
                    apply.textContent = chosen.size ? '确认勾选楼层（' + chosen.size + '）' : '确认勾选楼层';
                } };
            }
            for (const issue of items) renderIssue(section, issue, batch);
        }
    }
    const muted = issues.filter(i => i.ignored);
    if (muted.length) {
        const box = el(card, 'details', '');
        el(box, 'summary', '已忽略 ' + muted.length + ' 项 · 关联配置变化后重新检查');
        for (const i of muted) button(box, '恢复 · ' + name(i.entry) + ' · ' + i.tag, () => toggleIgnore(i));
    }
    if (settings.ignoredRegexIssues.length) {
        button(card, '恢复所有组合提醒', async () => {
            if (!await confirmModal({ title: '恢复所有组合提醒', messageHtml: '包括其他角色和预设的忽略记录。' })) return;
            settings.ignoredRegexIssues = [];
            settings.scannedRegexFingerprints = [];
            saveSettings();
            refresh();
        });
    }

    // Optional only. Bounded display rules are valid without a history filter.
    const templates = [];
    const filtersByTag = new Map();
    for (const e of entries) {
        if (!e.group.allowed || !e.script.markdownOnly || e.script.replaceString) continue;
        const tag = blockInfo(e.script)?.tag.toLowerCase();
        if (!tag) continue;
        if (!filtersByTag.has(tag)) filtersByTag.set(tag, []);
        filtersByTag.get(tag).push(e);
    }
    for (const e of entries) {
        if (!e.active) continue;
        const cleaner = historyCleaner(e.script);
        if (!cleaner) continue;
        const tag = blockInfo(cleaner).tag.toLowerCase();
        const existing = (filtersByTag.get(tag) || []).filter(other =>
            cleaner.placement.some(p => other.script.placement?.includes(p)));
        if (existing.some(x => x.active)) continue;
        templates.push({ e, cleaner, existing });
    }
    if (templates.length) {
        const box = el(card, 'details', '');
        el(box, 'summary', '可选工具 · 隐藏历史标签原文');
        el(box, 'div', '仅在希望隐藏美化范围外的原文时使用。保留原文本身没有问题。', 'sts-hint');
        for (const { e, cleaner, existing } of templates) {
            if (existing.length) {
                for (const c of existing) {
                    el(box, 'div', '已有关闭的同标签规则 · ' + name(c));
                    if (!c.script.promptOnly && c.script.minDepth === cleaner.minDepth && c.script.findRegex === cleaner.findRegex
                        && JSON.stringify(c.script.placement) === JSON.stringify(cleaner.placement) && c.script.maxDepth == null) {
                        button(box, '预览启用', () => change(c, { disabled: false }, '启用历史隐藏规则',
                            cleaner.findRegex + '\n仅显示，从深度 ' + cleaner.minDepth + ' 起隐藏。' + samplePreview(cleaner)));
                    }
                }
                continue;
            }
            button(box, '生成 · ' + name(e), () => commit(new Map([[e.group.type, [...e.group.scripts, cleaner]]]),
                '新增历史隐藏规则', name(e) + '\n在同组末尾追加「' + cleaner.scriptName + '」\n' + cleaner.findRegex
                + '\n从深度 ' + cleaner.minDepth + ' 起替换为空，仅影响显示。' + samplePreview(cleaner)));
        }
    }
    function addPromptFilter(rule) {
        const match = entries.filter(e => e.group.allowed && e.script.promptOnly &&
            e.script.findRegex === rule.findRegex && !e.script.replaceString);
        if (match.some(e => e.active)) return notify('info', '已存在生效的同款规则，请核对深度和作用位置。');
        const detail = rule.findRegex + '\n仅影响发送，过滤所有深度的用户和 AI 消息，可能影响剧情连续性。';
        const candidate = match.find(e => !e.script.markdownOnly && e.script.minDepth == null && e.script.maxDepth == null
            && Array.isArray(e.script.placement) && e.script.placement.length === 2
            && e.script.placement.includes(1) && e.script.placement.includes(2));
        if (candidate) return change(candidate, { disabled: false }, '启用发送过滤', detail);
        if (match.length) return notify('info', '已有不同范围的同款过滤，请先检查「' + name(match[0]) + '」。');
        const group = state.groups[0];
        const script = { id: newRegexId(), scriptName: rule.scriptName,
            findRegex: rule.findRegex, replaceString: '', trimStrings: [], placement: [1, 2],
            disabled: false, markdownOnly: false, promptOnly: true, runOnEdit: false,
            substituteRegex: 0, minDepth: null, maxDepth: null };
        return commit(new Map([[group.type, [...group.scripts, script]]]), '新增全局发送过滤', detail);
    }
    return { addControls, bulk, applyEdits, addPromptFilter };
}
