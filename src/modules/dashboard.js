import { createPurposePicker, createRangeCard, describeTrimRange, trimRangeOptions } from '../core/trim-range.js';
import { pluginCount } from '../core/plugin-inventory.js';
import { countCurrentRegex } from '../core/regex-scope.js';
/**
 * 酒馆瘦身管家 · 单窗口平滑切换总控台 (Unified Smooth-Switching Hub)
 * - 默认进入「管家总览 (Overview)」：同色系分段比例条 + 当前会话横卡 + Bento 模块网格
 * - 宽屏左侧分组侧栏（带实时数量角标），窄屏自动切换为「总览首页 + 顶栏返回」钻取式导航
 * - 全馆存档：选档、确认用途、配置裁剪范围与规则
 */

import { mountPerformance } from './perf-view.js';
import {
    apiPost,
    bumpArchiveCacheEpoch,
    consumeDirtyArchiveProfileKeys,
    escapeHtml,
    formatBytes,
    getActiveChatTarget,
    getArchiveCacheEpoch,
    getSTContext,
    isTargetActiveChat,
    nextFrame,
    notify,
    parseSizeToBytes,
    safeImport,
} from '../core/context.js';
import { readScanSnapshot, writeScanSnapshot } from '../core/scan-store.js';
import { getSettings, saveSettings } from '../core/settings.js';
import {
    confirmModal,
    createCustomSelect,
    createScanProgressBar,
    formatSizeHtml,
    openModal,
    runBoundedPool,
} from '../core/ui-modal.js';

const ARCHIVE_SNAPSHOT_KEY = 'archives_v1';

let activeHubController = null;
let cachedArchives = null;
let cachedArchivesEpoch = -1;
let cachedCharPngSummaryBytes = 0;
let archivesHydratePromise = null;

const isStubArchive = (a) => Boolean(a && (a.isEmpty || (Number(a.floors) || 0) <= 1));

/**
 * 零网络请求将存档快照与当前酒馆内存中的角色 / 群聊列表对齐：
 * 自动剔除已被外部删除的角色或群聊存档，并实时刷新角色名与「当前默认档」标记
 */
function reconcileArchivesWithLiveContext(list) {
    if (!Array.isArray(list)) return null;
    const ctx = getSTContext();
    const chars = Array.isArray(ctx?.characters) ? ctx.characters : null;
    const groups = Array.isArray(ctx?.groups) ? ctx.groups : null;
    // 若酒馆尚未完成角色列表装载，暂不误删角色项
    if (!chars || (chars.length === 0 && (!groups || groups.length === 0))) {
        return list;
    }
    const charByAvatar = new Map();
    for (const c of chars) {
        if (c?.avatar) charByAvatar.set(c.avatar, c);
    }
    const groupById = new Map();
    for (const g of (groups || [])) {
        if (g?.id) groupById.set(g.id, { group: g });
    }

    const next = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        if (item.isGroup) {
            const entry = groupById.get(item.groupId);
            if (!entry) continue;
            // 同一群的所有存档共用一次索引。只在本轮核对中复用，不修改酒馆对象。
            if (entry.liveSet === undefined) {
                const chats = entry.group.chats;
                entry.liveSet = Array.isArray(chats)
                    ? new Set(chats.map(x => String(x || '').replace(/\.jsonl$/i, '').trim()).filter(Boolean))
                    : null;
                entry.current = String(entry.group.chat_id || '').replace(/\.jsonl$/i, '').trim();
            }
            if (entry.liveSet && !entry.liveSet.has(item.chatId)) continue;
            next.push({
                ...item,
                charName: entry.group.name || item.charName,
                isCurrentOfOwner: item.chatId === entry.current,
            });
        } else {
            const c = charByAvatar.get(item.avatar);
            if (!c) continue;
            const curChat = String(c.chat || '').replace(/\.jsonl$/i, '').trim();
            next.push({
                ...item,
                charName: c.name || item.charName,
                isCurrentOfOwner: item.chatId === curChat,
            });
        }
    }
    return next;
}

function persistArchivesSnapshot() {
    if (!Array.isArray(cachedArchives)) return;
    const cleanList = cachedArchives.map(({ resultNote, resultBad, ...rest }) => rest);
    writeScanSnapshot(ARCHIVE_SNAPSHOT_KEY, {
        archives: cleanList,
        charPngTotalBytes: cachedCharPngSummaryBytes,
    }).catch(() => {});
}

/**
 * 从 IndexedDB 水合上次记住的全馆存档与卡面总占用快照（0 网络请求）
 */
export async function hydrateDashboardSnapshots() {
    if (Array.isArray(cachedArchives)) {
        cachedArchives = reconcileArchivesWithLiveContext(cachedArchives);
        return true;
    }
    if (!archivesHydratePromise) {
        archivesHydratePromise = (async () => {
            const snap = await readScanSnapshot(ARCHIVE_SNAPSHOT_KEY);
            if (!snap?.data) return false;
            if (typeof snap.data.charPngTotalBytes === 'number' && cachedCharPngSummaryBytes === 0) {
                cachedCharPngSummaryBytes = Math.max(0, snap.data.charPngTotalBytes);
            }
            if (!Array.isArray(cachedArchives) && Array.isArray(snap.data.archives)) {
                cachedArchives = reconcileArchivesWithLiveContext(snap.data.archives);
                cachedArchivesEpoch = getArchiveCacheEpoch();
            }
            return Array.isArray(cachedArchives);
        })().finally(() => {
            archivesHydratePromise = null;
        });
    }
    return archivesHydratePromise;
}

/**
 * 当在馆内执行了新建/删除/裁剪会话（导致 epoch 递增）时，对所有发生过变动的角色与群聊做增量刷新，避免整馆重扫且绝不漏掉群聊与跨角色切换
 */
async function refreshActiveOwnerArchivesIncrementally() {
    if (!Array.isArray(cachedArchives)) return;
    cachedArchives = reconcileArchivesWithLiveContext(cachedArchives);
    const dirtyKeys = new Set(consumeDirtyArchiveProfileKeys());
    const active = getActiveChatTarget();
    if (active?.profileKey) dirtyKeys.add(active.profileKey);

    const ctx = getSTContext();
    const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const groups = Array.isArray(ctx?.groups) ? ctx.groups : [];

    for (const pKey of dirtyKeys) {
        if (pKey.startsWith('char:')) {
            const avatar = pKey.slice(5);
            const charObj = chars.find(c => c?.avatar === avatar);
            if (!charObj) continue;
            try {
                const res = await apiPost('/api/characters/chats', { avatar_url: charObj.avatar }, { timeoutMs: 12000 });
                const list = Array.isArray(res)
                    ? res
                    : (res && typeof res === 'object' && res.error !== true ? Object.values(res) : []);
                const currentCharChat = String(charObj.chat || '').replace(/\.jsonl$/i, '').trim();
                const freshForChar = [];
                for (const row of list) {
                    if (!row || typeof row !== 'object') continue;
                    const cleanId = String(row.file_id || row.file_name || '').replace(/\.jsonl$/i, '').trim();
                    if (!cleanId) continue;
                    const sizeStr = String(row.file_size || '0 B');
                    freshForChar.push({
                        uid: `char:${charObj.avatar}::${cleanId}`,
                        isGroup: false,
                        charName: charObj.name || charObj.avatar,
                        avatar: charObj.avatar,
                        chatId: cleanId,
                        sizeStr,
                        sizeBytes: parseSizeToBytes(sizeStr),
                        floors: Number(row.chat_items) || 0,
                        isEmpty: row.is_empty === true || (Number(row.chat_items) || 0) === 0,
                        isCurrentOfOwner: cleanId === currentCharChat,
                        lastMes: row.last_mes || '',
                    });
                }
                cachedArchives = [
                    ...cachedArchives.filter(a => a.isGroup || a.avatar !== charObj.avatar),
                    ...freshForChar,
                ];
            } catch {}
        } else if (pKey.startsWith('group:')) {
            const groupId = pKey.slice(6);
            const grp = groups.find(g => String(g?.id ?? '') === groupId);
            if (!grp || !Array.isArray(grp.chats)) continue;
            const currentGrpChat = String(grp.chat_id || '').replace(/\.jsonl$/i, '').trim();
            const existingByChatId = new Map(
                cachedArchives
                    .filter(a => a.isGroup && String(a.groupId ?? '') === groupId)
                    .map(a => [a.chatId, a]),
            );
            const chatIdsToFetch = [];
            for (const rawId of new Set(grp.chats)) {
                const cleanId = String(rawId || '').replace(/\.jsonl$/i, '').trim();
                if (!cleanId) continue;
                // 新建的群聊存档或当前活跃群聊存档重新拉取真实体积与楼层
                if (!existingByChatId.has(cleanId) || cleanId === currentGrpChat) {
                    chatIdsToFetch.push(cleanId);
                }
            }
            if (chatIdsToFetch.length > 0) {
                await runBoundedPool(chatIdsToFetch, async (cleanId) => {
                    try {
                        const row = await apiPost('/api/chats/group/info', { id: cleanId }, { timeoutMs: 12000 });
                        if (row && typeof row === 'object' && row.file_name) {
                            const sizeStr = String(row.file_size || '0 B');
                            existingByChatId.set(cleanId, {
                                uid: `group:${grp.id}::${cleanId}`,
                                isGroup: true,
                                groupId: grp.id,
                                charName: grp.name || String(grp.id),
                                avatar: '',
                                chatId: cleanId,
                                sizeStr,
                                sizeBytes: parseSizeToBytes(sizeStr),
                                floors: Number(row.chat_items) || 0,
                                isEmpty: row.is_empty === true || (Number(row.chat_items) || 0) === 0,
                                isCurrentOfOwner: cleanId === currentGrpChat,
                                lastMes: row.last_mes || '',
                            });
                        }
                    } catch {}
                }, { concurrency: 4 });
                cachedArchives = [
                    ...cachedArchives.filter(a => !(a.isGroup && String(a.groupId ?? '') === groupId)),
                    ...existingByChatId.values(),
                ];
            }
        }
    }
    cachedArchivesEpoch = getArchiveCacheEpoch();
    persistArchivesSnapshot();
}

