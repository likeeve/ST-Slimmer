import { getSTContext, isGenerating, EXTENSION_ID, notify, safeImport } from '../core/context.js';
import { session } from '../core/performance.js';
import { pluginGroups, groupsStillSafe, startCheck, startQuick, quickRange, quickRound, suggestedGroup, nextCheck, validCheck, validBackup, paused, targetSwitches,
    startFocused, continueCombination, prioritizeGroups,
    sameSwitches, restoreSwitches, sampleForCheck } from '../core/group-check.js';
import { commitCheck, needsReload, savingCheck } from '../core/group-save.js';

const tasks = {
    control: '先暂停选中的插件，看看问题会不会消失。',
    left: '先试其中一半，缩小范围。',
    right: '刚才那一半没出现问题，换另一半试试。',
    joint: '分开测试都正常，再一起打开试试。',
    subtract: '试着少开一部分，看看是否必须一起开才出问题。',
    single: '打开这一组，看看问题会不会回来。',
    verifyOff: '再暂停一次，确认问题能消失。',
    verifyOn: '最后再开回来，确认问题能复现。',
};

function outcome(state, names) {
    if (state.result === 'outside') return '暂停所选插件后问题还在。这次没法缩小范围。请检查保留的插件、主题或酒馆本身。';
    if (state.result === 'unstable') return '前后结果不一致，暂时无法确定。先恢复开关，等问题能稳定重现时再试。';
    if (state.result === 'limit') return '测试轮数较多，先休息一下。这次还不能确定原因，可以缩小选择范围再试。';
    const ids = state.pool.flatMap(i => state.groups[i]);
    const title = state.pool.length > 1 ? '这些组一起开启时更容易出现问题' :
        ids.length > 1 ? '问题跟这一组有关，组内插件互相依赖，无法单独判断' : '这个插件值得优先检查';
    const result = state.pool.map(i => '「' + names(state.groups[i]) + '」').join(' + ');
    if (state.result === 'combined') return state.pool.length === 2 ?
        '疑似冲突：' + result + '。在所选范围内，两组都关或只开一组时正常，一起开时出现问题。' :
        '在所选范围内，只开' + result + '就能复现。仍在运行的其他功能也可能有影响。';
    return title + '：' + result + '。最后两轮暂停后正常，重新开启后又出现问题。保留的功能也可能参与，先恢复原开关，再检查相关设置或更新。';
}

function element(parent, tag, text, className = 'sts-hint') {
    const el = document.createElement(tag);
    el.className = className;
    if (text) el.textContent = text;
    parent.append(el);
    return el;
}

