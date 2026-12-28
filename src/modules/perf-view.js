import { getSettings, saveSettings } from '../core/settings.js';
import { historyState } from '../core/perf-history.js';
import { safeAsync } from '../core/context.js';
import { applySafeThemeVariables } from '../core/ui-modal.js';
import { baseline, compareVersions, stableVersion } from '../core/tavern-version.js';
import { monitor, monitoring, subscribePerformance, session, series, describe, loadStats, readChat } from '../core/performance.js';

// 每秒替换文本节点会触发页面上的子树监听器，甚至让监测自身制造长帧。
// 仅用于内容为纯文本的监测字段，保留原节点并跳过未变化的值。
function updateText(el, value) {
    const node = el.firstChild;
    if (node?.nodeType === 3 && !node.nextSibling) {
        if (node.data !== value) node.data = value;
    } else if (el.textContent !== value) {
        el.textContent = value;
    }
}

function updateAttribute(el, name, value) {
    const text = String(value);
    if (el.getAttribute(name) !== text) el.setAttribute(name, text);
}

let sequence = 0;
function chart(host, count) {
    const id = 'sts-wave-' + ++sequence;
    host.innerHTML = `<svg viewBox="0 0 540 72" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="${id}" x2="0" y2="1">
            <stop stop-color="currentColor" stop-opacity=".28"/>
            <stop offset="1" stop-color="currentColor" stop-opacity=".02"/>
        </linearGradient></defs>
        <path d="M0 18H540 M0 42H540" stroke="currentColor" stroke-opacity=".16" stroke-dasharray="3 4"/>
        <path class="sts-fill" fill="url(#${id})"/>
        <path class="sts-line" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none" vector-effect="non-scaling-stroke"/>
        <circle cx="536" r="3.4" fill="currentColor"/>
    </svg>`;
    const line = host.querySelector('.sts-line');
    const area = host.querySelector('.sts-fill');
    const dot = host.querySelector('circle');
    let previous;
    return () => {
        const history = series(count);
        const first = history.findIndex(n => n !== null);
        if (previous && history.every((n, i) => n === previous[i])) return first < 0 ? 0 : count - first;
        previous = history;
        const values = first < 0 ? [] : history.slice(first);
        const span = Math.max(values.length - 1, 1);
        let d = '', fill = '', start, x, y;
        for (let i = 0; i < values.length; i++) {
            if (values[i] == null) continue;
            const nx = Math.round(536 - 532 * (values.length - i - 1) / span);
            const ny = 61 - Math.round(54 * Math.sqrt(values[i] / 1000));
            if (values[i - 1] == null) {
                start = nx;
                d += 'M' + nx + ' ' + ny;
                fill += 'M' + nx + ' ' + ny;
            } else {
                const mid = (x + nx) / 2;
                const segment = 'C' + mid + ' ' + y + ' ' + mid + ' ' + ny + ' ' + nx + ' ' + ny;
                d += segment;
                fill += segment;
            }
            x = nx;
            y = ny;
            if (values[i + 1] == null) fill += 'V72H' + start + 'Z';
        }
        updateAttribute(line, 'd', d);
        updateAttribute(area, 'd', fill);
        updateAttribute(dot, 'cy', values.at(-1) == null ? -12 : y);
        return values.length;
    };
}

