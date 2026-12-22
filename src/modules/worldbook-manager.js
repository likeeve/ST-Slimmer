/**
 * 世界书管家 (Worldbook / Lorebook Manager)
 * - 自动预补全懒加载角色 (shallow === true)，杜绝误判正在使用的世界书
 * - 四维关联状态扫描：角色主书 + 角色附加书 (charLore) + 全局世界书 + 人设(Persona)/当前会话绑定书
 * - 孤立 vs 关联分栏防误触多选删除小弹窗
 * - 独立导入世界书拦截查重（支持名字不同但内部条目名/触发词高度重合识别），支持开关迁移与自建条目合并
 */

import {
    apiPost,
    bindFileInputInterceptor,
    escapeHtml,
    getSTContext,
    nextFrame,
    notify,
    resumeNativeFileInput,
    safeImport,
} from '../core/context.js';
import { getSettings } from '../core/settings.js';
import {
    evaluateWorldbookSimilarity,
    getWorldbookEntriesList,
    getWorldbookEntrySignature,
    isSameResourceName,
} from '../core/similarity.js';
import { createCheckboxRow, openModal, renderMultiDeleteView } from '../core/ui-modal.js';

const WORLD_INFO_MODULE = '../../../../../world-info.js';
const POWER_USER_MODULE = '../../../../../power-user.js';

/** 酒馆世界书导入 file input 的 id */
const WORLD_IMPORT_INPUT_IDS = new Set(['world_import_file']);
/** 仅拦截酒馆原生 JSON 世界书；PNG 内嵌书等交由原生流程处理 */
const WORLD_IMPORT_EXT_RE = /\.(json|lorebook|world)$/i;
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
    return String(entry?.uid ?? entry?.comment ?? '');
}

/**
 * 将旧世界书的条目开关状态 (disable / constant) 及旧书独有条目合并进新世界书数据
 */
