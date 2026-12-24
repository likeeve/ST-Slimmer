/**
 * 插件体检、负载排行与源码级存储归属分析中心 v1.4 (Plugin Doctor & Footprint Analyzer)
 * 核心特性：
 * - 零请求优先读取酒馆内存 extensions.js 清单，结合 PerformanceResourceTiming 统计各插件运行期加载体积、文件数与耗时；
 * - 静态解析已装扩展（含已关闭扩展）的 JS 源码（结果按版本签名轻量缓存，不驻留源码字符串），提取存储键归属与通用功能行为特征；
 * - 支持按综合负载 / 配置缓存 / 加载资源排序排行，并在物理卸载扩展时可选连带清理其遗留数据；
 * - 支持联动梳理酒馆助手 (TavernHelper) 全局与预设脚本中的重名与同类功能项。
 */

import {
    apiGet,
    apiPost,
    byteLength,
    escapeHtml,
    EXTENSION_ID,
    formatBytes,
    getSTContext,
    isGenerating,
    notify,
    safeDecodeURIComponent,
    safeImport,
} from '../core/context.js';
import { SCAN_CACHE_DB_NAME, deleteScanSnapshot, readScanSnapshot, writeScanSnapshot } from '../core/scan-store.js';
import { getSettings, saveSettings } from '../core/settings.js';
import { normalizeSkeletonName } from '../core/similarity.js';
import {
    confirmModal,
    createCheckboxRow,
    createCustomSelect,
    createFrameYielder,
    createHelpTipToggle,
    createScanProgressBar,
    openModal,
    renderManualScanStandby,
    runBoundedPool,
} from '../core/ui-modal.js';

const EXTENSIONS_CORE_MODULE = '../../../../../extensions.js';

// SillyTavern 官方内置与核心占用的 extension_settings 键名（绝不归为第三方插件配置或卸载清理目标）
export const CORE_EXTENSION_SETTING_KEYS = new Set([
    'apiUrl', 'apiKey', 'autoConnect', 'notifyUpdates', 'disabledExtensions',
    'expressionOverrides', 'memory', 'note', 'caption', 'expressions',
    'connectionManager', 'dice', 'regex', 'regex_presets', 'character_allowed_regex', 'preset_allowed_regex',
    'tts', 'sd', 'chromadb', 'translate', 'objective', 'quickReply', 'quickReplyV2',
    'randomizer', 'speech_recognition', 'rvc', 'hypebot', 'vectors', 'vectors_data_bank',
    'variables', 'attachments', 'character_attachments', 'disabled_attachments', 'gallery',
    'vrm', 'idle', 'presence', 'sillytavern', 'timelines', 'websearch', 'backgrounds',
    'comfyui', 'webllm', 'blip', 'ada', 'assets', 'floatingPrompt', 'floating_prompt',
    'infinityContext', 'infinity_context', 'tokenCounter', 'token_counter', 'characterCreator', 'character_creator',
]);

// 常见社区扩展「归一化目录名 -> 内部设置/存储键别名」映射（与 JS 源码静态反查互为双保险）
export const KNOWN_PLUGIN_KEY_ALIASES = {
    jsslashrunner: ['tavernhelper', 'jsslashrunner', 'slashrunner', 'th_'],
    littlewhitebox: ['littlewhitebox', 'xiaobaix', 'xbx'],
    stmemoryenhancement: ['memoryenhancement', 'stmemoryenhancement', 'tablememory'],
    memoryenhancement: ['memoryenhancement', 'stmemoryenhancement'],
    stpromptmanager: ['promptmanager', 'stpromptmanager'],
    topbar: ['topbar', 'sttopbar'],
};

export function normPluginKey(s) {
    return String(s || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
}

// 多插件/系统共享的默认 IndexedDB 数据库名（系统锁定保护，禁止单方面整库删除）
export const SYSTEM_PROTECTED_IDB_RE = /^(?:localforage|keyval-store|sillytavern|firebase|workbox)/i;

export function deleteIndexedDbDatabase(dbName) {
    return new Promise((resolve) => {
        const idb = globalThis.indexedDB;
        if (!idb || typeof idb.deleteDatabase !== 'function') {
            resolve({ ok: false, blocked: false });
            return;
        }
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(res);
        };
        const timer = setTimeout(() => finish({ ok: false, blocked: true }), 3500);
        try {
            const req = idb.deleteDatabase(dbName);
            req.onsuccess = () => finish({ ok: true, blocked: false });
            req.onerror = () => finish({ ok: false, blocked: false });
            req.onblocked = () => finish({ ok: false, blocked: true });
        } catch {
            finish({ ok: false, blocked: false });
        }
    });
}

export const EXT_CAPABILITY_CACHE_LS_KEY = 'st_slimmer_ext_caps_v1';
const EXT_CAPABILITY_SCHEMA_VER = 2;

export function buildExtCapabilityCacheSig(rawName, version, jsEntry) {
    return `${String(rawName || '').trim()}@${String(version || '').trim()}:${String(jsEntry || '').trim()}`;
}

