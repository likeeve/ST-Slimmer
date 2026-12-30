import { getSettings, saveSettings } from '../core/settings.js';
import { safeAsync } from '../core/context.js';
import { stallRecovery } from '../core/stall-watch.js';
import { readThemeColors } from '../core/theme-colors.js';

export function mountPerformance(stage) {
    stage.innerHTML = '<div class="sts-entry-pair sts-blackbox-actions"><button type="button" class="sts-btn"><i class="fa-solid fa-bolt"></i>一键优化</button><button type="button" class="sts-btn" title="含插件及脚本名称，仅复制到剪贴板"><i class="fa-regular fa-copy"></i>复制诊断报告</button></div>';
    const [tune, report] = stage.querySelectorAll('button');
    tune.onclick = safeAsync(async () => (await import('./tuning.js')).openTuning(), '打开一键优化失败');
    report.onclick = safeAsync(async () => (await import('./perf-report.js')).copyDiagnosis(), '复制失败');
    return () => { tune.onclick = report.onclick = null; };
}

const clamp = (n, max) => Math.max(0, Math.min(max, n));
function viewport() {
    const v = window.visualViewport;
    return { x: v?.offsetLeft ?? 0, y: v?.offsetTop ?? 0,
        width: v?.width ?? innerWidth, height: v?.height ?? innerHeight };
}

