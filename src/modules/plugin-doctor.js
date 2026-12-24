/**
 * 插件体检、负载排行与源码级存储归属分析中心 v1.3 (Plugin Doctor & Footprint Analyzer)
 * 升级特性：
 * - 零请求优先读取酒馆内存 extensions.js (extensionNames / getExtensionManifest)，避免重复拉取 manifest.json；
 * - 零请求聚合 PerformanceResourceTiming 统计各插件运行期加载资源体积、文件数与耗时；
 * - 静态反查全部已装扩展（含已禁用扩展）的 JS 源码（结果按版本哈希轻量缓存，不驻留源码字符串），精准提取其持有的 extension_settings / localStorage / IndexedDB 键名，彻底消除“目录名≠配置键名”的误判；
 * - 支持按综合负载 / 配置缓存 / 加载资源排序排行，并在物理卸载扩展时可选一键连带清理其遗留数据；
 * - 联动扫描【酒馆助手 (TavernHelper)】脚本中的重复与功能重叠项。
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
import { slashCommandRegistrations } from '../core/interceptors.js';
import { getSettings } from '../core/settings.js';
import { normalizeSkeletonName } from '../core/similarity.js';
import {
    confirmModal,
    createCheckboxRow,
    createFrameYielder,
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

const KNOWN_CONFLICT_RULES = [
    {
        id: 'self_world_cleanup',
        withSelf: true,
        severity: 'high',
        matchSlugs: ['st-extension-cleanup-world-lorebook', 'world-info-cleanup', 'cleanup-world-lorebook'],
        matchDisplayNames: ['世界书大扫除'],
        reason: '与【酒馆瘦身管家】的世界书分栏清理及“删除角色连带删除绑定世界书”功能重叠，同时开启会在删卡时弹出双份询问窗口。',
    },
    {
        id: 'self_chat_cleaner',
        withSelf: true,
        severity: 'medium',
        matchSlugs: ['st-chat-cleaner', 'sillytavern-chat-slimmer', 'chat-prune'],
        matchDisplayNames: ['会话瘦身', '聊天记录清理', '聊天瘦身'],
        reason: '与【酒馆瘦身管家】的会话瘦身功能重叠，建议只保留其一以避免同时写入同一份聊天存档。',
    },
    {
        id: 'group_memory_summarizers',
        withSelf: false,
        severity: 'medium',
        groupTitle: '多重聊天总结/记忆接管类扩展并存',
        matchSlugs: ['memorybooks', 'st-memory-books', 'qvink-memory', 'sillytavern-summarize-plus', 'auto-summarize'],
        matchDisplayNames: ['记忆书', '自动总结增强'],
        reason: '同时开启多个自动总结注入类插件可能在每轮回复后重复触发总结请求并互相污染上下文。',
    },
    {
        id: 'group_preset_managers',
        withSelf: false,
        severity: 'low',
        groupTitle: '多个预设切换管理器并存',
        matchSlugs: ['st-preset-manager', 'preset-switcher-plus'],
        matchDisplayNames: ['预设管理器'],
        reason: '功能重叠，同时挂载预设栏 DOM 可能导致按钮错位。',
    },
];

// 与本插件功能有交叉的常见酒馆助手脚本关键词
const OVERLAPPING_TH_SCRIPT_NAMES = ['会话瘦身', '美化分诊台', '世界书清理'];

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

/**
 * 若用户安装了酒馆助手 (TavernHelper)，扫描其中的脚本树，识别重复脚本及功能重叠脚本
 */
