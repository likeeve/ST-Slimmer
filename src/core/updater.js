/**
 * 免梯子多通道新版本自动检测与一键更新模块
 * 参考架构：Wellilam/st-starport (installUpdateCheck + visibilitychange 节流 + 版本指纹去重弹窗)
 * 国内直连增强：
 * 1. 并行竞速多节点 jsDelivr 国内直连 CDN 读取远端最新 manifest.json，即使不开 VPN 或非 Git 安装也能秒级检出新版本；
 * 2. 并发对接酒馆原生 /api/extensions/version（短超时静默容错），兼顾同版本号热修提交与镜像源 Git 安装；
 * 3. 每个新版本自动弹窗仅提醒一次（支持「立即更新 / 稍后 / 跳过此版」），若直连 GitHub 更新超时则提供一键复制免梯镜像地址指引。
 */

import {
    EXTENSION_DISPLAY_NAME,
    EXTENSION_ID,
    apiGet,
    apiPost,
    escapeHtml,
    getSTContext,
    isGenerating,
    notify,
    safeDecodeURIComponent,
    safeImport,
} from './context.js';
import { getSettings } from './settings.js';

const EXTENSIONS_CORE_MODULE = '../../../../../extensions.js';
const DEFAULT_GITHUB_REPO = 'likeeve/ST-Slimmer';
const DEFAULT_BRANCH = 'main';

const LS_NOTIFIED_REF_KEY = 'st_slimmer_update_notified_ref_v1';
const LS_SKIPPED_REF_KEY = 'st_slimmer_update_skipped_ref_v1';

const CHECK_COOLDOWN_MS = 30 * 60 * 1000; // 30 分钟前后台切换节流
const PULL_TIMEOUT_MS = 18 * 1000; // 拉取更新最多等待 18 秒，超时快速回退至免梯指引

let lastCheckedAt = 0;
let checkInFlight = null;
let pullInFlight = null;
let latestDetectedUpdate = null;
let lifecycleInstalled = false;

