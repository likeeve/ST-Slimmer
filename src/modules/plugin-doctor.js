/**
 * 插件体检、体积排行与源码级存储归属分析中心 v1.4 (Plugin Doctor & Footprint Analyzer)
 * 核心特性：
 * - 零请求优先读取酒馆内存 extensions.js 清单，结合 PerformanceResourceTiming 统计各插件运行期加载体积、文件数与耗时；
 * - 静态解析已装扩展（含已关闭扩展）的 JS 源码（结果按版本签名轻量缓存，不驻留源码字符串），提取存储键归属与通用功能行为特征；
 * - 支持按加载体积 / 存储数据 / 名称排序排行，并在物理卸载扩展时可选连带清理其遗留数据；
 * - 支持联动梳理酒馆助手 (TavernHelper) 全局与预设脚本中的重名与同类功能项。
 */

import { cleanFolderSlug, installedNames, isSelfFolder, isThirdPartyName, uninstalledRawNames } from '../core/plugin-inventory.js';
import { session } from '../core/performance.js';
import { compareRuntime, hintText, retainedData, runtimeHints } from '../core/plugin-insights.js';
import { mountUsage } from './plugin-usage.js';
import { mountDoctorHome } from './doctor-home.js';
import { collectCompatibility, newCompatibility, compatibilityFindings, dependencyFindings } from '../core/plugin-compatibility.js';
import { createCallScope } from '../core/plugin-calls.js';
import { createPluginErrorView } from './plugin-error-view.js';
import { createPluginSampleView } from './plugin-sample-view.js';
import { EXT_CAPABILITY_CACHE_LS_KEY, EXT_CAPABILITY_SCHEMA_VER, buildExtCapabilityCacheSig, readExtCapabilityCacheItems } from '../core/plugin-capability-cache.js';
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
import { normalizeSkeletonName } from '../core/similarity.js';
import {
    confirmModal,
    createCheckboxRow,
    createCustomSelect,
    createFrameYielder,
    createScanProgressBar,
    openModal,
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

export { EXT_CAPABILITY_CACHE_LS_KEY, buildExtCapabilityCacheSig, readExtCapabilityCacheItems };

function writeExtCapabilityCacheUpdates(updates) {
    if (!updates || typeof updates !== 'object' || !Object.keys(updates).length) return;
    try {
        const ls = globalThis.localStorage;
        if (!ls) return;
        const merged = { ...readExtCapabilityCacheItems() };
        if (Object.keys(updates).every(key => Object.hasOwn(merged, key) &&
            JSON.stringify(merged[key]) === JSON.stringify(updates[key]))) return;
        // 同一扩展升级版本后清理旧版本签名键，避免无 manifest 兜底匹配到历史旧条目
        const owner = key => key.slice(0, key.lastIndexOf('@', key.indexOf(':')));
        const changed = new Set(Object.keys(updates).filter(k => !k.startsWith('th_url:')).map(owner));
        for (const oldKey of Object.keys(merged)) {
            if (!oldKey.startsWith('th_url:') && changed.has(owner(oldKey))) delete merged[oldKey];
        }
        for (const upKey of Object.keys(updates)) {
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
 * - withSelf: true 表示本管家已内置同类功能模块，仅作普通提示；
 * - 同一标签被 ≥2 个启用中的第三方插件同时命中时，自动归组提示同类功能并存。
 */
const interceptsImport = src => /\b(?:preventDefault|stopImmediatePropagation)\s*\(/.test(src)
    && /['"]change['"]/.test(src);

const CAPABILITY_RULES = [
    {
        id: 'worldbook_manage',
        label: '世界书批量清理 / 删卡联动',
        withSelf: true,
        intent: /(?:孤立|孤儿|未使用|无主|批量清理|批量删除)的?世界书|世界书(?:清理|查重|去重|批量删除|导入拦截)|删卡联动|(?:orphan(?:ed)?|unused|clean(?:up)?|bulkDelete)[_ -]?(?:worldbooks?|lorebooks?|worldInfo)|(?:\.on|eventOn|eventMakeLast)\s*\(\s*(?:\w+\.)?CHARACTER_DELETED\s*,\s*(?:async\s+)?(?:function\b|\(|\w+\s*=>)|deleteWorldbookOnCharacterDelete/i,
        test: src =>
            /\/api\/worldinfo\/delete\b|\b(?:deleteWorldInfo|deleteWorldbook|deleteLorebook)\s*\(/.test(src)
            || /#world_import_file\b/.test(src) && interceptsImport(src),
    },
    {
        id: 'chat_slim',
        label: '聊天记录裁剪 / 存档清理',
        withSelf: true,
        intent: /(?:清理|裁剪|精简|瘦身|批量删除)(?:聊天记录|聊天存档|旧消息|候选回复|未选回复|存档|消息|swipes)|(?:聊天记录|聊天存档|存档|候选回复|未选回复|swipes)(?:清理|裁剪|精简|瘦身)|(?:prune|trim|slim|clean(?:up)?|(?:bulk|batch)Delete|purge)[_ -]?(?:chats?(?:[_ -]?(?:history|messages|archives))?|swipes|messages|archives)\b|(?:chat|swipe|archive)[_ -]?(?:cleaner|pruner|slimmer|cleanup)/i,
        test: (src, { isThScript }) =>
            /\/api\/chats\/(?:group\/)?delete\b/.test(src)
            || (/\bsaveChat(?:Conditional|Debounced)?\s*\(/.test(src)
                && (/\bchat\s*\.\s*splice\s*\(/.test(src)
                    || /\.(?:swipes|swipe_info)\s*(?:\.\s*splice\s*\(|\.\s*length\s*=(?!=)|=(?!=)\s*\[)/.test(src)))
            || (isThScript && /\bdeleteChatMessages\s*\(/.test(src)),
    },
    {
        id: 'chat_export',
        label: '聊天 / 小说文本导出',
        withSelf: true,
        intent: /导出(?:当前|全部)?(?:聊天|对话|小说)|(?:聊天记录|聊天|对话|小说)(?:文本)?导出|(?:export|download)[_ -]?(?:chat|conversation|novel)(?:[_ -]?(?:history|messages|text|(?:as|to)[_ -]?(?:txt|md|html|epub)))?\b|(?:chat|conversation|novel)[_ -]?export(?:er)?\b/i,
        test: (src) => {
            const readsChat = /\/api\/chats\/(?:group\/)?get\b|\bgetChatMessages\s*\(|\.mes_text\b|\b(?:context|ctx|SillyTavern|getContext\s*\(\s*\))\??\.chat\b/.test(src)
                || (/\bis_user\b/.test(src) && /\.mes\b/.test(src));
            if (!readsChat) return false;
            const hasDownloadTrigger = /\.download\s*=|\bsetAttribute\s*\(\s*['"]download['"]|\bshowSaveFilePicker\s*\(|\b(?:saveAs|download)\s*\(/.test(src);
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
        intent: /批量删除角色|角色卡?(?:清理|查重|去重|批量删除|导入拦截)|(?:(?:bulk|batch)Delete|dedup(?:licate)?|clean(?:up)?)[_ -]?characters/i,
        test: (src, { isThScript = false } = {}) =>
            (/#character_import_file\b/.test(src) && interceptsImport(src)) || /\/api\/characters\/delete\b/.test(src)
            || (isThScript && /\bdeleteCharacter\s*\(/.test(src) && /\bgetCharacterNames\s*\(/.test(src)),
    },
    {
        id: 'preset_manage',
        label: '预设管理 / 导入合并',
        withSelf: true,
        intent: /批量删除预设|预设(?:清理|查重|去重|合并|批量删除|导入拦截)|(?:(?:bulk|batch)Delete|merge|dedup(?:licate)?|clean(?:up)?)[_ -]?presets/i,
        test: (src, { isThScript = false } = {}) =>
            (/#openai_preset_import_file\b/.test(src) && interceptsImport(src)) || /\/api\/presets\/delete\b/.test(src)
            || /\bgetPresetManager\s*\([^)]{0,60}\)[\s\S]{0,160}?\.\s*deletePreset\s*\(/.test(src)
            || (isThScript && /\bdeletePreset\s*\(/.test(src) && /\bgetPresetNames\s*\(/.test(src)),
    },
    {
        id: 'regex_manage',
        label: '正则批量清理 / 查重',
        withSelf: true,
        intent: /批量删除正则|正则(?:脚本)?(?:清理|查重|去重|批量删除|导入拦截)|(?:(?:bulk|batch)Delete|dedup(?:licate)?|clean(?:up)?)[_ -]?regex/i,
        test: (src, { isThScript = false } = {}) =>
            (/#import_regex\b/.test(src) && interceptsImport(src))
            || (/extension(?:_s|S)ettings\s*(?:\?\.)?(?:\.\s*regex|\[\s*['"]regex['"]\s*\])\s*(?:\.\s*splice\s*\(|=\s*[^;\r\n]{1,140}?\.filter\s*\()/.test(src)
                && /\bregex_scripts\b/.test(src)
                && /(?:查重|去重|重复|批量删除|duplicate|dedup|(?:bulk|batch)Delete)/i.test(src))
            || (isThScript
                && /\bgetTavernRegexes\s*\(/.test(src)
                && /\breplaceTavernRegexes\s*\(/.test(src)
                && /(?:查重|去重|批量删除|duplicate|dedup|(?:bulk|batch)Delete)/i.test(src)),
    },
    {
        id: 'theme_manage',
        label: '美化主题清理 / 导入合并',
        withSelf: true,
        intent: /批量删除主题|主题(?:清理|查重|去重|合并|批量删除|导入拦截)|(?:(?:bulk|batch)Delete|merge|dedup(?:licate)?|clean(?:up)?)[_ -]?themes/i,
        test: (src, { isThScript = false } = {}) =>
            (/#ui_preset_import_file\b|#theme_import_file\b/.test(src) && interceptsImport(src)) || /\/api\/themes\/delete\b/.test(src)
            || /\bpower_user\.themes\s*(?:\.\s*splice\s*\(|=\s*[^;\r\n]{1,140}?\.filter\s*\()/.test(src)
            || (isThScript && /\bpower_user\.themes\b/.test(src) && /\bcustom_css\b/.test(src) && /\b(?:url|Image|fetch)\s*\(/.test(src)),
    },
    {
        id: 'storage_clean',
        label: '缓存与孤立文件清理',
        withSelf: true,
        intent: /(?:孤立|孤儿|无主|未使用|闲置)(?:文件|背景|图片)|(?:缓存|背景|孤立文件)清理|清理缓存|(?:orphan(?:ed)?|unused)[_ -]?(?:files|backgrounds|images)|(?:clear|clean(?:up)?)[_ -]?cache/i,
        test: (src) =>
            /\/api\/data-maid\/delete\b/.test(src)
            || (/\/api\/backgrounds\/delete\b/.test(src) && /\/api\/backgrounds\/all\b/.test(src)),
    },
    {
        id: 'persona_generation',
        label: '用户人设生成或润色',
        withSelf: false,
        // 同一源码窗口内同时要求用户人设编辑意图、生成调用和描述写回。
        test: src =>
            /(?:user|用户)\s*人设(?:生成|润色|工坊)|(?:生成|润色)\s*(?:user|用户)\s*人设|(?:generate|refine|rewrite)UserPersona\b/i.test(src)
            && /\bawait\s+(?:[\w$]+\.)*(?:generateRaw|generateQuietPrompt|(?:run|execute|request|perform|start)[\w$]*Generation|(?:generate|refine|rewrite)UserPersona)\s*\(/i.test(src)
            && (/#persona_description['"]\s*\)\s*\.val\(\s*[^)\s]/.test(src)
                || /(?:const|let|var)\s+([\w$]+)\s*=\s*\$\(['"]#persona_description['"]\s*\)[\s\S]{0,240}?\1\.val\(\s*[^)\s]/.test(src)
                || /\b(?:update|create|save|set)\w*Persona\w*\s*\([^;]{0,180}?\bdescription\s*:/i.test(src)
                || /\bpersona_descriptions\s*\[[^\]]{1,100}\]\s*\.description\s*=(?!=)/.test(src)),
    },
    {
        id: 'bg_ai_generation',
        label: '后台自动 AI 生成',
        withSelf: false,
        peerCategory: '多个插件可能使用后台 AI 生成',
        peerReason: '源码中同时出现聊天事件和生成接口，无法据此判断是否实际发起额外请求。',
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

// 保留短片段的就近匹配。跨越距离或模块时，必须能沿调用关系找到操作。
function matchesCapability(rule, scope, options) {
    const source = scope.source;
    if (!rule.withSelf) return rule.test(source, options);
    if (rule.id === 'worldbook_manage') {
        for (const m of source.matchAll(/(?:\.on|\beventOn|\beventMakeLast)\s*\(\s*(?:\w+\.)?CHARACTER_DELETED\s*,\s*([\w$]+)\s*[,)]/g)) {
            if (rule.test(scope.linkedText(m.index, m[1]), options)) return true;
        }
    }
    const intent = new RegExp(rule.intent, 'gi');
    const radius = 800;
    let attempts = 0;
    for (const match of source.matchAll(intent)) {
        const nearby = source.slice(Math.max(0, match.index - radius), match.index + match[0].length + radius);
        // 邻近但独立的具名函数可能处理完全不同的业务。
        if (!/\bfunction\s+[\w$]+\s*\(|\b(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s+)?(?:\([^()]*\)|[\w$]+)\s*=>/.test(nearby)
            && rule.test(nearby, options)) return true;
        if (++attempts <= 24 && rule.test(scope.linkedText(match.index), options)) return true;
    }
    return false;
}

function detectInScopes(scopes, options) {
    const capabilities = [];
    for (const rule of CAPABILITY_RULES) {
        if (scopes.some(scope => matchesCapability(rule, scope, options))) capabilities.push(rule.id);
    }
    return capabilities;
}

export function detectCapabilitiesFromSource(strippedCode, { isThScript = false, rawIsSdkPlatform = false } = {}) {
    if (typeof strippedCode !== 'string' || !strippedCode) {
        return { capabilities: [], isSdkPlatform: Boolean(rawIsSdkPlatform) };
    }
    const scopes = strippedCode.split(SOURCE_WINDOW_BREAK).map(part => createCallScope(part));
    const capabilities = detectInScopes(scopes, { isThScript });
    const isSdkPlatform = Boolean(rawIsSdkPlatform) || (!isThScript && detectSdkPlatformFromRawSource(strippedCode));
    return { capabilities, isSdkPlatform };
}

// 仅复用体检已获取的模块，禁止通过同名函数猜测文件间的关系。
export async function detectModuleCapabilities(modules, yieldIfNeeded = createFrameYielder(12)) {
    const scopes = new Map();
    for (const { path, source } of modules) {
        const loadModule = spec => {
            const targets = scopes.get(resolveExtensionInternalPath(path, spec));
            return targets?.length === 1 ? targets[0] : null;
        };
        scopes.set(path, source.split(SOURCE_WINDOW_BREAK).map(part => createCallScope(part, loadModule)));
    }
    const found = new Set();
    for (const parts of scopes.values()) {
        for (const part of parts) {
            for (const rule of CAPABILITY_RULES) {
                if (!found.has(rule.id) && matchesCapability(rule, part, { isThScript: false })) found.add(rule.id);
            }
            await yieldIfNeeded();
        }
    }
    return CAPABILITY_RULES.filter(rule => found.has(rule.id)).map(rule => rule.id);
}

// 分组只需要插件名、开关与依赖，不执行源码分析、页面检查或体积统计。
async function groupEntries(memoryOnly = false) {
    const mod = await safeImport(EXTENSIONS_CORE_MODULE);
    const ctx = getSTContext();
    const manifestFor = mod?.getExtensionManifest || ctx?.getExtensionManifest;
    if (!mod?.extensionNames?.length || typeof manifestFor !== 'function') {
        return memoryOnly ? [] : (await scanAllInstalledExtensions()).extensions;
    }
    const disabled = new Set(ctx?.extensionSettings?.disabledExtensions || []);
    return mod.extensionNames.filter(name => !uninstalledRawNames.has(name)).map(rawName => {
        const folder = cleanFolderSlug(rawName);
        const manifest = manifestFor(rawName);
        return {
            rawName, isSelf: isSelfFolder(folder), displayName: String(manifest?.display_name || folder),
            isThirdParty: rawName.startsWith('third-party/') && !['system', 'builtin'].includes(mod.extensionTypes?.[rawName]),
            isDisabled: disabled.has(rawName), manifestMissing: !manifest,
            dependencies: Array.isArray(manifest?.dependencies) ? manifest.dependencies : [],
        };
    });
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
async function loadHelperCapabilities(pending, shouldAbort) {
    if (!pending.size || typeof globalThis.fetch !== 'function') return;
    const cacheUpdates = {};
    await runBoundedPool([...pending.keys()], async (url) => {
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
            if (!text || shouldAbort?.()) return;
            const stripped = stripJsCommentsPreserveStrings(text);
            const { capabilities } = detectCapabilitiesFromSource(stripped, { isThScript: true });
            for (const target of pending.get(url)) {
                for (const id of capabilities) if (!target.includes(id)) target.push(id);
            }
            cacheUpdates[`th_url:${url}`] = { caps: capabilities, sdk: 0 };
        } catch {} finally {
            clearTimeout(timer);
        }
    }, { concurrency: 3, shouldAbort });

    if (!shouldAbort?.()) writeExtCapabilityCacheUpdates(cacheUpdates);
}

/**
 * 若用户安装了酒馆助手 (TavernHelper)，严格按其真实三层生效逻辑（分类总开关 && 文件夹开关 && 脚本开关）
 * 扫描实际运行中的脚本行为与重名项；未导入或未启用的内置库示例绝不计入重叠。
 */
async function readHelperScripts(pending, prior, shouldAbort) {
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

    let capCache;
    const known = new Map(prior.map(sc => [sc.scope + ':' + sc.id, sc.capabilities]));
    const scripts = [];

    const yieldIfNeeded = pending && createFrameYielder(8);
    const walk = async (nodes, scope, scopeLabel, containerEnabled, folder = '', folderEnabled = true) => {
        if (!Array.isArray(nodes)) return;
        for (const node of nodes) {
            if (shouldAbort?.()) return;
            if (node?.type === 'folder') {
                const subFolderOn = folderEnabled && (node.enabled !== false);
                await walk(node.scripts, scope, scopeLabel, containerEnabled, node.name || '', subFolderOn);
            } else if (node?.type === 'script' && node.id) {
                const scriptToggleOn = Boolean(node.enabled);
                const actuallyEnabled = Boolean(containerEnabled && folderEnabled && scriptToggleOn);
                let capabilities = known.get(scope + ':' + node.id) || [];
                // 仅对当前真正载入运行中的全局/预设脚本提取能力（不打扰未生效脚本与角色卡内嵌玩法脚本，不驻留源码字符串）
                if (pending && actuallyEnabled && (scope === 'global' || scope === 'preset')) {
                    const rawCode = typeof node.content === 'string'
                        ? node.content
                        : (typeof node.script === 'string' ? node.script : (typeof node.code === 'string' ? node.code : ''));
                    if (rawCode) {
                        const stripped = stripJsCommentsPreserveStrings(rawCode);
                        capabilities = detectCapabilitiesFromSource(stripped, { isThScript: true }).capabilities;
                        for (const url of extractRemoteModuleUrlsFromThScript(rawCode)) {
                            capCache ??= readExtCapabilityCacheItems();
                            const cachedRemote = capCache[`th_url:${url}`];
                            if (Array.isArray(cachedRemote?.caps)) {
                                for (const c of cachedRemote.caps) if (!capabilities.includes(c)) capabilities.push(c);
                            } else {
                                if (!pending.has(url) && pending.size < 8) pending.set(url, []);
                                pending.get(url)?.push(capabilities);
                            }
                        }
                        await yieldIfNeeded();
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
        if (shouldAbort?.()) break;
        try {
            await walk(th.getScriptTrees({ type: scope }), scope, label, containerOn);
        } catch {}
    }

    return { available: true, scripts };
}

// 全局、预设、角色各读取一次。等待远程模块时只保留脚本摘要。
async function scanTavernHelperScripts({ analyze = false, shouldAbort, prior = [] } = {}) {
    const pending = analyze ? new Map() : null;
    const { available, scripts } = await readHelperScripts(pending, prior, shouldAbort);
    if (shouldAbort?.()) return null;
    if (!available) return { available, scripts, findings: [] };
    if (pending?.size) await loadHelperCapabilities(pending, shouldAbort);
    if (shouldAbort?.()) return null;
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
            category: '酒馆助手里有可能与管家功能相近的脚本',
            severity: 'info',
            reason: '以下已启用脚本的源码中有相近功能的线索。请核对实际用途，功能互补时可保留共存。',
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
                category: `酒馆助手里多个脚本可能提供「${rule.label}」功能`,
                severity: 'info',
                reason: rule.peerReason || '源码中检测到相近操作，具体用途可能不同。请核对功能和启用状态后再决定是否调整。',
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
                reason: `同一分类下同时开启了多份「${runningInGroup[0].name}」，请核对脚本内容是否相同。`,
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

    const hasHeavyStage = includeDeepCodeAudit || includeFootprint;
    const capCacheItems = hasHeavyStage ? {} : readExtCapabilityCacheItems();
    const manifestProgressCap = hasHeavyStage ? 25 : 100;

    const extensions = await runBoundedPool(discovered, async (item) => {
        if (shouldAbort?.()) return null;
        const rawName = String((typeof item === 'string' ? item : item?.name) || '').trim();
        if (!rawName) return null;
        const itemType = item?.type || extMod?.extensionTypes?.[rawName] || (rawName.startsWith('third-party/') ? 'local' : 'system');
        const isThirdParty = isThirdPartyName(rawName, itemType);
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
            ? manifest.requires.filter(name => typeof name === 'string' && name.length > 0)
            : [];
        const dependencies = Array.isArray(manifest?.dependencies)
            ? manifest.dependencies.filter(name => typeof name === 'string' && name.length > 0)
            : [];

        const version = String(manifest?.version || '');
        const jsEntry = String(manifest?.js || '').trim();
        const capSig = buildExtCapabilityCacheSig(rawName, version, jsEntry);
        const cachedCap = Object.hasOwn(capCacheItems, capSig) ? capCacheItems[capSig] : null;

        return {
            rawName,
            manifestPath,
            manifestMissing: !Object.keys(manifest).length,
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

    const unique = new Map();
    for (const ext of extensions) if (ext && !uninstalledRawNames.has(ext.rawName)) unique.set(ext.rawName, ext);
    const validExts = [...unique.values()];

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
    }

    const baseReport = analyzePluginConflicts(validExts);

    if (includeFootprint) {
        onProgress?.(92, 100, '汇总资源与存储占用…');
        await collectPluginFootprintMetrics(validExts, ownershipMap, shouldAbort);
        if (shouldAbort?.()) return { extensions: validExts, findings: [] };
    }
    if (includeDeepCodeAudit) {
        onProgress?.(96, 100, '核对插件依赖、快捷键和界面…');
        const deepFindings = await runDeepRuntimeAndCodeAudit(validExts, ownershipMap, shouldAbort);
        if (shouldAbort?.()) return { extensions: validExts, findings: [] };
        baseReport.unreadSources = validExts.filter(e => e.isThirdParty && !e.isSelf && !e.isDisabled &&
            e.jsEntry && !ownershipMap.get(e.rawName)?.codeBytes).length;
        if (!thirdPartyOnly && !activeOnly) baseReport.findings.unshift(...dependencyFindings(validExts, extMod?.modules));
        baseReport.findings.push(...deepFindings);
    }

    onProgress?.(100, 100, '插件体检完成');
    return baseReport;
}

export function analyzePluginConflicts(extensions) {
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
        for (const dep of ext.dependencies || []) {
            if (dep) dependedUponSlugs.add(cleanFolderSlug(dep).toLowerCase());
        }
    }
    const isExemptFramework = (ext) => {
        const slugLower = ext.folderSlug.toLowerCase();
        return Boolean(ext.isSdkPlatform)
            || (Boolean(thHostSlug) && slugLower === thHostSlug)
            || dependedUponSlugs.has(slugLower);
    };

    // 功能相近是静态信息，关闭的插件也可查看。后面的并用检查仍只针对启用项。
    const selfOverlapExts = [];
    const selfOverlapLines = [];
    for (const ext of extensions) {
        if (!ext.isThirdParty || ext.isSelf || isExemptFramework(ext)) continue;
        const hitIds = getSelfOverlapCapabilityIds(ext.capabilities);
        if (!hitIds.length) continue;
        const labels = formatCapabilityLabels(hitIds);
        selfOverlapExts.push(ext);
        selfOverlapLines.push(`「${ext.displayName}」相近模块：${labels.join('、')}`);
    }
    if (selfOverlapExts.length > 0) {
        findings.push({
            id: 'self_capability_overlaps',
            category: '可能与管家功能相近的插件',
            severity: 'info',
            reason: '这里也列出已关闭的插件，方便对照功能。已关闭的插件不计入同时启用的检查。',
            extraLines: selfOverlapLines,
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
        const nameLabel = `发现多份同名或同源的「${group[0].displayName}」`;
        findings.push({
            id: `dup_${key}`,
            category: '可能重复安装的插件',
            severity: 'warn',
            reason: `${nameLabel}。请核对插件来源和版本，确认是否重复安装。`,
            plugins,
        });
    };

    for (const [, grp] of byDisplaySkel) addDupGroup(grp);
    for (const [, grp] of byRepoUrl) addDupGroup(grp);

    // 3. 分开列出已安装的功能对照和同时启用的同类插件。
    for (const rule of CAPABILITY_RULES) {
        const installed = extensions.filter(ext =>
            ext.isThirdParty
            && !ext.isSelf
            && !isExemptFramework(ext)
            && Array.isArray(ext.capabilities)
            && ext.capabilities.includes(rule.id),
        );
        const matched = installed.filter(ext => !ext.isDisabled);
        // 管家自身的同类功能已在上面列出。静态对照不进入并用排查分组。
        if (!rule.withSelf && installed.length >= 2 && matched.length < installed.length) {
            findings.push({
                id: `installed_cap_${rule.id}`,
                category: `已安装的相近功能 · ${rule.label}`,
                severity: 'info',
                reason: `已启用 ${matched.length} 个，已关闭 ${installed.length - matched.length} 个。仅按源码对照，已关闭项不参与并用检查。`,
                plugins: installed,
            });
        }
        if (matched.length >= 2) {
            findings.push({
                id: `cap_grp_${rule.id}`,
                category: '同时启用 · ' + (rule.peerCategory || `多个插件可能提供「${rule.label}」`),
                severity: 'info',
                reason: rule.peerReason || '源码中检测到相近操作，具体用途可能不同。请核对功能和启用状态后再决定是否调整。',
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
const SOURCE_WINDOW_BREAK = '\n/*__STS_WINDOW_SPLIT__*/\n';
function sliceJsHeadAndTailWindow(jsCode, maxChars = 360000) {
    if (jsCode.length <= maxChars) return [jsCode];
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
    ];
}

/**
 * 安全剥离 JS 源码中的块注释与行注释（完整保留字符串与模板字面量中的 `/*` / `//`，杜绝误吞中间代码）
 */
function stripJsCommentsPreserveStrings(jsCode) {
    if (typeof jsCode !== 'string' || !jsCode) return '';
    return sliceJsHeadAndTailWindow(jsCode).map(part => part.replace(
        /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
        (m, comment) => (comment ? ' ' : m),
    )).join(SOURCE_WINDOW_BREAK);
}

const EXT_MOUNT_ZONE_SELECTOR = '#extensions_settings, #extensions_settings2, #extensionsMenu, #top-settings-holder, #form_sheld';

/**
 * 检测页面扩展挂载区中的重复按钮/面板编号（仅扫描扩展挂载区，彻底跳过 #chat 千楼消息树以保 0 卡顿）
 */
export function auditDomIdCollisions(doc, extensions = []) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const activeThirdParty = extensions.filter(e => e.isThirdParty && !e.isDisabled);
    const byId = new Map();
    const seenNodes = new Set();

    for (const zone of doc.querySelectorAll(EXT_MOUNT_ZONE_SELECTOR)) {
        if (zone.parentElement?.closest(EXT_MOUNT_ZONE_SELECTOR)) continue;
        for (const el of zone.querySelectorAll('[id]')) {
            if (seenNodes.has(el)) continue;
            seenNodes.add(el);
            const id = String(el.id || '').trim();
            if (!id) continue;
            if (typeof el.closest === 'function' && el.closest('#chat, template, #templates, [id$="_template"], svg defs')) {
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
        norm: ext.folderSlug.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''),
        rawLower: ext.folderSlug.toLowerCase(),
    })).filter(x => x.norm.length >= 3);

    for (const [id, els] of byId.entries()) {
        if (els.length < 2) continue;
        const parts = id.toLowerCase().split(/[^\p{L}\p{N}]+/u);
        const prefixes = new Set();
        let prefix = '';
        for (const part of parts) {
            prefix += part;
            if (prefix.length > 128) break;
            prefixes.add(prefix);
        }
        const classes = new Set();
        for (const el of els) {
            for (const name of String(el.className || '').toLowerCase().split(/\s+/)) {
                if (name) classes.add(name);
            }
        }
        const hitExts = [];
        for (const st of slugTokens) {
            if (prefixes.has(st.norm) || classes.has(st.rawLower)) {
                hitExts.push(st.ext);
                continue;
            }
            for (const name of classes) {
                if (name.startsWith(st.rawLower + '-')) {
                    hitExts.push(st.ext);
                    break;
                }
            }
        }
        // 仅报告确实命中已启用第三方扩展特征的重名控件，避免酒馆原生面板内部小控件误报吓到用户
        if (!hitExts.length) continue;

        for (const ext of hitExts) {
            if (!ext.isSelf) matchedPlugins.set(ext.rawName, ext);
        }
        collisionLines.push(`编号「${id.slice(0, 96)}」出现 ${els.length} 次，名称接近${hitExts.map(e => e.displayName).join('、')}`);
        if (collisionLines.length >= 8) break;
    }

    if (!collisionLines.length) return [];
    return [{
        id: 'runtime_dom_duplicate_ids',
        confidence: '已看到重复编号，插件归属按名称推测',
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
export async function auditExtensionCssConflicts(styleSheets, extensions = [], shouldAbort) {
    if (!styleSheets) return [];
    const yieldIfNeeded = createFrameYielder(10);
    const activeBySlug = new Map();
    for (const ext of extensions) {
        if (ext.isThirdParty && !ext.isDisabled) {
            activeBySlug.set(ext.folderSlug.toLowerCase(), ext);
        }
    }

    const hijackByExt = new Map(); // rawName -> { ext, areas: Set<string> }
    const sharedSelectorProps = new Map(); // 每个选择器、属性组合保留各插件的最终声明

    for (const sheet of Array.from(styleSheets)) {
        if (shouldAbort?.()) return [];
        const href = String(sheet?.href || '');
        const m = href.match(/\/extensions\/third-party\/([^/?#]+)\//i);
        if (!m?.[1] || sheet.disabled) continue;
        if (sheet.media?.mediaText && globalThis.matchMedia && !matchMedia(sheet.media.mediaText).matches) continue;
        const slug = safeDecodeURIComponent(m[1]).toLowerCase();
        const ext = activeBySlug.get(slug);
        if (!ext) continue;

        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        if (!rules) continue;

        const slugNorm = slug.replace(/[^a-z0-9]/g, '');
        for (let rIdx = 0; rIdx < rules.length; rIdx++) {
            const rule = rules[rIdx];
            if ((rIdx & 127) === 0) {
                await yieldIfNeeded();
                if (shouldAbort?.()) return [];
            }
            if (!rule?.selectorText || !rule?.style) continue;
            const text = rule.selectorText;
            if (text.length > 1500 || /[([\\]/.test(text)) continue;
            const selectors = text.split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
            const props = Array.from(rule.style).filter(prop => CRITICAL_LAYOUT_PROP_RE.test(prop));
            if (!props.length) continue;

            for (const sel of selectors) {
                const selLower = sel.toLowerCase();
                const selNorm = selLower.replace(/[^a-z0-9]/g, '');
                // 跳过带有插件自身命名空间前缀的安全选择器（如 .sts-xxx 或 #my-plugin-xxx）
                if ((slugNorm.length >= 3 && selNorm.includes(slugNorm)) || /\bsts-/.test(selLower)) continue;

                const coreAreaLabel = CORE_ST_SELECTOR_LABELS.get(selLower);
                for (const prop of props) {
                    const pLower = String(prop || '').toLowerCase();
                    const important = rule.style.getPropertyPriority(prop) === 'important';
                    if (coreAreaLabel && !ext.isSelf && important) {
                        if (!hijackByExt.has(ext.rawName)) hijackByExt.set(ext.rawName, { ext, areas: new Set() });
                        hijackByExt.get(ext.rawName).areas.add(coreAreaLabel);
                    }

                    const spKey = `${sel}@@${pLower}`;
                    if (!sharedSelectorProps.has(spKey) && sharedSelectorProps.size >= 4096) continue;
                    const value = rule.style.getPropertyValue(prop).trim();
                    if (!value) continue;
                    if (!sharedSelectorProps.has(spKey)) sharedSelectorProps.set(spKey, new Map());
                    const values = sharedSelectorProps.get(spKey);
                    if (important || !values.get(ext)?.important) values.set(ext, { value, important });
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
        if (new Set([...extMap.values()].map(v => v.value)).size < 2) continue;
        const exts = [...extMap.keys()];
        const actionable = exts.filter(e => !e.isSelf);
        if (!actionable.length) continue;
        if (exts.some(e => e.isSelf)) multiClashIncludesSelf = true;
        for (const e of actionable) clashPlugins.set(e.rawName, e);
        const [sel, prop] = spKey.split('@@');
        const area = describeCssTargetPlainly(sel.toLowerCase()) + ' · ' + prop;
        if (!clashAreaMap.has(area)) clashAreaMap.set(area, new Set());
        for (const e of exts) clashAreaMap.get(area).add(e.displayName);
    }
    if (clashAreaMap.size > 0) {
        const clashLines = [...clashAreaMap.entries()]
            .slice(0, 6)
            .map(([area, nameSet]) => `同改位置：${area}（${[...nameSet].join('、')}）`);
        findings.push({
            id: 'runtime_css_multi_clash',
            confidence: '样式表里的设置不同，实际效果需看页面',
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
            confidence: '发现优先级较高的样式，通常无需处理',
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

// 不缓存源码。正则捕获的短字符串可能只是长源码的切片，入缓存前断开引用。
const extSourceSummaryCache = new Map();
const sourceJobs = new Map();
let scanBatch;
const copyKeys = keys => Array.from(keys, key => [...key].join(''));
function rememberSource(key, summary) {
    if (extSourceSummaryCache.size >= 160) extSourceSummaryCache.delete(extSourceSummaryCache.keys().next().value);
    extSourceSummaryCache.set(key, summary);
}

async function analyzeSingleExtensionSourceCached(ext, cacheKey, updates, shouldAbort) {
    const cached = extSourceSummaryCache.get(cacheKey);
    if (cached) return cached;
    let job = sourceJobs.get(cacheKey);
    if (!job) {
        const clients = new Set();
        const cancelled = () => {
            for (const check of clients) if (!check?.()) return false;
            return true;
        };
        job = { clients };
        sourceJobs.set(cacheKey, job);
        job.promise = Promise.resolve().then(() => analyzeSource(ext, cacheKey, updates, cancelled))
            .finally(() => sourceJobs.delete(cacheKey));
    }
    job.clients.add(shouldAbort);
    return job.promise;
}

async function analyzeSource(ext, cacheKey, updates, cancelled) {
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
        rememberSource(cacheKey, selfSummary);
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
        if (cancelled()) return null;
        if (!entryCode) {
            if (deterministicEmpty) {
                updates[cacheKey] = { caps: [], sdk: 0 };
                rememberSource(cacheKey, summary);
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
            }, { concurrency: 3, shouldAbort: cancelled });
            if (cancelled()) return null;
            frontier = nextFrontier;
        }

        const yieldIfNeeded = createFrameYielder(12);
        const compatibility = newCompatibility();
        const sKeys = new Set();
        const lsKeys = new Set();
        const lsPfx = new Set();
        const idbNames = new Set();
        const idbPfx = new Set();
        const modules = [];
        let rawIsSdkPlatform = false;
        let totalCodeBytes = 0;

        for (const { path, code: src } of fetchedModules) {
            if (cancelled()) return null;
            totalCodeBytes += byteLength(src);
            if (!rawIsSdkPlatform && detectSdkPlatformFromRawSource(src)) {
                rawIsSdkPlatform = true;
            }
            const strippedSrc = stripJsCommentsPreserveStrings(src);
            modules.push({ path, source: strippedSrc });
            for (const part of strippedSrc.split(SOURCE_WINDOW_BREAK)) collectCompatibility(part, compatibility);
            const storage = extractStorageKeysFromJsSource(strippedSrc, true);
            for (const k of storage.settingsKeys) sKeys.add(k);
            for (const k of storage.localStorageKeys) lsKeys.add(k);
            for (const p of storage.localStoragePrefixes) lsPfx.add(p);
            for (const n of storage.indexedDbNames) idbNames.add(n);
            for (const p of storage.indexedDbPrefixes) idbPfx.add(p);
            await yieldIfNeeded();
        }

        summary.compatibility = compatibility;
        summary.slashCommands = [...compatibility.commands];
        summary.settingsKeys = copyKeys(sKeys);
        summary.localStorageKeys = copyKeys(lsKeys);
        summary.localStoragePrefixes = copyKeys(lsPfx);
        summary.indexedDbNames = copyKeys(idbNames);
        summary.indexedDbPrefixes = copyKeys(idbPfx);
        summary.capabilities = await detectModuleCapabilities(modules, yieldIfNeeded);
        summary.isSdkPlatform = rawIsSdkPlatform;
        summary.codeBytes = totalCodeBytes;

        updates[cacheKey] = { caps: summary.capabilities, sdk: summary.isSdkPlatform ? 1 : 0 };
        rememberSource(cacheKey, summary);
    } catch {}

    return summary;
}

/**
 * 扫描全部已安装第三方扩展（包含当前已关闭的扩展！）的存储键归属与功能特征摘要，
 * 供「插件体积排行」与「深度存储残留瘦身」共享调用，确保已安装但暂时禁用的插件数据绝不被误判为卸载残留。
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
    // 扫描开始就取出命中的摘要，避免前面的新项挤掉本轮尚未用到的旧项。
    const thirdParties = list.filter(e => e.isThirdParty).map(ext => {
        const key = buildExtCapabilityCacheSig(ext.rawName, ext.version, ext.jsEntry);
        return { ext, key, cached: extSourceSummaryCache.get(key) };
    });
    const ownershipMap = new Map();
    const batch = scanBatch ??= { active: 0, updates: Object.create(null) };
    batch.active++;
    try {
        await runBoundedPool(thirdParties, async ({ ext, key, cached }) => {
            if (shouldAbort?.()) return;
            let summary = cached || await analyzeSingleExtensionSourceCached(ext, key, batch.updates, shouldAbort);
            // 新请求恰好碰到上一次取消后的收尾时，不能把空结果当成“没有存储”。
            if (!summary && !shouldAbort?.()) summary = await analyzeSingleExtensionSourceCached(ext, key, batch.updates, shouldAbort);
            if (!summary || shouldAbort?.()) return;
            ext.capabilities = [...(summary.capabilities || [])];
            ext.isSdkPlatform = Boolean(summary.isSdkPlatform);
            ownershipMap.set(ext.rawName, { ext, ...summary });
        }, { concurrency, shouldAbort, onProgress });
    } finally {
        if (--batch.active === 0) {
            scanBatch = undefined;
            writeExtCapabilityCacheUpdates(batch.updates);
        }
    }
    return ownershipMap;
}

/**
 * 构建插件配置 / localStorage / IndexedDB 统一归属匹配器（供插件体积排行与浏览器缓存残留清理共用）
 */
export function createPluginStorageOwnershipMatcher(extensions, ownershipMap = new Map()) {
    const thirdParties = (Array.isArray(extensions) ? extensions : []).filter(e => e?.isThirdParty);
    const selfExt = thirdParties.find(e => e.isSelf) || { displayName: '酒馆瘦身管家', isSelf: true, isDisabled: false };

    const exactSettingMap = new Map();
    const normSettingMap = new Map();

    const exactLs = new Map();
    const prefixes = [];
    const rawIndex = new Map(), normalizedIndex = new Map();
    function indexToken(index, token, owner) {
        const key = token.slice(0, 3);
        if (!index.has(key)) index.set(key, []);
        index.get(key).push({ token, owner });
    }
    const pluginMatchers = thirdParties.map((ext, order) => {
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

        for (const key of own.localStorageKeys || []) {
            const lower = key.toLowerCase();
            if (!exactLs.has(lower)) exactLs.set(lower, ext);
        }
        for (const p of own.localStoragePrefixes || []) prefixes.push({ prefix: p.toLowerCase(), ext });
        const owner = { ext, order };
        const normTokens = [...new Set([...tokens].map(normPluginKey).filter(t => t.length >= 4))];
        for (const t of tokens) indexToken(rawIndex, t, owner);
        for (const t of normTokens) indexToken(normalizedIndex, t, owner);
        return {
            ext,
            exactIdbLower: new Set((own.indexedDbNames || []).map(n => n.toLowerCase())),
            idbPrefixesLower: (own.indexedDbPrefixes || []).map(p => p.toLowerCase()),
            tokens: [...tokens],
            normTokens,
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
        if (exactLs.has(kLower)) return exactLs.get(kLower);
        for (const { prefix, ext } of prefixes) if (kLower.startsWith(prefix)) return ext;
        // 两种名称匹配仍按插件原始顺序决定归属，避免清理结果随索引变化。
        let first;
        for (const { token, owner } of rawIndex.get(kLower.slice(0, 3)) || []) {
            if (kLower.startsWith(token) && (kLower === token || '_:-.'.includes(kLower[token.length]))) {
                first = owner;
                break;
            }
        }
        const kNorm = normPluginKey(kStr);
        for (const { token, owner } of normalizedIndex.get(kNorm.slice(0, 3)) || []) {
            if (first && owner.order >= first.order) break;
            if (kNorm.startsWith(token)) return owner.ext;
        }
        if (first) return first.ext;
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

// 只统计当前页面能观测到的静态资源。跳过 fetch/XHR，避免体检读取源码时给插件增加体积。
export function refreshPluginResources(extensions, entries, origin = globalThis.location?.origin) {
    const folders = new Map();
    for (const ext of extensions) {
        if (!ext.footprint) continue;
        Object.assign(ext.footprint, { resourceBytes: null, resourceCount: 0 });
        if (!ext.isDisabled) folders.set(ext.rawName.toLowerCase(), ext.footprint);
    }
    if (!entries) {
        try { entries = globalThis.performance?.getEntriesByType?.('resource'); } catch { return; }
    }
    const seen = new Set();
    for (const entry of entries || []) {
        if (!['script', 'link', 'css', 'img'].includes(entry.initiatorType)) continue;
        if (!(entry.decodedBodySize > 0) || entry.responseStatus >= 400) continue;
        let url;
        try { url = new URL(entry.name); } catch { continue; }
        if (url.origin !== origin || seen.has(url.pathname)) continue;
        const match = url.pathname.match(/\/scripts\/extensions\/((?:third-party\/)?[^/]+)\/.+/i);
        if (!match) continue;
        const fp = folders.get(safeDecodeURIComponent(match[1]).toLowerCase());
        if (!fp) continue;
        seen.add(url.pathname);
        fp.resourceBytes = (fp.resourceBytes ?? 0) + entry.decodedBodySize;
        fp.resourceCount++;
    }
}

export function comparePluginSizes(a, b, mode) {
    const field = mode === 'resource_desc' ? 'resourceBytes' : mode === 'data_desc' ? 'totalDataBytes' : null;
    const diff = field ? (b.footprint?.[field] ?? -1) - (a.footprint?.[field] ?? -1) : 0;
    return diff || a.displayName.localeCompare(b.displayName, 'zh-CN');
}

// 存储仅估算可归属的设置和 localStorage 文本，数据库名不代表已知容量。
async function collectPluginFootprintMetrics(extensions, ownershipMap, shouldAbort) {
    const yieldIfNeeded = createFrameYielder(8);
    const ctx = getSTContext();
    const extSettings = (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object')
        ? ctx.extensionSettings
        : {};

    const { matchSettingOwner, matchLsOwner } = createPluginStorageOwnershipMatcher(extensions, ownershipMap);

    // 每个键只归集一次。未匹配的本地数据不读取内容，也不计算字节数。
    for (const ext of extensions) {
        const own = ownershipMap.get(ext.rawName);
        ext.footprint = {
            sourceCodeBytes: own?.codeBytes || 0,
            settingsBytes: 0, matchedSettingKeys: [],
            localStorageBytes: 0, matchedLsKeys: [],
            indexedDbNames: [...(own?.indexedDbNames || [])],
            totalDataBytes: 0,
        };
    }
    for (const key of Object.keys(extSettings)) {
        if (shouldAbort?.()) return;
        const fp = matchSettingOwner(key)?.footprint;
        if (!fp) continue;
        fp.matchedSettingKeys.push(key);
        try { fp.settingsBytes += byteLength(JSON.stringify(extSettings[key])); } catch {}
        await yieldIfNeeded();
    }
    try {
        const ls = globalThis.localStorage;
        const total = ls?.length ?? 0;
        for (let i = 0; i < total; i++) {
            if (i % 32 === 0) {
                await yieldIfNeeded();
                if (shouldAbort?.()) return;
            }
            const key = ls.key(i);
            if (!key) continue;
            const fp = matchLsOwner(key)?.footprint;
            if (!fp) continue;
            const bytes = byteLength(key) + byteLength(ls.getItem(key) ?? '');
            fp.matchedLsKeys.push(key);
            fp.localStorageBytes += bytes;
        }
    } catch {}
    for (const { footprint } of extensions) {
        footprint.totalDataBytes = footprint.settingsBytes + footprint.localStorageBytes;
    }

    refreshPluginResources(extensions);
    return extensions;
}

async function runDeepRuntimeAndCodeAudit(extensions, precomputedOwnership = null, shouldAbort) {
    const out = [];
    const ownershipMap = precomputedOwnership || await scanInstalledPluginStorageOwnership(extensions);

    out.push(...compatibilityFindings(extensions, ownershipMap));

    // 2. 页面重复控件编号与界面样式交叉
    if (typeof document !== 'undefined') {
        out.push(...auditDomIdCollisions(document, extensions));
        out.push(...(await auditExtensionCssConflicts(document.styleSheets, extensions, shouldAbort)));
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
 * 检查待关闭或卸载的扩展是否被其他仍处于启用状态的扩展声明在 manifest.dependencies 中依赖
 */
export function findReverseDependencyWarnings(targetExts, allExtensions) {
    const targets = new Set(targetExts.map(e => e.rawName));
    const warnings = [];
    for (const other of allExtensions) {
        if (other.isDisabled || targets.has(other.rawName)) continue;
        const depSet = new Set(other.dependencies || []);
        if (!depSet.size) continue;
        for (const t of targetExts) {
            if (depSet.has(t.rawName)) {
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
        compatibilityVersion: 1, capabilityVersion: EXT_CAPABILITY_SCHEMA_VER,
        report: cachedDoctorState.report,
        helperCaps: cachedDoctorState.thReport?.scripts.filter(sc => sc.capabilities.length)
            .map(({ scope, id, capabilities }) => ({ scope, id, capabilities })),
    }).catch(() => {});
}

/**
 * 零网络请求从 IndexedDB 恢复上次插件体检结果，并与酒馆内存中的扩展列表与开关状态实时对齐
 */
async function hydrateAndReconcileDoctorState() {
    if (!cachedDoctorState) {
        const snap = await readScanSnapshot(DOCTOR_SNAPSHOT_KEY);
        if (snap?.data?.compatibilityVersion === 1 && snap.data.capabilityVersion === EXT_CAPABILITY_SCHEMA_VER && Array.isArray(snap.data.report?.extensions)) {
            cachedDoctorState = { report: snap.data.report, thReport: { scripts: snap.data.helperCaps || [] } };
        }
    }
    const thReport = await scanTavernHelperScripts({ prior: cachedDoctorState?.thReport?.scripts });
    if (cachedDoctorState) cachedDoctorState.thReport = thReport;

    const ctx = getSTContext();
    const disabledList = Array.isArray(ctx?.extensionSettings?.disabledExtensions)
        ? ctx.extensionSettings.disabledExtensions
        : [];
    const disabledSet = new Set(disabledList);
    const extMod = await safeImport(EXTENSIONS_CORE_MODULE);
    const liveNames = installedNames(extMod);
    let capCacheItems;
    const rpt = cachedDoctorState?.report || { extensions: [], findings: [], preview: true, unknown: !liveNames };
    const extByRaw = new Map();
    const nextExts = [];
    let mutated = false;

    for (const ext of (rpt.extensions || [])) {
        if (!ext?.rawName || extByRaw.has(ext.rawName) || uninstalledRawNames.has(ext.rawName)) {
            mutated = true;
            continue;
        }
        if (liveNames && !liveNames.has(ext.rawName)) {
            mutated = true;
            continue;
        }
        ext.isThirdParty = isThirdPartyName(ext.rawName, extMod?.extensionTypes?.[ext.rawName] ?? ext.type);
        ext.isSelf = isSelfFolder(ext.folderSlug);
        const nowDisabled = disabledSet.has(ext.rawName) || disabledSet.has(`third-party/${ext.folderSlug}`);
        if (Boolean(ext.isDisabled) !== nowDisabled) {
            ext.isDisabled = nowDisabled;
            mutated = true;
        }
        if (!Array.isArray(ext.capabilities)) {
            capCacheItems ??= readExtCapabilityCacheItems();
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
            const isThirdParty = isThirdPartyName(rawName, itemType);
            const folderSlug = cleanFolderSlug(rawName);
            const mf = (typeof getMemManifest === 'function' ? getMemManifest(rawName) : null)
                || extMod?.manifests?.[rawName]
                || null;
            const version = String(mf?.version || '');
            const jsEntry = String(mf?.js || '').trim();
            const capSig = buildExtCapabilityCacheSig(rawName, version, jsEntry);
            capCacheItems ??= cachedDoctorState ? readExtCapabilityCacheItems() : {};
            const cachedCap = Object.hasOwn(capCacheItems, capSig) ? capCacheItems[capSig] : null;
            const requires = Array.isArray(mf?.requires)
                ? mf.requires.filter(name => typeof name === 'string' && name.length > 0)
                : [];
            const dependencies = Array.isArray(mf?.dependencies)
                ? mf.dependencies.filter(name => typeof name === 'string' && name.length > 0)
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
                footprint: {},
            };
            extByRaw.set(rawName, newExt);
            nextExts.push(newExt);
            mutated = true;
        }
    }

    rpt.extensions = nextExts;
    for (const ext of nextExts) ext.footprint ??= {};
    refreshPluginResources(nextExts);
    if (rpt.preview) return { report: rpt, thReport };
    // 同步 findings 中的插件引用，剔除已卸载或已关闭不再满足冲突条件的旧项
    const deepFindings = (rpt.findings || []).filter(f => String(f?.id || '').startsWith('code_') && f.id !== 'code_generate_interceptors' || String(f?.id || '').startsWith('runtime_'));
    const freshBase = analyzePluginConflicts(nextExts);
    freshBase.findings.unshift(...dependencyFindings(nextExts, extMod?.modules));
    const syncedDeep = [];
    for (const df of deepFindings) {
        const livePlugins = (df.plugins || []).map(p => extByRaw.get(p.rawName)).filter(p => p && !p.isDisabled);
        // 旧证据中仍含插件名称，参与者变化后整条舍弃，等待重扫。
        if (!livePlugins.length || livePlugins.length !== df.plugins.length ||
            (df.includesSelf && !nextExts.some(e => e.isSelf && !e.isDisabled))) continue;
        syncedDeep.push({ ...df, plugins: livePlugins });
    }
    rpt.findings = [...freshBase.findings, ...syncedDeep];
    if (mutated) persistPluginDoctorSnapshot();
    return { report: rpt, thReport };
}

/**
 * 原地渲染「插件体检与体积排行」视图（首次扫描后持久化记忆 + 零请求实时对齐 + 手动重扫）
 */
export async function renderPluginDoctorView(body, footer, { forceScan = false, onCount = () => {} } = {}) {
    footer.replaceChildren();
    let activeAbort = null;

    const actionMap = new Map();
    let sortMode = 'resource_desc';
    let filterMode = 'all';
    let previousSort = sortMode;
    let busy = false;
    let report = cachedDoctorState?.report || null;
    let thReport = cachedDoctorState?.thReport || { available: false, scripts: [], findings: [] };
    const diagnostics = document.createElement('div');
    const empty = [];
    const getExtensions = () => report?.extensions || empty;
    let errorView, sampleView, home, groupSummary;
    let scanVisible = false, scanActions = [], updateHints;
    let hintsDirty = false;
    function refreshHints() {
        if (!scanVisible) { hintsDirty = true; return; }
        hintsDirty = false;
        updateHints?.();
    }
    function showScan(visible) {
        scanVisible = visible;
        if (visible && hintsDirty) refreshHints();
        footer.replaceChildren(...(visible ? scanActions : []));
    }
    const cleanup = () => { sampleView?.dispose(); errorView?.dispose(); activeAbort?.(); };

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
        const helper = await scanTavernHelperScripts({ analyze: true, shouldAbort });
        if (!helper || shouldAbort?.()) return false;
        report = nextReport;
        report.scannedAt = Date.now();
        thReport = helper;
        cachedDoctorState = { report, thReport };
        persistPluginDoctorSnapshot();
        return true;
    }

    function makeFindingCard(category, badgeType, reason, extraLines = [], confidence) {
        const card = document.createElement('div');
        card.className = confidence ? 'sts-card sts-compatibility' : 'sts-card';
        const linesHtml = Array.isArray(extraLines) && extraLines.length > 0
            ? `<div class="sts-hint" style="margin-bottom:8px;">${extraLines.map(l => `<div>• <code>${escapeHtml(l)}</code></div>`).join('')}</div>`
            : '';
        card.innerHTML = `
            <div class="sts-list-title" style="margin-bottom:4px;"><span class="sts-badge${badgeType ? ' sts-badge-' + badgeType : ''}">${escapeHtml(category)}</span></div>
            <div class="sts-hint" style="margin-bottom:6px;">${escapeHtml(reason)}</div>
            ${confidence ? '<div class="sts-hint">判断依据 · ' + escapeHtml(confidence) + '</div>' : ''}
            ${linesHtml}
        `;
        const list = document.createElement('div');
        list.className = 'sts-list';
        card.appendChild(list);
        return { card, list };
    }

    function footprintText(ext) {
        const fp = ext.footprint;
        const parts = [];
        if (!ext.isDisabled && fp?.resourceBytes != null) parts.push('加载 ' + formatBytes(fp.resourceBytes));
        if (fp?.totalDataBytes != null) parts.push('存储约 ' + formatBytes(fp.totalDataBytes));
        if (fp?.indexedDbNames?.length) parts.push('独立数据库 × ' + fp.indexedDbNames.length);
        return parts.join(' · ');
    }

    function render() {
        home.invalidateReport();
        home.scan.replaceChildren();
        footer.replaceChildren();

        const thirdParties = report.extensions.filter(e => e.isThirdParty && !e.isSelf);
        if (actionMap.size) {
            const present = new Set(thirdParties.map(e => e.rawName));
            for (const name of actionMap.keys()) if (!present.has(name)) actionMap.delete(name);
        }
        const count = report.unknown ? null : thirdParties.length;
        home.setCount(count);
        onCount(count);
        const findings = [...report.findings, ...thReport.findings];
        const checks = findings.filter(f => f.severity !== 'info');
        const notes = findings.filter(f => f.severity === 'info');
        const stage = document.createElement('div');
        const inlineRescanProg = createScanProgressBar();
        const content = document.createElement('div');
        const result = document.createElement('div');
        result.className = 'sts-doctor-result';
        stage.append(inlineRescanProg.el, result);

        const renderPluginActionRow = (ext) => {
            const row = document.createElement('div');
            row.className = 'sts-list-item';
            const main = document.createElement('div');
            main.className = 'sts-list-main';
            const metrics = footprintText(ext);
            const folder = ext.folderSlug !== ext.displayName ? ext.folderSlug : '';
            const subtitle = [folder, metrics].filter(Boolean).join(' · ');
            main.innerHTML = `
                <div class="sts-list-title">
                    <strong>${escapeHtml(ext.displayName)}</strong>
                    ${ext.version ? `<small>v${escapeHtml(ext.version)}</small>` : ''}
                    <small>${ext.isDisabled ? '已关闭' : '启用中'}</small>
                </div>
                ${subtitle ? `<div class="sts-list-sub">${escapeHtml(subtitle)}</div>` : ''}
            `;
            main.title = [ext.author, ext.footprint?.totalDataBytes != null ?
                '设置 ' + formatBytes(ext.footprint.settingsBytes) + ' · 本地 ' + formatBytes(ext.footprint.localStorageBytes) : ''].filter(Boolean).join(' · ');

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
                    <small>${escapeHtml(sc.scopeLabel)}</small>
                    <small>${sc.actuallyEnabled ? '启用中' : sc.enabled ? '未生效' : '已关闭'}</small>
                </div>
                <div class="sts-list-sub">${sc.folder ? `文件夹：${escapeHtml(sc.folder)}` : '酒馆助手脚本'}</div>
            `;
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'sts-btn sts-btn-sm';
            toggleBtn.textContent = sc.enabled ? '关闭脚本' : '开启脚本';
            toggleBtn.onclick = async () => {
                if (busy || toggleBtn.disabled) return;
                if (isGenerating()) {
                    notify('warning', '酒馆正在生成回复中，请等待回复完成后再切换脚本开关');
                    return;
                }
                toggleBtn.disabled = true;
                try {
                    await setTavernHelperScriptEnabled(sc.scope, sc.id, !sc.enabled);
                    notify('success', `酒馆助手脚本「${sc.name}」已${!sc.enabled ? '开启' : '关闭'}`);
                    thReport = await scanTavernHelperScripts({ prior: thReport.scripts });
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

        function addFindings(items, label, info) {
            if (!items.length) return;
            const details = document.createElement('details');
            const summary = document.createElement('summary');
            summary.textContent = label;
            if (!info) summary.className = 'sts-doctor-warning';
            details.append(summary);
            result.append(details);
            details.ontoggle = () => {
                if (!details.open || details.childElementCount > 1) return;
                const next = document.createDocumentFragment();
                for (const f of items) {
                    const { card, list } = makeFindingCard(f.category, info ? '' : 'warn', f.reason, f.extraLines, f.confidence);
                    if (f.confidence && f.plugins?.length) {
                        const controls = document.createElement('details');
                        const label = document.createElement('summary');
                        label.textContent = '查看相关插件和操作';
                        controls.append(label, list);
                        controls.ontoggle = () => {
                            if (controls.open && !list.childElementCount) {
                                for (const ext of f.plugins) list.appendChild(renderPluginActionRow(ext));
                            }
                        };
                        card.appendChild(controls);
                    } else {
                        for (const ext of f.plugins || []) list.appendChild(renderPluginActionRow(ext));
                    }
                    for (const sc of f.thScripts || []) list.appendChild(renderThScriptRow(sc));
                    if (!list.childElementCount && list.parentNode === card) list.remove();
                    next.appendChild(card);
                }
                details.append(next);
            };
        }
        const unread = report.unreadSources || 0;
        const incomplete = !report.preview && thirdParties.some(e => e.footprint?.totalDataBytes == null);
        const scanHeader = document.createElement('div');
        scanHeader.className = 'sts-doctor-scan-header';
        const line = document.createElement('span');
        line.textContent = report.unknown ? '暂时读不到插件清单'
            : report.preview ? '尚未检查冲突和存储占用'
            : unread ? unread + ' 个插件的脚本未读到，检查可能有遗漏'
            : incomplete ? '插件清单有变化，请重扫'
            : !checks.length ? '未发现明显冲突'
            : report.scannedAt ? '上次扫描 ' + new Date(report.scannedAt).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})
            : '扫描完成';
        if (unread || incomplete) line.className = 'sts-doctor-warning';
        scanHeader.append(line);
        result.append(scanHeader);
        addFindings(checks, checks.length + ' 项需要核对', false);
        addFindings(notes, notes.length + ' 组功能相近', true);

        const enabled = thirdParties.filter(e => !e.isDisabled);
        const measured = enabled.filter(e => e.footprint?.resourceBytes != null);
        const loaded = measured.reduce((sum,e) => sum + e.footprint.resourceBytes, 0);
        const stored = thirdParties.reduce((sum,e) => sum + (e.footprint?.totalDataBytes || 0), 0);
        const tools = document.createElement('div');
        tools.className = 'sts-doctor-tools';
        const totals = document.createElement('div');
        totals.className = 'sts-doctor-totals';
        totals.innerHTML = `<span>本页加载 <b>${measured.length ? formatBytes(loaded) : '未测得'}</b>${measured.length ? '（测得 ' + measured.length + '/' + enabled.length + '）' : ''}</span>
            ${report.preview ? '' : '<span>关联存储约 <b>' + formatBytes(stored) + '</b></span>'}`;
        const retained = thirdParties.filter(retainedData);
        if (!retained.length && filterMode === 'retained') {
            filterMode = 'all';
            sortMode = previousSort;
        }
        const retainedButton = mountUsage(tools, totals, thirdParties, report.preview, retained, () => {
            if (busy) return;
            const entering = filterMode !== 'retained';
            if (entering) previousSort = sortMode;
            filterMode = entering ? 'retained' : 'all';
            sort.value = entering ? 'data_desc' : previousSort;
            sortMode = sort.value;
            renderList();
        });
        const toolbar = document.createElement('div');
        toolbar.className = 'sts-doctor-filters';
        const options = [['resource_desc','加载体积 ↓'], ['name_asc','名称 A–Z']];
        if (!report.preview) options.splice(1, 0, ['data_desc','存储占用 ↓']);
        const sort = createCustomSelect({ options, value: sortMode, title: '排序',
            onChange: val => { sortMode = val; renderList(); } });
        let hints, available, visibleRows = [];
        const runtimeModes = [['ms','运行耗时 ↓'], ['frames','卡顿关联次数 ↓'], ['errors','异常次数 ↓']];
        const runtimeNote = document.createElement('div');
        runtimeNote.className = 'sts-hint sts-runtime-note';
        runtimeNote.textContent = '只统计画面变慢时的脚本耗时。排名和报错次数仅供排查。';
        function compare(a, b) {
            return runtimeModes.some(([key]) => key === sortMode)
                ? compareRuntime(a, b, sortMode, hints) : comparePluginSizes(a, b, sortMode);
        }
        function renderHint(row) {
            const text = hints.get(row.ext.folderSlug)?.text || '';
            if (row.text === text) return;
            row.text = text;
            if (!text) {
                row.line?.remove();
                row.line = null;
                return;
            }
            if (!row.line) {
                row.line = document.createElement('div');
                row.line.className = 'sts-runtime-hint';
                row.el.querySelector('.sts-list-main').append(row.line);
            }
            row.line.textContent = text;
        }
        updateHints = () => {
            const oldHints = hints;
            hints = runtimeHints(session.pluginSample, session.errors);
            for (const hint of hints.values()) hint.text = hintText(hint);
            const modes = runtimeModes.filter(([key]) => hints.size &&
                thirdParties.some(e => hints.get(e.folderSlug)?.[key] > 0));
            const keys = modes.map(([key]) => key).join(',');
            const previous = sortMode;
            if (available !== keys) {
                available = keys;
                sort.setOptions([...options, ...modes], sortMode);
                sortMode = sort.value;
            }
            let reorder = previous !== sortMode;
            const byRuntime = modes.some(([key]) => key === sortMode);
            let hasHints = false;
            for (const row of visibleRows) {
                const id = row.ext.folderSlug;
                if (byRuntime && oldHints?.get(id)?.[sortMode] !== hints.get(id)?.[sortMode]) reorder = true;
                renderHint(row);
                if (row.text) hasHints = true;
            }
            if (runtimeNote.hidden === hasHints) runtimeNote.hidden = !hasHints;
            if (!visibleRows.length || !reorder) return;
            // 复用操作控件，只移动排名变化的行。
            visibleRows.sort((a,b) => compare(a.ext, b.ext));
            const list = content.firstElementChild;
            visibleRows.forEach(({ el }, i) => {
                if (el !== list.children[i]) list.insertBefore(el, list.children[i]);
            });
        };
        updateHints();
        const filters = [['all','全部',count], ['active','启用',enabled.length], ['disabled','已关闭',thirdParties.length-enabled.length]];
        if (thReport.available) filters.push(['scripts','助手脚本',thReport.scripts.length]);
        else if (filterMode === 'scripts') filterMode = 'all';
        for (const [key, label, n] of filters) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'sts-btn sts-btn-sm';
            button.dataset.filter = key;
            button.textContent = label + (n == null ? '' : ' ' + n);
            button.onclick = () => {
                if (busy || filterMode === key) return;
                if (filterMode === 'retained') {
                    sort.value = previousSort;
                    sortMode = sort.value;
                }
                filterMode = key;
                renderList();
            };
            toolbar.append(button);
        }
        toolbar.append(sort);
        tools.append(toolbar);
        stage.append(tools, runtimeNote, content);
        function renderList() {
            const scripts = filterMode === 'scripts';
            sort.hidden = scripts;
            retainedButton?.setAttribute('aria-pressed', String(filterMode === 'retained'));
            for (const button of toolbar.querySelectorAll('[data-filter]')) {
                button.setAttribute('aria-pressed', String(button.dataset.filter === filterMode));
            }
            const rows = scripts ? thReport.scripts : filterMode === 'retained' ? [...retained].sort(compare) : thirdParties.filter(e =>
                filterMode === 'all' || (filterMode === 'disabled') === e.isDisabled
            ).sort(compare);
            const list = document.createElement('div');
            list.className = 'sts-list';
            visibleRows = [];
            for (const ext of rows) {
                if (scripts) { list.append(renderThScriptRow(ext)); continue; }
                const row = { ext, el: renderPluginActionRow(ext), text: '' };
                renderHint(row);
                visibleRows.push(row);
                list.append(row.el);
            }
            runtimeNote.hidden = !visibleRows.some(row => row.text);
            if (!rows.length) {
                list.className = 'sts-empty';
                list.textContent = scripts ? '没有助手脚本' : '没有符合条件的插件';
            }
            content.replaceChildren(list);
        }
        if (!report.unknown) renderList();
        else tools.hidden = true;
        home.scan.appendChild(stage);

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const rescanBtn = document.createElement('button');
        rescanBtn.type = 'button';
        rescanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        scanHeader.append(rescanBtn);
        rescanBtn.textContent = report.preview ? '开始扫描' : '重扫';
        rescanBtn.onclick = async () => {
            if (busy) return;
            busy = true;
            let abortRescan = false;
            activeAbort = () => { abortRescan = true; };
            rescanBtn.disabled = true;
            applyBtn.disabled = true;
            rescanBtn.textContent = '扫描中…';
            const bodyPanel = stage.closest('.sts-modal-body');
            if (bodyPanel && scanVisible) bodyPanel.scrollTop = 0;
            inlineRescanProg.show('正在检查插件…', () => { abortRescan = true; });
            try {
                await rescan(!report.preview, {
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
            scanActions = count ? [actions] : [];
            if (scanVisible) footer.replaceChildren(...scanActions);
            applyBtn.textContent = `执行操作 (${count})`;
            applyBtn.disabled = busy || count === 0;
        }

        applyBtn.onclick = async () => {
            if (busy || !actionMap.size) return;
            if (getSTContext()?.extensionSettings?.[EXTENSION_ID]?.groupCheck) {
                notify('warning', '正在分组排查，请先恢复原开关。');
                return;
            }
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
                if (!doneCount) return;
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
                if (stage.isConnected) ({ report, thReport } = await hydrateAndReconcileDoctorState());
            } finally {
                busy = false;
                inlineRescanProg.hide();
                if (stage.isConnected) render();
            }
        };

        actions.append(applyBtn);
        updateFooterState();
        return rescanBtn;
    }

    // 等待快照期间用户可能已切走。确认仍需要这个页面后再登记刷新回调。
    const activeCheck = getSTContext()?.extensionSettings?.[EXTENSION_ID]?.groupCheck;
    if (!activeCheck) ({ report, thReport } = await hydrateAndReconcileDoctorState());
    else {
        report = null;
        thReport = null;
    }
    if (!body.isConnected) return cleanup;
    try {
        errorView = createPluginErrorView(getExtensions);
        sampleView = createPluginSampleView(getExtensions);
        const groupPanel = document.createElement('section');
        groupPanel.className = 'sts-group-check';
        body.replaceChildren(diagnostics);
        home = mountDoctorHome(diagnostics, errorView, sampleView, groupPanel, activeCheck,
            () => ({ report, helper: thReport, group: groupSummary }), showScan, refreshHints);
        const loadGroups = async () => {
            const { showGroupCheck } = await import('./group-check-view.js');
            if (!groupPanel.isConnected) return;
            return showGroupCheck(groupPanel, groupEntries, getExtensions(), () => busy || !!actionMap.size,
                get => { groupSummary = get; home.invalidateReport(); }, report?.findings);
        };
        if (activeCheck) {
            const mod = await safeImport(EXTENSIONS_CORE_MODULE);
            const names = installedNames(mod);
            if (names) {
                const ctx = getSTContext();
                const manifestFor = mod.getExtensionManifest || ctx?.getExtensionManifest;
                const disabled = new Set(ctx?.extensionSettings?.disabledExtensions || []);
                const extensions = [];
                for (const rawName of names) {
                    const folderSlug = cleanFolderSlug(rawName);
                    if (!isThirdPartyName(rawName, mod.extensionTypes?.[rawName]) || isSelfFolder(folderSlug)) continue;
                    let manifest = mod.manifests?.[rawName];
                    try { manifest ??= manifestFor?.(rawName); } catch { /* 保留恢复入口 */ }
                    extensions.push({ rawName, folderSlug, displayName: manifest?.display_name || folderSlug,
                        version: manifest?.version, isThirdParty: true,
                        isDisabled: disabled.has(rawName) || disabled.has('third-party/' + folderSlug) });
                }
                report = { preview: true, extensions };
            }
            if (!diagnostics.isConnected) return cleanup;
            const total = report?.extensions.length ?? null;
            home.setCount(total);
            onCount(total);
            await loadGroups();
            if (groupPanel.isConnected && !groupPanel.parentElement.hidden) {
                const scroll = diagnostics.closest('.sts-modal-body');
                if (scroll) scroll.scrollTop += groupPanel.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12;
            }
            return cleanup;
        }
        groupPanel.innerHTML = '<strong>智能分组排查</strong><div class="sts-hint">卡顿、界面错位或按钮失灵时，分批暂停插件，刷新后再试。</div><button type="button" class="sts-btn sts-btn-sm">选择插件</button>';
        const startGroups = groupPanel.querySelector('button');
        startGroups.onclick = async () => {
            startGroups.disabled = true;
            try { await loadGroups(); }
            catch { groupPanel.querySelector('.sts-hint').textContent = '加载失败，请重试。'; }
            finally { startGroups.disabled = false; }
        };
        const scanButton = render();
        if (forceScan) scanButton.click();
        return cleanup;
    } catch (err) {
        cleanup();
        throw err;
    }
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
