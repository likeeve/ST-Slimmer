/**
 * 通用防误触弹窗与内嵌平滑视图组件库 v1.2
 * 关键修复与升级：
 * 1. 借鉴《美化分诊台》动态计算酒馆主题亮度与对比度，防止全透明毛玻璃美化导致弹窗底色透明看不清字；
 * 2. 挂载至 document.documentElement 并自动做视口偏移拉回，防止部分美化给 body 加 transform 导致 fixed 错位；
 * 3. 修复点击穿透秒关 Bug：遮罩层仅在 pointerdown 与 click 均始于遮罩本身且打开满 160ms 后才响应关闭。
 */

import { escapeHtml, getSTContext, notify } from './context.js';

const parsedColorCache = new Map();
let cachedThemeVars = null;
let cachedThemeAt = 0;

function parseRgbNumbers(cssColor, doc) {
    if (!cssColor || typeof cssColor !== 'string') return null;
    const s = cssColor.trim();
    if (!s || s === 'transparent') return null;
    if (parsedColorCache.has(s)) return parsedColorCache.get(s);

    // 1. 纯 JS 快速解析 #hex 与 rgb()/rgba()，完全避免创建 DOM 节点触发同步重排
    let out = null;
    const hex = s.match(/^#([0-9a-f]{3,8})$/i);
    if (hex) {
        const h = hex[1];
        if (h.length === 3 || h.length === 4) {
            const r = parseInt(h[0] + h[0], 16);
            const g = parseInt(h[1] + h[1], 16);
            const b = parseInt(h[2] + h[2], 16);
            const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
            out = [r, g, b, a];
        } else if (h.length === 6 || h.length === 8) {
            const r = parseInt(h.slice(0, 2), 16);
            const g = parseInt(h.slice(2, 4), 16);
            const b = parseInt(h.slice(4, 6), 16);
            const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
            out = [r, g, b, a];
        }
    }
    if (!out) {
        const m = s.match(/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.%]+))?\s*\)$/i);
        if (m) {
            const aRaw = m[4];
            const a = aRaw === undefined ? 1 : (aRaw.endsWith('%') ? parseFloat(aRaw) / 100 : Number(aRaw));
            out = [Number(m[1]), Number(m[2]), Number(m[3]), Number.isFinite(a) ? a : 1];
        }
    }
    // 2. 仅遇到 hsl/color-mix/命名颜色等少见写法时才回退一次 DOM 解析并写入缓存
    if (!out && doc?.body && globalThis.getComputedStyle) {
        const probe = doc.createElement('span');
        probe.style.cssText = 'position:fixed!important;width:0!important;height:0!important;visibility:hidden!important;pointer-events:none!important;';
        doc.body.appendChild(probe);
        try {
            probe.style.setProperty('color', s, 'important');
            const resolved = globalThis.getComputedStyle(probe).color || '';
            const m2 = resolved.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
            if (m2) out = [Number(m2[1]), Number(m2[2]), Number(m2[3]), m2[4] !== undefined ? Number(m2[4]) : 1];
        } finally {
            probe.remove();
        }
    }
    if (parsedColorCache.size > 120) parsedColorCache.clear();
    parsedColorCache.set(s, out);
    return out;
}

