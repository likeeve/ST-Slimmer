/**
 * 角色卡快手管家 (Character Card Manager)
 * - 导入角色卡拦截快手化：纯前端预解析 PNG/JSON，检测同名或近似名角色（支持多个同名角色自选覆盖哪一个或都不覆盖）
 * - 无损覆盖设定保留聊天记录：更新描述/性格/系统提示词等，100% 不覆盖已有聊天存档！
 * - 卡内附属资产向导：开场白、自带世界书、局部正则、卡内助手脚本支持对比覆盖或合并迁移
 * - 多选删除角色按钮 + 原生删卡弹窗询问连带删除绑定世界书（自动识别独占 vs 与其他卡共用保护）
 */

import {
    apiPost,
    bumpArchiveCacheEpoch,
    byteLength,
    escapeHtml,
    formatBytes,
    getSTContext,
    isTargetActiveChat,
    notify,
    parseSizeToBytes,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
    sanitizeFileName,
} from '../core/context.js';
import { normalizeCharacterCardObject, parseCharacterFile } from '../core/png-parser.js';
import { deleteScanSnapshot, readScanSnapshot, writeScanSnapshot } from '../core/scan-store.js';
import { getSettings } from '../core/settings.js';
import {
    GENERIC_ASSET_SKELETONS,
    extractAssetSeriesKey,
    extractSeriesDisplayName,
    getWorldbookEntriesList,
    isSameResourceName,
    normalizeSkeletonName,
} from '../core/similarity.js';
import {
    confirmModal,
    createCheckItem,
    createCustomSelect,
    createFrameYielder,
    formatSizeHtml,
    openModal,
    renderManualScanStandby,
    renderMergeGroupSelector,
    renderMultiDeleteView,
    runBoundedPool,
} from '../core/ui-modal.js';
import {
    ensureArchiveStatsLoaded,
    getCachedArchiveStatsByAvatar,
    getCachedArchivesByAvatarMap,
    hydrateDashboardSnapshots,
    refreshDirtyArchivesIfNeeded,
    setCachedCharacterCardTotalBytes,
    syncArchiveSnapshotAfterMutation,
} from './dashboard.js';
import {
    buildWorldbookBindingIndex,
    deleteWorldbooksBatch,
    ensureAllCharactersLoaded,
    fetchAllWorldbookNames,
    fetchSingleWorldbookData,
    findUniqueOldWorldbookEntries,
    getEntryCarryKey,
    mergeWorldbookData,
    saveWorldbookData,
} from './worldbook-manager.js';

const WORLD_INFO_MODULE = '../../../../../world-info.js';
const SCRIPT_MODULE = '../../../../../../script.js';

let batchDeletingInProgress = false;
const pngByteCache = new Map();

/**
 * 零网络请求轻量估算内存中角色卡设定字节数
 */
function estimateCharDataBytes(c) {
    if (!c || typeof c !== 'object') return 0;
    try {
        const d = c.data && typeof c.data === 'object' ? c.data : {};
        return byteLength(JSON.stringify({
            name: c.name,
            description: c.description ?? d.description,
            personality: c.personality ?? d.personality,
            scenario: c.scenario ?? d.scenario,
            first_mes: c.first_mes ?? d.first_mes,
            mes_example: c.mes_example ?? d.mes_example,
            alternate_greetings: d.alternate_greetings,
            character_book: d.character_book,
            extensions: d.extensions ?? c.extensions,
        }));
    } catch {
        return 0;
    }
}

/**
 * 按需并发 HEAD 探测角色卡 PNG 文件真实磁盘体积（带 4s 超时与时间片让出，绝不阻塞主线程）
 */
export async function probeCharacterPngSizes(characters, { concurrency = 6, onProgress, shouldAbort } = {}) {
    const valid = (Array.isArray(characters) ? characters : []).filter(c => c?.avatar);

    await runBoundedPool(valid, async (c) => {
        if (shouldAbort?.() || pngByteCache.has(c.avatar)) return;
        let bytes = 0;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        try {
            const res = await fetch(`characters/${encodeURIComponent(c.avatar)}`, {
                method: 'HEAD',
                credentials: 'same-origin',
                signal: ctrl.signal,
            });
            if (res.ok) {
                const rawLen = Number(res.headers.get('content-length')) || 0;
                if (rawLen > 0) bytes = rawLen;
            }
        } catch {
            // 超时或反代不支持 HEAD 时静默回退设定字节数
        } finally {
            clearTimeout(timer);
        }
        if (!shouldAbort?.()) {
            pngByteCache.set(c.avatar, bytes > 0 ? bytes : Math.max(1, estimateCharDataBytes(c)));
        }
    }, { concurrency, shouldAbort, onProgress });

    let sumBytes = 0;
    for (const c of valid) {
        sumBytes += pngByteCache.get(c.avatar) || estimateCharDataBytes(c);
    }
    if (!shouldAbort?.()) {
        setCachedCharacterCardTotalBytes(sumBytes);
    }
    return sumBytes;
}

const getCharWorldName = (c) => c?.data?.extensions?.world || c?.extensions?.world || c?.world || '';
// 旧版卡可能把 fav 存成字符串 "true"/"false"
const isFavValue = (v) => v === true || v === 'true';
const isCharFav = (c) => isFavValue(c?.fav) || isFavValue(c?.data?.extensions?.fav);

function getActiveGroupMemberAvatars(ctx) {
    if (ctx?.groupId == null || ctx.groupId === '') return new Set();
    const grp = Array.isArray(ctx?.groups) ? ctx.groups.find(g => g?.id === ctx.groupId) : null;
    return new Set(Array.isArray(grp?.members) ? grp.members.filter(Boolean) : []);
}

async function cleanupCharLoreForAvatars(avatars, collectExtraBooks = null) {
    const avatarList = Array.isArray(avatars) ? avatars.filter(Boolean) : [];
    if (!avatarList.length) return false;
    const wiMod = await safeImport(WORLD_INFO_MODULE);
    const charLore = Array.isArray(wiMod?.world_info?.charLore) ? wiMod.world_info.charLore : null;
    if (!charLore) return false;

    const matchKeys = new Set();
    for (const av of avatarList) {
        matchKeys.add(av);
        matchKeys.add(String(av).replace(/\.png$/i, ''));
    }

    let cleaned = false;
    for (let i = charLore.length - 1; i >= 0; i--) {
        const entry = charLore[i];
        const name = String(entry?.name || '');
        if (!name || (!matchKeys.has(name) && !matchKeys.has(name.replace(/\.png$/i, '')))) continue;
        if (typeof collectExtraBooks === 'function') {
            for (const eb of (Array.isArray(entry.extraBooks) ? entry.extraBooks : [])) {
                if (eb && eb !== 'Default') collectExtraBooks(String(eb));
            }
        }
        charLore.splice(i, 1);
        cleaned = true;
    }
    if (cleaned) {
        try { getSTContext()?.saveSettingsDebounced?.(); } catch {}
    }
    return cleaned;
}

async function deleteCharactersBatch(avatars, { deleteChats = true, deleteChatsByAvatar = null } = {}) {
    const list = Array.isArray(avatars) ? avatars.filter(Boolean) : [];
    if (!list.length) return { deletedCount: 0, failedCount: 0, deletedAvatars: [] };

    const scriptMod = await safeImport(SCRIPT_MODULE);
    const nativeDelete = typeof scriptMod?.deleteCharacter === 'function' ? scriptMod.deleteCharacter : null;
    const curCtx = getSTContext();
    const activeBefore = curCtx?.characters?.[curCtx?.characterId]?.avatar || '';
    const deletedAvatars = [];
    let wasActiveDeleted = false;

    batchDeletingInProgress = true;
    try {
        for (const avatar of list) {
            const shouldDeleteChats = deleteChatsByAvatar instanceof Map
                ? Boolean(deleteChatsByAvatar.get(avatar))
                : Boolean(deleteChats);
            try {
                let ok = false;
                if (nativeDelete) {
                    ok = (await nativeDelete(avatar, { deleteChats: shouldDeleteChats })) !== false;
                } else {
                    await apiPost('/api/characters/delete', {
                        avatar_url: avatar,
                        delete_chats: shouldDeleteChats,
                    });
                    if (curCtx?.tagMap) delete curCtx.tagMap[avatar];
                    ok = true;
                }
                if (ok) {
                    deletedAvatars.push(avatar);
                    pngByteCache.delete(avatar);
                    if (activeBefore && avatar === activeBefore) wasActiveDeleted = true;
                }
            } catch (err) {
                console.error(`[ST-Slimmer] 删除角色 ${avatar} 失败:`, err);
            }
        }
    } finally {
        batchDeletingInProgress = false;
    }

    if (deletedAvatars.length > 0) {
        await cleanupCharLoreForAvatars(deletedAvatars);
        if (!nativeDelete) {
            if (wasActiveDeleted) {
                try {
                    if (typeof curCtx?.clearChat === 'function') curCtx.clearChat();
                    if ('characterId' in (curCtx || {})) curCtx.characterId = undefined;
                } catch {}
            }
            if (typeof curCtx?.getCharacters === 'function') {
                try { await curCtx.getCharacters(); } catch {}
            }
        }
        if (pngByteCache.size > 0) {
            const liveCharsNow = Array.isArray(getSTContext()?.characters) ? getSTContext().characters : [];
            let nextCardSum = 0;
            for (const c of liveCharsNow) {
                if (c?.avatar) nextCardSum += pngByteCache.get(c.avatar) || estimateCharDataBytes(c);
            }
            setCachedCharacterCardTotalBytes(nextCardSum);
        }
    }

    return {
        deletedCount: deletedAvatars.length,
        failedCount: list.length - deletedAvatars.length,
        deletedAvatars,
    };
}

/**
 * 计算某本世界书在排除「待删角色」后是否仍被共用（全局 / 人设 / 其他存活角色）
 */
function describeBookSharing(info, deletingAvatars) {
    const survivingChars = [...info.mainChars, ...info.extraChars].filter(c => !deletingAvatars.has(c.avatar));
    const sharedReasons = [];
    if (info.isGlobal) sharedReasons.push('全局启用');
    if (info.personas.length) sharedReasons.push(`人设(${info.personas.join(',')})`);
    if (survivingChars.length) {
        const uniqueSurviving = [...new Set(survivingChars.map(c => c.name))];
        sharedReasons.push(`与 ${uniqueSurviving.slice(0, 3).join('、')}${uniqueSurviving.length > 3 ? ' 等' : ''} 共用`);
    }
    return {
        isExclusive: sharedReasons.length === 0,
        sharedWarning: sharedReasons.join(' · '),
    };
}

/**
 * 分析一批待删角色所关联的世界书，同时返回按角色 avatar 归属的映射
 */
async function analyzeLorebooksForDeletingCharacters(deletingAvatars) {
    const deletingSet = new Set(deletingAvatars);
    const bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: true });
    const candidateBooks = [];
    const booksByAvatar = new Map();

    for (const [, info] of bindingIndex) {
        if (info.name === 'Default') continue;
        const linkedToDeleting = [...info.mainChars, ...info.extraChars].filter(c => deletingSet.has(c.avatar));
        if (!linkedToDeleting.length) continue;

        const ownerAvatars = [...new Set(linkedToDeleting.map(c => c.avatar))];
        const rec = {
            name: info.name,
            ...describeBookSharing(info, deletingSet),
            ownerNames: [...new Set(linkedToDeleting.map(c => c.name))],
            ownerAvatars,
            _bindingInfo: info,
        };
        candidateBooks.push(rec);
        for (const av of ownerAvatars) {
            if (!booksByAvatar.has(av)) booksByAvatar.set(av, []);
            booksByAvatar.get(av).push(rec);
        }
    }

    return { candidateBooks, booksByAvatar };
}

/**
 * 按需加载所选角色名下的聊天存档清单（支持 forceNetwork 强制向后端读取实时存档列表，杜绝遗漏新创建的对话）
 */
async function loadChatsForSelectedCharacters(avatars, { forceNetwork = false } = {}) {
    let cachedMap = null;
    if (!forceNetwork) {
        await hydrateDashboardSnapshots();
        await refreshDirtyArchivesIfNeeded();
        cachedMap = getCachedArchivesByAvatarMap();
    }
    const ctx = getSTContext();
    const charByAvatar = new Map(
        (Array.isArray(ctx?.characters) ? ctx.characters : [])
            .filter(c => c?.avatar)
            .map(c => [c.avatar, c]),
    );
    const result = new Map();
    const missing = [];

    for (const av of avatars) {
        if (!forceNetwork && cachedMap?.has(av)) {
            const list = [...cachedMap.get(av)].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
            result.set(av, list);
        } else {
            missing.push(av);
        }
    }

    if (missing.length > 0) {
        await runBoundedPool(missing, async (av) => {
            const charObj = charByAvatar.get(av);
            const curChat = String(charObj?.chat || '').replace(/\.jsonl$/i, '').trim();
            const items = [];
            try {
                const res = await apiPost('/api/characters/chats', { avatar_url: av }, { timeoutMs: 18000 });
                const list = Array.isArray(res)
                    ? res
                    : (res && typeof res === 'object' && res.error !== true ? Object.values(res) : []);
                for (const row of list) {
                    if (!row || typeof row !== 'object') continue;
                    const cleanId = String(row.file_id || row.file_name || '').replace(/\.jsonl$/i, '').trim();
                    if (!cleanId) continue;
                    const sizeStr = String(row.file_size || '0 B');
                    items.push({
                        uid: `char:${av}::${cleanId}`,
                        isGroup: false,
                        charName: charObj?.name || av,
                        avatar: av,
                        chatId: cleanId,
                        sizeStr,
                        sizeBytes: parseSizeToBytes(sizeStr),
                        floors: Number(row.chat_items) || 0,
                        isCurrentOfOwner: cleanId === curChat,
                    });
                }
            } catch {}
            items.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
            result.set(av, items);
        }, { concurrency: 5 });
    }

    return result;
}

/**
 * 角色卡多选清理弹窗（常规 iOS + Pearcleaner 钻取流程：选「全部删除」直接弹窗确认；选「有需要保留的部分」进入调整界面，确认后再弹窗）
 * @returns {Promise<boolean>} 是否已执行清理
 */
