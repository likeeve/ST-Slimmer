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
    escapeHtml,
    getSTContext,
    notify,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
    sanitizeFileName,
} from '../core/context.js';
import { normalizeCharacterCardObject, parseCharacterFile } from '../core/png-parser.js';
import { getSettings } from '../core/settings.js';
import { normalizeSkeletonName } from '../core/similarity.js';
import { createCheckboxRow, createCheckItem, openModal, renderMultiDeleteView } from '../core/ui-modal.js';
import {
    buildWorldbookBindingIndex,
    deleteWorldbookByName,
    ensureAllCharactersLoaded,
    fetchAllWorldbookNames,
    fetchSingleWorldbookData,
    findUniqueOldWorldbookEntries,
    mergeWorldbookData,
    saveWorldbookData,
} from './worldbook-manager.js';

const WORLD_INFO_MODULE = '../../../../../world-info.js';
const SCRIPT_MODULE = '../../../../../../script.js';

let batchDeletingInProgress = false;

const getCharWorldName = (c) => c?.data?.extensions?.world || c?.extensions?.world || c?.world || '';
// 旧版卡可能把 fav 存成字符串 "true"/"false"
const isFavValue = (v) => v === true || v === 'true';
const isCharFav = (c) => isFavValue(c?.fav) || isFavValue(c?.data?.extensions?.fav);

/**
 * 计算某本世界书在排除「待删角色」后是否仍被共用（全局 / 人设 / 其他存活角色）
 */
function describeBookSharing(info, deletingAvatars) {
    const survivingChars = [...info.mainChars, ...info.extraChars].filter(c => !deletingAvatars.has(c.avatar));
    const sharedReasons = [];
    if (info.isGlobal) sharedReasons.push('全局启用中');
    if (info.personas.length) sharedReasons.push(`人设(${info.personas.join(',')})使用中`);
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
 * 分析一批待删角色所关联的世界书：区分「该批角色独占（推荐删）」与「仍被其他存活角色或全局共用（谨慎删）」
 */
export async function analyzeLorebooksForDeletingCharacters(deletingAvatars) {
    const deletingSet = new Set(deletingAvatars);
    const bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: true });
    const candidateBooks = [];

    for (const [, info] of bindingIndex) {
        if (info.name === 'Default') continue;
        const linkedToDeleting = [...info.mainChars, ...info.extraChars].filter(c => deletingSet.has(c.avatar));
        if (!linkedToDeleting.length) continue;

        candidateBooks.push({
            name: info.name,
            ...describeBookSharing(info, deletingSet),
            ownerNames: [...new Set(linkedToDeleting.map(c => c.name))],
        });
    }

    return candidateBooks;
}

/**
 * 弹窗询问用户是否连带删除绑定世界书
 */
