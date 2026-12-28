/**
 * 世界书管家 (Worldbook / Lorebook Manager)
 * - 自动预补全懒加载角色 (shallow === true)，杜绝误判正在使用的世界书
 * - 四维关联状态扫描：角色主书 + 角色附加书 (charLore) + 全局世界书 + 人设(Persona)/当前会话绑定书
 * - 孤立 vs 关联分栏防误触多选删除小弹窗
 * - 独立导入世界书拦截查重（支持名字不同但内部条目名/触发词高度重合识别），支持开关迁移与自建条目合并
 */

import {
    apiPost,
    byteLength,
    escapeHtml,
    fnv1aHash,
    getSTContext,
    notify,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
    sanitizeFileName,
} from '../core/context.js';
import { deleteScanSnapshot, readScanSnapshot, writeScanSnapshot } from '../core/scan-store.js';
import { getSettings } from '../core/settings.js';
import {
    GENERIC_ASSET_SKELETONS,
    evaluatePreparedWorldbookSimilarity,
    evaluateWorldbookSimilarity,
    extractAssetSeriesKey,
    extractSeriesDisplayName,
    getWorldbookEntriesList,
    getWorldbookEntrySignature,
    isSameResourceName,
    prepareWorldbookFingerprint,
} from '../core/similarity.js';
import {
    createCheckItem,
    createFrameYielder,
    openModal,
    renderManualScanStandby,
    renderMergeGroupSelector,
    renderMultiDeleteView,
    runBoundedPool,
} from '../core/ui-modal.js';

const WORLD_INFO_MODULE = '../../../../../world-info.js';
const POWER_USER_MODULE = '../../../../../power-user.js';

/** 导入查重时并发拉取旧世界书的数量 */
const SCAN_CONCURRENCY = 6;

function getWorldInfoModule() {
    return safeImport(WORLD_INFO_MODULE);
}

/**
 * 刷新酒馆原生世界书列表（静默容错）
 */
async function refreshWorldInfoList(wiMod) {
    const mod = wiMod || await getWorldInfoModule();
    if (typeof mod?.updateWorldInfoList === 'function') {
        try { await mod.updateWorldInfoList(); } catch {}
    }
    return mod;
}

const WORLD_SNAPSHOT_KEY = 'worldbooks_v1';
let unshallowInFlight = null;
const unshallowAvatarPromises = new Map();
let cachedWorldScan = null;

function buildWorldSeriesGroups(items) {
    const bySeries = new Map();
    for (const it of items) {
        if (it.systemLocked) continue;
        const sk = extractAssetSeriesKey(it.name);
        if (!sk || sk.length < 2 || GENERIC_ASSET_SKELETONS.has(sk)) continue;
        if (!bySeries.has(sk)) bySeries.set(sk, []);
        bySeries.get(sk).push(it);
    }
    const sameSeriesGroups = [];
    for (const [sk, groupItems] of bySeries) {
        if (groupItems.length < 2) continue;
        const sorted = [...groupItems].sort((a, b) => (
            Number(Boolean(b.inUse)) - Number(Boolean(a.inUse))
            || b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' })
        ));
        sameSeriesGroups.push({
            id: `wb_grp_${sk}`,
            title: extractSeriesDisplayName(sorted[0].name),
            members: sorted,
        });
    }
    sameSeriesGroups.sort((a, b) => b.members.length - a.members.length || a.title.localeCompare(b.title));
    return sameSeriesGroups;
}

function persistWorldSnapshot() {
    if (!cachedWorldScan) return;
    writeScanSnapshot(WORLD_SNAPSHOT_KEY, {
        items: cachedWorldScan.items,
    }).catch(() => {});
}

async function pruneWorldSnapshotByNames(deletedNames = []) {
    const delSet = new Set((Array.isArray(deletedNames) ? deletedNames : []).filter(Boolean));
    if (!delSet.size) return;
    if (!cachedWorldScan) {
        const snap = await readScanSnapshot(WORLD_SNAPSHOT_KEY);
        if (snap?.data && Array.isArray(snap.data.items)) {
            cachedWorldScan = { items: snap.data.items, sameSeriesGroups: [] };
        }
    }
    if (!cachedWorldScan) return;
    cachedWorldScan.items = cachedWorldScan.items.filter(it => !delSet.has(it.name));
    cachedWorldScan.sameSeriesGroups = buildWorldSeriesGroups(cachedWorldScan.items);
    persistWorldSnapshot();
}

/**
 * 零网络请求从 IndexedDB 水合世界书快照，并与内存中的世界书清单、全局/人设/当前会话绑定实时对齐
 */
async function hydrateAndReconcileWorldScan() {
    if (!cachedWorldScan) {
        const snap = await readScanSnapshot(WORLD_SNAPSHOT_KEY);
        if (!snap?.data || !Array.isArray(snap.data.items)) return false;
        cachedWorldScan = {
            items: snap.data.items,
            sameSeriesGroups: [],
        };
    }

    const wiMod = await getWorldInfoModule();
    const liveNamesArr = Array.isArray(wiMod?.world_names) && wiMod.world_names.length > 0
        ? wiMod.world_names.filter(Boolean)
        : readDomWorldNames();
    if (!liveNamesArr.length) {
        cachedWorldScan.sameSeriesGroups = buildWorldSeriesGroups(cachedWorldScan.items);
        return true;
    }

    const liveChars = Array.isArray(getSTContext()?.characters) ? getSTContext().characters : [];
    const oldById = new Map(cachedWorldScan.items.map(it => [it.name, it]));
    const hasNewBook = liveNamesArr.some(n => !oldById.has(n));
    const hasShallowChars = liveChars.some(c => c?.shallow === true);

    // 若出现了快照中未记录的新世界书且存在未展开的懒加载角色，自动补齐浅加载角色数据，杜绝将新卡绑定的世界书误标为「未绑定」
    const didPreloadShallow = Boolean(hasNewBook && hasShallowChars);
    const bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: didPreloadShallow });
    const postChars = Array.isArray(getSTContext()?.characters) ? getSTContext().characters : liveChars;
    const shallowAvatars = new Set(postChars.filter(c => c?.avatar && c.shallow === true).map(c => c.avatar));
    const survivingAvatars = new Set(postChars.map(c => c?.avatar).filter(Boolean));
    const hasLiveCharLore = Array.isArray(wiMod?.world_info?.charLore);

    const liveSet = new Set(liveNamesArr);
    const nextItems = [];
    let mutated = false;

    for (const name of liveSet) {
        const liveInfo = bindingIndex.get(name);
        const prev = oldById.get(name);
        if (prev && liveInfo) {
            // 仅对仍处于 shallow 懒加载的角色保留上次深扫捕到的绑定；已载入内存的角色以实时绑定为准，确保解绑/改绑后立即解锁
            const mergedMain = new Map();
            const mergedExtra = new Map();
            for (const c of (prev._mainChars || [])) {
                if (shallowAvatars.has(c.avatar)) mergedMain.set(c.avatar, c);
            }
            for (const c of liveInfo.mainChars) mergedMain.set(c.avatar, c);
            if (!hasLiveCharLore) {
                for (const c of (prev._extraChars || [])) {
                    if (survivingAvatars.has(c.avatar)) mergedExtra.set(c.avatar, c);
                }
            }
            for (const c of liveInfo.extraChars) mergedExtra.set(c.avatar, c);

            const combinedInfo = {
                name,
                isGlobal: liveInfo.isGlobal,
                isChatBound: liveInfo.isChatBound,
                personas: liveInfo.personas,
                mainChars: [...mergedMain.values()],
                extraChars: [...mergedExtra.values()],
            };
            const { isDefault, hasAnyLink, badges, sub } = summarizeWorldBindingDisplay(combinedInfo);
            const filterGroup = (combinedInfo.isGlobal || combinedInfo.personas.length) ? 'global' : (hasAnyLink ? 'linked' : 'orphan');
            if (Boolean(prev.inUse) !== hasAnyLink
                || prev.filterGroup !== filterGroup
                || prev.sub !== sub
                || (prev._mainChars?.length || 0) !== combinedInfo.mainChars.length
                || (prev._extraChars?.length || 0) !== combinedInfo.extraChars.length) {
                mutated = true;
            }
            nextItems.push({
                id: name,
                name,
                sub,
                badges,
                inUse: hasAnyLink,
                systemLocked: isDefault,
                filterGroup,
                _mainChars: combinedInfo.mainChars,
                _extraChars: combinedInfo.extraChars,
            });
        } else if (liveInfo) {
            mutated = true;
            const { isDefault, hasAnyLink, badges, sub } = summarizeWorldBindingDisplay(liveInfo);
            nextItems.push({
                id: name,
                name,
                sub,
                badges,
                inUse: hasAnyLink,
                systemLocked: isDefault,
                filterGroup: (liveInfo.isGlobal || liveInfo.personas.length) ? 'global' : (hasAnyLink ? 'linked' : 'orphan'),
                _mainChars: liveInfo.mainChars,
                _extraChars: liveInfo.extraChars,
            });
        } else if (prev) {
            nextItems.push(prev);
        }
    }

    if (nextItems.length !== cachedWorldScan.items.length) mutated = true;
    nextItems.sort((a, b) => Number(a.inUse) - Number(b.inUse) || a.name.localeCompare(b.name));
    cachedWorldScan.items = nextItems;
    cachedWorldScan.sameSeriesGroups = buildWorldSeriesGroups(nextItems);
    if (mutated) persistWorldSnapshot();
    return true;
}