export function mergeWorldbookData(newBookData, oldBookData, {
    inheritSwitchState = true,
    carryEntryUids = new Set(),
} = {}) {
    const clonedNew = structuredClone(newBookData || { entries: {} });
    if (!clonedNew.entries || typeof clonedNew.entries !== 'object') clonedNew.entries = {};
    const newEntriesArr = getWorldbookEntriesList(clonedNew);
    const oldEntriesArr = getWorldbookEntriesList(oldBookData);

    if (inheritSwitchState && oldEntriesArr.length) {
        const oldLookup = buildEntryLookup(oldEntriesArr);
        for (const ne of newEntriesArr) {
            const matchedOld = findInEntryLookup(oldLookup, ne);
            if (matchedOld) {
                if (typeof matchedOld.disable === 'boolean') ne.disable = matchedOld.disable;
                if (typeof matchedOld.constant === 'boolean') ne.constant = matchedOld.constant;
            }
        }
    }

    // 找出勾选要迁移的旧书独有条目并追加
    if (carryEntryUids && carryEntryUids.size > 0) {
        let maxUid = newEntriesArr.reduce((m, e) => Math.max(m, Number(e.uid) || 0), -1);
        if (!Array.isArray(clonedNew.entries)) {
            // 防止 entries 的键与 uid 不一致时新 uid 撞上已有键
            for (const k of Object.keys(clonedNew.entries)) {
                const n = Number(k);
                if (Number.isFinite(n)) maxUid = Math.max(maxUid, n);
            }
        }

        for (const oe of oldEntriesArr) {
            if (!carryEntryUids.has(getEntryCarryKey(oe))) continue;
            maxUid++;
            const copy = structuredClone(oe);
            copy.uid = maxUid;
            if (Array.isArray(clonedNew.entries)) {
                clonedNew.entries.push(copy);
            } else {
                clonedNew.entries[String(maxUid)] = copy;
            }
        }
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
    if (!oldWorldName || !newWorldName || oldWorldName === newWorldName) return 0;
    // 懒加载角色缺少 extensions.world，必须先补全，否则会漏改绑
    await ensureAllCharactersLoaded();
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const currentChar = ctx?.characterId != null ? characters[ctx.characterId] : null;
    let updatedCount = 0;

    for (const char of characters) {
        const curWorld = char?.data?.extensions?.world || char?.extensions?.world;
        if (curWorld !== oldWorldName || !char?.avatar) continue;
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
        if (!Array.isArray(entry?.extraBooks) || !entry.extraBooks.includes(oldWorldName)) continue;
        entry.extraBooks = [...new Set(entry.extraBooks.map(b => (b === oldWorldName ? newWorldName : b)))];
        settingsChanged = true;
        updatedCount++;
    }

    // 3. 全局启用世界书 (selected_world_info) 无缝改绑
    const globalList = wiMod?.selected_world_info;
    if (Array.isArray(globalList) && globalList.includes(oldWorldName)) {
        const nextGlobal = [...new Set(globalList.map(b => (b === oldWorldName ? newWorldName : b)))];
        globalList.splice(0, globalList.length, ...nextGlobal);
        settingsChanged = true;
        updatedCount++;
    }

    // 4. 人设 (Persona) 绑定世界书无缝改绑
    const puMod = await safeImport(POWER_USER_MODULE);
    const powerUser = puMod?.power_user || ctx?.powerUserSettings;
    if (powerUser && typeof powerUser === 'object') {
        if (powerUser.persona_description_lorebook === oldWorldName) {
            powerUser.persona_description_lorebook = newWorldName;
            settingsChanged = true;
            updatedCount++;
        }
        if (powerUser.persona_descriptions && typeof powerUser.persona_descriptions === 'object') {
            for (const desc of Object.values(powerUser.persona_descriptions)) {
                if (desc && typeof desc === 'object' && desc.lorebook === oldWorldName) {
                    desc.lorebook = newWorldName;
                    settingsChanged = true;
                    updatedCount++;
                }
            }
        }
    }

    // 5. 当前打开会话绑定世界书无缝改绑
    if (ctx?.chatMetadata && ctx.chatMetadata.world_info === oldWorldName) {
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
        if (info.isGlobal) badges.push({ text: '🌐 全局', type: 'em' });
        if (info.personas.length) badges.push({ text: `👤 人设(${info.personas.length})`, type: 'em' });
        if (info.isChatBound) badges.push({ text: '💬 当前会话', type: 'good' });
        if (info.mainChars.length) badges.push({ text: `📘 主书(${info.mainChars.length})`, type: 'good' });
        if (info.extraChars.length) badges.push({ text: `📙 附书(${info.extraChars.length})`, type: 'warn' });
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

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 本世界书：<strong>${orphanCount}</strong> 本闲置未绑定，<strong>${linkedCount}</strong> 本使用中（默认加锁保护）。`,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'orphan', label: `🗑️ 未绑定 (${countGroup('orphan')})` },
            { value: 'linked', label: `🔗 角色绑定 (${countGroup('linked')})` },
            { value: 'global', label: `🌐 全局/人设 (${countGroup('global')})` },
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
    const { body, footer, close } = openModal({ title: '🌍 世界书管理', size: 'wide' });
    await renderWorldbookCleanupView(body, footer, { onClose: close });
}

/**
 * 弹窗询问如何处置相似旧世界书（覆盖删旧 / 合并开关与自建条目后删旧 / 共存保留）
 */
function openWorldbookSimilarityModal({ newName, newBookData, candidates }) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            resolve(res);
        };

        let chosenOld = candidates[0];
        // 切换候选旧书重绘时保留用户已调整的选项
        let inheritSwitch = true;
        let relinkChars = true;
        const { body, footer, close } = openModal({
            title: '🌍 发现相似 / 重复世界书',
            size: 'wide',
            onClose: () => finish({ action: 'coexist' }),
        });

        const renderContent = () => {
            body.replaceChildren();
            const uniqueOldEntries = findUniqueOldWorldbookEntries(newBookData, chosenOld.data);

            const intro = document.createElement('div');
            intro.className = 'sts-alert sts-alert-warn';
            intro.innerHTML = `正在导入世界书 <strong>${escapeHtml(newName)}</strong>，检测到现有世界书中存在高度相似项（即使命名不同，内部条目也高度重合）：`;
            body.appendChild(intro);

            const pickCard = document.createElement('div');
            pickCard.className = 'sts-card';
            const pickTitle = document.createElement('div');
            pickTitle.className = 'sts-section-title';
            pickTitle.textContent = '匹配到的现有旧世界书';
            const sel = document.createElement('select');
            sel.className = 'sts-select';
            sel.style.width = '100%';
            candidates.forEach((cand, idx) => {
                const o = document.createElement('option');
                o.value = String(idx);
                o.textContent = `${cand.name} —— ${cand.sim.reason}`;
                if (cand === chosenOld) o.selected = true;
                sel.appendChild(o);
            });
            sel.onchange = () => {
                chosenOld = candidates[Number(sel.value)] || candidates[0];
                renderContent();
            };
            pickCard.append(pickTitle, sel);
            body.appendChild(pickCard);

            const optCard = document.createElement('div');
            optCard.className = 'sts-card';
            const optTitle = document.createElement('div');
            optTitle.className = 'sts-section-title';
            optTitle.textContent = '迁移与清理选项（选择「合并并删旧」时生效）';
            optCard.appendChild(optTitle);

            const switchRow = createCheckboxRow('将旧世界书的条目启用/关闭开关状态与常驻状态覆盖继承到新世界书', inheritSwitch);
            switchRow.cb.onchange = () => { inheritSwitch = switchRow.cb.checked; };
            optCard.appendChild(switchRow.lbl);

            const relinkRow = createCheckboxRow('自动将原来绑定旧世界书的角色卡（主书/附加书）无缝改绑到这本新世界书', relinkChars);
            relinkRow.cb.onchange = () => { relinkChars = relinkRow.cb.checked; };
            optCard.appendChild(relinkRow.lbl);

            const carrySet = new Set();
            if (uniqueOldEntries.length > 0) {
                const uTitle = document.createElement('div');
                uTitle.className = 'sts-section-title';
                uTitle.style.marginTop = '10px';
                uTitle.textContent = `检测到旧世界书中有 ${uniqueOldEntries.length} 个新书没有的独有条目（勾选可一并迁移至新书）：`;
                optCard.appendChild(uTitle);

                const uList = document.createElement('div');
                uList.className = 'sts-list';
                uList.style.maxHeight = '160px';
                for (const ue of uniqueOldEntries) {
                    const idKey = getEntryCarryKey(ue);
                    const r = document.createElement('label');
                    r.className = 'sts-list-item';
                    r.style.cursor = 'pointer';
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.onchange = () => {
                        if (cb.checked) carrySet.add(idKey);
                        else carrySet.delete(idKey);
                    };
                    const keys = Array.isArray(ue.key) ? ue.key : (Array.isArray(ue.keys) ? ue.keys : []);
                    const m = document.createElement('div');
                    m.className = 'sts-list-main';
                    m.innerHTML = `<div class="sts-list-title">${escapeHtml(ue.comment || '(无标题条目)')}</div><div class="sts-list-sub">触发词：${escapeHtml(keys.join(', ') || '无')}</div>`;
                    r.append(cb, m);
                    uList.appendChild(r);
                }
                optCard.appendChild(uList);
            }

            body.appendChild(optCard);

            footer.replaceChildren();
            const actions = document.createElement('div');
            actions.className = 'sts-footer-actions';

            const coexistBtn = document.createElement('button');
            coexistBtn.type = 'button';
            coexistBtn.className = 'sts-btn';
            coexistBtn.textContent = '保留两者（直接共存导入）';
            coexistBtn.onclick = () => { finish({ action: 'coexist' }); close(); };

            const replaceOnlyBtn = document.createElement('button');
            replaceOnlyBtn.type = 'button';
            replaceOnlyBtn.className = 'sts-btn sts-btn-danger';
            replaceOnlyBtn.textContent = '直接导入新书并删掉旧书';
            replaceOnlyBtn.onclick = () => {
                finish({
                    action: 'replace',
                    oldName: chosenOld.name,
                    oldData: chosenOld.data,
                    inheritSwitchState: false,
                    carryEntryUids: new Set(),
                    relinkChars,
                });
                close();
            };

            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'sts-btn sts-btn-primary';
            mergeBtn.textContent = '✨ 迁移开关/勾选条目并删旧书';
            mergeBtn.onclick = () => {
                finish({
                    action: 'merge_and_delete',
                    oldName: chosenOld.name,
                    oldData: chosenOld.data,
                    inheritSwitchState: inheritSwitch,
                    carryEntryUids: carrySet,
                    relinkChars,
                });
                close();
            };

            actions.append(coexistBtn, replaceOnlyBtn, mergeBtn);
            footer.appendChild(actions);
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

async function processWorldImport(input, file) {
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
    const decision = await openWorldbookSimilarityModal({ newName, newBookData, candidates });

    if (decision.action === 'coexist') {
        resumeNativeFileInput(input);
        return;
    }

    const finalBookData = decision.action === 'merge_and_delete'
        ? mergeWorldbookData(newBookData, decision.oldData, {
            inheritSwitchState: decision.inheritSwitchState,
            carryEntryUids: decision.carryEntryUids,
        })
        : newBookData;

    // 仅大小写不同的名字在 Windows/macOS 上是同一个文件：此时不能再删「旧书」，否则会把刚写入的新书删掉
    const sameFile = isSameResourceName(decision.oldName, newName);
    input.value = '';
    await saveWorldbookData(newName, finalBookData);
    if (sameFile) {
        notify('success', `已覆盖导入世界书「${newName}」`);
        return;
    }
    if (decision.relinkChars) {
        await relinkCharactersFromOldWorldToNew(decision.oldName, newName);
    }
    await deleteWorldbookByName(decision.oldName);
    await refreshWorldInfoList();
    notify('success', `已导入世界书「${newName}」并清理旧版「${decision.oldName}」`);
}

let worldInterceptorBound = false;

/**
 * 挂载独立导入世界书静默查重拦截器
 * 未开启或未检测到相似项时 100% 放行原生导入，绝不阻塞
 */
export function initWorldbookImportInterceptor() {
    if (typeof document === 'undefined' || worldInterceptorBound) return;
    worldInterceptorBound = true;

    bindFileInputInterceptor({
        inputIds: WORLD_IMPORT_INPUT_IDS,
        extRegex: WORLD_IMPORT_EXT_RE,
        isEnabled: () => Boolean(getSettings().interceptWorldImport),
        onFile: processWorldImport,
        errorLabel: '世界书导入查重处理异常',
    });
}
