/**
 * 通用防误触弹窗与内嵌平滑视图组件库 v1.2
 * 关键修复与升级：
 * 1. 动态计算酒馆当前主题亮度与对比度，防止全透明毛玻璃美化导致弹窗底色透明看不清字；
 * 2. 挂载至 document.documentElement 并自动做视口偏移拉回，防止部分美化给 body 加 transform 导致 fixed 错位；
 * 3. 修复点击穿透秒关 Bug：遮罩层仅在 pointerdown 与 click 均始于遮罩本身且打开满 160ms 后才响应关闭。
 */

import { escapeHtml, formatBytes, getSTContext, notify } from './context.js';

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
        '--sts-danger-bg': `rgba(${dangerRgb[0]}, ${dangerRgb[1]}, ${dangerRgb[2]}, ${isDark ? 0.16 : 0.13})`,
        '--sts-good': `rgb(${goodRgb[0]}, ${goodRgb[1]}, ${goodRgb[2]})`,
        '--sts-good-bg': `rgba(${goodRgb[0]}, ${goodRgb[1]}, ${goodRgb[2]}, ${isDark ? 0.16 : 0.13})`,
        '--sts-warn': `rgb(${warnRgb[0]}, ${warnRgb[1]}, ${warnRgb[2]})`,
        '--sts-warn-bg': `rgba(${warnRgb[0]}, ${warnRgb[1]}, ${warnRgb[2]}, ${isDark ? 0.18 : 0.15})`,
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
 * 空闲预热弹窗主题色采样缓存（消除首次点击按钮时的同步样式采样耗时）
 */
export function warmModalThemeCache() {
    if (typeof document === 'undefined' || !document.body) return;
    try { computeThemeVariables(); } catch {}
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

    // 快速无损短路：若当前遮罩已精确对齐可视视口，完全跳过样式重写与二次同步重排（消除移动端点击时的合成层抖动闪屏）
    const curRect = overlay.getBoundingClientRect();
    if (
        curRect.width > 0 && curRect.height > 0
        && Math.abs(curRect.width - vw) <= 1
        && Math.abs(curRect.height - vh) <= 1
        && Math.abs(curRect.left - targetLeft) <= 0.6
        && Math.abs(curRect.top - targetTop) <= 0.6
    ) {
        return;
    }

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
let activeSelectPopover = null;

export function closeActiveSelectPopover(restoreFocus = false) {
    if (!activeSelectPopover) return false;
    const cur = activeSelectPopover;
    activeSelectPopover = null;
    cur.cleanup();
    if (restoreFocus) {
        try { cur.triggerBtn?.focus({ preventScroll: true }); } catch {}
    }
    return true;
}

function scheduleAllViewportsSync() {
    if (activeSelectPopover) closeActiveSelectPopover(false);
    if (globalViewportRafId || !openOverlays.size || typeof requestAnimationFrame !== 'function') return;
    globalViewportRafId = requestAnimationFrame(() => {
        globalViewportRafId = 0;
        for (const ov of openOverlays) {
            if (ov.isConnected) syncOverlayViewportRect(ov);
            else openOverlays.delete(ov);
        }
    });
}

function onGlobalModalKeyDown(e) {
    if (e.key !== 'Escape') return;
    if (activeSelectPopover) {
        e.stopImmediatePropagation();
        e.preventDefault();
        closeActiveSelectPopover(true);
        return;
    }
    if (!openOverlays.size) return;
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
    if (activeSelectPopover?.hostOverlay === overlay) {
        closeActiveSelectPopover(false);
    }
    openOverlays.delete(overlay);
    overlayCloseMap.delete(overlay);
    if (openOverlays.size === 0 && typeof window !== 'undefined') {
        if (globalViewportRafId) {
            globalThis.cancelAnimationFrame?.(globalViewportRafId);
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

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'sts-nav-back-btn';
    backBtn.hidden = true;
    backBtn.innerHTML = '<i class="fa-solid fa-chevron-left"></i><span>总览</span>';

    const titleEl = document.createElement('h3');
    titleEl.className = 'sts-modal-title';
    titleEl.innerHTML = title;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-modal-close';
    closeBtn.setAttribute('aria-label', '关闭窗口');
    closeBtn.title = '关闭 (Esc)';
    closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';

    header.append(backBtn, titleEl, closeBtn);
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
        if (
            activeSelectPopover
            && !activeSelectPopover.popoverEl.contains(e.target)
            && !activeSelectPopover.triggerBtn.contains(e.target)
        ) {
            closeActiveSelectPopover(false);
            pointerDownOnBackdrop = false;
            e.stopPropagation();
            return;
        }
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
        setBackAction: (fnOrNull, label = '总览') => {
            if (typeof fnOrNull === 'function') {
                const sp = backBtn.querySelector('span');
                if (sp) sp.textContent = label;
                backBtn.onclick = fnOrNull;
                backBtn.hidden = false;
            } else {
                backBtn.onclick = null;
                backBtn.hidden = true;
            }
        },
    };
    if (id) activeModalsById.set(id, controller);
    return controller;
}

/**
 * Promise 化的轻量二次确认弹窗
 */
export function confirmModal({ title = '请确认操作', messageHtml = '', confirmText = '确认', cancelText = '取消', danger = false, focusCancel = false } = {}) {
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

        if (cancelText) actions.append(cancelBtn);
        actions.append(okBtn);
        footer.append(actions);
        // 危险操作默认聚焦「取消」，防止回车误确认
        try { (cancelText && (danger || focusCancel) ? cancelBtn : okBtn).focus({ preventScroll: true }); } catch {}
    });
}

