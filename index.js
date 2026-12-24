/**
 * 酒馆瘦身管家 (ST-Slimmer) 主入口
 * 零崩溃防线：所有钩子、面板挂载与事件监听均独立容错隔离，绝不影响酒馆核心运行。
 */

import {
    EXTENSION_DISPLAY_NAME,
    EXTENSION_ID,
    bumpArchiveCacheEpoch,
    getActiveChatTarget,
    getSTContext,
    safeAsync,
    safeImport,
} from './src/core/context.js';
import { initLazyInterceptors } from './src/core/interceptors.js';
import {
    getEffectiveChatSlimConfig,
    getSettings,
    saveSettings,
    shouldAutoShowGuide,
} from './src/core/settings.js';
import {
    areAllMicroButtonsMounted,
    formatHotkeyFromEvent,
    initShortcutsAndMicroButtons,
    refreshQuickInputBarButtons,
    schedulePostReadyAnchorSync,
    syncContextualMicroButtons,
} from './src/core/shortcuts.js';

// 精准路由拆分 + 按需懒加载重型视图模块（显著减轻酒馆启动期脚本编译与内存开销）：
// - 扩展页总控按钮 & 未进聊天时的快捷按钮 → 打开完整总控台 (openSlimmerDashboard，带全模块平滑切换)
// - 其他跟手图标与聊天内快捷按钮 → 只弹出对应单一功能的纯粹精简小窗！
const actionHandlers = {
    openDashboard: async (tab = 'overview') => {
        const { openSlimmerDashboard } = await import('./src/modules/dashboard.js');
        return openSlimmerDashboard(tab);
    },
    openCurrentChatSlim: async () => {
        const { openCurrentChatSlimmerModal } = await import('./src/modules/chat-slimmer.js');
        return openCurrentChatSlimmerModal({ onStateChanged: () => refreshQuickInputBarButtons(false) });
    },
    openNovelExport: async () => {
        const { openNovelExportModal } = await import('./src/modules/novel-exporter.js');
        return openNovelExportModal();
    },
    openWorldbookCleanup: async () => {
        const { openWorldbookCleanupModal } = await import('./src/modules/worldbook-manager.js');
        return openWorldbookCleanupModal();
    },
    openCharacterCleanup: async () => {
        const { openCharacterCleanupModal } = await import('./src/modules/character-manager.js');
        return openCharacterCleanupModal();
    },
    openPresetCleanup: async () => {
        const { openPresetCleanupModal } = await import('./src/modules/preset-manager.js');
        return openPresetCleanupModal();
    },
    openRegexCleanup: async () => {
        const { openRegexCleanupModal } = await import('./src/modules/regex-theme-manager.js');
        return openRegexCleanupModal();
    },
    openThemeCleanup: async () => {
        const { openThemeCleanupModal } = await import('./src/modules/regex-theme-manager.js');
        return openThemeCleanupModal();
    },
    openStorageCleaner: async (sub = 'settings') => {
        const { openStorageCleanerModal } = await import('./src/modules/storage-cleaner.js');
        return openStorageCleanerModal(sub);
    },
    openPluginDoctor: async () => {
        const { openPluginDoctorModal } = await import('./src/modules/plugin-doctor.js');
        return openPluginDoctorModal();
    },
    openGuide: async () => {
        const { openGuideModal } = await import('./src/core/guide.js');
        return openGuideModal();
    },
};

/**
 * 扩展页折叠栏中的开关分组（key 对应 settings 字段）
 * 每项：[settingsKey, 短标签, 图标, 悬停说明]；图标与原生面板里实际出现的微图标保持一致，方便对照寻找
 */