function luminance([r, g, b]) {
    const f = (v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(a, b) {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function mixRgb(a, b, t) {
    return [
        Math.round(a[0] + (b[0] - a[0]) * t),
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
    ];
}

/**
 * 渐进拉开文字色与背景色的对比度（保留原有色相倾向，向黑/白方向逐步推进直到达标）
 */
function ensureContrastRgb(textRgb, bgRgb, minRatio, isDarkBg) {
    if (contrastRatio(textRgb, bgRgb) >= minRatio) return textRgb;
    const pole = isDarkBg ? [250, 252, 255] : [18, 20, 24];
    for (let step = 1; step <= 12; step++) {
        const candidate = mixRgb(textRgb, pole, step / 12);
        if (contrastRatio(candidate, bgRgb) >= minRatio) return candidate;
    }
    return pole;
}

/**
 * 若背景处于尴尬的中灰亮度区间 (luminance 0.22~0.52)，轻微向深或向浅推开，方便文字阅读
 */
function stabilizeMidtoneBg(bgRgb, isDark) {
    const lum = luminance(bgRgb);
    if (isDark && lum > 0.22) return mixRgb(bgRgb, [18, 20, 26], 0.36);
    if (!isDark && lum < 0.52) return mixRgb(bgRgb, [250, 249, 246], 0.4);
    return bgRgb;
}

/**
 * 针对功能状态色（危险红 / 成功绿 / 警告黄）做基于当前底色的自动可读性校准
 */
function adaptSemanticColor(baseRgb, bgRgb, isDark, minRatio = 3.8) {
    if (contrastRatio(baseRgb, bgRgb) >= minRatio) return baseRgb;
    const pole = isDark ? [255, 225, 225] : [35, 18, 18];
    for (let step = 1; step <= 10; step++) {
        const candidate = mixRgb(baseRgb, pole, (step / 10) * 0.75);
        if (contrastRatio(candidate, bgRgb) >= minRatio) return candidate;
    }
    return ensureContrastRgb(baseRgb, bgRgb, minRatio, isDark);
}

/**
 * 纯自动跟随酒馆主题 + 智能防透明 & 防相近色自适应：
 * 1. 全透明 / 半透明毛玻璃背景 → 自动用安全实底补足不透明度，保留原主题色调但绝不透出底下聊天字；
 * 2. 背景与文字颜色过于相近 / 中灰尴尬底 → 自动渐进拉开对比度，主文字 >= 5.5:1、次级提示字 >= 3.6:1。
 */
function computeThemeVariables() {
    const now = Date.now();
    if (cachedThemeVars && now - cachedThemeAt < 3000) return cachedThemeVars;

    const bodyCs = document.body ? getComputedStyle(document.body) : null;
    const rootCs = document.documentElement ? getComputedStyle(document.documentElement) : null;
    const pus = getSTContext()?.powerUserSettings || {};
    const readVar = (name) => bodyCs?.getPropertyValue(name)?.trim() || rootCs?.getPropertyValue(name)?.trim() || '';

    const bgCandidates = [
        readVar('--SmartThemeBlurTintColor'),
        pus.blur_tint_color,
        readVar('--SmartThemeChatTintColor'),
        pus.chat_tint_color,
        bodyCs?.backgroundColor,
    ];
    let pBg = null;
    for (const raw of bgCandidates) {
        const parsed = parseRgbNumbers(raw, document);
        if (parsed && parsed[3] > 0.02) {
            pBg = parsed;
            if (parsed[3] >= 0.18) break;
        }
    }

    const rawText = readVar('--SmartThemeBodyColor') || pus.main_text_color || bodyCs?.color || '';
    const pText = parseRgbNumbers(rawText, document);

    const isDark = pBg && pBg[3] >= 0.18
        ? luminance(pBg) < 0.46
        : pText && pText[3] >= 0.25
            ? luminance(pText) > 0.5
            : Boolean(globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches);

    const solidBase = isDark ? [22, 24, 31] : [248, 247, 244];
    let bgRgb = (!pBg || pBg[3] < 0.25)
        ? (pBg ? mixRgb(solidBase, pBg, 0.32) : solidBase)
        : mixRgb(solidBase, pBg, Math.max(pBg[3], 0.84));
    bgRgb = stabilizeMidtoneBg(bgRgb, isDark);

    const fallbackText = isDark ? [236, 240, 246] : [30, 31, 35];
    const rawTextRgb = pText && pText[3] > 0.25 ? [pText[0], pText[1], pText[2]] : fallbackText;
    const textRgb = ensureContrastRgb(rawTextRgb, bgRgb, 5.5, isDark);
    const mutedRgb = ensureContrastRgb(mixRgb(textRgb, bgRgb, 0.34), bgRgb, 3.6, isDark);
    const borderRgb = mixRgb(bgRgb, textRgb, isDark ? 0.19 : 0.16);

    const dangerRgb = adaptSemanticColor(isDark ? [240, 102, 90] : [198, 54, 43], bgRgb, isDark);
    const goodRgb = adaptSemanticColor(isDark ? [62, 198, 145] : [25, 132, 92], bgRgb, isDark);
    const warnRgb = adaptSemanticColor(isDark ? [238, 174, 72] : [172, 108, 14], bgRgb, isDark);

    // 强调色：取酒馆引用色 (QuoteColor)，缺失或几近透明时回退柔和蓝；保证在底色上至少 3:1 可辨
    const pAccent = parseRgbNumbers(readVar('--SmartThemeQuoteColor') || pus.quote_text_color || '', document);
    const baseAccent = pAccent && pAccent[3] > 0.3 ? [pAccent[0], pAccent[1], pAccent[2]] : (isDark ? [110, 168, 254] : [37, 99, 235]);
    const accentRgb = ensureContrastRgb(baseAccent, bgRgb, 3, isDark);
    const onAccentRgb = luminance(accentRgb) > 0.42 ? [20, 22, 28] : [255, 255, 255];
    const raisedRgb = isDark ? mixRgb(bgRgb, textRgb, 0.09) : mixRgb(bgRgb, [255, 255, 255], 0.85);

    const solidStr = `rgb(${bgRgb[0]}, ${bgRgb[1]}, ${bgRgb[2]})`;
    const a = accentRgb.join(', ');
    cachedThemeVars = {
        '--sts-bg': solidStr,
        '--sts-bg-solid': solidStr,
        '--sts-bg-raised': `rgb(${raisedRgb.join(', ')})`,
        '--sts-text': `rgb(${textRgb[0]}, ${textRgb[1]}, ${textRgb[2]})`,
        '--sts-muted': `rgb(${mutedRgb[0]}, ${mutedRgb[1]}, ${mutedRgb[2]})`,
        '--sts-border': `rgb(${borderRgb[0]}, ${borderRgb[1]}, ${borderRgb[2]})`,
        '--sts-border-soft': `rgba(${borderRgb[0]}, ${borderRgb[1]}, ${borderRgb[2]}, 0.7)`,
        '--sts-surface': `rgba(${textRgb[0]}, ${textRgb[1]}, ${textRgb[2]}, ${isDark ? 0.045 : 0.035})`,
        '--sts-surface-hover': `rgba(${textRgb[0]}, ${textRgb[1]}, ${textRgb[2]}, ${isDark ? 0.1 : 0.07})`,
        '--sts-accent': `rgb(${a})`,
        '--sts-accent-soft': `rgba(${a}, ${isDark ? 0.16 : 0.11})`,
        '--sts-accent-line': `rgba(${a}, 0.5)`,
        '--sts-on-accent': `rgb(${onAccentRgb.join(', ')})`,
        '--sts-danger': `rgb(${dangerRgb[0]}, ${dangerRgb[1]}, ${dangerRgb[2]})`,
        '--sts-good': `rgb(${goodRgb[0]}, ${goodRgb[1]}, ${goodRgb[2]})`,
        '--sts-warn': `rgb(${warnRgb[0]}, ${warnRgb[1]}, ${warnRgb[2]})`,
    };
    cachedThemeAt = now;
    return cachedThemeVars;
}

export function applySafeThemeVariables(targetEl) {
    if (typeof document === 'undefined' || !targetEl) return;
    try {
        const vars = computeThemeVariables();
        for (const [k, v] of Object.entries(vars)) {
            targetEl.style.setProperty(k, v);
        }
    } catch {
        // 发生异常时保留 style.css 默认回退变量
    }
}

/**
 * 立即刷新当前所有打开的本插件弹窗配色
 */
export function refreshAllOpenModalThemes() {
    cachedThemeVars = null;
    cachedThemeAt = 0;
    if (typeof document === 'undefined') return;
    document.querySelectorAll('.sts-modal-overlay, #sts-theme-tryon-pill').forEach(applySafeThemeVariables);
}

/**
 * 实时将遮罩层锚定到当前真实可视视口 (visualViewport)：
 * 1. 部分美化主题或手机护眼/滤镜样式会在 html 或 body 上设置 filter / backdrop-filter / transform，
 *    使 html (常为 0px 高度) 变成 fixed 定位包含块，导致 inset:0 高度坍缩为 0 并把弹窗顶到屏幕顶栏上方界面外；
 * 2. 移动端软键盘弹起时 visualViewport 会产生 offsetTop 偏移与高度收缩；
 * 此处显式写入真实可视像素宽高，并通过 getBoundingClientRect 反向拉回任何包含块偏移（兼顾 ancestor scale 缩放）。
 */
function syncOverlayViewportRect(overlay) {
    if (typeof window === 'undefined' || !overlay?.isConnected) return;
    const vv = window.visualViewport;
    const vw = Math.round(vv?.width || window.innerWidth || document.documentElement?.clientWidth || 0);
    const vh = Math.round(vv?.height || window.innerHeight || document.documentElement?.clientHeight || 0);
    if (vw <= 0 || vh <= 0) return;

    const targetLeft = vv?.offsetLeft || 0;
    const targetTop = vv?.offsetTop || 0;

    overlay.style.setProperty('top', '0px', 'important');
    overlay.style.setProperty('left', '0px', 'important');
    overlay.style.setProperty('right', 'auto', 'important');
    overlay.style.setProperty('bottom', 'auto', 'important');
    overlay.style.setProperty('width', `${vw}px`, 'important');
    overlay.style.setProperty('height', `${vh}px`, 'important');
    overlay.style.setProperty('--sts-vh', `${vh}px`);

    const rect = overlay.getBoundingClientRect();
    const scaleX = rect.width > 0 ? rect.width / vw : 1;
    const scaleY = rect.height > 0 ? rect.height / vh : 1;
    const dx = (targetLeft - rect.left) / (scaleX || 1);
    const dy = (targetTop - rect.top) / (scaleY || 1);

    if (Math.abs(dx) > 0.5) {
        overlay.style.setProperty('left', `${dx.toFixed(1)}px`, 'important');
    }
    if (Math.abs(dy) > 0.5) {
        overlay.style.setProperty('top', `${dy.toFixed(1)}px`, 'important');
    }
    if (Math.abs(scaleX - 1) > 0.02 && scaleX > 0.1) {
        const cssW = vw / scaleX;
        overlay.style.setProperty('width', `${cssW.toFixed(1)}px`, 'important');
    }
    if (Math.abs(scaleY - 1) > 0.02 && scaleY > 0.1) {
        const cssH = vh / scaleY;
        overlay.style.setProperty('height', `${cssH.toFixed(1)}px`, 'important');
        overlay.style.setProperty('--sts-vh', `${cssH.toFixed(1)}px`);
    }
}

const openOverlays = new Set();
const activeModalsById = new Map();
const overlayCloseMap = new WeakMap();
let globalViewportRafId = 0;

function scheduleAllViewportsSync() {
    if (globalViewportRafId || !openOverlays.size) return;
    globalViewportRafId = requestAnimationFrame(() => {
        globalViewportRafId = 0;
        for (const ov of openOverlays) {
            if (ov.isConnected) syncOverlayViewportRect(ov);
            else openOverlays.delete(ov);
        }
    });
}

function onGlobalModalKeyDown(e) {
    if (e.key !== 'Escape' || !openOverlays.size) return;
    const allOverlays = document.querySelectorAll('.sts-modal-overlay:not(.sts-overlay-tryon-hidden)');
    if (!allOverlays.length) return;
    const topOverlay = allOverlays[allOverlays.length - 1];
    const closeFn = topOverlay ? overlayCloseMap.get(topOverlay) : null;
    if (!closeFn) return;
    // 捕获阶段拦截，避免同时触发试穿胶囊的 Esc 或酒馆自身的 Esc 关闭面板逻辑
    e.stopImmediatePropagation();
    e.preventDefault();
    closeFn();
}

function trackOpenOverlay(overlay, closeFn) {
    const wasEmpty = openOverlays.size === 0;
    openOverlays.add(overlay);
    overlayCloseMap.set(overlay, closeFn);
    if (wasEmpty && typeof window !== 'undefined') {
        document.addEventListener('keydown', onGlobalModalKeyDown, true);
        window.addEventListener('resize', scheduleAllViewportsSync, { passive: true });
        window.addEventListener('orientationchange', scheduleAllViewportsSync, { passive: true });
        window.visualViewport?.addEventListener('resize', scheduleAllViewportsSync, { passive: true });
        window.visualViewport?.addEventListener('scroll', scheduleAllViewportsSync, { passive: true });
    }
}

function untrackOpenOverlay(overlay) {
    openOverlays.delete(overlay);
    overlayCloseMap.delete(overlay);
    if (openOverlays.size === 0 && typeof window !== 'undefined') {
        if (globalViewportRafId) {
            cancelAnimationFrame(globalViewportRafId);
            globalViewportRafId = 0;
        }
        document.removeEventListener('keydown', onGlobalModalKeyDown, true);
        window.removeEventListener('resize', scheduleAllViewportsSync);
        window.removeEventListener('orientationchange', scheduleAllViewportsSync);
        window.visualViewport?.removeEventListener('resize', scheduleAllViewportsSync);
        window.visualViewport?.removeEventListener('scroll', scheduleAllViewportsSync);
    }
}

/**
 * 创建并打开模态框（支持同 ID 单例自动去重替换 + 多弹窗共享全局视口与键盘监听）
 */
export function openModal({ id = '', title = '', size = '', withNavSlot = false, onClose = null } = {}) {
    if (id && activeModalsById.has(id)) {
        activeModalsById.get(id).close();
    }

    const openedAt = Date.now();
    const overlay = document.createElement('div');
    overlay.className = 'sts-modal-overlay';
    if (id) overlay.id = id;
    applySafeThemeVariables(overlay);

    const modal = document.createElement('div');
    const sizeClass = { wide: 'sts-modal-wide', compact: 'sts-modal-compact', hub: 'sts-modal-hub' }[size] || '';
    modal.className = `sts-modal ${sizeClass}`.trim();
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    const header = document.createElement('div');
    header.className = 'sts-modal-header';

    const titleEl = document.createElement('h3');
    titleEl.className = 'sts-modal-title';
    titleEl.innerHTML = title;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-modal-close';
    closeBtn.setAttribute('aria-label', '关闭窗口');
    closeBtn.title = '关闭 (Esc)';
    closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';

    header.append(titleEl, closeBtn);
    modal.appendChild(header);

    const body = document.createElement('div');
    body.className = 'sts-modal-body';

    // 带导航时：宽屏为左侧竖向分组侧栏，窄屏由 CSS 折叠为顶部横向滚动条
    let navSlot = null;
    if (withNavSlot) {
        const main = document.createElement('div');
        main.className = 'sts-modal-main';
        navSlot = document.createElement('nav');
        navSlot.className = 'sts-hub-nav';
        main.append(navSlot, body);
        modal.appendChild(main);
    } else {
        modal.appendChild(body);
    }

    const footer = document.createElement('div');
    footer.className = 'sts-modal-footer';

    modal.append(footer);
    overlay.append(modal);

    let closed = false;
    const previousFocus = document.activeElement;
    let controller = null;

    function close() {
        if (closed) return;
        closed = true;
        if (id && activeModalsById.get(id) === controller) {
            activeModalsById.delete(id);
        }
        untrackOpenOverlay(overlay);
        overlay.remove();
        // 关闭后把焦点还给触发按钮，便于键盘操作连续进行
        try {
            if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') {
                previousFocus.focus({ preventScroll: true });
            }
        } catch {}
        if (typeof onClose === 'function') onClose();
    }

    closeBtn.onclick = close;

    // 关键：酒馆 public/script.js 在 $('html').on('touchstart mousedown', ...) 上监听所有不在 .openDrawer 内的点击，
    // 一旦事件冒泡到 <html>，就会把未固定的顶部下拉抽屉（扩展页、世界书、预设、设置、角色列表）自动收起！
    // 由于本弹窗挂在 documentElement 下（不在 .openDrawer 内），必须在 overlay 冒泡阶段阻断 mousedown / touchstart / click 向 html 传播。
    const stopReachingHtml = (e) => e.stopPropagation();
    overlay.addEventListener('mousedown', stopReachingHtml);
    overlay.addEventListener('touchstart', stopReachingHtml, { passive: true });

    // 严格防止触发按钮的合成 click 穿透误触背景秒关：必须 pointerdown 起点也是 overlay 且超过 180ms 保护期
    let pointerDownOnBackdrop = false;
    overlay.addEventListener('pointerdown', (e) => {
        pointerDownOnBackdrop = (e.target === overlay);
        e.stopPropagation();
    });
    overlay.addEventListener('click', (e) => {
        e.stopPropagation();
        if (Date.now() - openedAt < 180) return;
        if (pointerDownOnBackdrop && e.target === overlay) {
            close();
        }
        pointerDownOnBackdrop = false;
    });

    // 挂载到 documentElement 以绕开部分美化主题加在 body 上的 transform / filter 层叠上下文污染，并立即同步真实可视视口坐标
    (document.documentElement || document.body).appendChild(overlay);
    trackOpenOverlay(overlay, close);
    syncOverlayViewportRect(overlay);

    modal.tabIndex = -1;
    // 移动端聚焦隐藏外框可能触发浏览器尝试滚动 html/body，聚焦后再做一次下一帧视口校准
    try { modal.focus({ preventScroll: true }); } catch {}
    scheduleAllViewportsSync();

    controller = {
        overlay,
        modal,
        navSlot,
        body,
        footer,
        close,
        setTitle: (html) => { titleEl.innerHTML = html; },
    };
    if (id) activeModalsById.set(id, controller);
    return controller;
}

/**
 * Promise 化的轻量二次确认弹窗
 */
export function confirmModal({ title = '请确认操作', messageHtml = '', confirmText = '确认', cancelText = '取消', danger = false } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };
        const { body, footer, close } = openModal({
            title,
            size: 'compact',
            onClose: () => finish(false),
        });

        body.innerHTML = `<div class="sts-confirm-msg">${messageHtml}</div>`;

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = cancelText;
        cancelBtn.onclick = () => {
            finish(false);
            close();
        };

        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = `sts-btn ${danger ? 'sts-btn-danger' : 'sts-btn-primary'}`;
        okBtn.textContent = confirmText;
        okBtn.onclick = () => {
            finish(true);
            close();
        };

        actions.append(cancelBtn, okBtn);
        footer.append(actions);
        // 危险操作默认聚焦「取消」，防止回车误确认
        try { (danger ? cancelBtn : okBtn).focus({ preventScroll: true }); } catch {}
    });
}