/**
 * 将体积字符串拆分为加粗数值与浅色单位（如 "6.4 MB" -> "6.4<span ...> MB</span>"）
 */
export function formatSizeHtml(rawSizeStr) {
    const s = String(rawSizeStr || '').trim();
    const m = /^([−+-]?[\d.]+)\s*([a-zA-Z]+)$/.exec(s);
    if (!m) return escapeHtml(s);
    return `${escapeHtml(m[1])}<span class="sts-item-size-unit"> ${escapeHtml(m[2])}</span>`;
}

/**
 * 构建紧凑数值步进器 [-][input][+]（免弹软键盘微调，同时支持直接手输）
 */
export function createNumberStepper({ value = 0, min = 0, max = 999999, step = 1, onChange } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'sts-stepper';
    const clamp = (n) => Math.min(max, Math.max(min, Number.isFinite(n) ? Math.round(n) : min));

    const decBtn = document.createElement('button');
    decBtn.type = 'button';
    decBtn.className = 'sts-stepper-btn';
    decBtn.setAttribute('aria-label', '减少');
    decBtn.textContent = '−';

    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    if (max < 999999) input.max = String(max);
    input.className = 'sts-stepper-input';
    input.value = String(clamp(Number(value)));

    const incBtn = document.createElement('button');
    incBtn.type = 'button';
    incBtn.className = 'sts-stepper-btn';
    incBtn.setAttribute('aria-label', '增加');
    incBtn.textContent = '＋';

    const syncButtons = () => {
        const cur = clamp(parseInt(input.value, 10));
        decBtn.disabled = cur <= min;
        incBtn.disabled = cur >= max;
    };

    const stepBy = (delta, e) => {
        e.preventDefault();
        e.stopPropagation();
        const cur = clamp(parseInt(input.value, 10));
        const next = clamp(cur + delta);
        input.value = String(next);
        syncButtons();
        onChange?.(next, true);
    };

    decBtn.onclick = (e) => stepBy(-step, e);
    incBtn.onclick = (e) => stepBy(step, e);
    input.onclick = (e) => e.stopPropagation();
    input.oninput = () => {
        const parsed = parseInt(input.value, 10);
        if (!Number.isFinite(parsed)) return;
        const next = clamp(parsed);
        syncButtons();
        onChange?.(next, false);
    };
    input.onchange = () => {
        const next = clamp(parseInt(input.value, 10));
        input.value = String(next);
        syncButtons();
        onChange?.(next, true);
    };

    syncButtons();
    wrap.append(decBtn, input, incBtn);
    return {
        el: wrap,
        input,
        setValue: (v) => {
            input.value = String(clamp(Number(v)));
            syncButtons();
        },
        getValue: () => clamp(parseInt(input.value, 10)),
    };
}

function normalizeCustomSelectOption(raw) {
    if (Array.isArray(raw)) {
        return {
            value: String(raw[0] ?? ''),
            label: String(raw[1] ?? ''),
            tone: raw[2] ? String(raw[2]) : '',
            menuLabel: raw[3] ?? null,
        };
    }
    if (raw && typeof raw === 'object') {
        return {
            value: String(raw.value ?? ''),
            label: String(raw.label ?? ''),
            tone: raw.tone ? String(raw.tone) : '',
            menuLabel: raw.menuLabel ?? null,
        };
    }
    return { value: String(raw ?? ''), label: String(raw ?? ''), tone: '', menuLabel: null };
}

/**
 * 构建零 <select> 标签的自研轻量下拉选择器：
 * - 彻底绕开第三方下拉框美化脚本对 <select> 的全局劫持（避免浮层被挂到 body 低层级导致弹窗内点不动、关窗后错位残留）
 * - 彻底消除移动端 WebView 唤起原生系统 <select> 时的合成层重算闪屏
 * - 菜单直接挂载于当前弹窗遮罩层内，继承自适应主题配色并支持上下自动翻转与滚动即收起
 */