let lastRecovery = -Infinity;
let themeFrame;
export function refreshOrbTheme() {
    if (!removeOrb || themeFrame != null) return;
    themeFrame = requestAnimationFrame(() => {
        themeFrame = null;
        const orb = document.getElementById('sts-perf-orb');
        if (orb) orb.dataset.theme = readThemeColors().isDark ? 'dark' : 'light';
    });
}
export let removeOrb, onOrbReady = () => {};
export function syncOrb() {
    removeOrb?.();
    removeOrb = null;
    const settings = getSettings();
    if (!settings.performanceEnabled || !settings.showPerfOrb) return;
    const orb = document.createElement('button');
    orb.type = 'button';
    orb.id = 'sts-perf-orb';
    orb.textContent = '报';
    orb.setAttribute('aria-label', '复制诊断报告');
    orb.setAttribute('aria-expanded', 'false');
    if (globalThis.getComputedStyle) orb.dataset.theme = readThemeColors().isDark ? 'dark' : 'light';
    document.body.append(orb);
    // Theme previews can change the inline palette without saving settings.
    const themeObserver = globalThis.MutationObserver && new MutationObserver(refreshOrbTheme);
    for (const el of [document.documentElement, document.body]) {
        themeObserver?.observe(el, { attributeFilter: ['style'] });
    }
    const saved = getSettings().perfOrbPos || {};
    let left = saved.side === 'left' ? 0.1 : Number.isFinite(saved.left) ? clamp(saved.left, 1) : 0.9;
    let top = Number.isFinite(saved.top) ? clamp(saved.top, 1) : 0.65;
    // 空闲、提示、复制中、结果反馈。双击自然经过提示，两次点击间无需等待。
    const IDLE = 0, HINT = 1, COPYING = 2, FEEDBACK = 3;
    let pop, drag, moved, timer, fade, disposed = false, phase = IDLE;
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
        clearTimeout(timer);
        pop?.remove();
        pop = null;
        if (phase !== COPYING) phase = IDLE;
        orb.setAttribute('aria-expanded', 'false');
    }
    function bubble(message, next) {
        if (disposed) return;
        close();
        phase = next;
        pop = document.createElement('div');
        pop.className = 'sts-report-bubble';
        pop.setAttribute('role', 'status');
        pop.textContent = message;
        document.body.append(pop);
        const r = orb.getBoundingClientRect(), v = viewport();
        pop.style.left = v.x + clamp(r.left - v.x - pop.offsetWidth / 2 + 22, v.width - pop.offsetWidth) + 'px';
        pop.style.top = (r.top - v.y > pop.offsetHeight + 6 ? r.top - pop.offsetHeight - 6 : r.bottom + 6) + 'px';
        orb.setAttribute('aria-expanded', 'true');
        timer = setTimeout(close, 5000);
    }
    let brightUntil = 0, dimUntil = 0, lastInput = -Infinity;
    let hovered = false, focused = false;
    function renderOpacity() {
        clearTimeout(fade);
        const now = performance.now();
        const held = hovered || focused || drag;
        const state = held || now < brightUntil ? 'bright' : now < dimUntil ? 'dim' : 'idle';
        if (orb.dataset.visibility !== state) orb.dataset.visibility = state;
        if (!held && state !== 'idle') {
            fade = setTimeout(renderOpacity, Math.ceil((state === 'bright' ? brightUntil : dimUntil) - now));
        }
    }
    function brighten(ms = 5000) {
        brightUntil = Math.max(brightUntil, performance.now() + ms);
        dimUntil = 0;
        renderOpacity();
    }
    function recovered() {
        const now = performance.now();
        if (document.hidden || now - lastRecovery < 60000) return;
        lastRecovery = now;
        brighten();
    }
    const outside = e => {
        if (e.target === orb || hovered || focused || drag) return;
        const now = performance.now();
        if (e.type === 'pointerdown' || e.type === 'keydown') {
            const repeated = now - lastInput <= 600;
            lastInput = now;
            if (!repeated) return;
        }
        if (now < brightUntil) return;
        const wasDim = dimUntil > now;
        dimUntil = now + 2000;
        if (!wasDim) renderOpacity();
    };
    orb.onpointerenter = e => {
        if (e.pointerType !== 'mouse') return;
        hovered = true;
        renderOpacity();
    };
    orb.onpointerleave = () => {
        if (!hovered) return;
        hovered = false;
        brighten();
    };
    orb.onfocus = () => {
        focused = orb.matches(':focus-visible');
        renderOpacity();
    };
    orb.onblur = () => {
        if (!focused) return;
        focused = false;
        brighten();
    };
    onOrbReady = () => brighten(10000);
    onOrbReady();
    const escape = e => { if (e.key === 'Escape') close(); };
    const resize = () => { close(); place(); };
    orb.onpointerdown = e => {
        if (!e.isPrimary || e.button !== 0) return;
        moved = false;
        const rect = orb.getBoundingClientRect();
        drag = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, id: e.pointerId };
        renderOpacity();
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
        brighten();
    };
    orb.onclick = async e => {
        if (moved && e.detail) return;
        brighten();
        if (phase >= COPYING) return;
        if (phase === IDLE) {
            bubble('遇到卡顿或其他问题了吗？再点一下复制诊断报告。下次也可以直接双击哦。', HINT);
            return;
        }
        close();
        phase = COPYING;
        try {
            const { copyDiagnosis } = await import('./perf-report.js');
            if (!disposed && !await copyDiagnosis(msg => bubble('✓ ' + msg, FEEDBACK))) phase = IDLE;
        } catch { bubble('复制失败，请稍后重试。', FEEDBACK); }
    };
    place();
    const inputs = ['wheel', 'scroll', 'pointerdown', 'keydown'];
    for (const type of inputs) document.addEventListener(type, outside, {capture:true, passive:true});
    stallRecovery.addEventListener('recovered', recovered);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    removeOrb = () => {
        themeObserver?.disconnect();
        if (themeFrame != null) cancelAnimationFrame(themeFrame);
        themeFrame = null;
        close();
        disposed = true;
        clearTimeout(fade);
        for (const type of inputs) document.removeEventListener(type, outside, { capture: true });
        stallRecovery.removeEventListener('recovered', recovered);
        removeOrb = undefined;
        onOrbReady = () => {};
        document.removeEventListener('keydown', escape);
        window.removeEventListener('resize', resize);
        window.visualViewport?.removeEventListener('resize', resize);
        window.visualViewport?.removeEventListener('scroll', resize);
        orb.remove();
    };
}