export async function refreshDirtyArchivesIfNeeded() {
    if (Array.isArray(cachedArchives) && cachedArchivesEpoch !== getArchiveCacheEpoch()) {
        await refreshActiveOwnerArchivesIncrementally();
    }
}

function aggregateArchiveStatsByAvatar(list) {
    const map = new Map();
    for (const a of (Array.isArray(list) ? list : [])) {
        if (!a || a.isGroup || !a.avatar) continue;
        let rec = map.get(a.avatar);
        if (!rec) {
            rec = { chatCount: 0, chatBytes: 0, floors: 0 };
            map.set(a.avatar, rec);
        }
        rec.chatCount++;
        rec.chatBytes += Number(a.sizeBytes) || 0;
        rec.floors += Number(a.floors) || 0;
    }
    return map;
}

/**
 * 同步角色卡已探测的卡面总字节数（供总览页分段条与角标复用）
 */
export function setCachedCharacterCardTotalBytes(bytes) {
    cachedCharPngSummaryBytes = Math.max(0, Number(bytes) || 0);
    if (Array.isArray(cachedArchives)) {
        persistArchivesSnapshot();
    }
}

/**
 * 原地同步删卡 / 删部分存档后的存档缓存与 IndexedDB 快照（免整馆重扫）
 */
export function syncArchiveSnapshotAfterMutation({ removedAvatars = [], removedChatUids = [] } = {}) {
    if (!Array.isArray(cachedArchives)) return;
    const avSet = new Set(removedAvatars);
    const uidSet = new Set(removedChatUids);
    cachedArchives = cachedArchives.filter((a) => {
        if (!a) return false;
        if (uidSet.size && uidSet.has(a.uid)) return false;
        if (!a.isGroup && avSet.size && avSet.has(a.avatar)) return false;
        return true;
    });
    cachedArchivesEpoch = getArchiveCacheEpoch();
    persistArchivesSnapshot();
}

/**
 * 按角色 avatar 列表读取已缓存的聊天存档明细（供删卡保留面板 0ms 复用）
 */
export function getCachedArchivesByAvatarMap() {
    if (!Array.isArray(cachedArchives)) return null;
    const map = new Map();
    for (const a of cachedArchives) {
        if (!a || a.isGroup || !a.avatar) continue;
        if (!map.has(a.avatar)) map.set(a.avatar, []);
        map.get(a.avatar).push(a);
    }
    return map;
}

/**
 * 若全馆存档已扫描（含跨会话快照），按角色 avatar 聚合返回存档数、总字节与总楼层；未扫描时返回 null
 * @returns {Map<string, { chatCount: number, chatBytes: number, floors: number }> | null}
 */
export function getCachedArchiveStatsByAvatar() {
    if (!Array.isArray(cachedArchives)) {
        return null;
    }
    cachedArchives = reconcileArchivesWithLiveContext(cachedArchives);
    return aggregateArchiveStatsByAvatar(cachedArchives);
}

/**
 * 确保全馆存档统计已加载并返回按角色 avatar 聚合的 Map
 */
export async function ensureArchiveStatsLoaded({ onProgress, shouldAbort, forceFresh = false } = {}) {
    if (!forceFresh) {
        await hydrateDashboardSnapshots();
        if (Array.isArray(cachedArchives) && cachedArchivesEpoch !== getArchiveCacheEpoch()) {
            await refreshActiveOwnerArchivesIncrementally();
        }
        const existing = getCachedArchiveStatsByAvatar();
        if (existing) return existing;
    }
    const startEpoch = getArchiveCacheEpoch();
    const result = await scanAllTavernChats({ concurrency: 6, onProgress, shouldAbort });
    if (!shouldAbort?.() && getArchiveCacheEpoch() === startEpoch) {
        cachedArchives = result;
        cachedArchivesEpoch = startEpoch;
        persistArchivesSnapshot();
    }
    return aggregateArchiveStatsByAvatar(result);
}

/**
 * 并发扫描全馆所有角色与群聊历史聊天文件列表与体积
 */
export async function scanAllTavernChats({ concurrency = 6, onProgress, shouldAbort } = {}) {
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const groups = Array.isArray(ctx?.groups) ? ctx.groups : [];
    const groupJobs = [];
    for (const grp of groups) {
        if (!grp?.id || !Array.isArray(grp.chats)) continue;
        const currentGrpChat = String(grp.chat_id || '').replace(/\.jsonl$/i, '').trim();
        for (const rawChatId of new Set(grp.chats)) {
            const cleanId = String(rawChatId || '').replace(/\.jsonl$/i, '').trim();
            if (cleanId) {
                groupJobs.push({
                    groupId: grp.id,
                    groupName: grp.name || String(grp.id),
                    chatId: cleanId,
                    isCurrentOfOwner: cleanId === currentGrpChat,
                });
            }
        }
    }
    const archives = [];

    let completed = 0;
    const totalTargets = characters.length + groupJobs.length;
    let lastEmitAt = 0;
    const emit = (force = false) => {
        if (typeof onProgress !== 'function' || shouldAbort?.()) return;
        const now = Date.now();
        if (force || completed >= totalTargets || now - lastEmitAt >= 65) {
            lastEmitAt = now;
            onProgress(completed, totalTargets, archives.length);
        }
    };

    await runBoundedPool(characters, async (char) => {
        if (!char?.avatar || shouldAbort?.()) {
            completed++;
            emit();
            return;
        }
        try {
            const res = await apiPost('/api/characters/chats', { avatar_url: char.avatar }, { timeoutMs: 25000 });
            const list = Array.isArray(res)
                ? res
                : (res && typeof res === 'object' && res.error !== true ? Object.values(res) : []);
            const currentCharChat = String(char.chat || '').replace(/\.jsonl$/i, '').trim();
            for (const row of list) {
                if (!row || typeof row !== 'object') continue;
                const rawId = row.file_id || row.file_name || '';
                const cleanId = String(rawId).replace(/\.jsonl$/i, '').trim();
                if (!cleanId) continue;
                const sizeStr = String(row.file_size || '0 B');
                archives.push({
                    uid: `char:${char.avatar}::${cleanId}`,
                    isGroup: false,
                    charName: char.name || char.avatar,
                    avatar: char.avatar,
                    chatId: cleanId,
                    sizeStr,
                    sizeBytes: parseSizeToBytes(sizeStr),
                    floors: Number(row.chat_items) || 0,
                    isEmpty: row.is_empty === true || (Number(row.chat_items) || 0) === 0,
                    isCurrentOfOwner: cleanId === currentCharChat,
                    lastMes: row.last_mes || '',
                });
            }
        } catch {
            // 静默容错单个异常角色
        } finally {
            completed++;
            emit(completed === 1 || completed === totalTargets);
        }
    }, { concurrency, shouldAbort });

    await runBoundedPool(groupJobs, async (job) => {
        if (shouldAbort?.()) return;
        try {
            const row = await apiPost('/api/chats/group/info', { id: job.chatId }, { timeoutMs: 20000 });
            if (row && typeof row === 'object' && row.file_name) {
                const sizeStr = String(row.file_size || '0 B');
                archives.push({
                    uid: `group:${job.groupId}::${job.chatId}`,
                    isGroup: true,
                    groupId: job.groupId,
                    charName: job.groupName,
                    avatar: '',
                    chatId: job.chatId,
                    sizeStr,
                    sizeBytes: parseSizeToBytes(sizeStr),
                    floors: Number(row.chat_items) || 0,
                    isEmpty: row.is_empty === true || (Number(row.chat_items) || 0) === 0,
                    isCurrentOfOwner: job.isCurrentOfOwner,
                    lastMes: row.last_mes || '',
                });
            }
        } catch {
            // 静默容错单个异常群聊
        } finally {
            completed++;
            emit(completed === totalTargets);
        }
    }, { concurrency, shouldAbort });

    return archives;
}

/**
 * 删除单份非当前打开的历史聊天存档（支持单人角色与群聊）
 */
async function deleteSavedChatArchive(item) {
    if (isTargetActiveChat(item)) {
        throw new Error('不能直接删除当前前台正在打开的聊天会话');
    }
    if (item.isCurrentOfOwner) {
        throw new Error('该存档是所属角色/群聊的当前默认存档，已保护跳过');
    }

    if (item.isGroup) {
        await apiPost('/api/chats/group/delete', { id: item.chatId });
        const ctx = getSTContext();
        const grp = Array.isArray(ctx?.groups) ? ctx.groups.find(g => g.id === item.groupId) : null;
        if (grp && Array.isArray(grp.chats)) {
            const nextChats = grp.chats.filter(c => String(c || '').replace(/\.jsonl$/i, '').trim() !== item.chatId);
            if (nextChats.length !== grp.chats.length) {
                grp.chats = nextChats;
                try { await apiPost('/api/groups/edit', grp); } catch {}
            }
        }
    } else {
        await apiPost('/api/chats/delete', {
            chatfile: `${item.chatId}.jsonl`,
            avatar_url: item.avatar,
        });
    }
    bumpArchiveCacheEpoch();
}

/**
 * 零网络请求直读当前酒馆内存与 DOM 中的各模块资产计数
 */
function readQuickTavernCounts() {
    const ctx = getSTContext();
    const chars = Array.isArray(ctx?.characters) ? ctx.characters.length : 0;
    const regexes = Array.isArray(ctx?.extensionSettings?.regex) ? ctx.extensionSettings.regex.length : 0;

    let worlds = 0;
    if (typeof document !== 'undefined') {
        const opts = document.querySelectorAll('#world_editor_select option');
        if (opts.length > 0) {
            opts.forEach((o) => {
                const t = o.textContent?.trim();
                if (o.value && t && t !== 'None' && t !== '— None —') worlds++;
            });
        }
    }

    let presets = 0;
    if (typeof document !== 'undefined') {
        const pSel = document.getElementById('settings_preset_openai');
        if (pSel instanceof HTMLSelectElement) {
            presets = [...pSel.options].filter(o => o.value !== '' && o.textContent?.trim()).length;
        }
    }

    let themes = Array.isArray(ctx?.powerUserSettings?.themes) ? ctx.powerUserSettings.themes.length : 0;
    if (!themes && typeof document !== 'undefined') {
        const tSel = document.getElementById('themes');
        if (tSel instanceof HTMLSelectElement) themes = tSel.options.length;
    }

    let lsKeys = 0;
    try { lsKeys = Number(globalThis.localStorage?.length) || 0; } catch {}

    if (Array.isArray(cachedArchives)) {
        cachedArchives = reconcileArchivesWithLiveContext(cachedArchives);
    }
    const cacheFresh = Array.isArray(cachedArchives);
    const archiveCount = cacheFresh ? cachedArchives.length : null;
    const archiveBytes = cacheFresh ? cachedArchives.reduce((s, a) => s + (a.sizeBytes || 0), 0) : 0;

    return {
        chars,
        worlds,
        presets,
        regexes,
        themes,
        lsKeys,
        thirdPartyPlugins: null,
        cacheFresh,
        archiveCount,
        archiveBytes,
    };
}