const DRAWER_TOGGLE_GROUPS = [
    {
        id: 'entries',
        title: '快捷入口',
        icon: 'fa-hand-pointer',
        items: [
            ['showQrBarButtons', '快捷输入栏', 'fa-bolt', '在快捷回复栏 (#qr--bar) 内跟随显示「瘦身 / 导出TXT / 聊天管理」按钮'],
            ['showPresetMicroBtn', '预设面板', 'fa-list-check', '在预设面板的导入/导出按钮旁显示批量清理图标'],
            ['showWorldMicroBtn', '世界书面板', 'fa-broom', '在世界书面板按钮旁显示批量清理图标'],
            ['showCharMicroBtn', '角色列表', 'fa-user-check', '在角色列表顶部按钮旁显示多选删除图标'],
            ['showRegexMicroBtn', '正则面板', 'fa-clone', '在正则面板显示「查重」按钮'],
            ['showThemeMicroBtn', '美化主题', 'fa-palette', '在用户设置的 UI 主题按钮旁显示清理图标'],
        ],
    },
    {
        id: 'guards',
        title: '导入查重与联动',
        icon: 'fa-shield-halved',
        items: [
            ['interceptPresetImport', '预设导入', 'fa-sliders', '导入预设时识别旧版本，可迁移条目开关与自建条目'],
            ['interceptCharImport', '同名角色卡', 'fa-id-card', '导入同名卡时可无损覆盖，保留全部聊天记录'],
            ['interceptWorldImport', '世界书导入', 'fa-book-atlas', '导入世界书时按条目重合度查重合并'],
            ['interceptThemeImport', '美化主题导入', 'fa-swatchbook', '导入美化主题时提示重复并可合并'],
            ['promptWorldOnCharDelete', '删卡清世界书', 'fa-link-slash', '删除角色时询问是否顺带删除其独占绑定的世界书'],
            ['silentRegexGuard', '异常正则检测', 'fa-code', '切换预设后静默检测失效 / 高危正则'],
            ['startupPluginSelfCheck', '启动冲突自检', 'fa-stethoscope', '启动时检测与本插件功能重叠的扩展'],
            ['autoUpdateCheck', '新版本提醒', 'fa-bell', '检测到新版本发布时自动弹窗提醒（免梯子可用）'],
        ],
    },
];

const HOTKEY_FIELDS = [
    ['hotkeyChatSlim', '会话瘦身', '点击后按组合键'],
    ['hotkeyTxtExport', '导出 TXT', '点击后按组合键'],
];

/**
 * 快捷键输入框：聚焦后直接按下组合键录制，Backspace / Delete 清空，Esc 取消
 */
function bindHotkeyRecorder(input, key, onChanged = null) {
    input.readOnly = true;
    input.dataset.stsHotkeyInput = '1';
    input.value = getSettings()[key] || '';
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') {
            input.blur();
            return;
        }
        let combo = '';
        if (e.key === 'Backspace' || e.key === 'Delete') {
            combo = '';
        } else {
            combo = formatHotkeyFromEvent(e);
            if (!combo) return; // 仅按下修饰键，继续等待主键
            // 单个字母/数字不带修饰键会在聊天输入时误触发，强制要求组合键
            if (!/(Ctrl|Alt|Meta)\+/.test(combo) && !/^F\d{1,2}$/.test(combo)) {
                input.classList.add('sts-input-invalid');
                setTimeout(() => input.classList.remove('sts-input-invalid'), 600);
                return;
            }
        }
        input.value = combo;
        getSettings()[key] = combo;
        saveSettings();
        onChanged?.();
    });
}

/**
 * 在酒馆顶栏「扩展 (Extensions)」面板内挂载精简紧凑的本插件折叠栏
 */