export async function promptDeleteLinkedWorldbooks(candidateBooks, titlePrefix = '删除角色绑定世界书') {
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

        const tip = document.createElement('div');
        tip.className = 'sts-alert';
        tip.innerHTML = '已删角色绑定了以下世界书。<strong>独占</strong>的已默认勾选，共用的默认不勾选。';
        body.appendChild(tip);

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
            let count = 0;
            const failed = [];
            for (const name of picked) {
                try {
                    await deleteWorldbookByName(name);
                    count++;
                } catch (err) {
                    console.warn(`[ST-Slimmer] 删除世界书 ${name} 失败:`, err);
                    failed.push(name);
                }
            }
            if (count > 0) {
                // 同步刷新酒馆世界书下拉列表，避免残留已删除书名
                const wiMod = await safeImport(WORLD_INFO_MODULE);
                if (typeof wiMod?.updateWorldInfoList === 'function') {
                    try { await wiMod.updateWorldInfoList(); } catch {}
                }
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

/**
 * 原地渲染角色卡多选删除视图（支持总控台平滑切换）
 */
export async function renderCharacterCleanupView(bodyEl, footerEl, { onClose } = {}) {
    bodyEl.innerHTML = `<div class="sts-view-stage"><div class="sts-empty">正在加载角色与绑定世界书数据…</div></div>`;
    footerEl.replaceChildren();

    const characters = await ensureAllCharactersLoaded();
    if (!bodyEl.isConnected) return;
    const ctx = getSTContext();
    const activeAvatar = ctx?.characters?.[ctx?.characterId]?.avatar || '';

    const items = characters.filter(c => c?.avatar).map((c) => {
        const worldName = getCharWorldName(c);
        const fav = isCharFav(c);
        const badges = [];
        if (c.avatar === activeAvatar) badges.push({ text: '当前打开', type: 'em' });
        if (fav) badges.push({ text: '收藏', type: 'warn' });
        if (worldName) badges.push({ text: worldName, type: 'good' });

        return {
            id: c.avatar,
            name: c.name || c.avatar,
            sub: `${c.avatar}${worldName ? ` ｜ 世界书：${worldName}` : ''}`,
            badges,
            inUse: c.avatar === activeAvatar || fav,
            filterGroup: worldName ? 'with_world' : 'no_world',
        };
    });
    const withWorldCount = items.filter(i => i.filterGroup === 'with_world').length;

    // 仅当馆内存在同名/同系列重复角色卡时才显示「合并同名卡」入口
    const bySkel = new Map();
    for (const c of characters) {
        if (!c?.avatar || !c.name) continue;
        const sk = normalizeSkeletonName(c.name);
        if (!sk || sk.length < 2) continue;
        if (!bySkel.has(sk)) bySkel.set(sk, []);
        bySkel.get(sk).push(c);
    }
    const dupCharGroups = [...bySkel.values()].filter(arr => arr.length >= 2);

    let extraHeaderActions = null;
    if (dupCharGroups.length > 0) {
        extraHeaderActions = document.createElement('div');
        extraHeaderActions.className = 'sts-row';
        extraHeaderActions.style.cssText = 'justify-content:space-between;margin-bottom:8px;';
        const info = document.createElement('span');
        info.className = 'sts-hint';
        info.textContent = `检测到 ${dupCharGroups.length} 组同名/同系列角色卡`;
        const mergeBtn = document.createElement('button');
        mergeBtn.type = 'button';
        mergeBtn.className = 'sts-btn sts-btn-sm sts-btn-primary';
        mergeBtn.innerHTML = `<i class="fa-solid fa-layer-group"></i><span>合并同名卡 (${dupCharGroups.length})</span>`;
        mergeBtn.onclick = safeAsync(async () => {
            mergeBtn.disabled = true;
            try {
                await openExistingDuplicateCharMergeDialog(dupCharGroups, async () => {
                    await renderCharacterCleanupView(bodyEl, footerEl, { onClose });
                });
            } finally {
                mergeBtn.disabled = false;
            }
        }, '同名角色合并失败');
        extraHeaderActions.append(info, mergeBtn);
    }

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: '当前角色与收藏角色已锁定；删除后会提示清理其独占世界书。',
        extraHeaderActions,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'with_world', label: `绑有世界书 (${withWorldCount})` },
            { value: 'no_world', label: `无世界书 (${items.length - withWorldCount})` },
        ],
        items,
        onClose,
        onReload: () => renderCharacterCleanupView(bodyEl, footerEl, { onClose }),
        onDelete: async (selectedAvatars) => {
            // 必须在删除前分析绑定关系（删除后角色已不在列表中）；分析失败不应阻断删除
            let candidateBooks = [];
            try {
                candidateBooks = await analyzeLorebooksForDeletingCharacters(selectedAvatars);
            } catch (err) {
                console.warn('[ST-Slimmer] 分析待删角色绑定世界书失败:', err);
            }

            const scriptMod = await safeImport(SCRIPT_MODULE);
            const nativeDelete = typeof scriptMod?.deleteCharacter === 'function' ? scriptMod.deleteCharacter : null;
            const liveCtx = getSTContext();
            const wiMod = await safeImport(WORLD_INFO_MODULE);
            const charLore = Array.isArray(wiMod?.world_info?.charLore) ? wiMod.world_info.charLore : null;
            let loreCleaned = false;

            let deletedChars = 0;
            batchDeletingInProgress = true;
            try {
                for (const avatar of selectedAvatars) {
                    try {
                        let ok = false;
                        if (nativeDelete) {
                            // 优先走酒馆原生 deleteCharacter：会自动安全关闭当前聊天、清理 tag_map / accountStorage 并广播事件
                            ok = (await nativeDelete(avatar, { deleteChats: true })) !== false;
                        } else {
                            await apiPost('/api/characters/delete', {
                                avatar_url: avatar,
                                delete_chats: true,
                            });
                            if (liveCtx?.tagMap) delete liveCtx.tagMap[avatar];
                            ok = true;
                        }
                        if (ok) {
                            deletedChars++;
                            if (charLore) {
                                const bare = avatar.replace(/\.png$/i, '');
                                for (let i = charLore.length - 1; i >= 0; i--) {
                                    if (charLore[i]?.name === avatar || charLore[i]?.name === bare) {
                                        charLore.splice(i, 1);
                                        loreCleaned = true;
                                    }
                                }
                            }
                        }
                    } catch (err) {
                        console.error(`[ST-Slimmer] 删除角色 ${avatar} 失败:`, err);
                    }
                }
            } finally {
                batchDeletingInProgress = false;
            }
            if (loreCleaned) {
                try { liveCtx?.saveSettingsDebounced?.(); } catch {}
            }
            if (!nativeDelete && typeof liveCtx?.getCharacters === 'function') {
                try { await liveCtx.getCharacters(); } catch {}
            }
            const failedCount = selectedAvatars.length - deletedChars;
            if (deletedChars > 0) {
                bumpArchiveCacheEpoch();
                notify('success', `已删除 ${deletedChars} 张角色卡`);
            }
            if (failedCount > 0) notify('error', `${failedCount} 张角色卡删除失败，详见控制台`);

            if (deletedChars > 0 && candidateBooks.length > 0 && getSettings().promptWorldOnCharDelete) {
                await promptDeleteLinkedWorldbooks(candidateBooks, '一并清理已删角色的绑定世界书？');
            }
        },
    });
}