const SELF_FOLDER_NAME = (() => {
    try {
        const path = safeDecodeURIComponent(new URL(import.meta.url).pathname);
        const m = path.match(/\/scripts\/extensions\/third-party\/([^/]+)\//i);
        return m ? m[1] : EXTENSION_ID;
    } catch {
        return EXTENSION_ID;
    }
})();

function cleanSlug(extName) {
    return String(extName || '').replace(/^third-party\//i, '').trim();
}

function isSelfSlug(slug) {
    const lower = String(slug || '').toLowerCase();
    return lower === EXTENSION_ID.toLowerCase() || lower === SELF_FOLDER_NAME.toLowerCase();
}

/**
 * 语义化版本号对比：a > b 返回 1，a < b 返回 -1，相等返回 0
 */
export function compareSemver(a, b) {
    const pa = String(a || '').trim().replace(/^v/i, '').split(/[.-]/);
    const pb = String(b || '').trim().replace(/^v/i, '').split(/[.-]/);
    const maxLen = Math.max(3, pa.length, pb.length);
    for (let i = 0; i < maxLen; i++) {
        const na = parseInt(pa[i], 10);
        const nb = parseInt(pb[i], 10);
        const va = Number.isFinite(na) ? na : 0;
        const vb = Number.isFinite(nb) ? nb : 0;
        if (va > vb) return 1;
        if (va < vb) return -1;
    }
    return 0;
}

/**
 * 从 Git 远端地址（含各类 ghproxy / kkgithub 等镜像前缀）提取 GitHub owner/repo
 */
export function parseGithubOwnerRepo(urlStr) {
    const raw = String(urlStr || '').trim();
    if (!raw) return DEFAULT_GITHUB_REPO;
    const ghMatch = raw.match(/github\.com[/:]([^/\s]+)\/([^/\s.#?]+?)(?:\.git)?(?:\/|$)/i)
        || raw.match(/kkgithub\.com[/:]([^/\s]+)\/([^/\s.#?]+?)(?:\.git)?(?:\/|$)/i);
    if (ghMatch?.[1] && ghMatch?.[2]) {
        return `${ghMatch[1]}/${ghMatch[2]}`;
    }
    return DEFAULT_GITHUB_REPO;
}

/**
 * 读取本地已安装的插件目录名、全局标志与本地 manifest.json
 */
async function resolveLocalExtensionMeta() {
    let folderName = SELF_FOLDER_NAME || EXTENSION_ID;
    let isGlobal = false;
    let manifest = null;

    try {
        const extMod = await safeImport(EXTENSIONS_CORE_MODULE);
        const ctx = getSTContext();
        const getManifest = extMod?.getExtensionManifest || ctx?.getExtensionManifest;
        if (Array.isArray(extMod?.extensionNames) && extMod.extensionNames.length > 0) {
            const hitName = extMod.extensionNames.find(n => isSelfSlug(cleanSlug(n)));
            if (hitName) {
                folderName = cleanSlug(hitName) || folderName;
                isGlobal = extMod.extensionTypes?.[hitName] === 'global';
                if (typeof getManifest === 'function') {
                    manifest = getManifest(hitName);
                }
            }
        }
    } catch {}

    if (!manifest || !manifest.version) {
        try {
            const localUrl = new URL('../../manifest.json', import.meta.url).href;
            manifest = await apiGet(localUrl, { timeoutMs: 5000 });
        } catch {}
    }

    return {
        folderName,
        isGlobal,
        localVersion: String(manifest?.version || '0.0.0').trim(),
        homePage: String(manifest?.homePage || `https://github.com/${DEFAULT_GITHUB_REPO}`).trim(),
    };
}

function fetchJsonWithTimeout(url, timeoutMs = 5500) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    return fetch(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-cache',
        referrerPolicy: 'no-referrer',
        signal: ctrl.signal,
    }).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!data || typeof data !== 'object' || !/^\d+\.\d+/.test(String(data.version || ''))) {
            throw new Error('Invalid manifest');
        }
        return data;
    }).finally(() => clearTimeout(timer));
}

/**
 * 免梯子多源竞速读取远端 manifest.json：
 * 优先走国内可直连的 jsDelivr 多边缘节点（testingcf / gcore / fastly / cdn），同时兜底 GitHub Raw，谁最快响应就用谁！
 */
async function fetchRemoteManifestVpnFree(ownerRepo = DEFAULT_GITHUB_REPO, branch = DEFAULT_BRANCH) {
    const cleanRepo = ownerRepo || DEFAULT_GITHUB_REPO;
    const cleanBranch = encodeURIComponent(branch || DEFAULT_BRANCH);
    const urls = [
        `https://testingcf.jsdelivr.net/gh/${cleanRepo}@${cleanBranch}/manifest.json`,
        `https://gcore.jsdelivr.net/gh/${cleanRepo}@${cleanBranch}/manifest.json`,
        `https://fastly.jsdelivr.net/gh/${cleanRepo}@${cleanBranch}/manifest.json`,
        `https://cdn.jsdelivr.net/gh/${cleanRepo}@${cleanBranch}/manifest.json`,
        `https://raw.githubusercontent.com/${cleanRepo}/${cleanBranch}/manifest.json`,
    ];
    try {
        return await Promise.any(urls.map(u => fetchJsonWithTimeout(u, 6000)));
    } catch {
        return null;
    }
}

/**
 * 同步扩展抽屉「检查更新」按钮上的新版本绿点提示
 */
export function syncDrawerUpdateBadge(updateInfo = latestDetectedUpdate) {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('sts-check-update-btn');
    if (!btn) return;
    let dot = btn.querySelector('.sts-update-dot');
    const isSkipped = Boolean(updateInfo?.refKey && readLsSafe(LS_SKIPPED_REF_KEY) === updateInfo.refKey);
    const hasUpdate = Boolean(updateInfo?.hasUpdate && !isSkipped);
    if (hasUpdate) {
        if (!dot) {
            dot = document.createElement('span');
            dot.className = 'sts-update-dot';
            btn.appendChild(dot);
        }
        dot.hidden = false;
        btn.title = updateInfo.remoteVersion
            ? `发现新版本 v${updateInfo.remoteVersion}，点击立即更新`
            : '发现新版本提交，点击立即更新';
    } else {
        if (dot) dot.hidden = true;
        btn.title = '检查新版本';
    }
}

/**
 * 综合「免梯 CDN 版本号比对」与「酒馆后端 Git 状态检测」探测远端更新
 */
export async function probeSelfExtensionUpdate({ gitTimeoutMs = 9500 } = {}) {
    if (checkInFlight) return checkInFlight;

    checkInFlight = (async () => {
        const meta = await resolveLocalExtensionMeta();
        const defaultRepo = parseGithubOwnerRepo(meta.homePage);

        // 双通道并发：即使后端 git fetch 因未开 VPN 超时失败，CDN 通道也能在 1 秒内返回新版本号
        const [gitSettled, cdnSettled] = await Promise.allSettled([
            apiPost('/api/extensions/version', {
                extensionName: meta.folderName,
                global: meta.isGlobal,
            }, { timeoutMs: gitTimeoutMs }),
            fetchRemoteManifestVpnFree(defaultRepo, DEFAULT_BRANCH),
        ]);

        const gitVer = gitSettled.status === 'fulfilled' ? gitSettled.value : null;
        let remoteManifest = cdnSettled.status === 'fulfilled' ? cdnSettled.value : null;

        const isGitRepo = Boolean(gitVer && (gitVer.currentCommitHash || gitVer.remoteUrl));
        const branch = String(gitVer?.currentBranchName || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
        const ownerRepo = parseGithubOwnerRepo(gitVer?.remoteUrl || meta.homePage);

        // 若用户切在其他分支，按真实分支补拉一次 manifest
        if (isGitRepo && (branch !== DEFAULT_BRANCH || ownerRepo !== defaultRepo)) {
            const branchManifest = await fetchRemoteManifestVpnFree(ownerRepo, branch);
            if (branchManifest) remoteManifest = branchManifest;
        }

        const remoteVersion = String(remoteManifest?.version || '').trim();
        const hasNewerSemver = Boolean(remoteVersion && compareSemver(remoteVersion, meta.localVersion) > 0);
        const hasGitCommitUpdate = Boolean(isGitRepo && gitVer?.isUpToDate === false);
        // 若本地版本号已高于 CDN 缓存（刚更新完 CDN 尚未刷新），以本地/Git 为准不误报降级
        const localAheadOfCdn = Boolean(remoteVersion && compareSemver(meta.localVersion, remoteVersion) > 0);

        const hasUpdate = hasNewerSemver || (hasGitCommitUpdate && !localAheadOfCdn);
        const shortLocalHash = String(gitVer?.currentCommitHash || '').slice(0, 7);
        const refKey = hasNewerSemver
            ? `ver:${remoteVersion}`
            : (hasGitCommitUpdate ? `git:${branch}:${shortLocalHash || 'head'}:${remoteVersion || meta.localVersion}` : '');

        const whatsNew = String(remoteManifest?.whatsNew || remoteManifest?.changelog || '').trim();

        const result = {
            ...meta,
            ownerRepo,
            branch,
            isGitRepo,
            gitCheckSucceeded: Boolean(gitVer),
            cdnCheckSucceeded: Boolean(remoteManifest),
            shortLocalHash,
            remoteVersion,
            hasNewerSemver,
            hasGitCommitUpdate,
            hasUpdate,
            refKey,
            whatsNew,
        };

        lastCheckedAt = Date.now();
        latestDetectedUpdate = result;
        syncDrawerUpdateBadge(result);
        return result;
    })().finally(() => {
        checkInFlight = null;
    });

    return checkInFlight;
}

function isAnyPopupBusy() {
    if (isGenerating()) return true;
    if (typeof document === 'undefined') return false;
    return Boolean(
        document.querySelector('.sts-modal-overlay, dialog.popup[open], .swal2-container'),
    );
}

function readLsSafe(key) {
    try {
        return globalThis.localStorage?.getItem(key) || '';
    } catch {
        return '';
    }
}

function writeLsSafe(key, val) {
    try {
        if (val) globalThis.localStorage?.setItem(key, val);
        else globalThis.localStorage?.removeItem(key);
    } catch {}
}

/**
 * 直连 GitHub 拉取失败或非 Git 安装时的免梯子更新指引弹窗（支持一键复制镜像地址）
 */
async function openVpnFreeFallbackUpdateModal(info, errorDetail = '') {
    const { openModal } = await import('./ui-modal.js');
    const repoUrl = `https://github.com/${info.ownerRepo || DEFAULT_GITHUB_REPO}`;
    const mirrorUrl = `https://gh-proxy.com/${repoUrl}`;

    const { body, footer, close } = openModal({
        id: 'sts-modal-update-fallback',
        title: '<i class="fa-solid fa-cloud-arrow-down"></i><span>免梯子更新指引</span>',
        size: 'compact',
    });

    const reasonText = !info.isGitRepo && info.gitCheckSucceeded
        ? '当前插件是通过压缩包手动安装的，无法直接用 Git 自动拉取更新。'
        : '检测到当前网络直连 GitHub 较慢，自动拉取未成功。';

    body.innerHTML = `
        <div class="sts-alert sts-alert-warn" style="margin-bottom:10px;">
            ${escapeHtml(reasonText)}
            ${errorDetail ? `<div class="sts-hint" style="margin-top:3px;">详情：${escapeHtml(errorDetail.slice(0, 100))}</div>` : ''}
        </div>
        <div style="font-size:13px;line-height:1.65;margin-bottom:10px;">
            <b>不用开梯子也能更新（任选一种）：</b><br>
            1. 复制下方<b>国内加速地址</b> → 打开酒馆顶栏「扩展 → 管理扩展」先把旧版卸载（<b>不要勾选清除数据</b>，设置和聊天都不会丢）→ 点「安装扩展」粘贴地址安装。<br>
            2. 或者开启网络加速后，再点扩展页里的「检查更新」即可一键更新。
        </div>
        <div class="sts-card" style="padding:9px 11px;">
            <div class="sts-hint" style="margin-bottom:4px;">国内加速镜像地址（免 VPN）：</div>
            <div class="sts-row" style="gap:6px;margin:0;">
                <input type="text" class="sts-input" readonly value="${escapeHtml(mirrorUrl)}" style="flex:1;font-size:12px;">
                <button type="button" class="sts-btn sts-btn-sm sts-btn-primary" data-copy-mirror>复制镜像</button>
            </div>
            <div class="sts-hint" style="margin:8px 0 4px;">GitHub 原地址：</div>
            <div class="sts-row" style="gap:6px;margin:0;">
                <input type="text" class="sts-input" readonly value="${escapeHtml(repoUrl)}" style="flex:1;font-size:12px;">
                <button type="button" class="sts-btn sts-btn-sm" data-copy-raw>复制原址</button>
            </div>
        </div>
    `;

    const bindCopy = (selector, text, label) => {
        const btn = body.querySelector(selector);
        if (!btn) return;
        btn.onclick = async () => {
            try {
                await navigator.clipboard.writeText(text);
                notify('success', `已复制${label}`);
            } catch {
                const input = btn.previousElementSibling;
                input?.select?.();
                notify('info', '请长按输入框复制地址');
            }
        };
    };
    bindCopy('[data-copy-mirror]', mirrorUrl, '国内加速镜像地址');
    bindCopy('[data-copy-raw]', repoUrl, ' GitHub 原地址');

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-btn sts-btn-primary';
    closeBtn.textContent = '知道了';
    closeBtn.onclick = close;
    actions.appendChild(closeBtn);
    footer.append(document.createElement('span'), actions);
}

/**
 * 校验本地磁盘上的 manifest.json 是否实际上已经被 git pull 更新到了目标版本
 * （应对酒馆后端 /api/extensions/update 在 git pull 成功后执行第 3 步冗余 git fetch 时超时的情况）
 */
async function didDiskVersionActuallyUpdate(info) {
    if (!info?.remoteVersion) return false;
    try {
        const localUrl = new URL('../../manifest.json', import.meta.url);
        localUrl.searchParams.set('_t', String(Date.now()));
        const diskManifest = await apiGet(localUrl.href, { timeoutMs: 4000 });
        const diskVer = String(diskManifest?.version || '').trim();
        return Boolean(diskVer && compareSemver(diskVer, info.remoteVersion) >= 0 && compareSemver(diskVer, info.localVersion) > 0);
    } catch {
        return false;
    }
}

/**
 * 若当前正处于 AI 流式生成回复中，等待本轮生成完全结束并落盘后再继续弹窗，避免中途打断阅读或丢消息
 */
function waitForGenerationIdle(maxWaitMs = 300000) {
    if (!isGenerating()) return Promise.resolve();

    return new Promise((resolve) => {
        let done = false;
        let settleTimer = null;
        const ctx = getSTContext();
        const es = ctx?.eventSource;
        const et = ctx?.event_types || ctx?.eventTypes || {};
        const endEvents = [et.GENERATION_ENDED, et.GENERATION_STOPPED].filter(Boolean);

        const cleanupAndFinish = () => {
            if (done) return;
            done = true;
            clearInterval(pollTimer);
            clearTimeout(maxTimer);
            clearTimeout(settleTimer);
            for (const ev of endEvents) {
                es?.removeListener?.(ev, onCheck);
                es?.off?.(ev, onCheck);
            }
            resolve();
        };

        const onCheck = () => {
            if (done || isGenerating()) return;
            clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
                if (!isGenerating()) cleanupAndFinish();
            }, 450);
        };

        const pollTimer = setInterval(onCheck, 1000);
        const maxTimer = setTimeout(cleanupAndFinish, maxWaitMs);
        for (const ev of endEvents) {
            es?.on?.(ev, onCheck);
        }
    });
}

/**
 * 生成安全保护刷新：若点击刷新时 AI 正在生成回复，拦截网页刷新并友好提示，绝不在生成中途强刷丢消息
 */
function trySafePageReload(onBeforeReload) {
    if (isGenerating()) {
        notify('warning', 'AI 正在生成回复中，请等本轮回复完成后再点刷新，以免丢失正在生成的内容');
        return false;
    }
    onBeforeReload?.();
    if (typeof location !== 'undefined') location.reload();
    return true;
}

/**
 * 后台拉取完成后的独立刷新确认弹窗（带生成状态保护）
 */
async function openUpdateCompletedModal(successHtml) {
    const { openModal } = await import('./ui-modal.js');
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
        };

        const { body, footer, close } = openModal({
            id: 'sts-modal-update-done',
            title: '<i class="fa-solid fa-circle-check"></i><span>更新完成</span>',
            size: 'compact',
            onClose: finish,
        });
        body.innerHTML = successHtml;

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const laterBtn = document.createElement('button');
        laterBtn.type = 'button';
        laterBtn.className = 'sts-btn';
        laterBtn.textContent = '稍后手动刷新';
        laterBtn.onclick = () => {
            finish();
            close();
        };

        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.className = 'sts-btn sts-btn-primary';
        reloadBtn.innerHTML = '<i class="fa-solid fa-rotate-right"></i><span>立即刷新页面</span>';
        reloadBtn.onclick = () => {
            trySafePageReload(finish);
        };

        actions.append(laterBtn, reloadBtn);
        footer.append(document.createElement('span'), actions);
    });
}

