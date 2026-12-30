/**
 * 酒馆瘦身管家 (ST-Slimmer) 主入口
 * 零崩溃防线：所有钩子、面板挂载与事件监听均独立容错隔离，绝不影响酒馆核心运行。
 */

import {
    EXTENSION_DISPLAY_NAME,
    EXTENSION_ID,
    bumpArchiveCacheEpoch,
    getActiveChatTarget,
    isTargetActiveChat,
    getSTContext,
    notify,
    safeAsync,
} from './src/core/context.js';
import { initLazyInterceptors, syncThemePicker } from './src/core/interceptors.js';
import { monitor, markAppReady } from './src/core/performance.js';
import { clearAllScanSnapshots } from './src/core/scan-store.js';
import { noteChatEdit } from './src/core/regex-scope.js';
import {
    getEffectiveChatSlimConfig,
    getSettings,
    initializeSettings,
    resetSettingsRuntimeCache,
    saveSettings,
    shouldAutoShowGuide,
} from './src/core/settings.js';
import {
    areAllMicroButtonsMounted,
    initShortcutsAndMicroButtons,
    refreshQuickInputBarButtons,
    schedulePostReadyAnchorSync,
    syncContextualMicroButtons,
} from './src/core/shortcuts.js';

let orbView;
async function syncPerformance() {
    const settings = getSettings();
    monitor(settings.performanceEnabled);
    if (settings.performanceEnabled && settings.showPerfOrb && !orbView) {
        orbView = await import('./src/modules/perf-view.js');
    }
    orbView?.syncOrb();
}

// 首次按下时并行取总览的静态依赖，避免慢连接逐层等待。只在点击后创建 UI 和读取快照。
let dashboardLoad;
function loadDashboard() {
    return dashboardLoad ??= Promise.all([
        import('./src/modules/dashboard.js'),
        import('./src/modules/perf-view.js'),
        import('./src/core/ui-modal.js'),
        import('./src/core/trim-range.js'),
        import('./src/core/plugin-inventory.js'),
        import('./src/core/tavern-version.js'),
    ]).then(([dashboard]) => dashboard).catch(error => {
        dashboardLoad = null;
        throw error;
    });
}