export function readExtCapabilityCacheItems() {
    try {
        const raw = globalThis.localStorage?.getItem(EXT_CAPABILITY_CACHE_LS_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        if (parsed?.v !== EXT_CAPABILITY_SCHEMA_VER || !parsed.items || typeof parsed.items !== 'object') {
            return {};
        }
        return parsed.items;
    } catch {
        return {};
    }
}

function writeExtCapabilityCacheUpdates(updates) {
    if (!updates || typeof updates !== 'object' || !Object.keys(updates).length) return;
    try {
        const ls = globalThis.localStorage;
        if (!ls) return;
        const merged = { ...readExtCapabilityCacheItems() };
        // 同一扩展升级版本后清理旧版本签名键，避免无 manifest 兜底匹配到历史旧条目
        for (const upKey of Object.keys(updates)) {
            if (!upKey.startsWith('th_url:')) {
                const atIdx = upKey.indexOf('@');
                if (atIdx > 0) {
                    const pfx = upKey.slice(0, atIdx + 1);
                    for (const oldKey of Object.keys(merged)) {
                        if (oldKey !== upKey && oldKey.startsWith(pfx)) delete merged[oldKey];
                    }
                }
            }
            merged[upKey] = updates[upKey];
        }
        const keys = Object.keys(merged);
        if (keys.length > 160) {
            for (const k of keys.slice(0, keys.length - 160)) {
                delete merged[k];
            }
        }
        ls.setItem(EXT_CAPABILITY_CACHE_LS_KEY, JSON.stringify({
            v: EXT_CAPABILITY_SCHEMA_VER,
            items: merged,
        }));
    } catch {}
}

/**
 * 基于源码接口与运行特征的通用功能标签规则：
 * - withSelf: true 表示本管家已内置同类功能模块，可客观提示用户按需精简省内存；
 * - 同一标签被 ≥2 个启用中的第三方插件同时命中时，自动归组提示同类功能并存。
 */
const CAPABILITY_RULES = [
    {
        id: 'worldbook_manage',
        label: '世界书批量清理 / 删卡联动',
        withSelf: true,
        peerCategory: '多个插件同时提供「世界书批量清理 / 导入拦截」',
        peerReason: '都包含孤立世界书清理、原生世界书导入拦截或删卡联动删书逻辑。同时开启可能重复拦截或弹窗，按需保留顺手的一个即可。',
        test: (src) =>
            /#world_import_file\b/.test(src)
            || (/\b(?:CHARACTER_DELETED|delete_button|character_del_button)\b/.test(src)
                && (/\b(?:world_info|deleteWorldInfo|deleteWorldbook|deleteLorebook)\b/.test(src) || /\/api\/worldinfo\/delete\b/.test(src)))
            || ((/\/api\/worldinfo\/delete\b/.test(src) || /\b(?:deleteWorldInfo|deleteWorldbook|deleteLorebook)\s*\(/.test(src))
                && (/\b(?:charLore|getCharacterNames)\b|\/api\/characters\/all\b/.test(src)
                    || (/\bcharacters\b/.test(src) && /extensions\s*(?:\?\.)?\s*\.\s*world\b/.test(src)))
                && !/\b(?:createWorldInfoEntry|createWorldbookEntries|createLorebookEntries)\b/.test(src)),
    },
    {
        id: 'chat_slim',
        label: '聊天记录裁剪 / 存档清理',
        withSelf: true,
        peerCategory: '多个插件同时提供「聊天记录裁剪 / 存档清理」',
        peerReason: '都会对聊天楼层、分支 swipe 或历史存档文件做裁剪清理。建议只由一个工具修改存档，避免重复改写同一份聊天记录。',
        test: (src, { isThScript = false } = {}) =>
            /\/api\/chats\/(?:group\/)?delete\b/.test(src)
            || (/\bsaveChat(?:Conditional|Debounced)?\s*\(/.test(src)
                && (/\bchat\s*\.\s*splice\s*\(/.test(src)
                    || /\.swipes\s*\.\s*(?:splice|length)\b|\.swipes\s*=\s*\[|\bswipe_info\s*=\s*\[/.test(src)))
            || (isThScript
                && /\bdeleteChatMessages\s*\(/.test(src)
                && /\b(?:POPUP_TYPE\.INPUT|range|swipes|setChatMessages)\b/.test(src)),
    },
    {
        id: 'chat_export',
        label: '聊天 / 小说文本导出',
        withSelf: true,
        peerCategory: '多个插件同时提供「聊天 / 小说文本导出」',
        peerReason: '都提供将聊天内容导出为阅读文档（TXT / MD / EPUB / HTML）的功能。平时可只留常用的一款，减少多余前端加载。',
        test: (src) => {
            const readsChat = /\/api\/chats\/(?:group\/)?get\b|\bgetChatMessages\s*\(|\.mes_text\b|\b(?:context|ctx|SillyTavern)\.chat\b/.test(src)
                || (/\bis_user\b/.test(src) && /\.mes\b/.test(src));
            if (!readsChat) return false;
            const hasDownloadTrigger = /\.download\s*=|\bsetAttribute\s*\(\s*['"]download['"]|\bshowSaveFilePicker\s*\(|\bsaveAs\s*\(/.test(src);
            if (!hasDownloadTrigger) return false;
            return /\.(?:txt|md|markdown|epub)\b/i.test(src)
                || /text\/(?:plain|markdown)|application\/epub\+zip/i.test(src)
                || /(?:download[\s\S]{0,120}\.html?\b|\.html?['"`][\s\S]{0,120}\.download\b)/i.test(src);
        },
    },
    {
        id: 'character_manage',
        label: '角色卡批量清理 / 导入拦截',
        withSelf: true,
        peerCategory: '多个插件同时提供「角色卡批量管理 / 导入拦截」',
        peerReason: '都涉及角色批量删除或导卡输入框拦截。同时拦截导卡控件时可能出现弹窗顺序冲突，按需保留一个即可。',
        test: (src, { isThScript = false } = {}) =>
            /#character_import_file\b|\/api\/characters\/delete\b/.test(src)
            || (isThScript && /\bdeleteCharacter\s*\(/.test(src) && /\bgetCharacterNames\s*\(/.test(src)),
    },
    {
        id: 'preset_manage',
        label: '预设管理 / 导入合并',
        withSelf: true,
        peerCategory: '多个插件同时提供「预设管理 / 导入拦截」',
        peerReason: '都会接管预设导入或批量删除预设。若预设栏按钮拥挤或导入被重复拦截，关闭其中一个即可。',
        test: (src, { isThScript = false } = {}) =>
            /#openai_preset_import_file\b|\/api\/presets\/delete\b|#delete_oai_preset\b/.test(src)
            || /\bgetPresetManager\s*\([^)]{0,60}\)[\s\S]{0,160}?\.\s*deletePreset\s*\(/.test(src)
            || (isThScript && /\bdeletePreset\s*\(/.test(src) && /\bgetPresetNames\s*\(/.test(src)),
    },
    {
        id: 'regex_manage',
        label: '正则批量清理 / 查重',
        withSelf: true,
        peerCategory: '多个插件同时提供「正则批量清理 / 查重」',
        peerReason: '都涉及跨作用域正则批量删除或重复排查，保留顺手的一款管理即可。',
        test: (src, { isThScript = false } = {}) =>
            /#import_regex\b/.test(src)
            || (/extension(?:_s|S)ettings\s*(?:\?\.)?(?:\.\s*regex|\[\s*['"]regex['"]\s*\])\s*(?:\.\s*splice\s*\(|=\s*[^;\r\n]{1,140}?\.filter\s*\()/.test(src)
                && /\bregex_scripts\b/.test(src)
                && /(?:查重|去重|重复|批量删除|duplicate)/i.test(src))
            || (isThScript
                && /\bgetTavernRegexes\s*\(/.test(src)
                && /\breplaceTavernRegexes\s*\(/.test(src)
                && /(?:查重|去重|批量删除|duplicate)/i.test(src)),
    },
    {
        id: 'theme_manage',
        label: '美化主题清理 / 导入合并',
        withSelf: true,
        peerCategory: '多个插件同时提供「美化主题清理 / 导入拦截」',
        peerReason: '都涉及 UI 美化主题批量清理、外链排查或主题导入拦截，按需保留一款即可。',
        test: (src, { isThScript = false } = {}) =>
            /#ui_preset_import_file\b|#theme_import_file\b|\/api\/themes\/delete\b/.test(src)
            || /\bpower_user\.themes\s*(?:\.\s*splice\s*\(|=\s*[^;\r\n]{1,140}?\.filter\s*\()/.test(src)
            || (isThScript && /\bpower_user\.themes\b/.test(src) && /\bcustom_css\b/.test(src) && /\b(?:url|Image|fetch)\s*\(/.test(src)),
    },
    {
        id: 'storage_clean',
        label: '缓存与孤立文件清理',
        withSelf: true,
        peerCategory: '多个插件同时提供「缓存与孤立文件清理」',
        peerReason: '都提供后台孤立文件或闲置背景批量清理功能，平时按需留一个即可减少常驻加载。',
        test: (src) =>
            /\/api\/data-maid\//.test(src)
            || (/\/api\/backgrounds\/delete\b/.test(src) && /\/api\/backgrounds\/all\b/.test(src)),
    },
    {
        id: 'bg_ai_generation',
        label: '后台自动 AI 生成',
        withSelf: false,
        peerCategory: '多个插件在聊天后自动发起后台 AI 请求',
        peerReason: '都会监听聊天事件并在后台额外调用生成接口（常见于自动总结、记忆表格、动态状态栏等）。同时开启会叠加等待时间与额度消耗，若非刻意搭配可按需精简。',
        test: (src) =>
            /\b(?:CHARACTER_MESSAGE_RENDERED|USER_MESSAGE_RENDERED|MESSAGE_RECEIVED|GENERATION_ENDED|CHAT_CHANGED)\b/.test(src)
            && (/\b(?:generateQuietPrompt|generateRaw)\s*\(/.test(src)
                || (/\bgenerate\s*\(/.test(src) && /\b(?:should_silence|quiet_prompt)\b/.test(src)))
            && (/\b(?:setExtensionPrompt|saveWorldInfo|chat_metadata|saveMetadata|createWorldInfoEntry|updateWorldbookWith|injectPrompts)\b/.test(src)
                || /\/api\/worldinfo\/edit\b/.test(src)),
    },
];

const CAPABILITY_RULE_BY_ID = new Map(CAPABILITY_RULES.map(r => [r.id, r]));

export function getSelfOverlapCapabilityIds(capabilities) {
    if (!Array.isArray(capabilities) || !capabilities.length) return [];
    return capabilities.filter(id => CAPABILITY_RULE_BY_ID.get(id)?.withSelf);
}

export function formatCapabilityLabels(capabilityIds) {
    if (!Array.isArray(capabilityIds) || !capabilityIds.length) return [];
    return capabilityIds.map(id => CAPABILITY_RULE_BY_ID.get(id)?.label).filter(Boolean);
}

/**
 * 在未截断的完整源码上快速识别「脚本运行引擎 / 沙箱 SDK 底座」（耗时 < 0.2ms）：
 * 这类底座扩展只向外部脚本暴露 API 能力（或内置未导入的在线脚本目录），自身并不会在用户未启用对应脚本时主动执行清理拦截，
 * 因此必须豁免底座本体的重叠误报，转而精准检查其中真正被用户载入并启用的脚本。
 */
function detectSdkPlatformFromRawSource(rawCode) {
    if (typeof rawCode !== 'string' || !rawCode) return false;
    if (/(?:globalThis|window)\s*\.\s*TavernHelper\s*=/.test(rawCode)) return true;
    if (/\bgetTavernHelperExtensionId\b/.test(rawCode) && /\bgetScriptTrees\b/.test(rawCode)) return true;

    const exposesGlobalSdk = /(?:globalThis|window)\s*\.\s*[A-Za-z_$][\w$]{2,}\s*=|\bObject\.(?:assign|defineProperty)\s*\(\s*(?:globalThis|window)\b/.test(rawCode);
    if (!exposesGlobalSdk) return false;
    const hasIframeSandboxRuntime = /third_party_script\.html|third_party_message\.html|\bsrcdoc\b|\bcontentWindow\b/.test(rawCode)
        && /\bpostMessage\s*\(/.test(rawCode)
        && /\baddEventListener\s*\(\s*['"]message['"]/.test(rawCode);
    return hasIframeSandboxRuntime;
}

/**
 * 从已剥离注释的源码字符串中提取功能行为指纹
 */
function detectCapabilitiesFromSource(strippedCode, { isThScript = false, rawIsSdkPlatform = false } = {}) {
    if (typeof strippedCode !== 'string' || !strippedCode) {
        return { capabilities: [], isSdkPlatform: Boolean(rawIsSdkPlatform) };
    }
    const capabilities = [];
    for (const rule of CAPABILITY_RULES) {
        try {
            if (rule.test(strippedCode, { isThScript })) {
                capabilities.push(rule.id);
            }
        } catch {}
    }

    let isSdkPlatform = Boolean(rawIsSdkPlatform);
    if (!isThScript && !isSdkPlatform && detectSdkPlatformFromRawSource(strippedCode)) {
        isSdkPlatform = true;
    }

    return { capabilities, isSdkPlatform };
}

function cleanFolderSlug(extName) {
    return String(extName || '').replace(/^third-party\//i, '').trim();
}

// 本插件实际安装目录名（用户可能以 ST-Slimmer-main 等其他目录名克隆安装，仅比对 EXTENSION_ID 会把自身误判为冲突插件）
const SELF_FOLDER_NAME = (() => {
    try {
        const path = safeDecodeURIComponent(new URL(import.meta.url).pathname);
        const m = path.match(/\/scripts\/extensions\/third-party\/([^/]+)\//i);
        return m ? m[1] : '';
    } catch {
        return '';
    }
})();
const SELF_FOLDER_SLUG = SELF_FOLDER_NAME.toLowerCase();

// 记录本次会话已通过本插件卸载但页面尚未刷新的扩展名，防止内存 extensionNames 残留导致后续扫描误判仍已安装
const uninstalledRawNames = new Set();

function isSelfFolder(folderSlug) {
    const lower = String(folderSlug || '').toLowerCase();
    return lower === EXTENSION_ID.toLowerCase() || (Boolean(SELF_FOLDER_SLUG) && lower === SELF_FOLDER_SLUG);
}

// 酒馆内置扩展 manifest 的 homePage 普遍指向主仓库，不能作为「同源重复安装」依据
const IGNORED_REPO_KEYS = new Set(['github.com/sillytavern/sillytavern']);

function normalizeRepoKey(homePage) {
    const raw = String(homePage || '').trim().toLowerCase();
    if (!/^https?:\/\//.test(raw)) return '';
    return raw
        .replace(/^https?:\/\/(?:www\.)?/, '')
        .replace(/[?#].*$/, '')
        .replace(/\/+$/, '')
        .replace(/\.git$/, '')
        .replace(/\/+$/, '');
}

function getTavernHelper() {
    return globalThis.TavernHelper || globalThis.window?.TavernHelper || null;
}

function extractRemoteModuleUrlsFromThScript(rawCode) {
    if (typeof rawCode !== 'string' || !rawCode || rawCode.length > 2400) return [];
    const urls = [];
    const re = /(?:^|[\r\n;])\s*import\s+(?:[^'"\r\n;]{1,120}?\s+from\s+)?['"](https?:\/\/[^'"\s]+\.m?js(?:\?[^'"\s]*)?)['"]/g;
    let m;
    while ((m = re.exec(rawCode)) !== null && urls.length < 3) {
        if (!urls.includes(m[1])) urls.push(m[1]);
    }
    return urls;
}

/**
 * 对酒馆助手中「实际处于运行状态」且通过 `import 'https://...'` 远程加载的脚本（如从酒馆助手「内置库」导入并开启的脚本），
 * 按需拉取一次远程脚本代码提取能力特征并缓存到 st_slimmer_ext_caps_v1；未导入或未开启的内置库脚本 0 请求、绝不误报。
 */
async function hydrateTavernHelperRemoteScriptCapabilities({ shouldAbort = null } = {}) {
    const th = getTavernHelper();
    if (typeof th?.getScriptTrees !== 'function') return;

    const ctx = getSTContext();
    const thSettings = ctx?.extensionSettings?.tavern_helper;
    const enabledCfg = thSettings?.script?.enabled;
    const loadedPreset = typeof th.getLoadedPresetName === 'function' ? String(th.getLoadedPresetName() || '') : '';

    const scopes = [
        ['global', enabledCfg?.global !== false],
        ['preset', Array.isArray(enabledCfg?.presets) ? Boolean(loadedPreset && enabledCfg.presets.includes(loadedPreset)) : true],
    ];

    const capCache = readExtCapabilityCacheItems();
    const pendingUrls = new Set();

    const collect = (nodes, folderEnabled = true) => {
        if (!Array.isArray(nodes) || !folderEnabled) return;
        for (const node of nodes) {
            if (node?.type === 'folder') {
                if (node.enabled !== false) collect(node.scripts, true);
            } else if (node?.type === 'script' && node.enabled) {
                const rawCode = typeof node.content === 'string'
                    ? node.content
                    : (typeof node.script === 'string' ? node.script : (typeof node.code === 'string' ? node.code : ''));
                for (const url of extractRemoteModuleUrlsFromThScript(rawCode)) {
                    const cacheKey = `th_url:${url}`;
                    if (!Object.hasOwn(capCache, cacheKey)) pendingUrls.add(url);
                }
            }
        }
    };

    for (const [scope, containerOn] of scopes) {
        if (!containerOn) continue;
        try { collect(th.getScriptTrees({ type: scope }), true); } catch {}
    }

    if (!pendingUrls.size || typeof globalThis.fetch !== 'function') return;

    const cacheUpdates = {};
    await runBoundedPool([...pendingUrls].slice(0, 8), async (url) => {
        if (shouldAbort?.()) return;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = setTimeout(() => ctrl?.abort?.(), 3500);
        try {
            const res = await globalThis.fetch(url, {
                method: 'GET',
                cache: 'force-cache',
                credentials: 'omit',
                signal: ctrl?.signal,
            });
            if (!res?.ok) return;
            const text = await res.text();
            if (!text) return;
            const stripped = stripJsCommentsPreserveStrings(text);
            const { capabilities } = detectCapabilitiesFromSource(stripped, { isThScript: true });
            cacheUpdates[`th_url:${url}`] = { caps: capabilities, sdk: 0 };
        } catch {} finally {
            clearTimeout(timer);
        }
    }, { concurrency: 3, shouldAbort });

    writeExtCapabilityCacheUpdates(cacheUpdates);
}

/**
 * 若用户安装了酒馆助手 (TavernHelper)，严格按其真实三层生效逻辑（分类总开关 && 文件夹开关 && 脚本开关）
 * 扫描实际运行中的脚本行为与重名项；未导入或未启用的内置库示例绝不计入重叠。
 */
function scanTavernHelperScripts() {
    const th = getTavernHelper();
    if (typeof th?.getScriptTrees !== 'function') {
        return { available: false, scripts: [], findings: [] };
    }

    const ctx = getSTContext();
    const thSettings = ctx?.extensionSettings?.tavern_helper;
    const enabledCfg = thSettings?.script?.enabled;
    const loadedPreset = typeof th.getLoadedPresetName === 'function' ? String(th.getLoadedPresetName() || '') : '';
    const curCharAvatar = (ctx?.characterId != null && !ctx?.groupId)
        ? String(ctx?.characters?.[ctx.characterId]?.avatar || '')
        : '';

    const scopes = [
        ['global', '全局助手脚本', enabledCfg?.global !== false],
        [
            'preset',
            '预设助手脚本',
            Array.isArray(enabledCfg?.presets) ? Boolean(loadedPreset && enabledCfg.presets.includes(loadedPreset)) : true,
        ],
        [
            'character',
            '角色助手脚本',
            Array.isArray(enabledCfg?.characters) ? Boolean(curCharAvatar && enabledCfg.characters.includes(curCharAvatar)) : true,
        ],
    ];

    const capCache = readExtCapabilityCacheItems();
    const scripts = [];

    const walk = (nodes, scope, scopeLabel, containerEnabled, folder = '', folderEnabled = true) => {
        if (!Array.isArray(nodes)) return;
        for (const node of nodes) {
            if (node?.type === 'folder') {
                const subFolderOn = folderEnabled && (node.enabled !== false);
                walk(node.scripts, scope, scopeLabel, containerEnabled, node.name || '', subFolderOn);
            } else if (node?.type === 'script' && node.id) {
                const scriptToggleOn = Boolean(node.enabled);
                const actuallyEnabled = Boolean(containerEnabled && folderEnabled && scriptToggleOn);
                let capabilities = [];
                // 仅对当前真正载入运行中的全局/预设脚本提取能力（不打扰未生效脚本与角色卡内嵌玩法脚本，不驻留源码字符串）
                if (actuallyEnabled && (scope === 'global' || scope === 'preset')) {
                    const rawCode = typeof node.content === 'string'
                        ? node.content
                        : (typeof node.script === 'string' ? node.script : (typeof node.code === 'string' ? node.code : ''));
                    if (rawCode) {
                        const capSet = new Set();
                        const stripped = stripJsCommentsPreserveStrings(rawCode);
                        for (const c of detectCapabilitiesFromSource(stripped, { isThScript: true }).capabilities) {
                            capSet.add(c);
                        }
                        for (const url of extractRemoteModuleUrlsFromThScript(rawCode)) {
                            const cachedRemote = capCache[`th_url:${url}`];
                            if (Array.isArray(cachedRemote?.caps)) {
                                for (const c of cachedRemote.caps) capSet.add(c);
                            }
                        }
                        capabilities = [...capSet];
                    }
                }
                scripts.push({
                    id: String(node.id),
                    name: String(node.name || '未命名脚本'),
                    scope,
                    scopeLabel,
                    folder,
                    enabled: scriptToggleOn,
                    actuallyEnabled,
                    capabilities,
                });
            }
        }
    };

    for (const [scope, label, containerOn] of scopes) {
        try {
            walk(th.getScriptTrees({ type: scope }), scope, label, containerOn);
        } catch {}
    }

    const findings = [];

    // 1. 与本管家内置功能重叠且当前实际运行中的全局/预设助手脚本
    const overlapScripts = [];
    const overlapLines = [];
    for (const s of scripts) {
        if (!s.actuallyEnabled || (s.scope !== 'global' && s.scope !== 'preset')) continue;
        const selfCaps = getSelfOverlapCapabilityIds(s.capabilities);
        if (!selfCaps.length) continue;
        overlapScripts.push(s);
        overlapLines.push(`「${s.name}」相近模块：${formatCapabilityLabels(selfCaps).join('、')}`);
    }
    if (overlapScripts.length) {
        findings.push({
            id: 'th_self_overlap',
            category: '酒馆助手里有功能重叠的启用脚本',
            severity: 'medium',
            reason: '以下实际运行中的助手脚本包含与本管家相近的功能模块。可按使用习惯点右侧「关闭脚本」减少重复运行，需要共存也可直接保留。',
            extraLines: overlapLines.slice(0, 8),
            thScripts: overlapScripts,
        });
    }

    // 2. 酒馆助手中多个实际运行中的脚本同时命中同一类能力（含多个后台自动 AI 生成脚本并存）
    for (const rule of CAPABILITY_RULES) {
        const matched = scripts.filter(
            s => s.actuallyEnabled && (s.scope === 'global' || s.scope === 'preset') && s.capabilities.includes(rule.id),
        );
        if (matched.length >= 2) {
            findings.push({
                id: `th_cap_${rule.id}`,
                category: `酒馆助手里同时运行了多个「${rule.label}」脚本`,
                severity: 'warn',
                reason: rule.peerReason,
                thScripts: matched,
            });
        }
    }

    // 3. 酒馆助手内部同一作用域下多份重名且同时处于实际运行状态的脚本
    const bySkel = new Map();
    for (const s of scripts) {
        const sk = `${s.scope}::${normalizeSkeletonName(s.name)}`;
        if (sk.endsWith('::')) continue;
        if (!bySkel.has(sk)) bySkel.set(sk, []);
        bySkel.get(sk).push(s);
    }
    for (const [sk, group] of bySkel) {
        const runningInGroup = group.filter(s => s.actuallyEnabled);
        if (runningInGroup.length >= 2) {
            findings.push({
                id: `th_dup_${sk}`,
                category: '酒馆助手里同时运行了重名脚本',
                severity: 'warn',
                reason: `同一分类下同时开启了多份「${runningInGroup[0].name}」，会重复执行，只留一份开启即可。`,
                thScripts: runningInGroup,
            });
        }
    }

    return { available: true, scripts, findings };
}

/**
 * 原地切换酒馆助手某个脚本的启用/关闭状态
 */
async function setTavernHelperScriptEnabled(scope, scriptId, nextEnabled) {
    const th = getTavernHelper();
    const mutate = (trees) => (Array.isArray(trees) ? trees : []).map((node) => {
        if (node?.type === 'folder') {
            return { ...node, scripts: mutate(node.scripts) };
        }
        if (node?.type === 'script' && String(node.id) === String(scriptId)) {
            return { ...node, enabled: Boolean(nextEnabled) };
        }
        return node;
    });

    if (typeof th?.updateScriptTreesWith === 'function') {
        await th.updateScriptTreesWith(mutate, { type: scope });
        return;
    }
    if (typeof th?.getScriptTrees === 'function' && typeof th?.replaceScriptTrees === 'function') {
        const cur = th.getScriptTrees({ type: scope });
        await th.replaceScriptTrees(mutate(cur), { type: scope });
        return;
    }
    throw new Error('当前酒馆助手版本未开放脚本状态修改接口');
}

export async function scanAllInstalledExtensions({
    thirdPartyOnly = false,
    activeOnly = false,
    includeCapabilities = false,
    includeDeepCodeAudit = false,
    includeFootprint = false,
    preferFreshDiscover = false,
    onProgress = null,
    shouldAbort = null,
} = {}) {
    const ctx = getSTContext();
    const disabledList = Array.isArray(ctx?.extensionSettings?.disabledExtensions)
        ? ctx.extensionSettings.disabledExtensions
        : [];
    const disabledSet = new Set(disabledList);

    onProgress?.(0, 100, '发现已装扩展…');
    const extMod = await safeImport(EXTENSIONS_CORE_MODULE);
    const getMemoryManifest = extMod?.getExtensionManifest || ctx?.getExtensionManifest;
    const hasMemoryList = Array.isArray(extMod?.extensionNames) && extMod.extensionNames.length > 0;

    let discovered = [];
    if (!preferFreshDiscover && hasMemoryList) {
        discovered = extMod.extensionNames
            .filter(name => !uninstalledRawNames.has(String(name || '').trim()))
            .map(name => ({
                name,
                type: extMod.extensionTypes?.[name] || (String(name).startsWith('third-party/') ? 'local' : 'system'),
            }));
    } else {
        try {
            const res = await apiGet('/api/extensions/discover');
            if (Array.isArray(res)) discovered = res;
        } catch (err) {
            if (hasMemoryList) {
                discovered = extMod.extensionNames
                    .filter(name => !uninstalledRawNames.has(String(name || '').trim()))
                    .map(name => ({
                        name,
                        type: extMod.extensionTypes?.[name] || (String(name).startsWith('third-party/') ? 'local' : 'system'),
                    }));
            } else {
                throw new Error(`无法读取扩展列表 (/api/extensions/discover)：${err.message}`);
            }
        }
    }

    const capCacheItems = readExtCapabilityCacheItems();
    const hasHeavyStage = includeDeepCodeAudit || includeFootprint;
    const manifestProgressCap = hasHeavyStage ? 25 : 100;

    const extensions = await runBoundedPool(discovered, async (item) => {
        if (shouldAbort?.()) return null;
        const rawName = String((typeof item === 'string' ? item : item?.name) || '').trim();
        if (!rawName) return null;
        const itemType = item?.type || extMod?.extensionTypes?.[rawName] || (rawName.startsWith('third-party/') ? 'local' : 'system');
        const isThirdParty = Boolean(
            (rawName.startsWith('third-party/') || itemType === 'local' || itemType === 'global')
            && !['system', 'builtin'].includes(itemType),
        );
        if (thirdPartyOnly && !isThirdParty) return null;
        const folderSlug = cleanFolderSlug(rawName);
        const isSelf = isSelfFolder(folderSlug);
        const isDisabled = disabledSet.has(rawName) || disabledSet.has(`third-party/${folderSlug}`);
        if (activeOnly && isDisabled) return null;

        const manifestPath = rawName.split('/').map(encodeURIComponent).join('/');
        let manifest = (typeof getMemoryManifest === 'function' ? getMemoryManifest(rawName) : null)
            || extMod?.manifests?.[rawName]
            || null;
        if (!manifest || typeof manifest !== 'object') {
            try {
                manifest = (await apiGet(`/scripts/extensions/${manifestPath}/manifest.json`, { timeoutMs: 8000 })) || {};
            } catch {
                manifest = {};
            }
        }

        const requires = Array.isArray(manifest?.requires)
            ? manifest.requires.map(r => cleanFolderSlug(r).toLowerCase()).filter(Boolean)
            : [];
        const dependencies = Array.isArray(manifest?.dependencies)
            ? manifest.dependencies.map(d => cleanFolderSlug(d).toLowerCase()).filter(Boolean)
            : [];

        const version = String(manifest?.version || '');
        const jsEntry = String(manifest?.js || '').trim();
        const capSig = buildExtCapabilityCacheSig(rawName, version, jsEntry);
        const cachedCap = Object.hasOwn(capCacheItems, capSig) ? capCacheItems[capSig] : null;

        return {
            rawName,
            manifestPath,
            folderSlug,
            type: itemType,
            isThirdParty,
            isSelf,
            isDisabled,
            displayName: String(manifest?.display_name || folderSlug),
            author: String(manifest?.author || ''),
            version,
            homePage: String(manifest?.homePage || ''),
            jsEntry,
            cssEntry: String(manifest?.css || '').trim(),
            generateInterceptor: String(manifest?.generate_interceptor || '').trim(),
            cleanHook: typeof manifest?.hooks?.clean === 'string' ? manifest.hooks.clean.trim() : '',
            requires,
            dependencies,
            capabilities: Array.isArray(cachedCap?.caps) ? [...cachedCap.caps] : [],
            isSdkPlatform: Boolean(cachedCap?.sdk),
            capabilitiesResolved: Boolean(cachedCap) || !isThirdParty || isSelf || !jsEntry,
            footprint: null,
        };
    }, {
        concurrency: 6,
        shouldAbort,
        onProgress: (done, total) => {
            const pct = total > 0 ? Math.round((done / total) * manifestProgressCap) : manifestProgressCap;
            onProgress?.(pct, 100, `读取扩展清单 (${done}/${total})…`);
        },
    });

    if (shouldAbort?.()) {
        return { extensions: [], findings: [] };
    }

    const validExts = extensions.filter(Boolean);

    // 全量发现（非 activeOnly）时，自动清理 acknowledgedOverlapPlugins 中已被彻底卸载的旧目录名，保持 settings.json 干净
    if (!activeOnly) {
        const installedThirdSlugs = new Set(
            validExts.filter(e => e.isThirdParty && !e.isSelf).map(e => e.folderSlug.toLowerCase()),
        );
        const curAck = getSettings().acknowledgedOverlapPlugins;
        if (Array.isArray(curAck) && curAck.length > 0) {
            const pruned = curAck.filter(s => installedThirdSlugs.has(String(s || '').toLowerCase()));
            if (pruned.length !== curAck.length) {
                getSettings().acknowledgedOverlapPlugins = pruned;
                saveSettings();
            }
        }
    }

    let ownershipMap = null;
    if (includeDeepCodeAudit || includeFootprint) {
        ownershipMap = await scanInstalledPluginStorageOwnership(validExts, {
            concurrency: 4,
            shouldAbort,
            onProgress: (done, total) => {
                const pct = 25 + (total > 0 ? Math.round((done / total) * 65) : 65);
                onProgress?.(pct, 100, `解析源码与功能特征 (${done}/${total})…`);
            },
        });
        if (shouldAbort?.()) return { extensions: validExts, findings: [] };
    } else if (includeCapabilities) {
        // 增量差量特征扫描：仅对本地缓存中尚未记录的新装/刚升级扩展拉取一次源码，已缓存扩展 0 请求跳过
        const uncachedExts = validExts.filter(e => e.isThirdParty && !e.isSelf && !e.capabilitiesResolved);
        if (uncachedExts.length > 0) {
            await runBoundedPool(uncachedExts, async (ext) => {
                if (shouldAbort?.()) return;
                const summary = await analyzeSingleExtensionSourceCached(ext);
                ext.capabilities = [...(summary.capabilities || [])];
                ext.isSdkPlatform = Boolean(summary.isSdkPlatform);
                ext.capabilitiesResolved = true;
            }, { concurrency: 3, shouldAbort });
            if (shouldAbort?.()) return { extensions: validExts, findings: [] };
        }
    }

    const baseReport = analyzePluginConflicts(validExts);

    if (includeFootprint) {
        onProgress?.(92, 100, '汇总资源与存储占用…');
        collectPluginFootprintMetrics(validExts, ownershipMap);
    }
    if (includeDeepCodeAudit) {
        onProgress?.(96, 100, '审计命令与界面交叉…');
        const deepFindings = await runDeepRuntimeAndCodeAudit(validExts, ownershipMap);
        baseReport.findings.push(...deepFindings);
    }

    onProgress?.(100, 100, '插件体检完成');
    return baseReport;
}

function analyzePluginConflicts(extensions) {
    const findings = [];

    // 识别脚本运行引擎/SDK 底座（含 TavernHelper 宿主与被其他启用扩展声明依赖的底层库），豁免底座本体的单点功能重复提醒
    const thHostSlug = (() => {
        try {
            return cleanFolderSlug(getTavernHelper()?.getTavernHelperExtensionId?.() || '').toLowerCase();
        } catch {
            return '';
        }
    })();
    const dependedUponSlugs = new Set();
    for (const ext of extensions) {
        if (ext.isDisabled) continue;
        for (const dep of [...(ext.dependencies || []), ...(ext.requires || [])]) {
            if (dep) dependedUponSlugs.add(String(dep).toLowerCase());
        }
    }
    const isExemptFramework = (ext) => {
        const slugLower = ext.folderSlug.toLowerCase();
        return Boolean(ext.isSdkPlatform)
            || (Boolean(thHostSlug) && slugLower === thHostSlug)
            || dependedUponSlugs.has(slugLower);
    };

    // 1. 与本管家内置功能重叠的已启用第三方插件（按源码行为特征客观汇总，不看插件名）
    const selfOverlapExts = [];
    const selfOverlapLines = [];
    const selfOverlapMap = {};
    for (const ext of extensions) {
        if (!ext.isThirdParty || ext.isSelf || ext.isDisabled || isExemptFramework(ext)) continue;
        const hitIds = getSelfOverlapCapabilityIds(ext.capabilities);
        if (!hitIds.length) continue;
        const labels = formatCapabilityLabels(hitIds);
        selfOverlapExts.push(ext);
        selfOverlapMap[ext.rawName] = labels;
        selfOverlapLines.push(`「${ext.displayName}」相近模块：${labels.join('、')}`);
    }
    if (selfOverlapExts.length > 0) {
        findings.push({
            id: 'self_capability_overlaps',
            isSelfOverlap: true,
            category: '与本管家功能重叠的已启用插件',
            severity: 'warn',
            reason: '以下启用中的插件包含与本管家相近的功能代码。同时开启会多占一份运行加载内存，部分同类拦截操作也可能重复触发；可结合加载体积按需关闭，习惯搭配使用也可保留。',
            extraLines: selfOverlapLines,
            overlapByRawName: selfOverlapMap,
            plugins: selfOverlapExts,
        });
    }

    // 2. 同一个插件重复安装两份（同名骨架或同源 Git 仓库）
    const byDisplaySkel = new Map();
    const byRepoUrl = new Map();
    for (const ext of extensions) {
        if (!ext.isThirdParty) continue;
        const skel = normalizeSkeletonName(ext.displayName);
        if (skel && skel.length >= 2) {
            if (!byDisplaySkel.has(skel)) byDisplaySkel.set(skel, []);
            byDisplaySkel.get(skel).push(ext);
        }
        const repoKey = normalizeRepoKey(ext.homePage);
        if (repoKey && !IGNORED_REPO_KEYS.has(repoKey)) {
            if (!byRepoUrl.has(repoKey)) byRepoUrl.set(repoKey, []);
            byRepoUrl.get(repoKey).push(ext);
        }
    }

    const reportedPairKeys = new Set();
    const addDupGroup = (group) => {
        if (group.length < 2) return;
        const key = group.map(g => g.rawName).sort().join('||');
        if (reportedPairKeys.has(key)) return;
        reportedPairKeys.add(key);
        const plugins = group.filter(g => !g.isSelf);
        if (!plugins.length) return;
        const bothActive = plugins.filter(p => !p.isDisabled).length >= 2;
        const nameLabel = `发现多份同名或同源的「${group[0].displayName}」`;
        findings.push({
            id: `dup_${key}`,
            category: '同一个插件装了两份',
            severity: 'warn',
            reason: bothActive
                ? `${nameLabel}。同时开启会重复运行、多占一份内存，保留一份，关闭或卸载另一份即可。`
                : `${nameLabel}。其中一份已关闭，不用的那份可以卸载，腾出空间。`,
            plugins,
        });
    };

    for (const [, grp] of byDisplaySkel) addDupGroup(grp);
    for (const [, grp] of byRepoUrl) addDupGroup(grp);

    // 3. 多个启用中的第三方插件同时命中同一功能特征（含两个同类导出/清理工具并存，或多个后台 AI 生成工具并存）
    for (const rule of CAPABILITY_RULES) {
        const matched = extensions.filter(ext =>
            ext.isThirdParty
            && !ext.isSelf
            && !ext.isDisabled
            && !isExemptFramework(ext)
            && Array.isArray(ext.capabilities)
            && ext.capabilities.includes(rule.id),
        );
        if (matched.length >= 2) {
            findings.push({
                id: `cap_grp_${rule.id}`,
                category: rule.peerCategory || `多个插件同时包含「${rule.label}」`,
                severity: 'warn',
                reason: rule.peerReason,
                plugins: matched,
            });
        }
    }

    // 4. 多个启用中的第三方扩展都在发消息前加工聊天内容（manifest.generate_interceptor）
    const activeInterceptors = extensions.filter(
        ext => ext.isThirdParty && !ext.isDisabled && Boolean(ext.generateInterceptor),
    );
    if (activeInterceptors.length >= 2) {
        findings.push({
            id: 'code_generate_interceptors',
            category: '多个插件都在发消息前处理内容',
            severity: 'warn',
            reason: '都会在点发送时处理聊天内容（如自动总结、状态栏），酒馆会按顺序执行。只有在出现消息重复或内容互相覆盖时，再逐个关闭来找原因。',
            plugins: activeInterceptors.filter(e => !e.isSelf),
        });
    }

    return { extensions, findings };
}

// ============================================================================
// 代码与运行期交叉检测（斜杠命令覆盖 / 重复 DOM ID / 全局 CSS 越界抢占）
// ============================================================================

/**
 * 超长单文件打包产物（>360KB）采用「头部 120KB + 中部 120KB + 尾部 120KB」三窗口语句边界抽样：
 * 既避免数 MB 第三方框架库拖慢主线程，又覆盖大型打包文件（如 1MB+ bundle）中部与尾部的业务模块。
 */
function sliceJsHeadAndTailWindow(jsCode, maxChars = 360000) {
    if (jsCode.length <= maxChars) return jsCode;
    const part = Math.floor(maxChars / 3);

    let headEnd = jsCode.lastIndexOf('\n', part);
    if (headEnd < part - 4096) headEnd = jsCode.lastIndexOf(';', part);
    if (headEnd < part - 8192) headEnd = part;

    const midCenter = jsCode.length >> 1;
    const midRawStart = Math.max(headEnd, midCenter - (part >> 1));
    let midStart = jsCode.indexOf('\n', midRawStart);
    if (midStart === -1 || midStart > midRawStart + 4096) midStart = jsCode.indexOf(';', midRawStart);
    if (midStart === -1 || midStart > midRawStart + 8192) midStart = midRawStart;
    else midStart += 1;

    const midRawEnd = Math.min(jsCode.length, midStart + part);
    let midEnd = jsCode.lastIndexOf('\n', midRawEnd);
    if (midEnd < midRawEnd - 4096) midEnd = jsCode.lastIndexOf(';', midRawEnd);
    if (midEnd < midRawEnd - 8192 || midEnd <= midStart) midEnd = midRawEnd;

    const tailFrom = Math.max(midEnd, jsCode.length - part);
    let tailStart = jsCode.indexOf('\n', tailFrom);
    if (tailStart === -1 || tailStart > tailFrom + 4096) tailStart = jsCode.indexOf(';', tailFrom);
    if (tailStart === -1 || tailStart > tailFrom + 8192) tailStart = tailFrom;
    else tailStart += 1;

    return [
        jsCode.slice(0, headEnd),
        jsCode.slice(midStart, midEnd),
        jsCode.slice(tailStart),
    ].join('\n/*__STS_WINDOW_SPLIT__*/\n');
}

/**
 * 安全剥离 JS 源码中的块注释与行注释（完整保留字符串与模板字面量中的 `/*` / `//`，杜绝误吞中间代码）
 */
function stripJsCommentsPreserveStrings(jsCode) {
    if (typeof jsCode !== 'string' || !jsCode) return '';
    const capped = sliceJsHeadAndTailWindow(jsCode, 360000);
    return capped.replace(
        /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
        (m, comment) => (comment ? ' ' : m),
    );
}

/**
 * 从已去注释的扩展 JS 源码中静态提取其注册的斜杠命令与别名
 */
function extractSlashCommandsFromJsSource(jsCode, preStripped = false) {
    if (typeof jsCode !== 'string' || !jsCode) return [];
    const stripped = preStripped ? jsCode : stripJsCommentsPreserveStrings(jsCode);

    const cmds = new Set();
    const addCmd = (raw) => {
        const k = String(raw || '').trim().toLowerCase();
        if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(k)) cmds.add(k);
    };

    let m;
    // 1. SlashCommand.fromProps({ name: '...', aliases: ['...'] }) 或 addCommandObject({ name: '...' })
    const objRe = /(?:fromProps|addCommandObject)\s*\(\s*\{([\s\S]{1,650}?)\}/g;
    while ((m = objRe.exec(stripped)) !== null) {
        const block = m[1];
        const nameM = /\bname\s*:\s*['"]([a-zA-Z0-9_-]+)['"]/.exec(block);
        if (!nameM) continue;
        addCmd(nameM[1]);
        const aliasM = /\baliases\s*:\s*\[([^\]]{0,240})\]/.exec(block);
        if (aliasM) {
            for (const am of aliasM[1].matchAll(/['"]([a-zA-Z0-9_-]+)['"]/g)) addCmd(am[1]);
        }
    }

    // 2. 旧版 registerSlashCommand('cmd', fn, ['alias'])
    const regRe = /\bregisterSlashCommand\s*\(\s*['"]([a-zA-Z0-9_-]+)['"](?:[^;\r\n]{0,180}?\[([^\]]{0,180})\])?/g;
    while ((m = regRe.exec(stripped)) !== null) {
        addCmd(m[1]);
        if (m[2]) {
            for (const am of m[2].matchAll(/['"]([a-zA-Z0-9_-]+)['"]/g)) addCmd(am[1]);
        }
    }

    return [...cmds];
}

/**
 * 给定 cmdLower -> Set<folderSlugLower> 映射表，检测多个启用中扩展争抢同一斜杠命令的冲突
 */
function detectSlashCommandConflicts(extensions, commandOwnersMap) {
    if (!commandOwnersMap || !commandOwnersMap.size) return [];
    const activeBySlug = new Map();
    for (const ext of extensions) {
        if (ext.isThirdParty && !ext.isDisabled) {
            activeBySlug.set(ext.folderSlug.toLowerCase(), ext);
        }
    }

    const pairGroups = new Map(); // slugKey -> { exts: Ext[], cmds: string[] }
    for (const [cmd, slugSet] of commandOwnersMap.entries()) {
        const owners = [...slugSet].map(s => activeBySlug.get(String(s).toLowerCase())).filter(Boolean);
        if (owners.length < 2) continue;
        const key = owners.map(o => o.rawName).sort().join('||');
        let grp = pairGroups.get(key);
        if (!grp) {
            grp = { exts: owners, cmds: [] };
            pairGroups.set(key, grp);
        }
        grp.cmds.push(`/${cmd}`);
    }

    const findings = [];
    for (const [key, grp] of pairGroups.entries()) {
        const actionable = grp.exts.filter(e => !e.isSelf);
        if (!actionable.length) continue;
        const names = grp.exts.map(e => e.displayName).join('、');
        findings.push({
            id: `code_slash_${key}`,
            category: '快捷指令重名（/指令）',
            reason: '有插件注册了同名的「/指令」，手动输入该指令时只有后加载的那个生效。如果你不手动输入这个指令，可以忽略。',
            includesSelf: grp.exts.some(e => e.isSelf),
            plugins: actionable,
            extraLines: [`重名指令：${grp.cmds.slice(0, 8).join('、')}（涉及：${names}）`],
        });
    }
    return findings;
}

const EXT_MOUNT_ZONE_SELECTOR = '#extensions_settings, #extensions_settings2, #extensionsMenu, #top-settings-holder, #form_sheld';

/**
 * 检测页面扩展挂载区中的重复按钮/面板编号（仅扫描扩展挂载区，彻底跳过 #chat 千楼消息树以保 0 卡顿）
 */
function auditDomIdCollisions(doc, extensions = []) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const activeThirdParty = extensions.filter(e => e.isThirdParty && !e.isDisabled);
    const byId = new Map();
    const seenNodes = new Set();

    for (const zone of doc.querySelectorAll(EXT_MOUNT_ZONE_SELECTOR)) {
        for (const el of zone.querySelectorAll('[id]')) {
            if (seenNodes.has(el)) continue;
            seenNodes.add(el);
            const id = String(el.id || '').trim();
            if (!id) continue;
            if (typeof el.closest === 'function' && el.closest('template, #templates, [id$="_template"], svg defs')) {
                continue;
            }
            if (!byId.has(id)) byId.set(id, []);
            byId.get(id).push(el);
        }
    }

    const matchedPlugins = new Map();
    const collisionLines = [];
    const slugTokens = activeThirdParty.map(ext => ({
        ext,
        norm: ext.folderSlug.toLowerCase().replace(/[^a-z0-9]/g, ''),
        rawLower: ext.folderSlug.toLowerCase(),
    })).filter(x => x.norm.length >= 3);

    for (const [id, els] of byId.entries()) {
        if (els.length < 2) continue;
        const idNorm = id.toLowerCase().replace(/[^a-z0-9]/g, '');
        const hitExts = [];
        for (const st of slugTokens) {
            if (idNorm.includes(st.norm) || els.some(el => String(el.className || '').toLowerCase().includes(st.rawLower))) {
                hitExts.push(st.ext);
            }
        }
        // 仅报告确实命中已启用第三方扩展特征的重名控件，避免酒馆原生面板内部小控件误报吓到用户
        if (!hitExts.length) continue;

        for (const ext of hitExts) {
            if (!ext.isSelf) matchedPlugins.set(ext.rawName, ext);
        }
        collisionLines.push(`按钮/面板编号「${id}」重复出现了 ${els.length} 次`);
    }

    if (!collisionLines.length) return [];
    return [{
        id: 'runtime_dom_duplicate_ids',
        category: '插件按钮或面板编号重名',
        severity: 'warn',
        reason: '页面存在重名的插件按钮或面板，可能导致点按钮没反应；按钮能正常点开可忽略。',
        plugins: [...matchedPlugins.values()],
        extraLines: collisionLines.slice(0, 8),
    }];
}

const CORE_ST_SELECTOR_LABELS = new Map([
    ['body', '整页背景'],
    ['html', '整页背景'],
    ['#sheld', '聊天主窗口'],
    ['#chat', '聊天消息区'],
    ['#form_sheld', '底部输入区'],
    ['#send_form', '底部输入栏'],
    ['#send_textarea', '打字输入框'],
    ['#leftsendform', '输入栏左侧按钮区'],
    ['#rightsendform', '输入栏右侧发送区'],
    ['.mes', '聊天消息气泡'],
    ['.mes_text', '消息文字排版'],
    ['#top-bar', '顶部菜单栏'],
    ['#top-settings-holder', '顶部设置抽屉'],
    ['#extensionsmenu', '输入框旁魔棒菜单'],
]);
const CRITICAL_LAYOUT_PROP_RE = /^(?:display|position|visibility|opacity|pointer-events|z-index|width|max-width|min-width|height|max-height|overflow|overflow-y|transform|inset|top|bottom|left|right)$/i;

function describeCssTargetPlainly(selLower) {
    if (CORE_ST_SELECTOR_LABELS.has(selLower)) {
        return CORE_ST_SELECTOR_LABELS.get(selLower);
    }
    if (selLower.includes('qr--')) return '快捷回复按钮栏';
    if (selLower.includes('drawer')) return '顶部折叠抽屉';
    if (selLower.includes('popup') || selLower.includes('modal')) return '弹窗外观';
    if (selLower.includes('mes')) return '聊天消息气泡';
    if (selLower.includes('send')) return '底部输入栏';
    return `界面样式 (${selLower.slice(0, 28)})`;
}

/**
 * 检测启用中第三方扩展样式表对酒馆主界面的外观改动与多插件同位置排版交叉（分帧让出主线程，0 卡顿）
 */
async function auditExtensionCssConflicts(styleSheets, extensions = []) {
    if (!styleSheets) return [];
    const yieldIfNeeded = createFrameYielder(10);
    const activeBySlug = new Map();
    for (const ext of extensions) {
        if (ext.isThirdParty && !ext.isDisabled) {
            activeBySlug.set(ext.folderSlug.toLowerCase(), ext);
        }
    }

    const hijackByExt = new Map(); // rawName -> { ext, areas: Set<string> }
    const sharedSelectorProps = new Map(); // `${sel}@@${prop}` -> Map<rawName, ext>

    for (const sheet of Array.from(styleSheets)) {
        const href = String(sheet?.href || '');
        const m = href.match(/\/extensions\/third-party\/([^/?#]+)\//i);
        if (!m?.[1]) continue;
        const slug = safeDecodeURIComponent(m[1]).toLowerCase();
        const ext = activeBySlug.get(slug);
        if (!ext) continue;

        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        if (!rules) continue;

        const slugNorm = slug.replace(/[^a-z0-9]/g, '');
        const ruleArr = Array.from(rules);
        for (let rIdx = 0; rIdx < ruleArr.length; rIdx++) {
            const rule = ruleArr[rIdx];
            if ((rIdx & 127) === 0) await yieldIfNeeded();
            if (!rule?.selectorText || !rule?.style) continue;
            const selectors = String(rule.selectorText).split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
            const props = Array.from(rule.style);
            if (!props.length) continue;

            for (const sel of selectors) {
                const selLower = sel.toLowerCase();
                const selNorm = selLower.replace(/[^a-z0-9]/g, '');
                // 跳过带有插件自身命名空间前缀的安全选择器（如 .sts-xxx 或 #my-plugin-xxx）
                if ((slugNorm.length >= 3 && selNorm.includes(slugNorm)) || /\bsts-/.test(selLower)) continue;

                const coreAreaLabel = CORE_ST_SELECTOR_LABELS.get(selLower);
                for (const prop of props) {
                    const pLower = String(prop || '').toLowerCase();
                    if (!CRITICAL_LAYOUT_PROP_RE.test(pLower)) continue;

                    if (coreAreaLabel && !ext.isSelf) {
                        const prio = typeof rule.style.getPropertyPriority === 'function'
                            ? rule.style.getPropertyPriority(prop)
                            : '';
                        if (prio === 'important') {
                            if (!hijackByExt.has(ext.rawName)) hijackByExt.set(ext.rawName, { ext, areas: new Set() });
                            hijackByExt.get(ext.rawName).areas.add(coreAreaLabel);
                        }
                    }

                    const spKey = `${selLower}@@${pLower}`;
                    if (!sharedSelectorProps.has(spKey)) sharedSelectorProps.set(spKey, new Map());
                    sharedSelectorProps.get(spKey).set(ext.rawName, ext);
                }
            }
        }
        await yieldIfNeeded();
    }

    const findings = [];

    const clashPlugins = new Map();
    const clashAreaMap = new Map(); // areaLabel -> Set<displayName>
    let multiClashIncludesSelf = false;
    for (const [spKey, extMap] of sharedSelectorProps.entries()) {
        if (extMap.size < 2) continue;
        const exts = [...extMap.values()];
        const actionable = exts.filter(e => !e.isSelf);
        if (!actionable.length) continue;
        if (exts.some(e => e.isSelf)) multiClashIncludesSelf = true;
        for (const e of actionable) clashPlugins.set(e.rawName, e);
        const [sel] = spKey.split('@@');
        const area = describeCssTargetPlainly(sel);
        if (!clashAreaMap.has(area)) clashAreaMap.set(area, new Set());
        for (const e of exts) clashAreaMap.get(area).add(e.displayName);
    }
    if (clashAreaMap.size > 0) {
        const clashLines = [...clashAreaMap.entries()]
            .slice(0, 6)
            .map(([area, nameSet]) => `同改位置：${area}（${[...nameSet].join('、')}）`);
        findings.push({
            id: 'runtime_css_multi_clash',
            category: '多个插件同时调整了同一处界面外观',
            reason: '同时修改了同一处界面排版。如果画面错位或按钮被挡住，可以关闭其中一个来找原因。',
            includesSelf: multiClashIncludesSelf,
            plugins: [...clashPlugins.values()],
            extraLines: clashLines,
        });
    }

    if (hijackByExt.size > 0) {
        const plugins = [...hijackByExt.values()].map(x => x.ext);
        const lines = [...hijackByExt.values()]
            .map(x => `${x.ext.displayName}：调整了${[...x.areas].join('、')}`);
        findings.push({
            id: 'runtime_css_core_hijack',
            category: '插件修改了酒馆主界面外观',
            reason: '修改了酒馆主界面大小或位置（常见于顶栏或界面美化插件）。若聊天框错位或点不到按钮，可以关闭它来找原因。',
            plugins,
            extraLines: lines.slice(0, 8),
        });
    }

    return findings;
}

// ============================================================================
// JS 源码静态归属反查与插件前端资源/配置/本地存储负载统计（零源码常驻内存）
// ============================================================================

const IGNORED_EXT_SETTINGS_PROPS = new Set([
    'disabledExtensions', 'apiUrl', 'apiKey', 'autoConnect', 'notifyUpdates',
    'hasOwnProperty', 'toString', 'valueOf', 'constructor', '__proto__', 'prototype',
]);
const IGNORED_LOCALSTORAGE_PROPS = new Set([
    'getItem', 'setItem', 'removeItem', 'clear', 'key', 'length',
    'hasOwnProperty', 'toString', 'valueOf',
]);

/**
 * 从扩展 JS 源码中静态提取其访问的 extension_settings / localStorage / IndexedDB 键名与前缀
 * 支持解析同文件内 `const KEY = '...'` 常量引用，精准识别「目录名 ≠ 配置键名」的插件。
 */
function extractStorageKeysFromJsSource(jsCode, preStripped = false) {
    const empty = {
        settingsKeys: [],
        localStorageKeys: [],
        localStoragePrefixes: [],
        indexedDbNames: [],
        indexedDbPrefixes: [],
    };
    if (typeof jsCode !== 'string' || !jsCode) return empty;

    const stripped = preStripped ? jsCode : stripJsCommentsPreserveStrings(jsCode);

    const constMap = new Map();
    let m;
    const constRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"\r\n]{1,100})['"]/g;
    while ((m = constRe.exec(stripped)) !== null && constMap.size < 180) {
        constMap.set(m[1], m[2].trim());
    }

    const settingsKeys = new Set();
    const lsKeys = new Set();
    const lsPrefixes = new Set();
    const idbNames = new Set();
    const idbPrefixes = new Set();

    const addSettingKey = (k) => {
        const clean = String(k || '').trim();
        if (clean && clean.length <= 80 && !IGNORED_EXT_SETTINGS_PROPS.has(clean)) {
            settingsKeys.add(clean);
        }
    };
    const addLsKey = (k) => {
        const clean = String(k || '').trim();
        if (clean && clean.length <= 120 && !IGNORED_LOCALSTORAGE_PROPS.has(clean)) {
            lsKeys.add(clean);
        }
    };
    const addLsPrefix = (p) => {
        const clean = String(p || '').trim();
        if (clean.length >= 3 && clean.length <= 80) lsPrefixes.add(clean);
    };
    const addIdbName = (n) => {
        const clean = String(n || '').trim();
        if (clean.length >= 2 && clean.length <= 100 && !SYSTEM_PROTECTED_IDB_RE.test(clean)) idbNames.add(clean);
    };

    // 1. extension_settings / extensionSettings
    const extLitRe = /\bextension(?:_s|S)ettings\s*(?:\?\.)?\s*\[\s*['"]([^'"\r\n]{1,80})['"]\s*\]/g;
    while ((m = extLitRe.exec(stripped)) !== null) addSettingKey(m[1]);

    const extIdRe = /\bextension(?:_s|S)ettings\s*(?:\?\.)?\s*\[\s*([A-Za-z_$][\w$]*)\s*\]/g;
    while ((m = extIdRe.exec(stripped)) !== null) {
        if (constMap.has(m[1])) addSettingKey(constMap.get(m[1]));
    }

    const extDotRe = /\bextension(?:_s|S)ettings\s*(?:\?\.)?\s*\.([A-Za-z_$][\w$]*)/g;
    while ((m = extDotRe.exec(stripped)) !== null) addSettingKey(m[1]);

    if (/\bextension(?:_s|S)ettings\b/.test(stripped)) {
        for (const [ident, val] of constMap) {
            if (/^(?:EXTENSION_NAME|EXTENSION_ID|MODULE_NAME|EXT_NAME|EXT_ID|SETTINGS_KEY|PLUGIN_ID|PLUGIN_NAME|extensionName|moduleName|settingsKey)$/.test(ident)) {
                addSettingKey(val);
            }
        }
    }

    // 2. localStorage 精确键与动态前缀
    const lsLitRe = /\blocalStorage\s*(?:\?\.)?\s*\.\s*(?:getItem|setItem|removeItem)\s*\(\s*['"]([^'"\r\n]{1,120})['"]\s*[,)]/g;
    while ((m = lsLitRe.exec(stripped)) !== null) addLsKey(m[1]);

    const lsIdRe = /\blocalStorage\s*(?:\?\.)?\s*\.\s*(?:getItem|setItem|removeItem)\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
    while ((m = lsIdRe.exec(stripped)) !== null) {
        if (constMap.has(m[1])) addLsKey(constMap.get(m[1]));
    }

    const lsConcatLitRe = /\blocalStorage\s*(?:\?\.)?\s*\.\s*(?:getItem|setItem|removeItem)\s*\(\s*['"]([A-Za-z0-9_.:-]{3,80})['"]\s*\+/g;
    while ((m = lsConcatLitRe.exec(stripped)) !== null) addLsPrefix(m[1]);

    const lsConcatIdRe = /\blocalStorage\s*(?:\?\.)?\s*\.\s*(?:getItem|setItem|removeItem)\s*\(\s*([A-Za-z_$][\w$]*)\s*\+/g;
    while ((m = lsConcatIdRe.exec(stripped)) !== null) {
        if (constMap.has(m[1])) addLsPrefix(constMap.get(m[1]));
    }

    const lsTplLitRe = /\blocalStorage\s*(?:\?\.)?\s*\.\s*(?:getItem|setItem|removeItem)\s*\(\s*`([A-Za-z0-9_.:-]{3,80})\$\{/g;
    while ((m = lsTplLitRe.exec(stripped)) !== null) addLsPrefix(m[1]);

    const lsTplIdRe = /\blocalStorage\s*(?:\?\.)?\s*\.\s*(?:getItem|setItem|removeItem)\s*\(\s*`\$\{\s*([A-Za-z_$][\w$]*)\s*\}([A-Za-z0-9_.:-]*)/g;
    while ((m = lsTplIdRe.exec(stripped)) !== null) {
        if (constMap.has(m[1])) addLsPrefix(`${constMap.get(m[1])}${m[2] || ''}`);
    }

    const lsBracketRe = /\blocalStorage\s*\[\s*['"]([^'"\r\n]{2,120})['"]\s*\]/g;
    while ((m = lsBracketRe.exec(stripped)) !== null) addLsKey(m[1]);

    // 3. IndexedDB / localforage / Dexie 数据库名
    const idbLitRe = /\bindexedDB\s*(?:\?\.)?\s*\.\s*open\s*\(\s*['"]([^'"\r\n]{2,100})['"]/g;
    while ((m = idbLitRe.exec(stripped)) !== null) addIdbName(m[1]);

    const idbIdRe = /\bindexedDB\s*(?:\?\.)?\s*\.\s*open\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
    while ((m = idbIdRe.exec(stripped)) !== null) {
        if (constMap.has(m[1])) addIdbName(constMap.get(m[1]));
    }

    const idbTplRe = /\bindexedDB\s*(?:\?\.)?\s*\.\s*open\s*\(\s*`([A-Za-z0-9_.:-]{3,80})\$\{/g;
    while ((m = idbTplRe.exec(stripped)) !== null) idbPrefixes.add(m[1]);

    const lfRe = /\blocalforage\s*\.\s*(?:createInstance|config)\s*\(\s*\{[\s\S]{0,260}?\bname\s*:\s*['"]([^'"\r\n]{2,100})['"]/g;
    while ((m = lfRe.exec(stripped)) !== null) addIdbName(m[1]);

    const dexieLitRe = /\bnew\s+Dexie\s*\(\s*['"]([^'"\r\n]{2,100})['"]/g;
    while ((m = dexieLitRe.exec(stripped)) !== null) addIdbName(m[1]);

    const dexieIdRe = /\bnew\s+Dexie\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
    while ((m = dexieIdRe.exec(stripped)) !== null) {
        if (constMap.has(m[1])) addIdbName(constMap.get(m[1]));
    }

    return {
        settingsKeys: [...settingsKeys],
        localStorageKeys: [...lsKeys],
        localStoragePrefixes: [...lsPrefixes],
        indexedDbNames: [...idbNames],
        indexedDbPrefixes: [...idbPrefixes],
    };
}

/**
 * 解析扩展目录内部的相对模块路径；若 `..` 试图越出当前扩展根目录则返回 null（防止误拉酒馆核心 script.js 等文件）
 */
function resolveExtensionInternalPath(fromFile, relSpec) {
    const baseParts = String(fromFile || '').split('/').filter(Boolean);
    baseParts.pop();
    const relClean = String(relSpec || '').replace(/[?#].*$/, '');
    for (const seg of relClean.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            if (!baseParts.length) return null;
            baseParts.pop();
        } else {
            baseParts.push(seg);
        }
    }
    return baseParts.length ? baseParts.join('/') : null;
}

function collectRelativeJsImports(codeText, fromFile, seenPaths, maxTotal = 14) {
    const out = [];
    if (typeof codeText !== 'string' || !codeText || seenPaths.size >= maxTotal) return out;
    const relRe = /(?:from\s+|import\s*\(\s*)['"](\.[^'"]+\.m?js)['"]/g;
    let m;
    while ((m = relRe.exec(codeText)) !== null && (seenPaths.size + out.length) < maxTotal) {
        const resolved = resolveExtensionInternalPath(fromFile, m[1]);
        if (resolved && !seenPaths.has(resolved) && !out.includes(resolved)) {
            out.push(resolved);
        }
    }
    return out;
}

// 会话级轻量摘要缓存：仅缓存提取出的极小键名与功能标签数组（不保留任何源码字符串），总内存 < 4KB
const extSourceSummaryCache = new Map();

async function analyzeSingleExtensionSourceCached(ext) {
    const cacheKey = buildExtCapabilityCacheSig(ext.rawName, ext.version, ext.jsEntry);
    if (extSourceSummaryCache.has(cacheKey)) {
        return extSourceSummaryCache.get(cacheKey);
    }

    const summary = {
        slashCommands: [],
        settingsKeys: [],
        localStorageKeys: [],
        localStoragePrefixes: [],
        indexedDbNames: [],
        indexedDbPrefixes: [],
        capabilities: [],
        isSdkPlatform: false,
        codeBytes: 0,
    };
    if (!ext.isThirdParty || !ext.jsEntry) {
        return summary;
    }
    if (ext.isSelf) {
        const selfSummary = {
            slashCommands: ['slimmer', 'slim'],
            settingsKeys: [EXTENSION_ID],
            localStorageKeys: [
                'st_slimmer_settings',
                'st_slimmer_theme_url_cache_v1',
                'st_slimmer_url_hash_cache_v2',
                'st_slimmer_asset_baselines_v1',
                'st_slimmer_update_notified_ref_v1',
                'st_slimmer_update_skipped_ref_v1',
                EXT_CAPABILITY_CACHE_LS_KEY,
            ],
            localStoragePrefixes: ['st_slimmer_'],
            indexedDbNames: [SCAN_CACHE_DB_NAME],
            indexedDbPrefixes: ['st_slimmer_'],
            capabilities: [],
            isSdkPlatform: false,
            codeBytes: 0,
        };
        extSourceSummaryCache.set(cacheKey, selfSummary);
        return selfSummary;
    }

    try {
        const entryClean = ext.jsEntry.replace(/^\.?\//, '');
        const baseUrl = `/scripts/extensions/${ext.manifestPath}`;
        let entryCode = '';
        let deterministicEmpty = false;
        try {
            entryCode = await apiGet(`${baseUrl}/${entryClean}`, { rawText: true, timeoutMs: 5000 });
            if (!entryCode) deterministicEmpty = true;
        } catch (err) {
            if (/^HTTP\s+404\b/i.test(String(err?.message || ''))) deterministicEmpty = true;
        }
        if (!entryCode) {
            if (deterministicEmpty) {
                writeExtCapabilityCacheUpdates({ [cacheKey]: { caps: [], sdk: 0 } });
                extSourceSummaryCache.set(cacheKey, summary);
            }
            return summary;
        }

        const maxSubFiles = 14;
        const seenPaths = new Set([entryClean]);
        const fetchedModules = [{ path: entryClean, code: entryCode }];

        // 支持最多两级扩展内部相对模块追踪（如 index.js -> src/app.js -> src/modules/*.js），总文件数上限 14 个
        let frontier = [{ path: entryClean, code: entryCode }];
        for (let depth = 0; depth < 2 && frontier.length > 0 && seenPaths.size < maxSubFiles; depth++) {
            const nextRelPaths = [];
            for (const mod of frontier) {
                const found = collectRelativeJsImports(mod.code, mod.path, seenPaths, maxSubFiles);
                for (const p of found) {
                    seenPaths.add(p);
                    nextRelPaths.push(p);
                }
            }
            if (!nextRelPaths.length) break;
            const nextFrontier = [];
            await runBoundedPool(nextRelPaths, async (relPath) => {
                const sc = await apiGet(`${baseUrl}/${relPath}`, { rawText: true, timeoutMs: 4000 }).catch(() => '');
                if (sc) {
                    const item = { path: relPath, code: sc };
                    fetchedModules.push(item);
                    nextFrontier.push(item);
                }
            }, { concurrency: 3 });
            frontier = nextFrontier;
        }

        const yieldIfNeeded = createFrameYielder(12);
        const cmds = new Set();
        const sKeys = new Set();
        const lsKeys = new Set();
        const lsPfx = new Set();
        const idbNames = new Set();
        const idbPfx = new Set();
        const strippedParts = [];
        let rawIsSdkPlatform = false;
        let totalCodeBytes = 0;

        for (const { code: src } of fetchedModules) {
            totalCodeBytes += byteLength(src);
            if (!rawIsSdkPlatform && detectSdkPlatformFromRawSource(src)) {
                rawIsSdkPlatform = true;
            }
            const strippedSrc = stripJsCommentsPreserveStrings(src);
            strippedParts.push(strippedSrc);
            for (const c of extractSlashCommandsFromJsSource(strippedSrc, true)) cmds.add(c);
            const storage = extractStorageKeysFromJsSource(strippedSrc, true);
            for (const k of storage.settingsKeys) sKeys.add(k);
            for (const k of storage.localStorageKeys) lsKeys.add(k);
            for (const p of storage.localStoragePrefixes) lsPfx.add(p);
            for (const n of storage.indexedDbNames) idbNames.add(n);
            for (const p of storage.indexedDbPrefixes) idbPfx.add(p);
            await yieldIfNeeded();
        }

        const capResult = detectCapabilitiesFromSource(strippedParts.join('\n'), { rawIsSdkPlatform });
        summary.slashCommands = [...cmds];
        summary.settingsKeys = [...sKeys];
        summary.localStorageKeys = [...lsKeys];
        summary.localStoragePrefixes = [...lsPfx];
        summary.indexedDbNames = [...idbNames];
        summary.indexedDbPrefixes = [...idbPfx];
        summary.capabilities = capResult.capabilities;
        summary.isSdkPlatform = capResult.isSdkPlatform;
        summary.codeBytes = totalCodeBytes;

        writeExtCapabilityCacheUpdates({
            [cacheKey]: {
                caps: summary.capabilities,
                sdk: summary.isSdkPlatform ? 1 : 0,
            },
        });

        if (extSourceSummaryCache.size > 160) {
            const oldest = extSourceSummaryCache.keys().next().value;
            extSourceSummaryCache.delete(oldest);
        }
        extSourceSummaryCache.set(cacheKey, summary);
    } catch {}

    return summary;
}

/**
 * 扫描全部已安装第三方扩展（包含当前已关闭的扩展！）的存储键归属与功能特征摘要，
 * 供「插件负载排行」与「深度存储残留瘦身」共享调用，确保已安装但暂时禁用的插件数据绝不被误判为卸载残留。
 */
export async function scanInstalledPluginStorageOwnership(extensions = null, {
    concurrency = 4,
    onProgress = null,
    shouldAbort = null,
} = {}) {
    let list = extensions;
    if (!Array.isArray(list)) {
        const rep = await scanAllInstalledExtensions({ thirdPartyOnly: true, shouldAbort });
        list = rep.extensions;
    }
    const thirdParties = list.filter(e => e.isThirdParty);
    const ownershipMap = new Map();
    await runBoundedPool(thirdParties, async (ext) => {
        if (shouldAbort?.()) return;
        const summary = await analyzeSingleExtensionSourceCached(ext);
        ext.capabilities = [...(summary.capabilities || [])];
        ext.isSdkPlatform = Boolean(summary.isSdkPlatform);
        ext.capabilitiesResolved = true;
        ownershipMap.set(ext.rawName, { ext, ...summary });
    }, { concurrency, shouldAbort, onProgress });
    return ownershipMap;
}

/**
 * 构建插件配置 / localStorage / IndexedDB 统一归属匹配器（供插件负载排行与浏览器缓存残留清理共用）
 */
export function createPluginStorageOwnershipMatcher(extensions, ownershipMap = new Map()) {
    const thirdParties = (Array.isArray(extensions) ? extensions : []).filter(e => e?.isThirdParty);
    const selfExt = thirdParties.find(e => e.isSelf) || { displayName: '酒馆瘦身管家', isSelf: true, isDisabled: false };

    const exactSettingMap = new Map();
    const normSettingMap = new Map();

    const pluginMatchers = thirdParties.map((ext) => {
        const own = ownershipMap?.get(ext.rawName) || {};
        const nkSlug = normPluginKey(ext.folderSlug);
        const nkStripped = normPluginKey(ext.folderSlug.replace(/^(?:sillytavern|st)-/i, ''));
        const nkDisp = normPluginKey(ext.displayName);

        for (const sk of own.settingsKeys || []) {
            if (!CORE_EXTENSION_SETTING_KEYS.has(sk) && !exactSettingMap.has(sk)) {
                exactSettingMap.set(sk, ext);
            }
        }

        const settingCandidates = [
            nkSlug,
            nkStripped,
            nkDisp,
            ...(KNOWN_PLUGIN_KEY_ALIASES[nkSlug] || []).map(normPluginKey),
            ...(KNOWN_PLUGIN_KEY_ALIASES[nkStripped] || []).map(normPluginKey),
            ...(own.settingsKeys || []).map(normPluginKey),
        ].filter(Boolean);
        if (ext.isSelf) settingCandidates.push(normPluginKey(EXTENSION_ID));
        for (const c of settingCandidates) {
            if (!normSettingMap.has(c)) normSettingMap.set(c, ext);
        }

        const tokens = new Set([
            ext.folderSlug.toLowerCase(),
            ext.folderSlug.toLowerCase().replace(/-/g, '_'),
            nkSlug,
            nkStripped,
            nkDisp,
            ...(KNOWN_PLUGIN_KEY_ALIASES[nkSlug] || []).map(s => String(s).toLowerCase()),
            ...(KNOWN_PLUGIN_KEY_ALIASES[nkStripped] || []).map(s => String(s).toLowerCase()),
            ...(own.settingsKeys || []).map(s => String(s).toLowerCase()),
        ].filter(t => t && t.length >= 3));

        return {
            ext,
            exactLsLower: new Set((own.localStorageKeys || []).map(k => k.toLowerCase())),
            lsPrefixesLower: (own.localStoragePrefixes || []).map(p => p.toLowerCase()),
            exactIdbLower: new Set((own.indexedDbNames || []).map(n => n.toLowerCase())),
            idbPrefixesLower: (own.indexedDbPrefixes || []).map(p => p.toLowerCase()),
            tokens: [...tokens],
            normTokens: [...tokens].map(normPluginKey).filter(t => t.length >= 3),
        };
    });

    const matchSettingOwner = (key) => {
        if (!key || CORE_EXTENSION_SETTING_KEYS.has(key)) return null;
        if (exactSettingMap.has(key)) return exactSettingMap.get(key);
        const nk = normPluginKey(key);
        const nkStripped = normPluginKey(String(key).replace(/^(?:sillytavern|st)[-_]/i, ''));
        return normSettingMap.get(nk) || (nkStripped ? normSettingMap.get(nkStripped) : null) || null;
    };

    const matchLsOwner = (key, { includeRuntimeFallback = false } = {}) => {
        const kStr = String(key || '');
        const kLower = kStr.toLowerCase();
        if (kLower.startsWith('st_slimmer_')) return selfExt;
        for (const pm of pluginMatchers) {
            if (pm.exactLsLower.has(kLower)) return pm.ext;
        }
        for (const pm of pluginMatchers) {
            if (pm.lsPrefixesLower.some(p => kLower.startsWith(p))) return pm.ext;
        }
        const kNorm = normPluginKey(kStr);
        for (const pm of pluginMatchers) {
            for (const tk of pm.tokens) {
                if (kLower === tk
                    || kLower.startsWith(`${tk}_`)
                    || kLower.startsWith(`${tk}:`)
                    || kLower.startsWith(`${tk}-`)
                    || kLower.startsWith(`${tk}.`)) {
                    return pm.ext;
                }
            }
            if (kNorm && pm.normTokens.some(nt => nt.length >= 4 && (kNorm === nt || kNorm.startsWith(nt)))) {
                return pm.ext;
            }
        }
        if (includeRuntimeFallback && globalThis.TavernHelper && /^(?:th_|tavernhelper)/i.test(kStr)) {
            return { displayName: '酒馆助手 (TavernHelper)', isDisabled: false };
        }
        return null;
    };

    const matchIdbOwner = (dbName, { includeRuntimeFallback = false } = {}) => {
        const dStr = String(dbName || '');
        const dLower = dStr.toLowerCase();
        if (dLower === SCAN_CACHE_DB_NAME.toLowerCase() || dLower.startsWith('st_slimmer_')) return selfExt;
        const dNorm = normPluginKey(dStr);
        for (const pm of pluginMatchers) {
            if (pm.exactIdbLower.has(dLower)) return pm.ext;
            if (pm.idbPrefixesLower.some(p => dLower.startsWith(p))) return pm.ext;
        }
        for (const pm of pluginMatchers) {
            if (pm.tokens.some(tk => dLower === tk || dLower.startsWith(`${tk}_`) || dLower.startsWith(`${tk}-`))) {
                return pm.ext;
            }
            if (dNorm && pm.normTokens.some(nt => nt.length >= 4 && (dNorm === nt || dNorm.startsWith(nt) || (nt.length >= 6 && dNorm.includes(nt))))) {
                return pm.ext;
            }
        }
        if (includeRuntimeFallback && globalThis.TavernHelper && /^(?:th_|tavernhelper)/i.test(dStr)) {
            return { displayName: '酒馆助手 (TavernHelper)', isDisabled: false };
        }
        return null;
    };

    return { matchSettingOwner, matchLsOwner, matchIdbOwner };
}

/**
 * 零额外网络请求统计每个已装扩展的：
 * 1. 运行期实际加载前端资源体积、文件数与加载耗时 (PerformanceResourceTiming)；
 * 2. settings.json (extension_settings) 配置占用与关联键；
 * 3. localStorage 浏览器本地存储占用与关联键。
 */
function collectPluginFootprintMetrics(extensions, ownershipMap = new Map()) {
    const ctx = getSTContext();
    const extSettings = (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object')
        ? ctx.extensionSettings
        : {};

    // 1. 聚合浏览器 PerformanceResourceTiming 中各插件目录下的静态资源加载明细
    const perfBySlugLower = new Map();
    if (typeof globalThis.performance?.getEntriesByType === 'function') {
        try {
            const entries = globalThis.performance.getEntriesByType('resource') || [];
            for (const entry of entries) {
                const urlStr = String(entry?.name || '');
                const m = urlStr.match(/\/scripts\/extensions\/(?:third-party\/)?([^/?#]+)\/([^?#]*)/i);
                if (!m?.[1]) continue;
                const slugLower = safeDecodeURIComponent(m[1]).toLowerCase();
                let rec = perfBySlugLower.get(slugLower);
                if (!rec) {
                    rec = { bytes: 0, durationMs: 0, files: new Set() };
                    perfBySlugLower.set(slugLower, rec);
                }
                const cleanFile = m[2] || 'entry';
                if (!rec.files.has(cleanFile)) {
                    rec.files.add(cleanFile);
                    const b = Number(entry.decodedBodySize) || Number(entry.encodedBodySize) || Number(entry.transferSize) || 0;
                    rec.bytes += Math.max(0, b);
                    rec.durationMs += Math.max(0, Number(entry.duration) || 0);
                }
            }
        } catch {}
    }

    const { matchSettingOwner, matchLsOwner } = createPluginStorageOwnershipMatcher(extensions, ownershipMap);

    // 2. 构建 extension_settings 键 -> 扩展归属映射
    const settingOwnerByKey = new Map();
    for (const key of Object.keys(extSettings)) {
        const owner = matchSettingOwner(key);
        if (owner) settingOwnerByKey.set(key, owner);
    }

    // 3. 构建 localStorage 键 -> 扩展归属映射
    const lsEntries = [];
    try {
        const ls = globalThis.localStorage;
        if (ls && typeof ls.length === 'number') {
            for (let i = 0; i < ls.length; i++) {
                const k = ls.key(i);
                if (!k) continue;
                const v = ls.getItem(k) ?? '';
                lsEntries.push({ key: k, bytes: byteLength(k) + byteLength(v) });
            }
        }
    } catch {}

    const lsOwnerByKey = new Map();
    for (const { key } of lsEntries) {
        const owner = matchLsOwner(key);
        if (owner) lsOwnerByKey.set(key, owner);
    }

    // 4. 汇总挂载到各扩展对象
    for (const ext of extensions) {
        const slugLower = ext.folderSlug.toLowerCase();
        const perf = perfBySlugLower.get(slugLower);
        const own = ownershipMap?.get(ext.rawName);

        const matchedSettingKeys = [];
        let settingsBytes = 0;
        for (const [k, owner] of settingOwnerByKey.entries()) {
            if (owner === ext) {
                matchedSettingKeys.push(k);
                try { settingsBytes += byteLength(JSON.stringify(extSettings[k])); } catch {}
            }
        }

        const matchedLsKeys = [];
        let localStorageBytes = 0;
        for (const entry of lsEntries) {
            if (lsOwnerByKey.get(entry.key) === ext) {
                matchedLsKeys.push(entry.key);
                localStorageBytes += entry.bytes;
            }
        }

        const resourceBytes = perf?.bytes || 0;
        const resourceCount = perf?.files?.size || 0;
        const durationMs = Math.round(perf?.durationMs || 0);
        const sourceCodeBytes = own?.codeBytes || 0;
        const indexedDbNames = own?.indexedDbNames ? [...own.indexedDbNames] : [];
        const totalDataBytes = settingsBytes + localStorageBytes;
        const effectiveCodeBytes = resourceBytes || sourceCodeBytes;

        ext.footprint = {
            resourceBytes,
            resourceCount,
            durationMs,
            sourceCodeBytes,
            settingsBytes,
            matchedSettingKeys,
            localStorageBytes,
            matchedLsKeys,
            indexedDbNames,
            totalDataBytes,
            totalFootprintBytes: effectiveCodeBytes + totalDataBytes,
        };
    }

    return extensions;
}

async function runDeepRuntimeAndCodeAudit(extensions, precomputedOwnership = null) {
    const out = [];
    const ownershipMap = precomputedOwnership || await scanInstalledPluginStorageOwnership(extensions);

    // 1. 基于缓存的源码提取斜杠命令表（仅比对当前启用中的第三方扩展，零启动期 Error.stack 开销）
    const cmdMap = new Map();
    for (const ext of extensions) {
        if (!ext.isThirdParty || ext.isDisabled) continue;
        const own = ownershipMap.get(ext.rawName);
        const slugLower = ext.folderSlug.toLowerCase();
        for (const cmd of own?.slashCommands || []) {
            if (!cmdMap.has(cmd)) cmdMap.set(cmd, new Set());
            cmdMap.get(cmd).add(slugLower);
        }
    }

    out.push(...detectSlashCommandConflicts(extensions, cmdMap));

    // 2. 页面重复控件编号与界面样式交叉
    if (typeof document !== 'undefined') {
        out.push(...auditDomIdCollisions(document, extensions));
        out.push(...(await auditExtensionCssConflicts(document.styleSheets, extensions)));
    }

    return out;
}

function setExtensionDisabledState(rawName, shouldDisable, isThirdParty = true) {
    const ctx = getSTContext();
    if (!ctx?.extensionSettings) throw new Error('无法读取 extensionSettings');
    if (!Array.isArray(ctx.extensionSettings.disabledExtensions)) {
        ctx.extensionSettings.disabledExtensions = [];
    }
    const arr = ctx.extensionSettings.disabledExtensions;
    const slug = cleanFolderSlug(rawName);
    const canonicalName = isThirdParty && !String(rawName).startsWith('third-party/')
        ? `third-party/${slug}`
        : rawName;
    if (shouldDisable) {
        if (!arr.includes(canonicalName) && !arr.includes(rawName)) {
            arr.push(canonicalName);
        }
    } else {
        const aliases = new Set([rawName, slug, `third-party/${slug}`]);
        for (let i = arr.length - 1; i >= 0; i--) {
            if (aliases.has(arr[i])) arr.splice(i, 1);
        }
    }
    ctx.saveSettingsDebounced?.();
}

/**
 * 立即将设置刷写落盘，防止随后立即执行 location.reload() 时防抖定时器尚未发出保存请求导致禁用失效
 */
async function flushSettingsToDisk() {
    const ctx = getSTContext();
    if (typeof ctx?.saveSettings === 'function') {
        await ctx.saveSettings();
    } else if (typeof ctx?.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
        await new Promise(resolve => setTimeout(resolve, 1100));
    }
}

/**
 * 检查待关闭或卸载的扩展是否被其他仍处于启用状态的扩展声明在 manifest.dependencies 或 manifest.requires 中依赖
 */
function findReverseDependencyWarnings(targetExts, allExtensions) {
    const targetSlugs = new Set(targetExts.map(e => e.folderSlug.toLowerCase()));
    const warnings = [];
    for (const other of allExtensions) {
        if (other.isDisabled || targetSlugs.has(other.folderSlug.toLowerCase())) continue;
        const depSet = new Set([
            ...(Array.isArray(other.dependencies) ? other.dependencies : []),
            ...(Array.isArray(other.requires) ? other.requires : []),
        ]);
        if (!depSet.size) continue;
        for (const t of targetExts) {
            if (depSet.has(t.folderSlug.toLowerCase())) {
                warnings.push(`启用中的「${other.displayName}」依赖「${t.displayName}」`);
            }
        }
    }
    return warnings;
}

/**
 * 卸载插件时按用户勾选，一并执行其官方 hooks.clean 钩子（仅限当前已启用加载的插件，避免动态加载已禁用插件触发顶层副作用）
 * 并清除已识别的 extension_settings / localStorage / 私有 IndexedDB
 */
async function purgeExtensionAssociatedStorage(ext) {
    if (!ext?.isThirdParty || ext.isSelf) return 0;
    let freedBytes = 0;

    const raceWithTimeout = async (promise, ms) => {
        let timer = null;
        try {
            return await Promise.race([
                promise,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('timeout')), ms);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    };

    if (!ext.isDisabled && ext.cleanHook && ext.jsEntry) {
        try {
            const entryClean = ext.jsEntry.replace(/^\.?\//, '');
            const mod = await raceWithTimeout(import(`/scripts/extensions/${ext.manifestPath}/${entryClean}`), 4000);
            if (typeof mod?.[ext.cleanHook] === 'function') {
                await raceWithTimeout(Promise.resolve(mod[ext.cleanHook]()), 4000);
            }
        } catch (err) {
            console.warn(`[${EXTENSION_ID}] 调用 ${ext.displayName} 清理钩子异常:`, err);
        }
    }

    const fp = ext.footprint;
    const ctx = getSTContext();
    const extSettings = ctx?.extensionSettings;
    if (extSettings && typeof extSettings === 'object') {
        for (const sk of fp?.matchedSettingKeys || []) {
            if (!sk || CORE_EXTENSION_SETTING_KEYS.has(sk) || !Object.hasOwn(extSettings, sk)) continue;
            try { freedBytes += byteLength(JSON.stringify(extSettings[sk])); } catch {}
            delete extSettings[sk];
        }
        ctx?.saveSettingsDebounced?.();
    }

    try {
        const ls = globalThis.localStorage;
        if (ls) {
            for (const lk of fp?.matchedLsKeys || []) {
                const prev = ls.getItem(lk);
                if (prev !== null) {
                    freedBytes += byteLength(lk) + byteLength(prev);
                    ls.removeItem(lk);
                }
            }
        }
    } catch {}

    try {
        for (const dbName of fp?.indexedDbNames || []) {
            if (!dbName || SYSTEM_PROTECTED_IDB_RE.test(dbName)) continue;
            await deleteIndexedDbDatabase(dbName);
        }
    } catch {}

    return freedBytes;
}

async function uninstallThirdPartyExtension(ext, { cleanAssociatedData = false } = {}) {
    if (!ext.isThirdParty || ext.isSelf) {
        throw new Error('内置核心扩展或本插件自身不支持直接卸载');
    }
    if (cleanAssociatedData) {
        await purgeExtensionAssociatedStorage(ext);
    }
    await apiPost('/api/extensions/delete', {
        extensionName: ext.folderSlug,
        global: ext.type === 'global',
    });
    uninstalledRawNames.add(ext.rawName);
    uninstalledRawNames.add(`third-party/${ext.folderSlug}`);
    uninstalledRawNames.add(ext.folderSlug);
    try { setExtensionDisabledState(ext.rawName, false); } catch {}
    deleteScanSnapshot('storage_settings_v1').catch(() => {});
    deleteScanSnapshot('storage_browser_v1').catch(() => {});
}

/**
 * 卸载插件确认弹窗（当目标插件存在已识别的 settings.json / localStorage / IndexedDB 关联数据或官方清理钩子时，提供可选连带清理勾选项）
 */
function confirmUninstallModalWithDataOption(toDelete, depWarnings = []) {
    const dataSummary = [];
    let totalDataBytes = 0;
    let hasCleanableData = false;

    for (const ext of toDelete) {
        const fp = ext.footprint;
        const parts = [];
        if (fp?.matchedSettingKeys?.length) {
            parts.push(`settings: ${fp.matchedSettingKeys.join(', ')} (${formatBytes(fp.settingsBytes)})`);
            totalDataBytes += fp.settingsBytes;
            hasCleanableData = true;
        }
        if (fp?.matchedLsKeys?.length) {
            parts.push(`localStorage: ${fp.matchedLsKeys.length} 项 (${formatBytes(fp.localStorageBytes)})`);
            totalDataBytes += fp.localStorageBytes;
            hasCleanableData = true;
        }
        if (fp?.indexedDbNames?.length) {
            parts.push(`IndexedDB: ${fp.indexedDbNames.join(', ')}`);
            hasCleanableData = true;
        }
        if (ext.cleanHook) {
            parts.push(`官方清理钩子: ${ext.cleanHook}()`);
            hasCleanableData = true;
        }
        if (parts.length) {
            dataSummary.push(`${ext.displayName} → ${parts.join(' ｜ ')}`);
        }
    }

    const depBlock = depWarnings.length
        ? `<div class="sts-alert sts-alert-danger" style="margin-top:8px;">依赖提醒：${depWarnings.map(escapeHtml).join('；')}</div>`
        : '';

    if (!hasCleanableData) {
        return confirmModal({
            title: '确认卸载插件',
            messageHtml: `将从磁盘删除以下 <strong>${toDelete.length}</strong> 个扩展：<ul style="margin:6px 0;padding-left:20px;">${toDelete.map(e => `<li>${escapeHtml(e.displayName)}</li>`).join('')}</ul>${depBlock}不确定时建议改选「仅关闭」。`,
            confirmText: '确认卸载',
            danger: true,
        }).then(ok => ({ confirmed: Boolean(ok), cleanData: false }));
    }

    return new Promise((resolve) => {
        let settled = false;
        let cleanData = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };
        const { body, footer, close } = openModal({
            id: 'sts-modal-uninstall-ext-confirm',
            title: '<i class="fa-solid fa-trash-can"></i><span>确认卸载插件</span>',
            size: 'compact',
            onClose: () => finish({ confirmed: false, cleanData: false }),
        });

        const msgDiv = document.createElement('div');
        msgDiv.style.cssText = 'line-height:1.65;font-size:13.5px;';
        msgDiv.innerHTML = `
            将从磁盘删除以下 <strong>${toDelete.length}</strong> 个扩展：
            <ul style="margin:6px 0;padding-left:20px;">${toDelete.map(e => `<li>${escapeHtml(e.displayName)}</li>`).join('')}</ul>
            ${depBlock}
            <div class="sts-card" style="margin-top:10px;">
                <div class="sts-hint" style="margin-bottom:6px;">关联存储${totalDataBytes > 0 ? `（约 <strong>${formatBytes(totalDataBytes)}</strong>）` : ''}：</div>
                <div class="sts-hint" style="margin-bottom:8px;">${dataSummary.map(s => `<div>• <code>${escapeHtml(s)}</code></div>`).join('')}</div>
            </div>
        `;
        const cbRow = createCheckboxRow('同时清理上述关联数据（重装可能需要保留，默认不勾选）', false);
        cbRow.cb.onchange = () => { cleanData = cbRow.cb.checked; };
        msgDiv.querySelector('.sts-card').appendChild(cbRow.lbl);
        body.appendChild(msgDiv);

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = () => { finish({ confirmed: false, cleanData: false }); close(); };

        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'sts-btn sts-btn-danger';
        okBtn.textContent = '确认卸载';
        okBtn.onclick = () => { finish({ confirmed: true, cleanData }); close(); };

        actions.append(cancelBtn, okBtn);
        footer.append(document.createElement('span'), actions);
    });
}

const DOCTOR_SNAPSHOT_KEY = 'plugins_v3';
let cachedDoctorState = null;

function persistPluginDoctorSnapshot() {
    if (!cachedDoctorState?.report) return;
    writeScanSnapshot(DOCTOR_SNAPSHOT_KEY, {
        report: cachedDoctorState.report,
    }).catch(() => {});
}

/**
 * 零网络请求从 IndexedDB 恢复上次插件体检结果，并与酒馆内存中的扩展列表与开关状态实时对齐
 */
async function hydrateAndReconcileDoctorState() {
    if (!cachedDoctorState) {
        const snap = await readScanSnapshot(DOCTOR_SNAPSHOT_KEY);
        if (!snap?.data?.report || !Array.isArray(snap.data.report.extensions)) return false;
        cachedDoctorState = {
            report: snap.data.report,
            thReport: scanTavernHelperScripts(),
        };
    } else {
        cachedDoctorState.thReport = scanTavernHelperScripts();
    }

    const ctx = getSTContext();
    const disabledList = Array.isArray(ctx?.extensionSettings?.disabledExtensions)
        ? ctx.extensionSettings.disabledExtensions
        : [];
    const disabledSet = new Set(disabledList);
    const extMod = await safeImport(EXTENSIONS_CORE_MODULE);
    const liveNames = Array.isArray(extMod?.extensionNames) && extMod.extensionNames.length > 0
        ? new Set(extMod.extensionNames.map(n => String(n || '').trim()).filter(Boolean))
        : null;
    const capCacheItems = readExtCapabilityCacheItems();

    const rpt = cachedDoctorState.report;
    const extByRaw = new Map();
    const nextExts = [];
    let mutated = false;

    for (const ext of (rpt.extensions || [])) {
        if (!ext?.rawName || uninstalledRawNames.has(ext.rawName)) {
            mutated = true;
            continue;
        }
        if (liveNames && !liveNames.has(ext.rawName)) {
            mutated = true;
            continue;
        }
        const nowDisabled = disabledSet.has(ext.rawName) || disabledSet.has(`third-party/${ext.folderSlug}`);
        if (Boolean(ext.isDisabled) !== nowDisabled) {
            ext.isDisabled = nowDisabled;
            mutated = true;
        }
        if (!Array.isArray(ext.capabilities)) {
            const capSig = buildExtCapabilityCacheSig(ext.rawName, ext.version, ext.jsEntry);
            const cachedCap = Object.hasOwn(capCacheItems, capSig) ? capCacheItems[capSig] : null;
            ext.capabilities = Array.isArray(cachedCap?.caps) ? [...cachedCap.caps] : [];
            ext.isSdkPlatform = Boolean(cachedCap?.sdk);
        }
        extByRaw.set(ext.rawName, ext);
        nextExts.push(ext);
    }

    // 若外部新装了快照中没有的第三方扩展，零请求从内存清单与本地能力缓存补入条目
    if (liveNames) {
        const getMemManifest = extMod?.getExtensionManifest || ctx?.getExtensionManifest;
        for (const rawName of liveNames) {
            if (extByRaw.has(rawName) || uninstalledRawNames.has(rawName)) continue;
            const itemType = extMod?.extensionTypes?.[rawName] || (rawName.startsWith('third-party/') ? 'local' : 'system');
            const isThirdParty = Boolean(
                (rawName.startsWith('third-party/') || itemType === 'local' || itemType === 'global')
                && !['system', 'builtin'].includes(itemType),
            );
            const folderSlug = cleanFolderSlug(rawName);
            const mf = (typeof getMemManifest === 'function' ? getMemManifest(rawName) : null)
                || extMod?.manifests?.[rawName]
                || null;
            const version = String(mf?.version || '');
            const jsEntry = String(mf?.js || '').trim();
            const capSig = buildExtCapabilityCacheSig(rawName, version, jsEntry);
            const cachedCap = Object.hasOwn(capCacheItems, capSig) ? capCacheItems[capSig] : null;
            const requires = Array.isArray(mf?.requires)
                ? mf.requires.map(r => cleanFolderSlug(r).toLowerCase()).filter(Boolean)
                : [];
            const dependencies = Array.isArray(mf?.dependencies)
                ? mf.dependencies.map(d => cleanFolderSlug(d).toLowerCase()).filter(Boolean)
                : [];
            const newExt = {
                rawName,
                manifestPath: rawName.split('/').map(encodeURIComponent).join('/'),
                folderSlug,
                type: itemType,
                isThirdParty,
                isSelf: isSelfFolder(folderSlug),
                isDisabled: disabledSet.has(rawName) || disabledSet.has(`third-party/${folderSlug}`),
                displayName: String(mf?.display_name || folderSlug),
                author: String(mf?.author || ''),
                version,
                homePage: String(mf?.homePage || ''),
                jsEntry,
                cssEntry: String(mf?.css || '').trim(),
                generateInterceptor: String(mf?.generate_interceptor || '').trim(),
                cleanHook: typeof mf?.hooks?.clean === 'string' ? mf.hooks.clean.trim() : '',
                requires,
                dependencies,
                capabilities: Array.isArray(cachedCap?.caps) ? [...cachedCap.caps] : [],
                isSdkPlatform: Boolean(cachedCap?.sdk),
                capabilitiesResolved: Boolean(cachedCap) || !isThirdParty || isSelfFolder(folderSlug) || !jsEntry,
                footprint: null,
            };
            extByRaw.set(rawName, newExt);
            nextExts.push(newExt);
            mutated = true;
        }
    }

    rpt.extensions = nextExts;
    // 同步 findings 中的插件引用，剔除已卸载或已关闭不再满足冲突条件的旧项
    const deepFindings = (rpt.findings || []).filter(f => String(f?.id || '').startsWith('code_') && f.id !== 'code_generate_interceptors' || String(f?.id || '').startsWith('runtime_'));
    const freshBase = analyzePluginConflicts(nextExts);
    const syncedDeep = [];
    for (const df of deepFindings) {
        const livePlugins = (df.plugins || []).map(p => extByRaw.get(p.rawName)).filter(p => p && !p.isDisabled);
        if (df.id.startsWith('code_slash_') || df.id === 'runtime_css_multi_clash') {
            const minRequired = df.includesSelf ? 1 : 2;
            if (livePlugins.length < minRequired) continue;
        } else if (livePlugins.length === 0) {
            continue;
        }
        syncedDeep.push({ ...df, plugins: livePlugins });
    }
    rpt.findings = [...freshBase.findings, ...syncedDeep];
    if (mutated) persistPluginDoctorSnapshot();
    return true;
}

/**
 * 原地渲染「插件冲突体检与负载排行」视图（首次扫描后持久化记忆 + 零请求实时对齐 + 手动重扫）
 */
export async function renderPluginDoctorView(body, footer, { forceScan = false } = {}) {
    footer.replaceChildren();
    let activeAbort = null;

    const actionMap = new Map();
    let viewTab = 'findings';
    let sortMode = 'total_desc';
    let filterMode = 'all';
    let busy = false;
    let report = cachedDoctorState?.report || null;
    let thReport = cachedDoctorState?.thReport || { available: false, scripts: [], findings: [] };

    async function rescan(preferFreshDiscover = true, { progress = null, shouldAbort = null } = {}) {
        const nextReport = await scanAllInstalledExtensions({
            includeDeepCodeAudit: true,
            includeFootprint: true,
            preferFreshDiscover,
            shouldAbort,
            onProgress: (done, total, label) => {
                progress?.update(done, total, label);
            },
        });
        if (shouldAbort?.()) return false;
        await hydrateTavernHelperRemoteScriptCapabilities({ shouldAbort });
        if (shouldAbort?.()) return false;
        report = nextReport;
        thReport = scanTavernHelperScripts();
        cachedDoctorState = { report, thReport };
        persistPluginDoctorSnapshot();
        return true;
    }

    function makeFindingCard(category, badgeType, reason, extraLines = []) {
        const card = document.createElement('div');
        card.className = 'sts-card';
        const linesHtml = Array.isArray(extraLines) && extraLines.length > 0
            ? `<div class="sts-hint" style="margin-bottom:8px;">${extraLines.map(l => `<div>• <code>${escapeHtml(l)}</code></div>`).join('')}</div>`
            : '';
        card.innerHTML = `
            <div class="sts-list-title" style="margin-bottom:4px;"><span class="sts-badge sts-badge-${badgeType}">${escapeHtml(category)}</span></div>
            <div class="sts-hint" style="margin-bottom:6px;">${escapeHtml(reason)}</div>
            ${linesHtml}
        `;
        const list = document.createElement('div');
        list.className = 'sts-list';
        card.appendChild(list);
        return { card, list };
    }

    function buildFootprintBadgesHtml(ext) {
        const fp = ext.footprint;
        if (!fp) return '';
        const badges = [];
        if (!ext.isDisabled && fp.resourceCount > 0) {
            const cls = fp.resourceBytes >= 1536 * 1024 ? 'sts-badge-warn' : '';
            badges.push(`<span class="sts-badge ${cls}" title="打开酒馆时该插件加载的代码与文件大小（共 ${fp.resourceCount} 个文件）">运行加载 ${formatBytes(fp.resourceBytes)}</span>`);
        } else if (fp.sourceCodeBytes > 0) {
            badges.push(`<span class="sts-badge" title="该插件代码文件大小${ext.isDisabled ? '（目前已关闭，不占运行内存）' : ''}">代码 ${formatBytes(fp.sourceCodeBytes)}</span>`);
        }
        if (fp.settingsBytes > 0) {
            const cls = fp.settingsBytes >= 300 * 1024 ? 'sts-badge-warn' : '';
            badges.push(`<span class="sts-badge ${cls}" title="保存在酒馆设置里的插件数据：${escapeHtml(fp.matchedSettingKeys.join(', '))}">设置数据 ${formatBytes(fp.settingsBytes)}</span>`);
        }
        if (fp.localStorageBytes > 0) {
            const cls = fp.localStorageBytes >= 300 * 1024 ? 'sts-badge-warn' : '';
            badges.push(`<span class="sts-badge ${cls}" title="保存在浏览器里的插件缓存：${escapeHtml(fp.matchedLsKeys.slice(0, 6).join(', '))}">浏览器缓存 ${formatBytes(fp.localStorageBytes)}</span>`);
        }
        if (fp.indexedDbNames?.length > 0) {
            badges.push(`<span class="sts-badge" title="该插件在浏览器里建立的独立数据库：${escapeHtml(fp.indexedDbNames.join(', '))}">独立数据库×${fp.indexedDbNames.length}</span>`);
        }
        if (ext.cleanHook) {
            badges.push(`<span class="sts-badge sts-badge-good" title="卸载时可调用插件自带的一键清理功能">自带清理</span>`);
        }
        return badges.join('');
    }

    function render() {
        body.replaceChildren();
        footer.replaceChildren();

        const thirdParties = report.extensions.filter(e => e.isThirdParty && !e.isSelf);
        const selfExt = report.extensions.find(e => e.isSelf) || null;
        const totalFindings = report.findings.length + thReport.findings.length;
        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';

        const tabs = document.createElement('div');
        tabs.className = 'sts-tabs';
        const t1 = document.createElement('button');
        t1.type = 'button';
        t1.className = `sts-tab ${viewTab === 'findings' ? 'active' : ''}`;
        t1.textContent = `交叉提醒 (${totalFindings})`;
        const t2 = document.createElement('button');
        t2.type = 'button';
        t2.className = `sts-tab ${viewTab === 'all' ? 'active' : ''}`;
        t2.textContent = `全部插件 (${thirdParties.length})`;
        t1.onclick = () => { viewTab = 'findings'; render(); };
        t2.onclick = () => { viewTab = 'all'; render(); };
        tabs.append(t1, t2);
        const inlineRescanProg = createScanProgressBar();
        stage.append(tabs, inlineRescanProg.el);

        const renderPluginActionRow = (ext) => {
            const row = document.createElement('div');
            row.className = 'sts-list-item';
            const main = document.createElement('div');
            main.className = 'sts-list-main';
            const fpHtml = buildFootprintBadgesHtml(ext);
            main.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(ext.displayName)}</span>
                    ${ext.version ? `<span class="sts-badge">v${escapeHtml(ext.version)}</span>` : ''}
                    ${ext.isDisabled ? `<span class="sts-badge sts-badge-warn">已关闭</span>` : `<span class="sts-badge sts-badge-good">启用中</span>`}
                    ${fpHtml}
                </div>
                <div class="sts-list-sub">${escapeHtml(ext.folderSlug)}${ext.author ? ` ｜ ${escapeHtml(ext.author)}` : ''}</div>
            `;

            const curVal = actionMap.get(ext.rawName) || 'keep';
            const options = [
                {
                    value: 'keep',
                    label: '选择操作',
                    menuLabel: v => (v === 'keep' ? '选择操作' : '取消选择（不处理）'),
                },
            ];
            if (!ext.isDisabled) options.push({ value: 'disable', label: '仅关闭', tone: 'warn' });
            else options.push({ value: 'enable', label: '重新开启', tone: 'good' });
            if (ext.isThirdParty && !ext.isSelf) options.push({ value: 'delete', label: '直接卸载', tone: 'danger' });

            const syncSelectVisual = (sel) => {
                const v = sel.value;
                sel.classList.toggle('is-warn', v === 'disable');
                sel.classList.toggle('is-good', v === 'enable');
                sel.classList.toggle('is-danger', v === 'delete');
            };
            const actSel = createCustomSelect({
                options,
                value: curVal,
                className: 'sts-action-select',
                title: '点击选择对该扩展的操作，选好后点底部「执行操作」生效',
                onChange: (val) => {
                    if (val === 'keep') actionMap.delete(ext.rawName);
                    else actionMap.set(ext.rawName, val);
                    syncSelectVisual(actSel);
                    for (const other of stage.querySelectorAll('[data-raw-name]')) {
                        if (other !== actSel && other.dataset.rawName === ext.rawName) {
                            other.value = val;
                            syncSelectVisual(other);
                        }
                    }
                    updateFooterState();
                },
            });
            actSel.dataset.rawName = ext.rawName;
            syncSelectVisual(actSel);

            row.append(main, actSel);
            return row;
        };

        const renderThScriptRow = (sc) => {
            const row = document.createElement('div');
            row.className = 'sts-list-item';
            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(sc.name)}</span>
                    <span class="sts-badge">${escapeHtml(sc.scopeLabel)}</span>
                    ${sc.enabled ? `<span class="sts-badge sts-badge-good">启用中</span>` : `<span class="sts-badge sts-badge-warn">已关闭</span>`}
                </div>
                <div class="sts-list-sub">${sc.folder ? `文件夹：${escapeHtml(sc.folder)}` : '酒馆助手脚本'}</div>
            `;
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'sts-btn sts-btn-sm';
            toggleBtn.textContent = sc.enabled ? '关闭脚本' : '开启脚本';
            toggleBtn.onclick = async () => {
                if (toggleBtn.disabled) return;
                if (isGenerating()) {
                    notify('warning', '酒馆正在生成回复中，请等待回复完成后再切换脚本开关');
                    return;
                }
                toggleBtn.disabled = true;
                try {
                    await setTavernHelperScriptEnabled(sc.scope, sc.id, !sc.enabled);
                    notify('success', `酒馆助手脚本「${sc.name}」已${!sc.enabled ? '开启' : '关闭'}`);
                    thReport = scanTavernHelperScripts();
                    if (cachedDoctorState) cachedDoctorState.thReport = thReport;
                    if (stage.isConnected) render();
                } catch (err) {
                    toggleBtn.disabled = false;
                    notify('error', err?.message || String(err));
                }
            };
            row.append(main, toggleBtn);
            return row;
        };

        if (viewTab === 'findings') {
            if (!totalFindings) {
                const okCard = document.createElement('div');
                okCard.className = 'sts-card sts-empty';
                okCard.textContent = '未发现重复安装或功能重叠的插件';
                stage.appendChild(okCard);
            } else {
                const calmNotice = document.createElement('div');
                calmNotice.className = 'sts-alert';
                calmNotice.innerHTML = '以下客观列出重复安装、功能相近或共用指令与界面的插件，可结合加载体积按需精简省内存；若习惯搭配共存也可直接保留。调整右侧操作后点底部「执行操作」生效。';
                stage.appendChild(calmNotice);

                for (const f of report.findings) {
                    const { card, list } = makeFindingCard(f.category, 'warn', f.reason, f.extraLines);
                    for (const ext of (f.plugins || [])) list.appendChild(renderPluginActionRow(ext));
                    if (!f.plugins?.length) list.remove();
                    stage.appendChild(card);
                }
                for (const tf of thReport.findings) {
                    const { card, list } = makeFindingCard(tf.category, 'warn', tf.reason, tf.extraLines);
                    for (const sc of tf.thScripts) list.appendChild(renderThScriptRow(sc));
                    stage.appendChild(card);
                }
            }
        } else {
            const allThirdWithSelf = report.extensions.filter(e => e.isThirdParty);
            const activeCnt = thirdParties.filter(e => !e.isDisabled).length;
            const sumResBytes = allThirdWithSelf.reduce((s, e) => s + (!e.isDisabled ? (e.footprint?.resourceBytes || 0) : 0), 0);
            const sumResFiles = allThirdWithSelf.reduce((s, e) => s + (!e.isDisabled ? (e.footprint?.resourceCount || 0) : 0), 0);
            const sumSetBytes = allThirdWithSelf.reduce((s, e) => s + (e.footprint?.settingsBytes || 0), 0);
            const sumLsBytes = allThirdWithSelf.reduce((s, e) => s + (e.footprint?.localStorageBytes || 0), 0);

            const selfFp = selfExt?.footprint;
            const selfNote = selfFp
                ? ` ｜ 本管家：加载 ${formatBytes(selfFp.resourceBytes || selfFp.sourceCodeBytes)} · 设置 ${formatBytes(selfFp.settingsBytes)}`
                : '';

            const summaryCard = document.createElement('div');
            summaryCard.className = 'sts-card';
            const sumHead = document.createElement('div');
            sumHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;';
            const sumTitle = document.createElement('div');
            sumTitle.style.cssText = 'font-size:13px;font-weight:600;';
            sumTitle.innerHTML = `总占用：运行加载 <strong>${formatBytes(sumResBytes)}</strong>（${sumResFiles} 文件） · 设置 <strong>${formatBytes(sumSetBytes)}</strong> · 缓存 <strong>${formatBytes(sumLsBytes)}</strong>`;
            const { btn: fpHelpBtn, panel: fpHelpPanel } = createHelpTipToggle(`
                <ul>
                    <li><b>运行加载</b>：打开酒馆时要加载的插件代码大小，关闭不常用的大插件可以加快启动。</li>
                    <li><b>设置数据、浏览器缓存、独立数据库</b>：插件保存的配置、总结或记忆数据。</li>
                </ul>
            `);
            sumHead.append(sumTitle, fpHelpBtn);
            const sumSub = document.createElement('div');
            sumSub.className = 'sts-hint';
            sumSub.textContent = `启用中 ${activeCnt} / 已关闭 ${thirdParties.length - activeCnt}${selfNote}`;
            summaryCard.append(sumHead, fpHelpPanel, sumSub);
            stage.appendChild(summaryCard);

            const heavyCount = thirdParties.filter(e => (e.footprint?.totalFootprintBytes || 0) >= 100 * 1024).length;
            const toolbar = document.createElement('div');
            toolbar.className = 'sts-row';
            toolbar.style.cssText = 'justify-content:space-between;flex-wrap:wrap;gap:6px;margin-bottom:8px;';

            const filterWrap = document.createElement('div');
            filterWrap.className = 'sts-row';
            filterWrap.style.margin = '0';
            for (const [fVal, fLabel] of [
                ['all', `全部 (${thirdParties.length})`],
                ['active', `启用中 (${activeCnt})`],
                ['disabled', `已关闭 (${thirdParties.length - activeCnt})`],
                ['heavy', `≥100KB (${heavyCount})`],
            ]) {
                const fb = document.createElement('button');
                fb.type = 'button';
                fb.className = `sts-btn sts-btn-sm ${filterMode === fVal ? 'sts-btn-primary' : ''}`;
                fb.textContent = fLabel;
                fb.onclick = () => { filterMode = fVal; render(); };
                filterWrap.appendChild(fb);
            }

            const sortSel = createCustomSelect({
                options: [
                    ['total_desc', '排序：综合占用 ↓'],
                    ['data_desc', '排序：配置+缓存 ↓'],
                    ['resource_desc', '排序：加载资源 ↓'],
                    ['name_asc', '排序：名称 A→Z'],
                ],
                value: sortMode,
                onChange: (val) => { sortMode = val; render(); },
            });

            toolbar.append(filterWrap, sortSel);
            stage.appendChild(toolbar);

            const filtered = thirdParties.filter((e) => {
                if (filterMode === 'active') return !e.isDisabled;
                if (filterMode === 'disabled') return e.isDisabled;
                if (filterMode === 'heavy') return (e.footprint?.totalFootprintBytes || 0) >= 100 * 1024;
                return true;
            });

            filtered.sort((a, b) => {
                const fa = a.footprint || {};
                const fb = b.footprint || {};
                if (sortMode === 'data_desc') return (fb.totalDataBytes || 0) - (fa.totalDataBytes || 0) || (fb.totalFootprintBytes || 0) - (fa.totalFootprintBytes || 0);
                if (sortMode === 'resource_desc') return ((fb.resourceBytes || fb.sourceCodeBytes || 0) - (fa.resourceBytes || fa.sourceCodeBytes || 0));
                if (sortMode === 'name_asc') return a.displayName.localeCompare(b.displayName, 'zh-CN');
                return (fb.totalFootprintBytes || 0) - (fa.totalFootprintBytes || 0);
            });

            const list = document.createElement('div');
            list.className = 'sts-list';
            if (!filtered.length) {
                const empty = document.createElement('div');
                empty.className = 'sts-empty';
                empty.textContent = thirdParties.length ? '当前筛选条件下无匹配扩展。' : '当前没有安装其他第三方扩展。';
                list.appendChild(empty);
            } else {
                for (const ext of filtered) list.appendChild(renderPluginActionRow(ext));
            }
            stage.appendChild(list);
        }
        body.appendChild(stage);

        const statusSpan = document.createElement('span');
        statusSpan.className = 'sts-footer-status';

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const rescanBtn = document.createElement('button');
        rescanBtn.type = 'button';
        rescanBtn.className = 'sts-btn';
        rescanBtn.textContent = '重扫';
        rescanBtn.onclick = async () => {
            if (busy) return;
            busy = true;
            let abortRescan = false;
            activeAbort = () => { abortRescan = true; };
            rescanBtn.disabled = true;
            applyBtn.disabled = true;
            rescanBtn.textContent = '扫描中…';
            inlineRescanProg.show('准备重新扫描…', () => { abortRescan = true; });
            try {
                actionMap.clear();
                await rescan(true, {
                    progress: inlineRescanProg,
                    shouldAbort: () => abortRescan || !stage.isConnected,
                });
            } catch (err) {
                notify('error', err?.message || String(err));
            } finally {
                busy = false;
                activeAbort = null;
                inlineRescanProg.hide();
                if (stage.isConnected) render();
            }
        };

        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'sts-btn sts-btn-primary';

        function updateFooterState() {
            const count = actionMap.size;
            statusSpan.textContent = `已扫 ${report.extensions.length} 个扩展${thReport.available ? ` + ${thReport.scripts.length} 个助手脚本` : ''} · 待执行 ${count} 项`;
            applyBtn.textContent = count > 0 ? `执行操作 (${count})` : '未选择操作';
            applyBtn.disabled = busy || count === 0;
        }

        applyBtn.onclick = async () => {
            if (busy || !actionMap.size) return;
            if (isGenerating()) {
                notify('warning', '酒馆正在生成回复中，为避免中断保存，请等待回复完成后再操作插件');
                return;
            }
            const toDelete = [];
            const toToggle = [];
            for (const [rawName, act] of actionMap.entries()) {
                const ext = report.extensions.find(e => e.rawName === rawName);
                if (!ext) continue;
                if (act === 'delete') toDelete.push(ext);
                else if (act === 'disable' || act === 'enable') toToggle.push({ ext, disable: act === 'disable' });
            }

            const disablingOrDeleting = [
                ...toDelete,
                ...toToggle.filter(t => t.disable).map(t => t.ext),
            ];
            const depWarnings = findReverseDependencyWarnings(disablingOrDeleting, report.extensions);

            busy = true;
            applyBtn.disabled = true;
            rescanBtn.disabled = true;
            try {
                if (depWarnings.length > 0 && toDelete.length === 0) {
                    const proceedDep = await confirmModal({
                        title: '检测到插件依赖',
                        messageHtml: `以下启用中的扩展依赖你要关闭的插件：<ul style="margin:6px 0;padding-left:20px;">${depWarnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>仍要关闭？`,
                        confirmText: '仍要关闭',
                        danger: true,
                    });
                    if (!proceedDep) return;
                }

                let cleanDataOnUninstall = false;
                if (toDelete.length > 0) {
                    const decision = await confirmUninstallModalWithDataOption(toDelete, depWarnings);
                    if (!decision.confirmed) return;
                    cleanDataOnUninstall = decision.cleanData;
                }

                let doneCount = 0;
                for (const { ext, disable } of toToggle) {
                    try {
                        setExtensionDisabledState(ext.rawName, disable, ext.isThirdParty);
                        doneCount++;
                    } catch (err) {
                        notify('error', err?.message || String(err));
                    }
                }
                for (const ext of toDelete) {
                    try {
                        await uninstallThirdPartyExtension(ext, { cleanAssociatedData: cleanDataOnUninstall });
                        doneCount++;
                    } catch (err) {
                        notify('error', `卸载「${ext.displayName}」失败：${err?.message || err}`);
                    }
                }

                if (doneCount > 0) {
                    try { await flushSettingsToDisk(); } catch {}
                }

                actionMap.clear();
                if (!doneCount) {
                    inlineRescanProg.show('正在刷新插件状态…');
                    await rescan(true, { progress: inlineRescanProg, shouldAbort: () => !stage.isConnected });
                    return;
                }
                const reloadNow = await confirmModal({
                    title: '插件操作完成',
                    messageHtml: `已完成 ${doneCount} 项调整${cleanDataOnUninstall ? '，并清理了关联存储' : ''}。刷新网页后才会彻底生效，建议立即刷新。`,
                    confirmText: '立即刷新',
                    cancelText: '稍后刷新',
                });
                if (reloadNow) {
                    location.reload();
                    return;
                }
                inlineRescanProg.show('正在刷新插件状态…');
                await rescan(true, { progress: inlineRescanProg, shouldAbort: () => !stage.isConnected });
            } finally {
                busy = false;
                inlineRescanProg.hide();
                if (stage.isConnected) render();
            }
        };

        updateFooterState();
        actions.append(rescanBtn, applyBtn);
        footer.append(statusSpan, actions);
    }

    if (!forceScan) {
        const hasSnap = await hydrateAndReconcileDoctorState();
        if (!body.isConnected) return () => { activeAbort?.(); };
        if (hasSnap && cachedDoctorState?.report) {
            report = cachedDoctorState.report;
            thReport = cachedDoctorState.thReport;
            render();
            return () => { activeAbort?.(); };
        }
    }

    let domPluginCnt = 0;
    if (typeof document !== 'undefined') {
        domPluginCnt = document.querySelectorAll('#extensions_settings .inline-drawer, #extensions_settings2 .inline-drawer').length;
    }

    const ctrl = renderManualScanStandby(body, {
        summaryHtml: domPluginCnt > 0 ? `<b>${domPluginCnt}</b> 个已装扩展面板` : '',
        buttonText: '开始插件体检',
        buttonIcon: 'fa-stethoscope',
        onStart: async ({ progress, shouldAbort }) => {
            const ok = await rescan(false, { progress, shouldAbort });
            if (ok && body.isConnected) render();
        },
    });
    activeAbort = ctrl.abort;
    if (forceScan) ctrl.trigger();

    return () => { activeAbort?.(); };
}

export async function openPluginDoctorModal() {
    let closed = false;
    let cleanup = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-doctor',
        title: '<i class="fa-solid fa-stethoscope"></i><span>插件体检</span>',
        size: 'wide',
        onClose: () => {
            closed = true;
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderPluginDoctorView(body, footer, { onClose: close });
    if (closed) {
        try { cleanup?.(); } catch {}
    }
    return { close };
}

export async function runStartupPluginSelfCheck() {
    const settings = getSettings();
    if (!settings.startupPluginSelfCheck) return;

    try {
        const report = await scanAllInstalledExtensions({
            thirdPartyOnly: true,
            activeOnly: true,
            includeCapabilities: true,
        });
        const selfFinding = report.findings.find(f => f.isSelfOverlap && Array.isArray(f.plugins) && f.plugins.length > 0);
        if (!selfFinding) return;

        const ackList = Array.isArray(settings.acknowledgedOverlapPlugins) ? settings.acknowledgedOverlapPlugins : [];
        const ackSet = new Set(ackList.map(s => String(s || '').toLowerCase()).filter(Boolean));
        const unacknowledged = selfFinding.plugins.filter(
            p => !p.isDisabled && !ackSet.has(p.folderSlug.toLowerCase()),
        );
        if (!unacknowledged.length) return;

        const itemLinesHtml = unacknowledged.map((ext) => {
            const labels = selfFinding.overlapByRawName?.[ext.rawName]
                || formatCapabilityLabels(getSelfOverlapCapabilityIds(ext.capabilities));
            const capNote = labels.length ? `（${escapeHtml(labels.join('、'))}）` : '';
            return `<li><strong>${escapeHtml(ext.displayName)}</strong>${capNote}</li>`;
        }).join('');

        // 记录本批已展示过提醒的扩展，后续启动不再对同一批保留共存的插件反复弹窗；仅当未来新装其他重叠插件时再提示
        const rememberAcknowledged = () => {
            const cur = Array.isArray(getSettings().acknowledgedOverlapPlugins)
                ? getSettings().acknowledgedOverlapPlugins
                : [];
            const nextSet = new Set(cur.map(s => String(s || '').toLowerCase()).filter(Boolean));
            let changed = false;
            for (const ext of unacknowledged) {
                const slug = ext.folderSlug.toLowerCase();
                if (slug && !nextSet.has(slug)) {
                    nextSet.add(slug);
                    changed = true;
                }
            }
            if (changed) {
                getSettings().acknowledgedOverlapPlugins = [...nextSet];
                saveSettings();
            }
        };

        const openNow = await confirmModal({
            title: '发现功能相近的已启用插件',
            messageHtml: `检测到同时开启了与【酒馆瘦身管家】功能重叠的扩展：<ul style="margin:6px 0;padding-left:20px;">${itemLinesHtml}</ul><span class="sts-hint">同时开启同类插件会额外占用运行内存，部分同类拦截操作也可能重复触发。可前往「插件体检」按需关闭，或选择保留共存（后续不再重复提醒）。</span>`,
            confirmText: '前往插件体检',
            cancelText: '保留共存（不再提醒）',
        });
        rememberAcknowledged();
        if (openNow) await openPluginDoctorModal();
    } catch (err) {
        console.debug('[ST-Slimmer] 启动插件自检跳过:', err?.message || err);
    }
}