export function mountPerformance(stage) {
    const el = document.createElement('section');
    el.className = 'sts-overview-hero sts-perf';
    el.innerHTML = `
        <div class="sts-perf-head"><strong>运行监测</strong><span class="sts-perf-state"></span>
            <small>近 3 分钟</small>
            <button type="button" class="sts-perf-toggle"></button>
        </div>
        <div class="sts-wave" aria-hidden="true"></div>
        <div class="sts-perf-scale"><span>3 分钟前</span><span>现在</span></div>
        <div class="sts-perf-stats"></div>
        <div class="sts-perf-note"></div>
        <div class="sts-perf-actions">
            <button type="button" class="sts-perf-help sts-tune-open">
                <b><i class="fa-solid fa-bolt"></i> 宝宝配置</b><span>优化设置</span>
            </button>
            <button type="button" class="sts-perf-help sts-report-open">
                <b><i class="fa-solid fa-stethoscope"></i> 帮我看看</b><span>排查卡顿</span>
            </button>
        </div>
        <small class="sts-hint sts-history-note"></small>`;
    stage.append(el);
    const get = sel => el.querySelector(sel);
    const wave = get('.sts-wave');
    const scale = get('.sts-perf-scale');
    const draw = chart(wave, 180);
    const toggle = get('.sts-perf-toggle');
    toggle.onclick = () => {
        const enabled = !monitoring();
        getSettings().performanceEnabled = enabled;
        saveSettings();
        monitor(enabled);
    };
    const tuning = get('.sts-tune-open');
    const local = stableVersion(document.getElementById('version_display')?.textContent);
    if (local && compareVersions(local, baseline) < 0) {
        tuning.classList.add('sts-tune-older');
        tuning.title = '酒馆版本低于内置参考版 ' + baseline + '，建议检查更新';
    }
    tuning.onclick = safeAsync(async () => {
        const { openTuning } = await import('./tuning.js');
        openTuning();
    }, '打开宝宝配置失败');
    get('.sts-report-open').onclick = safeAsync(async () => {
        const { openDiagnosis } = await import('./perf-report.js');
        openDiagnosis();
    }, '打开运行诊断失败');
    const initial = monitoring() && !session.snapshot ? readChat(document.getElementById('chat')) : null;
    return subscribePerformance((stats = loadStats()) => {
        const enabled = monitoring();
        const { level, state, phase } = stats;
        updateAttribute(el, 'data-level', enabled ? level : 'off');
        const title = enabled ? '关闭监测并清空本次和上次记录' : '开启运行监测';
        updateText(get('.sts-history-note'), !enabled ? '监测已关闭，黑匣子不再记录。' :
            historyState.unavailable ? '浏览器存储不可用，无法保存新的黑匣子记录。' :
            (historyState.previous ? '点「帮我看看」查看上次页面记录。' : '黑匣子在本标签页暂存摘要，刷新后可查看。') +
            '不记录聊天正文，关闭监测即清空。');
        updateAttribute(toggle, 'title', title);
        updateAttribute(toggle, 'aria-label', title);
        updateText(toggle, enabled ? '关闭监测' : '开启监测');
        const seconds = enabled ? draw() : 0;
        updateText(get('.sts-perf-state'), enabled ? (seconds || phase ? state : '采集中') : '已关闭');
        updateText(get('.sts-perf-scale span'), seconds >= 180 ? '3 分钟前' : seconds > 1 ? (seconds - 1) + ' 秒前' : '');
        const s = enabled ? session.snapshot || initial : null;
        // 节点数是非负整数，首屏直接分组，避免首次打开时初始化地区数字格式器。
        const nodes = s && String(s.nodes).replace(/\B(?=(?:\d{3})+(?!\d))/g, ',');
        updateText(get('.sts-perf-stats'), s ? '已加载 ' + s.floors + ' 楼　' + nodes + ' 个节点　' + s.frames + ' 个嵌入页面' : '');
        updateText(get('.sts-perf-note'), describe(180, stats));
        if (wave.hidden === enabled) wave.hidden = !enabled;
        if (scale.hidden === enabled) scale.hidden = !enabled;
    });
}

const clamp = (n, max) => Math.max(0, Math.min(max, n));
function viewport() {
    const v = window.visualViewport;
    return { x: v?.offsetLeft ?? 0, y: v?.offsetTop ?? 0,
        width: v?.width ?? innerWidth, height: v?.height ?? innerHeight };
}

