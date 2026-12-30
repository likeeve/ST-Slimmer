import { cleanFolderSlug, isSelfFolder, isThirdPartyName, uninstalledRawNames } from './plugin-inventory.js';
import { apiGet, byteLength, EXTENSION_ID, getSTContext, safeDecodeURIComponent, safeImport } from './context.js';
import { SCAN_CACHE_DB_NAME } from './scan-store.js';
import { createFrameYielder, runBoundedPool } from './ui-modal.js';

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

// 常见社区扩展「归一化目录名 -> 内部设置/存储键别名」映射（仅估算关联，不提供删除授权）
export const KNOWN_PLUGIN_KEY_ALIASES = {
    jsslashrunner: ['tavernhelper', 'jsslashrunner', 'slashrunner', 'th_'],
    littlewhitebox: ['littlewhitebox', 'xiaobaix', 'xbx'],
    stmemoryenhancement: ['memoryenhancement', 'stmemoryenhancement', 'tablememory'],
    memoryenhancement: ['memoryenhancement', 'stmemoryenhancement'],
    stpromptmanager: ['promptmanager', 'stpromptmanager'],
    extensiontopinfobar: ['topBarPanelsState'],
    stextensioncleanupworldlorebook: ['world-info-cleanup'],
    stfirstmessage: ['first-message-generator','first_message_generator_settings'],
    topbar: ['topbar', 'sttopbar'],
};

