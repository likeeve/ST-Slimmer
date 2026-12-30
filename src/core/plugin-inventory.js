import { EXTENSION_ID, safeDecodeURIComponent } from './context.js';

// 安装目录可能被改名。总览、侧栏与插件管理都按同一份安装清单计数。
const folder = safeDecodeURIComponent(new URL(import.meta.url).pathname)
    .match(/\/scripts\/extensions\/third-party\/([^/]+)\//i)?.[1];
const selfNames = new Set([EXTENSION_ID, folder].filter(Boolean).map(name => name.toLowerCase()));
export const uninstalledRawNames = new Set();
export const cleanFolderSlug = name => String(name || '').replace(/^third-party\//i, '').trim();
export const isSelfFolder = slug => selfNames.has(String(slug || '').toLowerCase());
export const isThirdPartyName = (name, type) => !['builtin', 'system'].includes(type) &&
    (name.startsWith('third-party/') || type === 'local' || type === 'global');

export function installedNames(mod) {
    if (!Array.isArray(mod?.extensionNames) || !mod.extensionNames.length) return null;
    const names = new Set();
    for (const item of mod.extensionNames) {
        const name = String(item || '').trim();
        if (name && !uninstalledRawNames.has(name)) names.add(name);
    }
    return names;
}

export function pluginCount(mod) {
    const names = installedNames(mod);
    if (!names) return null;
    let total = 0;
    for (const name of names) {
        if (isThirdPartyName(name, mod.extensionTypes?.[name]) && !isSelfFolder(cleanFolderSlug(name))) total++;
    }
    return total;
}