export function createCustomSelect({
    options = [],
    value,
    className = '',
    title = '',
    onChange = null,
} = {}) {
    let optList = (Array.isArray(options) ? options : []).map(normalizeCustomSelectOption);
    let currentVal = (() => {
        const initStr = value !== undefined ? String(value) : '';
        if (optList.some(o => o.value === initStr)) return initStr;
        return optList[0]?.value ?? '';
    })();

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = ['sts-select', 'sts-custom-select', className].filter(Boolean).join(' ');
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    if (title) btn.title = title;

    const labelSpan = document.createElement('span');
    labelSpan.className = 'sts-select-label';
    btn.appendChild(labelSpan);

    const syncButtonText = () => {
        const hit = optList.find(o => o.value === currentVal) || optList[0];
        if (hit && currentVal !== hit.value && !optList.some(o => o.value === currentVal)) {
            currentVal = hit.value;
        }
        labelSpan.textContent = hit ? hit.label : '';
    };
    syncButtonText();

    Object.defineProperty(btn, 'value', {
        get: () => currentVal,
        set: (next) => {
            const nextStr = String(next ?? '');
            if (optList.some(o => o.value === nextStr) || !optList.length) {
                currentVal = nextStr;
            } else if (optList[0]) {
                currentVal = optList[0].value;
            }
            syncButtonText();
        },
        configurable: true,
    });

    btn.setOptions = (nextOptions, nextValue) => {
        if (activeSelectPopover?.triggerBtn === btn) closeActiveSelectPopover(false);
        optList = (Array.isArray(nextOptions) ? nextOptions : []).map(normalizeCustomSelectOption);
        if (nextValue !== undefined) {
            currentVal = String(nextValue);
        }
        if (!optList.some(o => o.value === currentVal)) {
            currentVal = optList[0]?.value ?? '';
        }
        syncButtonText();
    };

    btn.refreshLabel = syncButtonText;

    function openPopover() {
        if (btn.disabled || !optList.length || !btn.isConnected) return;
        if (activeSelectPopover?.triggerBtn === btn) {
            closeActiveSelectPopover(false);
            return;
        }
        closeActiveSelectPopover(false);

        const hostOverlay = btn.closest('.sts-modal-overlay') || document.body;
        const isOverlayHost = Boolean(hostOverlay?.classList?.contains('sts-modal-overlay'));

        // 1. 在任何 DOM 插入前先一次性读取干净布局几何（0 强制重排开销）
        const hostRect = hostOverlay.getBoundingClientRect();
        const btnRect = btn.getBoundingClientRect();
        const hostCssW = isOverlayHost ? (hostOverlay.clientWidth || hostRect.width) : window.innerWidth;
        const hostCssH = isOverlayHost ? (hostOverlay.clientHeight || hostRect.height) : window.innerHeight;
        const scaleX = (isOverlayHost && hostCssW > 0 && hostRect.width > 0) ? (hostRect.width / hostCssW) : 1;
        const scaleY = (isOverlayHost && hostCssH > 0 && hostRect.height > 0) ? (hostRect.height / hostCssH) : 1;

        const localLeft = isOverlayHost ? (btnRect.left - hostRect.left) / scaleX : btnRect.left;
        const localRight = isOverlayHost ? (btnRect.right - hostRect.left) / scaleX : btnRect.right;
        const localTop = isOverlayHost ? (btnRect.top - hostRect.top) / scaleY : btnRect.top;
        const localBottom = isOverlayHost ? (btnRect.bottom - hostRect.top) / scaleY : btnRect.bottom;
        const localBtnW = Math.max(0, localRight - localLeft);

        const popover = document.createElement('div');
        popover.className = 'sts-select-popover';
        if (!isOverlayHost) {
            popover.classList.add('is-fixed-fallback');
            applySafeThemeVariables(popover);
        }
        popover.setAttribute('role', 'listbox');

        const stopBubble = (ev) => ev.stopPropagation();
        popover.addEventListener('mousedown', stopBubble);
        popover.addEventListener('touchstart', stopBubble, { passive: true });
        popover.addEventListener('pointerdown', stopBubble);
        popover.addEventListener('click', stopBubble);

        let selectedOptionBtn = null;
        let selectedIdx = 0;
        for (let i = 0; i < optList.length; i++) {
            const opt = optList[i];
            const itemBtn = document.createElement('button');
            itemBtn.type = 'button';
            itemBtn.className = 'sts-select-option';
            const isSel = opt.value === currentVal;
            if (isSel) {
                itemBtn.classList.add('is-selected');
                selectedOptionBtn = itemBtn;
                selectedIdx = i;
            }
            if (opt.tone) itemBtn.classList.add(`is-${opt.tone}`);
            itemBtn.setAttribute('role', 'option');
            itemBtn.setAttribute('aria-selected', isSel ? 'true' : 'false');

            const txt = document.createElement('span');
            txt.className = 'sts-select-option-text';
            txt.textContent = typeof opt.menuLabel === 'function'
                ? opt.menuLabel(currentVal)
                : (opt.menuLabel ?? opt.label);

            const check = document.createElement('i');
            check.className = 'fa-solid fa-check sts-select-check';

            itemBtn.append(txt, check);
            const commitSelect = (ev, viaKeyboard = false) => {
                ev.preventDefault();
                ev.stopPropagation();
                const changed = opt.value !== currentVal;
                currentVal = opt.value;
                syncButtonText();
                closeActiveSelectPopover(viaKeyboard);
                if (changed) {
                    if (typeof onChange === 'function') onChange(currentVal, btn);
                    btn.dispatchEvent(new Event('change'));
                }
            };
            itemBtn.addEventListener('click', (ev) => commitSelect(ev, ev.detail === 0));
            popover.appendChild(itemBtn);
        }

        // 2. 插入 DOM 前一次性写好尺寸与纵向坐标，避免在重型美化 CSS 下连续多次「写样式→读尺寸」布局抖动
        const gap = 5;
        const spaceBelow = hostCssH - localBottom - gap - 8;
        const spaceAbove = localTop - gap - 8;
        const estNaturalH = optList.length * 36 + 10;
        const flipUp = spaceBelow < Math.min(estNaturalH, 172) && spaceAbove > spaceBelow;
        const maxH = Math.max(96, Math.min(264, flipUp ? spaceAbove : spaceBelow));

        const minW = Math.max(124, Math.round(localBtnW));
        const maxW = Math.max(160, Math.min(340, Math.round(hostCssW - 16)));
        popover.style.minWidth = `${minW}px`;
        popover.style.maxWidth = `${maxW}px`;
        popover.style.maxHeight = `${Math.round(maxH)}px`;
        if (flipUp) {
            popover.style.top = 'auto';
            popover.style.bottom = `${Math.round(hostCssH - localTop + gap)}px`;
        } else {
            popover.style.bottom = 'auto';
            popover.style.top = `${Math.round(localBottom + gap)}px`;
        }
        popover.style.left = `${Math.max(8, Math.round(Math.min(localLeft, hostCssW - minW - 8)))}px`;

        hostOverlay.appendChild(popover);
        btn.classList.add('is-open');
        btn.setAttribute('aria-expanded', 'true');

        // 3. 仅单次读取实际宽度做右边缘贴边修正
        const popW = popover.offsetWidth;
        const rawLeft = (localLeft + popW > hostCssW - 8) ? (localRight - popW) : localLeft;
        const finalLeft = Math.max(8, Math.round(Math.min(rawLeft, hostCssW - popW - 8)));
        if (`${finalLeft}px` !== popover.style.left) {
            popover.style.left = `${finalLeft}px`;
        }

        if (selectedOptionBtn && selectedIdx > 4 && estNaturalH > maxH) {
            selectedOptionBtn.scrollIntoView({ block: 'nearest' });
        }

        const onOutsidePointerDown = (ev) => {
            if (popover.contains(ev.target) || btn.contains(ev.target)) return;
            closeActiveSelectPopover(false);
        };
        const onHostScroll = (ev) => {
            if (popover.contains(ev.target)) return;
            closeActiveSelectPopover(false);
        };

        document.addEventListener('pointerdown', onOutsidePointerDown, true);
        hostOverlay.addEventListener('scroll', onHostScroll, true);

        activeSelectPopover = {
            popoverEl: popover,
            triggerBtn: btn,
            hostOverlay,
            cleanup: () => {
                document.removeEventListener('pointerdown', onOutsidePointerDown, true);
                hostOverlay.removeEventListener('scroll', onHostScroll, true);
                btn.classList.remove('is-open');
                btn.setAttribute('aria-expanded', 'false');
                popover.remove();
            },
        };
    }

    // 鼠标端对齐原生 <select> 在按下瞬间 (pointerdown) 立即展开，省去松开按键前 ~120ms 等待；
    // 触屏端仍保持在 click 展开，防止手指在列表上滑动滚屏时误弹菜单。
    let handledOnPointerDown = false;
    btn.addEventListener('pointerdown', (e) => {
        if (btn.disabled || e.pointerType !== 'mouse' || e.button !== 0) return;
        handledOnPointerDown = true;
        const clearFlag = () => {
            window.removeEventListener('pointerup', clearFlag, true);
            window.removeEventListener('pointercancel', clearFlag, true);
            setTimeout(() => { handledOnPointerDown = false; }, 0);
        };
        window.addEventListener('pointerup', clearFlag, true);
        window.addEventListener('pointercancel', clearFlag, true);
        e.preventDefault();
        e.stopPropagation();
        openPopover();
    });

    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (handledOnPointerDown && e.detail > 0) {
            handledOnPointerDown = false;
            return;
        }
        handledOnPointerDown = false;
        openPopover();
    });

    btn.addEventListener('keydown', (e) => {
        if (btn.disabled) return;
        if (e.key === 'Tab' && activeSelectPopover?.triggerBtn === btn) {
            closeActiveSelectPopover(false);
            return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!activeSelectPopover || activeSelectPopover.triggerBtn !== btn) {
                openPopover();
                return;
            }
            const curIdx = Math.max(0, optList.findIndex(o => o.value === currentVal));
            const nextIdx = e.key === 'ArrowDown'
                ? Math.min(optList.length - 1, curIdx + 1)
                : Math.max(0, curIdx - 1);
            if (nextIdx !== curIdx && optList[nextIdx]) {
                currentVal = optList[nextIdx].value;
                syncButtonText();
                closeActiveSelectPopover(false);
                if (typeof onChange === 'function') onChange(currentVal, btn);
                btn.dispatchEvent(new Event('change'));
            }
        }
    });

    return btn;
}

