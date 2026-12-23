/**
 * 世界书管家 (Worldbook / Lorebook Manager)
 * - 自动预补全懒加载角色 (shallow === true)，杜绝误判正在使用的世界书
 * - 四维关联状态扫描：角色主书 + 角色附加书 (charLore) + 全局世界书 + 人设(Persona)/当前会话绑定书
 * - 孤立 vs 关联分栏防误触多选删除小弹窗
 * - 独立导入世界书拦截查重（支持名字不同但内部条目名/触发词高度重合识别），支持开关迁移与自建条目合并
 */

import {
    apiPost,
    escapeHtml,
    getSTContext,
    nextFrame,
    notify,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
} from '../core/context.js';
import { getSettings } from '../core/settings.js';
import {
    evaluateWorldbookSimilarity,
    getWorldbookEntriesList,
    getWorldbookEntrySignature,
    isSameResourceName,
    normalizeSkeletonName,
} from '../core/similarity.js';
import { createCheckItem, openModal, renderMultiDeleteView } from '../core/ui-modal.js';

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

let unshallowInFlight = null;

async function loadShallowCharacters({ batchSize = 25, onProgress } = {}) {
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const shallowIndices = [];
    for (let i = 0; i < characters.length; i++) {
        if (characters[i]?.shallow === true && characters[i]?.avatar) {
            shallowIndices.push(i);
        }
    }
    if (!shallowIndices.length) return characters;

    const step = Math.max(1, Math.floor(Number(batchSize)) || 25);
    let loaded = 0;
    for (let i = 0; i < shallowIndices.length; i += step) {
        const chunk = shallowIndices.slice(i, i + step);
        await Promise.all(chunk.map(async (cIdx) => {
            const avatar = characters[cIdx]?.avatar;
            if (!avatar) return;
            try {
                const full = await apiPost('/api/characters/get', { avatar_url: avatar }, { timeoutMs: 20000 });
                // 异步期间酒馆可能已重排/刷新角色列表：仅当该位置仍是同一张懒加载卡时才回填，防止错位覆盖
                const cur = characters[cIdx];
                if (full && typeof full === 'object'
                    && cur?.avatar === avatar && cur.shallow === true
                    && (!full.avatar || full.avatar === avatar)) {
                    characters[cIdx] = full;
                }
            } catch {
                // 静默容错单个异常角色
            } finally {
                loaded++;
            }
        }));
        onProgress?.(loaded, shallowIndices.length);
        await nextFrame();
    }
    return characters;
}

/**
 * 自动补全所有懒加载角色 (shallow === true) 的完整元数据，确保 extensions.world 不丢失
 * 并发调用时复用同一次补全任务，避免重复请求
 */
export async function ensureAllCharactersLoaded(options = {}) {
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

    if (!names.size && typeof document !== 'undefined') {
        document.querySelectorAll('#world_editor_select option, #world_info option').forEach((opt) => {
            // value 为空的是「--- 选择 ---」之类的占位项
            if (!opt.value) return;
            const val = opt.textContent?.trim();
            if (val && val !== 'None' && val !== '— None —') names.add(val);
        });
    }

    return [...names].filter(n => n && n !== 'undefined' && n !== 'null');
}

export async function fetchSingleWorldbookData(name) {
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
}

/**
 * 构建四维世界书关联索引（角色主书、角色附书、全局启用、用户人设/当前聊天绑定）
 */