/**
 * 执行实际 Git 拉取更新（18 秒短超时快速回退，不让用户干等）
 */
async function requestExtensionGitPull(info) {
    if (info.gitCheckSucceeded && !info.isGitRepo) {
        return { ok: false, reason: '' };
    }
    if (pullInFlight) return pullInFlight;

    pullInFlight = (async () => {
        try {
            const updated = await apiPost('/api/extensions/update', {
                extensionName: info.folderName,
                global: info.isGlobal,
            }, { timeoutMs: PULL_TIMEOUT_MS });

            // 若本地克隆的是未同步的旧第三方镜像源，git pull 可能返回 isUpToDate: true 但并未拉到最新版本号
            if (updated?.isUpToDate && info.hasNewerSemver && !(await didDiskVersionActuallyUpdate(info))) {
                return { ok: false, reason: '当前安装源尚未同步到最新版本' };
            }

            return { ok: true, shortCommitHash: updated?.shortCommitHash || '' };
        } catch (err) {
            // 若 git pull 已落盘成功、仅末尾冗余 git fetch 触发 18s 超时，核对本地磁盘版本号后直接视为更新成功
            if (await didDiskVersionActuallyUpdate(info)) {
                return { ok: true, shortCommitHash: '' };
            }
            return { ok: false, reason: err?.message || String(err) };
        }
    })().finally(() => {
        pullInFlight = null;
    });

    return pullInFlight;
}