/**
 * 异步从酒馆已加载的内部模块补齐精确计数（零网络请求）
 */
async function refineQuickCountsFromMemory(counts) {
    const [wiMod, oaiMod, extMod, regexes] = await Promise.all([
        safeImport('../../../../../world-info.js'),
        safeImport('../../../../../openai.js'),
        safeImport('../../../../../extensions.js'),
        countCurrentRegex().catch(() => counts.regexes),
    ]);
    counts.regexes = regexes;
    if (Array.isArray(wiMod?.world_names) && wiMod.world_names.length > counts.worlds) {
        counts.worlds = wiMod.world_names.filter(Boolean).length;
    }
    if (oaiMod?.openai_setting_names && typeof oaiMod.openai_setting_names === 'object') {
        const n = Array.isArray(oaiMod.openai_setting_names)
            ? oaiMod.openai_setting_names.filter(Boolean).length
            : Object.keys(oaiMod.openai_setting_names).length;
        if (n > counts.presets) counts.presets = n;
    }
    counts.thirdPartyPlugins = pluginCount(extMod);
    counts._refined = true;
    return counts;
}

/**
 * 渲染「管家总览 (Overview)」首页
 */
function renderOverviewView(body, footer, { switchTo, onStatsUpdated }) {
    body.replaceChildren();
    footer.replaceChildren();

    let scanning = false;
    let abortScan = false;

    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    // 先完成视图构建，再订阅监测，避免初始化异常留下无人清理的刷新回调。
    const perfSlot = document.createElement('div');
    perfSlot.className = 'sts-slot-contents';
    stage.appendChild(perfSlot);
    // 1. 空间与资产概览卡 (.sts-overview-hero)
    const hero = document.createElement('div');
    hero.className = 'sts-overview-hero';

    const heroTop = document.createElement('div');
    heroTop.className = 'sts-overview-hero-top';

    const metricBox = document.createElement('div');
    metricBox.className = 'sts-overview-metric';
    const metricVal = document.createElement('span');
    metricVal.className = 'sts-overview-metric-val';
    const metricSub = document.createElement('span');
    metricSub.className = 'sts-overview-metric-sub';
    metricBox.append(metricVal, metricSub);

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary sts-pill-btn';
    heroTop.append(metricBox, scanBtn);

    const scanProgress = createScanProgressBar();
    scanProgress.el.style.margin = '0 0 10px';

    const segBar = document.createElement('div');
    segBar.className = 'sts-seg-bar';

    const segLegend = document.createElement('div');
    segLegend.className = 'sts-seg-legend';

    hero.append(heroTop, scanProgress.el, segBar, segLegend);
    stage.appendChild(hero);

    // 2. 当前会话快捷横卡 (.sts-active-chat-banner)
    const active = getActiveChatTarget();
    const ctx = getSTContext();
    if (active) {
        const floors = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
        const banner = document.createElement('div');
        banner.className = 'sts-active-chat-banner';

        const info = document.createElement('div');
        info.className = 'sts-active-chat-info';
        info.innerHTML = `
            <span class="sts-dot sts-dot-on"></span>
            <span class="sts-active-chat-name">${escapeHtml(active.charName)}</span>
            <span class="sts-badge">${floors} 楼</span>
        `;

        const actions = document.createElement('div');
        actions.className = 'sts-active-chat-actions';

        const slimBtn = document.createElement('button');
        slimBtn.type = 'button';
        slimBtn.className = 'sts-btn sts-btn-sm sts-pill-btn';
        slimBtn.innerHTML = '<i class="fa-solid fa-scissors"></i><span>会话瘦身</span>';
        slimBtn.onclick = () => switchTo('current_chat');

        const txtBtn = document.createElement('button');
        txtBtn.type = 'button';
        txtBtn.className = 'sts-btn sts-btn-sm sts-pill-btn';
        txtBtn.innerHTML = '<i class="fa-solid fa-book-open"></i><span>导出 TXT</span>';
        txtBtn.onclick = () => switchTo('novel_txt');

        actions.append(slimBtn, txtBtn);
        banner.append(info, actions);
        stage.appendChild(banner);
    }

    // 3. Bento 模块网格 (.sts-bento-grid) —— 零冗余解释副标题，图标与实时计数直达语义
    const bentoGrid = document.createElement('div');
    bentoGrid.className = 'sts-bento-grid';
    stage.appendChild(bentoGrid);
    body.appendChild(stage);

    const BENTO_DEFS = [
        { id: 'chats', title: '全馆存档', icon: 'fa-box-archive' },
        { id: 'characters', title: '角色卡', icon: 'fa-user-group' },
        { id: 'worldbooks', title: '世界书', icon: 'fa-book-atlas' },
        { id: 'presets', title: '预设', icon: 'fa-sliders' },
        { id: 'regex', title: '正则', icon: 'fa-code' },
        { id: 'themes', title: '美化主题', icon: 'fa-palette' },
        { id: 'storage', title: '缓存残留', icon: 'fa-database' },
        { id: 'plugins', title: '插件体检', icon: 'fa-stethoscope' },
    ];

    const bentoStatNodes = new Map();
    for (const item of BENTO_DEFS) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'sts-bento-card';
        card.onclick = () => switchTo(item.id);

        const top = document.createElement('div');
        top.className = 'sts-bento-top';

        const iconEl = document.createElement('span');
        iconEl.className = 'sts-bento-icon';
        iconEl.innerHTML = `<i class="fa-solid ${item.icon}"></i>`;

        const statEl = document.createElement('span');
        statEl.className = 'sts-bento-stat';

        top.append(iconEl, statEl);

        const titleEl = document.createElement('span');
        titleEl.className = 'sts-bento-title';
        titleEl.textContent = item.title;

        card.append(top, titleEl);
        bentoGrid.appendChild(card);
        bentoStatNodes.set(item.id, statEl);
    }

    function paintMetrics(counts) {
        if (!stage.isConnected) return;

        if (scanning) {
            scanBtn.innerHTML = '<i class="fa-solid fa-stop"></i><span>停止</span>';
        } else if (counts.cacheFresh) {
            scanBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>重新扫描</span>';
        } else {
            scanBtn.innerHTML = '<i class="fa-solid fa-bolt"></i><span>一键扫描</span>';
        }

        segBar.replaceChildren();
        segLegend.replaceChildren();

        const addLegend = (segCls, label, valText) => {
            const item = document.createElement('span');
            item.className = 'sts-seg-legend-item';
            const dot = document.createElement('span');
            dot.className = `sts-seg-swatch ${segCls}`;
            const txt = document.createElement('span');
            txt.textContent = label;
            const val = document.createElement('span');
            val.className = 'sts-seg-legend-val';
            val.textContent = valText;
            item.append(dot, txt, val);
            segLegend.appendChild(item);
        };

        if (counts.cacheFresh) {
            const list = cachedArchives || [];
            const stubList = list.filter(isStubArchive);
            const largeList = list.filter(a => !isStubArchive(a) && (a.sizeBytes || 0) >= 512 * 1024);
            const largeBytes = largeList.reduce((s, a) => s + (a.sizeBytes || 0), 0);
            const stubBytes = stubList.reduce((s, a) => s + (a.sizeBytes || 0), 0);
            const normalBytes = Math.max(0, counts.archiveBytes - largeBytes - stubBytes);
            const cardBytes = cachedCharPngSummaryBytes;
            const totalMeasured = counts.archiveBytes + cardBytes;

            metricVal.textContent = formatBytes(totalMeasured);
            metricSub.textContent = `${list.length} 存档${cardBytes > 0 ? ` · 卡面 ${formatBytes(cardBytes)}` : ''}`;

            const segments = cardBytes > 0
                ? [
                    { cls: 'sts-seg-1', label: '大型存档', bytes: largeBytes, text: formatBytes(largeBytes) },
                    { cls: 'sts-seg-2', label: '角色卡面', bytes: cardBytes, text: formatBytes(cardBytes) },
                    { cls: 'sts-seg-3', label: '常规/空档', bytes: normalBytes + stubBytes, text: `${formatBytes(normalBytes + stubBytes)} (空档 ${stubList.length})` },
                ]
                : [
                    { cls: 'sts-seg-1', label: '≥500KB 存档', bytes: largeBytes, text: `${formatBytes(largeBytes)} (${largeList.length})` },
                    { cls: 'sts-seg-2', label: '常规存档', bytes: normalBytes, text: formatBytes(normalBytes) },
                    { cls: 'sts-seg-3', label: '空废档', bytes: Math.max(stubBytes, stubList.length > 0 ? Math.round(totalMeasured * 0.03) : 0), text: `${stubList.length} 份` },
                ];

            const sumSeg = segments.reduce((s, x) => s + x.bytes, 0);
            if (sumSeg > 0) {
                for (const seg of segments) {
                    if (seg.bytes <= 0) continue;
                    const part = document.createElement('div');
                    part.className = `sts-seg-part ${seg.cls}`;
                    part.style.flexGrow = String(Math.max(0.03, seg.bytes / sumSeg));
                    segBar.appendChild(part);
                }
            }
            for (const seg of segments) {
                addLegend(seg.cls, seg.label, seg.text);
            }
        } else {
            metricVal.textContent = `${counts.chars} 角色 · ${counts.worlds} 世界书`;
            metricSub.textContent = '';
            addLegend('sts-seg-1', '角色', String(counts.chars));
            addLegend('sts-seg-2', '世界书', String(counts.worlds));
            addLegend('sts-seg-3', '预设 / 正则', `${counts.presets} / ${counts.regexes}`);
        }

        const setStat = (id, text) => {
            const el = bentoStatNodes.get(id);
            if (el) el.textContent = text;
        };
        setStat('chats', counts.cacheFresh ? `${counts.archiveCount} · ${formatBytes(counts.archiveBytes)}` : '');
        setStat('characters', cachedCharPngSummaryBytes > 0 ? `${counts.chars} · ${formatBytes(cachedCharPngSummaryBytes)}` : String(counts.chars));
        setStat('worldbooks', counts.worlds > 0 ? String(counts.worlds) : '');
        setStat('presets', counts.presets > 0 ? String(counts.presets) : '');
        setStat('regex', String(counts.regexes));
        setStat('themes', counts.themes > 0 ? String(counts.themes) : '');
        setStat('storage', counts.lsKeys > 0 ? `${counts.lsKeys} 键` : '');
        setStat('plugins', String(counts.thirdPartyPlugins ?? ''));
    }

    let currentCounts = readQuickTavernCounts();
    paintMetrics(currentCounts);

    (async () => {
        const hadMem = Array.isArray(cachedArchives);
        const hydrated = await hydrateDashboardSnapshots();
        if (Array.isArray(cachedArchives) && cachedArchivesEpoch !== getArchiveCacheEpoch()) {
            await refreshActiveOwnerArchivesIncrementally();
        }
        const refined = await refineQuickCountsFromMemory(readQuickTavernCounts());
        currentCounts = refined;
        if (hydrated || !hadMem || stage.isConnected) {
            paintMetrics(currentCounts);
            onStatsUpdated?.(currentCounts);
        }
    })().catch(() => {});

    scanBtn.onclick = async () => {
        if (scanning) {
            abortScan = true;
            return;
        }
        scanning = true;
        abortScan = false;
        scanProgress.show('扫描中…');
        paintMetrics(currentCounts);

        try {
            const startEpoch = getArchiveCacheEpoch();
            const liveCtx = getSTContext();
            const chars = Array.isArray(liveCtx?.characters) ? liveCtx.characters : [];
            let archDone = 0;
            let archTotal = Math.max(1, chars.length);
            let cardDone = 0;
            const cardTotal = Math.max(1, chars.length);
            let lastUi = 0;

            const updateProg = (foundCount = null) => {
                const now = Date.now();
                if (now - lastUi < 80 && (archDone < archTotal || cardDone < cardTotal)) return;
                lastUi = now;
                const total = archTotal + cardTotal;
                scanProgress.update(
                    Math.min(total, archDone + cardDone),
                    total,
                    `存档 ${archDone}/${archTotal}${foundCount != null ? ` (${foundCount} 份)` : ''} · 卡面 ${cardDone}/${cardTotal}`,
                );
            };

            const charMgrPromise = import('./character-manager.js')
                .then(m => m.probeCharacterPngSizes(chars, {
                    concurrency: 8,
                    shouldAbort: () => abortScan,
                    onProgress: (done) => {
                        cardDone = done;
                        updateProg();
                    },
                }))
                .catch(() => null);

            const archivePromise = scanAllTavernChats({
                concurrency: 6,
                shouldAbort: () => abortScan,
                onProgress: (done, total, found) => {
                    archDone = done;
                    archTotal = Math.max(1, total);
                    updateProg(found);
                },
            });

            const [cardBytesSum, archivesRes] = await Promise.all([charMgrPromise, archivePromise]);
            if (!abortScan && getArchiveCacheEpoch() === startEpoch) {
                cachedArchives = archivesRes;
                cachedArchivesEpoch = startEpoch;
                if (typeof cardBytesSum === 'number') {
                    cachedCharPngSummaryBytes = Math.max(0, Number(cardBytesSum) || 0);
                }
                persistArchivesSnapshot();
            }
        } catch (err) {
            notify('error', `扫描失败：${err?.message || err}`);
        } finally {
            scanning = false;
            scanProgress.hide();
            currentCounts = await refineQuickCountsFromMemory(readQuickTavernCounts());
            paintMetrics(currentCounts);
            onStatsUpdated?.(currentCounts);
        }
    };

    const detachPerformance = mountPerformance(perfSlot);
    return () => { abortScan = true; detachPerformance(); };
}