export function readDomWorldNames() {
    if (typeof document === 'undefined') return [];
    const names = [];
    document.querySelectorAll('#world_editor_select option, #world_info option').forEach((opt) => {
        if (!opt.value) return;
        const val = opt.textContent?.trim();
        if (val && val !== 'None' && val !== '— None —' && !names.includes(val)) names.push(val);
    });
    return names;
}

async function fetchCharacterFullOnce(avatar) {
    if (unshallowAvatarPromises.has(avatar)) {
        return unshallowAvatarPromises.get(avatar);
    }
    const p = apiPost('/api/characters/get', { avatar_url: avatar }, { timeoutMs: 18000 })
        .finally(() => { unshallowAvatarPromises.delete(avatar); });
    unshallowAvatarPromises.set(avatar, p);
    return p;
}

async function loadShallowCharacters({ concurrency = 6, onProgress, shouldAbort } = {}) {
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const shallowIndices = [];
    for (let i = 0; i < characters.length; i++) {
        if (characters[i]?.shallow === true && characters[i]?.avatar) {
            shallowIndices.push(i);
        }
    }
    if (!shallowIndices.length) {
        onProgress?.(0, 0);
        return characters;
    }

    await runBoundedPool(shallowIndices, async (cIdx) => {
        if (shouldAbort?.()) return;
        const avatar = characters[cIdx]?.avatar;
        if (!avatar) return;
        if (characters[cIdx]?.shallow !== true) return;
        try {
            const full = await fetchCharacterFullOnce(avatar);
            const cur = characters[cIdx];
            if (full && typeof full === 'object'
                && cur?.avatar === avatar && cur.shallow === true
                && (!full.avatar || full.avatar === avatar)) {
                characters[cIdx] = full;
            }
        } catch {
            // 静默容错单个异常角色
        }
    }, {
        concurrency: Math.max(1, Math.min(8, Number(concurrency) || 6)),
        shouldAbort,
        onProgress,
    });

    return characters;
}

/**
 * 自动补全所有懒加载角色 (shallow === true) 的完整元数据，确保 extensions.world 不丢失
 */
export async function ensureAllCharactersLoaded(options = {}) {
    if (options?.onProgress || options?.shouldAbort) {
        return loadShallowCharacters(options);
    }
    if (!unshallowInFlight) {
        unshallowInFlight = loadShallowCharacters(options).finally(() => { unshallowInFlight = null; });
    }
    return unshallowInFlight;
}

/**
 * 获取当前酒馆全部世界书名称清单
 */
export async function fetchAllWorldbookNames() {
    const names = new Set();
    const wiMod = await refreshWorldInfoList();
    if (Array.isArray(wiMod?.world_names)) {
        for (const n of wiMod.world_names) if (n) names.add(String(n));
    }

    if (!names.size) {
        try {
            const settingsData = await apiPost('/api/settings/get', {});
            if (Array.isArray(settingsData?.world_names)) {
                for (const n of settingsData.world_names) if (n) names.add(String(n));
            }
        } catch {}
    }

    if (!names.size) {
        for (const val of readDomWorldNames()) names.add(val);
    }

    return [...names].filter(n => n && n !== 'undefined' && n !== 'null');
}

export async function fetchSingleWorldbookData(name, { allowMemoryCache = false } = {}) {
    if (allowMemoryCache) {
        const wiMod = await getWorldInfoModule();
        const cached = wiMod?.worldInfoCache?.get?.(name);
        if (cached && typeof cached === 'object' && cached.entries) {
            return cached;
        }
    }
    return apiPost('/api/worldinfo/get', { name });
}

