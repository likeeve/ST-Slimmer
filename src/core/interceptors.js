/**
 * 启动期极轻量导入与删卡事件代理外壳 (Zero-Weight Lazy Interceptor Proxy)
 * 仅在启动期挂载原生 DOM / 酒馆事件委托（无任何重型模块静态依赖）；
 * 只有当用户真正选择文件导入或点击删除角色时，才按需动态 import 对应的业务模块！
 */

import { apiPost, bindFileInputInterceptor, fnv1aHash, getSTContext, isGenerating, safeAsync, safeImport } from './context.js';
import { getSettings } from './settings.js';

let interceptorsBound = false;
let presetSwitchGuardTimer = null;

/**
 * 启动期与切预设期的极轻量指纹前置比对：
 * 若当前「全局 + 预设 + 角色」已启用正则指纹已在 scannedRegexFingerprints 中（或当前无任何启用正则），
 * 直接在 0.05ms 内短路返回，彻底免去动态拉入 200KB+ 正则/美化/弹窗模块与全预设 JSON 解析！
 */
function canSkipActiveRegexGuardFast() {
    const ctx = getSTContext();
    if (!ctx) return false;
    const pm = ctx.getPresetManager?.('openai') || ctx.getPresetManager?.();
    if (!pm || typeof pm.readPresetExtensionField !== 'function') return false;

    let activePresetName = '';
    if (typeof document !== 'undefined') {
        const sel = document.getElementById('settings_preset_openai');
        if (sel instanceof HTMLSelectElement) {
            activePresetName = sel.options[sel.selectedIndex]?.textContent?.trim() || '';
        }
    }
    if (!activePresetName) {
        try { activePresetName = pm.getSelectedPresetName?.() || ''; } catch {}
    }

    let presetScripts = [];
    try {
        const raw = pm.readPresetExtensionField({ path: 'regex_scripts' });
        if (Array.isArray(raw)) presetScripts = raw;
    } catch {
        return false;
    }

    const globals = Array.isArray(ctx.extensionSettings?.regex) ? ctx.extensionSettings.regex : [];
    const charObj = (ctx.characterId != null && !ctx.groupId) ? ctx.characters?.[ctx.characterId] : null;
    const charAvatar = charObj?.avatar || '';
    const charScripts = Array.isArray(charObj?.data?.extensions?.regex_scripts)
        ? charObj.data.extensions.regex_scripts
        : [];

    const scopeKey = `p:${activePresetName}|c:${charAvatar}`;
    const parts = [scopeKey];
    const appendEnabled = (arr) => {
        for (const s of arr) {
            if (!s || s.disabled) continue;
            parts.push(`${s.id || ''}:${String(s.findRegex || '').trim()}:${String(s.replaceString || '').length}`);
        }
    };
    appendEnabled(globals);
    appendEnabled(presetScripts);
    appendEnabled(charScripts);

    if (parts.length === 1) return true; // 当前无任何启用中的正则，无需加载重型检测模块
    const fp = `${scopeKey}#${fnv1aHash(parts.join('|'))}`;
    const scanned = getSettings().scannedRegexFingerprints;
    return Array.isArray(scanned) && scanned.includes(fp);
}

/** 记录运行期各第三方扩展注册的斜杠命令来源：cmdLower -> Set<folderSlugLower> */
export const slashCommandRegistrations = new Map();