export function showGroupCheck(panel, loadList, initialList, blocked, setSummary = () => {}, findings = []) {
    const settings = getSTContext()?.extensionSettings;
    const state = settings?.[EXTENSION_ID]?.groupCheck ?? null;
    const actual = Array.isArray(settings?.disabledExtensions) ? [...settings.disabledExtensions] : [];
    let busy = false;
    const labels = new Map(initialList.map(e => [e.rawName, e.displayName]));
    if (Array.isArray(state?.titles)) {
        for (const item of state.titles) {
            if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') labels.set(item[0], item[1]);
        }
    }
    const names = ids => ids.map(id => labels.get(id) || id.replace(/^third-party\//, '')).join('、') || '无';
    const line = text => element(panel, 'div', text);
    function reset(title) {
        setSummary(null);
        panel.replaceChildren();
        element(panel, 'strong', title, '');
    }
    function button(text, action, primary = false) {
        const btn = element(panel, 'button', text, 'sts-btn sts-btn-sm' + (primary ? ' sts-btn-primary' : ''));
        btn.type = 'button';
        btn.onclick = async () => {
            if (busy) return;
            busy = true;
            panel.querySelector('[role=status]')?.remove();
            btn.disabled = true;
            try { await action(); }
            catch (error) { element(panel, 'div', error.message || '操作失败，请重试。', 'sts-doctor-warning').setAttribute('role', 'status'); }
            finally { btn.disabled = false; busy = false; }
        };
        return btn;
    }
    function more(label) {
        const details = element(panel, 'details', '', '');
        element(details, 'summary', label, '');
        return details;
    }
    function history(data, conclusion = ['排查尚未结束。']) {
        const details = more('查看每轮结果');
        setSummary(() => [...conclusion, ...historyLines(data)]);
        details.ontoggle = () => {
            if (!details.open || details.childElementCount > 1) return;
            for (const text of historyLines(data)) element(details, 'div', text);
        };
    }
    function historyLines(data) {
        const lines = [];
        const base = data.log[0].sample;
        data.log.forEach(({ on, sample, problem }, i) => {
            const ids = on.flatMap(n => data.groups[n]);
            const label = i ? '第 ' + i + ' 轮' : '开始前';
            lines.push(label + ' · ' + (problem ? '有问题' : '正常') +
                (ids.length ? ' · 本次测试中开启了 ' + names(ids) : ' · 所选插件均已暂停'));
            if (!sample) return;
            const same = base && base.duration === sample.duration && base.trace === sample.trace;
            const delta = same ? sample.frames - base.frames : 0;
            const change = !i ? '' : !same ? '（没有同条件的初始检测）' :
                !delta ? '（和开始前一样）' : '（比开始前' + (delta > 0 ? '多' : '少') + Math.abs(delta) + ' 次）';
            lines.push(sample.duration / 1000 + ' 秒' + (sample.trace ? '进阶' : '普通') +
                '检测，画面变慢 ' + sample.frames + ' 次' + change + '，其中至少 100 毫秒的有 ' + sample.severe + ' 次。' +
                (sample.frames ? '最慢一次 ' + sample.longest + ' 毫秒。' : ''));
        });
        return lines;
    }
    function guard() {
        if (isGenerating()) throw Error('请等回复生成结束再操作。');
        if (session.pluginSample?.running) throw Error('请先等聊天卡顿检测结束。');
        if (blocked()) throw Error('请先等扫描完成，或在「冲突与占用」取消待执行的操作。');
        if (savingCheck()) throw Error('正在保存，请稍等。');
    }
    async function apply(next, discardInvalid = false) {
        guard();
        if (next) {
            const list = await loadList(!state);
            if ((state || list.length) && !groupsStillSafe(next, list)) throw Error('插件清单或依赖变了。请先核对开关，再重新开始。');
        }
        // 官方酒馆的即时保存会等待写入完成。只在操作时取已加载的主模块。
        const direct = !getSTContext()?.saveSettings && import.meta.url.includes('/scripts/extensions/third-party/')
            ? (await safeImport('../../../../../../script.js'))?.saveSettings : null;
        guard();
        if (!panel.isConnected) return;
        const status = line('正在保存，请稍等…');
        status.setAttribute('role', 'status');
        try {
            const ctx = getSTContext();
            const saveContext = direct ? { extensionSettings: ctx.extensionSettings, eventSource: ctx.eventSource,
                eventTypes: ctx.eventTypes || ctx.event_types, saveSettings: direct } : ctx;
            await commitCheck(saveContext, state, next, actual, undefined, discardInvalid);
        } finally { status.remove(); }
        if (!panel.isConnected) {
            notify('info', '插件开关已保存，请刷新酒馆后再使用。');
            return;
        }
        if (!isGenerating() && !session.pluginSample?.running) location.reload();
        else {
            reset('已保存，刷新酒馆后生效');
            button('刷新酒馆', () => { guard(); location.reload(); });
        }
    }
    function restore() {
        const target = restoreSwitches(state, actual);
        if (!sameSwitches(actual, targetSwitches(state))) {
            line('排查期间开关变了。只会重新开启仍由管家暂停的插件，保留其他改动。');
            line('将重新开启：' + names(actual.filter(id => !target.includes(id))));
        }
        line('恢复会清除排查记录，请先保存需要的内容。');
        button('恢复原开关并刷新', () => apply(null));
    }
    function preview(next, back) {
        const quick = next.phase === 'quick';
        reset(next.phase === 'done' ? '排查结果' : (quick ? '快速排查 · ' : next.phase === 'combine' ? '组合排查 · ' : '') + '第 ' + next.log.length + ' 轮 · 确认开关');
        if (next.phase === 'done') {
            const conclusion = [];
            if (next.result === 'shortlist' || next.result === 'difference') {
                const { good, bad, remaining } = quickRange(next);
                const candidates = next.groups.slice(Math.max(0, good), bad);
                const label = candidates.map(group => '「' + names(group) + '」').join('、');
                if (!remaining) {
                    conclusion.push('其他开关相同时，开启' + label + '有问题，暂停后正常。');
                    conclusion.push(good > 0 ? '可能还和其他插件有关。' : '所选范围内只开这一组就能复现。');
                } else {
                    conclusion.push(good < 0 ? '选中的插件里只开下面 ' + bad + ' 组时问题仍在。还没测到正常状态，原因也可能在范围之外。' :
                        '从正常到出现问题，两次只差下面 ' + candidates.length + ' 组。先看其中哪些和出问题的功能有关。');
                    conclusion.push(label);
                    conclusion.push('可以到这里就停。继续缩小范围最多还要测 ' + remaining + ' 轮。');
                }
            } else conclusion.push(outcome(next, names));
            for (const text of conclusion) line(text);
            history(next, conclusion);
            if (next.result === 'difference' && quickRange(next).good > 0) {
                button('继续查找冲突插件', () => preview(continueCombination(next), () => preview(next, back)), true);
            }
            if (next.result === 'shortlist') button('再缩小一轮', () => preview(quickRound(next), () => preview(next, back)));
            button('重新回答', back);
            restore();
            return;
        }
        if (next.phase === 'combine') {
            const ids = next.current.flatMap(i => next.groups[i]);
            line(!ids.length ? '先确认选中的插件全关后是否正常。' :
                next.current.length <= 2 ? '所选范围内只开启：' + names(ids) : '再试一组搭配，看看问题会不会出现。');
        } else if (!quick) line(tasks[next.phase]);
        const target = targetSwitches(next);
        const off = target.filter(x => !actual.includes(x));
        const on = actual.filter(x => !target.includes(x));
        for (const [label, ids] of [['将暂停', off], ['将重新开启', on]]) {
            if (ids.length > 5) element(more(label + ' ' + ids.length + ' 个插件'), 'div', names(ids));
            else if (ids.length) line(label + '：' + names(ids));
        }
        const sample = next.log.at(-1).sample;
        if (sample) line('已附上本次检测结果。');
        if (!state) line('只用一个酒馆标签页。原开关和进度将随酒馆设置保存，恢复时清除。');
        line('请先保存内容，刷新后重复刚才的操作。');
        button('应用本轮开关并刷新', () => apply(next), true);
        button('返回上一步', back);
        if (state) restore();
    }
    function round() {
        if (!validBackup(state)) {
            reset('无法读取排查记录');
            line('请在酒馆扩展管理里核对开关。管家不会根据损坏的记录改动插件。');
            line('当前关闭：' + names(actual));
            button('已核对，只清除损坏的记录并刷新', () => apply(null, true));
            return;
        }
        if (!validCheck(state) || state.phase === 'done') {
            reset('排查无法继续，开关备份仍在');
            line('将重新开启：' + names(paused(state).filter(id => actual.includes(id))));
            restore();
            return;
        }
        reset((state.phase === 'quick' ? '快速排查' : state.phase === 'combine' ? '组合排查' : '完整排查') + ' · 第 ' + state.log.length + ' 轮');
        if (needsReload()) {
            line('设置已保存，请刷新后再回答。');
            button('刷新酒馆', () => { guard(); location.reload(); }, true);
        } else if (sameSwitches(actual, targetSwitches(state))) {
            const off = paused(state);
            const switches = more('已暂停 ' + off.length + ' 个插件 · 查看开关');
            element(switches, 'div', '测试中开启：' + names(state.current.flatMap(i => state.groups[i])));
            element(switches, 'div', '暂时关闭：' + names(off));
            line('重复刚才的操作后，问题还在吗？');
            const first = state.log[0].sample;
            if (first && state.phase !== 'quick') line('想对比卡顿，可先再测 ' + first.duration / 1000 + ' 秒' + (first.trace ? '（含抽查）' : '') + '。');
            for (const problem of [true, false]) button(problem ? '问题还在' : '已经正常', () => {
                guard();
                preview(nextCheck(state, problem, sampleForCheck(session.pluginSample, getSTContext())), round);
            }, true);
            const retry = button('没试出来', () => {
                const tip = element(panel, 'div', '本轮未记结果，可以再试。要测的功能也没了？请恢复开关，重新选择时保留提供该功能的插件。');
                tip.setAttribute('role', 'status');
                retry.after(tip);
            });
        }
        history(state);
        restore();
    }
    function choose(groups, chosen, hint) {
        reset('智能分组排查');
        line('勾选可以暂停的插件。复现问题必需的插件请保留。');
        let hintButton;
        if (hint && groups.length > 1) {
            line(hint.reason + '「' + names(['third-party/' + hint.plugin]) + '」。');
            hintButton = button('先暂停这组', () => begin(startFocused));
        }
        const bar = element(panel, 'div', '', 'sts-group-bar');
        const summary = element(bar, 'span', '');
        const toggle = element(bar, 'button', '', 'sts-btn sts-btn-sm');
        toggle.type = 'button';
        const list = element(panel, 'div', '', 'sts-group-options');
        const boxes = [];
        for (const group of groups) {
            const label = element(list, 'label', '', 'sts-hint');
            const box = element(label, 'input', '', '');
            box.type = 'checkbox';
            box.checked = chosen.has(group);
            boxes.push(box);
            box.onchange = () => {
                if (box.checked) chosen.add(group);
                else chosen.delete(group);
                update();
            };
            label.append(names(group));
        }
        toggle.onclick = () => {
            const select = !chosen.size;
            groups.forEach((group, i) => {
                boxes[i].checked = select;
                if (select) chosen.add(group);
                else chosen.delete(group);
            });
            update();
        };
        const quick = button('', () => begin(startQuick), true);
        const full = button('完整排查（多轮验证）', () => begin(startCheck));
        button('取消', intro);
        function update() {
            const count = chosen.size;
            quick.disabled = full.disabled = !count;
            if (hintButton) hintButton.disabled = !chosen.has(hint.group);
            toggle.textContent = count ? '取消全选' : '全选';
            summary.textContent = '已选 ' + count + ' 组';
            quick.textContent = count ? '快速排查（先测 ' + (count === 1 ? '1' : '1～2') + ' 轮）' : '快速排查';
        }
        update();
        function begin(start, selected = groups.filter(g => chosen.has(g))) {
            guard();
            const first = start(selected, actual, sampleForCheck(session.pluginSample, getSTContext()), hint?.group);
            first.titles = selected.flat().filter(id => labels.has(id) && labels.get(id) !== id.slice('third-party/'.length))
                .map(id => [id, labels.get(id).slice(0, 100)]);
            preview(first, () => choose(groups, chosen, hint));
        }
    }
    async function loadChoices() {
        guard();
        const entries = await loadList();
        if (!panel.isConnected) return;
        if (!entries.length || entries.some(e => !e.isDisabled && e.manifestMissing)) throw Error('插件清单不完整，暂时无法安全分组。请检查连接后重试。');
        for (const e of entries) labels.set(e.rawName, e.displayName);
        const groups = prioritizeGroups(pluginGroups(entries), session.errors, session.pluginSample, findings);
        if (!groups.length) throw Error('没有可以暂时关闭的第三方插件。');
        choose(groups, new Set(groups), suggestedGroup(groups, session.errors, session.pluginSample));
    }
    function intro() {
        reset('智能分组排查');
        line('卡顿、界面错位或按钮失灵时，分批暂停插件，刷新后再试。');
        button('选择插件', loadChoices);
    }
    if (state) round();
    else return loadChoices().catch(error => {
        intro();
        line(error.message || '读取插件列表失败，请重试。').setAttribute('role', 'status');
    });
}