/**
 * 在指定容器内原地渲染三重防误触「多选批量删除」视图
 */
export function renderMultiDeleteView(bodyEl, footerEl, {
    subtitle = '',
    items = [],
    filters = [],
    sortOptions = [],
    defaultSort = '',
    extraHeaderActions = null,
    renderRowExtraActions = null,
    extraFooterButtons = null,
    confirmExtraHtml = '',
    actionButtonText = '清理选项',
    customConfirmModal = null,
    onClose = null,
    onDelete,
    onReload = null,
    onSelectionChange = null,
}) {
    const selected = new Set();
    let unlockInUse = false;
    let searchQuery = '';
    let activeFilter = filters[0]?.value || 'all';
    let activeSort = defaultSort || sortOptions[0]?.value || '';
    let busy = false;
    const isCoarsePointer = Boolean(globalThis.matchMedia?.('(pointer: coarse)').matches);

    const itemById = new Map();
    for (const it of items) itemById.set(it.id, it);
    const getItemBytes = (it) => Number(it?.sizeBytes ?? it?.bytes ?? it?.size) || 0;

    if (activeSelectPopover && (!activeSelectPopover.triggerBtn?.isConnected || bodyEl.contains(activeSelectPopover.triggerBtn))) {
        closeActiveSelectPopover(false);
    }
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
    searchInput.placeholder = '搜索…';
    searchInput.oninput = () => {
        searchQuery = searchInput.value.trim().toLowerCase();
        renderLimit = PAGE_SIZE;
        renderList();
    };
    toolbar.appendChild(searchInput);

    if (Array.isArray(sortOptions) && sortOptions.length > 1) {
        const sortSel = createCustomSelect({
            options: sortOptions.map(o => ({ value: o.value, label: o.label })),
            value: activeSort,
            onChange: (val) => {
                activeSort = val;
                renderLimit = PAGE_SIZE;
                renderList();
            },
        });
        toolbar.appendChild(sortSel);
    }

    const selectVisibleBtn = document.createElement('button');
    selectVisibleBtn.type = 'button';
    selectVisibleBtn.className = 'sts-btn sts-btn-sm';
    selectVisibleBtn.textContent = '全选';

    const clearSelBtn = document.createElement('button');
    clearSelBtn.type = 'button';
    clearSelBtn.className = 'sts-btn sts-btn-sm';
    clearSelBtn.textContent = '清空';

    toolbar.append(selectVisibleBtn, clearSelBtn);
    stage.appendChild(toolbar);

    const hasInUseItems = items.some(it => (it.inUse || it.userLocked) && !it.systemLocked);
    if (hasInUseItems) {
        const lockRow = document.createElement('label');
        lockRow.className = 'sts-row sts-hint sts-lock-toggle';
        const lockBox = document.createElement('input');
        lockBox.type = 'checkbox';
        lockBox.checked = false;
        lockBox.onchange = () => {
            if (busy) {
                lockBox.checked = unlockInUse;
                return;
            }
            unlockInUse = lockBox.checked;
            if (!unlockInUse) {
                for (const it of items) {
                    if (it.inUse || it.userLocked) selected.delete(it.id);
                }
            }
            renderList();
        };
        const lockSpan = document.createElement('span');
        lockSpan.textContent = '解锁使用中 / 已上锁项';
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

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'sts-btn sts-btn-primary';
    deleteBtn.disabled = true;
    actions.appendChild(deleteBtn);

    footerEl.append(statusSpan, actions);

    function getFilteredItems() {
        const activeFilterObj = activeFilter === 'all' ? null : filters.find(f => f.value === activeFilter);
        const filtered = items.filter(it => {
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
        if (activeSort && sortOptions.length > 1) {
            const sortObj = sortOptions.find(s => s.value === activeSort);
            if (typeof sortObj?.compare === 'function') {
                filtered.sort(sortObj.compare);
            }
        }
        return filtered;
    }

    function isSelectable(it) {
        if (it.systemLocked) return false;
        if (it.userLocked && !unlockInUse) return false;
        if (it.inUse && !unlockInUse) return false;
        return true;
    }

    function calcSelectedBytes() {
        let sum = 0;
        for (const id of selected) {
            sum += getItemBytes(itemById.get(id));
        }
        return sum;
    }

    function updateFooter() {
        const count = selected.size;
        const selectedBytes = count > 0 ? calcSelectedBytes() : 0;
        if (count > 0 && selectedBytes > 0) {
            statusSpan.textContent = `已选 ${count} 项 · 约 ${formatBytes(selectedBytes)}`;
        } else if (count > 0) {
            statusSpan.textContent = `已选 ${count} / ${items.length} 项`;
        } else {
            statusSpan.textContent = `共 ${items.length} 项`;
        }
        deleteBtn.textContent = count > 0 ? `${actionButtonText} (${count})` : actionButtonText;
        deleteBtn.disabled = busy || count === 0;
        onSelectionChange?.([...selected]);
    }

    function renderList() {
        listEl.replaceChildren();
        const visible = getFilteredItems();
        if (!visible.length) {
            const empty = document.createElement('div');
            empty.className = 'sts-empty';
            empty.textContent = items.length ? '无匹配项' : '暂无可清理项';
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

            const checkZone = document.createElement('label');
            checkZone.className = 'sts-check-zone';
            checkZone.onclick = (e) => e.stopPropagation();

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = selected.has(it.id);
            cb.disabled = busy || !canPick;
            cb.onchange = () => {
                if (busy) {
                    cb.checked = selected.has(it.id);
                    return;
                }
                if (cb.checked) selected.add(it.id);
                else selected.delete(it.id);
                row.classList.toggle('is-selected', cb.checked);
                updateFooter();
            };
            checkZone.appendChild(cb);

            const main = document.createElement('div');
            main.className = 'sts-list-main';
            if (!isCoarsePointer) {
                main.style.cursor = canPick ? 'pointer' : 'default';
                main.onclick = () => {
                    if (busy || !canPick) return;
                    cb.checked = !cb.checked;
                    cb.onchange();
                };
            }

            const titleLine = document.createElement('div');
            titleLine.className = 'sts-list-title';
            const nameSpan = document.createElement('span');
            nameSpan.textContent = it.name;
            titleLine.appendChild(nameSpan);

            for (const b of it.badges || []) {
                const badge = document.createElement('span');
                badge.className = `sts-badge ${b.type ? 'sts-badge-' + b.type : ''}`;
                badge.textContent = b.text;
                if (b.title || (b.text && b.text.length > 10)) {
                    badge.title = b.title || b.text;
                }
                titleLine.appendChild(badge);
            }

            main.appendChild(titleLine);
            if (it.sub) {
                const subLine = document.createElement('div');
                subLine.className = 'sts-list-sub';
                subLine.textContent = it.sub;
                main.appendChild(subLine);
            }

            row.append(checkZone, main);

            if (it.sizeText || it.sizeBytes > 0) {
                const sizeCol = document.createElement('div');
                sizeCol.className = 'sts-item-size';
                const sizeMain = document.createElement('div');
                sizeMain.className = 'sts-item-size-main';
                if (it.sizeBytes >= 5 * 1024 * 1024) sizeMain.classList.add('is-heavy');
                else if (it.sizeBytes >= 1024 * 1024) sizeMain.classList.add('is-medium');
                sizeMain.innerHTML = formatSizeHtml(it.sizeText || formatBytes(it.sizeBytes));
                sizeCol.appendChild(sizeMain);
                if (it.sizeSub) {
                    const sizeSub = document.createElement('div');
                    sizeSub.className = 'sts-item-size-sub';
                    sizeSub.textContent = it.sizeSub;
                    sizeCol.appendChild(sizeSub);
                }
                row.appendChild(sizeCol);
            }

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
            moreBtn.textContent = `加载更多 (${slice.length}/${visible.length})`;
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

        if (typeof customConfirmModal === 'function') {
            busy = true;
            deleteBtn.disabled = true;
            let viewReplaced = false;
            try {
                const handled = await customConfirmModal(chosenItems.map(it => it.id), chosenItems);
                if (handled) {
                    viewReplaced = true;
                    if (typeof onReload === 'function') {
                        await onReload();
                    } else if (typeof onClose === 'function') {
                        onClose();
                    }
                }
            } catch (err) {
                console.error('[ST-Slimmer] 清理操作失败:', err);
                notify('error', `操作失败：${err?.message || err}`);
            } finally {
                busy = false;
                if (!viewReplaced && deleteBtn.isConnected) updateFooter();
            }
            return;
        }

        const selectedBytes = chosenItems.reduce((s, it) => s + getItemBytes(it), 0);
        const previewNames = chosenItems.slice(0, 15).map(it => `<li>${escapeHtml(it.name)}</li>`).join('');
        const moreText = chosenItems.length > 15 ? `<li>…等共 ${chosenItems.length} 项</li>` : '';
        const freeSpaceHtml = selectedBytes > 0
            ? `<div style="margin-top:2px;">预计释放约 <strong>${formatBytes(selectedBytes)}</strong> 空间</div>`
            : '';

        const ok = await confirmModal({
            title: '确认永久删除',
            messageHtml: `即将彻底删除以下 <strong>${chosenItems.length}</strong> 项，不可恢复：${freeSpaceHtml}${confirmExtraHtml ? `<div class="sts-hint" style="margin-top:2px;">${confirmExtraHtml}</div>` : ''}<ul style="margin:8px 0;padding-left:20px;max-height:170px;overflow:auto;">${previewNames}${moreText}</ul>`,
            confirmText: `确认删除 (${chosenItems.length})`,
            danger: true,
        });
        if (!ok) return;

        busy = true;
        deleteBtn.disabled = true;
        deleteBtn.textContent = '处理中…';
        let viewReplaced = false;
        try {
            await onDelete(chosenItems.map(it => it.id), chosenItems);
            viewReplaced = true;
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
            if (!viewReplaced && deleteBtn.isConnected) updateFooter();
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

/**
 * 帧时间片让出器：单次连续同步计算超过 budgetMs（默认 12ms）时自动让出主线程一帧，
 * 保证大批量解析/查重期间按钮点击、滚动、停止与切页始终 60fps 丝滑响应。
 */
export function createFrameYielder(budgetMs = 12) {
    const nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let sliceStart = nowFn();
    return async function yieldIfNeeded(force = false) {
        if (force || nowFn() - sliceStart >= budgetMs) {
            await new Promise(resolve => setTimeout(resolve, 0));
            sliceStart = nowFn();
        }
    };
}

/**
 * 受控并发池 + 自动时间片让出 + 节流进度回调（彻底替代大数组全量 Promise.all 卡界面）
 */
export async function runBoundedPool(items, workerFn, {
    concurrency = 5,
    shouldAbort = null,
    onProgress = null,
    progressIntervalMs = 65,
} = {}) {
    const list = Array.isArray(items) ? items : [];
    const total = list.length;
    if (!total) {
        onProgress?.(0, 0);
        return [];
    }
    const results = new Array(total);
    let cursor = 0;
    let completed = 0;
    let lastEmitAt = 0;
    const yieldIfNeeded = createFrameYielder(12);

    const emitProgress = (force = false) => {
        if (typeof onProgress !== 'function') return;
        const now = Date.now();
        if (force || completed >= total || now - lastEmitAt >= progressIntervalMs) {
            lastEmitAt = now;
            onProgress(completed, total);
        }
    };

    const workerCount = Math.max(1, Math.min(concurrency, total));
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (!shouldAbort?.() && cursor < total) {
            const idx = cursor++;
            if (idx >= total) break;
            try {
                results[idx] = await workerFn(list[idx], idx);
            } finally {
                completed++;
                if (!shouldAbort?.()) emitProgress(completed === 1 || completed === total);
            }
            await yieldIfNeeded();
        }
    }));
    return results;
}

/**
 * 构建带可选「停止」按钮与不确定态动画的内联扫描进度条组件
 */
export function createScanProgressBar() {
    const wrap = document.createElement('div');
    wrap.className = 'sts-scan-progress';
    wrap.hidden = true;

    const topRow = document.createElement('div');
    topRow.className = 'sts-scan-progress-head';

    const textEl = document.createElement('span');
    textEl.className = 'sts-hint sts-scan-progress-text';

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'sts-btn sts-btn-sm';
    stopBtn.textContent = '停止';
    stopBtn.hidden = true;

    topRow.append(textEl, stopBtn);

    const bar = document.createElement('progress');
    wrap.append(topRow, bar);

    return {
        el: wrap,
        bar,
        textEl,
        stopBtn,
        show(text = '扫描中…', onStop = null) {
            wrap.hidden = false;
            textEl.textContent = text;
            bar.max = 100;
            bar.value = 0;
            bar.classList.remove('is-indeterminate');
            if (typeof onStop === 'function') {
                stopBtn.hidden = false;
                stopBtn.disabled = false;
                stopBtn.onclick = () => {
                    stopBtn.disabled = true;
                    textEl.textContent = '正在停止…';
                    onStop();
                };
            } else {
                stopBtn.hidden = true;
                stopBtn.onclick = null;
            }
        },
        update(done, total, text = '') {
            wrap.hidden = false;
            bar.classList.remove('is-indeterminate');
            bar.max = Math.max(1, Number(total) || 1);
            bar.value = Math.min(bar.max, Math.max(0, Number(done) || 0));
            if (text) textEl.textContent = text;
        },
        setIndeterminate(text = '扫描中…') {
            wrap.hidden = false;
            bar.removeAttribute('value');
            bar.classList.add('is-indeterminate');
            if (text) textEl.textContent = text;
        },
        hide() {
            wrap.hidden = true;
            stopBtn.onclick = null;
        },
    };
}

/**
 * 渲染与「全馆存档」一致的首次手动触发待扫卡片（0ms 秒开，点击后显示进度条与停止按钮）
 */
export function renderManualScanStandby(container, {
    summaryHtml = '',
    buttonText = '开始扫描',
    buttonIcon = 'fa-magnifying-glass',
    extraTopNode = null,
    onStart,
}) {
    container.replaceChildren();
    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    if (extraTopNode instanceof HTMLElement) {
        stage.appendChild(extraTopNode);
    }

    const prog = createScanProgressBar();
    stage.appendChild(prog.el);

    const listBox = document.createElement('div');
    listBox.className = 'sts-list';

    const emptyBox = document.createElement('div');
    emptyBox.className = 'sts-empty';
    emptyBox.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:12px;padding:30px 14px;';

    if (summaryHtml) {
        const sumEl = document.createElement('div');
        sumEl.innerHTML = summaryHtml;
        emptyBox.appendChild(sumEl);
    }

    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'sts-btn sts-btn-primary sts-pill-btn';
    startBtn.innerHTML = `<i class="fa-solid ${buttonIcon}"></i><span>${escapeHtml(buttonText)}</span>`;

    emptyBox.appendChild(startBtn);
    listBox.appendChild(emptyBox);
    stage.appendChild(listBox);
    container.appendChild(stage);

    let running = false;
    let aborted = false;

    startBtn.onclick = async () => {
        if (running) return;
        running = true;
        aborted = false;
        startBtn.disabled = true;
        prog.show('准备扫描…', () => { aborted = true; });
        try {
            await onStart({
                progress: prog,
                shouldAbort: () => aborted || !stage.isConnected,
            });
        } catch (err) {
            if (!aborted && stage.isConnected) {
                console.error('[ST-Slimmer] 扫描失败', err);
                notify('error', '扫描失败，请重试：' + (err?.message || err));
            }
        } finally {
            running = false;
            if (stage.isConnected) {
                startBtn.disabled = false;
                prog.hide();
            }
        }
    };

    return {
        abort: () => { aborted = true; },
        progress: prog,
        trigger: () => startBtn.click(),
    };
}

/**
 * 渲染 iOS & Pearcleaner 风格的同源组切换条 + 组内「选 1 项保留 + 勾选其余清理/合并」列表
 * 彻底消除“新版/旧版”主观臆测与 A-B、B-C、C-A 组合爆炸
 */
export function renderMergeGroupSelector(container, {
    clusters = [],
    activeClusterIdx = 0,
    clusterSearch = '',
    onClusterSearch = null,
    onSelectCluster = null,
    reasonText = '',
    members = [],
    baseId = '',
    checkedIds = new Set(),
    onChangeBase,
    onToggleCheck,
    onToggleAll = null,
}) {
    if (clusters.length > 1) {
        const bar = document.createElement('div');
        bar.className = 'sts-cluster-bar';

        const strip = document.createElement('div');
        strip.className = 'sts-cluster-strip';
        const chipNodes = [];

        clusters.forEach((cl, idx) => {
            const hay = `${cl.title} ${(cl.members || []).map(m => m.name || m.label || '').join(' ')}`.toLowerCase();
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `sts-cluster-chip ${idx === activeClusterIdx ? 'is-active' : ''}`;
            chip.innerHTML = `
                <span class="sts-cluster-chip-name">${escapeHtml(cl.title || `组 ${idx + 1}`)}</span>
                <span class="sts-cluster-chip-count">${(cl.members || []).length}</span>
            `;
            chip.onclick = () => onSelectCluster?.(idx);
            chipNodes.push({ chip, hay });
            strip.appendChild(chip);
        });

        const applyStripFilter = (rawQ) => {
            const q = String(rawQ || '').trim().toLowerCase();
            for (const { chip, hay } of chipNodes) {
                chip.hidden = Boolean(q && !hay.includes(q));
            }
        };
        applyStripFilter(clusterSearch);

        if (clusters.length > 5 && typeof onClusterSearch === 'function') {
            const topRow = document.createElement('div');
            topRow.className = 'sts-cluster-bar-top';
            const searchIn = document.createElement('input');
            searchIn.type = 'search';
            searchIn.className = 'sts-input sts-search';
            searchIn.placeholder = `筛选同源组 (${clusters.length})…`;
            searchIn.value = clusterSearch;
            // 原地过滤胶囊条，避免外层重绘销毁输入框导致焦点与输入法组合态丢失
            searchIn.oninput = () => {
                applyStripFilter(searchIn.value);
                onClusterSearch(searchIn.value);
            };
            topRow.appendChild(searchIn);
            bar.appendChild(topRow);
        }

        bar.appendChild(strip);
        container.appendChild(bar);
    }

    const headRow = document.createElement('div');
    headRow.className = 'sts-merge-group-head';
    const leftMeta = document.createElement('div');
    leftMeta.className = 'sts-row';
    leftMeta.style.cssText = 'gap:6px;margin:0;';
    if (reasonText) {
        leftMeta.innerHTML = `<span class="sts-badge sts-badge-em">${escapeHtml(reasonText)}</span>`;
    }
    const selectableOthers = members.filter(m => m.id !== baseId && !m.lockedSource);
    headRow.appendChild(leftMeta);

    if (selectableOthers.length >= 2) {
        const allChecked = selectableOthers.every(m => checkedIds.has(m.id));
        const toggleAllBtn = document.createElement('button');
        toggleAllBtn.type = 'button';
        toggleAllBtn.className = 'sts-btn sts-btn-sm';
        toggleAllBtn.textContent = allChecked ? '取消全选' : '勾选其余';
        toggleAllBtn.onclick = () => {
            const nextState = !allChecked;
            if (typeof onToggleAll === 'function') {
                onToggleAll(selectableOthers.map(m => m.id), nextState);
                return;
            }
            // 先批量更新前 N-1 项集合状态，仅最后一项触发一次视图与差异重算
            for (let i = 0; i < selectableOthers.length - 1; i++) {
                const id = selectableOthers[i].id;
                if (nextState) checkedIds.add(id);
                else checkedIds.delete(id);
            }
            onToggleCheck?.(selectableOthers[selectableOthers.length - 1].id, nextState);
        };
        headRow.appendChild(toggleAllBtn);
    }
    container.appendChild(headRow);

    const listEl = document.createElement('div');
    listEl.className = 'sts-list';

    for (const m of members) {
        const isBase = m.id === baseId;
        const isChecked = !isBase && (m.lockedSource || checkedIds.has(m.id));

        const row = document.createElement('div');
        row.className = `sts-list-item sts-merge-member ${isBase ? 'is-keep-base' : (isChecked ? 'is-clean-target' : '')}`.trim();

        const checkZone = document.createElement('label');
        checkZone.className = 'sts-check-zone';
        checkZone.onclick = (e) => e.stopPropagation();

        if (isBase) {
            checkZone.innerHTML = '<i class="fa-solid fa-shield-heart sts-merge-base-icon" title="保留基准"></i>';
        } else {
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = isChecked;
            cb.disabled = Boolean(m.lockedSource);
            cb.title = m.lockedSource ? '合并来源' : '勾选以合并/清理此项';
            cb.onchange = () => onToggleCheck?.(m.id, cb.checked);
            checkZone.appendChild(cb);
        }

        const main = document.createElement('div');
        main.className = 'sts-list-main';
        const badgesHtml = (Array.isArray(m.badges) ? m.badges : [])
            .map(b => `<span class="sts-badge ${b.type ? `sts-badge-${b.type}` : ''}">${escapeHtml(b.text)}</span>`)
            .join('');
        main.innerHTML = `
            <div class="sts-list-title">
                <span>${escapeHtml(m.name)}</span>
                ${badgesHtml}
            </div>
            ${m.sub ? `<div class="sts-list-sub">${escapeHtml(m.sub)}</div>` : ''}
        `;

        if (!isBase && !m.lockedSource) {
            row.style.cursor = 'pointer';
            row.onclick = () => onToggleCheck?.(m.id, !checkedIds.has(m.id));
        }

        row.append(checkZone, main);

        if (m.sizeText || m.sizeBytes > 0) {
            const sizeCol = document.createElement('div');
            sizeCol.className = 'sts-item-size';
            const sizeMain = document.createElement('div');
            sizeMain.className = 'sts-item-size-main';
            sizeMain.innerHTML = formatSizeHtml(m.sizeText || formatBytes(m.sizeBytes));
            sizeCol.appendChild(sizeMain);
            row.appendChild(sizeCol);
        }

        if (isBase) {
            const keepPill = document.createElement('span');
            keepPill.className = 'sts-merge-keep-tag';
            keepPill.innerHTML = '<i class="fa-solid fa-check"></i><span>保留</span>';
            row.appendChild(keepPill);
        } else if (!m.disableBaseSwitch) {
            const switchBtn = document.createElement('button');
            switchBtn.type = 'button';
            switchBtn.className = 'sts-btn sts-btn-sm sts-keep-switch-btn';
            switchBtn.textContent = '设为保留';
            switchBtn.onclick = (e) => {
                e.stopPropagation();
                onChangeBase?.(m.id);
            };
            row.appendChild(switchBtn);
        }

        listEl.appendChild(row);
    }

    container.appendChild(listEl);
}
