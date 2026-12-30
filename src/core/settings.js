/**
 * 全局配置与单角色独立配置持久化管理
 * 严格遵循安全原则：所有自动真删开关出厂默认全部为 false (关闭)
 */

import { EXTENSION_ID, getSTContext } from './context.js';

export const DEFAULT_TRIM_OPTIONS = {
    trimAiText: true,
    trimUserText: false,
    useBuiltInTags: true,
    stripComments: true,
    stripReasoningExtra: true,
    swipesMode: 'keep',   // 'keep' | 'sync' | 'delete'
    inlineMediaMode: 'keep', // 'keep' | 'externalize' (Base64图片无损转存为本地文件) | 'strip' (直接移除内嵌Base64/附件媒体)
};

export const DEFAULT_TXT_EXPORT_CONFIG = {
    applyTrimRules: true,
    stripComments: true,     // 默认可勾选项：剥离 HTML 注释 <!-- -->
    stripHtmlTags: true,     // 默认可勾选项：剥离 HTML 美化标签
    stripCodeFences: true,   // 默认可勾选项：剥离 ``` 代码块状态框
    stripWrapSymbols: true,  // 默认可勾选项：一键去除常见行内包裹符 (** / * / ` / ~~)
    indentMode: 'smart',     // 'keep' | 'smart' | 'strip'
    speakerMode: 'hide',     // 'hide' | 'name' | 'bracket'
    includeUser: true,
    includeAi: true,
    skipFirstFloor: false,
    chapterEveryN: 0,        // 0 表示不自动插章节号，>0 表示每 N 楼插入「第 X 章」
    floorGapLines: 1,
    rangeRules: [],          // 自定义区间裁剪（双填剪中间 / 前空后填剪前面 / 前填后空剪后面，含空正文标红保护）
    unwrapRules: [],         // 自定义纯去标签（只删标签不删内容，区分 `内容` 与 ```内容```）
    customReplacements: [],  // 兼容旧版自定义替换规则
};

export const DEFAULT_SETTINGS = {
    // 跟手按钮与 QR 快捷按钮显示配置
    showQrBarButtons: true,
    performanceEnabled: true,
    showPerfOrb: true,
    pluginLocks: [],
    pluginGroups: [],
    perfOrbPos: { left: 0.9, top: 0.65 },
    showPresetMicroBtn: true,
    showWorldMicroBtn: true,
    showCharMicroBtn: true,
    showRegexMicroBtn: true,
    showThemeMicroBtn: true,

    // 静默导入拦截与删卡联动开关
    interceptPresetImport: true,
    interceptWorldImport: true,
    interceptCharImport: true,
    interceptThemeImport: true,
    promptWorldOnCharDelete: true,
    similarityThreshold: 0.55,
    autoUpdateCheck: true,
    checkTavernVersion: true,
    silentRegexGuard: true,
    notifiedRegexFindingKeys: [],
    ignoredRegexIssues: [],

    // 聊天记录裁剪全局默认配置（自动裁剪默认严格关闭！）
    autoTrimGlobalEnabled: false,
    autoTrimKeepFloors: 100,
    trimOptions: { ...DEFAULT_TRIM_OPTIONS },
    tagRules: [], // { enabled: true, start: '<summy>', end: '</summy>', mode: 'remove' | 'keep' | 'unwrap' }

    // 角色卡单卡独立覆盖：{ [profileKey]: { autoMode: 'inherit' | 'on' | 'off', keepFloors: 100, customRulesEnabled: false, trimOptions, tagRules } }
    characterProfiles: {},

    // 用户手动上锁保护的 UI 美化主题名单
    lockedThemes: [],

    // 纯净小说 TXT 导出持久化偏好
    txtExport: { ...DEFAULT_TXT_EXPORT_CONFIG },

    // 使用指南：已阅读的指南版本号（低于 GUIDE_VERSION 时初次载入自动弹出）
    guideSeenVersion: 0,
};

/** 指南内容有重大更新时递增，可让老用户也再看到一次 */
export const GUIDE_VERSION = 4;

// 仅 1.2.12 迁移一次。指南改版和日常版本更新都不应再次覆盖用户偏好。
const SETTINGS_RESET_VERSION = 1;

export function initializeSettings() {
    const settings = getSettings();
    if (settings.settingsResetVersion >= SETTINGS_RESET_VERSION) return;

    // 这两份记录用于撤销已经写入酒馆的改动，重置偏好时不能丢失。
    const defaults = structuredClone(DEFAULT_SETTINGS);
    for (const key of ['groupCheck', 'tuningUndo']) {
        if (settings[key]) defaults[key] = settings[key];
    }
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, defaults, { settingsResetVersion: SETTINGS_RESET_VERSION });
    saveSettings();
}

/** 是否需要在本次载入时自动弹出使用指南（置于轻量 settings 层，避免启动期静态拉入 guide/ui-modal） */
export function shouldAutoShowGuide() {
    const seen = Number(getSettings().guideSeenVersion) || 0;
    return seen < GUIDE_VERSION;
}