function hookSlashCommandRegistry(ctx) {
    const parser = ctx?.SlashCommandParser;
    if (!parser || typeof parser.addCommandObject !== 'function' || parser.addCommandObject._stsWrapped) return;
    const origAdd = parser.addCommandObject.bind(parser);
    const wrapped = function (cmdObj, ...rest) {
        try {
            const stack = String(new Error().stack || '');
            const m = stack.match(/\/extensions\/third-party\/([^/?#:\s)]+)\//i);
            if (m?.[1] && cmdObj?.name) {
                const slug = decodeURIComponent(m[1]).toLowerCase();
                const names = [cmdObj.name, ...(Array.isArray(cmdObj.aliases) ? cmdObj.aliases : [])];
                for (const n of names) {
                    const k = String(n || '').trim().toLowerCase();
                    if (!k) continue;
                    if (!slashCommandRegistrations.has(k)) slashCommandRegistrations.set(k, new Set());
                    slashCommandRegistrations.get(k).add(slug);
                }
            }
        } catch {}
        return origAdd(cmdObj, ...rest);
    };
    wrapped._stsWrapped = true;
    parser.addCommandObject = wrapped;
}

function scheduleLazyRegexGuard(delayMs = 2500) {
    clearTimeout(presetSwitchGuardTimer);
    presetSwitchGuardTimer = null;
    if (!getSettings().silentRegexGuard) return;

    presetSwitchGuardTimer = setTimeout(async () => {
        presetSwitchGuardTimer = null;
        if (!getSettings().silentRegexGuard || isGenerating()) return;
        // 先用零模块依赖的同步指纹校验已检缓存：已扫过的预设直接 0 模块加载跳过！
        if (canSkipActiveRegexGuardFast()) return;
        try {
            const { scheduleSilentActiveRegexGuard } = await import('../modules/regex-theme-manager.js');
            // 外层已完成 2.5s 静止等待，内层以短空闲延迟进入互斥与指纹核验
            scheduleSilentActiveRegexGuard(120);
        } catch {}
    }, delayMs);
}

export function initLazyInterceptors() {
    if (typeof document === 'undefined' || interceptorsBound) return;
    interceptorsBound = true;

    // 1. 对话补全预设导入查重代理 (#openai_preset_import_file)
    bindFileInputInterceptor({
        inputIds: ['openai_preset_import_file'],
        extRegex: /\.(json|settings)$/i,
        isEnabled: () => Boolean(getSettings().interceptPresetImport),
        onFile: async (input, file) => {
            const { processPresetImport } = await import('../modules/preset-manager.js');
            return processPresetImport(input, file);
        },
        errorLabel: '预设导入查重处理异常',
    });

    // 2. 世界书导入查重代理 (#world_import_file)
    bindFileInputInterceptor({
        inputIds: ['world_import_file'],
        extRegex: /\.(json|lorebook|world)$/i,
        isEnabled: () => Boolean(getSettings().interceptWorldImport),
        onFile: async (input, file) => {
            const { processWorldImport } = await import('../modules/worldbook-manager.js');
            return processWorldImport(input, file);
        },
        errorLabel: '世界书导入查重处理异常',
    });

    // 3. 角色卡导入无损覆盖代理 (#character_import_file)
    bindFileInputInterceptor({
        inputIds: ['character_import_file'],
        extRegex: /\.(png|json)$/i,
        isEnabled: () => Boolean(getSettings().interceptCharImport),
        onFile: async (input, file) => {
            const { processCharacterImport } = await import('../modules/character-manager.js');
            return processCharacterImport(input, file);
        },
        errorLabel: '角色卡导入覆盖处理异常',
        events: ['change'],
    });

    // 4. UI 美化主题导入双向覆盖查重代理 (#ui_preset_import_file / #theme_import_file)
    bindFileInputInterceptor({
        inputIds: ['ui_preset_import_file', 'theme_import_file'],
        extRegex: /\.json$/i,
        isEnabled: () => Boolean(getSettings().interceptThemeImport),
        onFile: async (input, file) => {
            const { processThemeImport } = await import('../modules/regex-theme-manager.js');
            return processThemeImport(input, file);
        },
        errorLabel: '美化导入查重处理异常',
        events: ['change'],
    });

    // 5. 监听切换预设或开关正则条目：外层先做 2.5s 重置防抖，快速连切预设期间 0 模块加载、0 后台扫描
    document.addEventListener('change', (event) => {
        const el = event.target;
        if (!(el instanceof HTMLElement)) return;
        if (el.id === 'settings_preset_openai'
            || el.closest?.('#saved_regex_scripts, #preset_regex_scripts')) {
            scheduleLazyRegexGuard(2500);
        }
    });

    // 5. 原生删除角色前预抓完整数据（防 shallow 懒加载丢失绑定世界书名）+ CHARACTER_DELETED 按需唤醒
    let preDeletedCharSnapshot = null;
    document.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('#delete_button, #character_del_button');
        if (!btn || !getSettings().promptWorldOnCharDelete) return;
        const ctx = getSTContext();
        const curChar = ctx?.characters?.[ctx?.characterId];
        if (curChar?.avatar) {
            apiPost('/api/characters/get', { avatar_url: curChar.avatar })
                .then((full) => {
                    if (full?.avatar) preDeletedCharSnapshot = full;
                })
                .catch(() => {});
        }
    }, true);

    const ctx = getSTContext();
    hookSlashCommandRegistry(ctx);
    const evType = ctx?.event_types?.CHARACTER_DELETED || ctx?.eventTypes?.CHARACTER_DELETED;
    if (ctx?.eventSource && evType) {
        ctx.eventSource.on(evType, safeAsync(async (eventData) => {
            const cached = preDeletedCharSnapshot;
            preDeletedCharSnapshot = null;
            if (!getSettings().promptWorldOnCharDelete) return;

            const rawChar = eventData?.character || eventData;
            const avatar = rawChar?.avatar;
            const charObj = (avatar && cached?.avatar === avatar) ? cached : rawChar;
            const worldName = charObj?.data?.extensions?.world || charObj?.extensions?.world || charObj?.world || '';
            let hasExtraLore = false;
            if ((!worldName || worldName === 'Default') && avatar) {
                const wiMod = await safeImport('../../../../../world-info.js');
                const bare = String(avatar).replace(/\.png$/i, '');
                hasExtraLore = Boolean(wiMod?.world_info?.charLore?.some(
                    e => e?.name === avatar || e?.name === bare,
                ));
            }
            if ((!worldName || worldName === 'Default') && !hasExtraLore) return;

            const { handleNativeCharacterDeleted } = await import('../modules/character-manager.js');
            await handleNativeCharacterDeleted(charObj);
        }, '删卡检查绑定世界书异常'));
    }

    const oaiPresetEvent = ctx?.event_types?.OAI_PRESET_CHANGED_AFTER || ctx?.eventTypes?.OAI_PRESET_CHANGED_AFTER;
    if (ctx?.eventSource && oaiPresetEvent) {
        ctx.eventSource.on(oaiPresetEvent, () => scheduleLazyRegexGuard(2500));
    }
}