async function openCharacterDeleteOptionsModal(selectedAvatars, chosenItems) {
    return new Promise((resolve) => {
        let settled = false;
        let busy = false;
        const finish = (done) => {
            if (settled) return;
            settled = true;
            resolve(Boolean(done));
        };

        const defaultTitleHtml = `<i class="fa-solid fa-user-check"></i><span>清理选项 · ${chosenItems.length} 张角色卡</span>`;
        const keepTitleHtml = `<i class="fa-solid fa-sliders"></i><span>勾选保留项</span>`;

        const { body, footer, close, setTitle, setBackAction } = openModal({
            title: defaultTitleHtml,
            onClose: () => finish(false),
        });

        let view = 'choice'; // 'choice' | 'keep'
        let activeAvatar = chosenItems[0]?.id || '';
        let dataReady = false;
        let candidateBooks = [];
        let booksByAvatar = new Map();
        let chatsByAvatar = new Map();

        const keptCards = new Set(); // 勾选保留的角色卡 avatar
        const keptBooks = new Set(); // 勾选保留的世界书 name
        const keptChatsByAvatar = new Map(); // avatar -> Set<chatId>
        for (const av of selectedAvatars) keptChatsByAvatar.set(av, new Set());

        const totalInitBytes = chosenItems.reduce((s, it) => s + (Number(it.sizeBytes) || 0), 0);

        const dataPromise = Promise.all([
            analyzeLorebooksForDeletingCharacters(selectedAvatars).catch(() => ({ candidateBooks: [], booksByAvatar: new Map() })),
            loadChatsForSelectedCharacters(selectedAvatars, { forceNetwork: true }).catch(() => new Map()),
        ]).then(([loreRes, chatsMap]) => {
            candidateBooks = loreRes.candidateBooks;
            booksByAvatar = loreRes.booksByAvatar;
            chatsByAvatar = chatsMap;
            // 共用世界书默认勾上保留（与「全部删除」跳过共用世界书保持完全一致：啥也不额外勾时效果等于全删）
            for (const b of candidateBooks) {
                if (!b.isExclusive) keptBooks.add(b.name);
            }
            dataReady = true;
        });

        const getEffectiveBookSharing = (b, mode = 'keep') => {
            if (!b?._bindingInfo || mode === 'all' || keptCards.size === 0) {
                return { isExclusive: b.isExclusive, sharedWarning: b.sharedWarning };
            }
            const effectiveDeletingSet = new Set(selectedAvatars.filter(av => !keptCards.has(av)));
            return describeBookSharing(b._bindingInfo, effectiveDeletingSet);
        };

        const countCardKeptItems = (av) => {
            let cnt = keptCards.has(av) ? 1 : 0;
            cnt += keptChatsByAvatar.get(av)?.size || 0;
            for (const b of (booksByAvatar.get(av) || [])) {
                if (getEffectiveBookSharing(b, 'keep').isExclusive && keptBooks.has(b.name)) cnt++;
            }
            return cnt;
        };

        const countUserKeptItems = () => {
            let cnt = keptCards.size;
            for (const set of keptChatsByAvatar.values()) cnt += set.size;
            for (const b of candidateBooks) {
                if (getEffectiveBookSharing(b, 'keep').isExclusive && keptBooks.has(b.name)) cnt++;
            }
            return cnt;
        };

        const hasAnyDeletionTargetInKeepMode = () => {
            for (const av of selectedAvatars) {
                if (!keptCards.has(av)) return true;
                const allC = chatsByAvatar.get(av) || [];
                const keptC = keptChatsByAvatar.get(av) || new Set();
                if (allC.some(c => !keptC.has(c.chatId) && !c.isCurrentOfOwner && !isTargetActiveChat(c))) return true;
            }
            for (const b of candidateBooks) {
                if (!keptBooks.has(b.name)) return true;
            }
            return false;
        };

        const calcEstimatedFreedBytes = (targetMode) => {
            let bytes = 0;
            for (const it of chosenItems) {
                const av = it.id;
                if (targetMode === 'all' || !keptCards.has(av)) {
                    bytes += Number(it.cardBytes) || 0;
                }
                const list = chatsByAvatar.get(av) || [];
                const keptSet = keptChatsByAvatar.get(av) || new Set();
                for (const ch of list) {
                    if (targetMode === 'all') {
                        bytes += ch.sizeBytes || 0;
                    } else if (!keptSet.has(ch.chatId) && !(keptCards.has(av) && (ch.isCurrentOfOwner || isTargetActiveChat(ch)))) {
                        bytes += ch.sizeBytes || 0;
                    }
                }
            }
            return bytes;
        };

        const summarizeCleanupPlan = (execMode) => {
            let delCards = 0;
            let delChats = 0;
            let keptChatCnt = 0;
            for (const av of selectedAvatars) {
                const allChats = chatsByAvatar.get(av) || [];
                if (execMode === 'all') {
                    delCards++;
                    delChats += allChats.length;
                } else {
                    const cardKept = keptCards.has(av);
                    const keptSet = keptChatsByAvatar.get(av) || new Set();
                    if (!cardKept) delCards++;
                    for (const ch of allChats) {
                        const isProtected = cardKept && (ch.isCurrentOfOwner || isTargetActiveChat(ch));
                        if (keptSet.has(ch.chatId) || isProtected) keptChatCnt++;
                        else delChats++;
                    }
                }
            }
            const booksToDel = execMode === 'all'
                ? candidateBooks.filter(b => b.isExclusive)
                : candidateBooks.filter(b => !keptBooks.has(b.name));
            const sharedAutoKept = candidateBooks.filter(b => !getEffectiveBookSharing(b, execMode).isExclusive && (execMode === 'all' || keptBooks.has(b.name)));
            const exclKeptCnt = execMode === 'all'
                ? 0
                : candidateBooks.filter(b => getEffectiveBookSharing(b, 'keep').isExclusive && keptBooks.has(b.name)).length;
            const freedBytes = calcEstimatedFreedBytes(execMode);
            return {
                delCards,
                delChats,
                booksToDel,
                keptCardCnt: execMode === 'all' ? 0 : keptCards.size,
                keptChatCnt,
                exclKeptCnt,
                sharedAutoKeptCnt: sharedAutoKept.length,
                freedBytes,
            };
        };

        const promptFinalConfirmAndExecute = async (execMode) => {
            if (busy) return;
            if (!dataReady) {
                busy = true;
                renderView();
                await dataPromise;
                busy = false;
                if (!body.isConnected) return;
                renderView();
            }

            const plan = summarizeCleanupPlan(execMode);
            const isEffectivelyAll = execMode === 'all'
                || (plan.keptCardCnt === 0 && plan.keptChatCnt === 0 && plan.exclKeptCnt === 0);

            const delParts = [];
            if (plan.delCards > 0) delParts.push(`<strong>${plan.delCards}</strong> 张角色卡`);
            if (plan.delChats > 0) delParts.push(`<strong>${plan.delChats}</strong> 份聊天档`);
            if (plan.booksToDel.length > 0) delParts.push(`<strong>${plan.booksToDel.length}</strong> 本世界书`);

            const keepParts = [];
            if (plan.keptCardCnt > 0) keepParts.push(`${plan.keptCardCnt} 张角色卡`);
            if (plan.keptChatCnt > 0) keepParts.push(`${plan.keptChatCnt} 份聊天档`);
            if (plan.exclKeptCnt > 0) keepParts.push(`${plan.exclKeptCnt} 本独占世界书`);

            const namesPreview = chosenItems
                .filter(it => execMode === 'all' || !keptCards.has(it.id))
                .slice(0, 12)
                .map(it => `<li>${escapeHtml(it.name)}</li>`)
                .join('');
            const moreCards = plan.delCards > 12 ? `<li>…等共 ${plan.delCards} 张角色卡</li>` : '';

            const spaceLine = plan.freedBytes > 0
                ? `<div style="margin-top:3px;">预计释放约 <strong>${formatBytes(plan.freedBytes)}</strong> 空间</div>`
                : '';
            const keepLine = keepParts.length > 0
                ? `<div class="sts-hint" style="margin-top:3px;">已按勾选保留：${keepParts.join('、')}</div>`
                : (execMode === 'keep' ? `<div class="sts-hint" style="margin-top:3px;">未勾选保留项，将按全部删除执行</div>` : '');
            const sharedLine = plan.sharedAutoKeptCnt > 0
                ? `<div class="sts-hint" style="margin-top:2px;">共用的 ${plan.sharedAutoKeptCnt} 本世界书已自动跳过保留</div>`
                : '';

            const ok = await confirmModal({
                title: isEffectivelyAll ? '确认全部删除' : '确认执行清理',
                messageHtml: `即将永久删除 ${delParts.join('、')}，不可恢复：${spaceLine}${keepLine}${sharedLine}${namesPreview ? `<ul style="margin:8px 0 2px;padding-left:20px;max-height:150px;overflow:auto;">${namesPreview}${moreCards}</ul>` : ''}`,
                confirmText: isEffectivelyAll ? `确认全部删除` : `确认清理`,
                danger: true,
            });
            if (!ok || !body.isConnected) return;

            await executeCleanup(execMode);
        };

        const executeCleanup = async (execMode) => {
            if (busy || !dataReady) return;
            busy = true;
            renderFooter();

            try {
                const curCtx = getSTContext();
                const activeFgAvatar = curCtx?.characters?.[curCtx?.characterId]?.avatar || '';

                const avatarsToDelete = [];
                const deleteChatsByAvatar = new Map();
                const removedChatUids = [];
                let deletedExtraChats = 0;

                if (execMode === 'all') {
                    for (const av of selectedAvatars) {
                        avatarsToDelete.push(av);
                        deleteChatsByAvatar.set(av, true);
                    }
                } else {
                    for (const av of selectedAvatars) {
                        const cardKept = keptCards.has(av);
                        const allChats = chatsByAvatar.get(av) || [];
                        const keptSet = keptChatsByAvatar.get(av) || new Set();

                        if (!cardKept && keptSet.size === 0) {
                            avatarsToDelete.push(av);
                            deleteChatsByAvatar.set(av, true);
                            continue;
                        }

                        if (!cardKept && activeFgAvatar && activeFgAvatar === av) {
                            try { curCtx?.clearChat?.(); } catch {}
                        }

                        for (const ch of allChats) {
                            if (keptSet.has(ch.chatId)) continue;
                            if (cardKept && (ch.isCurrentOfOwner || isTargetActiveChat(ch))) continue;
                            try {
                                await apiPost('/api/chats/delete', {
                                    chatfile: `${ch.chatId}.jsonl`,
                                    avatar_url: av,
                                });
                                removedChatUids.push(ch.uid);
                                deletedExtraChats++;
                            } catch (err) {
                                console.warn(`[ST-Slimmer] 删除未保留存档 ${ch.chatId} 失败:`, err);
                            }
                        }

                        if (!cardKept) {
                            avatarsToDelete.push(av);
                            deleteChatsByAvatar.set(av, false);
                        }
                    }
                }

                const rawBooksToDelete = execMode === 'all'
                    ? candidateBooks.filter(b => b.isExclusive)
                    : candidateBooks.filter(b => !keptBooks.has(b.name));

                let deletedChars = 0;
                let failedChars = 0;
                let deletedAvatarList = [];
                if (avatarsToDelete.length > 0) {
                    const res = await deleteCharactersBatch(avatarsToDelete, { deleteChatsByAvatar });
                    deletedChars = res.deletedCount;
                    failedChars = res.failedCount;
                    deletedAvatarList = res.deletedAvatars;
                }

                const attemptedDeleteSet = new Set(avatarsToDelete);
                const succeededDeleteSet = new Set(deletedAvatarList);
                // 若某张待删角色卡删除失败，保护其名下关联的世界书不被提前误删
                const booksToDelete = rawBooksToDelete
                    .filter(b => !b.ownerAvatars.some(av => attemptedDeleteSet.has(av) && !succeededDeleteSet.has(av)))
                    .map(b => b.name);

                let deletedBooks = 0;
                if (booksToDelete.length > 0 && (deletedChars > 0 || avatarsToDelete.length === 0)) {
                    const wbRes = await deleteWorldbooksBatch(booksToDelete);
                    deletedBooks = wbRes.okCount;
                    const deletedBookSet = new Set(booksToDelete.filter(n => !wbRes.failed.includes(n)));
                    if (wbRes.failed.length) {
                        notify('warning', `部分世界书删除失败：${wbRes.failed.join('、')}`);
                    }
                    // 若用户在保留角色卡的同时主动取消保留了该卡绑定的世界书，同步解绑悬空引用
                    if (execMode === 'keep' && deletedBookSet.size > 0 && keptCards.size > 0) {
                        const liveCharsAfter = Array.isArray(getSTContext()?.characters) ? getSTContext().characters : [];
                        const wiMod = await safeImport(WORLD_INFO_MODULE);
                        const charLore = Array.isArray(wiMod?.world_info?.charLore) ? wiMod.world_info.charLore : null;
                        let loreMutated = false;
                        for (const keptAv of keptCards) {
                            const cObj = liveCharsAfter.find(x => x?.avatar === keptAv);
                            const wName = getCharWorldName(cObj);
                            if (cObj && wName && deletedBookSet.has(wName)) {
                                try {
                                    await apiPost('/api/characters/merge-attributes', {
                                        avatar: keptAv,
                                        data: { extensions: { world: '' } },
                                    });
                                    if (cObj.data?.extensions) cObj.data.extensions.world = '';
                                    if (cObj.extensions) cObj.extensions.world = '';
                                    if ('world' in cObj) cObj.world = '';
                                } catch {}
                            }
                            if (charLore) {
                                const bare = String(keptAv).replace(/\.png$/i, '');
                                for (let i = charLore.length - 1; i >= 0; i--) {
                                    const entry = charLore[i];
                                    if (entry?.name !== keptAv && entry?.name !== bare) continue;
                                    if (Array.isArray(entry.extraBooks)) {
                                        const beforeLen = entry.extraBooks.length;
                                        entry.extraBooks = entry.extraBooks.filter(eb => !deletedBookSet.has(eb));
                                        if (entry.extraBooks.length !== beforeLen) loreMutated = true;
                                        if (entry.extraBooks.length === 0) charLore.splice(i, 1);
                                    }
                                }
                            }
                        }
                        if (loreMutated) {
                            try { getSTContext()?.saveSettingsDebounced?.(); } catch {}
                        }
                    }
                }

                const completelyWipedAvatars = deletedAvatarList.filter(av => deleteChatsByAvatar.get(av) === true);
                if (deletedAvatarList.length > 0 || removedChatUids.length > 0) {
                    bumpArchiveCacheEpoch();
                    syncArchiveSnapshotAfterMutation({
                        removedAvatars: completelyWipedAvatars,
                        removedChatUids,
                    });
                }

                const removedUidSet = new Set(removedChatUids);
                const liveChatStatsOverride = new Map();
                for (const [av, list] of chatsByAvatar) {
                    if (succeededDeleteSet.has(av)) continue;
                    const survivingChats = list.filter(ch => !removedUidSet.has(ch.uid));
                    liveChatStatsOverride.set(av, {
                        chatCount: survivingChats.length,
                        chatBytes: survivingChats.reduce((s, ch) => s + (ch.sizeBytes || 0), 0),
                    });
                }

                if (deletedAvatarList.length > 0 || removedChatUids.length > 0 || deletedBooks > 0) {
                    pruneCharacterSnapshotAfterMutation(deletedAvatarList, removedChatUids, liveChatStatsOverride);
                }

                const msgParts = [];
                if (deletedChars > 0) msgParts.push(`${deletedChars} 张角色卡`);
                if (deletedExtraChats > 0) msgParts.push(`${deletedExtraChats} 份聊天档`);
                if (deletedBooks > 0) msgParts.push(`${deletedBooks} 本世界书`);
                if (msgParts.length > 0) {
                    notify('success', `已清理 ${msgParts.join('、')}`);
                }
                if (failedChars > 0) {
                    notify('error', `${failedChars} 张角色卡删除失败，详见控制台`);
                }

                finish(msgParts.length > 0);
                close();
            } catch (err) {
                busy = false;
                renderFooter();
                notify('error', `清理失败：${err?.message || err}`);
            }
        };

        const renderChoiceBody = () => {
            const stage = document.createElement('div');
            stage.className = 'sts-view-stage sts-char-del-choices';

            const displayBytes = dataReady ? calcEstimatedFreedBytes('all') : totalInitBytes;

            const allBtn = document.createElement('button');
            allBtn.type = 'button';
            allBtn.className = 'sts-char-del-card is-all';
            allBtn.disabled = busy;
            allBtn.innerHTML = `
                <span class="sts-char-del-card-icon"><i class="fa-solid fa-trash-can"></i></span>
                <span class="sts-char-del-card-main">
                    <span class="sts-char-del-card-title">全部删除</span>
                    <span class="sts-char-del-card-sub">角色卡、聊天档与独占世界书一并删除</span>
                </span>
                <span class="sts-char-del-card-right">
                    <span data-sts-all-stat>${displayBytes > 0 ? formatBytes(displayBytes) : `${chosenItems.length} 张`}</span>
                    <i class="fa-solid fa-chevron-right sts-char-del-card-chevron"></i>
                </span>
            `;
            allBtn.onclick = () => promptFinalConfirmAndExecute('all');

            const keepBtn = document.createElement('button');
            keepBtn.type = 'button';
            keepBtn.className = 'sts-char-del-card is-keep';
            keepBtn.disabled = busy;
            keepBtn.innerHTML = `
                <span class="sts-char-del-card-icon"><i class="fa-solid fa-sliders"></i></span>
                <span class="sts-char-del-card-main">
                    <span class="sts-char-del-card-title">有需要保留的部分</span>
                    <span class="sts-char-del-card-sub">进入调整界面，按卡勾选想留下的存档或世界书</span>
                </span>
                <span class="sts-char-del-card-right">
                    <i class="fa-solid fa-chevron-right sts-char-del-card-chevron"></i>
                </span>
            `;
            keepBtn.onclick = () => {
                if (busy) return;
                view = 'keep';
                renderView();
            };

            stage.append(allBtn, keepBtn);
            body.replaceChildren(stage);
        };

        const renderKeepBody = () => {
            const stage = document.createElement('div');
            stage.className = 'sts-view-stage';

            if (!dataReady) {
                const loading = document.createElement('div');
                loading.className = 'sts-empty';
                loading.textContent = '读取关联存档与世界书…';
                stage.appendChild(loading);
                body.replaceChildren(stage);
                return;
            }

            if (chosenItems.length > 1) {
                const stripWrap = document.createElement('div');
                stripWrap.className = 'sts-cluster-bar';
                stripWrap.style.marginBottom = '10px';
                const strip = document.createElement('div');
                strip.className = 'sts-cluster-strip';

                for (const item of chosenItems) {
                    const keptCnt = countCardKeptItems(item.id);
                    const chip = document.createElement('button');
                    chip.type = 'button';
                    chip.className = `sts-cluster-chip ${item.id === activeAvatar ? 'is-active' : ''}`;
                    chip.innerHTML = `
                        <span class="sts-cluster-chip-name">${escapeHtml(item.name)}</span>
                        ${keptCnt > 0 ? `<span class="sts-cluster-chip-count">留 ${keptCnt}</span>` : ''}
                    `;
                    chip.onclick = () => {
                        if (busy) return;
                        activeAvatar = item.id;
                        renderKeepBody();
                    };
                    strip.appendChild(chip);
                }
                stripWrap.appendChild(strip);
                stage.appendChild(stripWrap);
            }

            const curItem = chosenItems.find(it => it.id === activeAvatar) || chosenItems[0];
            if (!curItem) {
                body.replaceChildren(stage);
                return;
            }
            const av = curItem.id;
            const cardBooks = booksByAvatar.get(av) || [];
            const cardChats = chatsByAvatar.get(av) || [];
            const keptChatSet = keptChatsByAvatar.get(av) || new Set();

            // 1. 角色卡与世界书分组（iOS 圆角内嵌列表）
            const assetSec = document.createElement('div');
            assetSec.className = 'sts-char-del-section';
            assetSec.innerHTML = `<div class="sts-char-del-section-head"><span>${cardBooks.length ? '角色与世界书' : '角色卡'}</span><span>勾选保留</span></div>`;
            const assetList = document.createElement('div');
            assetList.className = 'sts-list';
            assetList.style.maxHeight = 'none';

            const isCardKept = keptCards.has(av);
            const cardRow = document.createElement('label');
            cardRow.className = `sts-list-item ${isCardKept ? 'is-selected' : ''}`.trim();
            cardRow.style.cursor = 'pointer';
            const cardZone = document.createElement('span');
            cardZone.className = 'sts-check-zone';
            const cardCb = document.createElement('input');
            cardCb.type = 'checkbox';
            cardCb.checked = isCardKept;
            cardCb.disabled = busy;
            cardCb.onchange = () => {
                if (cardCb.checked) {
                    keptCards.add(av);
                    for (const b of cardBooks) keptBooks.add(b.name);
                } else {
                    keptCards.delete(av);
                }
                renderKeepBody();
                renderFooter();
            };
            cardZone.appendChild(cardCb);

            const cardTypeIcon = document.createElement('span');
            cardTypeIcon.className = 'sts-pear-type-icon';
            cardTypeIcon.innerHTML = '<i class="fa-solid fa-id-card"></i>';

            const cardMain = document.createElement('div');
            cardMain.className = 'sts-list-main';
            cardMain.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(curItem.name)}</span>
                    <span class="sts-badge">角色卡</span>
                    ${isCardKept ? '<span class="sts-badge sts-badge-good">保留</span>' : ''}
                </div>
                <div class="sts-list-sub">${escapeHtml(curItem.sub || av)}</div>
            `;
            const cardSize = document.createElement('div');
            cardSize.className = 'sts-item-size';
            cardSize.innerHTML = `<div class="sts-item-size-main">${formatSizeHtml(formatBytes(curItem.cardBytes || 0))}</div>`;
            cardRow.append(cardZone, cardTypeIcon, cardMain, cardSize);
            assetList.appendChild(cardRow);

            for (const b of cardBooks) {
                const isKept = keptBooks.has(b.name);
                const liveShare = getEffectiveBookSharing(b, 'keep');
                const row = document.createElement('label');
                row.className = `sts-list-item ${isKept ? 'is-selected' : ''}`.trim();
                row.style.cursor = 'pointer';

                const zone = document.createElement('span');
                zone.className = 'sts-check-zone';
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = isKept;
                cb.disabled = busy;
                cb.onchange = () => {
                    if (cb.checked) keptBooks.add(b.name);
                    else keptBooks.delete(b.name);
                    renderKeepBody();
                    renderFooter();
                };
                zone.appendChild(cb);

                const wbIcon = document.createElement('span');
                wbIcon.className = 'sts-pear-type-icon';
                wbIcon.innerHTML = '<i class="fa-solid fa-book-atlas"></i>';

                const main = document.createElement('div');
                main.className = 'sts-list-main';
                main.innerHTML = `
                    <div class="sts-list-title">
                        <span>${escapeHtml(b.name)}</span>
                        ${liveShare.isExclusive
                            ? '<span class="sts-badge">独占</span>'
                            : `<span class="sts-badge sts-badge-warn" title="${escapeHtml(liveShare.sharedWarning)}">${escapeHtml(liveShare.sharedWarning)}</span>`}
                        ${isKept ? '<span class="sts-badge sts-badge-good">保留</span>' : ''}
                    </div>
                `;
                row.append(zone, wbIcon, main);
                assetList.appendChild(row);
            }
            assetSec.appendChild(assetList);
            stage.appendChild(assetSec);

            // 2. 聊天存档分组（Pearcleaner 等宽体积列）
            const chatSec = document.createElement('div');
            chatSec.className = 'sts-char-del-section';
            const chatHead = document.createElement('div');
            chatHead.className = 'sts-char-del-section-head';
            const chatTitle = document.createElement('span');
            chatTitle.textContent = `聊天存档 (${cardChats.length})`;
            chatHead.appendChild(chatTitle);

            if (cardChats.length > 0) {
                const allKept = cardChats.every(c => keptChatSet.has(c.chatId));
                const toggleAllChatsBtn = document.createElement('button');
                toggleAllChatsBtn.type = 'button';
                toggleAllChatsBtn.className = 'sts-btn sts-btn-sm sts-pill-btn';
                toggleAllChatsBtn.textContent = allKept ? '清空保留' : '全留存档';
                toggleAllChatsBtn.disabled = busy;
                toggleAllChatsBtn.onclick = () => {
                    if (allKept) keptChatSet.clear();
                    else for (const c of cardChats) keptChatSet.add(c.chatId);
                    renderKeepBody();
                    renderFooter();
                };
                chatHead.appendChild(toggleAllChatsBtn);
            }
            chatSec.appendChild(chatHead);

            if (!cardChats.length) {
                const emptyChat = document.createElement('div');
                emptyChat.className = 'sts-empty';
                emptyChat.style.padding = '12px';
                emptyChat.textContent = '无聊天存档';
                chatSec.appendChild(emptyChat);
            } else {
                const chatList = document.createElement('div');
                chatList.className = 'sts-list';
                chatList.style.maxHeight = '34vh';

                for (const ch of cardChats) {
                    const lockedKeep = keptCards.has(av) && (ch.isCurrentOfOwner || isTargetActiveChat(ch));
                    const isKept = lockedKeep || keptChatSet.has(ch.chatId);
                    const row = document.createElement('label');
                    row.className = `sts-list-item ${isKept ? 'is-selected' : ''}`.trim();
                    row.style.cursor = lockedKeep ? 'default' : 'pointer';

                    const zone = document.createElement('span');
                    zone.className = 'sts-check-zone';
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.checked = isKept;
                    cb.disabled = busy || lockedKeep;
                    cb.onchange = () => {
                        if (cb.checked) keptChatSet.add(ch.chatId);
                        else keptChatSet.delete(ch.chatId);
                        renderKeepBody();
                        renderFooter();
                    };
                    zone.appendChild(cb);

                    const chatIcon = document.createElement('span');
                    chatIcon.className = 'sts-pear-type-icon';
                    chatIcon.innerHTML = '<i class="fa-regular fa-comments"></i>';

                    const main = document.createElement('div');
                    main.className = 'sts-list-main';
                    main.innerHTML = `
                        <div class="sts-list-title">
                            <span>${escapeHtml(ch.chatId)}</span>
                            ${ch.isCurrentOfOwner ? '<span class="sts-badge sts-badge-em">当前</span>' : ''}
                            ${isKept ? '<span class="sts-badge sts-badge-good">保留</span>' : ''}
                        </div>
                    `;

                    const sizeCol = document.createElement('div');
                    sizeCol.className = 'sts-item-size';
                    const sizeCls = ch.sizeBytes >= 5 * 1024 * 1024 ? 'is-heavy' : (ch.sizeBytes >= 1024 * 1024 ? 'is-medium' : '');
                    sizeCol.innerHTML = `
                        <div class="sts-item-size-main ${sizeCls}">${formatSizeHtml(formatBytes(ch.sizeBytes || 0))}</div>
                        <div class="sts-item-size-sub">${ch.floors} 楼</div>
                    `;

                    row.append(zone, chatIcon, main, sizeCol);
                    chatList.appendChild(row);
                }
                chatSec.appendChild(chatList);
            }
            stage.appendChild(chatSec);
            body.replaceChildren(stage);
        };

        const goBackToChoice = () => {
            if (busy) return;
            view = 'choice';
            renderView();
        };

        const renderFooter = () => {
            footer.replaceChildren();

            if (view === 'choice') {
                setTitle?.(defaultTitleHtml);
                setBackAction?.(null);

                const status = document.createElement('span');
                status.className = 'sts-footer-status';
                const displayBytes = dataReady ? calcEstimatedFreedBytes('all') : totalInitBytes;
                status.textContent = displayBytes > 0 ? `已选 ${chosenItems.length} 张 · ${formatBytes(displayBytes)}` : `已选 ${chosenItems.length} 张`;

                const actions = document.createElement('div');
                actions.className = 'sts-footer-actions';
                const cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.className = 'sts-btn';
                cancelBtn.textContent = '取消';
                cancelBtn.disabled = busy;
                cancelBtn.onclick = () => { finish(false); close(); };
                actions.appendChild(cancelBtn);
                footer.append(status, actions);
                return;
            }

            setTitle?.(keepTitleHtml);
            setBackAction?.(busy ? null : goBackToChoice, '上一步');

            const status = document.createElement('span');
            status.className = 'sts-footer-status';
            if (dataReady) {
                const freed = calcEstimatedFreedBytes('keep');
                const keptCnt = countUserKeptItems();
                status.textContent = keptCnt > 0
                    ? `保留 ${keptCnt} 项 · 释放 ${formatBytes(freed)}`
                    : (freed > 0 ? `释放 ${formatBytes(freed)}` : '');
            }

            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'sts-btn';
            cancelBtn.textContent = '取消';
            cancelBtn.disabled = busy;
            cancelBtn.onclick = () => { finish(false); close(); };

            const hasWork = dataReady && hasAnyDeletionTargetInKeepMode();
            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'sts-btn sts-btn-primary';
            confirmBtn.textContent = busy
                ? '清理中…'
                : (!dataReady ? '读取中…' : (!hasWork ? '已全部保留' : '确认清理'));
            confirmBtn.disabled = busy || !hasWork;
            confirmBtn.onclick = () => promptFinalConfirmAndExecute('keep');

            actions.append(cancelBtn, confirmBtn);
            footer.append(status, actions);
        };

        const renderView = () => {
            if (view === 'choice') renderChoiceBody();
            else renderKeepBody();
            renderFooter();
        };

        renderView();

        dataPromise.then(() => {
            if (!body.isConnected) return;
            if (view === 'choice') {
                const statEl = body.querySelector('[data-sts-all-stat]');
                const exactBytes = calcEstimatedFreedBytes('all');
                if (statEl && exactBytes > 0) statEl.textContent = formatBytes(exactBytes);
                renderFooter();
            } else {
                renderView();
            }
        });
    });
}

/**
 * 弹窗询问用户是否连带删除绑定世界书
 */
async function promptDeleteLinkedWorldbooks(candidateBooks, titlePrefix = '删除角色绑定世界书') {
    if (!candidateBooks.length) return 0;

    return new Promise((resolve) => {
        let settled = false;
        const finish = (count) => {
            if (settled) return;
            settled = true;
            resolve(count);
        };

        const picked = new Set(candidateBooks.filter(b => b.isExclusive).map(b => b.name));
        const { body, footer, close } = openModal({
            title: `<i class="fa-solid fa-book-atlas"></i><span>${escapeHtml(titlePrefix)}</span>`,
            size: 'compact',
            onClose: () => finish(0),
        });

        const listEl = document.createElement('div');
        listEl.className = 'sts-list';

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'sts-btn sts-btn-danger';
        const refreshDelBtn = () => {
            delBtn.textContent = picked.size ? `一并删除选中世界书 (${picked.size})` : '不删除世界书';
        };
        refreshDelBtn();

        for (const b of candidateBooks) {
            const row = document.createElement('label');
            row.className = 'sts-list-item';
            row.style.cursor = 'pointer';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = picked.has(b.name);
            cb.onchange = () => {
                if (cb.checked) picked.add(b.name);
                else picked.delete(b.name);
                refreshDelBtn();
            };

            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(b.name)}</span>
                    ${b.isExclusive
                        ? `<span class="sts-badge sts-badge-good">角色独占 · 推荐清理</span>`
                        : `<span class="sts-badge sts-badge-danger">${escapeHtml(b.sharedWarning)}</span>`}
                </div>
                <div class="sts-list-sub">原关联：${escapeHtml(b.ownerNames.join('、'))}</div>
            `;

            row.append(cb, main);
            listEl.appendChild(row);
        }
        body.appendChild(listEl);

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const keepBtn = document.createElement('button');
        keepBtn.type = 'button';
        keepBtn.className = 'sts-btn';
        keepBtn.textContent = '保留全部世界书';
        keepBtn.onclick = () => { finish(0); close(); };

        delBtn.onclick = async () => {
            if (!picked.size) {
                finish(0);
                close();
                return;
            }
            delBtn.disabled = true;
            keepBtn.disabled = true;
            const { okCount: count, failed } = await deleteWorldbooksBatch([...picked]);
            if (count > 0) {
                notify('success', `已连带清理 ${count} 本绑定世界书`);
            }
            if (failed.length) notify('warning', `以下世界书删除失败：${failed.join('、')}`);
            finish(count);
            close();
        };

        actions.append(keepBtn, delBtn);
        footer.appendChild(actions);
    });
}