function scanTavernHelperScripts() {
    const th = getTavernHelper();
    if (typeof th?.getScriptTrees !== 'function') {
        return { available: false, scripts: [], findings: [] };
    }

    const scopes = [
        ['global', '全局助手脚本'],
        ['preset', '预设助手脚本'],
        ['character', '角色助手脚本'],
    ];
    const scripts = [];

    const walk = (nodes, scope, scopeLabel, folder = '') => {
        if (!Array.isArray(nodes)) return;
        for (const node of nodes) {
            if (node?.type === 'folder') {
                walk(node.scripts, scope, scopeLabel, node.name || '');
            } else if (node?.type === 'script' && node.id) {
                scripts.push({
                    id: String(node.id),
                    name: String(node.name || '未命名脚本'),
                    scope,
                    scopeLabel,
                    folder,
                    enabled: Boolean(node.enabled),
                });
            }
        }
    };

    for (const [scope, label] of scopes) {
        try {
            walk(th.getScriptTrees({ type: scope }), scope, label);
        } catch {}
    }

    const findings = [];

    // 1. 与本插件功能交叉的助手脚本提示
    const overlapScripts = scripts.filter(s =>
        OVERLAPPING_TH_SCRIPT_NAMES.some(kw => s.name.includes(kw)),
    );
    if (overlapScripts.length) {
        findings.push({
            id: 'th_self_overlap',
            category: '酒馆助手内功能重叠脚本',
            severity: 'medium',
            reason: '检测到酒馆助手中装有同类会话瘦身或美化清理脚本，本插件已原生集成对应核心能力，可按需关闭旧脚本减少重复挂载。',
            thScripts: overlapScripts,
        });
    }

    // 2. 酒馆助手内部同名重复安装的脚本
    const bySkel = new Map();
    for (const s of scripts) {
        const sk = `${s.scope}::${normalizeSkeletonName(s.name)}`;
        if (sk.endsWith('::')) continue;
        if (!bySkel.has(sk)) bySkel.set(sk, []);
        bySkel.get(sk).push(s);
    }
    for (const [sk, group] of bySkel) {
        if (group.length >= 2) {
            findings.push({
                id: `th_dup_${sk}`,
                category: '酒馆助手内重复脚本',
                severity: 'warn',
                reason: `同一作用域下重复导入了多份「${group[0].name}」脚本副本。`,
                thScripts: group,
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
        let manifest = typeof getMemoryManifest === 'function' ? getMemoryManifest(rawName) : null;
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
            version: String(manifest?.version || ''),
            homePage: String(manifest?.homePage || ''),
            jsEntry: String(manifest?.js || '').trim(),
            cssEntry: String(manifest?.css || '').trim(),
            generateInterceptor: String(manifest?.generate_interceptor || '').trim(),
            cleanHook: typeof manifest?.hooks?.clean === 'string' ? manifest.hooks.clean.trim() : '',
            requires,
            dependencies,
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
    const baseReport = analyzePluginConflicts(validExts);

    let ownershipMap = null;
    if (includeDeepCodeAudit || includeFootprint) {
        ownershipMap = await scanInstalledPluginStorageOwnership(validExts, {
            concurrency: 4,
            shouldAbort,
            onProgress: (done, total) => {
                const pct = 25 + (total > 0 ? Math.round((done / total) * 65) : 65);
                onProgress?.(pct, 100, `解析源码与存储归属 (${done}/${total})…`);
            },
        });
        if (shouldAbort?.()) return baseReport;
    }
    if (includeFootprint) {
        onProgress?.(92, 100, '汇总资源与存储占用…');
        collectPluginFootprintMetrics(validExts, ownershipMap);
    }
    if (includeDeepCodeAudit) {
        onProgress?.(96, 100, '审计命令冲突与拦截器…');
        const deepFindings = await runDeepRuntimeAndCodeAudit(validExts, ownershipMap);
        baseReport.findings.push(...deepFindings);
    }

    onProgress?.(100, 100, '插件体检完成');
    return baseReport;
}

function matchRule(rule, ext) {
    const slugLower = ext.folderSlug.toLowerCase();
    const dispLower = ext.displayName.toLowerCase();
    return rule.matchSlugs.some(s => slugLower.includes(s)) ||
        rule.matchDisplayNames.some(n => dispLower.includes(n.toLowerCase()));
}

function analyzePluginConflicts(extensions) {
    const findings = [];

    for (const ext of extensions) {
        // 严格保护酒馆官方内置核心扩展与本插件自身，绝不将其列入冲突禁用名单
        if (!ext.isThirdParty || ext.isSelf) continue;
        // 同一扩展命中多条规则时只报告首条，避免重复卡片与重复 id
        const rule = KNOWN_CONFLICT_RULES.find(r => r.withSelf && matchRule(r, ext));
        if (rule) {
            findings.push({
                id: `self_${ext.rawName}`,
                category: '与本瘦身插件重复/冲突',
                severity: rule.severity,
                reason: rule.reason,
                plugins: [ext],
            });
        }
    }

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
    const addDupGroup = (group, label) => {
        if (group.length < 2) return;
        const key = group.map(g => g.rawName).sort().join('||');
        if (reportedPairKeys.has(key)) return;
        reportedPairKeys.add(key);
        const plugins = group.filter(g => !g.isSelf);
        if (!plugins.length) return;
        findings.push({
            id: `dup_${key}`,
            category: '重复安装的扩展',
            severity: 'high',
            reason: `${label}：检测到安装了多份同名或同源仓库的扩展副本。`,
            plugins,
        });
    };

    for (const [, grp] of byDisplaySkel) addDupGroup(grp, `显示名称重复 (${grp[0].displayName})`);
    for (const [, grp] of byRepoUrl) addDupGroup(grp, 'Git 仓库来源相同');

    for (const rule of KNOWN_CONFLICT_RULES) {
        if (rule.withSelf) continue;
        const matched = extensions.filter(ext => ext.isThirdParty && !ext.isSelf && matchRule(rule, ext));
        // 规则描述的是「同时开启」的冲突：至少两个处于启用状态才报告
        if (matched.filter(ext => !ext.isDisabled).length >= 2) {
            findings.push({
                id: `grp_${rule.id}`,
                category: rule.groupTitle || '已知功能重叠组',
                severity: rule.severity,
                reason: rule.reason,
                plugins: matched,
            });
        }
    }

    // 实锤机制冲突 1：多个启用中的第三方扩展同时声明了 generate_interceptor 生成前拦截器
    const activeInterceptors = extensions.filter(
        ext => ext.isThirdParty && !ext.isDisabled && Boolean(ext.generateInterceptor),
    );
    if (activeInterceptors.length >= 2) {
        findings.push({
            id: 'code_generate_interceptors',
            category: '生成拦截器抢占 (generate_interceptor)',
            severity: 'high',
            reason: '以下启用扩展均接管了消息生成前钩子，同时开启易互相覆盖上下文或双发请求。',
            plugins: activeInterceptors.filter(e => !e.isSelf),
            extraLines: activeInterceptors.map(e => `${e.displayName} → ${e.generateInterceptor}()`),
        });
    }

    return { extensions, findings };
}

// ============================================================================
// 代码与运行期实锤冲突检测（斜杠命令覆盖 / 重复 DOM ID / 全局 CSS 越界抢占）
// ============================================================================

/**
 * 安全剥离 JS 源码中的块注释与行注释（完整保留字符串与模板字面量中的 `/*` / `//`，杜绝误吞中间代码）
 */
function stripJsCommentsPreserveStrings(jsCode) {
    if (typeof jsCode !== 'string' || !jsCode) return '';
    // 限制单文件静态正则扫描窗口上限 360KB，杜绝数 MB 压缩第三方打包库拖慢主线程
    const capped = jsCode.length > 360000 ? jsCode.slice(0, 360000) : jsCode;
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
            category: '同名斜杠命令覆盖冲突',
            severity: 'high',
            reason: '多个启用扩展注册了同名斜杠命令，后加载的会直接覆盖前一个导致命令失效。',
            plugins: actionable,
            extraLines: [`冲突命令：${grp.cmds.slice(0, 8).join('、')}（涉及：${names}）`],
        });
    }
    return findings;
}

/**
 * 检测页面已挂载 DOM 中的重复 ID 碰撞（排除 template 与酒馆原生 _template 原型容器）
 */
function auditDomIdCollisions(doc, extensions = []) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const activeThirdParty = extensions.filter(e => e.isThirdParty && !e.isDisabled);
    const byId = new Map();

    for (const el of doc.querySelectorAll('[id]')) {
        const id = String(el.id || '').trim();
        if (!id) continue;
        if (typeof el.closest === 'function' && el.closest('template, #templates, [id$="_template"], svg defs')) {
            continue;
        }
        if (!byId.has(id)) byId.set(id, []);
        byId.get(id).push(el);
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
        // 仅关注扩展高频挂载容器或命中第三方扩展特征的重复 ID，避免酒馆旧面板无关小控件误报
        const inExtZone = els.some(el => typeof el.closest === 'function'
            && el.closest('#extensions_settings, #extensions_settings2, #extensionsMenu, #top-settings-holder, #form_sheld'));
        const idNorm = id.toLowerCase().replace(/[^a-z0-9]/g, '');
        const hitExts = [];
        for (const st of slugTokens) {
            if (idNorm.includes(st.norm) || els.some(el => String(el.className || '').toLowerCase().includes(st.rawLower))) {
                hitExts.push(st.ext);
            }
        }
        if (!inExtZone && !hitExts.length) continue;

        for (const ext of hitExts) {
            if (!ext.isSelf) matchedPlugins.set(ext.rawName, ext);
        }
        collisionLines.push(`#${id}（页面重复 ${els.length} 处）`);
    }

    if (!collisionLines.length) return [];
    return [{
        id: 'runtime_dom_duplicate_ids',
        category: '页面重复 DOM ID 碰撞',
        severity: 'medium',
        reason: '页面扩展挂载区存在相同 ID 的重复节点，可能导致点击失灵或事件绑错对象。',
        plugins: [...matchedPlugins.values()],
        extraLines: collisionLines.slice(0, 10),
    }];
}