export async function saveWorldbookData(name, data) {
    await apiPost('/api/worldinfo/edit', { name, data });
    const wiMod = await getWorldInfoModule();
    // 直接走后端写盘绕过了酒馆的世界书内存缓存，需要让其失效，否则编辑器/生成仍读旧内容
    try { wiMod?.worldInfoCache?.delete?.(name); } catch {}
    await refreshWorldInfoList(wiMod);
    // 若酒馆世界书编辑器当前正打开这本书，触发重新载入，防止用户在旧内容上继续编辑覆盖新数据
    if (typeof document !== 'undefined') {
        const editorSel = document.getElementById('world_editor_select');
        if (editorSel instanceof HTMLSelectElement
            && editorSel.options[editorSel.selectedIndex]?.textContent?.trim() === name) {
            editorSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
}

/**
 * 删除世界书：优先调用酒馆原生 deleteWorldInfo（会同步清理全局启用列表、缓存与当前角色绑定），
 * 不可用时回退后端接口并手动清理内存残留
 */
export async function deleteWorldbookByName(name) {
    const wiMod = await getWorldInfoModule();
    if (typeof wiMod?.deleteWorldInfo === 'function'
        && Array.isArray(wiMod.world_names) && wiMod.world_names.includes(name)) {
        const ok = await wiMod.deleteWorldInfo(name);
        if (ok === false) throw new Error(`酒馆未能删除世界书「${name}」`);
        cachedWorldScan = null;
        return;
    }

    await apiPost('/api/worldinfo/delete', { name });
    try { wiMod?.worldInfoCache?.delete?.(name); } catch {}
    const selected = wiMod?.selected_world_info;
    if (Array.isArray(selected)) {
        const idx = selected.indexOf(name);
        if (idx !== -1) {
            selected.splice(idx, 1);
            try { getSTContext()?.saveSettingsDebounced?.(); } catch {}
        }
    }
    cachedWorldScan = null;
}

/**
 * 批量删除多本世界书（合并列表刷新，避免 N+1 次 /api/settings/get 往返）
 */
export async function deleteWorldbooksBatch(names) {
    const list = Array.isArray(names) ? names.filter(Boolean) : [];
    if (!list.length) return { okCount: 0, failed: [] };
    if (list.length === 1) {
        try {
            await deleteWorldbookByName(list[0]);
            await pruneWorldSnapshotByNames([list[0]]);
            await refreshWorldInfoList();
            return { okCount: 1, failed: [] };
        } catch (err) {
            console.warn(`[ST-Slimmer] 删除世界书 ${list[0]} 失败:`, err);
            return { okCount: 0, failed: [list[0]] };
        }
    }

    const wiMod = await getWorldInfoModule();
    const ctx = getSTContext();
    const selected = Array.isArray(wiMod?.selected_world_info) ? wiMod.selected_world_info : null;
    const curChar = ctx?.characterId != null ? ctx?.characters?.[ctx.characterId] : null;
    let settingsTouched = false;
    let okCount = 0;
    const failed = [];

    for (const name of list) {
        try {
            await apiPost('/api/worldinfo/delete', { name });
            try { wiMod?.worldInfoCache?.delete?.(name); } catch {}
            if (Array.isArray(wiMod?.world_names)) {
                const wIdx = wiMod.world_names.indexOf(name);
                if (wIdx !== -1) wiMod.world_names.splice(wIdx, 1);
            }
            if (selected) {
                const sIdx = selected.indexOf(name);
                if (sIdx !== -1) {
                    selected.splice(sIdx, 1);
                    settingsTouched = true;
                }
            }
            if (curChar && isSameResourceName(curChar?.data?.extensions?.world, name)) {
                curChar.data.extensions.world = '';
                if (curChar.extensions) curChar.extensions.world = '';
                if (typeof document !== 'undefined') {
                    const charWorldInput = document.getElementById('character_world');
                    if (charWorldInput && 'value' in charWorldInput) charWorldInput.value = '';
                }
            }
            okCount++;
        } catch (err) {
            console.warn(`[ST-Slimmer] 删除世界书 ${name} 失败:`, err);
            failed.push(name);
        }
    }
    if (settingsTouched) {
        try { ctx?.saveSettingsDebounced?.(); } catch {}
    }
    const deletedOk = list.filter(n => !failed.includes(n));
    await pruneWorldSnapshotByNames(deletedOk);
    await refreshWorldInfoList(wiMod);
    return { okCount, failed };
}

/**
 * 构建四维世界书关联索引（角色主书、角色附书、全局启用、用户人设/当前聊天绑定）
 */
export async function buildWorldbookBindingIndex({ preloadShallow = true, onProgress = null, shouldAbort = null } = {}) {
    if (preloadShallow) {
        await ensureAllCharactersLoaded({ onProgress, shouldAbort });
        if (shouldAbort?.()) return new Map();
    }

    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const allWorldNames = await fetchAllWorldbookNames();
    const wiMod = await getWorldInfoModule();
    const puMod = await safeImport(POWER_USER_MODULE);

    // 归一化匹配辅助（防止带 .json 后缀或大小写差异）
    const canonicalMap = new Map();
    const canonicalLowerMap = new Map();
    for (const wn of allWorldNames) {
        const bare = wn.replace(/\.json$/i, '');
        canonicalMap.set(wn, wn);
        canonicalMap.set(bare, wn);
        canonicalLowerMap.set(wn.toLowerCase(), wn);
        canonicalLowerMap.set(bare.toLowerCase(), wn);
    }
    const resolveBookName = (raw) => {
        if (!raw || typeof raw !== 'string') return null;
        const t = raw.trim();
        if (!t) return null;
        const bare = t.replace(/\.json$/i, '');
        return canonicalMap.get(t)
            || canonicalMap.get(bare)
            || canonicalLowerMap.get(t.toLowerCase())
            || canonicalLowerMap.get(bare.toLowerCase())
            || null;
    };

    const index = new Map();
    for (const wn of allWorldNames) {
        index.set(wn, {
            name: wn,
            isGlobal: false,
            isChatBound: false,
            personas: [],
            mainChars: [],      // [{ name, avatar }]
            extraChars: [],     // [{ name, avatar }]
        });
    }

    // 1. 全局启用世界书
    const globalList = Array.isArray(wiMod?.selected_world_info) ? wiMod.selected_world_info : [];
    for (const g of globalList) {
        const bn = resolveBookName(g);
        if (bn) index.get(bn).isGlobal = true;
    }

    // 2. 当前会话绑定世界书
    const chatWorld = resolveBookName(ctx?.chatMetadata?.world_info);
    if (chatWorld) index.get(chatWorld).isChatBound = true;

    // 3. 用户人设 (Persona) 绑定世界书
    const powerUser = puMod?.power_user || ctx?.powerUserSettings;
    const personaNames = powerUser?.personas && typeof powerUser.personas === 'object' ? powerUser.personas : {};
    const personaDescs = powerUser?.persona_descriptions;
    if (personaDescs && typeof personaDescs === 'object') {
        for (const [pKey, pVal] of Object.entries(personaDescs)) {
            const pBook = resolveBookName(pVal?.lorebook);
            if (pBook) {
                const label = personaNames[pKey] || pVal?.title || pKey;
                const list = index.get(pBook).personas;
                if (!list.includes(label)) list.push(label);
            }
        }
    }
    // 当前人设的世界书（persona_description_lorebook）兜底，防止未写入 persona_descriptions 时漏判
    const curPersonaBook = resolveBookName(powerUser?.persona_description_lorebook);
    if (curPersonaBook) {
        const label = personaNames[ctx?.userAvatar ?? ''] || ctx?.name1 || '当前人设';
        const list = index.get(curPersonaBook).personas;
        if (!list.includes(label)) list.push(label);
    }

    // 4. 角色主世界书
    const charByAvatar = new Map();
    for (const c of characters) {
        if (!c) continue;
        const avatar = c.avatar || '';
        if (avatar) {
            charByAvatar.set(avatar, c);
            charByAvatar.set(avatar.replace(/\.png$/i, ''), c);
        }
        const rawMain = c.data?.extensions?.world || c.extensions?.world;
        const bn = resolveBookName(rawMain);
        if (bn) {
            index.get(bn).mainChars.push({ name: c.name || avatar, avatar });
        }
    }

    // 5. 角色附加世界书 (world_info.charLore)
    const charLore = Array.isArray(wiMod?.world_info?.charLore) ? wiMod.world_info.charLore : [];
    for (const entry of charLore) {
        const rawCharKey = String(entry?.name || '');
        const matchedChar = charByAvatar.get(rawCharKey) || charByAvatar.get(rawCharKey.replace(/\.png$/i, ''));
        if (!matchedChar) continue; // 已删除角色的遗留记录直接视为无活跃角色引用
        const extraBooks = Array.isArray(entry.extraBooks) ? entry.extraBooks : [];
        for (const eb of new Set(extraBooks)) {
            const bn = resolveBookName(eb);
            if (bn) {
                index.get(bn).extraChars.push({ name: matchedChar.name || matchedChar.avatar, avatar: matchedChar.avatar });
            }
        }
    }

    return index;
}

/**
 * 为条目签名建立「精确标题 → 骨架标题 → 触发词」三级查找表
 */
function buildEntryLookup(entries) {
    const lookup = new Map();
    for (const e of entries) {
        const sig = getWorldbookEntrySignature(e);
        // 同签名保留第一条，避免后出现的重复条目覆盖
        if (sig.rawTitle && !lookup.has(`r:${sig.rawTitle}`)) lookup.set(`r:${sig.rawTitle}`, e);
        if (sig.title && !lookup.has(`t:${sig.title}`)) lookup.set(`t:${sig.title}`, e);
        if (sig.keys && !lookup.has(`k:${sig.keys}`)) lookup.set(`k:${sig.keys}`, e);
    }
    return lookup;
}

function findInEntryLookup(lookup, entry) {
    const sig = getWorldbookEntrySignature(entry);
    return (sig.rawTitle && lookup.get(`r:${sig.rawTitle}`))
        || (sig.title && lookup.get(`t:${sig.title}`))
        || (sig.keys && lookup.get(`k:${sig.keys}`))
        || null;
}

/** 旧书条目在「迁移勾选」中使用的唯一键 */
export function getEntryCarryKey(entry) {
    if (entry?.uid !== undefined && entry?.uid !== null && entry?.uid !== '') {
        return `uid:${entry.uid}`;
    }
    if (entry?.id !== undefined && entry?.id !== null && entry?.id !== '') {
        return `id:${entry.id}`;
    }
    const sig = getWorldbookEntrySignature(entry);
    return `sig:${sig.rawTitle}@@${sig.keys}@@${String(entry?.content || '').slice(0, 32)}`;
}

function findModifiedMatchingWorldbookEntries(newBookData, oldBookData) {
    const oldLookup = buildEntryLookup(getWorldbookEntriesList(oldBookData));
    const diffs = [];
    for (const ne of getWorldbookEntriesList(newBookData)) {
        const matched = findInEntryLookup(oldLookup, ne);
        if (!matched) continue;
        const nText = String(ne.content || '').trim();
        const oText = String(matched.content || '').trim();
        if (nText !== oText && (nText || oText)) {
            diffs.push({ key: getEntryCarryKey(ne), newEntry: ne, oldEntry: matched });
        }
    }
    return diffs;
}

function appendEntriesToWorldbook(targetBook, entriesToAppend) {
    if (!targetBook.entries || typeof targetBook.entries !== 'object' || Array.isArray(targetBook.entries)) {
        targetBook.entries = {};
    }
    const curList = getWorldbookEntriesList(targetBook);
    let maxUid = curList.reduce((m, e) => Math.max(m, Number(e.uid) || 0), -1);
    for (const k of Object.keys(targetBook.entries)) {
        const n = Number(k);
        if (Number.isFinite(n)) maxUid = Math.max(maxUid, n);
    }
    for (const src of entriesToAppend) {
        maxUid++;
        const copy = structuredClone(src);
        copy.uid = maxUid;
        targetBook.entries[String(maxUid)] = copy;
    }
}

/**
 * 双向合并世界书数据：
 * - direction === 'new_base': 以新书为底，继承旧开关/常驻、可选保留旧手改正文与旧书独有条目
 * - direction === 'old_base': 以旧书为底（100% 保留原有内容），仅并入勾选的新书新增条目
 */
export function mergeWorldbookData(newBookData, oldBookData, {
    direction = 'new_base',
    inheritSwitchState = true,
    carryEntryUids = new Set(),
    keepOldContentKeys = new Set(),
    carryNewEntryUids = new Set(),
} = {}) {
    if (direction === 'old_base') {
        const clonedOld = structuredClone(oldBookData || { entries: {} });
        if (!clonedOld.entries || typeof clonedOld.entries !== 'object') clonedOld.entries = {};
        if (carryNewEntryUids && carryNewEntryUids.size > 0) {
            const uniqueNew = findUniqueOldWorldbookEntries(clonedOld, newBookData)
                .filter(ne => carryNewEntryUids.has(getEntryCarryKey(ne)));
            appendEntriesToWorldbook(clonedOld, uniqueNew);
        }
        return clonedOld;
    }

    const clonedNew = structuredClone(newBookData || { entries: {} });
    if (!clonedNew.entries || typeof clonedNew.entries !== 'object') clonedNew.entries = {};
    const newEntriesArr = getWorldbookEntriesList(clonedNew);
    const oldEntriesArr = getWorldbookEntriesList(oldBookData);
    const oldLookup = oldEntriesArr.length ? buildEntryLookup(oldEntriesArr) : null;

    if (oldLookup) {
        for (const ne of newEntriesArr) {
            const matchedOld = findInEntryLookup(oldLookup, ne);
            if (!matchedOld) continue;
            if (inheritSwitchState) {
                if (typeof matchedOld.disable === 'boolean') ne.disable = matchedOld.disable;
                if (typeof matchedOld.constant === 'boolean') ne.constant = matchedOld.constant;
            }
            if (keepOldContentKeys && keepOldContentKeys.has(getEntryCarryKey(ne))) {
                ne.content = matchedOld.content;
            }
        }
    }

    if (carryEntryUids && carryEntryUids.size > 0) {
        const uniqueOld = findUniqueOldWorldbookEntries(clonedNew, oldBookData);
        const pickedOld = uniqueOld.filter(oe => carryEntryUids.has(getEntryCarryKey(oe)));
        appendEntriesToWorldbook(clonedNew, pickedOld);
    }

    return clonedNew;
}

/**
 * 识别旧世界书中「新世界书里没有」的独有条目
 */
export function findUniqueOldWorldbookEntries(newBookData, oldBookData) {
    const newLookup = buildEntryLookup(getWorldbookEntriesList(newBookData));
    return getWorldbookEntriesList(oldBookData).filter((oe) => {
        if (findInEntryLookup(newLookup, oe)) return false;
        const sig = getWorldbookEntrySignature(oe);
        return Boolean(sig.title || sig.keys || String(oe.content || '').trim());
    });
}

/**
 * 当旧世界书被替换/重命名为新世界书时，自动同步更新原来绑定旧书的角色卡指向新书
 * （主书 extensions.world 与附加书 charLore 均会改绑）
 */
async function relinkCharactersFromOldWorldToNew(oldWorldName, newWorldName) {
    if (!oldWorldName || !newWorldName || isSameResourceName(oldWorldName, newWorldName)) return 0;
    // 懒加载角色缺少 extensions.world，必须先补全，否则会漏改绑
    await ensureAllCharactersLoaded();
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const currentChar = ctx?.characterId != null ? characters[ctx.characterId] : null;
    const isOldBook = (name) => isSameResourceName(name, oldWorldName);
    let updatedCount = 0;

    for (const char of characters) {
        const curWorld = char?.data?.extensions?.world || char?.extensions?.world;
        if (!isOldBook(curWorld) || !char?.avatar) continue;
        try {
            await apiPost('/api/characters/merge-attributes', {
                avatar: char.avatar,
                data: { extensions: { world: newWorldName } },
            });
            if (char.data && typeof char.data === 'object') {
                char.data.extensions = { ...(char.data.extensions || {}), world: newWorldName };
            }
            if (char.extensions) char.extensions.world = newWorldName;
            // 同步当前打开角色的「角色世界书」下拉框，避免酒馆随后用旧值回写
            if (char === currentChar && typeof document !== 'undefined') {
                const charWorldInput = document.getElementById('character_world');
                if (charWorldInput && 'value' in charWorldInput) charWorldInput.value = newWorldName;
            }
            updatedCount++;
        } catch (err) {
            console.warn(`[ST-Slimmer] 更新角色 ${char.name} 世界书链接失败:`, err);
        }
    }

    // 2. 附加世界书 (charLore) 改绑
    const wiMod = await getWorldInfoModule();
    const charLore = Array.isArray(wiMod?.world_info?.charLore) ? wiMod.world_info.charLore : [];
    let settingsChanged = false;
    for (const entry of charLore) {
        if (!Array.isArray(entry?.extraBooks) || !entry.extraBooks.some(isOldBook)) continue;
        entry.extraBooks = [...new Set(entry.extraBooks.map(b => (isOldBook(b) ? newWorldName : b)))];
        settingsChanged = true;
        updatedCount++;
    }

    // 3. 全局启用世界书 (selected_world_info) 无缝改绑
    const globalList = wiMod?.selected_world_info;
    if (Array.isArray(globalList) && globalList.some(isOldBook)) {
        const nextGlobal = [...new Set(globalList.map(b => (isOldBook(b) ? newWorldName : b)))];
        globalList.splice(0, globalList.length, ...nextGlobal);
        settingsChanged = true;
        updatedCount++;
    }

    // 4. 人设 (Persona) 绑定世界书无缝改绑
    const puMod = await safeImport(POWER_USER_MODULE);
    const powerUser = puMod?.power_user || ctx?.powerUserSettings;
    if (powerUser && typeof powerUser === 'object') {
        if (isOldBook(powerUser.persona_description_lorebook)) {
            powerUser.persona_description_lorebook = newWorldName;
            settingsChanged = true;
            updatedCount++;
        }
        if (powerUser.persona_descriptions && typeof powerUser.persona_descriptions === 'object') {
            for (const desc of Object.values(powerUser.persona_descriptions)) {
                if (desc && typeof desc === 'object' && isOldBook(desc.lorebook)) {
                    desc.lorebook = newWorldName;
                    settingsChanged = true;
                    updatedCount++;
                }
            }
        }
    }

    // 5. 当前打开会话绑定世界书无缝改绑
    if (ctx?.chatMetadata && isOldBook(ctx.chatMetadata.world_info)) {
        ctx.chatMetadata.world_info = newWorldName;
        updatedCount++;
        try {
            if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced();
            else await ctx.saveMetadata?.();
        } catch {}
    }

    if (settingsChanged) {
        try { ctx?.saveSettingsDebounced?.(); } catch {}
    }
    return updatedCount;
}

function summarizeWorldBindingDisplay(info) {
    const isDefault = info.name === 'Default';
    const hasAnyLink = info.isGlobal || info.isChatBound || info.personas.length > 0 || info.mainChars.length > 0 || info.extraChars.length > 0;

    const badges = [];
    if (isDefault) badges.push({ text: '默认', type: '' });
    if (info.isGlobal) badges.push({ text: '全局', type: 'em' });
    if (info.personas.length) badges.push({ text: `人设(${info.personas.length})`, type: 'em' });
    if (info.isChatBound) badges.push({ text: '当前会话', type: 'good' });
    if (info.mainChars.length) badges.push({ text: `主书(${info.mainChars.length})`, type: 'good' });
    if (info.extraChars.length) badges.push({ text: `附书(${info.extraChars.length})`, type: 'warn' });
    if (!hasAnyLink && !isDefault) badges.push({ text: '未绑定', type: '' });

    const subParts = [];
    if (info.isGlobal) subParts.push('全局启用');
    if (info.isChatBound) subParts.push('当前会话绑定');
    if (info.mainChars.length) subParts.push(`主书：${info.mainChars.map(c => c.name).join('、')}`);
    if (info.extraChars.length) subParts.push(`附书：${info.extraChars.map(c => c.name).join('、')}`);
    if (info.personas.length) subParts.push(`人设：${info.personas.join('、')}`);

    return {
        isDefault,
        hasAnyLink,
        badges,
        sub: subParts.join(' ｜ ') || '未关联角色、人设或全局',
    };
}

/**
 * 在容器内原地渲染世界书「孤立 vs 关联」分栏管理视图（首次手动触发扫描 + 实时进度条 + 会话缓存）
 */
export async function renderWorldbookCleanupView(bodyEl, footerEl, { onClose, forceScan = false } = {}) {
    footerEl.replaceChildren();
    let activeAbort = null;

    const executeScan = async ({ progress, shouldAbort }) => {
        const yieldIfNeeded = createFrameYielder(12);
        progress.update(0, 100, '读取角色关联…');
        const bindingIndex = await buildWorldbookBindingIndex({
            preloadShallow: true,
            shouldAbort,
            onProgress: (done, total) => {
                if (total > 0) {
                    progress.update(Math.round((done / total) * 75), 100, `补全角色世界书关联 ${done}/${total}`);
                }
            },
        });
        if (shouldAbort()) return;

        progress.update(80, 100, '整理世界书绑定状态…');
        const items = [];
        let processed = 0;
        const totalBooks = Math.max(1, bindingIndex.size);
        for (const [, info] of bindingIndex) {
            if (shouldAbort()) return;
            const { isDefault, hasAnyLink, badges, sub } = summarizeWorldBindingDisplay(info);

            items.push({
                id: info.name,
                name: info.name,
                sub,
                badges,
                inUse: hasAnyLink,
                systemLocked: isDefault,
                filterGroup: (info.isGlobal || info.personas.length) ? 'global' : (hasAnyLink ? 'linked' : 'orphan'),
                _mainChars: info.mainChars,
                _extraChars: info.extraChars,
            });
            processed++;
            if (processed % 25 === 0) {
                progress.update(80 + Math.round((processed / totalBooks) * 15), 100, `整理世界书 ${processed}/${totalBooks}`);
            }
            await yieldIfNeeded();
        }

        items.sort((a, b) => Number(a.inUse) - Number(b.inUse) || a.name.localeCompare(b.name));
        const sameSeriesGroups = buildWorldSeriesGroups(items);

        if (!shouldAbort()) {
            cachedWorldScan = { items, sameSeriesGroups };
            persistWorldSnapshot();
            renderScannedList();
        }
    };

    const renderScannedList = () => {
        if (!bodyEl.isConnected || !cachedWorldScan) return;
        const { items, sameSeriesGroups } = cachedWorldScan;
        const countGroup = (g) => items.filter(i => i.filterGroup === g).length;

        const extraHeaderActions = document.createElement('div');
        extraHeaderActions.className = 'sts-row';
        extraHeaderActions.style.cssText = 'justify-content:flex-end;margin:0 0 8px;gap:6px;';

        const rescanBtn = document.createElement('button');
        rescanBtn.type = 'button';
        rescanBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        rescanBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i><span>重扫</span>';
        rescanBtn.onclick = () => {
            cachedWorldScan = null;
            renderWorldbookCleanupView(bodyEl, footerEl, { onClose, forceScan: true });
        };
        extraHeaderActions.appendChild(rescanBtn);

        if (sameSeriesGroups.length > 0) {
            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
            mergeBtn.innerHTML = `<i class="fa-solid fa-layer-group"></i><span>同源去重 (${sameSeriesGroups.length} 组)</span>`;
            mergeBtn.onclick = safeAsync(async () => {
                mergeBtn.disabled = true;
                try {
                    const uniqueNames = [...new Set(sameSeriesGroups.flatMap(g => g.members.map(m => m.name)))];
                    const bookCache = new Map();
                    await runBoundedPool(uniqueNames, async (bName) => {
                        const d = await fetchSingleWorldbookData(bName, { allowMemoryCache: true }).catch(() => ({ entries: {} }));
                        bookCache.set(bName, d);
                    }, { concurrency: SCAN_CONCURRENCY });

                    const hydratedClusters = sameSeriesGroups.map((g) => {
                        const firstData = bookCache.get(g.members[0].name);
                        const secondData = bookCache.get(g.members[1].name);
                        const sim = evaluateWorldbookSimilarity(firstData, g.members[0].name, secondData, g.members[1].name);
                        return {
                            id: g.id,
                            title: g.title,
                            reason: sim.reason || '同系列多版本',
                            members: g.members.map(m => buildWorldClusterMemberMeta(m.name, bookCache.get(m.name), {
                                inUse: m.inUse,
                                bindBadges: m.badges,
                                bindSub: m.sub,
                            })),
                        };
                    });

                    const changed = await openWorldbookGroupMergeModal({
                        clusters: hydratedClusters,
                        isImport: false,
                    });
                    if (changed) {
                        await hydrateAndReconcileWorldScan();
                        renderScannedList();
                    }
                } finally {
                    mergeBtn.disabled = false;
                }
            }, '同源世界书合并失败');
            extraHeaderActions.appendChild(mergeBtn);
        }

        renderMultiDeleteView(bodyEl, footerEl, {
            extraHeaderActions,
            filters: [
                { value: 'all', label: `全部 (${items.length})` },
                { value: 'orphan', label: `未绑定 (${countGroup('orphan')})` },
                { value: 'linked', label: `角色绑定 (${countGroup('linked')})` },
                { value: 'global', label: `全局/人设 (${countGroup('global')})` },
            ],
            items,
            onClose,
            onReload: () => renderWorldbookCleanupView(bodyEl, footerEl, { onClose, forceScan: false }),
            onDelete: async (selectedNames) => {
                const { okCount, failed } = await deleteWorldbooksBatch(selectedNames);
                if (failed.length > 0) notify('warning', `已清理 ${okCount} 本世界书，${failed.length} 本删除失败（详见控制台）`);
                else notify('success', `已清理 ${okCount} 本世界书`);
            },
        });
    };

    if (!forceScan) {
        const hasSnap = await hydrateAndReconcileWorldScan();
        if (!bodyEl.isConnected) return () => {};
        if (hasSnap && cachedWorldScan) {
            renderScannedList();
            return () => {};
        }
    }

    const domCnt = readDomWorldNames().length;
    const ctrl = renderManualScanStandby(bodyEl, {
        summaryHtml: domCnt > 0 ? `<b>${domCnt}</b> 本世界书` : '',
        buttonText: '扫描世界书关联',
        buttonIcon: 'fa-magnifying-glass',
        onStart: executeScan,
    });
    activeAbort = ctrl.abort;
    if (forceScan) ctrl.trigger();

    return () => { activeAbort?.(); };
}

export async function openWorldbookCleanupModal() {
    let closed = false;
    let cleanup = null;
    const { body, footer, close } = openModal({
        id: 'sts-modal-worldbooks',
        title: '<i class="fa-solid fa-book-atlas"></i><span>世界书管理</span>',
        size: 'wide',
        onClose: () => {
            closed = true;
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderWorldbookCleanupView(body, footer, { onClose: close });
    if (closed) {
        try { cleanup?.(); } catch {}
    }
    return { close };
}

function buildWorldClusterMemberMeta(name, bookData, {
    inUse = false,
    isIncoming = false,
    bindBadges = [],
    bindSub = '',
    id = '',
} = {}) {
    const d = bookData || { entries: {} };
    const entries = getWorldbookEntriesList(d);
    const enabledCount = entries.filter(e => !e.disable).length;
    const cleanBindBadges = [];
    for (const b of bindBadges) {
        if (b?.text && b.text !== '未绑定' && !b._isEntryStat && b.text !== '本次导入') {
            cleanBindBadges.push(b);
        }
    }
    const badges = [];
    if (isIncoming) badges.push({ text: '本次导入', type: 'em' });
    badges.push(...cleanBindBadges);
    badges.push({ text: `${entries.length} 条 · 开 ${enabledCount}`, type: '', _isEntryStat: true });

    return {
        id: id || (isIncoming ? '__incoming__' : name),
        name,
        rawData: d,
        inUse,
        isIncoming,
        bindBadges: cleanBindBadges,
        sizeBytes: byteLength(JSON.stringify(d)),
        badges,
        sub: bindSub && bindSub !== '未关联角色、人设或全局' ? bindSub : '',
    };
}

/**
 * 同源世界书聚类去重与合并弹窗（无“新书/旧书”主观标签：直接选定「保留」基准，勾选其余项合并或清理）
 */
function openWorldbookGroupMergeModal({ clusters, isImport = false }) {
    return new Promise((resolve) => {
        let settled = false;
        let anyApplied = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };

        const workingClusters = clusters.map(cl => ({
            ...cl,
            members: cl.members.map(m => ({ ...m })),
        }));

        let clusterIdx = 0;
        let clusterSearch = '';
        let baseId = '';
        const checkedIds = new Set();
        let inheritSwitch = false;
        let relinkChars = true;
        const carrySet = new Set();
        const keepSourceContentKeys = new Set();
        let busy = false;

        const toScopedCarryKey = (sourceId, entry) => `${sourceId}@@${getEntryCarryKey(entry)}`;

        const syncCheckedForBase = (cl) => {
            checkedIds.clear();
            carrySet.clear();
            keepSourceContentKeys.clear();
            const baseMember = cl.members.find(m => m.id === baseId);
            for (const m of cl.members) {
                if (m.id === baseId) continue;
                if (isImport && !baseMember?.isIncoming) {
                    if (m.isIncoming) checkedIds.add(m.id);
                } else {
                    checkedIds.add(m.id);
                }
            }
            inheritSwitch = Boolean(baseMember?.isIncoming);
            if (isImport && !baseMember?.isIncoming) {
                const inc = cl.members.find(m => m.isIncoming);
                if (inc && baseMember) {
                    for (const ne of findUniqueOldWorldbookEntries(baseMember.rawData, inc.rawData)) {
                        carrySet.add(toScopedCarryKey(inc.id, ne));
                    }
                }
            }
        };

        const initClusterSelection = (idx) => {
            clusterIdx = Math.max(0, Math.min(idx, workingClusters.length - 1));
            const cl = workingClusters[clusterIdx];
            if (!cl) return;
            const defBase = cl.members.find(m => m.isIncoming)
                || cl.members.find(m => m.inUse)
                || cl.members[0];
            baseId = defBase?.id || '';
            syncCheckedForBase(cl);
        };

        initClusterSelection(0);

        const { body, footer, close } = openModal({
            id: 'sts-modal-worldbook-merge',
            title: '<i class="fa-solid fa-layer-group"></i><span>同源世界书去重与合并</span>',
            size: 'wide',
            onClose: () => finish(isImport ? { action: 'cancel' } : anyApplied),
        });

        const renderContent = () => {
            body.replaceChildren();
            footer.replaceChildren();

            const cl = workingClusters[clusterIdx];
            if (!cl) {
                close();
                return;
            }

            const baseMember = cl.members.find(m => m.id === baseId) || cl.members[0];
            baseId = baseMember.id;

            const uiMembers = cl.members.map(m => ({
                ...m,
                lockedSource: Boolean(isImport && !baseMember.isIncoming && m.isIncoming),
            }));

            const stage = document.createElement('div');
            stage.className = 'sts-view-stage';

            renderMergeGroupSelector(stage, {
                clusters: workingClusters,
                activeClusterIdx: clusterIdx,
                clusterSearch,
                onClusterSearch: (q) => {
                    clusterSearch = q;
                },
                onSelectCluster: (idx) => {
                    initClusterSelection(idx);
                    renderContent();
                },
                reasonText: cl.reason,
                members: uiMembers,
                baseId,
                checkedIds,
                onChangeBase: (nextBaseId) => {
                    baseId = nextBaseId;
                    syncCheckedForBase(cl);
                    renderContent();
                },
                onToggleCheck: (id, nextChecked) => {
                    if (nextChecked) checkedIds.add(id);
                    else checkedIds.delete(id);
                    carrySet.clear();
                    keepSourceContentKeys.clear();
                    renderContent();
                },
            });

            const checkedSources = uiMembers.filter(m => m.id !== baseId && (m.lockedSource || checkedIds.has(m.id)));
            const deletableSources = checkedSources.filter(m => !m.isIncoming);

            const uniquePool = [];
            const seenEntrySigs = new Set();
            for (const src of checkedSources) {
                for (const ue of findUniqueOldWorldbookEntries(baseMember.rawData, src.rawData)) {
                    const entryKey = getEntryCarryKey(ue);
                    if (!entryKey) continue;
                    const sig = getWorldbookEntrySignature(ue);
                    const dedupSig = `${sig.rawTitle}@@${sig.keys}@@${fnv1aHash(String(ue.content || '').trim())}`;
                    if (seenEntrySigs.has(dedupSig)) continue;
                    seenEntrySigs.add(dedupSig);
                    uniquePool.push({ entry: ue, key: `${src.id}@@${entryKey}`, sourceName: src.name });
                }
            }
            const primarySource = checkedSources[0] || null;
            const modifiedEntries = primarySource
                ? findModifiedMatchingWorldbookEntries(baseMember.rawData, primarySource.rawData)
                : [];

            if (checkedSources.length > 0) {
                const optCard = document.createElement('div');
                optCard.className = 'sts-card';

                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                optCard.appendChild(checkGrid);

                const switchRow = createCheckItem('继承待清理项的条目开关与常驻', inheritSwitch);
                switchRow.cb.onchange = () => { inheritSwitch = switchRow.cb.checked; };
                checkGrid.appendChild(switchRow.lbl);

                if (deletableSources.length > 0) {
                    const relinkRow = createCheckItem('原绑定角色/人设自动改绑至保留项', relinkChars);
                    relinkRow.cb.onchange = () => { relinkChars = relinkRow.cb.checked; };
                    checkGrid.appendChild(relinkRow.lbl);
                }

                if (uniquePool.length > 0) {
                    const uTitle = document.createElement('div');
                    uTitle.className = 'sts-section-title';
                    uTitle.style.marginTop = '8px';
                    uTitle.textContent = `并入其他版本独有条目 (${uniquePool.length})`;
                    optCard.appendChild(uTitle);

                    const uList = document.createElement('div');
                    uList.className = 'sts-list';
                    uList.style.maxHeight = '150px';
                    for (const { entry: ue, key, sourceName } of uniquePool) {
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cz = document.createElement('span');
                        cz.className = 'sts-check-zone';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = carrySet.has(key);
                        cb.onchange = () => {
                            if (cb.checked) carrySet.add(key);
                            else carrySet.delete(key);
                        };
                        cz.appendChild(cb);
                        const keys = Array.isArray(ue.key) ? ue.key : (Array.isArray(ue.keys) ? ue.keys : []);
                        const m = document.createElement('div');
                        m.className = 'sts-list-main';
                        m.innerHTML = `
                            <div class="sts-list-title">
                                <span>${escapeHtml(ue.comment || '(无标题)')}</span>
                                ${checkedSources.length > 1 ? `<span class="sts-badge">${escapeHtml(sourceName)}</span>` : ''}
                            </div>
                            <div class="sts-list-sub">触发词：${escapeHtml(keys.join(', ') || '无')}</div>
                        `;
                        r.append(cz, m);
                        uList.appendChild(r);
                    }
                    optCard.appendChild(uList);
                }

                if (modifiedEntries.length > 0) {
                    const modFold = document.createElement('details');
                    modFold.style.marginTop = '8px';
                    modFold.innerHTML = `<summary class="sts-hint">同名条目正文差异（${modifiedEntries.length} 条，勾选采用「${escapeHtml(primarySource.name)}」正文）</summary>`;
                    const mList = document.createElement('div');
                    mList.className = 'sts-list';
                    mList.style.cssText = 'margin-top:6px;max-height:140px;';
                    for (const m of modifiedEntries) {
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cz = document.createElement('span');
                        cz.className = 'sts-check-zone';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = keepSourceContentKeys.has(m.key);
                        cb.onchange = () => {
                            if (cb.checked) keepSourceContentKeys.add(m.key);
                            else keepSourceContentKeys.delete(m.key);
                        };
                        cz.appendChild(cb);
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        main.innerHTML = `<div class="sts-list-title">${escapeHtml(m.oldEntry.comment || m.key)}</div>`;
                        r.append(cz, main);
                        mList.appendChild(r);
                    }
                    modFold.appendChild(mList);
                    optCard.appendChild(modFold);
                }

                stage.appendChild(optCard);
            }

            body.appendChild(stage);

            const statusSpan = document.createElement('span');
            statusSpan.className = 'sts-footer-status';
            statusSpan.textContent = checkedSources.length > 0
                ? `保留「${baseMember.name}」${deletableSources.length > 0 ? ` · 清理 ${deletableSources.length} 本` : ''}`
                : '请勾选至少 1 个待处理项';

            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'sts-btn';
            cancelBtn.textContent = isImport ? '取消' : '关闭';
            cancelBtn.onclick = () => {
                finish(isImport ? { action: 'cancel' } : anyApplied);
                close();
            };
            actions.appendChild(cancelBtn);

            if (isImport) {
                const coexistBtn = document.createElement('button');
                coexistBtn.type = 'button';
                coexistBtn.className = 'sts-btn';
                coexistBtn.disabled = busy;
                coexistBtn.textContent = '共存导入';
                coexistBtn.onclick = () => {
                    finish({ action: 'coexist' });
                    close();
                };
                actions.appendChild(coexistBtn);
            }

            const executeGroupCommit = async ({ mergeOptions }) => {
                if (busy || checkedSources.length === 0) return;
                busy = true;
                renderContent();
                try {
                    let finalBookData = structuredClone(baseMember.rawData);
                    if (mergeOptions) {
                        for (let i = 0; i < checkedSources.length; i++) {
                            const src = checkedSources[i];
                            const srcPrefix = `${src.id}@@`;
                            const srcCarrySet = new Set();
                            for (const ck of carrySet) {
                                if (ck.startsWith(srcPrefix)) srcCarrySet.add(ck.slice(srcPrefix.length));
                            }
                            finalBookData = mergeWorldbookData(finalBookData, src.rawData, {
                                direction: 'new_base',
                                inheritSwitchState: i === 0 ? inheritSwitch : false,
                                carryEntryUids: srcCarrySet,
                                keepOldContentKeys: i === 0 ? keepSourceContentKeys : new Set(),
                            });
                        }
                    }

                    const targetSaveName = baseMember.isIncoming
                        ? sanitizeFileName(baseMember.name, 'worldbook')
                        : baseMember.name;
                    if (mergeOptions || baseMember.isIncoming) {
                        await saveWorldbookData(targetSaveName, finalBookData);
                    }

                    let deletedCount = 0;
                    let transferredUse = false;
                    const toDeleteNames = [];
                    for (const delItem of deletableSources) {
                        if (isSameResourceName(delItem.name, targetSaveName)) continue;
                        if (relinkChars) {
                            if (delItem.inUse) transferredUse = true;
                            await relinkCharactersFromOldWorldToNew(delItem.name, targetSaveName);
                        }
                        toDeleteNames.push(delItem.name);
                    }
                    if (toDeleteNames.length > 0) {
                        const delRes = await deleteWorldbooksBatch(toDeleteNames);
                        deletedCount = delRes.okCount;
                    } else {
                        await refreshWorldInfoList();
                    }
                    anyApplied = true;
                    notify('success', `已保留「${targetSaveName}」${deletedCount > 0 ? `并清理 ${deletedCount} 本同源世界书` : ''}`);

                    if (isImport) {
                        finish({ action: 'merged', handled: true });
                        close();
                        return;
                    }

                    const deletedIds = new Set(deletableSources.map(d => d.id));
                    const remainingMembers = cl.members.filter(m => !deletedIds.has(m.id)).map(m => (
                        m.id === baseMember.id
                            ? buildWorldClusterMemberMeta(targetSaveName, finalBookData, {
                                inUse: m.inUse || transferredUse,
                                bindBadges: m.bindBadges || m.badges,
                                bindSub: m.sub,
                            })
                            : m
                    ));
                    if (remainingMembers.length >= 2) {
                        cl.members = remainingMembers;
                        initClusterSelection(clusterIdx);
                    } else {
                        workingClusters.splice(clusterIdx, 1);
                        if (!workingClusters.length) {
                            finish(true);
                            close();
                            return;
                        }
                        initClusterSelection(Math.min(clusterIdx, workingClusters.length - 1));
                    }
                } finally {
                    busy = false;
                }
                if (body.isConnected) renderContent();
            };

            if (deletableSources.length > 0) {
                const replaceOnlyBtn = document.createElement('button');
                replaceOnlyBtn.type = 'button';
                replaceOnlyBtn.className = 'sts-btn sts-btn-danger';
                replaceOnlyBtn.disabled = busy;
                replaceOnlyBtn.textContent = `仅删勾选 (${deletableSources.length})`;
                replaceOnlyBtn.onclick = safeAsync(() => executeGroupCommit({ mergeOptions: false }), '删除重复世界书失败');
                actions.appendChild(replaceOnlyBtn);
            }

            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-primary';
            mergeBtn.disabled = busy || checkedSources.length === 0;
            mergeBtn.textContent = deletableSources.length > 0 ? '合并并清理' : '合并至保留项';
            mergeBtn.onclick = safeAsync(() => executeGroupCommit({ mergeOptions: true }), '合并世界书失败');
            actions.appendChild(mergeBtn);

            footer.append(statusSpan, actions);
        };

        renderContent();
    });
}

/**
 * 解析待导入文件并与现有世界书逐一比对，返回 null 表示不需要拦截
 */
async function scanWorldImportCandidates(file, settings) {
    let newBookData;
    try {
        newBookData = JSON.parse(await file.text());
    } catch {
        return null;
    }
    const entries = newBookData?.entries;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;

    const rawBaseName = file.name.replace(/\.[^.]+$/, '').trim();
    const newName = sanitizeFileName(rawBaseName, '');
    if (!newName) return null;

    const existingNames = (await fetchAllWorldbookNames()).filter(n => n !== 'Default');
    const threshold = Math.max(0.68, Number(settings.similarityThreshold) || 0.68);
    const fpNew = prepareWorldbookFingerprint(newBookData, newName);
    const candidates = [];

    await runBoundedPool(existingNames, async (oldName) => {
        try {
            const oldData = await fetchSingleWorldbookData(oldName, { allowMemoryCache: true });
            const sim = evaluatePreparedWorldbookSimilarity(fpNew, prepareWorldbookFingerprint(oldData, oldName));
            if (sim.isExactName || sim.score >= threshold) {
                candidates.push({ name: oldName, data: oldData, sim });
            }
        } catch {}
    }, { concurrency: SCAN_CONCURRENCY });

    candidates.sort((a, b) => b.sim.score - a.sim.score || a.name.localeCompare(b.name));
    return { newName, newBookData, candidates };
}

export async function processWorldImport(input, file) {
    const settings = getSettings();
    let plan = null;
    try {
        plan = await scanWorldImportCandidates(file, settings);
    } catch (err) {
        console.warn('[ST-Slimmer] 世界书导入查重失败，已放行原生导入:', err);
    }
    if (!plan || !plan.candidates.length) {
        resumeNativeFileInput(input, ['change']);
        return;
    }

    const { newName, newBookData, candidates } = plan;
    let bindingIndex = null;
    try {
        bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: false });
    } catch {}

    const candidateMembers = candidates.map((c) => {
        const bInfo = bindingIndex?.get(c.name);
        const disp = bInfo ? summarizeWorldBindingDisplay(bInfo) : null;
        return {
            sim: c.sim,
            meta: buildWorldClusterMemberMeta(c.name, c.data, {
                inUse: Boolean(disp?.hasAnyLink),
                bindBadges: disp?.badges || [],
                bindSub: disp?.sub || '',
            }),
        };
    });
    candidateMembers.sort((a, b) => (
        Number(Boolean(b.meta.inUse)) - Number(Boolean(a.meta.inUse))
        || b.sim.score - a.sim.score
        || b.meta.name.localeCompare(a.meta.name, undefined, { numeric: true, sensitivity: 'base' })
    ));

    const cluster = {
        id: 'import_world_cluster',
        title: extractSeriesDisplayName(newName),
        reason: candidateMembers[0].sim.reason,
        members: [
            buildWorldClusterMemberMeta(newName, newBookData, { isIncoming: true, id: '__incoming__' }),
            ...candidateMembers.map(cm => cm.meta),
        ],
    };

    const res = await openWorldbookGroupMergeModal({ clusters: [cluster], isImport: true });
    if (res?.action === 'coexist') {
        resumeNativeFileInput(input, ['change']);
        return;
    }

    input.value = '';
    if (res?.handled) {
        cachedWorldScan = null;
        await hydrateAndReconcileWorldScan().catch(() => deleteScanSnapshot(WORLD_SNAPSHOT_KEY));
    }
}