export function normPluginKey(s) {
    return String(s || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
}

// 多插件/系统共享的默认 IndexedDB 数据库名（系统锁定保护，禁止单方面整库删除）
export const SYSTEM_PROTECTED_IDB_RE = /^(?:localforage|keyval-store|sillytavern|firebase|workbox)/i;
export async function scanAllInstalledExtensions({
    thirdPartyOnly = false,
    activeOnly = false,
    strict = false,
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
            if (!Array.isArray(res) || !res.length) throw Error('扩展清单为空');
            discovered = res;
        } catch (err) {
            if (!strict && hasMemoryList) {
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

    const extensions = await runBoundedPool(discovered, async (item) => {
        if (shouldAbort?.()) return null;
        const rawName = String((typeof item === 'string' ? item : item?.name) || '').trim();
        if (!rawName) return null;
        const itemType = item?.type || (strict && rawName.startsWith('third-party/') ? 'unknown' :
            extMod?.extensionTypes?.[rawName] || (rawName.startsWith('third-party/') ? 'local' : 'system'));
        const isThirdParty = isThirdPartyName(rawName, itemType);
        if (thirdPartyOnly && !isThirdParty) return null;
        const folderSlug = cleanFolderSlug(rawName);
        const isSelf = isSelfFolder(folderSlug);
        const isDisabled = disabledSet.has(rawName);
        if (activeOnly && isDisabled) return null;

        const manifestPath = rawName.split('/').map(encodeURIComponent).join('/');
        let manifest = strict ? null : (typeof getMemoryManifest === 'function' ? getMemoryManifest(rawName) : null)
            || extMod?.manifests?.[rawName]
            || null;
        if (!manifest || typeof manifest !== 'object') {
            try {
                manifest = (await apiGet(`/scripts/extensions/${manifestPath}/manifest.json`, { timeoutMs: 8000 })) || {};
            } catch {
                manifest = {};
            }
        }

        const dependencies = Array.isArray(manifest?.dependencies)
            ? manifest.dependencies.filter(name => typeof name === 'string' && name.length > 0)
            : [];

        const version = String(manifest?.version || '');
        const jsEntry = String(manifest?.js || '').trim();
        return {
            rawName,
            manifestMissing: !Object.keys(manifest).length,
            folderSlug,
            type: itemType,
            isThirdParty,
            isSelf,
            isDisabled,
            displayName: String(manifest?.display_name || folderSlug),
            description: String(manifest?.description || '').slice(0, 600),
            version,
            homePage: String(manifest?.homePage || ''),
            jsEntry,
            helper: /^js-slash-runner$/i.test(folderSlug) || /\/JS-Slash-Runner\/?$/i.test(manifest.homePage || '') || manifest.display_name === '酒馆助手',
            deleteHook: Boolean(manifest.hooks?.delete),
            // 与酒馆 hasExtensionHook 一致，非空字符串即由原生机制处理。
            cleanHook: typeof manifest?.hooks?.clean === 'string' ? manifest.hooks.clean : '',
            dependencies,
            footprint: null,
        };
    }, {
        concurrency: 6,
        shouldAbort,
        onProgress: (done, total) => {
            const pct = total > 0 ? Math.round((done / total) * 95) : 95;
            onProgress?.(pct, 100, `读取扩展清单 (${done}/${total})…`);
        },
    });

    if (shouldAbort?.()) {
        return { extensions: [] };
    }

    const unique = new Map();
    if (strict && (extensions.length !== discovered.length || !extensions.some(e => e?.isSelf))) throw Error('未取得完整插件清单，请重试。');
    if (strict && extensions.some(e => !e || e.manifestMissing)) throw Error("部分插件清单不可用，请重试。");
    for (const ext of extensions) if (ext) {
        if (unique.has(ext.rawName)) ext.ambiguous = true;
        unique.set(ext.rawName, ext);
    }
    const validExts = [...unique.values()];
    if (includeFootprint) await collectPluginFootprintMetrics(validExts, shouldAbort);
    return { extensions: validExts };
}

// 弱匹配只用于展示。多方匹配一律留空，清理授权由 plugin-actions 独立核实。
export function createPluginStorageOwnershipMatcher(extensions) {
    const exact = new Map(), buckets = new Map();
    let self;
    for (const ext of extensions) {
        if (!ext.isThirdParty) continue;
        if (ext.isSelf) self = ext;
        const slug = normPluginKey(ext.folderSlug);
        const bare = normPluginKey(ext.folderSlug.replace(/^(sillytavern|st)-/i, ''));
        const aliases = [slug, bare, ext.displayName, ...(KNOWN_PLUGIN_KEY_ALIASES[slug] || []),
            ...(KNOWN_PLUGIN_KEY_ALIASES[bare] || [])];
        if (ext.isSelf) aliases.push(EXTENSION_ID);
        for (const token of new Set(aliases.map(normPluginKey).filter(Boolean))) {
            exact.set(token, exact.has(token) ? null : ext);
            if (token.length < 3) continue;
            const prefix = token.slice(0,3);
            if (!buckets.has(prefix)) buckets.set(prefix, []);
            buckets.get(prefix).push({token,ext});
        }
    }
    function match(key, {includeRuntimeFallback = false} = {}) {
        if (key === SCAN_CACHE_DB_NAME || /^st_slimmer_/i.test(key)) return self || null;
        const normalized = normPluginKey(key);
        let owner = null;
        for (const {token,ext} of buckets.get(normalized.slice(0,3)) || []) {
            if (!normalized.startsWith(token)) continue;
            const raw = key.toLowerCase();
            if (token.length < 4 && raw !== token &&
                !(raw.startsWith(token) && '_:-.'.includes(raw[token.length]))) continue;
            if (owner && owner !== ext) return null;
            owner = ext;
        }
        if (!owner && includeRuntimeFallback && globalThis.TavernHelper && /^(?:th_|tavernhelper)/i.test(key))
            return {displayName:'酒馆助手',isDisabled:false};
        return owner;
    }
    return {
        matchLsOwner:match, matchIdbOwner:match,
        matchSettingOwner(key) {
            if (CORE_EXTENSION_SETTING_KEYS.has(key)) return null;
            const id = normPluginKey(key);
            if (exact.has(id)) return exact.get(id);
            return exact.get(normPluginKey(key.replace(/^(sillytavern|st)[-_]/i,''))) || null;
        },
    };
}

// 仅统计本页已加载的同源资源，不为测量额外下载插件文件。
export function refreshPluginResources(extensions, entries, origin = globalThis.location?.origin) {
    const folders = new Map();
    for (const ext of extensions) {
        if (!ext.footprint) continue;
        Object.assign(ext.footprint, { resourceBytes: null, resourceCount: 0 });
        folders.set(ext.rawName.toLowerCase(), ext.footprint);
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
export async function collectPluginFootprintMetrics(extensions, shouldAbort) {
    const yieldIfNeeded = createFrameYielder(8);
    const ctx = getSTContext();
    const extSettings = (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object')
        ? ctx.extensionSettings
        : {};

    const { matchSettingOwner, matchLsOwner, matchIdbOwner } = createPluginStorageOwnershipMatcher(extensions);

    // 每个键只归集一次。未匹配的本地数据不读取内容，也不计算字节数。
    for (const ext of extensions) {
        ext.footprint = {
            settingsBytes: 0, matchedSettingKeys: [],
            localStorageBytes: 0, matchedLsKeys: [],
            indexedDbNames: [],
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

    try {
        for (const db of await globalThis.indexedDB?.databases?.() || []) {
            if (db.name && !SYSTEM_PROTECTED_IDB_RE.test(db.name)) matchIdbOwner(db.name)?.footprint?.indexedDbNames.push(db.name);
        }
    } catch { /* 枚举能力受限 */ }
    refreshPluginResources(extensions);
    return extensions;
}