let removeOrb;
export function syncOrb(open) {
    removeOrb?.();
    removeOrb = null;
    if (!getSettings().showPerfOrb) return;
    const orb = document.createElement('button');
    orb.type = 'button';
    orb.id = 'sts-perf-orb';
    orb.setAttribute('aria-label', '查看负荷波动');
    orb.setAttribute('aria-expanded', 'false');
    document.body.append(orb);
    const saved = getSettings().perfOrbPos || {};
    let left = saved.side === 'left' ? 0.1 : Number.isFinite(saved.left) ? clamp(saved.left, 1) : 0.9;
    let top = Number.isFinite(saved.top) ? clamp(saved.top, 1) : 0.65;
    let pop, drag, moved, unwatch;
    const place = (dx, dy) => {
        const v = viewport();
        const w = Math.max(0, v.width - orb.offsetWidth);
        const h = Math.max(0, v.height - orb.offsetHeight);
        if (dx !== undefined && w) left = clamp((drag.left + dx - v.x) / w, 1);
        if (dy !== undefined && h) top = clamp((drag.top + dy - v.y) / h, 1);
        orb.style.left = v.x + w * left + 'px';
        orb.style.top = v.y + h * top + 'px';
    };
    function close() {
        unwatch?.();
        unwatch = null;
        pop?.remove();
        pop = null;
        orb.setAttribute('aria-expanded', 'false');
    }
    const outside = e => { if (pop && !pop.contains(e.target) && !orb.contains(e.target)) close(); };
    const escape = e => { if (e.key === 'Escape' && pop) close(); };
    const resize = () => { close(); place(); };
    orb.onpointerdown = e => {
        if (!e.isPrimary || e.button !== 0) return;
        moved = false;
        const rect = orb.getBoundingClientRect();
        drag = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, id: e.pointerId };
        orb.setPointerCapture(e.pointerId);
    };
    orb.onpointermove = e => {
        if (!drag || drag.id !== e.pointerId) return;
        if (!moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
        moved = true;
        close();
        place(e.clientX - drag.x, e.clientY - drag.y);
    };
    orb.onpointerup = orb.onpointercancel = orb.onlostpointercapture = e => {
        if (!drag || drag.id !== e.pointerId) return;
        if (moved) {
            if (e.type === 'pointerup') place(e.clientX - drag.x, e.clientY - drag.y);
            getSettings().perfOrbPos = { left, top };
            saveSettings();
        }
        drag = null;
    };
    orb.onclick = e => {
        if (moved && e.detail) return;
        if (pop) return close();
        pop = document.createElement('div');
        pop.className = 'sts-orb-pop';
        applySafeThemeVariables(pop);
        pop.innerHTML = '<div class="sts-wave"></div><div class="sts-orb-note"></div><button type="button" class="sts-btn sts-btn-primary sts-pill-btn">查看诊断</button> <button type="button" class="sts-btn sts-pill-btn">打开管家 ›</button>';
        document.body.append(pop);
        const wave = pop.querySelector('.sts-wave');
        const note = pop.querySelector('.sts-orb-note');
        const draw = chart(wave, 30);
        unwatch = subscribePerformance((stats = loadStats()) => {
            const enabled = monitoring();
            if (wave.hidden === enabled) wave.hidden = !enabled;
            updateAttribute(pop, 'data-level', enabled ? stats.level : 'off');
            updateText(note, '负荷波动：' + describe(30, stats));
            if (enabled) draw();
        });
        const v = viewport();
        const r = orb.getBoundingClientRect();
        pop.style.maxWidth = Math.max(0, v.width - 12) + 'px';
        const w = pop.offsetWidth, h = pop.offsetHeight;
        let x = left < 0.5 ? r.right + 8 : r.left - w - 8;
        let y = r.top - 40;
        if (x < v.x || x + w > v.x + v.width) {
            x = r.left + (r.width - w) / 2;
            y = top < 0.5 ? r.bottom + 8 : r.top - h - 8;
        }
        pop.style.left = v.x + clamp(x - v.x, v.width - w) + 'px';
        pop.style.top = v.y + clamp(y - v.y, v.height - h) + 'px';
        orb.setAttribute('aria-expanded', 'true');
        const [diagnose, dashboard] = pop.querySelectorAll('button');
        diagnose.onclick = safeAsync(async () => {
            close();
            const { openDiagnosis } = await import('./perf-report.js');
            openDiagnosis();
        }, '打开运行诊断失败');
        dashboard.onclick = () => { close(); open(); };
    };
    place();
    const unsubscribe = subscribePerformance((stats = loadStats()) => {
        const level = String(stats.level);
        const unread = String(Boolean(session.unreadAt) && level === '0');
        if (orb.dataset.unread !== unread) {
            orb.dataset.unread = unread;
            orb.setAttribute('aria-label', unread === 'true' ? '有未查看的运行波动' : '查看负荷波动');
        }
        if (orb.dataset.level !== level) orb.dataset.level = level;
    });
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    removeOrb = () => {
        close();
        unsubscribe();
        document.removeEventListener('pointerdown', outside, { capture: true });
        document.removeEventListener('keydown', escape);
        window.removeEventListener('resize', resize);
        window.visualViewport?.removeEventListener('resize', resize);
        window.visualViewport?.removeEventListener('scroll', resize);
        orb.remove();
    };
}