const CHAR_SNAPSHOT_KEY = 'characters_v1';
let cachedCharScan = null;

function buildDupCharGroupsFromItems(items, charByAvatar) {
    const bySkel = new Map();
    for (const it of items) {
        const c = charByAvatar.get(it.id);
        if (!c || !c.name) continue;
        const rawClean = String(c.name).trim().toLowerCase();
        const sk = extractAssetSeriesKey(c.name) || normalizeSkeletonName(c.name);
        const groupKey = (sk && sk.length >= 2 && !GENERIC_ASSET_SKELETONS.has(sk))
            ? `sk:${sk}`
            : (rawClean ? `exact:${rawClean}` : '');
        if (!groupKey) continue;
        if (!bySkel.has(groupKey)) bySkel.set(groupKey, []);
        bySkel.get(groupKey).push({ char: c, itemMeta: it });
    }
    return [...bySkel.values()].filter(arr => arr.length >= 2);
}

function persistCharacterSnapshot() {
    if (!cachedCharScan) return;
    writeScanSnapshot(CHAR_SNAPSHOT_KEY, {
        items: cachedCharScan.items,
        hasArchStats: Boolean(cachedCharScan.hasArchStats),
        pngSizes: [...pngByteCache.entries()],
    }).catch(() => {});
}