/**
 * 弹出友好的新版本更新提醒窗口（支持原地切换「更新完成 → 立即刷新」，也允许先关窗后台拉取且绝不在生成中途打断/强刷）
 */
async function openUpdateAvailableModal(info, { isAutoPopup = false } = {}) {
    const { openModal } = await import('./ui-modal.js');
    const verLine = info.hasNewerSemver
        ? `当前版本 <code>v${escapeHtml(info.localVersion)}</code> → 最新版本 <strong style="color:var(--sts-good);">v${escapeHtml(info.remoteVersion)}</strong>`
        : `当前分支 <code>${escapeHtml(info.branch)}</code> 检测到新的修复提交`;

    const whatsNewHtml = info.whatsNew
        ? `<div class="sts-card" style="margin-top:8px;padding:8px 11px;font-size:12.5px;white-space:pre-wrap;">${escapeHtml(info.whatsNew)}</div>`
        : '';

    return new Promise((resolve) => {
        let settled = false;
        let pulling = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };

        const { body, footer, close, setTitle } = openModal({
            id: 'sts-modal-update-prompt',
            title: `<i class="fa-solid fa-bell"></i><span>发现新版本</span>`,
            size: 'compact',
            onClose: () => {
                if (!pulling) finish('later');
            },
        });

        body.innerHTML = `
            <div style="font-size:13.5px;line-height:1.7;">
                <div>【${escapeHtml(EXTENSION_DISPLAY_NAME)}】有新版本可以更新啦！</div>
                <div style="margin-top:4px;">${verLine}</div>
                ${whatsNewHtml}
                <div class="sts-hint" data-sts-update-hint style="margin-top:8px;">更新不会影响你的聊天记录、角色卡和已有设置，更新后刷新网页即可生效。</div>
            </div>
        `;

        const leftBox = document.createElement('div');
        let skipBtn = null;
        if (isAutoPopup && info.refKey) {
            skipBtn = document.createElement('button');
            skipBtn.type = 'button';
            skipBtn.className = 'sts-btn sts-btn-sm sts-btn-ghost';
            skipBtn.textContent = '跳过此版';
            skipBtn.onclick = () => {
                if (pulling) return;
                writeLsSafe(LS_SKIPPED_REF_KEY, info.refKey);
                syncDrawerUpdateBadge(info);
                finish('skip');
                close();
            };
            leftBox.appendChild(skipBtn);
        }

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const laterBtn = document.createElement('button');
        laterBtn.type = 'button';
        laterBtn.className = 'sts-btn';
        laterBtn.textContent = '稍后再说';
        laterBtn.onclick = () => {
            if (pulling) {
                close();
                return;
            }
            finish('later');
            close();
        };

        const updateNowBtn = document.createElement('button');
        updateNowBtn.type = 'button';
        updateNowBtn.className = 'sts-btn sts-btn-primary';
        updateNowBtn.innerHTML = '<i class="fa-solid fa-download"></i><span>立即更新</span>';
        updateNowBtn.onclick = async () => {
            if (pulling) return;
            pulling = true;
            updateNowBtn.disabled = true;
            if (skipBtn) skipBtn.disabled = true;
            laterBtn.textContent = '后台进行';
            updateNowBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>正在拉取更新…</span>';
            const hintEl = body.querySelector('[data-sts-update-hint]');
            if (hintEl) {
                hintEl.textContent = '正在拉取最新代码（最多等待 18 秒，也可先关闭窗口后台进行）…';
            }

            const pullRes = await requestExtensionGitPull(info);
            pulling = false;

            if (!pullRes.ok) {
                if (body.isConnected) {
                    close();
                } else if (isGenerating()) {
                    await waitForGenerationIdle();
                }
                await openVpnFreeFallbackUpdateModal(info, pullRes.reason);
                finish('fallback');
                return;
            }

            latestDetectedUpdate = { ...info, hasUpdate: false };
            syncDrawerUpdateBadge(latestDetectedUpdate);
            if (info.refKey) writeLsSafe(LS_NOTIFIED_REF_KEY, info.refKey);

            const newHash = pullRes.shortCommitHash;
            const successHtml = `
                <div class="sts-confirm-msg">
                    【${escapeHtml(EXTENSION_DISPLAY_NAME)}】已成功更新到最新版本${info.remoteVersion ? ` <strong>v${escapeHtml(info.remoteVersion)}</strong>` : ''}${newHash ? ` (<code>${escapeHtml(newHash)}</code>)` : ''}！<br>
                    刷新网页后新版立即生效，现在刷新吗？
                </div>
            `;

            // 若用户已先关闭弹窗去聊天：若当前正在生成回复，等本轮回复生成结束后再提醒，绝不中途打断或强刷
            if (!body.isConnected) {
                if (isGenerating()) {
                    await waitForGenerationIdle();
                }
                await openUpdateCompletedModal(successHtml);
                finish('updated');
                return;
            }

            setTitle('<i class="fa-solid fa-circle-check"></i><span>更新完成</span>');
            body.innerHTML = successHtml;
            leftBox.replaceChildren();
            laterBtn.disabled = false;
            laterBtn.textContent = '稍后手动刷新';
            laterBtn.onclick = () => {
                finish('updated');
                close();
            };

            const reloadBtn = document.createElement('button');
            reloadBtn.type = 'button';
            reloadBtn.className = 'sts-btn sts-btn-primary';
            reloadBtn.innerHTML = '<i class="fa-solid fa-rotate-right"></i><span>立即刷新页面</span>';
            reloadBtn.onclick = () => {
                trySafePageReload(() => finish('updated'));
            };
            actions.replaceChildren(laterBtn, reloadBtn);
        };

        actions.append(laterBtn, updateNowBtn);
        footer.append(leftBox, actions);
    });
}