export async function buildWorldbookBindingIndex({ preloadShallow = true } = {}) {
    if (preloadShallow) {
        await ensureAllCharactersLoaded();
    }

    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const allWorldNames = await fetchAllWorldbookNames();
    const wiMod = await getWorldInfoModule();
    const puMod = await safeImport(POWER_USER_MODULE);

    // 归一化匹配辅助（防止带 .json 后缀差异）
    const canonicalMap = new Map();
    for (const wn of allWorldNames) {
        canonicalMap.set(wn, wn);
        canonicalMap.set(wn.replace(/\.json$/i, ''), wn);
    }
    const resolveBookName = (raw) => {
        if (!raw || typeof raw !== 'string') return null;
        const t = raw.trim();
        if (!t) return null;
        return canonicalMap.get(t) || canonicalMap.get(t.replace(/\.json$/i, '')) || null;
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
function getEntryCarryKey(entry) {
    if (entry?.uid !== undefined && entry?.uid !== null && entry?.uid !== '') {
        return `uid:${entry.uid}`;
    }
    if (entry?.id !== undefined && entry?.id !== null && entry?.id !== '') {
        return `id:${entry.id}`;
    }
    const sig = getWorldbookEntrySignature(entry);
    return `sig:${sig.rawTitle}@@${sig.keys}@@${String(entry?.content || '').slice(0, 32)}`;
}

export function findModifiedMatchingWorldbookEntries(newBookData, oldBookData) {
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
    const curList = getWorldbookEntriesList(targetBook);
    let maxUid = curList.reduce((m, e) => Math.max(m, Number(e.uid) || 0), -1);
    if (!Array.isArray(targetBook.entries)) {
        for (const k of Object.keys(targetBook.entries)) {
            const n = Number(k);
            if (Number.isFinite(n)) maxUid = Math.max(maxUid, n);
        }
    }
    for (const src of entriesToAppend) {
        maxUid++;
        const copy = structuredClone(src);
        copy.uid = maxUid;
        if (Array.isArray(targetBook.entries)) {
            targetBook.entries.push(copy);
        } else {
            targetBook.entries[String(maxUid)] = copy;
        }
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
        const pickedOld = oldEntriesArr.filter(oe => carryEntryUids.has(getEntryCarryKey(oe)));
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
export async function relinkCharactersFromOldWorldToNew(oldWorldName, newWorldName) {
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

/**
 * 在容器内原地渲染世界书「孤立 vs 关联」分栏管理视图（支持总控台平滑切换）
 */
export async function renderWorldbookCleanupView(bodyEl, footerEl, { onClose } = {}) {
    const placeholder = document.createElement('div');
    placeholder.className = 'sts-view-stage sts-empty';
    placeholder.textContent = '正在扫描世界书关联状态…';
    bodyEl.replaceChildren(placeholder);
    footerEl.replaceChildren();

    let bindingIndex;
    try {
        bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: true });
    } catch (err) {
        console.error('[ST-Slimmer] 扫描世界书关联失败:', err);
        if (placeholder.isConnected) placeholder.textContent = `扫描世界书关联失败：${err?.message || err}`;
        return;
    }
    // 扫描期间用户已切换到其他视图或关闭弹窗：放弃渲染，防止覆盖新内容
    if (!placeholder.isConnected) return;

    const items = [];
    let orphanCount = 0;
    let linkedCount = 0;

    for (const [, info] of bindingIndex) {
        const isDefault = info.name === 'Default';
        const hasAnyLink = info.isGlobal || info.isChatBound || info.personas.length > 0 || info.mainChars.length > 0 || info.extraChars.length > 0;
        if (hasAnyLink) linkedCount++;
        else orphanCount++;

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

        items.push({
            id: info.name,
            name: info.name,
            sub: subParts.join(' ｜ ') || '未关联角色、人设或全局',
            badges,
            inUse: hasAnyLink,
            systemLocked: isDefault,
            filterGroup: (info.isGlobal || info.personas.length) ? 'global' : (hasAnyLink ? 'linked' : 'orphan'),
        });
    }

    items.sort((a, b) => Number(a.inUse) - Number(b.inUse) || a.name.localeCompare(b.name));
    const countGroup = (g) => items.filter(i => i.filterGroup === g).length;

    // 0ms 按去版本号骨架名识别馆内已共存的同源多版本世界书组（不发额外请求，点击合并时才拉取对应书内容）
    const bySkeleton = new Map();
    for (const it of items) {
        if (it.systemLocked) continue;
        const sk = normalizeSkeletonName(it.name);
        if (!sk || sk.length < 2) continue;
        if (!bySkeleton.has(sk)) bySkeleton.set(sk, []);
        bySkeleton.get(sk).push(it.name);
    }
    const sameSeriesPairs = [];
    for (const [, names] of bySkeleton) {
        if (names.length < 2) continue;
        const sorted = [...names].sort((a, b) => a.localeCompare(b));
        for (let i = 0; i < sorted.length - 1; i++) {
            sameSeriesPairs.push({ oldName: sorted[i], newName: sorted[sorted.length - 1] });
        }
    }

    let extraHeaderActions = null;
    if (sameSeriesPairs.length > 0) {
        extraHeaderActions = document.createElement('div');
        extraHeaderActions.className = 'sts-row';
        extraHeaderActions.style.cssText = 'justify-content:space-between;margin-bottom:8px;';
        const tipSpan = document.createElement('span');
        tipSpan.className = 'sts-hint';
        tipSpan.textContent = `检测到 ${sameSeriesPairs.length} 组同名/多版本世界书`;
        const mergeBtn = document.createElement('button');
        mergeBtn.type = 'button';
        mergeBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        mergeBtn.innerHTML = `<i class="fa-solid fa-layer-group"></i><span>合并同源世界书 (${sameSeriesPairs.length})</span>`;
        mergeBtn.onclick = safeAsync(async () => {
            mergeBtn.disabled = true;
            try {
                const uniqueNames = [...new Set(sameSeriesPairs.flatMap(p => [p.newName, p.oldName]))];
                const bookCache = new Map();
                let cursor = 0;
                const worker = async () => {
                    while (cursor < uniqueNames.length) {
                        const bName = uniqueNames[cursor++];
                        bookCache.set(bName, await fetchSingleWorldbookData(bName));
                    }
                };
                await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, uniqueNames.length) }, worker));

                const loadedPairs = sameSeriesPairs.map((p) => {
                    const newData = bookCache.get(p.newName);
                    const oldData = bookCache.get(p.oldName);
                    const sim = evaluateWorldbookSimilarity(newData, p.newName, oldData, p.oldName);
                    return { newName: p.newName, newBookData: newData, name: p.oldName, data: oldData, sim };
                });
                const decision = await openWorldbookSimilarityModal({
                    newName: loadedPairs[0].newName,
                    newBookData: loadedPairs[0].newBookData,
                    candidates: loadedPairs,
                    isImport: false,
                });
                if (decision.action === 'coexist') return;
                await applyWorldbookMergeDecision(decision, { isImport: false });
                await renderWorldbookCleanupView(bodyEl, footerEl, { onClose });
            } finally {
                mergeBtn.disabled = false;
            }
        }, '同源世界书合并失败');
        extraHeaderActions.append(tipSpan, mergeBtn);
    }

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 本：<strong>${orphanCount}</strong> 本未绑定，<strong>${linkedCount}</strong> 本使用中（已锁定）。`,
        extraHeaderActions,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'orphan', label: `未绑定 (${countGroup('orphan')})` },
            { value: 'linked', label: `角色绑定 (${countGroup('linked')})` },
            { value: 'global', label: `全局/人设 (${countGroup('global')})` },
        ],
        items,
        onClose,
        onReload: () => renderWorldbookCleanupView(bodyEl, footerEl, { onClose }),
        onDelete: async (selectedNames) => {
            let okCount = 0;
            for (const name of selectedNames) {
                try {
                    await deleteWorldbookByName(name);
                    okCount++;
                } catch (err) {
                    console.error(`[ST-Slimmer] 删除世界书 ${name} 失败:`, err);
                }
            }
            await refreshWorldInfoList();
            const failCount = selectedNames.length - okCount;
            if (failCount > 0) notify('warning', `已清理 ${okCount} 本世界书，${failCount} 本删除失败（详见控制台）`);
            else notify('success', `已清理 ${okCount} 本世界书`);
        },
    });
}

export async function openWorldbookCleanupModal() {
    const { body, footer, close } = openModal({ id: 'sts-modal-worldbooks', title: '<i class="fa-solid fa-book-atlas"></i><span>世界书管理</span>', size: 'wide' });
    await renderWorldbookCleanupView(body, footer, { onClose: close });
}

/**
 * 同源世界书双向覆盖合并弹窗（导入拦截与面板同源组共用）
 */
function openWorldbookSimilarityModal({ newName, newBookData, candidates, isImport = true }) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        let chosenIdx = 0;
        let swapped = false;
        let direction = 'new_base'; // 'new_base' | 'old_base'
        let inheritSwitch = true;
        let relinkChars = true;
        const carrySet = new Set();
        const keepOldContentKeys = new Set();
        const carryNewSet = new Set();
        let newSetSeeded = false;
        const resetSelections = () => {
            carrySet.clear();
            keepOldContentKeys.clear();
            carryNewSet.clear();
            newSetSeeded = false;
        };

        const { body, footer, close } = openModal({
            id: 'sts-modal-worldbook-merge',
            title: '<i class="fa-solid fa-layer-group"></i><span>同源世界书合并</span>',
            size: 'wide',
            onClose: () => finish({ action: 'coexist' }),
        });

        const renderContent = () => {
            body.replaceChildren();
            footer.replaceChildren();

            const cand = candidates[chosenIdx] || candidates[0];
            const rawNewName = cand.newName || newName;
            const rawNewData = cand.newBookData || newBookData;
            const effNewName = swapped ? cand.name : rawNewName;
            const effNewData = swapped ? cand.data : rawNewData;
            const effOldName = swapped ? rawNewName : cand.name;
            const effOldData = swapped ? rawNewData : cand.data;

            const uniqueOldEntries = findUniqueOldWorldbookEntries(effNewData, effOldData);
            const uniqueNewEntries = findUniqueOldWorldbookEntries(effOldData, effNewData);
            const modifiedEntries = findModifiedMatchingWorldbookEntries(effNewData, effOldData);
            if (!newSetSeeded) {
                newSetSeeded = true;
                for (const ne of uniqueNewEntries) carryNewSet.add(getEntryCarryKey(ne));
            }

            const pickCard = document.createElement('div');
            pickCard.className = 'sts-card';
            if (candidates.length > 1 || isImport) {
                const sel = document.createElement('select');
                sel.className = 'sts-select';
                sel.style.cssText = 'width:100%;margin-bottom:6px;';
                candidates.forEach((c, idx) => {
                    const o = document.createElement('option');
                    o.value = String(idx);
                    const label = c.newName ? `${c.newName} ⇄ ${c.name}` : c.name;
                    o.textContent = `${label}（${c.sim.reason}）`;
                    if (idx === chosenIdx) o.selected = true;
                    sel.appendChild(o);
                });
                sel.onchange = () => {
                    chosenIdx = Number(sel.value) || 0;
                    swapped = false;
                    resetSelections();
                    renderContent();
                };
                pickCard.appendChild(sel);
            }

            const roleRow = document.createElement('div');
            roleRow.className = 'sts-row';
            roleRow.style.justifyContent = 'space-between';
            roleRow.innerHTML = `
                <div style="font-size:13px;">
                    <strong>新书</strong>：${escapeHtml(effNewName)} &nbsp;｜&nbsp;
                    <strong>旧书</strong>：${escapeHtml(effOldName)}
                </div>
            `;
            if (!isImport) {
                const swapBtn = document.createElement('button');
                swapBtn.type = 'button';
                swapBtn.className = 'sts-btn sts-btn-sm';
                swapBtn.textContent = '⇄ 互换新旧';
                swapBtn.onclick = () => { swapped = !swapped; resetSelections(); renderContent(); };
                roleRow.appendChild(swapBtn);
            }
            pickCard.appendChild(roleRow);
            body.appendChild(pickCard);

            const dirTabs = document.createElement('div');
            dirTabs.className = 'sts-tabs';
            for (const [val, label] of [
                ['new_base', '以新为主（删旧）'],
                ['old_base', '以旧为主（删新）'],
            ]) {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = `sts-tab ${direction === val ? 'active' : ''}`;
                b.textContent = label;
                b.onclick = () => { direction = val; renderContent(); };
                dirTabs.appendChild(b);
            }
            body.appendChild(dirTabs);

            const optCard = document.createElement('div');
            optCard.className = 'sts-card';

            if (direction === 'new_base') {
                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                optCard.appendChild(checkGrid);

                const switchRow = createCheckItem('继承旧条目开关与常驻', inheritSwitch);
                switchRow.cb.onchange = () => { inheritSwitch = switchRow.cb.checked; };
                checkGrid.appendChild(switchRow.lbl);

                const relinkRow = createCheckItem('角色/人设改绑新书', relinkChars);
                relinkRow.cb.onchange = () => { relinkChars = relinkRow.cb.checked; };
                checkGrid.appendChild(relinkRow.lbl);

                if (uniqueOldEntries.length > 0) {
                    const uTitle = document.createElement('div');
                    uTitle.className = 'sts-section-title';
                    uTitle.style.marginTop = '8px';
                    uTitle.textContent = `旧书独有条目 (${uniqueOldEntries.length})`;
                    optCard.appendChild(uTitle);

                    const uList = document.createElement('div');
                    uList.className = 'sts-list';
                    uList.style.maxHeight = '145px';
                    for (const ue of uniqueOldEntries) {
                        const idKey = getEntryCarryKey(ue);
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = carrySet.has(idKey);
                        cb.onchange = () => {
                            if (cb.checked) carrySet.add(idKey);
                            else carrySet.delete(idKey);
                        };
                        const keys = Array.isArray(ue.key) ? ue.key : (Array.isArray(ue.keys) ? ue.keys : []);
                        const m = document.createElement('div');
                        m.className = 'sts-list-main';
                        m.innerHTML = `<div class="sts-list-title">${escapeHtml(ue.comment || '(无标题)')}</div><div class="sts-list-sub">触发词：${escapeHtml(keys.join(', ') || '无')}</div>`;
                        r.append(cb, m);
                        uList.appendChild(r);
                    }
                    optCard.appendChild(uList);
                }

                if (modifiedEntries.length > 0) {
                    const modFold = document.createElement('details');
                    modFold.style.marginTop = '8px';
                    modFold.innerHTML = `<summary class="sts-hint">正文差异（${modifiedEntries.length} 条，勾选保留旧版）</summary>`;
                    const mList = document.createElement('div');
                    mList.className = 'sts-list';
                    mList.style.cssText = 'margin-top:6px;max-height:140px;';
                    for (const m of modifiedEntries) {
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = keepOldContentKeys.has(m.key);
                        cb.onchange = () => {
                            if (cb.checked) keepOldContentKeys.add(m.key);
                            else keepOldContentKeys.delete(m.key);
                        };
                        const main = document.createElement('div');
                        main.className = 'sts-list-main';
                        main.innerHTML = `<div class="sts-list-title">${escapeHtml(m.oldEntry.comment || m.key)}</div>`;
                        r.append(cb, main);
                        mList.appendChild(r);
                    }
                    modFold.appendChild(mList);
                    optCard.appendChild(modFold);
                }
            } else {
                const hint = document.createElement('div');
                hint.className = 'sts-hint';
                hint.textContent = '保留旧书全部条目与绑定，仅并入勾选新增项。';
                optCard.appendChild(hint);

                if (uniqueNewEntries.length > 0) {
                    const nTitle = document.createElement('div');
                    nTitle.className = 'sts-section-title';
                    nTitle.style.marginTop = '8px';
                    nTitle.textContent = `新书新增条目 (${uniqueNewEntries.length})`;
                    optCard.appendChild(nTitle);

                    const nList = document.createElement('div');
                    nList.className = 'sts-list';
                    nList.style.maxHeight = '160px';
                    for (const ne of uniqueNewEntries) {
                        const idKey = getEntryCarryKey(ne);
                        const r = document.createElement('label');
                        r.className = 'sts-list-item';
                        r.style.cursor = 'pointer';
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = carryNewSet.has(idKey);
                        cb.onchange = () => {
                            if (cb.checked) carryNewSet.add(idKey);
                            else carryNewSet.delete(idKey);
                        };
                        const keys = Array.isArray(ne.key) ? ne.key : (Array.isArray(ne.keys) ? ne.keys : []);
                        const m = document.createElement('div');
                        m.className = 'sts-list-main';
                        m.innerHTML = `<div class="sts-list-title">${escapeHtml(ne.comment || '(无标题)')}</div><div class="sts-list-sub">触发词：${escapeHtml(keys.join(', ') || '无')}</div>`;
                        r.append(cb, m);
                        nList.appendChild(r);
                    }
                    optCard.appendChild(nList);
                } else {
                    const noNew = document.createElement('div');
                    noNew.className = 'sts-hint';
                    noNew.style.marginTop = '6px';
                    noNew.textContent = '无新增条目，将直接保留旧书并删新。';
                    optCard.appendChild(noNew);
                }
            }

            body.appendChild(optCard);

            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const coexistBtn = document.createElement('button');
            coexistBtn.type = 'button';
            coexistBtn.className = 'sts-btn';
            coexistBtn.textContent = isImport ? '共存导入' : '取消';
            coexistBtn.onclick = () => { finish({ action: 'coexist' }); close(); };
            actions.appendChild(coexistBtn);

            if (direction === 'new_base') {
                const replaceOnlyBtn = document.createElement('button');
                replaceOnlyBtn.type = 'button';
                replaceOnlyBtn.className = 'sts-btn sts-btn-danger';
                replaceOnlyBtn.textContent = '纯新书删旧';
                replaceOnlyBtn.onclick = () => {
                    finish({
                        action: 'replace',
                        direction: 'new_base',
                        newName: effNewName,
                        newBookData: effNewData,
                        oldName: effOldName,
                        oldData: effOldData,
                        inheritSwitchState: false,
                        carryEntryUids: new Set(),
                        keepOldContentKeys: new Set(),
                        relinkChars,
                    });
                    close();
                };
                actions.appendChild(replaceOnlyBtn);
            }

            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-primary';
            mergeBtn.textContent = direction === 'new_base' ? '合并至新书并删旧' : '并入旧书并删新';
            mergeBtn.onclick = () => {
                finish({
                    action: 'merge_and_delete',
                    direction,
                    newName: effNewName,
                    newBookData: effNewData,
                    oldName: effOldName,
                    oldData: effOldData,
                    inheritSwitchState: inheritSwitch,
                    carryEntryUids: carrySet,
                    keepOldContentKeys,
                    carryNewEntryUids: carryNewSet,
                    relinkChars,
                });
                close();
            };

            actions.appendChild(mergeBtn);
            footer.appendChild(actions);
        };

        renderContent();
    });
}

async function applyWorldbookMergeDecision(decision, { isImport = true } = {}) {
    const isOldBase = decision.direction === 'old_base';
    const targetSaveName = isOldBase ? decision.oldName : decision.newName;
    const redundantDeleteName = isOldBase ? decision.newName : decision.oldName;

    const finalBookData = decision.action === 'merge_and_delete'
        ? mergeWorldbookData(decision.newBookData, decision.oldData, {
            direction: decision.direction || 'new_base',
            inheritSwitchState: decision.inheritSwitchState,
            carryEntryUids: decision.carryEntryUids,
            keepOldContentKeys: decision.keepOldContentKeys,
            carryNewEntryUids: decision.carryNewEntryUids,
        })
        : decision.newBookData;

    const sameFile = isSameResourceName(redundantDeleteName, targetSaveName);
    await saveWorldbookData(targetSaveName, finalBookData);

    const shouldDeleteRedundant = !sameFile && !(isImport && isOldBase);
    if (shouldDeleteRedundant) {
        if (decision.relinkChars) {
            await relinkCharactersFromOldWorldToNew(redundantDeleteName, targetSaveName);
        }
        await deleteWorldbookByName(redundantDeleteName);
    }
    await refreshWorldInfoList();
    notify('success', `已更新世界书「${targetSaveName}」${shouldDeleteRedundant ? `并清理「${redundantDeleteName}」` : ''}`);
}

/**
 * 解析待导入文件并与现有世界书逐一比对，返回 null 表示不需要拦截
 */
async function scanWorldImportCandidates(file, settings) {
    let newBookData;
    try {
        newBookData = JSON.parse(await file.text());
    } catch {
        return null; // 非标准 JSON 直接放行给原生处理报错
    }
    // 仅处理酒馆原生格式（entries 为以 uid 为键的对象）；NovelAI / Agnai 等数组格式需原生导入流程转换，不能直接写盘
    const entries = newBookData?.entries;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;

    // 与酒馆原生导入保持一致：去掉最后一个扩展名作为世界书名
    const newName = file.name.replace(/\.[^.]+$/, '').trim();
    if (!newName) return null;

    const existingNames = (await fetchAllWorldbookNames()).filter(n => n !== 'Default');
    const threshold = Number(settings.similarityThreshold) || 0.55;
    const candidates = [];

    let cursor = 0;
    const worker = async () => {
        while (cursor < existingNames.length) {
            const oldName = existingNames[cursor++];
            try {
                const oldData = await fetchSingleWorldbookData(oldName);
                const sim = evaluateWorldbookSimilarity(newBookData, newName, oldData, oldName);
                if (sim.isExactName || sim.score >= threshold) {
                    candidates.push({ name: oldName, data: oldData, sim });
                }
            } catch {}
        }
    };
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, existingNames.length) }, worker));

    candidates.sort((a, b) => b.sim.score - a.sim.score || a.name.localeCompare(b.name));
    return { newName, newBookData, candidates };
}

export async function processWorldImport(input, file) {
    const settings = getSettings();
    let plan = null;
    try {
        plan = await scanWorldImportCandidates(file, settings);
    } catch (err) {
        // 查重环节出错时绝不吞掉用户的导入，直接交还原生流程
        console.warn('[ST-Slimmer] 世界书导入查重失败，已放行原生导入:', err);
    }
    if (!plan || !plan.candidates.length) {
        resumeNativeFileInput(input);
        return;
    }

    const { newName, newBookData, candidates } = plan;
    const decision = await openWorldbookSimilarityModal({ newName, newBookData, candidates, isImport: true });

    if (decision.action === 'coexist') {
        resumeNativeFileInput(input);
        return;
    }

    input.value = '';
    await applyWorldbookMergeDecision(decision, { isImport: true });
}