function syncCharacterItemLiveBadgesAndLocks(existing, c, activeAvatar, groupMembers) {
    const isActiveChar = c.avatar === activeAvatar || groupMembers.has(c.avatar);
    const fav = isCharFav(c);
    existing.inUse = isActiveChar || fav;

    const liveWorld = getCharWorldName(c);
    const canTrustWorld = c.shallow !== true || Boolean(liveWorld);
    const effectiveWorld = canTrustWorld
        ? liveWorld
        : (existing.badges?.find(b => b.type === 'good')?.text || '');

    existing.hasWorld = Boolean(effectiveWorld);
    existing.filterGroup = effectiveWorld ? 'with_world' : 'no_world';

    const nextBadges = [];
    if (isActiveChar) nextBadges.push({ text: '当前', type: 'em' });
    if (fav) nextBadges.push({ text: '收藏', type: 'warn' });
    if (effectiveWorld) nextBadges.push({ text: effectiveWorld, type: 'good' });
    existing.badges = nextBadges;
}

function pruneCharacterSnapshotAfterMutation(removedAvatars = [], removedChatUids = [], liveChatStatsOverride = null) {
    if (!cachedCharScan) return;
    const remSet = new Set(removedAvatars);
    if (remSet.size > 0) {
        cachedCharScan.items = cachedCharScan.items.filter(it => !remSet.has(it.id));
    }
    const liveCtx = getSTContext();
    const activeAvatar = liveCtx?.characters?.[liveCtx?.characterId]?.avatar || '';
    const groupMembers = getActiveGroupMemberAvatars(liveCtx);
    const charByAvatar = new Map(
        (Array.isArray(liveCtx?.characters) ? liveCtx.characters : [])
            .filter(c => c?.avatar)
            .map(c => [c.avatar, c]),
    );
    const archMap = getCachedArchiveStatsByAvatar();
    for (const it of cachedCharScan.items) {
        const cObj = charByAvatar.get(it.id);
        if (cObj) syncCharacterItemLiveBadgesAndLocks(it, cObj, activeAvatar, groupMembers);
        const st = liveChatStatsOverride?.get(it.id) || (archMap ? (archMap.get(it.id) || { chatCount: 0, chatBytes: 0 }) : null);
        if (st && (removedChatUids.length > 0 || remSet.size > 0 || liveChatStatsOverride?.has(it.id))) {
            it.chatCount = st.chatCount;
            it.chatBytes = st.chatBytes;
            it.sizeBytes = (it.cardBytes || 0) + st.chatBytes;
            it.sizeSub = st.chatCount > 0 ? `${st.chatCount} 档 (${formatBytes(st.chatBytes)})` : '无存档';
        }
    }
    cachedCharScan.dupCharGroups = buildDupCharGroupsFromItems(cachedCharScan.items, charByAvatar);
    persistCharacterSnapshot();
}

/**
 * 零网络请求将角色扫描快照与酒馆内存实时角色列表比对（自动移除已删卡、实时补入新导入卡并后台补测体积）
 */
async function hydrateAndReconcileCharacterScan(onIncrementalUpdate = null) {
    await hydrateDashboardSnapshots();
    await refreshDirtyArchivesIfNeeded();
    if (!cachedCharScan) {
        const snap = await readScanSnapshot(CHAR_SNAPSHOT_KEY);
        if (!snap?.data || !Array.isArray(snap.data.items)) return false;
        if (Array.isArray(snap.data.pngSizes)) {
            for (const [av, bytes] of snap.data.pngSizes) {
                if (av && bytes > 0 && !pngByteCache.has(av)) pngByteCache.set(av, bytes);
            }
        }
        cachedCharScan = {
            items: snap.data.items,
            dupCharGroups: [],
            hasArchStats: Boolean(snap.data.hasArchStats),
        };
    }

    const liveCtx = getSTContext();
    const liveChars = Array.isArray(liveCtx?.characters) ? liveCtx.characters.filter(c => c?.avatar) : null;
    if (!liveChars) return true;
    if (liveChars.length === 0) {
        const charBlock = typeof document !== 'undefined' ? document.getElementById('rm_print_characters_block') : null;
        if (charBlock && charBlock.querySelectorAll('.character_select').length === 0 && cachedCharScan.items.length > 0) {
            cachedCharScan.items = [];
            cachedCharScan.dupCharGroups = [];
            persistCharacterSnapshot();
        }
        return true;
    }

    const activeAvatar = liveCtx?.characters?.[liveCtx?.characterId]?.avatar || '';
    const groupMembers = getActiveGroupMemberAvatars(liveCtx);
    const charByAvatar = new Map(liveChars.map(c => [c.avatar, c]));
    const archMap = getCachedArchiveStatsByAvatar();

    const itemById = new Map(cachedCharScan.items.map(it => [it.id, it]));
    const reconciled = [];
    const newlyAddedChars = [];
    let mutated = false;

    for (const c of liveChars) {
        const existing = itemById.get(c.avatar);
        if (existing) {
            const prevWorld = existing.badges?.find(b => b.type === 'good')?.text || '';
            const prevInUse = Boolean(existing.inUse);
            const prevName = existing.name;
            existing.name = c.name || existing.name;
            if (archMap) {
                const st = archMap.get(c.avatar) || { chatCount: 0, chatBytes: 0 };
                if (existing.chatCount !== st.chatCount || existing.chatBytes !== st.chatBytes) mutated = true;
                existing.chatCount = st.chatCount;
                existing.chatBytes = st.chatBytes;
                existing.sizeBytes = (existing.cardBytes || 0) + st.chatBytes;
                existing.sizeSub = st.chatCount > 0 ? `${st.chatCount} 档 (${formatBytes(st.chatBytes)})` : '无存档';
                cachedCharScan.hasArchStats = true;
            }
            syncCharacterItemLiveBadgesAndLocks(existing, c, activeAvatar, groupMembers);
            const nextWorld = existing.badges?.find(b => b.type === 'good')?.text || '';
            if (prevWorld !== nextWorld || prevInUse !== Boolean(existing.inUse) || prevName !== existing.name) {
                mutated = true;
            }
            reconciled.push(existing);
        } else {
            mutated = true;
            newlyAddedChars.push(c);
            const worldName = getCharWorldName(c);
            const fav = isCharFav(c);
            const isActiveChar = c.avatar === activeAvatar || groupMembers.has(c.avatar);
            const badges = [];
            if (isActiveChar) badges.push({ text: '当前', type: 'em' });
            if (fav) badges.push({ text: '收藏', type: 'warn' });
            if (worldName) badges.push({ text: worldName, type: 'good' });
            const dataBytes = estimateCharDataBytes(c);
            const cardBytes = pngByteCache.get(c.avatar) || dataBytes;
            const st = archMap ? (archMap.get(c.avatar) || { chatCount: 0, chatBytes: 0 }) : null;
            const chatBytes = st?.chatBytes || 0;
            reconciled.push({
                id: c.avatar,
                name: c.name || c.avatar,
                sub: c.avatar,
                badges,
                inUse: isActiveChar || fav,
                hasWorld: Boolean(worldName),
                filterGroup: worldName ? 'with_world' : 'no_world',
                cardBytes,
                chatBytes,
                chatCount: st ? st.chatCount : 0,
                sizeBytes: cardBytes + chatBytes,
                sizeSub: st ? (st.chatCount > 0 ? `${st.chatCount} 档 (${formatBytes(st.chatBytes)})` : '无存档') : `设定 ${formatBytes(dataBytes)}`,
            });
        }
    }

    if (reconciled.length !== cachedCharScan.items.length) mutated = true;
    cachedCharScan.items = reconciled;
    cachedCharScan.dupCharGroups = buildDupCharGroupsFromItems(reconciled, charByAvatar);
    if (mutated) persistCharacterSnapshot();

    // 对外部新导入的少量角色卡在后台静默补测真实卡面与存档体积，不阻塞当前秒开列表
    if (newlyAddedChars.length > 0 && newlyAddedChars.length <= 25) {
        (async () => {
            await probeCharacterPngSizes(newlyAddedChars, { concurrency: 4 });
            const freshChats = await loadChatsForSelectedCharacters(newlyAddedChars.map(c => c.avatar), { forceNetwork: true });
            let anyUpdated = false;
            for (const c of newlyAddedChars) {
                const target = cachedCharScan?.items?.find(x => x.id === c.avatar);
                if (!target) continue;
                if (pngByteCache.has(c.avatar)) {
                    target.cardBytes = pngByteCache.get(c.avatar);
                    anyUpdated = true;
                }
                const cList = freshChats.get(c.avatar);
                if (Array.isArray(cList)) {
                    target.chatCount = cList.length;
                    target.chatBytes = cList.reduce((s, a) => s + (a.sizeBytes || 0), 0);
                    target.sizeSub = cList.length > 0 ? `${cList.length} 档 (${formatBytes(target.chatBytes)})` : '无存档';
                    anyUpdated = true;
                }
                target.sizeBytes = (target.cardBytes || 0) + (target.chatBytes || 0);
            }
            if (anyUpdated) {
                persistCharacterSnapshot();
                onIncrementalUpdate?.();
            }
        })().catch(() => {});
    }

    return true;
}

