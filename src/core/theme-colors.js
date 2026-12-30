import { getSTContext } from './context.js';

const parsedColorCache = new Map();

export function parseRgbNumbers(cssColor, doc) {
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

export function luminance([r, g, b]) {
    const f = (v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function readThemeColors() {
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
    return { isDark, pBg, pText, readVar, pus };
}