// 精准路由拆分 + 按需懒加载重型视图模块（显著减轻酒馆启动期脚本编译与内存开销）：
// - 扩展页总控按钮与 QR 按钮始终打开总控台总览
// - 面板跟手图标打开对应功能小窗
const actionHandlers = {
    prepareDashboard: event => {
        if (event.button === 0 && event.isPrimary !== false) loadDashboard().catch(() => {});
    },
    openDashboard: async (tab = 'overview') => {
        const { openSlimmerDashboard } = await loadDashboard();
        return openSlimmerDashboard(tab);
    },
    openCurrentChatSlim: async () => {
        const { openCurrentChatSlimmerModal } = await import('./src/modules/chat-slimmer.js');
        return openCurrentChatSlimmerModal();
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
    openPluginManager: async () => {
        const { openPluginManagerModal } = await import('./src/modules/plugin-manager.js');
        return openPluginManagerModal();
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
        title: '面板图标',
        icon: 'fa-compass',
        items: [
            ['showPresetMicroBtn', '预设面板', 'fa-list-check', '在预设面板的导入/导出按钮旁显示批量清理图标'],
            ['showWorldMicroBtn', '世界书', 'fa-broom', '在世界书面板按钮旁显示批量清理图标'],
            ['showCharMicroBtn', '角色列表', 'fa-user-check', '在角色列表顶部按钮旁显示多选删除图标'],
            ['showRegexMicroBtn', '正则体检', 'fa-stethoscope', '在正则面板显示「体检」按钮'],
            ['showThemeMicroBtn', '美化主题', 'fa-palette', '在用户设置的 UI 主题按钮旁显示清理图标'],
        ],
    },
    {
        id: 'guards',
        title: '便捷功能',
        icon: 'fa-shield-halved',
        items: [
            ['interceptPresetImport', '预设导入', 'fa-sliders', '导入预设时识别旧版本，可迁移条目开关与自建条目'],
            ['interceptCharImport', '同名角色卡', 'fa-id-card', '导入同名卡时可无损覆盖，保留全部聊天记录'],
            ['interceptWorldImport', '世界书导入', 'fa-book-atlas', '导入世界书时按条目重合度查重合并'],
            ['interceptThemeImport', '美化导入', 'fa-swatchbook', '支持批量导入，识别无效文件和同源美化，默认保持当前美化'],
            ['promptWorldOnCharDelete', '删卡清世界书', 'fa-link-slash', '删除角色时询问是否顺带删除其独占绑定的世界书'],
            ['silentRegexGuard', '异常正则', 'fa-code', '切换预设后静默检测失效 / 高危正则'],
            ['autoUpdateCheck', '更新提醒', 'fa-bell', '检测到新版本发布时自动弹窗提醒（免梯子可用）'],
            ['performanceEnabled', '后台运行记录', 'fa-box-archive', '仅在本地保留近期异常。关闭时清除记录。报告包含插件与脚本名称，不会自动发送。'],
            ['checkTavernVersion', '酒馆版本检查', 'fa-cloud', '打开一键优化时自动向 GitHub 查询酒馆稳定版，成功后缓存 24 小时'],
        ],
    },
];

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

    const groupsHtml = DRAWER_TOGGLE_GROUPS.map(g => `
        <details class="sts-drawer-section" data-sts-section="${g.id}">
            <summary class="sts-drawer-row sts-drawer-section-header">
                <span class="sts-row-badge"><i class="fa-solid ${g.icon}"></i></span>
                <span class="sts-row-label">${g.title}</span>
                <span class="sts-row-meta">
                    <span data-sts-count="${g.id}"></span>
                    <i class="fa-solid fa-chevron-right sts-drawer-chevron"></i>
                </span>
            </summary>
            <div class="sts-drawer-section-body">
                <div class="sts-toggle-grid">
                    ${g.items.map(([k, label, icon, tip]) => `
                        <label class="sts-toggle-tile" title="${tip}">
                            <input type="checkbox" class="sts-switch-input" data-sts-key="${k}" data-sts-group="${g.id}">
                            <i class="fa-solid ${icon}"></i>
                            <span class="sts-tile-label">${label}</span>
                            <span class="sts-switch sts-switch-sm" aria-hidden="true"></span>
                        </label>`).join('')}
                </div>
            </div>
        </details>
    `).join('');

    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b class="sts-drawer-heading"><i class="fa-solid fa-broom"></i><span>${EXTENSION_DISPLAY_NAME}</span></b>
            <span class="sts-drawer-header-right">
                <span id="sts-open-guide-btn" class="sts-guide-icon-btn" role="button" tabindex="0" title="使用指南" aria-label="使用指南">
                    <i class="fa-regular fa-circle-question"></i>
                </span>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </span>
        </div>
        <div class="inline-drawer-content">
            <div class="sts-drawer-content">
                <div class="sts-drawer-actions">
                    <button type="button" id="sts-open-dashboard-btn" class="sts-action-btn sts-action-primary" title="打开总控台">
                        <i class="fa-solid fa-gauge-high"></i><span>总控台</span>
                    </button>
                    <button type="button" id="sts-open-doctor-btn" class="sts-action-btn" title="管理插件、分组和关联数据">
                        <i class="fa-solid fa-stethoscope"></i><span>插件管理</span>
                    </button>
                    <button type="button" id="sts-check-update-btn" class="sts-action-btn" title="检查新版本">
                        <i class="fa-solid fa-arrows-rotate"></i><span>检查更新</span>
                    </button>
                </div>
                <div class="sts-drawer-card">
                    <div class="sts-entry-pair">
                    <label class="sts-drawer-row sts-drawer-row-toggle" title="在快捷回复栏显示「总控台」（兼容 QR 助手）">
                        <input type="checkbox" class="sts-switch-input" data-sts-key="showQrBarButtons">
                        <span class="sts-row-badge"><i class="fa-solid fa-bolt"></i></span>
                        <span class="sts-row-label">QR 按钮</span>
                        <span class="sts-switch" aria-hidden="true"></span>
                    </label>
                    <label class="sts-drawer-row sts-drawer-row-toggle" title="再次点击或双击复制诊断报告，可拖动">
                        <input type="checkbox" class="sts-switch-input" data-sts-key="showPerfOrb">
                        <span class="sts-row-badge"><i class="fa-regular fa-circle"></i></span>
                        <span class="sts-row-label">「报」按钮</span>
                        <span class="sts-switch" aria-hidden="true"></span>
                    </label>
                    </div>
                    ${groupsHtml}
                </div>
            </div>
        </div>
    `;

    hostContainer.appendChild(wrapper);

    const dashboardBtn = wrapper.querySelector('#sts-open-dashboard-btn');
    dashboardBtn.onpointerdown = actionHandlers.prepareDashboard;
    dashboardBtn.onclick = safeAsync(() => actionHandlers.openDashboard(), '打开瘦身总控台异常');
    wrapper.querySelector('#sts-open-doctor-btn').onclick = safeAsync(() => actionHandlers.openPluginManager(), '打开插件管理异常');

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

    // 分组标题右侧的「已开启 n/总数」计数
    const refreshSectionMeta = () => {
        for (const g of DRAWER_TOGGLE_GROUPS) {
            const boxes = wrapper.querySelectorAll(`input[data-sts-group="${g.id}"]`);
            const on = [...boxes].filter(b => b.checked).length;
            const el = wrapper.querySelector(`[data-sts-count="${g.id}"]`);
            if (el) el.textContent = `${on}/${boxes.length}`;
        }
    };

    const orbToggle = wrapper.querySelector('[data-sts-key="showPerfOrb"]');
    const orbTip = orbToggle.parentElement.title;
    const refreshOrbToggle = () => {
        // 监测暂停时只隐藏入口，保留用户对「报」的独立偏好。
        const current = getSettings();
        orbToggle.disabled = !current.performanceEnabled;
        orbToggle.checked = !orbToggle.disabled && current.showPerfOrb;
        orbToggle.parentElement.title = orbToggle.disabled ? '请先开启「后台运行记录」' : orbTip;
    };
    wrapper.querySelectorAll('input[type="checkbox"][data-sts-key]').forEach((cb) => {
        const key = cb.getAttribute('data-sts-key');
        cb.checked = Boolean(settings[key]);
        cb.addEventListener('change', () => {
            getSettings()[key] = cb.checked;
            if (key === 'interceptThemeImport') syncThemePicker();
            saveSettings();
            if (key === 'performanceEnabled' || key === 'showPerfOrb') {
                refreshOrbToggle();
                refreshSectionMeta();
                return void safeAsync(syncPerformance, '运行监测或「报」按钮同步失败')();
            }
            refreshSectionMeta();
            refreshQuickInputBarButtons(true);
            syncContextualMicroButtons();
        });
    });

    refreshOrbToggle();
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
        markAppReady();
        orbView?.onOrbReady();
        orbView?.refreshOrbTheme();
        if (getSettings().groupCheck) notify('info', '分组排查还没结束。重复刚才的操作后，打开「插件管理」继续或恢复原开关。');
        await refreshQuickInputBarButtons(false);
        syncContextualMicroButtons();
        schedulePostReadyAnchorSync();
    }, '初始化快捷栏状态异常');

    if (et.CHAT_CHANGED) es.on(et.CHAT_CHANGED, onChatChanged);
    if (et.APP_READY) es.on(et.APP_READY, onAppReady);
    // 编辑和切换回复时楼层数不变，标记发送预览过期即可。
    for (const k of ['MESSAGE_EDITED', 'MESSAGE_SWIPED']) {
        if (et[k]) es.on(et[k], noteChatEdit);
    }

    // 馆内发生新建/删除聊天或角色变更时，自动使总控台存档扫描缓存失效
    for (const k of ['CHAT_CREATED', 'CHAT_DELETED', 'GROUP_CHAT_CREATED', 'GROUP_CHAT_DELETED', 'CHARACTER_DELETED']) {
        if (et[k]) es.on(et[k], bumpArchiveCacheEpoch);
    }

    // 仅检查当前角色配置，延时和动态加载期间切换会话则放弃本次任务。
    const runAutoTrim = safeAsync(async target => {
        if (!isTargetActiveChat(target)) return;
        const { runAutoSlidingTrimIfNeeded } = await import('./src/modules/chat-slimmer.js');
        if (isTargetActiveChat(target)) await runAutoSlidingTrimIfNeeded();
    }, '自动滑动裁剪检查异常');
    let autoTrimTimer = null;
    const scheduleAutoTrim = () => {
        clearTimeout(autoTrimTimer);
        const active = getActiveChatTarget();
        if (!active || !getEffectiveChatSlimConfig(active.profileKey).autoEnabled) return;
        autoTrimTimer = setTimeout(() => runAutoTrim(active), 400);
    };

    const genEndEvent = et.GENERATION_ENDED || et.CHARACTER_MESSAGE_RENDERED;
    if (genEndEvent) es.on(genEndEvent, scheduleAutoTrim);

    if (et.THEME_UPDATED) es.on(et.THEME_UPDATED, () => orbView?.refreshOrbTheme());
    // 监听酒馆设置/主题更新：仅当确实有本插件弹窗或试穿胶囊打开时才按需加载 ui-modal 刷新配色
    if (et.SETTINGS_UPDATED) {
        es.on(et.SETTINGS_UPDATED, async () => {
            orbView?.refreshOrbTheme();
            if (typeof document === 'undefined' || !document.querySelector('.sts-modal-overlay, #sts-theme-tryon-pill')) return;
            try {
                const { refreshAllOpenModalThemes } = await import('./src/core/ui-modal.js');
                refreshAllOpenModalThemes();
            } catch {}
        });
    }
}


/**
 * 对接酒馆官方 manifest.hooks.clean 数据清理钩子：用户点击原生清理或卸载时彻底清除本插件配置与本地缓存
 */
export async function cleanSlimmerExtensionData() {
    monitor(false);
    const ctx = getSTContext();
    if (ctx?.extensionSettings) {
        delete ctx.extensionSettings[EXTENSION_ID];
        ctx.saveSettingsDebounced?.();
    }
    resetSettingsRuntimeCache();
    orbView?.removeOrb?.();
    try {
        const ls = globalThis.localStorage;
        if (ls) {
            for (const k of [
                'st_slimmer_settings',
                'st_slimmer_theme_url_cache_v1',
                'st_slimmer_url_hash_cache_v2',
                'st_slimmer_asset_baselines_v1',
                'st_slimmer_ext_caps_v1',
                'st_slimmer_update_notified_ref_v1',
                'st_slimmer_update_skipped_ref_v1',
            ]) {
                ls.removeItem(k);
            }
        }
    } catch {}
    await clearAllScanSnapshots().catch(() => {});
}

function runIdle(fn, delayMs, timeoutMs = 2500) {
    setTimeout(() => {
        if (typeof globalThis.requestIdleCallback === 'function') {
            globalThis.requestIdleCallback(() => fn(), { timeout: timeoutMs });
        } else {
            fn();
        }
    }, delayMs);
}

/**
 * 首次指南关闭后或页面空闲时检查更新。
 */
function scheduleStartupPopups() {
    const runUpdateCheck = safeAsync(async () => {
        const { installAutoUpdateCheckLifecycle, runSilentAutoUpdateCheck } = await import('./src/core/updater.js');
        installAutoUpdateCheckLifecycle();
        await runSilentAutoUpdateCheck();
    }, '后台更新检查异常');
    if (shouldAutoShowGuide()) {
        setTimeout(async () => {
            try {
                const { openGuideModal } = await import('./src/core/guide.js');
                // 等待期间用户可能已从扩展面板手动打开指南。
                if (!shouldAutoShowGuide()) return runIdle(runUpdateCheck, 800);
                openGuideModal({ onClose: () => runIdle(runUpdateCheck, 800) });
            } catch (err) {
                console.warn(`[${EXTENSION_ID}] 自动打开指南失败:`, err);
                runIdle(runUpdateCheck, 1500);
            }
        }, 1500);
    } else {
        runIdle(runUpdateCheck, 3500);
    }
}

let bootstrapped = false;
async function bootstrapSlimmer() {
    if (bootstrapped) return;
    bootstrapped = true;
    // 每个初始化步骤独立隔离：单个模块失败不影响其余功能
    const steps = [
        ['初始化配置', initializeSettings],
        ['酒馆事件', bindTavernEvents],
        ['挂载扩展页面板', mountExtensionSettingsDrawer],
        ['快捷入口', () => initShortcutsAndMicroButtons(actionHandlers)],
        ['按需导入与删卡代理', initLazyInterceptors],
        ['运行监测', syncPerformance],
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