/**
 * 原地渲染「全馆聊天存档清理」两步走向导视图
 * - 第一步：纯粹选档列表 + 底栏左右高危物理隔离（左「删整档」、右「配置裁剪 ▸」）
 * - 第二步：可视化裁剪范围单选卡（含步进器） + 内嵌精简裁剪规则 + 直接执行裁剪
 */
function renderAllChatsManagerView(body, footer, { onOpenArchiveTxt, setSubViewBack, onStatsUpdated }) {
    const settings = getSettings();
    const workingTrimOptions = structuredClone(settings.trimOptions);
    const workingTagRules = structuredClone(settings.tagRules || []);

    if (Array.isArray(cachedArchives)) {
        cachedArchives = reconcileArchivesWithLiveContext(cachedArchives);
    }
    const cacheFresh = Array.isArray(cachedArchives);
    let archives = cacheFresh ? cachedArchives : [];
    const selectedUids = new Set();
    let filterType = 'all'; // 'all' | 'stub' | 'large'
    let sortBy = 'size';
    let searchQuery = '';
    let scanning = false;
    let abortScan = false;
    let disposed = false;
    let busy = false;
    let hasScanned = cacheFresh;
    const ARCHIVE_PAGE_SIZE = 120;
    let archiveRenderLimit = ARCHIVE_PAGE_SIZE;
    const isCoarsePointer = Boolean(globalThis.matchMedia?.('(pointer: coarse)').matches);

    function getVisibleArchives() {
        const filtered = archives.filter((a) => {
            if (filterType === 'stub' && !isStubArchive(a)) return false;
            if (filterType === 'large' && a.sizeBytes < 512 * 1024) return false;
            if (!searchQuery) return true;
            return `${a.charName} ${a.chatId}`.toLowerCase().includes(searchQuery);
        });
        filtered.sort((a, b) => {
            if (sortBy === 'floors') return b.floors - a.floors || b.sizeBytes - a.sizeBytes;
            if (sortBy === 'name') return a.charName.localeCompare(b.charName) || b.sizeBytes - a.sizeBytes;
            return b.sizeBytes - a.sizeBytes;
        });
        return filtered;
    }

    function getDeletableSelected() {
        return archives.filter((a) => {
            if (!selectedUids.has(a.uid) || a.isCurrentOfOwner) return false;
            return !isTargetActiveChat(a);
        });
    }

    function persistTrimSettings() {
        const cleanOpts = structuredClone(workingTrimOptions);
        delete cleanOpts.dynamicExtraTargets;
        settings.trimOptions = cleanOpts;
        settings.tagRules = structuredClone(workingTagRules);
        saveSettings();
    }

    // ==================== 第一步：纯粹选档列表 ====================
    function renderStep1List() {
        setSubViewBack?.(null);
        body.replaceChildren();
        footer.replaceChildren();

        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';

        const filterTabs = document.createElement('div');
        filterTabs.className = 'sts-tabs';
        stage.appendChild(filterTabs);

        const filterRow = document.createElement('div');
        filterRow.className = 'sts-toolbar';

        const searchIn = document.createElement('input');
        searchIn.type = 'search';
        searchIn.className = 'sts-input sts-search';
        searchIn.placeholder = '搜索角色或存档…';
        searchIn.value = searchQuery;
        searchIn.oninput = () => {
            searchQuery = searchIn.value.trim().toLowerCase();
            archiveRenderLimit = ARCHIVE_PAGE_SIZE;
            renderArchiveRows();
        };

        const sortSel = createCustomSelect({
            options: [
                ['size', '体积 ↓'],
                ['floors', '楼层 ↓'],
                ['name', '角色名'],
            ],
            value: sortBy,
            onChange: (val) => {
                sortBy = val;
                archiveRenderLimit = ARCHIVE_PAGE_SIZE;
                renderArchiveRows();
            },
        });

        const selAllBtn = document.createElement('button');
        selAllBtn.type = 'button';
        selAllBtn.className = 'sts-btn sts-btn-sm';
        selAllBtn.textContent = '全选';

        const selClearBtn = document.createElement('button');
        selClearBtn.type = 'button';
        selClearBtn.className = 'sts-btn sts-btn-sm';
        selClearBtn.textContent = '清空';

        const scanBtn = document.createElement('button');
        scanBtn.type = 'button';
        scanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        scanBtn.innerHTML = hasScanned
            ? '<i class="fa-solid fa-arrows-rotate"></i><span>重扫</span>'
            : '<i class="fa-solid fa-magnifying-glass"></i><span>扫描</span>';

        filterRow.append(searchIn, sortSel, selAllBtn, selClearBtn, scanBtn);
        stage.appendChild(filterRow);

        const step1Progress = createScanProgressBar();
        step1Progress.el.style.margin = '0 0 10px';
        stage.appendChild(step1Progress.el);

        const listEl = document.createElement('div');
        listEl.className = 'sts-list';
        stage.appendChild(listEl);
        body.appendChild(stage);

        const splitWrap = document.createElement('div');
        splitWrap.className = 'sts-footer-split';

        const batchDeleteBtn = document.createElement('button');
        batchDeleteBtn.type = 'button';
        batchDeleteBtn.className = 'sts-btn sts-btn-danger-outline';
        batchDeleteBtn.disabled = true;
        batchDeleteBtn.title = '删除选中的历史存档（当前默认存档自动保护跳过）';

        const centerStatus = document.createElement('div');
        centerStatus.className = 'sts-footer-split-center';

        const nextStepBtn = document.createElement('button');
        nextStepBtn.type = 'button';
        nextStepBtn.className = 'sts-btn sts-btn-primary';
        nextStepBtn.disabled = true;

        const exportBtn = document.createElement('button');
        exportBtn.type = 'button';
        exportBtn.className = 'sts-btn';
        exportBtn.textContent = '导出存档';
        exportBtn.disabled = true;
        exportBtn.onclick = async () => {
            if (busy || scanning || disposed) return;
            const targets = archives.filter(item => selectedUids.has(item.uid));
            if (!targets.length) return;
            exportBtn.disabled = true;
            try {
                const { openArchiveExport } = await import('../core/archive-export.js');
                if (!disposed && stage.isConnected && !busy && !scanning) openArchiveExport(targets);
            } catch (err) {
                notify('error', err.message);
            } finally {
                if (stage.isConnected) updateStep1Footer();
            }
        };
        splitWrap.append(batchDeleteBtn, centerStatus, exportBtn, nextStepBtn);
        footer.appendChild(splitWrap);

        function refreshFilterTabs() {
            const stubCount = archives.filter(isStubArchive).length;
            const largeCount = archives.filter(a => a.sizeBytes >= 512 * 1024).length;
            filterTabs.replaceChildren();
            for (const [val, label, count, tip] of [
                ['all', '全部', archives.length, ''],
                ['stub', '空废档', stubCount, '0~1 楼存档，全选自动跳过各角色当前档'],
                ['large', '≥500KB', largeCount, ''],
            ]) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `sts-tab ${filterType === val ? 'active' : ''}`;
                btn.innerHTML = `<span>${label}</span><span class="sts-badge">${count}</span>`;
                if (tip) btn.title = tip;
                btn.onclick = () => {
                    filterType = val;
                    archiveRenderLimit = ARCHIVE_PAGE_SIZE;
                    renderArchiveRows();
                };
                filterTabs.appendChild(btn);
            }
        }

        function updateStep1Footer() {
            const totalBytes = archives.reduce((s, a) => s + (a.sizeBytes || 0), 0);
            const selList = archives.filter(a => selectedUids.has(a.uid));
            const selCount = selList.length;
            const selBytes = selList.reduce((s, a) => s + (a.sizeBytes || 0), 0);
            const delTargets = getDeletableSelected();

            if (selCount > 0) {
                centerStatus.textContent = `已选 ${selCount} 项 · ${formatBytes(selBytes)}`;
            } else if (hasScanned) {
                centerStatus.textContent = `${archives.length} 份 · ${formatBytes(totalBytes)}`;
            } else {
                centerStatus.textContent = '';
            }

            batchDeleteBtn.textContent = delTargets.length > 0 ? `删除 (${delTargets.length})` : '删除';
            batchDeleteBtn.disabled = busy || scanning || delTargets.length === 0;

            exportBtn.disabled = busy || scanning || !selCount;
            nextStepBtn.textContent = '配置裁剪';
            nextStepBtn.disabled = busy || scanning || selCount === 0;
        }

        function renderArchiveRows() {
            refreshFilterTabs();
            listEl.replaceChildren();

            if (!hasScanned && !scanning) {
                const ctx = getSTContext();
                const cLen = Array.isArray(ctx?.characters) ? ctx.characters.length : 0;
                const gLen = Array.isArray(ctx?.groups) ? ctx.groups.length : 0;
                const readyBox = document.createElement('div');
                readyBox.className = 'sts-empty';
                readyBox.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:12px;padding:28px 12px;';
                const tip = document.createElement('div');
                tip.innerHTML = `<b>${cLen}</b> 角色 · <b>${gLen}</b> 群聊`;
                const startBtn = document.createElement('button');
                startBtn.type = 'button';
                startBtn.className = 'sts-btn sts-btn-primary sts-pill-btn';
                startBtn.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i><span>扫描全馆存档</span>';
                startBtn.onclick = triggerScan;
                readyBox.append(tip, startBtn);
                listEl.appendChild(readyBox);
                updateStep1Footer();
                return;
            }

            const visible = getVisibleArchives();
            if (!visible.length) {
                const empty = document.createElement('div');
                empty.className = 'sts-empty';
                empty.textContent = scanning ? '扫描中…' : (archives.length ? '无匹配存档' : '暂无聊天存档');
                listEl.appendChild(empty);
                updateStep1Footer();
                return;
            }

            const frag = document.createDocumentFragment();
            const slice = visible.length > archiveRenderLimit ? visible.slice(0, archiveRenderLimit) : visible;

            for (const item of slice) {
                const row = document.createElement('div');
                row.className = 'sts-list-item';
                if (selectedUids.has(item.uid)) row.classList.add('is-selected');

                const checkZone = document.createElement('label');
                checkZone.className = 'sts-check-zone';
                checkZone.onclick = (e) => e.stopPropagation();

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = selectedUids.has(item.uid);
                cb.disabled = busy;
                cb.onchange = () => {
                    if (cb.checked) selectedUids.add(item.uid);
                    else selectedUids.delete(item.uid);
                    row.classList.toggle('is-selected', cb.checked);
                    updateStep1Footer();
                };
                checkZone.appendChild(cb);

                const main = document.createElement('div');
                main.className = 'sts-list-main';
                if (!isCoarsePointer) {
                    main.style.cursor = 'pointer';
                    main.onclick = () => {
                        if (busy) return;
                        cb.checked = !cb.checked;
                        cb.onchange();
                    };
                }

                main.innerHTML = `
                    <div class="sts-list-title">
                        <span>${escapeHtml(item.charName)}</span>
                        ${item.isGroup ? '<span class="sts-badge">群聊</span>' : ''}
                        ${item.isCurrentOfOwner ? `<span class="sts-badge sts-badge-em" title="当前默认存档，删整档时自动保护跳过">当前</span>` : ''}
                        ${item.resultNote ? `<span class="sts-badge sts-badge-${item.resultBad ? 'danger' : 'good'}">${escapeHtml(item.resultNote)}</span>` : ''}
                    </div>
                    <div class="sts-list-sub">${escapeHtml(item.chatId)}</div>
                `;

                const sizeCol = document.createElement('div');
                sizeCol.className = 'sts-item-size';
                const sizeMain = document.createElement('div');
                sizeMain.className = 'sts-item-size-main';
                if (item.sizeBytes >= 5 * 1024 * 1024) sizeMain.classList.add('is-heavy');
                else if (item.sizeBytes >= 1024 * 1024) sizeMain.classList.add('is-medium');
                sizeMain.innerHTML = formatSizeHtml(Number.isFinite(item.sizeBytes) ? formatBytes(item.sizeBytes) : item.sizeStr);
                const sizeSub = document.createElement('div');
                sizeSub.className = 'sts-item-size-sub';
                sizeSub.textContent = `${item.floors} 楼`;
                sizeCol.append(sizeMain, sizeSub);

                const txtBtn = document.createElement('button');
                txtBtn.type = 'button';
                txtBtn.className = 'sts-btn sts-btn-sm sts-pill-btn';
                txtBtn.title = '导出小说 TXT';
                txtBtn.textContent = 'TXT';
                txtBtn.disabled = busy;
                txtBtn.onclick = (e) => {
                    e.stopPropagation();
                    onOpenArchiveTxt?.(item);
                };

                row.append(checkZone, main, sizeCol, txtBtn);
                frag.appendChild(row);
            }

            if (visible.length > archiveRenderLimit) {
                const moreBtn = document.createElement('button');
                moreBtn.type = 'button';
                moreBtn.className = 'sts-btn sts-btn-sm';
                moreBtn.style.cssText = 'width:100%;justify-content:center;margin-top:4px;';
                moreBtn.textContent = `加载更多 (${slice.length}/${visible.length})`;
                moreBtn.onclick = () => {
                    archiveRenderLimit += ARCHIVE_PAGE_SIZE;
                    renderArchiveRows();
                };
                frag.appendChild(moreBtn);
            }

            listEl.appendChild(frag);
            updateStep1Footer();
        }

        selAllBtn.onclick = () => {
            if (busy) return;
            for (const a of getVisibleArchives()) {
                if (filterType === 'stub' && a.isCurrentOfOwner) continue;
                selectedUids.add(a.uid);
            }
            renderArchiveRows();
        };

        selClearBtn.onclick = () => {
            if (busy) return;
            selectedUids.clear();
            renderArchiveRows();
        };

        async function triggerScan() {
            if (scanning) {
                abortScan = true;
                return;
            }
            if (busy) return;
            scanning = true;
            abortScan = false;
            selectedUids.clear();
            scanBtn.textContent = '停止';
            step1Progress.show('扫描中…');
            renderArchiveRows();

            try {
                const startEpoch = getArchiveCacheEpoch();
                let lastUiAt = 0;
                const result = await scanAllTavernChats({
                    concurrency: 6,
                    shouldAbort: () => abortScan,
                    onProgress: (done, total, foundCount) => {
                        const now = Date.now();
                        if (done < total && now - lastUiAt < 80) return;
                        lastUiAt = now;
                        step1Progress.update(done, total || 1, `${done}/${total} · 已发现 ${foundCount} 份`);
                    },
                });
                archives = result;
                hasScanned = true;
                archiveRenderLimit = ARCHIVE_PAGE_SIZE;
                if (!abortScan && getArchiveCacheEpoch() === startEpoch) {
                    cachedArchives = result;
                    cachedArchivesEpoch = startEpoch;
                    persistArchivesSnapshot();
                    onStatsUpdated?.(readQuickTavernCounts());
                }
            } catch (err) {
                notify('error', `扫描存档失败：${err?.message || err}`);
            } finally {
                scanning = false;
                scanBtn.innerHTML = hasScanned
                    ? '<i class="fa-solid fa-arrows-rotate"></i><span>重扫</span>'
                    : '<i class="fa-solid fa-magnifying-glass"></i><span>扫描</span>';
                step1Progress.hide();
                if (listEl.isConnected) renderArchiveRows();
            }
        }

        scanBtn.onclick = triggerScan;

        batchDeleteBtn.onclick = async () => {
            if (busy || scanning) return;
            const targets = getDeletableSelected();
            if (!targets.length) return;
            const skippedProtected = selectedUids.size - targets.length;
            const totalDelBytes = targets.reduce((s, t) => s + (t.sizeBytes || 0), 0);
            const previewHtml = targets.slice(0, 12)
                .map(t => `<li>${escapeHtml(t.charName)} · <code>${escapeHtml(t.chatId)}</code> (${t.floors} 楼)</li>`)
                .join('');
            const moreHtml = targets.length > 12 ? `<li>…等共 ${targets.length} 份存档</li>` : '';

            const ok = await confirmModal({
                title: '确认永久删除聊天存档',
                messageHtml: `即将彻底删除以下 <strong>${targets.length}</strong> 份历史聊天文件（预计释放 <strong>${formatBytes(totalDelBytes)}</strong>，不可恢复）：${skippedProtected > 0 ? `<br><span class="sts-hint">已自动保护跳过 ${skippedProtected} 份当前默认存档</span>` : ''}<ul style="margin:8px 0;padding-left:20px;max-height:160px;overflow:auto;">${previewHtml}${moreHtml}</ul>`,
                confirmText: `确认删除 (${targets.length})`,
                danger: true,
            });
            if (!ok || disposed) return;

            busy = true;
            updateStep1Footer();
            step1Progress.show(`删除中 (0/${targets.length})…`);

            let deletedCount = 0;
            let freedBytes = 0;
            let failCount = 0;
            const deletedSet = new Set();

            try {
                for (let i = 0; i < targets.length; i++) {
                    if (disposed) break;
                    const t = targets[i];
                    step1Progress.update(i, targets.length, `删除 (${i + 1}/${targets.length})：${t.charName}`);
                    try {
                        await deleteSavedChatArchive(t);
                        deletedSet.add(t.uid);
                        selectedUids.delete(t.uid);
                        deletedCount++;
                        freedBytes += t.sizeBytes || 0;
                    } catch (err) {
                        failCount++;
                        console.warn(`[ST-Slimmer] 删除存档失败 (${t.chatId}):`, err);
                    }
                }
                if (deletedSet.size) {
                    archives = archives.filter(a => !deletedSet.has(a.uid));
                    cachedArchives = archives;
                    cachedArchivesEpoch = getArchiveCacheEpoch();
                    persistArchivesSnapshot();
                    onStatsUpdated?.(readQuickTavernCounts());
                }
                notify(
                    failCount ? 'warning' : 'success',
                    `已删除 ${deletedCount} 份聊天存档，释放约 ${formatBytes(freedBytes)}${failCount ? `（${failCount} 份跳过）` : ''}`,
                );
            } finally {
                busy = false;
                step1Progress.hide();
                if (listEl.isConnected) renderArchiveRows();
            }
        };

        nextStepBtn.onclick = () => {
            if (busy || scanning || !selectedUids.size) return;
            renderBatchPurpose();
        };

        renderArchiveRows();
    }

    function renderBatchPurpose(initial, selection = { reviews: new Map(), omitted: new Set(), versions: new Map() }) {
        setSubViewBack?.(renderStep1List, '返回列表');
        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';
        const picker = createPurposePicker({
            batch: true, count: selectedUids.size, initial, onNext: range => renderStep2Configure(range, selection),
        });
        stage.append(picker.el);
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'sts-btn';
        back.textContent = '← 返回重选';
        back.onclick = renderStep1List;
        body.replaceChildren(stage);
        footer.replaceChildren(back, picker.next);
        body.scrollTop = 0;
    }

    async function renderStep2Configure(range, selection) {
        const targets = archives.filter(a => selectedUids.has(a.uid));
        if (!targets.length) {
            renderStep1List();
            return;
        }

        let ruleConfigCtrl = null;
        let step2Disposed = false;
        let previewTimer = null;
        const leaveConfig = (destination) => {
            if (busy) return;
            step2Disposed = true;
            clearTimeout(previewTimer);
            ruleConfigCtrl?.flush?.();
            destination();
        };
        const goBackToStep1 = () => leaveConfig(renderStep1List);
        setSubViewBack?.(goBackToStep1, '返回列表');

        body.replaceChildren();
        footer.replaceChildren();
        body.scrollTop = 0;

        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';

        const selCount = targets.length;
        const totalFloors = targets.reduce((s, a) => s + (Number(a.floors) || 0), 0);
        const selBytes = targets.reduce((s, a) => s + (Number(a.sizeBytes) || 0), 0);

        // 按体积降序决定抽样优先级（默认优先预览最大的一份存档，支持下拉切换任意已选存档）
        const sortedForSample = [...targets].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
        let previewUid = sortedForSample[0].uid;

        // 1. 顶部摘要条
        const summary = document.createElement('div');
        summary.className = 'sts-wizard-summary';
        summary.innerHTML = `<i class="fa-solid fa-scissors"></i><span>已选 ${selCount} 份存档 · 合计 ${totalFloors} 楼 (${formatBytes(selBytes)})</span>`;
        stage.appendChild(summary);

        let recomputeSamplePreview = () => {};
        const scheduleSamplePreview = () => {
            clearTimeout(previewTimer);
            previewTimer = setTimeout(() => recomputeSamplePreview(true), 240);
        };

        const controls = createRangeCard(range, {
            batch: true,
            onBack: () => leaveConfig(() => renderBatchPurpose(range.purpose, selection)),
            onChange: immediate => immediate ? recomputeSamplePreview(false) : scheduleSamplePreview(),
        });
        stage.appendChild(controls.el);

        // 3. 清理内容规则（精简双列胶囊开关 + 自动抽样检出标签胶囊 + 折叠自定义区间规则）
        const ruleHolder = document.createElement('div');
        stage.appendChild(ruleHolder);

        // 4. 单框原位标红裁剪预览 & 存档楼层源码查看器
        const inspectorHolder = document.createElement('div');
        stage.appendChild(inspectorHolder);

        const step2Progress = createScanProgressBar();
        step2Progress.el.style.margin = '10px 0 0';
        stage.appendChild(step2Progress.el);

        body.appendChild(stage);

        // 5. 底栏：左「← 返回重选」，右「开始裁剪 (N)」+ 实时预估提示
        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'sts-btn';
        backBtn.textContent = '← 返回重选';
        backBtn.onclick = goBackToStep1;

        const rightBox = document.createElement('div');
        rightBox.className = 'sts-footer-actions';
        rightBox.style.gap = '10px';

        const noteSpan = document.createElement('span');
        noteSpan.className = 'sts-footer-meta-sub';
        noteSpan.textContent = '确认时可先下载备份';

        const startTrimBtn = document.createElement('button');
        startTrimBtn.disabled = selCount === 1;
        startTrimBtn.type = 'button';
        startTrimBtn.className = 'sts-btn sts-btn-primary';
        startTrimBtn.textContent = `开始裁剪 (${selCount})`;

        rightBox.append(noteSpan, startTrimBtn);
        footer.append(backBtn, rightBox);

        const [backup, review, slimmer] = await Promise.all([
            import('../core/trim-backup.js'), import('../core/trim-review.js'), import('./chat-slimmer.js'),
        ]);
        const { assertUnchanged, chatStamp, confirmTrim } = backup;
        const { createReview, createArchiveChoices } = review;
        const {
            createTrimInspector,
            fetchSavedChatData,
            readTrimBackup,
            liveStamp,
            parseFloorRanges,
            planChatMessagesTrim,
            renderTrimRuleConfigurator,
            trimSavedChatFile,
        } = slimmer;
        if (!ruleHolder.isConnected || disposed || step2Disposed) return;

        const { versions } = selection;
        const sampledCache = new Map(); // uid -> messages[]
        // 重新选择存档后，不沿用上一批勾选的附加字段。
        delete workingTrimOptions.dynamicExtraTargets;
        const scanned = new Set();

        const buildCurrentPlanOpts = () => ({
            ...trimRangeOptions(range),
            clampCustomRange: selCount > 1,
            trimOptions: workingTrimOptions,
            tagRules: workingTagRules,
        });

        // 串行读取，快速切换时跳过已过期的预览请求。仅当前预览持有正文。
        let pending = Promise.resolve();
        function loadArchiveMessages(item, sample = false) {
            const load = async () => {
                if (disposed || step2Disposed || busy || !stage.isConnected) return;
                if (sampledCache.has(item.uid) || (sample ? scanned.has(item.uid) : previewUid !== item.uid)) return;
                const ctx = getSTContext();
                const live = isTargetActiveChat(item) && Array.isArray(ctx?.chat);
                const { header, messages } = live ? { messages: ctx.chat } : await fetchSavedChatData(item);
                if (disposed || step2Disposed || busy || !stage.isConnected) return;
                const version = live ? liveStamp(ctx) : chatStamp(messages, header);
                assertUnchanged(versions.get(item.uid), version);
                versions.set(item.uid, version);
                if (previewUid === item.uid) sampledCache.set(item.uid, messages);
                if (!scanned.has(item.uid) && scanned.size < 5) {
                    ruleConfigCtrl.setSampledMessages(messages, { append: true });
                    scanned.add(item.uid);
                }
            };
            const task = pending.then(load);
            pending = task.catch(() => {});
            return task;
        }

        const { reviews, omitted } = selection;
        const selectedTargets = () => targets.filter(item => !omitted.has(item.uid));
        if (selCount > 1) {
            inspectorHolder.append(createArchiveChoices(sortedForSample, omitted, count => {
                startTrimBtn.textContent = `开始裁剪 (${count})`;
                startTrimBtn.disabled = !count;
                recomputeSamplePreview(false);
            }));
        }
        const inspector = createTrimInspector({
            onSelection(selected) {
                if (selCount === 1) startTrimBtn.disabled = busy || !selected.changedFloors;
                if (omitted.has(previewUid)) noteSpan.textContent = '当前预览档已排除';
                else if (range.protect && sampledCache.get(previewUid)?.length <= range.count) {
                    noteSpan.textContent = '当前预览档全部受保护，将跳过';
                } else {
                    noteSpan.textContent = `预览档已选 ${selected.changedFloors} 楼 · −${formatBytes(selected.savedBytes)} · 可备份`;
                }
            },
            archives: sortedForSample,
            initialArchiveUid: previewUid,
            defaultOpen: true,
            defaultOpenOnNoHit: true,
            onSelectArchive: async (nextUid) => {
                if (disposed || step2Disposed || busy) return;
                const targetItem = targets.find(t => t.uid === nextUid);
                if (!targetItem) return;
                previewUid = nextUid;
                if (!sampledCache.has(nextUid)) {
                    sampledCache.clear();
                    inspector.setLoading(`正在读取「${targetItem.charName}」存档内容…`);
                    try {
                        await loadArchiveMessages(targetItem);
                        if (disposed || step2Disposed || busy || previewUid !== nextUid) return;
                    } catch (err) {
                        if (!disposed && !step2Disposed && previewUid === nextUid) {
                            inspector.update({ messages: [], plan: null, archiveUid: nextUid, errorMsg: `读取预览失败：${err?.message || err}` });
                        }
                        return;
                    }
                }
                recomputeSamplePreview(false);
            },
        });
        inspectorHolder.appendChild(inspector.el);

        recomputeSamplePreview = (shouldPersist = true) => {
            clearTimeout(previewTimer);
            previewTimer = null;
            if (disposed || step2Disposed || !stage.isConnected) return;
            if (shouldPersist) persistTrimSettings();

            const msgs = sampledCache.get(previewUid);
            if (!Array.isArray(msgs)) return;

            try {
                const plan = planChatMessagesTrim(msgs, buildCurrentPlanOpts());
                ruleConfigCtrl?.setEmptyBlockedRules(plan.emptyBlockedByRule);
                if (!reviews.has(previewUid)) reviews.set(previewUid, createReview());
                inspector.update({ messages: msgs, plan, archiveUid: previewUid, review: reviews.get(previewUid) });
            } catch (err) {
                ruleConfigCtrl?.setEmptyBlockedRules(new Map());
                inspector.update({ messages: msgs, plan: null, archiveUid: previewUid, errorMsg: err.message });
                if (selCount === 1) startTrimBtn.disabled = true;
                noteSpan.textContent = '确认时可先下载备份';
            }
        };

        ruleConfigCtrl = renderTrimRuleConfigurator(ruleHolder, {
            trimOptions: workingTrimOptions,
            tagRules: workingTagRules,
            compactMode: true,
            foldTagRules: true,
            onChange: () => recomputeSamplePreview(true),
        });

        // 后台非阻塞抽样嗅探（优先拉取最大存档秒出预览与标签胶囊，多选时再静默补扫其余前 2 份大档的标签）
        (async () => {
            const sampleCandidates = sortedForSample.filter(a => !a.isEmpty).slice(0, 3);
            if (!sampleCandidates.length) sampleCandidates.push(sortedForSample[0]);

            inspector.setLoading('正在读取存档内容与标签格式…');
            ruleConfigCtrl.setSampledMessages([], { loadingText: '正在扫描所选存档内的标签与附加字段…' });

            const firstItem = sampleCandidates[0];
            try {
                await loadArchiveMessages(firstItem, true);
                if (disposed || step2Disposed || busy || !stage.isConnected) return;
                if (previewUid === firstItem.uid) {
                    recomputeSamplePreview(false);
                }
            } catch (err) {
                if (disposed || step2Disposed || !stage.isConnected) return;
                if (!scanned.size) ruleConfigCtrl.setSampledMessages([]);
                if (previewUid === firstItem.uid) {
                    inspector.update({ messages: [], plan: null, archiveUid: firstItem.uid, errorMsg: `读取存档预览失败：${err?.message || err}` });
                }
            }

            for (let i = 1; i < sampleCandidates.length; i++) {
                if (disposed || step2Disposed || !stage.isConnected || busy) return;
                const item = sampleCandidates[i];
                try {
                    await loadArchiveMessages(item, true);
                    if (disposed || step2Disposed || busy || !stage.isConnected) return;
                    if (previewUid === item.uid) {
                        recomputeSamplePreview(false);
                    }
                } catch {}
            }
        })();

        startTrimBtn.onclick = async () => {
            const targets = selectedTargets();
            if (busy || disposed || step2Disposed || !targets.length) return;
            ruleConfigCtrl?.flush?.();
            const jobPlanOpts = structuredClone(buildCurrentPlanOpts());
            if (jobPlanOpts.scope === 'custom') {
                try {
                    parseFloorRanges(jobPlanOpts.rangeText, Number.MAX_SAFE_INTEGER);
                } catch (err) {
                    notify('warning', err.message);
                    controls.custom.focus();
                    return;
                }
            }
            persistTrimSettings();

            const jobReviews = structuredClone(reviews);
            const rangeDesc = describeTrimRange(jobPlanOpts);
            const valid = () => !disposed && !step2Disposed && stage.isConnected;
            const decision = await confirmTrim({
                summary: `${rangeDesc}。将处理 ${targets.length} 份存档，保留取消勾选和未确认的大幅删减楼层。`,
                targets, valid,
                read: item => readTrimBackup(item, versions.get(item.uid)),
            });
            if (!decision || !valid()) return;

            busy = true;
            sampledCache.clear();
            inspector.setLoading('正在裁剪…');
            backBtn.disabled = true;
            startTrimBtn.disabled = true;
            startTrimBtn.textContent = '裁剪中…';
            const interactiveEls = [...stage.querySelectorAll('input, select, button')];
            for (const el of interactiveEls) el.disabled = true;
            step2Progress.show(`裁剪中 (0/${targets.length})…`);

            let successCount = 0;
            let protectedCount = 0;
            let heldFloors = 0;
            let failCount = 0;
            let totalSaved = 0;

            try {
                for (let i = 0; i < targets.length; i++) {
                    if (disposed) break;
                    const t = targets[i];
                    step2Progress.update(i, targets.length, `裁剪中 (${i + 1}/${targets.length})：${t.charName} - ${t.chatId}`);
                    try {
                        if (decision.errors.has(t.uid)) throw new Error('备份失败：' + decision.errors.get(t.uid));
                        const guard = decision.guards.get(t.uid) ?? { version: versions.get(t.uid) };
                        const res = await trimSavedChatFile(t, jobPlanOpts, jobReviews.get(t.uid), guard);
                        heldFloors += res.heldFloors || 0;
                        t.resultBad = false;
                        if (res.changedFloors > 0) {
                            successCount++;
                            totalSaved += res.savedBytes;
                            t.sizeBytes = Math.max(0, t.sizeBytes - res.savedBytes);
                            t.sizeStr = formatBytes(t.sizeBytes);
                            t.resultNote = `−${formatBytes(res.savedBytes)} (${res.changedFloors}楼)`;
                        } else {
                            const protectedAll = jobPlanOpts.protectRecentFloors > 0 && res.totalFloors <= jobPlanOpts.protectRecentFloors;
                            if (protectedAll) protectedCount++;
                            t.resultNote = protectedAll ? '全部受保护，已跳过' : res.heldFloors ? `已保留 ${res.heldFloors} 楼` : '无命中';
                        }
                    } catch (err) {
                        failCount++;
                        t.resultBad = true;
                        t.resultNote = `失败 · ${err?.message || err}`;
                    }
                    await nextFrame();
                }
                if (cachedArchives === archives) {
                    cachedArchivesEpoch = getArchiveCacheEpoch();
                    persistArchivesSnapshot();
                }
                step2Progress.update(targets.length, targets.length);
                onStatsUpdated?.(readQuickTavernCounts());
                notify(
                    failCount ? 'warning' : 'success',
                    `已裁剪 ${successCount} 份 · 跳过 ${targets.length - successCount - failCount} 份 · 失败 ${failCount} 份 · 释放 ${formatBytes(totalSaved)}`
                    + (protectedCount ? ` · ${protectedCount} 份全部受保护` : '')
                    + (heldFloors ? ` · 另保留 ${heldFloors} 楼` : ''),
                );
            } finally {
                busy = false;
                if (stage.isConnected && !disposed) {
                    renderStep1List();
                }
            }
        };
    }

    renderStep1List();
    if (!hasScanned) {
        (async () => {
            const ok = await hydrateDashboardSnapshots();
            if (disposed || !ok || !Array.isArray(cachedArchives)) return;
            if (cachedArchivesEpoch !== getArchiveCacheEpoch()) {
                await refreshActiveOwnerArchivesIncrementally();
            }
            if (disposed || scanning) return;
            archives = cachedArchives;
            hasScanned = true;
            onStatsUpdated?.(readQuickTavernCounts());
            if (body.isConnected) renderStep1List();
        })().catch(() => {});
    } else if (cachedArchivesEpoch !== getArchiveCacheEpoch()) {
        (async () => {
            await refreshActiveOwnerArchivesIncrementally();
            if (disposed || scanning || !Array.isArray(cachedArchives)) return;
            archives = cachedArchives;
            onStatsUpdated?.(readQuickTavernCounts());
            if (body.isConnected) renderStep1List();
        })().catch(() => {});
    }
    return () => {
        disposed = true;
        abortScan = true;
    };
}

