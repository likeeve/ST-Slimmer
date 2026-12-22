/**
 * 插件冲突与重复体检中心 v1.2 (Plugin & TavernHelper Script Doctor)
 * 升级特性：
 * - 扫描酒馆原生扩展 (/api/extensions/discover) 的同源重复、已知功能冲突（支持纯扫描、仅禁用、或物理卸载）
 * - 吸收 ST-TokenLens 经验：同时联动扫描【酒馆助手 (TavernHelper)】全局/预设/角色脚本中的同名重复脚本及与本插件功能重叠脚本（如旧版《会话瘦身》《美化分诊台》），支持面板内一键直接开关！
 */

import {
    apiGet,
    apiPost,
    escapeHtml,
    EXTENSION_ID,
    getSTContext,
    isGenerating,
    notify,
} from '../core/context.js';
import { getSettings } from '../core/settings.js';
import { normalizeSkeletonName } from '../core/similarity.js';
import { confirmModal, openModal } from '../core/ui-modal.js';

export const KNOWN_CONFLICT_RULES = [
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
const SELF_FOLDER_SLUG = (() => {
    try {
        const path = decodeURIComponent(new URL(import.meta.url).pathname);
        const m = path.match(/\/scripts\/extensions\/third-party\/([^/]+)\//i);
        return m ? m[1].toLowerCase() : '';
    } catch {
        return '';
    }
})();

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
export function scanTavernHelperScripts() {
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
export async function setTavernHelperScriptEnabled(scope, scriptId, nextEnabled) {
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

export async function scanAllInstalledExtensions({ thirdPartyOnly = false, activeOnly = false } = {}) {
    const ctx = getSTContext();
    const disabledList = Array.isArray(ctx?.extensionSettings?.disabledExtensions)
        ? ctx.extensionSettings.disabledExtensions
        : [];
    const disabledSet = new Set(disabledList);

    let discovered = [];
    try {
        const res = await apiGet('/api/extensions/discover');
        if (Array.isArray(res)) discovered = res;
    } catch (err) {
        throw new Error(`无法读取扩展列表 (/api/extensions/discover)：${err.message}`);
    }

    const extensions = await Promise.all(discovered.map(async (item) => {
        const rawName = String((typeof item === 'string' ? item : item?.name) || '').trim();
        if (!rawName) return null;
        const isThirdParty = Boolean(
            (rawName.startsWith('third-party/') || item?.type === 'local' || item?.type === 'global')
            && !['system', 'builtin'].includes(item?.type),
        );
        if (thirdPartyOnly && !isThirdParty) return null;
        const folderSlug = cleanFolderSlug(rawName);
        const isSelf = isSelfFolder(folderSlug);
        const isDisabled = disabledSet.has(rawName) || disabledSet.has(`third-party/${folderSlug}`);
        if (activeOnly && isDisabled) return null;

        let manifest = {};
        try {
            const manifestPath = rawName.split('/').map(encodeURIComponent).join('/');
            manifest = (await apiGet(`/scripts/extensions/${manifestPath}/manifest.json`, { timeoutMs: 8000 })) || {};
        } catch {}

        return {
            rawName,
            folderSlug,
            type: item?.type || (rawName.startsWith('third-party/') ? 'local' : 'system'),
            isThirdParty,
            isSelf,
            isDisabled,
            displayName: String(manifest?.display_name || folderSlug),
            author: String(manifest?.author || ''),
            version: String(manifest?.version || ''),
            homePage: String(manifest?.homePage || ''),
            requires: Array.isArray(manifest?.requires)
                ? manifest.requires.map(r => cleanFolderSlug(r).toLowerCase()).filter(Boolean)
                : [],
        };
    }));

    return analyzePluginConflicts(extensions.filter(Boolean));
}

function matchRule(rule, ext) {
    const slugLower = ext.folderSlug.toLowerCase();
    const dispLower = ext.displayName.toLowerCase();
    return rule.matchSlugs.some(s => slugLower.includes(s)) ||
        rule.matchDisplayNames.some(n => dispLower.includes(n.toLowerCase()));
}

export function analyzePluginConflicts(extensions) {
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

    return { extensions, findings };
}

export function setExtensionDisabledState(rawName, shouldDisable, isThirdParty = true) {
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
 * 检查待关闭或卸载的扩展是否被其他仍处于启用状态的扩展声明在 manifest.requires 中依赖
 */
function findReverseDependencyWarnings(targetExts, allExtensions) {
    const targetSlugs = new Set(targetExts.map(e => e.folderSlug.toLowerCase()));
    const warnings = [];
    for (const other of allExtensions) {
        if (other.isDisabled || targetSlugs.has(other.folderSlug.toLowerCase())) continue;
        if (!Array.isArray(other.requires) || !other.requires.length) continue;
        for (const t of targetExts) {
            if (other.requires.includes(t.folderSlug.toLowerCase())) {
                warnings.push(`启用中的「${other.displayName}」依赖「${t.displayName}」`);
            }
        }
    }
    return warnings;
}

export async function uninstallThirdPartyExtension(ext) {
    if (!ext.isThirdParty || ext.isSelf) {
        throw new Error('内置核心扩展或本插件自身不支持直接卸载');
    }
    await apiPost('/api/extensions/delete', {
        extensionName: ext.folderSlug,
        global: ext.type === 'global',
    });
    try { setExtensionDisabledState(ext.rawName, false); } catch {}
}

/**
 * 检查本插件是否有 Git 远端更新，有更新时询问并一键调用酒馆原生 /api/extensions/update 拉取
 */
export async function checkAndUpdateSelfExtension() {
    let folderName = EXTENSION_ID;
    let isGlobal = false;
    try {
        const rawUrl = decodeURIComponent(new URL(import.meta.url).pathname);
        const m = rawUrl.match(/\/scripts\/extensions\/third-party\/([^/]+)\//i);
        if (m?.[1]) folderName = m[1];
    } catch {}

    try {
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
    } catch {}

    const ver = await apiPost('/api/extensions/version', {
        extensionName: folderName,
        global: isGlobal,
    }, { timeoutMs: 45000 });

    if (!ver || (!ver.currentCommitHash && !ver.remoteUrl)) {
        notify('warning', '当前插件目录不是通过 Git 克隆安装的（无 .git 仓库），无法在线检查更新，请通过「管理扩展 → 安装扩展」从 Git 地址安装或手动覆盖文件夹。');
        return;
    }

    const shortHash = String(ver.currentCommitHash || '').slice(0, 7);
    const branchInfo = ver.currentBranchName ? ` (${ver.currentBranchName}${shortHash ? ' @ ' + shortHash : ''})` : '';

    if (ver.isUpToDate) {
        notify('success', `已是最新版本${branchInfo}`);
        return;
    }

    const ok = await confirmModal({
        title: '🔄 发现新版本可更新',
        messageHtml: `检测到远端仓库有新提交${escapeHtml(branchInfo)}。<br><br>是否立即拉取更新？更新完成后刷新网页即可生效。`,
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
        title: '✅ 插件更新完成',
        messageHtml: `已成功更新至最新提交${newHash ? ` (<code>${escapeHtml(newHash)}</code>)` : ''}。<br>是否立即刷新页面使新版生效？`,
        confirmText: '立即刷新页面',
        cancelText: '稍后手动刷新',
    });
    if (reloadNow && typeof location !== 'undefined') {
        location.reload();
    }
}

/**
 * 原地渲染「插件与助手脚本冲突体检」视图
 */
export async function renderPluginDoctorView(body, footer, { onClose } = {}) {
    body.innerHTML = `<div class="sts-view-stage sts-empty">正在扫描已安装扩展与酒馆助手脚本…</div>`;
    footer.replaceChildren();

    let report;
    let thReport = { available: false, scripts: [], findings: [] };
    try {
        report = await scanAllInstalledExtensions();
        thReport = scanTavernHelperScripts();
    } catch (err) {
        body.innerHTML = `<div class="sts-alert sts-alert-danger">${escapeHtml(err?.message || err)}</div>`;
        return;
    }

    const actionMap = new Map();
    let viewTab = 'findings';
    let busy = false;

    // 重新扫描（扩展 + 酒馆助手脚本），失败时保留旧结果并提示，避免未捕获的 Promise 异常
    async function rescan() {
        try {
            report = await scanAllInstalledExtensions();
        } catch (err) {
            notify('error', err?.message || String(err));
        }
        thReport = scanTavernHelperScripts();
    }

    function makeFindingCard(category, badgeType, reason) {
        const card = document.createElement('div');
        card.className = 'sts-card';
        card.innerHTML = `
            <div class="sts-list-title" style="margin-bottom:4px;"><span class="sts-badge sts-badge-${badgeType}">${escapeHtml(category)}</span></div>
            <div class="sts-hint" style="margin-bottom:8px;">${escapeHtml(reason)}</div>
        `;
        const list = document.createElement('div');
        list.className = 'sts-list';
        card.appendChild(list);
        return { card, list };
    }

    function render() {
        body.replaceChildren();
        footer.replaceChildren();

        const thirdParties = report.extensions.filter(e => e.isThirdParty && !e.isSelf);
        const totalFindings = report.findings.length + thReport.findings.length;
        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';

        const tabs = document.createElement('div');
        tabs.className = 'sts-tabs';
        const t1 = document.createElement('button');
        t1.type = 'button';
        t1.className = `sts-tab ${viewTab === 'findings' ? 'active' : ''}`;
        t1.textContent = `⚠️ 冲突诊断 (${totalFindings})`;
        const t2 = document.createElement('button');
        t2.type = 'button';
        t2.className = `sts-tab ${viewTab === 'all' ? 'active' : ''}`;
        t2.textContent = `🧩 第三方扩展 (${thirdParties.length})`;
        t1.onclick = () => { viewTab = 'findings'; render(); };
        t2.onclick = () => { viewTab = 'all'; render(); };
        tabs.append(t1, t2);
        stage.appendChild(tabs);

        const renderPluginActionRow = (ext) => {
            const row = document.createElement('div');
            row.className = 'sts-list-item';
            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(ext.displayName)}</span>
                    ${ext.version ? `<span class="sts-badge">v${escapeHtml(ext.version)}</span>` : ''}
                    ${ext.isDisabled ? `<span class="sts-badge sts-badge-warn">已关闭</span>` : `<span class="sts-badge sts-badge-good">启用中</span>`}
                </div>
                <div class="sts-list-sub">${escapeHtml(ext.folderSlug)}${ext.author ? ` ｜ ${escapeHtml(ext.author)}` : ''}</div>
            `;

            const actSel = document.createElement('select');
            actSel.className = 'sts-select';
            actSel.dataset.rawName = ext.rawName;
            const curVal = actionMap.get(ext.rawName) || 'keep';
            const options = [['keep', '不操作']];
            if (!ext.isDisabled) options.push(['disable', '⏸ 仅关闭']);
            else options.push(['enable', '▶️ 重新开启']);
            if (ext.isThirdParty && !ext.isSelf) options.push(['delete', '🗑️ 直接卸载']);

            for (const [v, l] of options) {
                const o = document.createElement('option');
                o.value = v;
                o.textContent = l;
                if (curVal === v) o.selected = true;
                actSel.appendChild(o);
            }
            actSel.onchange = () => {
                if (actSel.value === 'keep') actionMap.delete(ext.rawName);
                else actionMap.set(ext.rawName, actSel.value);
                // 同一扩展可能同时出现在多张诊断卡片中，同步其余下拉框的显示值
                for (const other of stage.querySelectorAll('select[data-raw-name]')) {
                    if (other !== actSel && other.dataset.rawName === ext.rawName) other.value = actSel.value;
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
            const infoAlert = document.createElement('div');
            infoAlert.className = 'sts-alert';
            infoAlert.textContent = '支持纯扫描不操作；也可为冲突扩展选择「仅关闭」或「直接卸载」（若装有酒馆助手也会一并检测同类脚本）。';
            stage.appendChild(infoAlert);

            if (!totalFindings) {
                // 注意：不可用 stage.innerHTML += …，否则会重建标签按钮并丢失其点击事件
                const okCard = document.createElement('div');
                okCard.className = 'sts-card sts-empty';
                okCard.textContent = '✅ 未发现冲突或重复安装的插件与脚本！';
                stage.appendChild(okCard);
            } else {
                for (const f of report.findings) {
                    const { card, list } = makeFindingCard(f.category, f.severity === 'high' ? 'danger' : 'warn', f.reason);
                    for (const ext of f.plugins) list.appendChild(renderPluginActionRow(ext));
                    stage.appendChild(card);
                }
                for (const tf of thReport.findings) {
                    const { card, list } = makeFindingCard(tf.category, 'warn', tf.reason);
                    for (const sc of tf.thScripts) list.appendChild(renderThScriptRow(sc));
                    stage.appendChild(card);
                }
            }
        } else {
            const list = document.createElement('div');
            list.className = 'sts-list';
            if (!thirdParties.length) {
                const empty = document.createElement('div');
                empty.className = 'sts-empty';
                empty.textContent = '当前没有安装其他第三方扩展。';
                list.appendChild(empty);
            } else {
                for (const ext of thirdParties) list.appendChild(renderPluginActionRow(ext));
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
        rescanBtn.textContent = '🔄 重扫';
        rescanBtn.onclick = async () => {
            if (busy) return;
            busy = true;
            rescanBtn.disabled = true;
            applyBtn.disabled = true;
            rescanBtn.textContent = '扫描中…';
            try {
                actionMap.clear();
                await rescan();
            } finally {
                busy = false;
                if (stage.isConnected) render();
            }
        };

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'sts-btn';
        closeBtn.textContent = '关闭';
        closeBtn.onclick = () => onClose?.();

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
                        title: '⚠️ 检测到插件依赖关系',
                        messageHtml: `以下启用中的扩展声明依赖你正准备关闭的插件：<ul style="margin:6px 0;padding-left:20px;">${depWarnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>是否仍要继续关闭？`,
                        confirmText: '仍要关闭',
                        danger: true,
                    });
                    if (!proceedDep) return;
                }

                if (toDelete.length > 0) {
                    const depBlock = depWarnings.length
                        ? `<div class="sts-alert sts-alert-danger" style="margin-top:8px;">⚠️ 依赖提醒：${depWarnings.map(escapeHtml).join('；')}</div>`
                        : '';
                    const ok = await confirmModal({
                        title: '⚠️ 确认物理卸载插件',
                        messageHtml: `即将从磁盘删除以下 <strong>${toDelete.length}</strong> 个第三方扩展：<ul style="margin:6px 0;padding-left:20px;">${toDelete.map(e => `<li>${escapeHtml(e.displayName)}</li>`).join('')}</ul>${depBlock}确认继续？（若不确定，建议优先选「⏸ 仅关闭」）`,
                        confirmText: '确认卸载',
                        danger: true,
                    });
                    if (!ok) return;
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
                    try { await uninstallThirdPartyExtension(ext); doneCount++; } catch (err) { notify('error', `卸载「${ext.displayName}」失败：${err?.message || err}`); }
                }

                if (doneCount > 0) {
                    try { await flushSettingsToDisk(); } catch {}
                }

                actionMap.clear();
                if (!doneCount) {
                    await rescan();
                    return;
                }
                const reloadNow = await confirmModal({
                    title: '✅ 插件操作完成',
                    messageHtml: `已完成 ${doneCount} 项调整并写入配置。由于前端扩展脚本需刷新网页才会在内存中彻底卸载，建议立即刷新页面生效。`,
                    confirmText: '立即刷新',
                    cancelText: '稍后刷新',
                });
                if (reloadNow) {
                    location.reload();
                    return;
                }
                await rescan();
            } finally {
                busy = false;
                // 视图可能已被总控台切换走，仅在仍挂载时重绘
                if (stage.isConnected) render();
            }
        };

        updateFooterState();
        actions.append(rescanBtn, closeBtn, applyBtn);
        footer.append(statusSpan, actions);
    }

    render();
}

export async function openPluginDoctorModal() {
    const { body, footer, close } = openModal({ title: '🩺 插件冲突与重复体检', size: 'wide' });
    await renderPluginDoctorView(body, footer, { onClose: close });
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
            title: '🩺 检测到功能重复的已开启插件',
            messageHtml: `检测到同时开启了与【酒馆瘦身管家】功能重叠的插件：<br><strong>${escapeHtml(names.join('、'))}</strong><br><br>是否打开插件体检中心选择关闭或删除？`,
            confirmText: '打开处理',
            cancelText: '暂不处理',
        });
        if (openNow) await openPluginDoctorModal();
    } catch (err) {
        console.debug('[ST-Slimmer] 启动插件自检跳过:', err?.message || err);
    }
}
