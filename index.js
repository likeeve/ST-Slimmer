/**
 * 酒馆瘦身管家 (ST-Slimmer) 主入口
 * 零崩溃防线：所有钩子、面板挂载与事件监听均独立容错隔离，绝不影响酒馆核心运行。
 */

import {
    EXTENSION_DISPLAY_NAME,
    EXTENSION_ID,
    getActiveChatTarget,
    getSTContext,
    safeAsync,
} from './src/core/context.js';
import { shouldAutoShowGuide } from './src/core/guide.js';
import { getEffectiveChatSlimConfig, getSettings, saveSettings } from './src/core/settings.js';
import { refreshAllOpenModalThemes } from './src/core/ui-modal.js';
import {
    formatHotkeyFromEvent,
    initShortcutsAndMicroButtons,
    refreshQuickInputBarButtons,
    syncContextualMicroButtons,
} from './src/core/shortcuts.js';
import { initCharacterManagerHooks } from './src/modules/character-manager.js';
import { initPresetImportInterceptor } from './src/modules/preset-manager.js';
import { initThemeImportInterceptor } from './src/modules/regex-theme-manager.js';
import { initWorldbookImportInterceptor } from './src/modules/worldbook-manager.js';

// 精准路由拆分 + 按需懒加载重型视图模块（显著减轻酒馆启动期脚本编译与内存开销）：
// - 扩展页总控按钮 & 未进聊天时的快捷按钮 → 打开完整总控台 (openSlimmerDashboard，带全模块平滑切换)
// - 其他跟手图标与聊天内快捷按钮 → 只弹出对应单一功能的纯粹精简小窗！
const actionHandlers = {
    openDashboard: async (tab = 'chats') => {
        const { openSlimmerDashboard } = await import('./src/modules/dashboard.js');
        return openSlimmerDashboard(tab);
    },
    openCurrentChatSlim: async () => {
        const { openCurrentChatSlimmerModal } = await import('./src/modules/chat-slimmer.js');
        return openCurrentChatSlimmerModal({ onStateChanged: () => refreshQuickInputBarButtons(true) });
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

/** 扩展页折叠栏中的开关分组（key 对应 settings 字段） */
const DRAWER_TOGGLE_GROUPS = [
    {
        title: '跟手快捷入口',
        icon: 'fa-hand-pointer',
        items: [
            ['showQrBarButtons', '聊天栏同行快捷按钮'],
            ['showPresetMicroBtn', '预设栏清理图标'],
            ['showWorldMicroBtn', '世界书栏清理图标'],
            ['showCharMicroBtn', '角色列表清理图标'],
            ['showRegexMicroBtn', '正则面板查重按钮'],
            ['showThemeMicroBtn', '美化主题清理图标'],
        ],
    },
    {
        title: '导入查重与删卡联动',
        icon: 'fa-shield-halved',
        items: [
            ['interceptPresetImport', '导入预设查重与开关迁移'],
            ['interceptCharImport', '导入同名卡无损保留聊天覆盖'],
            ['interceptWorldImport', '导入世界书条目查重合并'],
            ['interceptThemeImport', '导入美化主题重复提醒'],
            ['promptWorldOnCharDelete', '删角色时询问清理绑定世界书'],
            ['startupPluginSelfCheck', '启动时检测冲突插件'],
        ],
    },
];

const HOTKEY_FIELDS = [
    ['hotkeyChatSlim', '瘦身快捷键', '如 Alt+S'],
    ['hotkeyTxtExport', '导出 TXT 快捷键', '如 Alt+E'],
];

/**
 * 快捷键输入框：聚焦后直接按下组合键录制，Backspace / Delete 清空，Esc 取消
 */
function bindHotkeyRecorder(input, key) {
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

    const groupsHtml = DRAWER_TOGGLE_GROUPS.map(g => `
        <div class="sts-drawer-group">
            <div class="sts-drawer-group-title"><i class="fa-solid ${g.icon}"></i>${g.title}</div>
            <div class="sts-drawer-toggles">
                ${g.items.map(([k, label]) => `<label class="checkbox_label"><input type="checkbox" data-sts-key="${k}"><span>${label}</span></label>`).join('')}
            </div>
        </div>
    `).join('');

    const hotkeysHtml = HOTKEY_FIELDS.map(([k, label, ph]) => `
        <label class="sts-drawer-hotkey">
            <span>${label}</span>
            <input type="text" class="text_pole" data-sts-hotkey="${k}" placeholder="${ph}" title="点击后直接按下组合键录制；Backspace 清空">
        </label>
    `).join('');

    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b class="sts-drawer-heading">🧹 ${EXTENSION_DISPLAY_NAME}</b>
            <span class="sts-drawer-header-right">
                <span id="sts-open-guide-btn" class="sts-guide-chip" role="button" tabindex="0" title="使用指南">
                    <i class="fa-solid fa-circle-question"></i><span>指南</span>
                </span>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </span>
        </div>
        <div class="inline-drawer-content sts-drawer-content">
            <div class="sts-drawer-actions">
                <button type="button" id="sts-open-dashboard-btn" class="menu_button sts-drawer-main-btn">
                    <i class="fa-solid fa-gauge-high"></i><span>瘦身总控台</span>
                </button>
                <button type="button" id="sts-open-doctor-btn" class="menu_button">
                    <i class="fa-solid fa-stethoscope"></i><span>插件体检</span>
                </button>
                <button type="button" id="sts-check-update-btn" class="menu_button">
                    <i class="fa-solid fa-arrows-rotate"></i><span>检查更新</span>
                </button>
            </div>
            ${groupsHtml}
            <div class="sts-drawer-group">
                <div class="sts-drawer-group-title"><i class="fa-solid fa-keyboard"></i>快捷键</div>
                <div class="sts-drawer-hotkeys">${hotkeysHtml}</div>
            </div>
        </div>
    `;

    hostContainer.appendChild(wrapper);

    wrapper.querySelector('#sts-open-dashboard-btn').onclick = safeAsync(() => actionHandlers.openDashboard('chats'), '打开瘦身总控台异常');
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
            const { checkAndUpdateSelfExtension } = await import('./src/modules/plugin-doctor.js');
            await checkAndUpdateSelfExtension();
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

    wrapper.querySelectorAll('input[type="checkbox"][data-sts-key]').forEach((cb) => {
        const key = cb.getAttribute('data-sts-key');
        cb.checked = Boolean(settings[key]);
        cb.addEventListener('change', () => {
            getSettings()[key] = cb.checked;
            saveSettings();
            refreshQuickInputBarButtons(true);
            syncContextualMicroButtons();
        });
    });

    wrapper.querySelectorAll('input[data-sts-hotkey]').forEach((input) => {
        bindHotkeyRecorder(input, input.getAttribute('data-sts-hotkey'));
    });
}

/**
 * 绑定酒馆核心生命周期事件
 */
function bindTavernEvents() {
    const ctx = getSTContext();
    const es = ctx?.eventSource;
    const et = ctx?.event_types || ctx?.eventTypes || {};
    if (!es || typeof es.on !== 'function') return;

    if (et.CHAT_CHANGED) {
        es.on(et.CHAT_CHANGED, safeAsync(async () => {
            refreshQuickInputBarButtons(true);
            syncContextualMicroButtons();
        }, '更新快捷栏状态异常'));
    }

    // 生成结束后延迟检查自动滑动裁剪；仅当本卡或全局确实开启自动裁剪时才按需加载裁剪模块
    const runAutoTrim = safeAsync(async () => {
        const active = getActiveChatTarget();
        if (!active || !getEffectiveChatSlimConfig(active.profileKey).autoEnabled) return;
        const { runAutoSlidingTrimIfNeeded } = await import('./src/modules/chat-slimmer.js');
        await runAutoSlidingTrimIfNeeded();
    }, '自动滑动裁剪检查异常');
    let autoTrimTimer = null;
    const scheduleAutoTrim = () => {
        clearTimeout(autoTrimTimer);
        autoTrimTimer = setTimeout(runAutoTrim, 400);
    };
    const genEndEvent = et.GENERATION_ENDED || et.CHARACTER_MESSAGE_RENDERED;
    if (genEndEvent) es.on(genEndEvent, scheduleAutoTrim);

    // 监听酒馆设置/主题更新，实时同步已打开的弹窗配色
    if (et.SETTINGS_UPDATED) {
        es.on(et.SETTINGS_UPDATED, () => refreshAllOpenModalThemes());
    }
}

/**
 * 启动后的弹窗编排：使用空闲时机延后执行冲突自检，绝不与酒馆首屏渲染争抢带宽和主线程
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
    const runSelfCheck = safeAsync(async () => {
        if (!getSettings().startupPluginSelfCheck) return;
        const { runStartupPluginSelfCheck } = await import('./src/modules/plugin-doctor.js');
        await runStartupPluginSelfCheck();
    }, '启动插件自检异常');

    if (shouldAutoShowGuide()) {
        setTimeout(async () => {
            const { openGuideModal } = await import('./src/core/guide.js');
            openGuideModal({ onClose: () => runIdle(runSelfCheck, 800) });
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
        ['预设导入拦截', initPresetImportInterceptor],
        ['世界书导入拦截', initWorldbookImportInterceptor],
        ['角色卡钩子', initCharacterManagerHooks],
        ['主题导入拦截', initThemeImportInterceptor],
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