/**
 * 原地渲染角色卡多选删除视图（首次扫描后持久化记忆 + 零请求名单比对 + 手动重扫）
 */
export async function renderCharacterCleanupView(bodyEl, footerEl, { onClose, forceScan = false } = {}) {
    footerEl.replaceChildren();
    let activeAbort = null;

    const executeScan = async ({ progress, shouldAbort }) => {
        const yieldIfNeeded = createFrameYielder(12);
        if (forceScan) pngByteCache.clear();
        progress.update(0, 100, '读取角色元数据…');

        const characters = await ensureAllCharactersLoaded({
            concurrency: 6,
            shouldAbort,
            onProgress: (done, total) => {
                if (total > 0) {
                    progress.update(Math.round((done / total) * 35), 100, `读取角色设定 ${done}/${total}`);
                }
            },
        });
        if (shouldAbort()) return;

        const validChars = characters.filter(c => c?.avatar);
        const total = Math.max(1, validChars.length);
        let pngDone = 0;
        let archDone = 0;
        let archTotal = total;

        const syncMidProgress = () => {
            if (shouldAbort()) return;
            const ratio = (pngDone + archDone) / Math.max(1, total + archTotal);
            progress.update(35 + Math.round(ratio * 55), 100, `测算卡面 ${pngDone}/${total} · 存档 ${archDone}/${archTotal}`);
        };

        const [archMap] = await Promise.all([
            ensureArchiveStatsLoaded({
                forceFresh: forceScan,
                shouldAbort,
                onProgress: (done, tot) => {
                    archDone = done;
                    archTotal = Math.max(1, tot);
                    syncMidProgress();
                },
            }),
            probeCharacterPngSizes(validChars, {
                concurrency: 6,
                shouldAbort,
                onProgress: (done) => {
                    pngDone = done;
                    syncMidProgress();
                },
            }),
        ]);
        if (shouldAbort()) return;

        progress.update(92, 100, '汇总占用与同名分组…');
        const ctx = getSTContext();
        const activeAvatar = ctx?.characters?.[ctx?.characterId]?.avatar || '';
        const groupMembers = getActiveGroupMemberAvatars(ctx);
        const items = [];
        const charByAvatar = new Map();

        for (let i = 0; i < validChars.length; i++) {
            if (shouldAbort()) return;
            const c = validChars[i];
            charByAvatar.set(c.avatar, c);
            const worldName = getCharWorldName(c);
            const fav = isCharFav(c);
            const isActiveChar = c.avatar === activeAvatar || groupMembers.has(c.avatar);
            const badges = [];
            if (isActiveChar) badges.push({ text: '当前', type: 'em' });
            if (fav) badges.push({ text: '收藏', type: 'warn' });
            if (worldName) badges.push({ text: worldName, type: 'good' });

            const dataBytes = estimateCharDataBytes(c);
            const cardBytes = pngByteCache.get(c.avatar) || dataBytes;
            const archStat = archMap ? (archMap.get(c.avatar) || { chatCount: 0, chatBytes: 0, floors: 0 }) : null;
            const chatBytes = archStat?.chatBytes || 0;
            const chatCount = archStat ? archStat.chatCount : -1;
            const totalBytes = cardBytes + chatBytes;
            const sizeSub = archStat
                ? (archStat.chatCount > 0 ? `${archStat.chatCount} 档 (${formatBytes(archStat.chatBytes)})` : '无存档')
                : `设定 ${formatBytes(dataBytes)}`;

            items.push({
                id: c.avatar,
                name: c.name || c.avatar,
                sub: c.avatar,
                badges,
                inUse: isActiveChar || fav,
                hasWorld: Boolean(worldName),
                filterGroup: worldName ? 'with_world' : 'no_world',
                cardBytes,
                chatBytes,
                chatCount,
                sizeBytes: totalBytes,
                sizeSub,
            });
            await yieldIfNeeded();
        }

        const dupCharGroups = buildDupCharGroupsFromItems(items, charByAvatar);
        if (!shouldAbort()) {
            cachedCharScan = { items, dupCharGroups, hasArchStats: Boolean(archMap) };
            persistCharacterSnapshot();
            renderScannedList();
        }
    };

    const renderScannedList = () => {
        if (!bodyEl.isConnected || !cachedCharScan) return;
        const { items, dupCharGroups, hasArchStats } = cachedCharScan;
        const liveCtx = getSTContext();
        const activeAvatar = liveCtx?.characters?.[liveCtx?.characterId]?.avatar || '';
        const groupMembers = getActiveGroupMemberAvatars(liveCtx);
        const charByAvatar = new Map(
            (Array.isArray(liveCtx?.characters) ? liveCtx.characters : [])
                .filter(c => c?.avatar)
                .map(c => [c.avatar, c]),
        );
        for (const it of items) {
            const isCur = it.id === activeAvatar || groupMembers.has(it.id);
            const hadCur = it.badges.some(b => b.text === '当前');
            if (isCur && !hadCur) it.badges.unshift({ text: '当前', type: 'em' });
            else if (!isCur && hadCur) it.badges = it.badges.filter(b => b.text !== '当前');

            const cObj = charByAvatar.get(it.id) || null;
            const isFav = cObj ? isCharFav(cObj) : it.badges.some(b => b.text === '收藏');
            const hadFav = it.badges.some(b => b.text === '收藏');
            if (isFav && !hadFav) {
                const insertAt = it.badges[0]?.text === '当前' ? 1 : 0;
                it.badges.splice(insertAt, 0, { text: '收藏', type: 'warn' });
            } else if (!isFav && hadFav) {
                it.badges = it.badges.filter(b => b.text !== '收藏');
            }
            it.inUse = isCur || isFav;
        }

        const withWorldCount = items.filter(i => i.hasWorld).length;
        const idleCount = hasArchStats ? items.filter(i => i.chatCount === 0).length : 0;
        const grandTotalBytes = items.reduce((s, i) => s + (i.sizeBytes || 0), 0);

        const extraHeaderActions = document.createElement('div');
        extraHeaderActions.className = 'sts-row';
        extraHeaderActions.style.cssText = 'justify-content:space-between;margin:0 0 10px;';

        const statInfo = document.createElement('span');
        statInfo.className = 'sts-hint';
        statInfo.innerHTML = `总占用 <strong>${formatBytes(grandTotalBytes)}</strong>`;
        extraHeaderActions.appendChild(statInfo);

        const rightBtns = document.createElement('div');
        rightBtns.className = 'sts-row';
        rightBtns.style.cssText = 'margin:0;gap:6px;';

        const rescanBtn = document.createElement('button');
        rescanBtn.type = 'button';
        rescanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        rescanBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>重扫</span>';
        rescanBtn.onclick = () => {
            cachedCharScan = null;
            renderCharacterCleanupView(bodyEl, footerEl, { onClose, forceScan: true });
        };
        rightBtns.appendChild(rescanBtn);

        if (dupCharGroups.length > 0) {
            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
            mergeBtn.innerHTML = `<i class="fa-solid fa-layer-group"></i><span>同名去重 (${dupCharGroups.length} 组)</span>`;
            mergeBtn.onclick = safeAsync(async () => {
                mergeBtn.disabled = true;
                try {
                    const changed = await openExistingDuplicateCharMergeDialog(dupCharGroups);
                    if (changed) {
                        await hydrateAndReconcileCharacterScan();
                        renderScannedList();
                    }
                } finally {
                    mergeBtn.disabled = false;
                }
            }, '同名角色合并失败');
            rightBtns.appendChild(mergeBtn);
        }
        extraHeaderActions.appendChild(rightBtns);

        const filters = [
            { value: 'all', label: `全部 (${items.length})` },
            ...(hasArchStats ? [{ value: 'idle', label: `无存档闲置 (${idleCount})`, match: it => it.chatCount === 0 }] : []),
            { value: 'with_world', label: `绑有世界书 (${withWorldCount})`, match: it => it.hasWorld },
            { value: 'no_world', label: `无世界书 (${items.length - withWorldCount})`, match: it => !it.hasWorld },
        ];

        const sortOptions = [
            { value: 'size', label: '总占用 ↓', compare: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0) },
            { value: 'chats', label: '存档体积 ↓', compare: (a, b) => (b.chatBytes || 0) - (a.chatBytes || 0) },
            { value: 'card', label: '卡面/设定 ↓', compare: (a, b) => (b.cardBytes || 0) - (a.cardBytes || 0) },
            { value: 'name', label: '名称 A-Z', compare: (a, b) => a.name.localeCompare(b.name) },
        ];

        renderMultiDeleteView(bodyEl, footerEl, {
            extraHeaderActions,
            actionButtonText: '清理选项',
            customConfirmModal: (selectedAvatars, chosenItems) => openCharacterDeleteOptionsModal(selectedAvatars, chosenItems),
            filters,
            sortOptions,
            defaultSort: 'size',
            items,
            onClose,
            onReload: () => renderCharacterCleanupView(bodyEl, footerEl, { onClose, forceScan: false }),
        });
    };

    if (!forceScan) {
        const hasSnapshot = await hydrateAndReconcileCharacterScan(() => {
            if (bodyEl.isConnected && cachedCharScan) renderScannedList();
        });
        if (!bodyEl.isConnected) return () => {};
        if (hasSnapshot && cachedCharScan) {
            renderScannedList();
            return () => {};
        }
    }

    const ctx = getSTContext();
    const charLen = Array.isArray(ctx?.characters) ? ctx.characters.length : 0;
    const ctrl = renderManualScanStandby(bodyEl, {
        summaryHtml: `<b>${charLen}</b> 张角色卡`,
        buttonText: '扫描角色卡与占用',
        buttonIcon: 'fa-magnifying-glass',
        onStart: executeScan,
    });
    activeAbort = ctrl.abort;
    if (forceScan) ctrl.trigger();

    return () => { activeAbort?.(); };
}