export async function openCharacterCleanupModal() {
    const { body, footer, close } = openModal({ id: 'sts-modal-characters', title: '<i class="fa-solid fa-user-group"></i><span>角色卡批量管理</span>', size: 'wide' });
    await renderCharacterCleanupView(body, footer, { onClose: close });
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
    const outShape = newShape || oldShape;
    if (!outShape) return newVal;

    const n = toObject(newVal, newShape);
    const o = toObject(oldVal, oldShape);
    const merged = {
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
    if (worldMode !== 'skip' && (newCard.character_book || sourceWorldName)) {
        let incomingBook = null;
        if (newCard.character_book) {
            incomingBook = await convertEmbeddedCharacterBook(newCard.character_book);
        } else if (sourceWorldName && sourceWorldName !== boundWorldName) {
            try { incomingBook = await fetchSingleWorldbookData(sourceWorldName); } catch {}
        }

        if (incomingBook?.entries) {
            const baseName = sanitizeFileName(newCard.character_book?.name || sourceWorldName || newCard.name, '_');
            const targetBookName = (worldMode === 'overwrite_merge' || worldMode === 'append_new_entries')
                ? (boundWorldName || baseName)
                : await pickFreeWorldbookName(baseName);

            let bookPayload = incomingBook;
            if (worldMode === 'overwrite_merge' || worldMode === 'append_new_entries') {
                try {
                    const oldBookData = await fetchSingleWorldbookData(targetBookName);
                    if (oldBookData?.entries) {
                        if (worldMode === 'append_new_entries') {
                            const uniqueNews = findUniqueOldWorldbookEntries(oldBookData, incomingBook);
                            const newUidSet = new Set(uniqueNews.map(e => String(e?.uid ?? e?.comment ?? '')));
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
 * 弹出「发现同名/同系列角色卡：新旧双向选择覆盖（100% 保留聊天记录）」弹窗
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
        let selectedAvatar = matchedCharacters[0].char.avatar; // '__none__' 表示都不覆盖
        let direction = 'new_base'; // 'new_base' | 'old_base'

        const { body, footer, close } = openModal({
            id: 'sts-modal-char-merge',
            title: `<i class="fa-solid fa-layer-group"></i><span>同源角色卡合并：${escapeHtml(card.name)}</span>`,
            size: 'wide',
            onClose: () => finish({ action: 'import_new' }),
        });

        const alertEl = document.createElement('div');
        alertEl.className = 'sts-alert sts-alert-warn';
        alertEl.innerHTML = '发现同源角色卡，合并会 <strong>完整保留聊天记录</strong>。';
        body.appendChild(alertEl);

        const targetCard = document.createElement('div');
        targetCard.className = 'sts-card';
        targetCard.innerHTML = `<div class="sts-section-title">目标角色</div>`;
        const targetList = document.createElement('div');
        targetList.className = 'sts-list';

        const dirTabs = document.createElement('div');
        dirTabs.className = 'sts-tabs';

        const optionsCard = document.createElement('div');
        optionsCard.className = 'sts-card';

        const execBtn = document.createElement('button');
        execBtn.type = 'button';
        execBtn.className = 'sts-btn sts-btn-primary';

        const addTargetRow = (value, mainHtml) => {
            const row = document.createElement('label');
            row.className = 'sts-list-item';
            row.style.cursor = 'pointer';
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'sts-char-overwrite-target';
            radio.value = value;
            radio.checked = selectedAvatar === value;
            radio.onchange = () => {
                selectedAvatar = value;
                renderOptions();
            };
            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.innerHTML = mainHtml;
            row.append(radio, main);
            targetList.appendChild(row);
        };

        for (const item of matchedCharacters) {
            const c = item.char;
            const worldName = getCharWorldName(c);
            addTargetRow(c.avatar, `
                <div class="sts-list-title">
                    <span>${escapeHtml(c.name)}</span>
                    ${item.exact ? '' : '<span class="sts-badge sts-badge-warn">同系列</span>'}
                    <span class="sts-badge sts-badge-good">${item.chatCount} 份聊天</span>
                    ${worldName ? `<span class="sts-badge">${escapeHtml(worldName)}</span>` : ''}
                </div>
                <div class="sts-list-sub">${escapeHtml(c.avatar)}</div>
            `);
        }
        addTargetRow('__none__', `<div class="sts-list-title">都不合并（新建独立角色卡）</div>`);
        targetCard.appendChild(targetList);
        body.append(targetCard, dirTabs, optionsCard);

        for (const [val, label] of [
            ['new_base', '以新卡为主'],
            ['old_base', '以旧卡为主'],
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
            const none = selectedAvatar === '__none__';
            dirTabs.style.display = none ? 'none' : '';
            optionsCard.style.display = none ? 'none' : '';
            if (none) {
                execBtn.textContent = '新建独立角色';
                currentCollectDecision = () => ({ action: 'import_new' });
                return;
            }

            const target = matchedCharacters.find(m => m.char.avatar === selectedAvatar)?.char;
            const oldData = target?.data && typeof target.data === 'object' ? target.data : (target || {});
            const hasEmbeddedBook = Boolean(card.character_book);

            if (direction === 'new_base') {
                execBtn.textContent = '更新为新卡';
                const checkGrid = document.createElement('div');
                checkGrid.className = 'sts-check-grid';
                optionsCard.appendChild(checkGrid);

                const { lbl: imgLbl, cb: imgCb } = createCheckItem('更换新头像图', parsedUpload.isPng);
                if (!parsedUpload.isPng) imgCb.disabled = true;
                checkGrid.appendChild(imgLbl);

                const keepOldCoreFields = new Set();
                const diffFields = [
                    ['description', '保留旧卡人设描述'],
                    ['personality', '保留旧卡性格与场景'],
                    ['system_prompt', '保留旧卡系统提示词'],
                ].filter(([k]) => String(oldData[k] || '').trim() && String(oldData[k] || '').trim() !== String(card[k] || '').trim());

                for (const [k, label] of diffFields) {
                    const row = createCheckItem(label, false);
                    row.cb.onchange = () => {
                        if (row.cb.checked) {
                            keepOldCoreFields.add(k);
                            if (k === 'personality') keepOldCoreFields.add('scenario');
                        } else {
                            keepOldCoreFields.delete(k);
                            if (k === 'personality') keepOldCoreFields.delete('scenario');
                        }
                    };
                    checkGrid.appendChild(row.lbl);
                }

                const formGrid = document.createElement('div');
                formGrid.className = 'sts-form-grid';
                formGrid.style.marginTop = '8px';
                optionsCard.appendChild(formGrid);

                const makeSelectRow = (label, options) => {
                    const r = document.createElement('label');
                    r.className = 'sts-field';
                    const sp = document.createElement('span');
                    sp.className = 'sts-field-label';
                    sp.textContent = label;
                    const sel = document.createElement('select');
                    sel.className = 'sts-select';
                    for (const [v, t] of options) {
                        const o = document.createElement('option');
                        o.value = v;
                        o.textContent = t;
                        sel.appendChild(o);
                    }
                    r.append(sp, sel);
                    formGrid.appendChild(r);
                    return sel;
                };

                const greetingSel = makeSelectRow('开场白', [
                    ['merge_unique', '用新卡，保留旧独有项'],
                    ['new', '完全替换为新卡'],
                    ['keep_old_main', '保留旧主开场白'],
                ]);
                const worldSel = makeSelectRow(`世界书（${hasEmbeddedBook ? '卡内自带' : '卡内无'}）`, [
                    ['overwrite_merge', '覆盖旧书并继承开关'],
                    ['save_new', '另存新书并改绑'],
                    ['skip', '不导入世界书'],
                ]);
                if (!hasEmbeddedBook) worldSel.disabled = true;

                const regexSel = makeSelectRow('局部正则', [
                    ['replace_inherit_switch', '用新正则并继承开关'],
                    ['merge_all', '合并新旧正则'],
                    ['keep_old', '保留旧卡正则'],
                ]);
                const helperSel = makeSelectRow('卡内脚本', [
                    ['replace_inherit_switch', '用新脚本并继承开关'],
                    ['merge_all', '合并新旧脚本'],
                    ['keep_old', '保留旧卡脚本'],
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
                execBtn.textContent = '保留旧卡并加新项';
                const addGreetRow = createCheckItem('并入新卡新增开场白', true);
                const addWorldRow = createCheckItem(`并入新卡新增世界书条目${hasEmbeddedBook ? '' : '（无内置书）'}`, hasEmbeddedBook);
                if (!hasEmbeddedBook) addWorldRow.cb.disabled = true;
                const addScriptsRow = createCheckItem('并入新卡新增正则与脚本', true);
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

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '取消导入';
        cancelBtn.onclick = () => { finish({ action: 'cancel' }); close(); };

        execBtn.onclick = () => {
            finish(currentCollectDecision ? currentCollectDecision() : { action: 'import_new' });
            close();
        };

        renderOptions();
        actions.append(cancelBtn, execBtn);
        footer.appendChild(actions);
    });
}

/**
 * 馆内已共存的同名/同系列重复角色卡双向合并弹窗（自动以拥有聊天存档的一方作为保留载体，清理多余空卡）
 */
async function openExistingDuplicateCharMergeDialog(dupGroups, onDone) {
    // 统计每张候选卡的聊天存档数
    const pairs = [];
    for (const grp of dupGroups) {
        const withCounts = await Promise.all(grp.map(async (char) => {
            let chatCount = 0;
            try {
                const chats = await apiPost('/api/characters/chats', { avatar_url: char.avatar, simple: true });
                if (Array.isArray(chats)) chatCount = chats.length;
                else if (chats && typeof chats === 'object' && !chats.error) chatCount = Object.keys(chats).length;
            } catch {}
            return { char, chatCount };
        }));
        // 聊天存档多的一方默认作为旧卡载体（保全部聊天），聊天少/新导入的作为新设定源
        withCounts.sort((a, b) => b.chatCount - a.chatCount);
        for (let i = 1; i < withCounts.length; i++) {
            pairs.push({ carrier: withCounts[0], incoming: withCounts[i] });
        }
    }
    if (!pairs.length) return;

    let pairIdx = 0;
    let direction = 'new_base';
    let deleteRedundant = true;

    const { body, footer, close } = openModal({
        id: 'sts-modal-dup-char-merge',
        title: '<i class="fa-solid fa-layer-group"></i><span>合并馆内同名角色卡</span>',
        size: 'wide',
    });

    const render = () => {
        body.replaceChildren();
        footer.replaceChildren();
        const cur = pairs[pairIdx] || pairs[0];

        const topCard = document.createElement('div');
        topCard.className = 'sts-card';
        if (pairs.length > 1) {
            const sel = document.createElement('select');
            sel.className = 'sts-select';
            sel.style.cssText = 'width:100%;margin-bottom:6px;';
            pairs.forEach((p, idx) => {
                const o = document.createElement('option');
                o.value = String(idx);
                o.textContent = `${p.carrier.char.name} (${p.carrier.chatCount}档) ⇄ ${p.incoming.char.name} (${p.incoming.chatCount}档)`;
                if (idx === pairIdx) o.selected = true;
                sel.appendChild(o);
            });
            sel.onchange = () => { pairIdx = Number(sel.value) || 0; render(); };
            topCard.appendChild(sel);
        }
        appendInnerInfo(topCard, cur);
        body.appendChild(topCard);

        const dirTabs = document.createElement('div');
        dirTabs.className = 'sts-tabs';
        for (const [val, label] of [
            ['new_base', '以新卡为主'],
            ['old_base', '以旧卡为主（仅加新项）'],
        ]) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `sts-tab ${direction === val ? 'active' : ''}`;
            b.textContent = label;
            b.onclick = () => { direction = val; render(); };
            dirTabs.appendChild(b);
        }
        body.appendChild(dirTabs);

        const optCard = document.createElement('div');
        optCard.className = 'sts-card';
        const canSafeDelete = cur.incoming.chatCount === 0;
        const delRow = createCheckboxRow(
            canSafeDelete
                ? `合并后删除空卡（${cur.incoming.char.avatar}）`
                : `合并后删除另一张卡（含 ${cur.incoming.chatCount} 份聊天）`,
            canSafeDelete && deleteRedundant,
        );
        delRow.cb.onchange = () => { deleteRedundant = delRow.cb.checked; };
        optCard.appendChild(delRow.lbl);
        body.appendChild(optCard);

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = close;

        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'sts-btn sts-btn-primary';
        okBtn.textContent = '执行合并';
        okBtn.onclick = safeAsync(async () => {
            okBtn.disabled = true;
            try {
                const fullIncoming = await apiPost('/api/characters/get', { avatar_url: cur.incoming.char.avatar });
                const incCard = normalizeCharacterCardObject(fullIncoming);
                const incWorld = getCharWorldName(fullIncoming);

                await executeLosslessCharacterOverwrite({
                    targetChar: cur.carrier.char,
                    parsedUpload: { card: incCard, isPng: false, file: null },
                    direction,
                    keepOldCoreFields: new Set(),
                    replaceAvatarImage: false,
                    greetingMode: 'merge_unique',
                    worldMode: incWorld ? (direction === 'old_base' ? 'append_new_entries' : 'overwrite_merge') : 'skip',
                    sourceWorldName: incWorld,
                    regexMode: direction === 'old_base' ? 'old_plus_new' : 'merge_all',
                    helperMode: direction === 'old_base' ? 'old_plus_new' : 'merge_all',
                });

                if (delRow.cb.checked) {
                    const redundantAvatar = cur.incoming.char.avatar;
                    const scriptMod = await safeImport(SCRIPT_MODULE);
                    batchDeletingInProgress = true;
                    try {
                        if (typeof scriptMod?.deleteCharacter === 'function') {
                            await scriptMod.deleteCharacter(redundantAvatar, { deleteChats: true });
                        } else {
                            await apiPost('/api/characters/delete', { avatar_url: redundantAvatar, delete_chats: true });
                            const liveCtx = getSTContext();
                            if (liveCtx?.tagMap) delete liveCtx.tagMap[redundantAvatar];
                            await liveCtx?.getCharacters?.();
                        }
                    } finally {
                        batchDeletingInProgress = false;
                    }
                    const wiMod = await safeImport(WORLD_INFO_MODULE);
                    const charLore = Array.isArray(wiMod?.world_info?.charLore) ? wiMod.world_info.charLore : null;
                    if (charLore) {
                        const bare = redundantAvatar.replace(/\.png$/i, '');
                        let loreCleaned = false;
                        for (let i = charLore.length - 1; i >= 0; i--) {
                            if (charLore[i]?.name === redundantAvatar || charLore[i]?.name === bare) {
                                charLore.splice(i, 1);
                                loreCleaned = true;
                            }
                        }
                        if (loreCleaned) getSTContext()?.saveSettingsDebounced?.();
                    }
                }
                bumpArchiveCacheEpoch();
                notify('success', `已完成「${cur.carrier.char.name}」合并${delRow.cb.checked ? '并清理重复角色卡' : ''}`);
                close();
                await onDone?.();
            } finally {
                okBtn.disabled = false;
            }
        }, '执行角色合并失败');

        actions.append(cancelBtn, okBtn);
        footer.appendChild(actions);
    };

    function appendInnerInfo(cardEl, cur) {
        const div = document.createElement('div');
        div.style.fontSize = '13px';
        div.innerHTML = `
            <div><strong>保留存档载体</strong>：${escapeHtml(cur.carrier.char.name)}（<code>${escapeHtml(cur.carrier.char.avatar)}</code> · ${cur.carrier.chatCount} 份聊天）</div>
            <div style="margin-top:3px;"><strong>另一张同源卡</strong>：${escapeHtml(cur.incoming.char.name)}（<code>${escapeHtml(cur.incoming.char.avatar)}</code> · ${cur.incoming.chatCount} 份聊天）</div>
        `;
        cardEl.appendChild(div);
    }

    render();
}

/**
 * 在角色列表中查找与新卡同名 / 同系列（骨架名一致）的角色，精确同名排在前面
 */
function findMatchingCharacters(cardName) {
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const lowerName = cardName.trim().toLowerCase();
    const newSkel = normalizeSkeletonName(cardName);

    const matches = [];
    for (const c of characters) {
        if (!c?.name || !c.avatar) continue;
        const exact = String(c.name).trim().toLowerCase() === lowerName;
        if (!exact) {
            const cSkel = normalizeSkeletonName(c.name);
            if (!(newSkel.length >= 2 && cSkel === newSkel)) continue;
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
            return { char: resolvedChar, exact, chatCount };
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

    const wiMod = await safeImport(WORLD_INFO_MODULE);
    const charLore = Array.isArray(wiMod?.world_info?.charLore) ? wiMod.world_info.charLore : null;
    if (avatar && charLore) {
        const bare = String(avatar).replace(/\.png$/i, '');
        let loreCleaned = false;
        for (let i = charLore.length - 1; i >= 0; i--) {
            const entry = charLore[i];
            if (entry?.name === avatar || entry?.name === bare) {
                for (const eb of (Array.isArray(entry.extraBooks) ? entry.extraBooks : [])) {
                    if (eb && eb !== 'Default') candidateNames.add(String(eb));
                }
                charLore.splice(i, 1);
                loreCleaned = true;
            }
        }
        if (loreCleaned) {
            try { getSTContext()?.saveSettingsDebounced?.(); } catch {}
        }
    }

    if (!candidateNames.size) return;

    const bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: true });
    const deletingSet = new Set(avatar ? [avatar] : []);
    const ownerLabel = charObj?.name || avatar || '已删角色';
    const candidateBooks = [];
    const seenCanonical = new Set();

    for (const rawName of candidateNames) {
        const info = bindingIndex.get(rawName) || bindingIndex.get(String(rawName).replace(/\.json$/i, ''));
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