/**
 * 手动点击「检查更新」入口
 */
export async function checkAndUpdateSelfManual() {
    if (pullInFlight) {
        notify('info', '正在后台拉取更新中，完成后会自动提醒你');
        return;
    }

    const info = await probeSelfExtensionUpdate({ gitTimeoutMs: 9500 });

    if (!info.gitCheckSucceeded && !info.cdnCheckSucceeded) {
        notify('warning', '暂时无法连接更新源，请检查网络后重试');
        return;
    }

    if (!info.hasUpdate) {
        const verTag = info.localVersion ? ` v${info.localVersion}` : '';
        const hashTag = info.shortLocalHash ? ` (${info.shortLocalHash})` : '';
        notify('success', `当前已是最新版本${verTag}${hashTag}`);
        return;
    }

    openUpdateAvailableModal(info, { isAutoPopup: false });
}

/**
 * 后台静默检测并在发现新版本时自动弹窗提醒一次（绝不打断正在生成的回复或其他打开的弹窗）
 */
export async function runSilentAutoUpdateCheck() {
    if (!getSettings().autoUpdateCheck) return;
    if (isGenerating() || pullInFlight) return;

    try {
        const info = await probeSelfExtensionUpdate({ gitTimeoutMs: 8500 });
        if (!info?.hasUpdate || !info.refKey) return;
        if (!getSettings().autoUpdateCheck) return;

        // 同一远端版本仅自动弹窗提醒一次，且尊重「跳过此版」
        if (readLsSafe(LS_SKIPPED_REF_KEY) === info.refKey) return;
        if (readLsSafe(LS_NOTIFIED_REF_KEY) === info.refKey) return;
        if (isAnyPopupBusy()) return;

        writeLsSafe(LS_NOTIFIED_REF_KEY, info.refKey);
        await openUpdateAvailableModal(info, { isAutoPopup: true });
    } catch (err) {
        console.debug(`[${EXTENSION_ID}] 后台更新检查静默跳过:`, err?.message || err);
    }
}

/**
 * 注册后台更新检测生命周期（启动空闲后 + 标签页切回前台满 30 分钟时静默检查）
 */
export function installAutoUpdateCheckLifecycle() {
    if (lifecycleInstalled || typeof document === 'undefined') return;
    lifecycleInstalled = true;

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (!getSettings().autoUpdateCheck) return;
        if (Date.now() - lastCheckedAt < CHECK_COOLDOWN_MS) return;
        setTimeout(() => {
            if (document.visibilityState === 'visible' && !isAnyPopupBusy()) {
                runSilentAutoUpdateCheck();
            }
        }, 1500);
    });
}