function deepMergeDefaults(target, defaults) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) return structuredClone(defaults);
    for (const [k, v] of Object.entries(defaults)) {
        if (target[k] === undefined || target[k] === null) {
            target[k] = structuredClone(v);
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
            // characterProfiles 等字典型默认值为空对象，无需递归补全
            if (Object.keys(v).length) target[k] = deepMergeDefaults(target[k], v);
            else if (typeof target[k] !== 'object' || Array.isArray(target[k])) target[k] = {};
        } else if (Array.isArray(v) && !Array.isArray(target[k])) {
            target[k] = structuredClone(v);
        }
    }
    return target;
}

let fallbackStore = null;
// 已补全过默认值的设置对象缓存：getSettings 调用极其频繁（MutationObserver 节流回调中），避免每次深度遍历
const mergedRefs = new WeakSet();

export function resetSettingsRuntimeCache() {
    fallbackStore = null;
}

/**
 * 获取当前插件设置对象（自动补全缺失默认值）
 */
export function getSettings() {
    const ctx = getSTContext();
    const extSettings = ctx?.extensionSettings;
    if (extSettings) {
        let current = extSettings[EXTENSION_ID];
        if (!current || typeof current !== 'object' || Array.isArray(current)) {
            current = extSettings[EXTENSION_ID] = structuredClone(DEFAULT_SETTINGS);
            mergedRefs.add(current);
        } else if (!mergedRefs.has(current)) {
            deepMergeDefaults(current, DEFAULT_SETTINGS);
            delete current.hotkeyChatSlim;
            delete current.hotkeyTxtExport;
            delete current.scannedRegexFingerprints;
            delete current.trimOptions?.extraCleanKeys;
            if (current.characterProfiles && typeof current.characterProfiles === 'object') {
                for (const p of Object.values(current.characterProfiles)) {
                    delete p?.trimOptions?.extraCleanKeys;
                }
            }
            mergedRefs.add(current);
        }
        return current;
    }
    if (!fallbackStore) {
        try {
            const raw = globalThis.localStorage?.getItem(`st_slimmer_settings`);
            fallbackStore = deepMergeDefaults(raw ? JSON.parse(raw) : {}, DEFAULT_SETTINGS);
        } catch {
            fallbackStore = structuredClone(DEFAULT_SETTINGS);
        }
    }
    return fallbackStore;
}

/**
 * 保存插件设置
 */
export function saveSettings() {
    const ctx = getSTContext();
    if (ctx?.extensionSettings && typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
        return;
    }
    try {
        if (fallbackStore) {
            globalThis.localStorage?.setItem(`st_slimmer_settings`, JSON.stringify(fallbackStore));
        }
    } catch {}
}

/**
 * 获取指定角色/群聊的有效裁剪配置（合并全局默认与单卡独立覆盖）
 */
export function getEffectiveChatSlimConfig(profileKey) {
    const settings = getSettings();
    const profile = profileKey ? settings.characterProfiles?.[profileKey] : null;

    let autoEnabled = settings.autoTrimGlobalEnabled === true;
    if (profile?.autoMode === 'on') autoEnabled = true;
    else if (profile?.autoMode === 'off') autoEnabled = false;

    const toFloorInt = (v) => {
        const n = Math.floor(Number(v));
        return Number.isFinite(n) && n > 0 ? n : null;
    };
    const keepFloors = Math.max(1, toFloorInt(profile?.keepFloors) ?? toFloorInt(settings.autoTrimKeepFloors) ?? 100);

    const useLocalRules = profile?.customRulesEnabled === true;
    const trimOptions = useLocalRules && profile?.trimOptions
        ? { ...DEFAULT_TRIM_OPTIONS, ...profile.trimOptions }
        : { ...DEFAULT_TRIM_OPTIONS, ...settings.trimOptions };
    const tagRules = useLocalRules && Array.isArray(profile?.tagRules)
        ? profile.tagRules
        : (settings.tagRules || []);

    return {
        autoMode: profile?.autoMode || 'inherit',
        autoEnabled,
        keepFloors,
        customRulesEnabled: useLocalRules,
        trimOptions,
        tagRules,
    };
}

/**
 * 更新指定角色/群聊的单卡独立配置
 */
export function updateCharacterSlimProfile(profileKey, patch) {
    if (!profileKey) return;
    const settings = getSettings();
    if (!settings.characterProfiles) settings.characterProfiles = {};
    const existing = settings.characterProfiles[profileKey] || {
        autoMode: 'inherit',
        keepFloors: settings.autoTrimKeepFloors || 100,
        customRulesEnabled: false,
        trimOptions: structuredClone(settings.trimOptions || DEFAULT_TRIM_OPTIONS),
        tagRules: structuredClone(settings.tagRules || []),
    };
    Object.assign(existing, patch);
    settings.characterProfiles[profileKey] = existing;
    saveSettings();
}