export async function openCharacterCleanupModal() {
    let closed = false;
    let cleanup = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-characters',
        title: '<i class="fa-solid fa-user-group"></i><span>角色卡批量管理</span>',
        size: 'wide',
        onClose: () => {
            closed = true;
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderCharacterCleanupView(body, footer, { onClose: close });
    if (closed) {
        try { cleanup?.(); } catch {}
    }
    return { close };
}

/**
 * 合并角色卡内的附属列表（局部正则 regex_scripts 或酒馆助手脚本 tavern_helper）
 * 匹配规则：优先按 id 精确匹配，其次按名称匹配；每个旧项最多被匹配一次
 */
function mergeEmbeddedScripts(newList, oldList, mode = 'replace_inherit_switch', idField = 'id', nameField = 'scriptName') {
    const cleanNew = Array.isArray(newList) ? structuredClone(newList) : [];
    const cleanOld = Array.isArray(oldList) ? structuredClone(oldList) : [];
    if (mode === 'keep_old') return cleanOld;
    if (mode === 'replace') return cleanNew;

    const idOf = (item) => String(item?.[idField] ?? '').trim();
    const nameOf = (item) => String(item?.[nameField] || item?.name || '').trim();

    if (mode === 'old_plus_new') {
        const oldIds = new Set(cleanOld.map(idOf).filter(Boolean));
        const oldNames = new Set(cleanOld.map(nameOf).filter(Boolean));
        for (const nItem of cleanNew) {
            if (!nItem || typeof nItem !== 'object') continue;
            const nid = idOf(nItem);
            const nname = nameOf(nItem);
            if ((nid && oldIds.has(nid)) || (nname && oldNames.has(nname))) continue;
            cleanOld.push(nItem);
        }
        return cleanOld;
    }

    // 建立旧项映射以继承开关状态并挑选旧卡独有项
    const oldById = new Map();
    const oldByName = new Map();
    for (const item of cleanOld) {
        if (!item || typeof item !== 'object') continue;
        const id = idOf(item);
        const name = nameOf(item);
        if (id && !oldById.has(id)) oldById.set(id, item);
        if (name && !oldByName.has(name)) oldByName.set(name, item);
    }

    const matchedOld = new Set();
    const newIds = new Set();
    for (const item of cleanNew) {
        if (!item || typeof item !== 'object') continue;
        const id = idOf(item);
        if (id) newIds.add(id);
        let oldMatch = id ? oldById.get(id) : null;
        if (!oldMatch || matchedOld.has(oldMatch)) {
            const name = nameOf(item);
            oldMatch = name ? oldByName.get(name) : null;
        }
        if (oldMatch && !matchedOld.has(oldMatch)) {
            matchedOld.add(oldMatch);
            if (typeof oldMatch.disabled === 'boolean') item.disabled = oldMatch.disabled;
            if (typeof oldMatch.enabled === 'boolean') item.enabled = oldMatch.enabled;
        }
    }

    if (mode === 'merge_all') {
        for (const oldItem of cleanOld) {
            // 未被新卡匹配到的旧项视为用户自建，予以保留（id 冲突时跳过防止重复 id）
            if (matchedOld.has(oldItem)) continue;
            const id = idOf(oldItem);
            if (id && newIds.has(id)) continue;
            cleanNew.push(oldItem);
        }
    }
    return cleanNew;
}

/**
 * 合并酒馆助手卡内数据，兼容三种存储形态：
 * 脚本数组 [...] / 对象 { scripts: [...], ... } / 键值对数组 [['scripts', [...]], ['variables', {...}]]
 */
function mergeTavernHelperField(newVal, oldVal, mode) {
    if (mode === 'keep_old') return oldVal !== undefined ? structuredClone(oldVal) : oldVal;
    if (mode === 'replace') return newVal !== undefined ? structuredClone(newVal) : newVal;

    const isPairList = (v) => Array.isArray(v) && v.length > 0
        && v.every(e => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string');
    const shapeOf = (v) => {
        if (isPairList(v)) return 'pairs';
        if (Array.isArray(v)) return 'list';
        if (v && typeof v === 'object') return 'object';
        return null;
    };
    const toObject = (v, shape) => {
        if (shape === 'pairs') return Object.fromEntries(v);
        if (shape === 'list') return { scripts: v };
        if (shape === 'object') return v;
        return {};
    };

    const newShape = shapeOf(newVal);
    const oldShape = shapeOf(oldVal);
    const preferOld = mode === 'old_plus_new';
    const outShape = preferOld ? (oldShape || newShape) : (newShape || oldShape);
    if (!outShape) return preferOld ? oldVal : newVal;

    const n = toObject(newVal, newShape);
    const o = toObject(oldVal, oldShape);
    const merged = preferOld
        ? {
            ...structuredClone(n),
            ...structuredClone(o),
            scripts: mergeEmbeddedScripts(n.scripts, o.scripts, mode, 'id', 'name'),
        }
        : {
            ...structuredClone(o),
            ...structuredClone(n),
            scripts: mergeEmbeddedScripts(n.scripts, o.scripts, mode, 'id', 'name'),
        };
    if (outShape === 'list') return merged.scripts;
    if (outShape === 'pairs') return Object.entries(merged);
    return merged;
}

const toKeyList = (v) => {
    if (Array.isArray(v)) return v.filter(k => k != null && String(k).trim()).map(String);
    if (typeof v === 'string' && v.trim()) return [v];
    return [];
};

/**
 * 把卡内 V2/V3 character_book 转为酒馆世界书文件格式（优先复用酒馆官方 convertCharacterBook）
 */
async function convertEmbeddedCharacterBook(characterBook) {
    const rawEntries = (Array.isArray(characterBook.entries)
        ? characterBook.entries
        : Object.values(characterBook.entries || {})).filter(e => e && typeof e === 'object');

    const wiMod = await safeImport(WORLD_INFO_MODULE);
    if (typeof wiMod?.convertCharacterBook === 'function') {
        try {
            const converted = wiMod.convertCharacterBook(structuredClone({ ...characterBook, entries: rawEntries }));
            // 官方实现以 entry.id 为键，若卡内 id 重复会丢条目，此时改用本地回退转换
            if (converted?.entries && Object.keys(converted.entries).length === rawEntries.length) {
                return converted;
            }
        } catch (err) {
            console.debug('[ST-Slimmer] 官方 convertCharacterBook 转换失败，使用本地回退:', err);
        }
    }

    const entries = {};
    rawEntries.forEach((e, idx) => {
        const ext = e.extensions && typeof e.extensions === 'object' ? e.extensions : {};
        let position = 1;
        if (typeof ext.position === 'number') position = ext.position;
        else if (typeof e.position === 'number') position = e.position;
        else if (e.position === 'before_char') position = 0;

        entries[String(idx)] = {
            uid: idx,
            key: toKeyList(e.keys ?? e.key),
            keysecondary: toKeyList(e.secondary_keys ?? e.keysecondary),
            comment: e.comment || e.name || '',
            content: e.content || '',
            constant: Boolean(e.constant),
            selective: Boolean(e.selective),
            order: e.insertion_order ?? e.order ?? 100,
            position,
            disable: e.enabled === false || Boolean(e.disable),
            addMemo: Boolean(e.comment || e.name),
            displayIndex: ext.display_index ?? idx,
            probability: ext.probability ?? 100,
            useProbability: ext.useProbability ?? true,
            depth: ext.depth ?? 4,
            selectiveLogic: ext.selectiveLogic ?? 0,
            group: ext.group ?? '',
            excludeRecursion: ext.exclude_recursion ?? false,
            preventRecursion: ext.prevent_recursion ?? false,
            role: ext.role ?? 0,
            scanDepth: ext.scan_depth ?? null,
            caseSensitive: ext.case_sensitive ?? null,
            matchWholeWords: ext.match_whole_words ?? null,
        };
    });
    return { entries };
}

/**
 * 为「另存为新世界书」挑选一个不与现有世界书重名的名称（避免静默覆盖他人的同名书）
 */
async function pickFreeWorldbookName(baseName) {
    let existing = [];
    try { existing = await fetchAllWorldbookNames(); } catch {}
    const taken = new Set(existing.map(n => String(n).replace(/\.json$/i, '').toLowerCase()));
    if (!taken.has(baseName.toLowerCase())) return baseName;
    for (let i = 2; i < 1000; i++) {
        const candidate = `${baseName}_${i}`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${baseName}_${Date.now()}`;
}

/**
 * 执行无损覆盖目标角色卡（保留原 avatar ID 与全部聊天存档）
 * 说明：使用 /api/characters/edit 整卡重写，而非 merge-attributes（后者为 lodash 深合并，
 * 数组按下标合并会把旧卡多出来的备选开场白 / 正则 / 标签残留进新卡）
 */
async function executeLosslessCharacterOverwrite({
    targetChar,
    parsedUpload,
    direction = 'new_base', // 'new_base' | 'old_base'
    keepOldCoreFields = new Set(),
    replaceAvatarImage,
    greetingMode, // 'new' | 'keep_old_main' | 'merge_unique'
    worldMode,    // 'overwrite_merge' | 'append_new_entries' | 'save_new' | 'skip'
    sourceWorldName = '',
    regexMode,    // 'replace_inherit_switch' | 'merge_all' | 'old_plus_new' | 'keep_old'
    helperMode,   // 'replace_inherit_switch' | 'merge_all' | 'old_plus_new' | 'keep_old'
}) {
    const newCard = parsedUpload.card;
    const oldFull = await apiPost('/api/characters/get', { avatar_url: targetChar.avatar });
    if (!oldFull || typeof oldFull !== 'object') throw new Error('无法读取目标角色卡完整数据');
    const oldData = oldFull.data && typeof oldFull.data === 'object' ? oldFull.data : oldFull;
    const oldExt = oldData.extensions && typeof oldData.extensions === 'object' ? oldData.extensions : {};
    const newExt = structuredClone(newCard.extensions || {});
    const isOldBase = direction === 'old_base';

    // 1. 开场白与备选开场白合并
    let finalFirstMes = isOldBase ? (oldData.first_mes ?? '') : newCard.first_mes;
    const finalAltGreetings = isOldBase
        ? [...(Array.isArray(oldData.alternate_greetings) ? oldData.alternate_greetings : [])]
        : [...(newCard.alternate_greetings || [])];

    if (!isOldBase && greetingMode === 'keep_old_main' && oldData.first_mes) {
        finalFirstMes = oldData.first_mes;
    }
    if (greetingMode === 'merge_unique') {
        const existingSet = new Set([finalFirstMes, ...finalAltGreetings].map(s => String(s || '').trim()).filter(Boolean));
        const extraCandidates = isOldBase
            ? [newCard.first_mes, ...(Array.isArray(newCard.alternate_greetings) ? newCard.alternate_greetings : [])]
            : [oldData.first_mes, ...(Array.isArray(oldData.alternate_greetings) ? oldData.alternate_greetings : [])];
        for (const g of extraCandidates) {
            const t = String(g || '').trim();
            if (t && !existingSet.has(t)) {
                finalAltGreetings.push(String(g));
                existingSet.add(t);
            }
        }
    }

    // 2. 世界书覆盖/增量并入
    let boundWorldName = oldExt.world || '';
    const hasEmbeddedEntries = getWorldbookEntriesList(newCard.character_book).length > 0;
    if (worldMode !== 'skip' && (sourceWorldName || hasEmbeddedEntries)) {
        if (sourceWorldName && isSameResourceName(sourceWorldName, boundWorldName)) {
            // 馆内两张卡已绑定同一本独立世界书，无需自我覆盖或冲掉手工改动
        } else if (sourceWorldName && !boundWorldName && worldMode !== 'save_new') {
            // 保留卡原本未绑定世界书：直接继承来源卡已有的独立世界书名，避免重复新建副本
            boundWorldName = sourceWorldName;
        } else {
            let incomingBook = null;
            if (sourceWorldName) {
                try { incomingBook = await fetchSingleWorldbookData(sourceWorldName); } catch {}
            } else if (hasEmbeddedEntries) {
                incomingBook = await convertEmbeddedCharacterBook(newCard.character_book);
            }

            if (getWorldbookEntriesList(incomingBook).length > 0) {
                const baseName = sanitizeFileName(
                    (!sourceWorldName && newCard.character_book?.name) || sourceWorldName || newCard.name,
                    '_',
                );
                const targetBookName = (worldMode === 'overwrite_merge' || worldMode === 'append_new_entries')
                    ? (boundWorldName || baseName)
                    : await pickFreeWorldbookName(baseName);

                let bookPayload = incomingBook;
                if (worldMode === 'overwrite_merge' || worldMode === 'append_new_entries') {
                    try {
                        const oldBookData = await fetchSingleWorldbookData(targetBookName);
                        if (getWorldbookEntriesList(oldBookData).length > 0) {
                            if (worldMode === 'append_new_entries') {
                                const uniqueNews = findUniqueOldWorldbookEntries(oldBookData, incomingBook);
                                const newUidSet = new Set(uniqueNews.map(getEntryCarryKey));
                                bookPayload = mergeWorldbookData(incomingBook, oldBookData, {
                                    direction: 'old_base',
                                    carryNewEntryUids: newUidSet,
                                });
                            } else {
                                bookPayload = mergeWorldbookData(incomingBook, oldBookData, { inheritSwitchState: true });
                            }
                        }
                    } catch {}
                }
                await saveWorldbookData(targetBookName, bookPayload);
                boundWorldName = targetBookName;
            }
        }
    }

    // 3. 扩展字段
    const finalExt = isOldBase
        ? { ...structuredClone(newExt), ...structuredClone(oldExt) }
        : { ...structuredClone(oldExt), ...newExt };
    if (newExt.regex_scripts || oldExt.regex_scripts) {
        finalExt.regex_scripts = mergeEmbeddedScripts(newExt.regex_scripts, oldExt.regex_scripts, regexMode, 'id', 'scriptName');
    }
    for (const key of ['tavern_helper', 'TavernHelper_scripts']) {
        if (newExt[key] || oldExt[key]) {
            finalExt[key] = mergeTavernHelperField(newExt[key], oldExt[key], helperMode);
        }
    }
    finalExt.world = boundWorldName;
    finalExt.fav = isCharFav(oldFull);
    if (finalExt.talkativeness === undefined) finalExt.talkativeness = oldFull.talkativeness ?? 0.5;
    const depthPrompt = finalExt.depth_prompt && typeof finalExt.depth_prompt === 'object' ? finalExt.depth_prompt : {};

    const pickField = (key) => {
        if (isOldBase || keepOldCoreFields?.has(key)) {
            return oldData[key] ?? newCard[key] ?? '';
        }
        return newCard[key] ?? '';
    };

    const finalCore = {
        name: isOldBase ? (oldData.name || newCard.name) : newCard.name,
        description: pickField('description'),
        personality: pickField('personality'),
        scenario: pickField('scenario'),
        first_mes: finalFirstMes,
        mes_example: pickField('mes_example'),
        creator_notes: isOldBase ? (oldData.creator_notes ?? '') : newCard.creator_notes,
        system_prompt: pickField('system_prompt'),
        post_history_instructions: pickField('post_history_instructions'),
        alternate_greetings: finalAltGreetings,
        tags: isOldBase ? (oldData.tags || newCard.tags || []) : (newCard.tags || []),
        creator: isOldBase ? (oldData.creator ?? newCard.creator ?? '') : newCard.creator,
        character_version: isOldBase ? (oldData.character_version ?? newCard.character_version ?? '') : newCard.character_version,
        extensions: finalExt,
    };

    const jsonData = structuredClone(oldFull);
    delete jsonData.json_data;
    delete jsonData.shallow;
    jsonData.data = {
        ...(oldFull.data && typeof oldFull.data === 'object' ? structuredClone(oldFull.data) : {}),
        ...finalCore,
    };
    if (worldMode !== 'skip') delete jsonData.data.character_book;

    const buildForm = (withAvatar) => {
        const fd = new FormData();
        fd.append('avatar_url', targetChar.avatar);
        fd.append('ch_name', finalCore.name);
        fd.append('description', finalCore.description);
        fd.append('personality', finalCore.personality);
        fd.append('scenario', finalCore.scenario);
        fd.append('first_mes', finalCore.first_mes);
        fd.append('mes_example', finalCore.mes_example);
        fd.append('creator_notes', finalCore.creator_notes);
        fd.append('system_prompt', finalCore.system_prompt);
        fd.append('post_history_instructions', finalCore.post_history_instructions);
        fd.append('creator', finalCore.creator);
        fd.append('character_version', finalCore.character_version);
        fd.append('tags', (finalCore.tags || []).join(','));
        for (const g of finalAltGreetings) fd.append('alternate_greetings', g);
        fd.append('talkativeness', String(finalExt.talkativeness));
        fd.append('fav', String(finalExt.fav));
        fd.append('world', boundWorldName);
        fd.append('depth_prompt_prompt', String(depthPrompt.prompt ?? ''));
        fd.append('depth_prompt_depth', String(depthPrompt.depth ?? 4));
        fd.append('depth_prompt_role', String(depthPrompt.role ?? 'system'));
        fd.append('extensions', JSON.stringify(finalExt));
        fd.append('json_data', JSON.stringify(jsonData));
        if (oldFull.chat) fd.append('chat', oldFull.chat);
        if (oldFull.create_date) fd.append('create_date', oldFull.create_date);
        if (withAvatar) fd.append('avatar', parsedUpload.file);
        return fd;
    };

    const wantAvatar = Boolean(!isOldBase && replaceAvatarImage && parsedUpload.isPng && parsedUpload.file);
    try {
        await apiPost('/api/characters/edit', buildForm(wantAvatar), { isFormData: true });
    } catch (err) {
        if (!wantAvatar) throw err;
        console.warn('[ST-Slimmer] 更新头像图片失败，改为仅覆盖角色设定:', err);
        await apiPost('/api/characters/edit', buildForm(false), { isFormData: true });
        notify('warning', '卡面图片更新失败，已仅覆盖角色设定');
    }

    pngByteCache.delete(targetChar.avatar);
    cachedCharScan = null;
    deleteScanSnapshot(CHAR_SNAPSHOT_KEY).catch(() => {});

    const ctx = getSTContext();
    let refreshedSingle = false;
    if (typeof ctx?.getOneCharacter === 'function') {
        try {
            await ctx.getOneCharacter(targetChar.avatar);
            refreshedSingle = Array.isArray(ctx.characters) && ctx.characters.some(c => c?.avatar === targetChar.avatar);
        } catch {}
    }
    if (!refreshedSingle && typeof ctx?.getCharacters === 'function') {
        try { await ctx.getCharacters(); } catch {}
    }
    // 若覆盖的正是当前打开的角色，刷新编辑面板（保持原菜单状态不强切），防止旧表单内容被酒馆自动保存回写
    const liveCtx = getSTContext();
    if (liveCtx?.characters?.[liveCtx?.characterId]?.avatar === targetChar.avatar
        && typeof liveCtx.selectCharacterById === 'function') {
        try { await liveCtx.selectCharacterById(liveCtx.characterId, { switchMenu: false }); } catch {}
    }
}

/**
 * 弹出「导入同名/同系列角色卡合并（完整保留馆内聊天记录）」弹窗
 */
function openCharacterOverwriteModal({ parsedUpload, matchedCharacters }) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        const card = parsedUpload.card;
        let selectedAvatar = matchedCharacters[0].char.avatar;
        let direction = 'new_base'; // 'new_base' = 采用导入卡人设 | 'old_base' = 保留馆内卡人设

        const { body, footer, close } = openModal({
            id: 'sts-modal-char-merge',
            title: `<i class="fa-solid fa-layer-group"></i><span>同名角色合并：${escapeHtml(card.name)}</span>`,
            size: 'wide',
            onClose: () => finish({ action: 'cancel' }),
        });

        const stage = document.createElement('div');
        stage.className = 'sts-view-stage';

        const targetList = document.createElement('div');
        targetList.className = 'sts-list';

        const dirTabs = document.createElement('div');
        dirTabs.className = 'sts-tabs';

        const optionsCard = document.createElement('div');
        optionsCard.className = 'sts-card';

        const execBtn = document.createElement('button');
        execBtn.type = 'button';
        execBtn.className = 'sts-btn sts-btn-primary';
        execBtn.textContent = '合并更新';

        for (const item of matchedCharacters) {
            const c = item.char;
            const worldName = getCharWorldName(c);
            const row = document.createElement('label');
            row.className = `sts-list-item sts-merge-member ${selectedAvatar === c.avatar ? 'is-keep-base' : ''}`.trim();
            row.style.cursor = 'pointer';

            const cz = document.createElement('span');
            cz.className = 'sts-check-zone';
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'sts-char-overwrite-target';
            radio.value = c.avatar;
            radio.checked = selectedAvatar === c.avatar;
            radio.onchange = () => {
                selectedAvatar = c.avatar;
                for (const r of targetList.children) r.classList.remove('is-keep-base');
                row.classList.add('is-keep-base');
                renderOptions();
            };
            cz.appendChild(radio);

            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(c.name)}</span>
                    <span class="sts-badge">馆内现有</span>
                    ${item.exact ? '' : '<span class="sts-badge sts-badge-warn">同系列</span>'}
                    <span class="sts-badge sts-badge-good">${item.chatCount} 份聊天</span>
                    ${worldName ? `<span class="sts-badge">${escapeHtml(worldName)}</span>` : ''}
                </div>
                <div class="sts-list-sub">${escapeHtml(c.avatar)}</div>
            `;
            row.append(cz, main);
            targetList.appendChild(row);
        }

        stage.append(targetList, dirTabs, optionsCard);
        body.appendChild(stage);

        for (const [val, label] of [
            ['new_base', '采用导入卡设定（保留聊天）'],
            ['old_base', '保留馆内卡设定（仅补新增项）'],
        ]) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `sts-tab ${direction === val ? 'active' : ''}`;
            b.textContent = label;
            b.onclick = () => {
                direction = val;
                for (const c of dirTabs.children) c.classList.remove('active');
                b.classList.add('active');
                renderOptions();
            };
            dirTabs.appendChild(b);
        }

        let currentCollectDecision = null;

        function renderOptions() {
            optionsCard.replaceChildren();
            const targetEntry = matchedCharacters.find(m => m.char.avatar === selectedAvatar);
            const target = targetEntry?.char;
            const oldData = target?.data && typeof target.data === 'object' ? target.data : (target || {});
            const hasEmbeddedBook = getWorldbookEntriesList(card.character_book).length > 0;
            const isTargetWorldShared = Boolean(targetEntry?.isWorldShared);
            const targetWorldName = getCharWorldName(target);

            if (hasEmbeddedBook && isTargetWorldShared && targetWorldName) {
                const sharedWarn = document.createElement('div');
                sharedWarn.className = 'sts-alert';
                sharedWarn.style.marginBottom = '8px';
                sharedWarn.innerHTML = `目标卡当前绑定的世界书「<strong>${escapeHtml(targetWorldName)}</strong>」正与其他角色或全局共用，建议另存为独立新世界书以免误改共用书。`;
                optionsCard.appendChild(sharedWarn);
            }

            if (direction === 'new_base') {
                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                optionsCard.appendChild(checkGrid);

                const { lbl: imgLbl, cb: imgCb } = createCheckItem('更换为导入卡面图', parsedUpload.isPng);
                if (!parsedUpload.isPng) imgCb.disabled = true;
                checkGrid.appendChild(imgLbl);

                const keepOldCoreFields = new Set();
                const diffFields = [
                    ['description', '保留馆内卡人设描述'],
                    ['personality', '保留馆内卡性格'],
                    ['scenario', '保留馆内卡场景'],
                    ['system_prompt', '保留馆内卡系统提示词'],
                ].filter(([k]) => String(oldData[k] || '').trim() && String(oldData[k] || '').trim() !== String(card[k] || '').trim());

                for (const [k, label] of diffFields) {
                    const row = createCheckItem(label, false);
                    row.cb.onchange = () => {
                        if (row.cb.checked) keepOldCoreFields.add(k);
                        else keepOldCoreFields.delete(k);
                    };
                    checkGrid.appendChild(row.lbl);
                }

                const formGrid = document.createElement('div');
                formGrid.className = 'sts-form-grid';
                formGrid.style.marginTop = '8px';
                optionsCard.appendChild(formGrid);

                const makeSelectRow = (label, options) => {
                    const r = document.createElement('div');
                    r.className = 'sts-field';
                    const sp = document.createElement('span');
                    sp.className = 'sts-field-label';
                    sp.textContent = label;
                    const sel = createCustomSelect({ options });
                    sp.onclick = () => { if (!sel.disabled) sel.click(); };
                    r.append(sp, sel);
                    formGrid.appendChild(r);
                    return sel;
                };

                const greetingSel = makeSelectRow('开场白', [
                    ['merge_unique', '采用导入卡，并保留馆内独有项'],
                    ['new', '完全采用导入卡'],
                    ['keep_old_main', '保留馆内主开场白'],
                ]);
                const worldSel = makeSelectRow(`内置世界书（${hasEmbeddedBook ? '有' : '无'}）`, [
                    ['overwrite_merge', '更新绑定书并继承开关'],
                    ['save_new', '另存独立书并改绑'],
                    ['skip', '不导入世界书'],
                ]);
                if (hasEmbeddedBook && isTargetWorldShared) {
                    worldSel.value = 'save_new';
                }
                if (!hasEmbeddedBook) worldSel.disabled = true;

                const regexSel = makeSelectRow('局部正则', [
                    ['replace_inherit_switch', '采用导入正则并继承开关'],
                    ['merge_all', '合并两边正则'],
                    ['keep_old', '保留馆内卡正则'],
                ]);
                const helperSel = makeSelectRow('卡内脚本', [
                    ['replace_inherit_switch', '采用导入脚本并继承开关'],
                    ['merge_all', '合并两边脚本'],
                    ['keep_old', '保留馆内卡脚本'],
                ]);

                currentCollectDecision = () => ({
                    action: 'overwrite',
                    direction: 'new_base',
                    targetChar: target,
                    keepOldCoreFields,
                    replaceAvatarImage: imgCb.checked,
                    greetingMode: greetingSel.value,
                    worldMode: hasEmbeddedBook ? worldSel.value : 'skip',
                    regexMode: regexSel.value,
                    helperMode: helperSel.value,
                });
            } else {
                const addGreetRow = createCheckItem('并入导入卡独有开场白', true);
                const addWorldRow = createCheckItem(`并入导入卡新增世界书条目${hasEmbeddedBook ? '' : '（无内置书）'}`, hasEmbeddedBook);
                if (!hasEmbeddedBook) addWorldRow.cb.disabled = true;
                const addScriptsRow = createCheckItem('并入导入卡新增正则与脚本', true);
                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                checkGrid.append(addGreetRow.lbl, addWorldRow.lbl, addScriptsRow.lbl);
                optionsCard.appendChild(checkGrid);

                currentCollectDecision = () => ({
                    action: 'overwrite',
                    direction: 'old_base',
                    targetChar: target,
                    keepOldCoreFields: new Set(),
                    replaceAvatarImage: false,
                    greetingMode: addGreetRow.cb.checked ? 'merge_unique' : 'keep_old_main',
                    worldMode: (hasEmbeddedBook && addWorldRow.cb.checked) ? 'append_new_entries' : 'skip',
                    regexMode: addScriptsRow.cb.checked ? 'old_plus_new' : 'keep_old',
                    helperMode: addScriptsRow.cb.checked ? 'old_plus_new' : 'keep_old',
                });
            }
        }

        const statusSpan = document.createElement('span');
        statusSpan.className = 'sts-footer-status';
        statusSpan.textContent = '完整保留馆内历史聊天记录';

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = () => { finish({ action: 'cancel' }); close(); };

        const coexistBtn = document.createElement('button');
        coexistBtn.type = 'button';
        coexistBtn.className = 'sts-btn';
        coexistBtn.textContent = '共存新建';
        coexistBtn.onclick = () => { finish({ action: 'import_new' }); close(); };

        execBtn.onclick = () => {
            finish(currentCollectDecision ? currentCollectDecision() : { action: 'import_new' });
            close();
        };

        renderOptions();
        actions.append(cancelBtn, coexistBtn, execBtn);
        footer.append(statusSpan, actions);
    });
}

