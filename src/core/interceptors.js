/**
 * 启动期极轻量导入与删卡事件代理外壳 (Zero-Weight Lazy Interceptor Proxy)
 * 仅在启动期挂载原生 DOM / 酒馆事件委托（无任何重型模块静态依赖）；
 * 只有当用户真正选择文件导入或点击删除角色时，才按需动态 import 对应的业务模块！
 */

import { apiPost, bindFileInputInterceptor, getSTContext, isGenerating, safeAsync, safeImport } from './context.js';
import { getSettings } from './settings.js';

let interceptorsBound = false;
let regexGuardTimer = null;
let regexGuardSeq = 0;
let presetImportInProgress = false;
let activeGuardModalCloser = null;
let lastChatGuardSnapshot = null;

export function getRegexGuardSeq() {
    return regexGuardSeq;
}

export function isPresetImportInProgress() {
    return presetImportInProgress;
}

export function registerActiveRegexGuardModal(closeFn) {
    activeGuardModalCloser = typeof closeFn === 'function' ? closeFn : null;
}

export function cancelPendingRegexGuard({ closeStaleModal = false } = {}) {
    regexGuardSeq++;
    if (regexGuardTimer) {
        clearTimeout(regexGuardTimer);
        regexGuardTimer = null;
    }
    if (closeStaleModal && activeGuardModalCloser) {
        const close = activeGuardModalCloser;
        activeGuardModalCloser = null;
        try { close(); } catch {}
    }
    return regexGuardSeq;
}

export function setPresetImportInProgress(flag) {
    presetImportInProgress = Boolean(flag);
    if (presetImportInProgress) {
        cancelPendingRegexGuard({ closeStaleModal: true });
    }
}

export function scheduleRegexGuard(delayMs = 1800, { closeStaleModal = false, keepSeq = null, retryCount = 0 } = {}) {
    if (keepSeq !== null && keepSeq !== regexGuardSeq) return;
    if (regexGuardTimer) {
        clearTimeout(regexGuardTimer);
        regexGuardTimer = null;
    }
    if (closeStaleModal && activeGuardModalCloser) {
        const close = activeGuardModalCloser;
        activeGuardModalCloser = null;
        try { close(); } catch {}
    }
    if (!getSettings().silentRegexGuard || presetImportInProgress) return;

    const mySeq = keepSeq ?? ++regexGuardSeq;
    regexGuardTimer = setTimeout(async () => {
        regexGuardTimer = null;
        if (mySeq !== regexGuardSeq || !getSettings().silentRegexGuard || presetImportInProgress || isGenerating()) return;
        try {
            const { runSilentActiveRegexGuard } = await import('../modules/regex-theme-manager.js');
            if (mySeq !== regexGuardSeq) return;
            await runSilentActiveRegexGuard(mySeq, retryCount);
        } catch {}
    }, delayMs);
}

function readLightGuardContextSnapshot() {
    const ctx = getSTContext();
    const sel = typeof document !== 'undefined' ? document.getElementById('settings_preset_openai') : null;
    let presetKey = (sel && 'selectedIndex' in sel) ? (sel.options?.[sel.selectedIndex]?.textContent?.trim() || '') : '';
    if (!presetKey) {
        try { presetKey = ctx?.getPresetManager?.('openai')?.getSelectedPresetName?.() || ''; } catch {}
    }
    const isGroup = ctx?.groupId != null && ctx.groupId !== '';
    const charObj = (!isGroup && ctx?.characterId != null) ? ctx?.characters?.[ctx.characterId] : null;
    const charAvatar = charObj?.avatar || '';
    const ownerKey = isGroup ? `group:${ctx.groupId}` : (charAvatar ? `char:${charAvatar}` : 'none');
    const ext = ctx?.extensionSettings || {};
    const scopedAllowed = Boolean(charAvatar && Array.isArray(ext.character_allowed_regex) && ext.character_allowed_regex.includes(charAvatar));
    const presetAllowed = Boolean(presetKey && Object.values(ext.preset_allowed_regex || {}).some(list => Array.isArray(list) && list.includes(presetKey)));
    const scopedScripts = charObj?.data?.extensions?.regex_scripts;
    const hasActiveScoped = Boolean(scopedAllowed && Array.isArray(scopedScripts) && scopedScripts.some(s => s && !s.disabled));
    return { presetKey, presetAllowed, ownerKey, scopedAllowed, hasActiveScoped };
}

const themeInputs = ['ui_preset_import_file', 'theme_import_file'];
const originalMultiple = new WeakMap();

export function syncThemePicker() {
    for (const id of themeInputs) {
        const input = document.getElementById(id);
        if (!input) continue;
        if (!originalMultiple.has(input)) originalMultiple.set(input, input.multiple);
        input.multiple = getSettings().interceptThemeImport || originalMultiple.get(input);
    }
}