const CORE_ST_SELECTORS = new Set([
    'body', 'html', '#sheld', '#chat', '#form_sheld', '#send_form', '#send_textarea',
    '#leftsendform', '#rightsendform', '.mes', '.mes_text', '#top-bar',
    '#top-settings-holder', '#extensionsmenu',
]);
const CRITICAL_LAYOUT_PROP_RE = /^(?:display|position|visibility|opacity|pointer-events|z-index|width|max-width|min-width|height|max-height|overflow|overflow-y|transform|inset|top|bottom|left|right)$/i;

/**
 * 检测启用中第三方扩展 style.css 的全局越界 `!important` 篡改与多插件同选择器属性互抢
 */
function auditExtensionCssConflicts(styleSheets, extensions = []) {
    if (!styleSheets) return [];
    const activeBySlug = new Map();
    for (const ext of extensions) {
        if (ext.isThirdParty && !ext.isDisabled) {
            activeBySlug.set(ext.folderSlug.toLowerCase(), ext);
        }
    }

    const hijackByExt = new Map(); // rawName -> { ext, details: Set<string> }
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
        for (const rule of Array.from(rules)) {
            if (!rule?.selectorText || !rule?.style) continue;
            const selectors = String(rule.selectorText).split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
            const props = Array.from(rule.style);
            if (!props.length) continue;

            for (const sel of selectors) {
                const selLower = sel.toLowerCase();
                const selNorm = selLower.replace(/[^a-z0-9]/g, '');
                // 跳过带有插件自身命名空间前缀的安全选择器（如 .sts-xxx 或 #my-plugin-xxx）
                if ((slugNorm.length >= 3 && selNorm.includes(slugNorm)) || /\bsts-/.test(selLower)) continue;

                const isBareCore = CORE_ST_SELECTORS.has(selLower);
                for (const prop of props) {
                    const pLower = String(prop || '').toLowerCase();
                    if (!CRITICAL_LAYOUT_PROP_RE.test(pLower)) continue;

                    if (isBareCore && !ext.isSelf) {
                        const prio = typeof rule.style.getPropertyPriority === 'function'
                            ? rule.style.getPropertyPriority(prop)
                            : '';
                        if (prio === 'important') {
                            if (!hijackByExt.has(ext.rawName)) hijackByExt.set(ext.rawName, { ext, details: new Set() });
                            hijackByExt.get(ext.rawName).details.add(`${ext.displayName}：${sel} { ${pLower}: !important }`);
                        }
                    }

                    // 记录多个第三方插件同时对同一非私有选择器改写同一关键布局属性
                    const spKey = `${selLower}@@${pLower}`;
                    if (!sharedSelectorProps.has(spKey)) sharedSelectorProps.set(spKey, new Map());
                    sharedSelectorProps.get(spKey).set(ext.rawName, ext);
                }
            }
        }
    }

    const findings = [];

    const clashPlugins = new Map();
    const clashLines = [];
    for (const [spKey, extMap] of sharedSelectorProps.entries()) {
        if (extMap.size < 2) continue;
        const exts = [...extMap.values()];
        const actionable = exts.filter(e => !e.isSelf);
        if (!actionable.length) continue;
        for (const e of actionable) clashPlugins.set(e.rawName, e);
        const [sel, prop] = spKey.split('@@');
        clashLines.push(`${sel} → ${prop}（${exts.map(e => e.displayName).join(' vs ')}）`);
    }
    if (clashLines.length > 0) {
        findings.push({
            id: 'runtime_css_multi_clash',
            category: '多插件 CSS 样式互抢',
            severity: 'medium',
            reason: '多个启用扩展的 CSS 同时改写了同一界面节点的相同布局属性，易引发排版错位或按钮被遮挡。',
            plugins: [...clashPlugins.values()],
            extraLines: clashLines.slice(0, 8),
        });
    }

    if (hijackByExt.size > 0) {
        const plugins = [...hijackByExt.values()].map(x => x.ext);
        const lines = [...hijackByExt.values()].flatMap(x => [...x.details]);
        findings.push({
            id: 'runtime_css_core_hijack',
            category: '插件 CSS 强改酒馆核心容器 (!important)',
            severity: 'medium',
            reason: '检测到扩展样式表未加自身前缀，直接用 !important 强改酒馆核心节点布局。',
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

// 会话级轻量摘要缓存：仅缓存提取出的极小键名数组（不保留任何源码字符串），总内存 < 4KB
const extSourceSummaryCache = new Map();

async function analyzeSingleExtensionSourceCached(ext) {
    const cacheKey = `${ext.rawName}@${ext.version || ''}:${ext.jsEntry || ''}`;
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
            ],
            localStoragePrefixes: ['st_slimmer_'],
            indexedDbNames: [],
            indexedDbPrefixes: [],
            codeBytes: 0,
        };
        extSourceSummaryCache.set(cacheKey, selfSummary);
        return selfSummary;
    }

    try {
        const entryClean = ext.jsEntry.replace(/^\.?\//, '');
        const baseUrl = `/scripts/extensions/${ext.manifestPath}`;
        const entryCode = await apiGet(`${baseUrl}/${entryClean}`, { rawText: true, timeoutMs: 5000 }).catch(() => '');
        if (!entryCode) return summary;

        const codes = [entryCode];
        // 同时匹配静态 import from './...' 与动态按需 import('./...') 一级本地模块（上限 8 个）
        const relRe = /(?:from\s+|import\s*\(\s*)['"](\.[^'"]+\.m?js)['"]/g;
        const subPaths = new Set();
        let m;
        while ((m = relRe.exec(entryCode)) !== null && subPaths.size < 8) {
            const subClean = m[1].replace(/^\.\//, '');
            if (!subClean.includes('..')) subPaths.add(subClean);
        }
        if (subPaths.size > 0) {
            const entryDir = entryClean.includes('/') ? entryClean.slice(0, entryClean.lastIndexOf('/') + 1) : '';
            await runBoundedPool([...subPaths], async (sp) => {
                const sc = await apiGet(`${baseUrl}/${entryDir}${sp}`, { rawText: true, timeoutMs: 4000 }).catch(() => '');
                if (sc) codes.push(sc);
            }, { concurrency: 3 });
        }

        const yieldIfNeeded = createFrameYielder(12);
        const cmds = new Set();
        const sKeys = new Set();
        const lsKeys = new Set();
        const lsPfx = new Set();
        const idbNames = new Set();
        const idbPfx = new Set();
        let totalCodeBytes = 0;

        for (const src of codes) {
            totalCodeBytes += byteLength(src);
            const strippedSrc = stripJsCommentsPreserveStrings(src);
            for (const c of extractSlashCommandsFromJsSource(strippedSrc, true)) cmds.add(c);
            const storage = extractStorageKeysFromJsSource(strippedSrc, true);
            for (const k of storage.settingsKeys) sKeys.add(k);
            for (const k of storage.localStorageKeys) lsKeys.add(k);
            for (const p of storage.localStoragePrefixes) lsPfx.add(p);
            for (const n of storage.indexedDbNames) idbNames.add(n);
            for (const p of storage.indexedDbPrefixes) idbPfx.add(p);
            await yieldIfNeeded();
        }

        summary.slashCommands = [...cmds];
        summary.settingsKeys = [...sKeys];
        summary.localStorageKeys = [...lsKeys];
        summary.localStoragePrefixes = [...lsPfx];
        summary.indexedDbNames = [...idbNames];
        summary.indexedDbPrefixes = [...idbPfx];
        summary.codeBytes = totalCodeBytes;

        if (extSourceSummaryCache.size > 160) {
            const oldest = extSourceSummaryCache.keys().next().value;
            extSourceSummaryCache.delete(oldest);
        }
        extSourceSummaryCache.set(cacheKey, summary);
    } catch {}

    return summary;
}

/**
 * 扫描全部已安装第三方扩展（包含当前已关闭的扩展！）的存储键归属摘要，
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
        const dNorm = normPluginKey(dStr);
        for (const pm of pluginMatchers) {
            if (pm.exactIdbLower.has(dLower)) return pm.ext;
            if (pm.idbPrefixesLower.some(p => dLower.startsWith(p))) return pm.ext;
        }
        for (const pm of pluginMatchers) {
            if (pm.tokens.some(tk => dLower === tk || dLower.startsWith(`${tk}_`) || dLower.startsWith(`${tk}-`))) {
                return pm.ext;
            }
            if (dNorm && pm.normTokens.some(nt => nt.length >= 4 && (dNorm === nt || dNorm.includes(nt)))) {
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

    // 1. 合并运行期捕获 + 缓存的源码提取斜杠命令表（仅比对当前启用中的第三方扩展）
    const cmdMap = new Map();
    for (const [cmd, set] of slashCommandRegistrations.entries()) {
        cmdMap.set(cmd, new Set(set));
    }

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

    // 2. 页面重复 DOM ID 碰撞与 CSS 越界互抢
    if (typeof document !== 'undefined') {
        out.push(...auditDomIdCollisions(document, extensions));
        out.push(...auditExtensionCssConflicts(document.styleSheets, extensions));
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
}

/**
 * 检查本插件是否有 Git 远端更新，有更新时询问并一键调用酒馆原生 /api/extensions/update 拉取
 */
export async function checkAndUpdateSelfExtension() {
    let folderName = SELF_FOLDER_NAME || EXTENSION_ID;
    let isGlobal = false;

    try {
        const extMod = await safeImport(EXTENSIONS_CORE_MODULE);
        if (Array.isArray(extMod?.extensionNames) && extMod.extensionNames.length > 0) {
            const hitName = extMod.extensionNames.find(n => isSelfFolder(cleanFolderSlug(n)));
            if (hitName) {
                folderName = cleanFolderSlug(hitName) || folderName;
                isGlobal = extMod.extensionTypes?.[hitName] === 'global';
            }
        } else {
            const discovered = await apiGet('/api/extensions/discover');
            if (Array.isArray(discovered)) {
                const hit = discovered.find((item) => {
                    const rawName = String((typeof item === 'string' ? item : item?.name) || '').trim();
                    return isSelfFolder(cleanFolderSlug(rawName));
                });
                if (hit) {
                    const rawName = String((typeof hit === 'string' ? hit : hit.name) || '').trim();
                    folderName = cleanFolderSlug(rawName) || folderName;
                    isGlobal = hit.type === 'global';
                }
            }
        }
    } catch {}

    const ver = await apiPost('/api/extensions/version', {
        extensionName: folderName,
        global: isGlobal,
    }, { timeoutMs: 45000 });

    if (!ver || (!ver.currentCommitHash && !ver.remoteUrl)) {
        notify('warning', '插件目录不是 Git 克隆安装的，无法在线检查更新。请在「管理扩展 → 安装扩展」通过 Git 地址重新安装，或手动覆盖文件夹。');
        return;
    }

    const shortHash = String(ver.currentCommitHash || '').slice(0, 7);
    const branchInfo = ver.currentBranchName ? ` (${ver.currentBranchName}${shortHash ? ' @ ' + shortHash : ''})` : '';

    if (ver.isUpToDate) {
        notify('success', `已是最新版本${branchInfo}`);
        return;
    }

    const ok = await confirmModal({
        title: '发现新版本',
        messageHtml: `远端仓库有新提交${escapeHtml(branchInfo)}。<br>立即拉取更新？完成后刷新网页生效。`,
        confirmText: '立即更新',
        cancelText: '稍后再说',
    });
    if (!ok) return;

    const updated = await apiPost('/api/extensions/update', {
        extensionName: folderName,
        global: isGlobal,
    }, { timeoutMs: 90000 });

    const newHash = updated?.shortCommitHash || '';
    const reloadNow = await confirmModal({
        title: '插件更新完成',
        messageHtml: `已更新至最新提交${newHash ? ` (<code>${escapeHtml(newHash)}</code>)` : ''}。<br>立即刷新页面使新版生效？`,
        confirmText: '立即刷新页面',
        cancelText: '稍后手动刷新',
    });
    if (reloadNow && typeof location !== 'undefined') {
        location.reload();
    }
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

let cachedDoctorState = null;

/**
 * 原地渲染「插件冲突体检与负载排行」视图（首次手动点击体检 + 实时进度条 + 会话缓存）
 */
export async function renderPluginDoctorView(body, footer, { onClose, forceScan = false } = {}) {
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
        report = nextReport;
        thReport = scanTavernHelperScripts();
        cachedDoctorState = { report, thReport };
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
            const cls = fp.resourceBytes >= 1024 * 1024 ? 'sts-badge-danger' : (fp.resourceBytes >= 300 * 1024 ? 'sts-badge-warn' : '');
            const timeHint = fp.durationMs >= 80 ? ` · ${fp.durationMs}ms` : '';
            badges.push(`<span class="sts-badge ${cls}" title="本次页面会话实际加载的该插件静态资源总大小与文件数">资源 ${formatBytes(fp.resourceBytes)} (${fp.resourceCount}文件${timeHint})</span>`);
        } else if (fp.sourceCodeBytes > 0) {
            badges.push(`<span class="sts-badge" title="入口及一级本地模块 JS 源码体积${ext.isDisabled ? '（已关闭，当前未加载运行）' : ''}">脚本 ${formatBytes(fp.sourceCodeBytes)}</span>`);
        }
        if (fp.settingsBytes > 0) {
            const cls = fp.settingsBytes >= 500 * 1024 ? 'sts-badge-danger' : (fp.settingsBytes >= 100 * 1024 ? 'sts-badge-warn' : '');
            badges.push(`<span class="sts-badge ${cls}" title="settings.json 配置键：${escapeHtml(fp.matchedSettingKeys.join(', '))}">配置 ${formatBytes(fp.settingsBytes)}</span>`);
        }
        if (fp.localStorageBytes > 0) {
            const cls = fp.localStorageBytes >= 500 * 1024 ? 'sts-badge-danger' : (fp.localStorageBytes >= 100 * 1024 ? 'sts-badge-warn' : '');
            badges.push(`<span class="sts-badge ${cls}" title="浏览器 localStorage 键：${escapeHtml(fp.matchedLsKeys.slice(0, 6).join(', '))}">本地缓存 ${formatBytes(fp.localStorageBytes)}</span>`);
        }
        if (fp.indexedDbNames?.length > 0) {
            badges.push(`<span class="sts-badge" title="源码声明使用的 IndexedDB 数据库：${escapeHtml(fp.indexedDbNames.join(', '))}">IndexedDB×${fp.indexedDbNames.length}</span>`);
        }
        if (ext.cleanHook) {
            badges.push(`<span class="sts-badge sts-badge-good" title="该插件提供官方 manifest.hooks.clean 数据清理钩子">含清理钩子</span>`);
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
        t1.textContent = `冲突诊断 (${totalFindings})`;
        const t2 = document.createElement('button');
        t2.type = 'button';
        t2.className = `sts-tab ${viewTab === 'all' ? 'active' : ''}`;
        t2.textContent = `扩展与负载 (${thirdParties.length})`;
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

            const actSel = document.createElement('select');
            actSel.className = 'sts-select sts-action-select';
            actSel.dataset.rawName = ext.rawName;
            actSel.title = '点击选择对该扩展的操作，选好后点底部「执行操作」生效';
            const curVal = actionMap.get(ext.rawName) || 'keep';
            const options = [['keep', '选择操作']];
            if (!ext.isDisabled) options.push(['disable', '仅关闭']);
            else options.push(['enable', '重新开启']);
            if (ext.isThirdParty && !ext.isSelf) options.push(['delete', '直接卸载']);

            for (const [v, l] of options) {
                const o = document.createElement('option');
                o.value = v;
                o.textContent = l;
                if (curVal === v) o.selected = true;
                actSel.appendChild(o);
            }
            const syncSelectVisual = (sel) => {
                const v = sel.value;
                sel.classList.toggle('is-warn', v === 'disable');
                sel.classList.toggle('is-good', v === 'enable');
                sel.classList.toggle('is-danger', v === 'delete');
                if (sel.options[0]) {
                    sel.options[0].textContent = v === 'keep' ? '选择操作' : '取消选择（不处理）';
                }
            };
            syncSelectVisual(actSel);
            actSel.onchange = () => {
                if (actSel.value === 'keep') actionMap.delete(ext.rawName);
                else actionMap.set(ext.rawName, actSel.value);
                syncSelectVisual(actSel);
                for (const other of stage.querySelectorAll('select[data-raw-name]')) {
                    if (other !== actSel && other.dataset.rawName === ext.rawName) {
                        other.value = actSel.value;
                        syncSelectVisual(other);
                    }
                }
                updateFooterState();
            };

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
                okCard.textContent = '未发现冲突或重复安装。可在「扩展与负载」查看各插件占用。';
                stage.appendChild(okCard);
            } else {
                for (const f of report.findings) {
                    const { card, list } = makeFindingCard(f.category, f.severity === 'high' ? 'danger' : 'warn', f.reason, f.extraLines);
                    for (const ext of (f.plugins || [])) list.appendChild(renderPluginActionRow(ext));
                    if (!f.plugins?.length) list.remove();
                    stage.appendChild(card);
                }
                for (const tf of thReport.findings) {
                    const { card, list } = makeFindingCard(tf.category, 'warn', tf.reason);
                    for (const sc of tf.thScripts) list.appendChild(renderThScriptRow(sc));
                    stage.appendChild(card);
                }
            }
        } else {
            const allThirdWithSelf = report.extensions.filter(e => e.isThirdParty);
            const activeCnt = thirdParties.filter(e => !e.isDisabled).length;
            const sumResBytes = allThirdWithSelf.reduce((s, e) => s + (e.footprint?.resourceBytes || 0), 0);
            const sumResFiles = allThirdWithSelf.reduce((s, e) => s + (e.footprint?.resourceCount || 0), 0);
            const sumSetBytes = allThirdWithSelf.reduce((s, e) => s + (e.footprint?.settingsBytes || 0), 0);
            const sumLsBytes = allThirdWithSelf.reduce((s, e) => s + (e.footprint?.localStorageBytes || 0), 0);

            const selfFp = selfExt?.footprint;
            const selfNote = selfFp
                ? ` ｜ 本管家自身：资源 ${formatBytes(selfFp.resourceBytes || selfFp.sourceCodeBytes)} (${selfFp.resourceCount || 1}文件, 按需懒加载) · 配置 ${formatBytes(selfFp.settingsBytes)}${selfFp.localStorageBytes ? ` · 缓存 ${formatBytes(selfFp.localStorageBytes)}` : ''}`
                : '';

            const summaryCard = document.createElement('div');
            summaryCard.className = 'sts-card';
            summaryCard.innerHTML = `
                <div style="font-size:13px;font-weight:600;margin-bottom:4px;">
                    第三方扩展总负载：已加载 <strong>${formatBytes(sumResBytes)}</strong>（${sumResFiles} 个文件） · 配置 <strong>${formatBytes(sumSetBytes)}</strong> · 本地缓存 <strong>${formatBytes(sumLsBytes)}</strong>
                </div>
                <div class="sts-hint">其他扩展：启用 ${activeCnt} / 已关闭 ${thirdParties.length - activeCnt}${escapeHtml(selfNote)}</div>
                <div class="sts-hint" style="margin-top:3px;font-size:11.5px;opacity:0.82;">注：此处统计的是网页当前加载的前端资源、配置与浏览器缓存，非插件文件夹磁盘大小。</div>
            `;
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

            const sortSel = document.createElement('select');
            sortSel.className = 'sts-select';
            for (const [sVal, sLabel] of [
                ['total_desc', '排序：综合占用 ↓'],
                ['data_desc', '排序：配置+缓存 ↓'],
                ['resource_desc', '排序：加载资源 ↓'],
                ['name_asc', '排序：名称 A→Z'],
            ]) {
                const o = document.createElement('option');
                o.value = sVal;
                o.textContent = sLabel;
                if (sortMode === sVal) o.selected = true;
                sortSel.appendChild(o);
            }
            sortSel.onchange = () => { sortMode = sortSel.value; render(); };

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
                    await rescan(true);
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
                await rescan(true);
            } finally {
                busy = false;
                if (stage.isConnected) render();
            }
        };

        updateFooterState();
        actions.append(rescanBtn, applyBtn);
        footer.append(statusSpan, actions);
    }

    if (report && !forceScan) {
        render();
        return () => { activeAbort?.(); };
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
        const report = await scanAllInstalledExtensions({ thirdPartyOnly: true, activeOnly: true });
        const activeSelfConflicts = report.findings.filter(
            f => f.category === '与本瘦身插件重复/冲突' && f.plugins.some(p => !p.isDisabled),
        );
        if (!activeSelfConflicts.length) return;

        const names = [...new Set(activeSelfConflicts.flatMap(f => f.plugins.filter(p => !p.isDisabled).map(p => p.displayName)))];
        const openNow = await confirmModal({
            title: '检测到功能重复的插件',
            messageHtml: `以下已开启插件与【酒馆瘦身管家】功能重叠：<br><strong>${escapeHtml(names.join('、'))}</strong><br><br>打开插件体检处理？`,
            confirmText: '打开处理',
            cancelText: '暂不处理',
        });
        if (openNow) await openPluginDoctorModal();
    } catch (err) {
        console.debug('[ST-Slimmer] 启动插件自检跳过:', err?.message || err);
    }
}
