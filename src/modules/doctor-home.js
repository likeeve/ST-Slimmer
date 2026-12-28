import { monitor, monitoring, session } from '../core/performance.js';
import { getSettings, saveSettings } from '../core/settings.js';
import { doctorPrompt, doctorReport } from '../core/doctor-report.js';

export function mountDoctorHome(host, errors, sample, groups, active, snapshot, showScan, refreshHints) {
    host.className = 'sts-doctor';
    host.innerHTML = `
        <div class="sts-tabs" role="group" aria-label="插件体检">
            <button class="sts-tab" type="button">冲突与占用 <span data-count></span></button>
            <button class="sts-tab" type="button">运行排查 <span data-alert></span></button>
        </div>
        <div data-scan></div>
        <div data-runtime>
            <div data-enable>
                <div class="sts-hint"><strong>聊天卡顿检测</strong><br>开启后会记录卡顿和报错，切到后台暂停。可在总览关闭。</div>
                <button type="button" class="sts-btn sts-btn-sm sts-btn-primary">开启运行监测</button>
            </div>
            <details data-output>
                <summary>复制插件报告</summary>
                <div class="sts-hint">含插件清单、操作类型和报错位置。复制给 AI 会附上提问，请核对后再分享。</div>
                <textarea readonly aria-label="插件报告预览" rows="8"></textarea>
                <div class="sts-sample-controls">
                    <button type="button" class="sts-btn sts-btn-sm">更新预览</button>
                    <button type="button" class="sts-btn sts-btn-sm">复制报告</button>
                    <button type="button" class="sts-btn sts-btn-sm">复制给 AI</button>
                </div>
                <div role="status"></div>
            </details>
        </div>`;
    const [left, right] = host.querySelectorAll('.sts-tab');
    const scan = host.querySelector('[data-scan]');
    const runtime = host.querySelector('[data-runtime]');
    const enable = host.querySelector('[data-enable]');
    const output = host.querySelector('[data-output]');
    const alert = right.querySelector('[data-alert]');
    output.before(sample.panel, errors.panel, groups);
    runtime.className = 'sts-runtime';
    const preview = output.querySelector('textarea');
    const status = output.querySelector('[role=status]');
    const [update, copy, ai] = output.querySelectorAll('button');
    let text = '', stale = false;
    function markChanged() {
        if (!output.open || stale) return;
        stale = true;
        status.textContent = '有新记录，请先更新预览。';
        copy.disabled = ai.disabled = true;
    }
    update.onclick = () => {
        stale = false;
        copy.disabled = ai.disabled = false;
        status.textContent = session.pluginSample?.running ? '检测还没结束，当前仅为临时结果。' : '';
        preview.value = text = doctorReport({ data: session, enabled: monitoring(), ...snapshot() });
    };
    async function write(withPrompt) {
        if (stale || !text) return;
        const value = withPrompt ? doctorPrompt + '\n\n' + text : text;
        preview.value = value;
        try {
            await navigator.clipboard.writeText(value);
            if (!stale && preview.value === value) status.textContent = withPrompt ? '已复制报告和提问，请粘贴到 AI 对话。' : '已复制报告。';
        } catch {
            if (stale || preview.value !== value) return;
            preview.select();
            status.textContent = '请手动复制上方选中的内容。';
        }
    }
    copy.onclick = () => write(false);
    ai.onclick = () => write(true);

    output.ontoggle = () => {
        if (output.open) update.onclick();
        else preview.value = text = '';
    };
    function syncMonitor() {
        const enabled = monitoring();
        enable.hidden = enabled;
        sample.panel.hidden = errors.panel.hidden = !enabled;
        const count = enabled ? session.errors.size : 0;
        alert.textContent = active ? '排查中' : count ? count + ' 类异常' :
            session.pluginSample?.running ? '检测中' : session.pluginSample ? '已有结果' : '';
        alert.classList.toggle('sts-doctor-warning', Boolean(count && !active));
    }
    function clearPreview() {
        output.open = false;
        preview.value = text = '';
    }
    errors.onSummary = () => {
        syncMonitor();
        if (monitoring()) markChanged();
        else clearPreview();
    };
    errors.onRecordsChanged = () => { markChanged(); refreshHints(); };
    let lastSample = session.pluginSample, running = lastSample?.running, comparison = session.comparison;
    sample.onSummary = () => {
        syncMonitor();
        const next = session.pluginSample;
        if (lastSample === next && running === next?.running && comparison === session.comparison) return;
        lastSample = next;
        running = next?.running;
        comparison = session.comparison;
        // 主动清空后立即释放旧预览，避免复制已经清除的数据。
        if (!next && !comparison) clearPreview();
        else markChanged();
        refreshHints();
    };
    syncMonitor();
    enable.querySelector('button').onclick = () => {
        getSettings().performanceEnabled = true;
        saveSettings();
        monitor(true);
    };
    function select(first) {
        scan.hidden = !first;
        runtime.hidden = first;
        alert.hidden = !first;
        if (first) errors.collapse();
        for (const button of [left, right]) {
            const selected = (button === left) === first;
            button.classList.toggle('active', selected);
            button.setAttribute('aria-pressed', String(selected));
        }
        if (first) clearPreview();
        else sample.onShow();
        showScan(first);
        const body = host.closest('.sts-modal-body');
        if (body) body.scrollTop = 0;
    }
    left.onclick = () => select(true);
    right.onclick = () => select(false);
    if (active) {
        scan.innerHTML = '<p>分组排查期间插件开关会临时变化，请恢复后再扫描。</p><button type="button" class="sts-btn">继续排查或恢复开关</button>';
        scan.querySelector('button').onclick = () => select(false);
    }
    select(!active);
    return {
        scan,
        setCount(count) { left.querySelector('[data-count]').textContent = count ?? ''; },
        invalidateReport: clearPreview,
    };
}