/**
 * 在指定容器内原地渲染三重防误触「多选批量删除」视图
 */
export function renderMultiDeleteView(bodyEl, footerEl, {
    subtitle = '',
    items = [],
    filters = [],
    extraHeaderActions = null,
    renderRowExtraActions = null,
    extraFooterButtons = null,
    onClose = null,
    onDelete,
    onReload = null,
    onSelectionChange = null,
}) {
    const selected = new Set();
    let unlockInUse = false;
    let searchQuery = '';
    let activeFilter = filters[0]?.value || 'all';
    let busy = false;

    bodyEl.replaceChildren();
    footerEl.replaceChildren();

    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    if (subtitle) {
        const subEl = document.createElement('div');
        subEl.className = 'sts-alert';
        subEl.innerHTML = subtitle;
        stage.appendChild(subEl);
    }

    if (extraHeaderActions instanceof HTMLElement) {
        stage.appendChild(extraHeaderActions);
    }

    const PAGE_SIZE = 120;
    let renderLimit = PAGE_SIZE;

    if (filters.length > 1) {
        const tabsEl = document.createElement('div');
        tabsEl.className = 'sts-tabs';
        for (const f of filters) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `sts-tab ${f.value === activeFilter ? 'active' : ''}`;
            btn.textContent = f.label;
            btn.onclick = () => {
                activeFilter = f.value;
                renderLimit = PAGE_SIZE;
                for (const c of tabsEl.children) c.classList.remove('active');
                btn.classList.add('active');
                renderList();
            };
            tabsEl.appendChild(btn);
        }
        stage.appendChild(tabsEl);
    }

    const toolbar = document.createElement('div');
    toolbar.className = 'sts-toolbar';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'sts-input sts-search';
    searchInput.placeholder = '搜索名称…';
    searchInput.oninput = () => {
        searchQuery = searchInput.value.trim().toLowerCase();
        renderLimit = PAGE_SIZE;
        renderList();
    };

    const selectVisibleBtn = document.createElement('button');
    selectVisibleBtn.type = 'button';
    selectVisibleBtn.className = 'sts-btn sts-btn-sm';
    selectVisibleBtn.textContent = '全选当前';

    const clearSelBtn = document.createElement('button');
    clearSelBtn.type = 'button';
    clearSelBtn.className = 'sts-btn sts-btn-sm';
    clearSelBtn.textContent = '清空';

    toolbar.append(searchInput, selectVisibleBtn, clearSelBtn);
    stage.appendChild(toolbar);

    const hasInUseItems = items.some(it => (it.inUse || it.userLocked) && !it.systemLocked);
    if (hasInUseItems) {
        const lockRow = document.createElement('label');
        lockRow.className = 'sts-row sts-hint sts-lock-toggle';
        const lockBox = document.createElement('input');
        lockBox.type = 'checkbox';
        lockBox.checked = false;
        lockBox.onchange = () => {
            unlockInUse = lockBox.checked;
            if (!unlockInUse) {
                for (const it of items) {
                    if (it.inUse || it.userLocked) selected.delete(it.id);
                }
            }
            renderList();
        };
        const lockSpan = document.createElement('span');
        lockSpan.textContent = '解除使用中 / 已上锁项目的勾选保护';
        lockRow.append(lockBox, lockSpan);
        stage.appendChild(lockRow);
    }

    const listEl = document.createElement('div');
    listEl.className = 'sts-list';
    stage.appendChild(listEl);
    bodyEl.appendChild(stage);

    const statusSpan = document.createElement('span');
    statusSpan.className = 'sts-footer-status';

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';

    if (Array.isArray(extraFooterButtons)) {
        for (const btn of extraFooterButtons) {
            if (btn instanceof HTMLElement) actions.appendChild(btn);
        }
    }

    if (typeof onClose === 'function') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '关闭';
        cancelBtn.onclick = onClose;
        actions.appendChild(cancelBtn);
    }

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'sts-btn sts-btn-danger';
    deleteBtn.disabled = true;
    actions.appendChild(deleteBtn);

    footerEl.append(statusSpan, actions);

    function getFilteredItems() {
        const activeFilterObj = activeFilter === 'all' ? null : filters.find(f => f.value === activeFilter);
        return items.filter(it => {
            if (activeFilter !== 'all') {
                if (typeof activeFilterObj?.match === 'function') {
                    if (!activeFilterObj.match(it)) return false;
                } else if (it.filterGroup !== activeFilter) {
                    return false;
                }
            }
            if (searchQuery) {
                const hay = `${it.name} ${it.sub || ''}`.toLowerCase();
                if (!hay.includes(searchQuery)) return false;
            }
            return true;
        });
    }

    function isSelectable(it) {
        if (it.systemLocked) return false;
        if (it.userLocked && !unlockInUse) return false;
        if (it.inUse && !unlockInUse) return false;
        return true;
    }

    function updateFooter() {
        const count = selected.size;
        statusSpan.textContent = `共 ${items.length} 项 · 已选 ${count} 项`;
        deleteBtn.textContent = count > 0 ? `删除选中 (${count})` : '删除选中';
        deleteBtn.disabled = busy || count === 0;
        onSelectionChange?.([...selected]);
    }

    function renderList() {
        listEl.replaceChildren();
        const visible = getFilteredItems();
        if (!visible.length) {
            const empty = document.createElement('div');
            empty.className = 'sts-empty';
            empty.textContent = items.length ? '没有匹配的项目' : '很干净，暂无可清理项目';
            listEl.appendChild(empty);
            updateFooter();
            return;
        }

        const frag = document.createDocumentFragment();
        const slice = visible.length > renderLimit ? visible.slice(0, renderLimit) : visible;

        for (const it of slice) {
            const row = document.createElement('div');
            row.className = 'sts-list-item';
            const canPick = isSelectable(it);
            if (!canPick) row.classList.add('is-locked');
            if (selected.has(it.id)) row.classList.add('is-selected');

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = selected.has(it.id);
            cb.disabled = busy || !canPick;
            cb.onchange = () => {
                if (cb.checked) selected.add(it.id);
                else selected.delete(it.id);
                row.classList.toggle('is-selected', cb.checked);
                updateFooter();
            };

            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.style.cursor = canPick ? 'pointer' : 'default';
            main.onclick = () => {
                if (busy || !canPick) return;
                cb.checked = !cb.checked;
                cb.onchange();
            };

            const titleLine = document.createElement('div');
            titleLine.className = 'sts-list-title';
            const nameSpan = document.createElement('span');
            nameSpan.textContent = it.name;
            titleLine.appendChild(nameSpan);

            for (const b of it.badges || []) {
                const badge = document.createElement('span');
                badge.className = `sts-badge ${b.type ? 'sts-badge-' + b.type : ''}`;
                badge.textContent = b.text;
                titleLine.appendChild(badge);
            }

            main.appendChild(titleLine);
            if (it.sub) {
                const subLine = document.createElement('div');
                subLine.className = 'sts-list-sub';
                subLine.textContent = it.sub;
                main.appendChild(subLine);
            }

            row.append(cb, main);
            if (typeof renderRowExtraActions === 'function') {
                const extraNode = renderRowExtraActions(it, () => {
                    if (!isSelectable(it)) selected.delete(it.id);
                    renderList();
                });
                if (extraNode) row.appendChild(extraNode);
            }
            frag.appendChild(row);
        }

        if (visible.length > renderLimit) {
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'sts-btn sts-btn-sm';
            moreBtn.style.cssText = 'width:100%;justify-content:center;margin-top:4px;';
            moreBtn.textContent = `加载更多（已显示 ${slice.length} / ${visible.length} 项）`;
            moreBtn.onclick = () => {
                renderLimit += PAGE_SIZE;
                renderList();
            };
            frag.appendChild(moreBtn);
        }

        listEl.appendChild(frag);
        updateFooter();
    }

    selectVisibleBtn.onclick = () => {
        if (busy) return;
        for (const it of getFilteredItems()) {
            if (isSelectable(it)) selected.add(it.id);
        }
        renderList();
    };

    clearSelBtn.onclick = () => {
        if (busy) return;
        selected.clear();
        renderList();
    };

    deleteBtn.onclick = async () => {
        if (busy || !selected.size) return;
        const chosenItems = items.filter(it => selected.has(it.id));
        const previewNames = chosenItems.slice(0, 15).map(it => `<li>${escapeHtml(it.name)}</li>`).join('');
        const moreText = chosenItems.length > 15 ? `<li>…等共 ${chosenItems.length} 项</li>` : '';

        const ok = await confirmModal({
            title: '确认永久删除',
            messageHtml: `即将彻底删除以下 <strong>${chosenItems.length}</strong> 项，不可恢复：<ul style="margin:8px 0;padding-left:20px;max-height:170px;overflow:auto;">${previewNames}${moreText}</ul>确认继续？`,
            confirmText: `确认删除 (${chosenItems.length})`,
            danger: true,
        });
        if (!ok) return;

        busy = true;
        deleteBtn.disabled = true;
        deleteBtn.textContent = '删除中…';
        try {
            await onDelete(chosenItems.map(it => it.id), chosenItems);
            if (typeof onReload === 'function') {
                await onReload();
            } else if (typeof onClose === 'function') {
                onClose();
            }
        } catch (err) {
            // 按钮回调不在 safeAsync 包装内，必须自行兜底，避免未处理的 Promise 拒绝
            console.error('[ST-Slimmer] 批量删除失败:', err);
            notify('error', `删除失败：${err?.message || err}`);
        } finally {
            busy = false;
            updateFooter();
        }
    };

    renderList();
    return { getSelectedIds: () => [...selected], rerender: renderList };
}