export function initLazyInterceptors() {
    if (typeof document === 'undefined' || interceptorsBound) return;
    interceptorsBound = true;

    // 1. 预设与格式化模板导入合法性校验及查重代理 (#openai_preset_import_file / [data-preset-manager-file])
    bindFileInputInterceptor({
        inputIds: ['openai_preset_import_file'],
        isEnabled: () => Boolean(getSettings().interceptPresetImport),
        onFile: async (input, file) => {
            const { processPresetImport } = await import('../modules/preset-manager.js');
            return processPresetImport(input, file);
        },
        errorLabel: '预设导入查重处理异常',
    });

    bindFileInputInterceptor({
        matchInput: (input) => Boolean(input.dataset?.presetManagerFile),
        isEnabled: () => Boolean(getSettings().interceptPresetImport),
        onFile: async (input, file) => {
            const { processAuxiliaryPresetImport } = await import('../modules/preset-manager.js');
            return processAuxiliaryPresetImport(input, file);
        },
        errorLabel: '模板预设导入校验异常',
        events: ['change'],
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
    syncThemePicker();
    document.addEventListener('click', e => {
        if (themeInputs.includes(e.target?.id)) syncThemePicker();
    }, true);
    bindFileInputInterceptor({
        inputIds: themeInputs,
        multiple: true,
        isEnabled: () => Boolean(getSettings().interceptThemeImport),
        onFile: async (input, files) => {
            input.value = '';
            const { processThemeImport } = await import('../modules/regex-theme-manager.js');
            return processThemeImport(files);
        },
        errorLabel: '美化导入查重处理异常',
        events: ['change'],
    });

    const ctx = getSTContext();
    const oaiPresetEvent = ctx?.event_types?.OAI_PRESET_CHANGED_AFTER || ctx?.eventTypes?.OAI_PRESET_CHANGED_AFTER;
    const genericPresetEvent = ctx?.event_types?.PRESET_CHANGED || ctx?.eventTypes?.PRESET_CHANGED;

    // 5. 监听切换预设或开关正则条目：统一世代号防抖，新切换立即作废旧任务与过期提示窗
    document.addEventListener('change', (event) => {
        if (!getSettings().silentRegexGuard) return;
        const el = event.target;
        if (!(el instanceof HTMLElement)) return;
        if (el.id === 'settings_preset_openai') {
            cancelPendingRegexGuard({ closeStaleModal: true });
            if (!oaiPresetEvent && !genericPresetEvent) {
                scheduleRegexGuard(2400);
            }
            return;
        }
        if (el.id === 'regex_preset_toggle'
            || el.id === 'regex_presets'
            || (el.tagName === 'INPUT' && el.closest?.('#saved_regex_scripts, #saved_scoped_scripts, #saved_preset_scripts'))) {
            lastChatGuardSnapshot = readLightGuardContextSnapshot();
            scheduleRegexGuard(1800, { closeStaleModal: true });
        }
    });

    // 6. 原生删除角色前预抓完整数据（防 shallow 懒加载丢失绑定世界书名）+ CHARACTER_DELETED 按需唤醒
    let preDeletedCharSnapshot = null;
    document.addEventListener('click', (e) => {
        if (!getSettings().promptWorldOnCharDelete) return;
        const t = e.target;
        if (!(t instanceof Element)) return;
        const btn = (t.id === 'delete_button' || t.id === 'character_del_button')
            ? t
            : (t.parentElement?.id === 'delete_button' || t.parentElement?.id === 'character_del_button' ? t.parentElement : null);
        if (!btn) return;
        const liveCtx = getSTContext();
        const curChar = liveCtx?.characters?.[liveCtx?.characterId];
        if (curChar?.avatar) {
            apiPost('/api/characters/get', { avatar_url: curChar.avatar })
                .then((full) => {
                    if (full?.avatar) preDeletedCharSnapshot = full;
                })
                .catch(() => {});
        }
    }, true);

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

    const chatEvent = ctx?.event_types?.CHAT_CHANGED || ctx?.eventTypes?.CHAT_CHANGED;
    if (ctx?.eventSource && chatEvent) {
        lastChatGuardSnapshot = readLightGuardContextSnapshot();
        ctx.eventSource.on(chatEvent, () => {
            if (!getSettings().silentRegexGuard) return;
            const prev = lastChatGuardSnapshot;
            const next = readLightGuardContextSnapshot();
            lastChatGuardSnapshot = next;
            if (prev && prev.presetKey === next.presetKey && prev.presetAllowed === next.presetAllowed) {
                // 同一角色切换历史存档或新建对话档，或切到无启用局部正则的角色时，跳过静默扫描
                if (prev.ownerKey === next.ownerKey && prev.scopedAllowed === next.scopedAllowed) return;
                if (!next.hasActiveScoped) return;
            }
            scheduleRegexGuard(1800, { closeStaleModal: Boolean(prev && prev.presetKey !== next.presetKey) });
        });
    }
    const onPresetApplied = () => {
        lastChatGuardSnapshot = readLightGuardContextSnapshot();
        scheduleRegexGuard(1800, { closeStaleModal: true });
    };
    if (ctx?.eventSource && oaiPresetEvent) {
        ctx.eventSource.on(oaiPresetEvent, onPresetApplied);
    } else if (ctx?.eventSource && genericPresetEvent) {
        ctx.eventSource.on(genericPresetEvent, onPresetApplied);
    }
}