/**
 * 馆内已共存的同名/同系列角色卡聚类去重与合并弹窗
 * （整组展示 A/B/C，无主观“新卡/旧卡”区分：用户选定 1 张「保留」载体卡，勾选其余重复卡清理或并入补充项）
 */
async function openExistingDuplicateCharMergeDialog(dupGroups) {
    const hydratedClusters = [];
    for (let gIdx = 0; gIdx < dupGroups.length; gIdx++) {
        const grp = dupGroups[gIdx];
        const members = await Promise.all(grp.map(async (rawEntry) => {
            const char = rawEntry?.char || rawEntry;
            const meta = rawEntry?.itemMeta || null;
            let chatCount = meta?.chatCount;
            if (typeof chatCount !== 'number' || chatCount < 0) {
                chatCount = 0;
                try {
                    const chats = await apiPost('/api/characters/chats', { avatar_url: char.avatar, simple: true });
                    if (Array.isArray(chats)) chatCount = chats.length;
                    else if (chats && typeof chats === 'object' && !chats.error) chatCount = Object.keys(chats).length;
                } catch {}
            }
            const worldName = getCharWorldName(char);
            const badges = [
                { text: `${chatCount} 份聊天`, type: chatCount > 0 ? 'good' : '' },
            ];
            if (worldName) badges.push({ text: worldName, type: '' });

            return {
                id: char.avatar,
                name: char.name || char.avatar,
                sub: char.avatar,
                badges,
                sizeBytes: meta?.sizeBytes || 0,
                chatCount,
                char,
            };
        }));

        members.sort((a, b) => b.chatCount - a.chatCount || (b.sizeBytes || 0) - (a.sizeBytes || 0));
        if (members.length >= 2) {
            hydratedClusters.push({
                id: `char_dup_${gIdx}`,
                title: extractSeriesDisplayName(members[0].name),
                reason: members.every(m => m.name.trim().toLowerCase() === members[0].name.trim().toLowerCase()) ? '完全同名角色' : '同系列名称',
                members,
            });
        }
    }

    if (!hydratedClusters.length) return false;

    return new Promise((resolve) => {
        let settled = false;
        let anyApplied = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };

        let clusterIdx = 0;
        let clusterSearch = '';
        let baseId = '';
        const checkedIds = new Set();
        let overwritePersonaFromChecked = false;
        let deleteCheckedCards = true;
        let busy = false;

        const syncCheckedForBase = (cl) => {
            checkedIds.clear();
            for (const m of cl.members) {
                if (m.id === baseId) continue;
                // 默认仅自动勾选无聊天存档的空卡，含聊天存档的副本需用户主动勾选，杜绝误删另一张卡的存档
                if (m.chatCount === 0) checkedIds.add(m.id);
            }
            if (checkedIds.size === 0 && cl.members.length === 2) {
                const other = cl.members.find(m => m.id !== baseId);
                if (other) checkedIds.add(other.id);
            }
            const anyCheckedHasChats = cl.members.some(m => m.id !== baseId && checkedIds.has(m.id) && m.chatCount > 0);
            deleteCheckedCards = !anyCheckedHasChats;
            overwritePersonaFromChecked = false;
        };

        const initCluster = (idx) => {
            clusterIdx = Math.max(0, Math.min(idx, hydratedClusters.length - 1));
            const cl = hydratedClusters[clusterIdx];
            if (!cl) return;
            baseId = cl.members[0]?.id || '';
            syncCheckedForBase(cl);
        };

        initCluster(0);

        const { body, footer, close } = openModal({
            id: 'sts-modal-dup-char-merge',
            title: '<i class="fa-solid fa-layer-group"></i><span>同名角色卡去重与合并</span>',
            size: 'wide',
            onClose: () => finish(anyApplied),
        });

        const render = () => {
            body.replaceChildren();
            footer.replaceChildren();
            const cl = hydratedClusters[clusterIdx];
            if (!cl) {
                close();
                return;
            }

            const baseMember = cl.members.find(m => m.id === baseId) || cl.members[0];
            baseId = baseMember.id;
            const checkedSources = cl.members.filter(m => m.id !== baseId && checkedIds.has(m.id));
            const checkedChatsSum = checkedSources.reduce((s, m) => s + (m.chatCount || 0), 0);

            const stage = document.createElement('div');
            stage.className = 'sts-view-stage';

            renderMergeGroupSelector(stage, {
                clusters: hydratedClusters,
                activeClusterIdx: clusterIdx,
                clusterSearch,
                onClusterSearch: (q) => {
                    clusterSearch = q;
                },
                onSelectCluster: (idx) => {
                    initCluster(idx);
                    render();
                },
                reasonText: cl.reason,
                members: cl.members,
                baseId,
                checkedIds,
                onChangeBase: (nextBaseId) => {
                    baseId = nextBaseId;
                    syncCheckedForBase(cl);
                    render();
                },
                onToggleCheck: (id, nextChecked) => {
                    if (nextChecked) checkedIds.add(id);
                    else checkedIds.delete(id);
                    const hasChats = cl.members.some(m => m.id !== baseId && checkedIds.has(m.id) && m.chatCount > 0);
                    if (hasChats) deleteCheckedCards = false;
                    render();
                },
            });

            if (checkedSources.length > 0) {
                const optCard = document.createElement('div');
                optCard.className = 'sts-card';
                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';

                const modeRow = createCheckItem(
                    `采用「${checkedSources[0].name}」的人设覆盖保留卡（保留当前卡 ${baseMember.chatCount} 份聊天）`,
                    overwritePersonaFromChecked,
                );
                modeRow.cb.onchange = () => { overwritePersonaFromChecked = modeRow.cb.checked; };
                checkGrid.appendChild(modeRow.lbl);

                const delLabel = checkedChatsSum > 0
                    ? `合并后同时删除已勾选角色卡（注意：含 ${checkedChatsSum} 份聊天）`
                    : `合并后删除已勾选空卡 (${checkedSources.length} 张)`;
                const delRow = createCheckItem(delLabel, deleteCheckedCards);
                if (checkedChatsSum > 0) delRow.lbl.style.color = 'var(--sts-warn)';
                delRow.cb.onchange = () => { deleteCheckedCards = delRow.cb.checked; };
                checkGrid.appendChild(delRow.lbl);

                optCard.appendChild(checkGrid);
                stage.appendChild(optCard);
            }

            body.appendChild(stage);

            const statusSpan = document.createElement('span');
            statusSpan.className = 'sts-footer-status';
            statusSpan.textContent = checkedSources.length > 0
                ? `保留「${baseMember.sub}」(${baseMember.chatCount} 档) · 已选 ${checkedSources.length} 张`
                : '请勾选至少 1 张待处理角色卡';

            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'sts-btn';
            cancelBtn.textContent = '关闭';
            cancelBtn.onclick = () => {
                finish(anyApplied);
                close();
            };
            actions.appendChild(cancelBtn);

            const commitGroup = async ({ onlyDelete }) => {
                if (busy || !checkedSources.length) return;
                busy = true;
                render();
                try {
                    if (!onlyDelete) {
                        for (let i = 0; i < checkedSources.length; i++) {
                            const src = checkedSources[i];
                            const fullIncoming = await apiPost('/api/characters/get', { avatar_url: src.char.avatar });
                            const incCard = normalizeCharacterCardObject(fullIncoming);
                            const incWorld = getCharWorldName(fullIncoming);
                            const dir = (i === 0 && overwritePersonaFromChecked) ? 'new_base' : 'old_base';

                            await executeLosslessCharacterOverwrite({
                                targetChar: baseMember.char,
                                parsedUpload: { card: incCard, isPng: false, file: null },
                                direction: dir,
                                keepOldCoreFields: new Set(),
                                replaceAvatarImage: false,
                                greetingMode: 'merge_unique',
                                worldMode: incWorld ? (dir === 'old_base' ? 'append_new_entries' : 'overwrite_merge') : 'skip',
                                sourceWorldName: incWorld,
                                regexMode: dir === 'old_base' ? 'old_plus_new' : 'merge_all',
                                helperMode: dir === 'old_base' ? 'old_plus_new' : 'merge_all',
                            });
                        }
                    }

                    const shouldDelete = onlyDelete || deleteCheckedCards;
                    let deletedCnt = 0;
                    let deletedAvatarList = [];
                    let preDeleteBooks = [];
                    const checkedAvatars = checkedSources.map(s => s.char.avatar).filter(Boolean);
                    if (shouldDelete && checkedAvatars.length > 0) {
                        if (getSettings().promptWorldOnCharDelete) {
                            const loreRes = await analyzeLorebooksForDeletingCharacters(checkedAvatars).catch(() => ({ candidateBooks: [] }));
                            preDeleteBooks = loreRes.candidateBooks;
                        }
                        const delRes = await deleteCharactersBatch(checkedAvatars);
                        deletedCnt = delRes.deletedCount;
                        deletedAvatarList = delRes.deletedAvatars;
                    }
                    cachedCharScan = null;
                    deleteScanSnapshot(CHAR_SNAPSHOT_KEY).catch(() => {});
                    bumpArchiveCacheEpoch();
                    if (deletedAvatarList.length > 0) {
                        syncArchiveSnapshotAfterMutation({ removedAvatars: deletedAvatarList });
                    }
                    anyApplied = true;
                    notify('success', onlyDelete
                        ? `已清理 ${deletedCnt} 张重复角色卡`
                        : `已合并至「${baseMember.name}」${deletedCnt > 0 ? `并清理 ${deletedCnt} 张重复卡` : ''}`);

                    if (deletedAvatarList.length > 0 && preDeleteBooks.length > 0) {
                        const delAvSet = new Set(deletedAvatarList);
                        const booksForPrompt = preDeleteBooks.filter(
                            b => b.ownerAvatars.some(av => delAvSet.has(av))
                                && !b.ownerAvatars.some(av => checkedAvatars.includes(av) && !delAvSet.has(av)),
                        );
                        if (booksForPrompt.length > 0) {
                            await promptDeleteLinkedWorldbooks(booksForPrompt, '清理重复角色卡关联世界书');
                        }
                    }

                    const deletedSet = shouldDelete ? new Set(checkedSources.map(s => s.id)) : new Set();
                    const remaining = cl.members.filter(m => !deletedSet.has(m.id));
                    if (remaining.length >= 2 && shouldDelete) {
                        cl.members = remaining;
                        initCluster(clusterIdx);
                    } else {
                        hydratedClusters.splice(clusterIdx, 1);
                        if (!hydratedClusters.length) {
                            finish(true);
                            close();
                            return;
                        }
                        initCluster(Math.min(clusterIdx, hydratedClusters.length - 1));
                    }
                } finally {
                    busy = false;
                }
                if (body.isConnected) render();
            };

            if (checkedSources.length > 0 && checkedChatsSum === 0) {
                const directDelBtn = document.createElement('button');
                directDelBtn.type = 'button';
                directDelBtn.className = 'sts-btn sts-btn-danger';
                directDelBtn.disabled = busy;
                directDelBtn.textContent = `仅删空卡 (${checkedSources.length})`;
                directDelBtn.onclick = safeAsync(() => commitGroup({ onlyDelete: true }), '删除重复空卡失败');
                actions.appendChild(directDelBtn);
            }

            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'sts-btn sts-btn-primary';
            okBtn.disabled = busy || checkedSources.length === 0;
            okBtn.textContent = deleteCheckedCards ? '合并并清理' : '仅合并设定';
            okBtn.onclick = safeAsync(() => commitGroup({ onlyDelete: false }), '执行角色合并失败');
            actions.appendChild(okBtn);

            footer.append(statusSpan, actions);
        };

        render();
    });
}