/**
 * 打开或平滑切换单窗口瘦身总控台
 * @param {string | { initialTab?: string }} [arg='overview']
 */
export function openSlimmerDashboard(arg = 'overview') {
    const requestedTab = typeof arg === 'string' ? (arg || 'overview') : (arg?.initialTab || 'overview');

    if (activeHubController) {
        activeHubController.switchTo(requestedTab);
        return;
    }

    const hasActiveChat = Boolean(getActiveChatTarget());
    const navGroups = [
        {
            label: '',
            items: [
                { id: 'overview', label: '总览', icon: 'fa-table-cells-large' },
            ],
        },
        {
            label: '聊天',
            items: [
                ...(hasActiveChat ? [
                    { id: 'current_chat', label: '当前会话', icon: 'fa-scissors' },
                    { id: 'novel_txt', label: '导出 TXT', icon: 'fa-book-open' },
                ] : []),
                { id: 'chats', label: '全馆存档', icon: 'fa-box-archive' },
            ],
        },
        {
            label: '资产',
            items: [
                { id: 'characters', label: '角色卡', icon: 'fa-user-group' },
                { id: 'worldbooks', label: '世界书', icon: 'fa-book-atlas' },
                { id: 'presets', label: '预设', icon: 'fa-sliders' },
                { id: 'regex', label: '正则', icon: 'fa-code' },
                { id: 'themes', label: '美化主题', icon: 'fa-palette' },
            ],
        },
        {
            label: '维护',
            items: [
                { id: 'storage', label: '缓存残留', icon: 'fa-database' },
                { id: 'plugins', label: '插件体检', icon: 'fa-stethoscope' },
            ],
        },
    ];

    let cleanupCurrentView = null;
    let closed = false;
    let currentTabId = 'overview';
    let subViewOverride = null; // { fn, label, titleHtml? }

    const narrowMql = globalThis.matchMedia?.('(max-width: 700px)') || null;

    const { navSlot, body, footer, close, setTitle, setBackAction } = openModal({
        id: 'sts-hub-overlay',
        title: '<i class="fa-solid fa-broom"></i><span>酒馆瘦身管家</span>',
        size: 'hub',
        withNavSlot: true,
        onClose: () => {
            closed = true;
            narrowMql?.removeEventListener?.('change', syncHeaderBar);
            try { cleanupCurrentView?.(); } catch {}
            cleanupCurrentView = null;
            activeHubController = null;
        },
    });

    const tabButtons = new Map();
    const tabMetaMap = new Map();
    const tabBadgeEls = new Map();

    navGroups.forEach((group) => {
        if (group.label) {
            const head = document.createElement('div');
            head.className = 'sts-hub-group';
            head.textContent = group.label;
            navSlot.appendChild(head);
        }
        for (const item of group.items) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sts-hub-tab';
            btn.innerHTML = `<i class="fa-solid ${item.icon}"></i><span class="sts-hub-tab-label">${item.label}</span>`;
            const badgeEl = document.createElement('span');
            badgeEl.className = 'sts-hub-tab-badge';
            btn.appendChild(badgeEl);
            btn.onclick = () => switchTo(item.id);
            navSlot.appendChild(btn);
            tabButtons.set(item.id, btn);
            tabMetaMap.set(item.id, item);
            tabBadgeEls.set(item.id, badgeEl);
        }
    });

    const refinedFloors = { worlds: 0, presets: 0 };
    let regexTotal = null;
    function setRegexCount(count) {
        if (closed || count === regexTotal) return;
        regexTotal = count;
        const badge = tabBadgeEls.get('regex');
        if (badge) badge.textContent = String(count);
    }
    let pluginTotal = null;
    function setPluginCount(count) {
        pluginTotal = count;
        const badge = tabBadgeEls.get('plugins');
        if (badge) badge.textContent = String(count ?? '');
    }

    function updateNavBadges(counts = null) {
        const isRefined = Boolean(counts && counts._refined);
        const c = counts || readQuickTavernCounts();
        if (isRefined) {
            refinedFloors.worlds = c.worlds || 0;
            refinedFloors.presets = c.presets || 0;
            if (c.thirdPartyPlugins != null && pluginTotal == null) setPluginCount(c.thirdPartyPlugins);
        }
        const setB = (id, val) => {
            const el = tabBadgeEls.get(id);
            if (el) el.textContent = val ? String(val) : '';
        };
        setB('chats', c.cacheFresh ? c.archiveCount : '');
        setB('characters', c.chars || '');
        setB('worldbooks', Math.max(c.worlds || 0, refinedFloors.worlds) || '');
        setB('presets', Math.max(c.presets || 0, refinedFloors.presets) || '');
        setRegexCount(isRefined ? c.regexes : (regexTotal ?? c.regexes));
        setB('themes', c.themes || '');
    }
    updateNavBadges();
    if (requestedTab !== 'overview') {
        refineQuickCountsFromMemory(readQuickTavernCounts()).then((r) => {
            r._refined = true;
            updateNavBadges(r);
        }).catch(() => {});
    }

    function syncHeaderBar() {
        if (closed) return;
        const isNarrow = Boolean(narrowMql?.matches);
        if (subViewOverride) {
            setBackAction(subViewOverride.fn, subViewOverride.label);
            if (subViewOverride.titleHtml) setTitle(subViewOverride.titleHtml);
            return;
        }
        if (currentTabId === 'overview') {
            setBackAction(null);
            setTitle('<i class="fa-solid fa-broom"></i><span>酒馆瘦身管家</span>');
            return;
        }
        const meta = tabMetaMap.get(currentTabId);
        const titleHtml = meta
            ? `<i class="fa-solid ${meta.icon}"></i><span>${meta.label}</span>`
            : '<i class="fa-solid fa-broom"></i><span>酒馆瘦身管家</span>';
        setTitle(titleHtml);
        if (isNarrow) {
            setBackAction(() => switchTo('overview'), '总览');
        } else {
            setBackAction(null);
        }
    }

    narrowMql?.addEventListener?.('change', syncHeaderBar);

    let switchSeq = 0;

    function mountFreshViewSlots() {
        const viewBody = document.createElement('div');
        viewBody.className = 'sts-slot-contents';
        const viewFooter = document.createElement('div');
        viewFooter.className = 'sts-slot-contents';
        body.replaceChildren(viewBody);
        footer.replaceChildren(viewFooter);
        return { viewBody, viewFooter };
    }

    async function switchTo(tabId, extraPayload = null) {
        if (closed) return;
        const isArchiveTxt = tabId === 'archive_txt' && Boolean(extraPayload);
        const targetId = isArchiveTxt
            ? 'chats'
            : (tabButtons.has(tabId) ? tabId : (tabId === 'current_chat' || tabId === 'novel_txt' ? 'chats' : 'overview'));

        const mySeq = ++switchSeq;
        try { cleanupCurrentView?.(); } catch {}
        cleanupCurrentView = null;

        currentTabId = targetId;
        subViewOverride = isArchiveTxt
            ? {
                fn: () => switchTo('chats'),
                label: '全馆存档',
                titleHtml: '<i class="fa-solid fa-book-open"></i><span>导出小说 TXT</span>',
            }
            : null;
        syncHeaderBar();
        updateNavBadges();
        if (mySeq > 1 && targetId !== 'overview' && targetId !== 'regex') {
            countCurrentRegex().then(count => {
                if (mySeq === switchSeq) setRegexCount(count);
            }).catch(() => {});
        }

        for (const [id, btn] of tabButtons) {
            btn.classList.toggle('active', id === targetId);
        }

        body.scrollTop = 0;
        const { viewBody, viewFooter } = mountFreshViewSlots();
        const common = { onClose: close };

        try {
            let cleanup = null;
            if (isArchiveTxt) {
                const { renderNovelExportView } = await import('./novel-exporter.js');
                if (mySeq !== switchSeq || closed) return;
                cleanup = await renderNovelExportView(viewBody, viewFooter, {
                    ...common,
                    externalTarget: extraPayload,
                    onBack: () => switchTo('chats'),
                });
            } else {
                switch (targetId) {
                    case 'overview':
                        cleanup = renderOverviewView(viewBody, viewFooter, {
                            switchTo,
                            onStatsUpdated: counts => {
                                if (mySeq !== switchSeq || closed) return;
                                if (counts?.thirdPartyPlugins != null) setPluginCount(counts.thirdPartyPlugins);
                                updateNavBadges(counts);
                            },
                        });
                        break;
                    case 'current_chat': {
                        const { renderCurrentChatSlimmerView } = await import('./chat-slimmer.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = renderCurrentChatSlimmerView(viewBody, viewFooter, {
                            onClose: null,
                            onJumpClose: close,
                        });
                        break;
                    }
                    case 'novel_txt': {
                        const { renderNovelExportView } = await import('./novel-exporter.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderNovelExportView(viewBody, viewFooter, common);
                        break;
                    }
                    case 'characters': {
                        const { renderCharacterCleanupView } = await import('./character-manager.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderCharacterCleanupView(viewBody, viewFooter, common);
                        break;
                    }
                    case 'worldbooks': {
                        const { renderWorldbookCleanupView } = await import('./worldbook-manager.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderWorldbookCleanupView(viewBody, viewFooter, common);
                        break;
                    }
                    case 'presets': {
                        const { renderPresetCleanupView } = await import('./preset-manager.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderPresetCleanupView(viewBody, viewFooter, common);
                        break;
                    }
                    case 'regex': {
                        const { renderRegexCleanupView } = await import('./regex-theme-manager.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderRegexCleanupView(viewBody, viewFooter, { ...common, onCount: setRegexCount });
                        break;
                    }
                    case 'themes': {
                        const { renderThemeCleanupView } = await import('./regex-theme-manager.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderThemeCleanupView(viewBody, viewFooter, common);
                        break;
                    }
                    case 'storage': {
                        const { renderStorageCleanerView } = await import('./storage-cleaner.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderStorageCleanerView(viewBody, viewFooter, common);
                        break;
                    }
                    case 'plugins': {
                        const { renderPluginDoctorView } = await import('./plugin-doctor.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = await renderPluginDoctorView(viewBody, viewFooter, { ...common, onCount: setPluginCount });
                        break;
                    }
                    case 'chats':
                    default:
                        cleanup = renderAllChatsManagerView(viewBody, viewFooter, {
                            ...common,
                            onOpenArchiveTxt: (archiveItem) => switchTo('archive_txt', archiveItem),
                            onStatsUpdated: updateNavBadges,
                            setSubViewBack: (fnOrNull, label = '返回列表') => {
                                if (mySeq !== switchSeq || closed) return;
                                subViewOverride = fnOrNull
                                    ? {
                                        fn: fnOrNull,
                                        label,
                                        titleHtml: '<i class="fa-solid fa-scissors"></i><span>配置裁剪方案</span>',
                                    }
                                    : null;
                                syncHeaderBar();
                            },
                        });
                        break;
                }
            }
            if (typeof cleanup === 'function') {
                if (mySeq === switchSeq && !closed) cleanupCurrentView = cleanup;
                else { try { cleanup(); } catch {} }
            }
        } catch (err) {
            console.error('[ST-Slimmer] 总控台视图加载失败:', err);
            if (mySeq === switchSeq && !closed) {
                viewBody.innerHTML = `<div class="sts-alert sts-alert-danger">视图加载失败：${escapeHtml(err?.message || err)}</div>`;
            }
        }
    }

    activeHubController = { switchTo, close };
    switchTo(requestedTab);
}
