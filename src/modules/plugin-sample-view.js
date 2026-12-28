import { monitoring, session, subscribePerformance, startPluginSample, stopPluginSample, clearPluginSample,
    keepFirstSample, endComparison, comparisonReady } from '../core/performance.js';
import { compareSamples, comparisonIssue, disabledPlugins, switchChanges } from '../core/sample-comparison.js';
import { getSTContext } from '../core/context.js';
import { sampleElapsed, sampleDiagnosis, sceneCoverage, frameSummary, sampleRanking, sampleSummary, sampleNote, sceneSummary, msLabel } from '../core/plugin-sampling.js';
import { traceSummary } from '../core/callback-trace.js';
import { behaviorSummary } from '../core/plugin-behavior.js';

export function createPluginSampleView(getExtensions) {
    const view = {};
    const panel = document.createElement('section');
    panel.className = 'sts-plugin-sample';
    panel.innerHTML = `
        <div class="sts-diag-heading"><strong>聊天卡顿检测</strong><span data-time></span></div>
        <div class="sts-sample-result" role="status"></div>
        <progress hidden aria-label="检测进度"></progress>
        <div class="sts-hint sts-sample-tip"></div>
        <div class="sts-sample-controls" data-actions>
            <button type="button" class="sts-btn sts-btn-sm" data-stop>提前结束</button>
            <button type="button" class="sts-btn sts-btn-sm sts-btn-primary" data-again></button>
            <button type="button" class="sts-btn sts-btn-sm" data-end>结束对比并清除首次记录</button>
            <button type="button" class="sts-btn sts-btn-sm" data-keep>保存这次做对比</button>
            <button type="button" class="sts-btn sts-btn-sm" data-retry aria-expanded="false">重新检测</button>
            <button type="button" class="sts-btn sts-btn-sm" data-clear>清空结果</button>
        </div>
        <div data-setup>
            <div class="sts-sample-controls">
                <button type="button" class="sts-btn sts-btn-sm sts-btn-primary" data-seconds="30">开始检测 30 秒</button>
                <button type="button" class="sts-btn sts-btn-sm" data-seconds="60">测 60 秒</button>
            </div>
            <label class="sts-hint sts-trace-option"><input type="checkbox" autocomplete="off">
                <span>同时排查插件影响（额外抽查，略增负担）</span>
            </label>
        </div>
        <details hidden><summary>查看检测数据</summary>
            <div class="sts-hint sts-compare-note"></div>
            <div class="sts-sample-controls" data-sort hidden>
                <button type="button" class="sts-btn sts-btn-sm" data-mode="ms">按耗时排</button>
                <button type="button" class="sts-btn sts-btn-sm" data-mode="frames">按卡顿关联次数排</button>
            </div>
            <div class="sts-sample-ranking"></div>
            <div class="sts-sample-summary"></div>
            <div class="sts-hint sts-sample-note"></div>
        </details>`;
    const find = selector => panel.querySelector(selector);
    const title = find('[data-time]'), tip = find('.sts-sample-tip'), progress = find('progress');
    const result = find('.sts-sample-result'), details = find('details');
    const summary = find('.sts-sample-summary'), list = find('.sts-sample-ranking');
    const setup = find('[data-setup]'), retry = find('[data-retry]'), trace = find('input');
    const stop = find('[data-stop]'), clear = find('[data-clear]');
    const keep = find('[data-keep]'), again = find('[data-again]'), end = find('[data-end]');
    const note = find('.sts-compare-note');
    keep.onclick = keepFirstSample;
    end.onclick = endComparison;
    again.onclick = () => {
        const first = session.comparison?.first;
        if (first) startPluginSample(first.duration / 1000, first.trace);
    };
    function showSetup(open) {
        setup.hidden = !open;
        retry.setAttribute('aria-expanded', String(open));
        retry.textContent = open ? '收起选项' : '重新检测';
    }
    retry.onclick = () => showSetup(setup.hidden);
    for (const button of panel.querySelectorAll('[data-seconds]')) button.onclick = () => {
        startPluginSample(Number(button.dataset.seconds), trace.checked);
    };
    stop.onclick = stopPluginSample;
    clear.onclick = clearPluginSample;
    find('.sts-sample-note').textContent = sampleNote;
    let previous, mode = 'ms';
    const sort = find('[data-sort]');
    for (const button of sort.children) button.onclick = () => {
        const data = session.pluginSample;
        if (!data?.attributed || data.running) return;
        mode = button.dataset.mode;
        renderRanking(data, getExtensions());
    };
    function showDetails() {
        if (!details.open || details.hidden || summary.textContent) return;
        const data = session.pluginSample;
        if (!data || data.running) return;
        const current = data.against && sampleDiagnosis(data);
        const comparison = current && compareSamples(data.against, data);
        summary.textContent = [...(comparison ? [comparison.finding] : []), ...(current ? ['本次单独检测', current.title, current.finding] : []),
            sceneCoverage(data), ...sampleSummary(data), ...traceSummary(data.trace)].join('\n');
        if (data.attributed) renderRanking(data, getExtensions());
    }
    details.ontoggle = showDetails;

    function renderRanking(data, extensions) {
        const rows = sampleRanking(data, mode);
        sort.hidden = rows.length < 2;
        for (const button of sort.children) {
            button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
            button.classList.toggle('sts-btn-primary', button.dataset.mode === mode);
        }
        const names = new Map(extensions.map(e => [e.folderSlug, e.displayName]));
        list.replaceChildren(...rows.map((row, index) => {
            const item = document.createElement('div');
            item.className = 'sts-sample-item';
            const label = names.get(row.plugin) || row.plugin;
            const header = document.createElement('div');
            const name = document.createElement('strong');
            name.textContent = (index + 1) + '. ' + label;
            const total = document.createElement('b');
            total.textContent = mode === 'ms' ? msLabel(row.ms) : row.frames + ' 帧';
            header.append(name, total);
            const bar = document.createElement('span');
            bar.style.width = (row[mode] / Math.max(rows[0][mode], 0.001) * 100) + '%';
            const detail = document.createElement('div');
            detail.className = 'sts-hint';
            detail.textContent = (label !== row.plugin ? row.plugin + ' · ' : '') +
                (mode === 'ms' ? '涉及 ' + row.frames + ' 帧' : '累计 ' + msLabel(row.ms)) + ' · 单次最长 ' + msLabel(row.peak) + '\n' + sceneSummary(row) +
                (row.forced ? '\n脚本耗时中有 ' + msLabel(row.forced) + ' 用于重新计算界面' : '');
            item.append(header, bar, detail);
            return item;
        }));
    }

    // 沿用运行监测的节拍。切走后停止更新进度条，切回时补一次。
    function tick(data) {
        if (!data?.running || panel.parentElement?.hidden || panel.hidden) return;
        const left = Math.max(0, Math.ceil((data.limit - sampleElapsed(data, performance.now())) / 1000));
        const text = data.since == null ? '已暂停' : '还剩 ' + left + ' 秒';
        if (title.textContent === text) return;
        title.textContent = text;
        progress.max = data.limit / 1000;
        progress.value = progress.max - left;
    }
    view.onShow = () => tick(session.pluginSample);
    function refresh() {
        const data = session.pluginSample;
        const enabled = monitoring(), supported = enabled && session.capabilities.frames;
        const extensions = getExtensions();
        const comparison = session.comparison;
        const first = comparison?.first;
        const running = !!data?.running;
        const ready = !!first && supported && !running && comparisonReady();
        tick(data);
        if (previous && previous.data === data && previous.since === data?.since &&
            previous.running === running && previous.extensions === extensions &&
            previous.comparison === comparison && previous.ready === ready &&
            previous.enabled === enabled && previous.supported === supported) return;
        const changed = previous?.data !== data || previous?.comparison !== comparison;
        previous = { data, since: data?.since, running, enabled, supported, extensions, comparison, ready };
        const done = !!data && !running;
        const issue = done && comparisonIssue(data);
        stop.hidden = progress.hidden = !running;
        clear.hidden = !done || !!first;
        keep.hidden = !done || !!first || !!issue;
        retry.hidden = !done || !!first || !supported;
        again.hidden = !first || running || !supported;
        end.hidden = !first || running;
        again.disabled = !ready;
        if (changed || running || !done || !supported) showSetup(supported && !data && !first);
        if (changed) trace.checked = false;
        if (changed || !done) details.open = false;
        details.hidden = !done;
        sort.hidden = true;
        list.replaceChildren();
        summary.textContent = note.textContent = result.textContent = tip.textContent = '';
        if (!running) title.textContent = '';
        if (first && !running) {
            again.textContent = !ready ? '等待酒馆加载完成…' :
                '再测 ' + first.duration / 1000 + ' 秒做对比' + (first.trace ? '（含抽查）' : '');
        }
        if (running) {
            tip.textContent = data.since == null ? '回到前台后继续检测。' :
                '关掉面板，重复刚才会卡的操作。请勿刷新页面。';
        } else if (first && !data?.against) {
            const changes = switchChanges(first.disabled, disabledPlugins(getSTContext()));
            result.textContent = '第一次测了 ' + first.duration / 1000 + ' 秒，画面变慢 ' + first.frames + ' 次。';
            if (changes.count !== 0) result.append('\n' + changes.text);
            tip.textContent = !supported ? '当前浏览器无法复测。' :
                changes.count > 1 ? '请只保留一处开关变化，再回到同一段聊天复测。' :
                changes.count === 1 ? '回到同一段聊天，重复刚才的操作。测完记得恢复开关。' :
                '手动改一个插件开关，在当前标签页刷新后回到同一段聊天。';
            if (supported && !comparison.saved) tip.textContent = '刷新会丢失首次记录，只能对比即时生效的改动。';
        } else if (done) {
            title.textContent = (data.elapsed < 1000 ? '不足 1' : Math.round(data.elapsed / 1000)) + ' 秒';
            const name = id => extensions.find(e => e.folderSlug === id)?.displayName || id;
            const diagnosis = data.against ? compareSamples(data.against, data) : sampleDiagnosis(data, name);
            const headline = document.createElement('strong');
            headline.textContent = data.elapsed < 1000 && !data.against && diagnosis.smooth ? '检测时间太短，暂时无法判断' : diagnosis.title;
            result.append(headline);
            if (data.against) {
                const comparable = !issue && !diagnosis.differentScenes && data.against.duration === data.limit && data.against.trace === !!data.trace;
                result.append('\n' + (comparable ? '画面变慢 ' + data.against.frames + ' 次 → ' + data.frames + ' 次' : diagnosis.finding));
                tip.textContent = diagnosis.tip;
            } else {
                const evidence = [frameSummary(data), !diagnosis.smooth && diagnosis.finding].filter(Boolean);
                if (data.trace?.signals?.size) {
                    evidence.push(behaviorSummary(data.trace, name)[0]);
                }
                if (evidence.length) result.append('\n' + evidence.join('\n'));
                tip.textContent = diagnosis.smooth ? (data.elapsed < 1000 ? '建议测满 30 秒。' : '') : diagnosis.tip;
                if (diagnosis.smooth && data.elapsed >= 1000 && !data.observed) tip.textContent = sceneCoverage(data);
                if (issue) note.textContent = issue;
                if (changed && diagnosis.retryTrace && supported) showSetup(true);
            }
        } else {
            tip.textContent = supported ? '开始后重复会卡的操作，例如发送消息或切换聊天。查闲置卡顿时，保持页面在前台即可。'
                : '当前浏览器无法按插件检测，可在总览查看页面波动。';
        }
        if (done) {
            find('summary').textContent = data.attributed ? '查看插件排行和检测数据' : '查看检测数据';
            showDetails();
        }
        view.onSummary?.();
    }
    view.panel = panel;
    view.dispose = subscribePerformance(refresh);
    return view;
}