/**
 * 构建卡片式复选项（配合 .sts-check-grid，供各资产迁移向导共用）
 */
export function createCheckItem(text, checked = false) {
    const lbl = document.createElement('label');
    lbl.className = 'sts-check-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(checked);
    const sp = document.createElement('span');
    sp.textContent = text;
    lbl.append(cb, sp);
    return { lbl, cb };
}

/**
 * 构建带垂直间距的独立复选框表单行
 */
export function createCheckboxRow(text, checked = false) {
    const row = createCheckItem(text, checked);
    row.lbl.style.margin = '6px 0';
    return row;
}

/**
 * 构建标题旁的小问号「?」功能说明按钮与可展开提示面板（兼容桌面点击与移动端触屏）
 * @param {string} helpHtml 说明内容 HTML
 * @returns {{ btn: HTMLButtonElement, panel: HTMLDivElement }}
 */
export function createHelpTipToggle(helpHtml) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sts-help-btn';
    btn.innerHTML = '<i class="fa-regular fa-circle-question"></i>';
    btn.title = '查看说明';
    btn.setAttribute('aria-label', '查看说明');
    btn.setAttribute('aria-expanded', 'false');

    const panel = document.createElement('div');
    panel.className = 'sts-help-panel';
    panel.hidden = true;
    panel.innerHTML = helpHtml;

    btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const willOpen = panel.hidden;
        panel.hidden = !willOpen;
        btn.classList.toggle('is-open', willOpen);
        btn.setAttribute('aria-expanded', String(willOpen));
    };

    return { btn, panel };
}
