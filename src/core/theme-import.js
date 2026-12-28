import { sanitizeFileName } from './context.js';

const colors = ['main_text_color', 'italics_text_color', 'underline_text_color', 'quote_text_color',
    'blur_tint_color', 'chat_tint_color', 'user_mes_blur_tint_color', 'bot_mes_blur_tint_color',
    'shadow_color', 'border_color'];

export function parseTheme(text, getThemeObject) {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    const name = typeof data?.name === 'string' && data.name.trim();
    if (!name || sanitizeFileName(name, '') !== name) return null;
    // The host sanitizes the complete filename. Reject names it would truncate.
    if (new TextEncoder().encode(name + '.json').length > 255 || /[\u0080-\u009f]/.test(name)) return null;
    const theme = getThemeObject(name);
    const hasColor = colors.some(k => typeof data[k] === 'string' && data[k].trim());
    if (!hasColor && typeof data.custom_css !== 'string') return null;
    // Follow the host's theme field list. Never copy arbitrary JSON keys to power_user.
    for (const k of Object.keys(theme)) {
        if (k === 'name' || !Object.hasOwn(data, k)) continue;
        const value = data[k];
        if (!['string', 'boolean', 'number'].includes(typeof value)) return null;
        if ((colors.includes(k) || k === 'custom_css') && typeof value !== 'string') return null;
        theme[k] = value;
    }
    if (!Object.hasOwn(data, 'custom_css')) theme.custom_css = '';
    return theme;
}

export async function prepareThemeBatch(files, getThemeObject) {
    const rows = [];
    const seen = new Map();
    for (const file of files) {
        const row = { file };
        rows.push(row);
        try {
            row.theme = parseTheme(await file.text(), getThemeObject);
        } catch {
            row.theme = null;
        }
        if (!row.theme) {
            row.error = '不是有效的美化文件';
            continue;
        }
        const key = row.theme.name.toLowerCase();
        const previous = seen.get(key);
        if (previous) previous.skip = row.skip = '同批重名，请分别单独导入';
        seen.set(key, row);
    }
    return rows;
}
