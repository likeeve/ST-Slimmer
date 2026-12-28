import { monitoring, session, subscribePerformance } from '../core/performance.js';
import { errorPanelData, errorKind, errorPrompt, errorRows } from '../core/plugin-errors.js';

// 复用运行监测的发布节奏，异常风暴中不为每次报错刷新界面。
export function createPluginErrorView(getExtensions) {
    const view = {};
    const panel = document.createElement('section');
    panel.className = 'sts-plugin-errors';
    panel.innerHTML = `
        <div class="sts-diag-heading"><strong>页面异常记录</strong>
            <span data-empty>暂无异常</span>
            <button type="button" class="sts-doctor-warning" data-toggle hidden aria-expanded="false"></button>
        </div>
        <div class="sts-error-intro"></div>
        <div hidden data-records>
            <div class="sts-error-list"></div>
            <details><summary>查看技术详情</summary><div class="sts-hint">仅记录前台异常，最多保留 20 类。30 分钟没再发生就会移除。</div><div class="sts-hint" data-technical></div></details>
            <div class="sts-sample-controls">
                <button type="button" class="sts-btn sts-btn-sm" data-copy>复制异常摘要给 AI</button>
            </div>
            <div role="status"></div>
        </div>`;
    const empty = panel.querySelector('[data-empty]');
    const note = panel.querySelector('.sts-error-intro');
    const toggle = panel.querySelector('[data-toggle]');
    toggle.title = '展开或收起异常详情';
    const records = panel.querySelector('[data-records]');
    const details = records.querySelector('details');
    const technical = records.querySelector('[data-technical]');
    const copy = panel.querySelector('[data-copy]');
    const status = panel.querySelector('[role=status]');
    const list = panel.querySelector('.sts-error-list');
    let lastExtensions, names, lastInfo, lastInfoCount, previous;
    const update = (el, text) => {
        if (el.textContent !== text) el.textContent = text;
    };
    function expand(open) {
        records.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        if (!open) {
            details.open = false;
            technical.replaceChildren();
            status.replaceChildren();
        }
        refresh();
    }
    toggle.onclick = () => expand(records.hidden);
    view.collapse = () => { if (!records.hidden) expand(false); };
    details.ontoggle = () => {
        if (details.open) refresh();
        else {
            previous = undefined;
            technical.replaceChildren();
        }
    };

    let lastRecord, lastCount, lastSize;
    function refresh() {
        const enabled = monitoring();
        const count = session.errors.size;
        let record;
        for (const group of session.errors.values()) record = group;
        const latest = record?.info;
        if (record !== lastRecord || record?.count !== lastCount || count !== lastSize) {
            lastRecord = record;
            lastCount = record?.count;
            lastSize = count;
            view.onRecordsChanged?.();
        }
        if (view.count !== count || view.enabled !== enabled) {
            view.count = count;
            view.enabled = enabled;
            empty.hidden = !!count;
            toggle.hidden = !enabled || !count;
            view.onSummary?.();
        }
        if (!enabled || !count) {
            if (!records.hidden) {
                records.hidden = true;
                details.open = false;
                toggle.setAttribute('aria-expanded', 'false');
                technical.replaceChildren();
                status.replaceChildren();
            }
            if (list.childElementCount) list.replaceChildren();
            lastExtensions = names = lastInfo = previous = undefined;
            update(note, '');
            return;
        }
        update(toggle, count + ' 类异常' + (records.hidden ? ' ▾' : ' ▴'));
        const extensions = getExtensions();
        if (records.hidden) {
            previous = undefined;
            if (latest !== lastInfo || lastExtensions !== extensions || lastInfoCount !== record.count) {
                lastInfo = latest;
                lastInfoCount = record.count;
                lastExtensions = extensions;
                names = undefined;
                const label = latest.plugin && (extensions.find(e => e.folderSlug === latest.plugin)?.displayName || latest.plugin);
                update(note, (label ? label + ' · ' : '') + errorKind(latest) + ' × ' + record.count);
            }
            return;
        }
        lastInfo = undefined;
        update(note, '');
        const event = session.events.at(-1);
        const time = performance.now();
        // 没有新报错、相邻波动或即将移出一分钟窗口的计数时，不重新整理明细。
        if (previous && previous.latest === latest && previous.total === record.count && previous.count === count &&
            previous.event === event && previous.eventCount === session.events.length &&
            previous.open === details.open && lastExtensions === extensions && time < previous.expires) return;
        if (!names || lastExtensions !== extensions) {
            lastExtensions = extensions;
            names = new Map(extensions.map(ext => [ext.folderSlug, ext.displayName]));
        }
        const { cards: rows, report, expires } = errorPanelData(session, names, details.open, time);
        previous = { latest, total: record.count, count, event, eventCount: session.events.length, open: details.open, expires };
        rows.forEach((row, index) => {
            let block = list.children[index];
            if (!block) {
                block = document.createElement('div');
                block.innerHTML = '<strong></strong><div class="sts-hint"></div><div></div><div class="sts-error-tip"></div><div class="sts-hint"></div>';
                list.append(block);
            }
            const [heading, times, finding, tip, nearby] = block.children;
            update(heading, row.title);
            update(times, row.times);
            update(finding, row.finding);
            update(tip, row.tip);
            update(nearby, row.nearby);
        });
        while (list.childElementCount > rows.length) list.lastChild.remove();
        if (details.open) update(technical, report);
    }

    copy.onclick = async () => {
        const text = errorPrompt(errorRows(session));
        if (!text) return;
        try {
            await navigator.clipboard.writeText(text);
            if (monitoring()) status.textContent = '已复制，请核对插件名和文件名后再分享。';
        } catch {
            if (!monitoring()) return;
            const input = document.createElement('textarea');
            input.readOnly = true;
            input.value = text;
            status.replaceChildren('请手动复制下方内容，粘贴到 AI 对话里。', input);
            input.select();
        }
    };
    view.panel = panel;
    view.dispose = subscribePerformance(refresh);
    return view;
}