/**
 * 在角色列表中查找与新卡同名 / 同系列（骨架名一致）的角色，精确同名排在前面
 */
function findMatchingCharacters(cardName) {
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const lowerName = cardName.trim().toLowerCase();
    const newSkel = extractAssetSeriesKey(cardName) || normalizeSkeletonName(cardName);
    const allowSeriesMatch = Boolean(newSkel && newSkel.length >= 2 && !GENERIC_ASSET_SKELETONS.has(newSkel));

    const matches = [];
    for (const c of characters) {
        if (!c?.name || !c.avatar) continue;
        const exact = String(c.name).trim().toLowerCase() === lowerName;
        if (!exact) {
            if (!allowSeriesMatch) continue;
            const cSkel = extractAssetSeriesKey(c.name) || normalizeSkeletonName(c.name);
            if (cSkel !== newSkel) continue;
        }
        matches.push({ char: c, exact });
    }
    return matches.sort((a, b) => Number(b.exact) - Number(a.exact));
}

/**
 * 被拦截后的异步导入流程：无重名或解析失败时原样交还给酒馆原生导入
 */
export async function processCharacterImport(input, file) {
    let passThrough = true;
    try {
        let parsedUpload;
        try {
            parsedUpload = await parseCharacterFile(file);
        } catch {
            return; // 非标准角色卡（如世界书或普通图片）放行给酒馆原生处理
        }

        const matches = findMatchingCharacters(parsedUpload.card.name);
        if (!matches.length) return; // 无重名角色，零打扰直接走原生导入

        const bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: true }).catch(() => null);
        const findIndexedWorldInfo = (wName) => {
            if (!wName || !bindingIndex) return null;
            if (bindingIndex.has(wName)) return bindingIndex.get(wName);
            for (const [k, info] of bindingIndex) {
                if (isSameResourceName(k, wName)) return info;
            }
            return null;
        };

        // 查询匹配到的同名角色各自拥有多少份聊天记录，并补全懒加载卡完整字段以便展示绑定世界书与人设差异选项
        const matchedCharacters = await Promise.all(matches.map(async ({ char, exact }) => {
            let chatCount = 0;
            let resolvedChar = char;
            await Promise.all([
                (async () => {
                    try {
                        const chats = await apiPost('/api/characters/chats', { avatar_url: char.avatar, simple: true });
                        if (Array.isArray(chats)) chatCount = chats.length;
                        else if (chats && typeof chats === 'object' && !chats.error) chatCount = Object.keys(chats).length;
                    } catch {}
                })(),
                (async () => {
                    if (char.shallow !== true) return;
                    try {
                        const full = await apiPost('/api/characters/get', { avatar_url: char.avatar });
                        if (full && typeof full === 'object' && (!full.avatar || full.avatar === char.avatar)) {
                            resolvedChar = full;
                        }
                    } catch {}
                })(),
            ]);
            const wName = getCharWorldName(resolvedChar);
            const indexedInfo = findIndexedWorldInfo(wName);
            const isWorldShared = Boolean(
                wName && indexedInfo && !describeBookSharing(indexedInfo, new Set([resolvedChar.avatar])).isExclusive,
            );
            return { char: resolvedChar, exact, chatCount, isWorldShared };
        }));

        const decision = await openCharacterOverwriteModal({ parsedUpload, matchedCharacters });
        if (decision.action === 'import_new') return;

        passThrough = false;
        if (decision.action === 'cancel') {
            input.value = '';
            return;
        }

        try {
            notify('info', `正在无损覆盖角色「${parsedUpload.card.name}」…`);
            await executeLosslessCharacterOverwrite({
                targetChar: decision.targetChar,
                parsedUpload,
                direction: decision.direction || 'new_base',
                keepOldCoreFields: decision.keepOldCoreFields,
                replaceAvatarImage: decision.replaceAvatarImage,
                greetingMode: decision.greetingMode,
                worldMode: decision.worldMode,
                regexMode: decision.regexMode,
                helperMode: decision.helperMode,
            });
            notify('success', `已更新角色「${parsedUpload.card.name}」，聊天记录已保留`);
        } finally {
            input.value = ''; // 无论成败都清空，确保再次选择同一文件仍能触发 change
        }
    } finally {
        if (passThrough) resumeNativeFileInput(input, ['change']);
    }
}

/**
 * 响应酒馆原生 CHARACTER_DELETED 事件，按需提示清理绑定世界书（同时覆盖主世界书与 charLore 附加世界书）
 */
export async function handleNativeCharacterDeleted(charObj) {
    if (batchDeletingInProgress || !getSettings().promptWorldOnCharDelete) return;
    const avatar = charObj?.avatar || '';
    const candidateNames = new Set();
    const mainWorld = getCharWorldName(charObj);
    if (mainWorld && mainWorld !== 'Default') candidateNames.add(mainWorld);

    if (avatar) {
        await cleanupCharLoreForAvatars([avatar], (eb) => candidateNames.add(eb));
    }

    if (!candidateNames.size) return;

    const bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: true });
    const deletingSet = new Set(avatar ? [avatar] : []);
    const ownerLabel = charObj?.name || avatar || '已删角色';
    const candidateBooks = [];
    const seenCanonical = new Set();
    const indexByLower = new Map();
    for (const [k, v] of bindingIndex) {
        indexByLower.set(k.toLowerCase(), v);
        indexByLower.set(k.replace(/\.json$/i, '').toLowerCase(), v);
    }

    for (const rawName of candidateNames) {
        const bare = String(rawName).replace(/\.json$/i, '');
        const info = bindingIndex.get(rawName)
            || bindingIndex.get(bare)
            || indexByLower.get(String(rawName).toLowerCase())
            || indexByLower.get(bare.toLowerCase());
        if (!info || info.name === 'Default' || seenCanonical.has(info.name)) continue;
        seenCanonical.add(info.name);
        candidateBooks.push({
            name: info.name,
            ...describeBookSharing(info, deletingSet),
            ownerNames: [ownerLabel],
        });
    }

    if (candidateBooks.length > 0) {
        await promptDeleteLinkedWorldbooks(candidateBooks, `角色「${charObj?.name || ''}」已删除，是否清理其绑定世界书？`);
    }
}