function mountExtensionSettingsDrawer() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('st-slimmer-settings-drawer')) return;

    const hostContainer = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!hostContainer) return;

    const settings = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'st-slimmer-settings-drawer';
    wrapper.className = 'inline-drawer sts-drawer';

    // 分组使用原生 <details> 折叠：默认收起，标题右侧显示「已开启 / 总数」与下箭头，避免与外层酒馆 inline-drawer 展开逻辑串扰
    const sectionHtml = ({ id, title, icon, metaHtml = '', contentHtml }) => `
        <details class="sts-drawer-section" data-sts-section="${id}">
            <summary class="sts-drawer-section-header">
                <span class="sts-drawer-section-title"><i class="fa-solid ${icon}"></i>${title}</span>
                <span class="sts-drawer-section-meta">
                    ${metaHtml}
                    <i class="fa-solid fa-circle-chevron-down sts-drawer-chevron"></i>
                </span>
            </summary>
            <div class="sts-drawer-section-body">${contentHtml}</div>
        </details>
    `;

    const groupsHtml = DRAWER_TOGGLE_GROUPS.map(g => sectionHtml({
        id: g.id,
        title: g.title,
        icon: g.icon,
        metaHtml: `<span data-sts-count="${g.id}"></span>`,
        contentHtml: `
            <div class="sts-toggle-grid">
                ${g.items.map(([k, label, icon, tip]) => `
                    <label class="checkbox_label sts-toggle-tile" title="${tip}">
                        <input type="checkbox" data-sts-key="${k}" data-sts-group="${g.id}">
                        <i class="fa-solid ${icon}"></i><span>${label}</span>
                    </label>`).join('')}
            </div>`,
    })).join('');

    const hotkeysHtml = sectionHtml({
        id: 'hotkeys',
        title: '快捷键',
        icon: 'fa-keyboard',
        metaHtml: '<span data-sts-hotkey-summary></span>',
        contentHtml: `
            <div class="sts-drawer-hotkeys">
                ${HOTKEY_FIELDS.map(([k, label, ph]) => `
                    <label class="sts-drawer-hotkey">
                        <span>${label}</span>
                        <input type="text" class="text_pole" data-sts-hotkey="${k}" placeholder="${ph}" title="点击后直接按下组合键录制；Backspace 清空">
                    </label>`).join('')}
            </div>`,
    });

    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b class="sts-drawer-heading"><i class="fa-solid fa-broom"></i><span>${EXTENSION_DISPLAY_NAME}</span></b>
            <span class="sts-drawer-header-right">
                <span id="sts-open-guide-btn" class="sts-guide-chip" role="button" tabindex="0" title="使用指南">
                    <i class="fa-regular fa-circle-question"></i><span>指南</span>
                </span>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </span>
        </div>
        <div class="inline-drawer-content">
            <div class="sts-drawer-content">
                <div class="sts-drawer-actions">
                    <button type="button" id="sts-open-dashboard-btn" class="menu_button sts-drawer-main-btn" title="聊天存档、角色、世界书、预设、正则、美化、缓存与插件的统一管理入口">
                        <i class="fa-solid fa-gauge-high"></i><span>打开总控台</span>
                    </button>
                    <button type="button" id="sts-open-doctor-btn" class="menu_button sts-drawer-sub-btn">
                        <i class="fa-solid fa-stethoscope"></i><span>插件体检</span>
                    </button>
                    <button type="button" id="sts-check-update-btn" class="menu_button sts-drawer-sub-btn">
                        <i class="fa-solid fa-arrows-rotate"></i><span>检查更新</span>
                    </button>
                </div>
                ${groupsHtml}
                ${hotkeysHtml}
            </div>
        </div>
    `;

    hostContainer.appendChild(wrapper);

    wrapper.querySelector('#sts-open-dashboard-btn').onclick = safeAsync(() => actionHandlers.openDashboard(), '打开瘦身总控台异常');
    wrapper.querySelector('#sts-open-doctor-btn').onclick = safeAsync(() => actionHandlers.openPluginDoctor(), '打开插件体检异常');

    const updateBtn = wrapper.querySelector('#sts-check-update-btn');
    let checkingUpdate = false;
    updateBtn.onclick = safeAsync(async () => {
        if (checkingUpdate) return;
        checkingUpdate = true;
        const icon = updateBtn.querySelector('i');
        const label = updateBtn.querySelector('span');
        icon?.classList.add('fa-spin');
        if (label) label.textContent = '检查中…';
        try {
            const { checkAndUpdateSelfManual } = await import('./src/core/updater.js');
            await checkAndUpdateSelfManual();
        } finally {
            checkingUpdate = false;
            icon?.classList.remove('fa-spin');
            if (label) label.textContent = '检查更新';
        }
    }, '检查更新失败');

    // 指南按钮位于折叠栏标题内：必须阻止冒泡，否则会同时触发酒馆的折叠/展开
    const guideBtn = wrapper.querySelector('#sts-open-guide-btn');
    const openGuide = (e) => {
        e.preventDefault();
        e.stopPropagation();
        actionHandlers.openGuide();
    };
    guideBtn.addEventListener('click', openGuide);
    guideBtn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') openGuide(e);
    });

    // 分组标题右侧的「已开启 n/总数」计数与快捷键摘要
    const refreshSectionMeta = () => {
        for (const g of DRAWER_TOGGLE_GROUPS) {
            const boxes = wrapper.querySelectorAll(`input[data-sts-group="${g.id}"]`);
            const on = [...boxes].filter(b => b.checked).length;
            const el = wrapper.querySelector(`[data-sts-count="${g.id}"]`);
            if (el) el.textContent = `${on}/${boxes.length}`;
        }
        const hk = wrapper.querySelector('[data-sts-hotkey-summary]');
        if (hk) {
            const s = getSettings();
            const bound = HOTKEY_FIELDS.filter(([k]) => s[k]).length;
            hk.textContent = bound ? `已设 ${bound}` : '未设置';
        }
    };

    wrapper.querySelectorAll('input[type="checkbox"][data-sts-key]').forEach((cb) => {
        const key = cb.getAttribute('data-sts-key');
        cb.checked = Boolean(settings[key]);
        cb.addEventListener('change', () => {
            getSettings()[key] = cb.checked;
            saveSettings();
            refreshSectionMeta();
            refreshQuickInputBarButtons(true);
            syncContextualMicroButtons();
        });
    });

    wrapper.querySelectorAll('input[data-sts-hotkey]').forEach((input) => {
        bindHotkeyRecorder(input, input.getAttribute('data-sts-hotkey'), refreshSectionMeta);
    });

    refreshSectionMeta();
}

/**
 * 绑定酒馆核心生命周期事件
 */
function bindTavernEvents() {
    const ctx = getSTContext();
    const es = ctx?.eventSource;
    const et = ctx?.event_types || ctx?.eventTypes || {};
    if (!es || typeof es.on !== 'function') return;

    const onChatChanged = safeAsync(async () => {
        await refreshQuickInputBarButtons(false);
        if (!areAllMicroButtonsMounted()) syncContextualMicroButtons();
    }, '更新快捷栏状态异常');

    const onAppReady = safeAsync(async () => {
        await refreshQuickInputBarButtons(false);
        syncContextualMicroButtons();
        schedulePostReadyAnchorSync();
    }, '初始化快捷栏状态异常');

    if (et.CHAT_CHANGED) es.on(et.CHAT_CHANGED, onChatChanged);
    if (et.APP_READY) es.on(et.APP_READY, onAppReady);

    // 馆内发生新建/删除聊天或角色变更时，自动使总控台存档扫描缓存失效
    for (const k of ['CHAT_CREATED', 'CHAT_DELETED', 'GROUP_CHAT_CREATED', 'GROUP_CHAT_DELETED', 'CHARACTER_DELETED']) {
        if (et[k]) es.on(et[k], bumpArchiveCacheEpoch);
    }

    // 生成结束后延迟检查自动滑动裁剪；未开启任何自动裁剪时在事件入口直接 O(1) 短路，零定时器开销
    const hasAnyAutoTrimConfigured = () => {
        const s = getSettings();
        if (s.autoTrimGlobalEnabled) return true;
        const profiles = s.characterProfiles;
        if (!profiles || typeof profiles !== 'object') return false;
        return Object.values(profiles).some(p => p?.autoMode === 'on');
    };
    const runAutoTrim = safeAsync(async () => {
        const active = getActiveChatTarget();
        if (!active || !getEffectiveChatSlimConfig(active.profileKey).autoEnabled) return;
        const { runAutoSlidingTrimIfNeeded } = await import('./src/modules/chat-slimmer.js');
        await runAutoSlidingTrimIfNeeded();
    }, '自动滑动裁剪检查异常');
    let autoTrimTimer = null;
    const scheduleAutoTrim = () => {
        if (!hasAnyAutoTrimConfigured()) return;
        clearTimeout(autoTrimTimer);
        autoTrimTimer = setTimeout(runAutoTrim, 400);
    };
    const genEndEvent = et.GENERATION_ENDED || et.CHARACTER_MESSAGE_RENDERED;
    if (genEndEvent) es.on(genEndEvent, scheduleAutoTrim);

    // 监听酒馆设置/主题更新：仅当确实有本插件弹窗或试穿胶囊打开时才按需加载 ui-modal 刷新配色
    if (et.SETTINGS_UPDATED) {
        es.on(et.SETTINGS_UPDATED, async () => {
            if (typeof document === 'undefined' || !document.querySelector('.sts-modal-overlay, #sts-theme-tryon-pill')) return;
            try {
                const { refreshAllOpenModalThemes } = await import('./src/core/ui-modal.js');
                refreshAllOpenModalThemes();
            } catch {}
        });
    }
}

const SELF_CONFLICT_SLUG_HINTS = [
    'st-extension-cleanup-world-lorebook',
    'world-info-cleanup',
    'cleanup-world-lorebook',
    'st-chat-cleaner',
    'sillytavern-chat-slimmer',
    'chat-prune',
];
const SELF_CONFLICT_NAME_HINTS = ['世界书大扫除', '会话瘦身', '聊天记录清理', '聊天瘦身'];

/**
 * 启动期零请求内存预检：直接读取酒馆 extensions.js 已加载好的内存清单，
 * 若未安装任何与本插件冲突的扩展，则彻底跳过动态导入 50KB+ plugin-doctor 模块与网络请求！
 */
async function hasPotentialSelfConflictInMemory() {
    const extMod = await safeImport('../../../../../extensions.js');
    const names = extMod?.extensionNames;
    if (!Array.isArray(names) || names.length === 0) return true; // 旧版未能直读内存清单时交由正式自检兜底

    const ctx = getSTContext();
    const disabled = new Set(Array.isArray(ctx?.extensionSettings?.disabledExtensions) ? ctx.extensionSettings.disabledExtensions : []);
    const getManifest = extMod?.getExtensionManifest || ctx?.getExtensionManifest;
    const selfSlugLower = (() => {
        try {
            const m = decodeURIComponent(new URL(import.meta.url).pathname).match(/\/scripts\/extensions\/third-party\/([^/]+)\//i);
            return m ? m[1].toLowerCase() : '';
        } catch {
            return '';
        }
    })();

    for (const rawName of names) {
        const nameStr = String(rawName || '').trim();
        if (!nameStr) continue;
        const type = extMod?.extensionTypes?.[nameStr];
        const isThirdParty = (nameStr.startsWith('third-party/') || type === 'local' || type === 'global')
            && !['system', 'builtin'].includes(type);
        if (!isThirdParty) continue;
        const slug = nameStr.replace(/^third-party\//i, '').trim();
        const slugLower = slug.toLowerCase();
        if (slugLower === EXTENSION_ID.toLowerCase() || (selfSlugLower && slugLower === selfSlugLower)) continue;
        if (disabled.has(nameStr) || disabled.has(`third-party/${slug}`)) continue;

        if (SELF_CONFLICT_SLUG_HINTS.some(s => slugLower.includes(s))) return true;
        const mf = typeof getManifest === 'function' ? getManifest(nameStr) : null;
        const disp = String(mf?.display_name || '').toLowerCase();
        if (disp && SELF_CONFLICT_NAME_HINTS.some(n => disp.includes(n.toLowerCase()))) return true;
    }
    return false;
}

/**
 * 对接酒馆官方 manifest.hooks.clean 数据清理钩子：用户点击原生清理或卸载时彻底清除本插件配置与本地缓存
 */
export function cleanSlimmerExtensionData() {
    const ctx = getSTContext();
    if (ctx?.extensionSettings) {
        delete ctx.extensionSettings[EXTENSION_ID];
        ctx.saveSettingsDebounced?.();
    }
    try {
        const ls = globalThis.localStorage;
        if (ls) {
            for (const k of [
                'st_slimmer_settings',
                'st_slimmer_theme_url_cache_v1',
                'st_slimmer_url_hash_cache_v2',
                'st_slimmer_asset_baselines_v1',
                'st_slimmer_update_notified_ref_v1',
                'st_slimmer_update_skipped_ref_v1',
            ]) {
                ls.removeItem(k);
            }
        }
    } catch {}
}

/**
 * 启动后的弹窗编排：使用空闲时机延后执行冲突自检与免梯新版本检测，绝不与酒馆首屏渲染争抢带宽和主线程
 */
function scheduleStartupPopups() {
    const runIdle = (fn, delayMs) => {
        setTimeout(() => {
            if (typeof globalThis.requestIdleCallback === 'function') {
                globalThis.requestIdleCallback(() => fn(), { timeout: 2500 });
            } else {
                fn();
            }
        }, delayMs);
    };
    const runUpdateCheck = safeAsync(async () => {
        const { installAutoUpdateCheckLifecycle, runSilentAutoUpdateCheck } = await import('./src/core/updater.js');
        installAutoUpdateCheckLifecycle();
        await runSilentAutoUpdateCheck();
    }, '后台更新检查异常');
    const runSelfCheck = safeAsync(async () => {
        if (getSettings().startupPluginSelfCheck && (await hasPotentialSelfConflictInMemory())) {
            const { runStartupPluginSelfCheck } = await import('./src/modules/plugin-doctor.js');
            await runStartupPluginSelfCheck();
        }
        runIdle(runUpdateCheck, 1800);
    }, '启动插件自检异常');

    if (shouldAutoShowGuide()) {
        setTimeout(async () => {
            try {
                const { openGuideModal } = await import('./src/core/guide.js');
                openGuideModal({ onClose: () => runIdle(runSelfCheck, 800) });
            } catch (err) {
                console.warn(`[${EXTENSION_ID}] 自动打开指南失败:`, err);
                runIdle(runSelfCheck, 1500);
            }
        }, 1500);
    } else {
        runIdle(runSelfCheck, 3500);
    }
}

let bootstrapped = false;
async function bootstrapSlimmer() {
    if (bootstrapped) return;
    bootstrapped = true;
    // 每个初始化步骤独立隔离：单个模块失败不影响其余功能
    const steps = [
        ['挂载扩展页面板', mountExtensionSettingsDrawer],
        ['快捷入口', () => initShortcutsAndMicroButtons(actionHandlers)],
        ['按需导入与删卡代理', initLazyInterceptors],
        ['酒馆事件', bindTavernEvents],
        ['启动弹窗', scheduleStartupPopups],
    ];
    for (const [name, fn] of steps) {
        try {
            await fn();
        } catch (err) {
            console.error(`[${EXTENSION_ID}] 初始化「${name}」失败，已安全降级:`, err);
        }
    }
    console.log(`[${EXTENSION_ID}] ${EXTENSION_DISPLAY_NAME} 已安全加载完成`);
}

if (typeof globalThis.jQuery === 'function') {
    globalThis.jQuery(() => { bootstrapSlimmer(); });
} else if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrapSlimmer, { once: true });
    } else {
        bootstrapSlimmer();
    }
}
