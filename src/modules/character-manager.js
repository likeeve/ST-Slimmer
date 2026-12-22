/**
 * 角色卡快手管家 (Character Card Manager)
 * - 导入角色卡拦截快手化：纯前端预解析 PNG/JSON，检测同名或近似名角色（支持多个同名角色自选覆盖哪一个或都不覆盖）
 * - 无损覆盖设定保留聊天记录：更新描述/性格/系统提示词等，100% 不覆盖已有聊天存档！
 * - 卡内附属资产向导：开场白、自带世界书、局部正则、卡内助手脚本支持对比覆盖或合并迁移
 * - 多选删除角色按钮 + 原生删卡弹窗询问连带删除绑定世界书（自动识别独占 vs 与其他卡共用保护）
 */

import {
    apiPost,
    bindFileInputInterceptor,
    bumpArchiveCacheEpoch,
    escapeHtml,
    getSTContext,
    notify,
    resumeNativeFileInput,
    safeAsync,
    safeImport,
    sanitizeFileName,
} from '../core/context.js';
import { parseCharacterFile } from '../core/png-parser.js';
import { getSettings } from '../core/settings.js';
import { normalizeSkeletonName } from '../core/similarity.js';
import { createCheckboxRow, openModal, renderMultiDeleteView } from '../core/ui-modal.js';
import {
    buildWorldbookBindingIndex,
    deleteWorldbookByName,
    ensureAllCharactersLoaded,
    fetchAllWorldbookNames,
    fetchSingleWorldbookData,
    mergeWorldbookData,
    saveWorldbookData,
} from './worldbook-manager.js';

const WORLD_INFO_MODULE = '../../../../../world-info.js';
const SCRIPT_MODULE = '../../../../../../script.js';

// 预缓存即将通过酒馆原生按钮删除的角色完整数据（防止懒加载角色删后拿不到绑定世界书）
const preDeleteCharacterCache = new Map();
let hooksInitialized = false;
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
            title: `🌍 ${escapeHtml(titlePrefix)}`,
            size: 'compact',
            onClose: () => finish(0),
        });

        const tip = document.createElement('div');
        tip.className = 'sts-alert';
        tip.innerHTML = '检测到刚删除的角色绑定了以下独立世界书，是否一并清理？（<strong>独占世界书</strong>已自动勾选，与其他角色共用的世界书默认不勾选防误删）';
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
                        : `<span class="sts-badge sts-badge-danger">⚠️ ${escapeHtml(b.sharedWarning)}</span>`}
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
    const ctx = getSTContext();
    const activeAvatar = ctx?.characters?.[ctx?.characterId]?.avatar || '';

    const items = characters.filter(c => c?.avatar).map((c) => {
        const worldName = getCharWorldName(c);
        const fav = isCharFav(c);
        const badges = [];
        if (c.avatar === activeAvatar) badges.push({ text: '当前打开', type: 'em' });
        if (fav) badges.push({ text: '⭐ 收藏', type: 'warn' });
        if (worldName) badges.push({ text: `📘 ${worldName}`, type: 'good' });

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

    renderMultiDeleteView(bodyEl, footerEl, {
        subtitle: '当前聊天角色与 ⭐收藏角色默认锁定；删除后自动检查并提示清理独占绑定世界书。',
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'with_world', label: `📘 绑有世界书 (${withWorldCount})` },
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
                        preDeleteCharacterCache.delete(avatar);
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
    const { body, footer, close } = openModal({ title: '🎭 角色卡批量管理', size: 'wide' });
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
    replaceAvatarImage,
    greetingMode, // 'new' | 'keep_old_main' | 'merge_unique'
    worldMode,    // 'overwrite_merge' | 'save_new' | 'skip'
    regexMode,    // 'replace_inherit_switch' | 'merge_all' | 'keep_old'
    helperMode,   // 'replace_inherit_switch' | 'merge_all' | 'keep_old'
}) {
    const newCard = parsedUpload.card;
    const oldFull = await apiPost('/api/characters/get', { avatar_url: targetChar.avatar });
    if (!oldFull || typeof oldFull !== 'object') throw new Error('无法读取目标角色卡完整数据');
    const oldData = oldFull.data && typeof oldFull.data === 'object' ? oldFull.data : oldFull;
    const oldExt = oldData.extensions && typeof oldData.extensions === 'object' ? oldData.extensions : {};
    const newExt = structuredClone(newCard.extensions || {});

    // 1. 开场白与备选开场白合并
    let finalFirstMes = newCard.first_mes;
    const finalAltGreetings = [...(newCard.alternate_greetings || [])];
    if (greetingMode === 'keep_old_main' && oldData.first_mes) {
        finalFirstMes = oldData.first_mes;
    } else if (greetingMode === 'merge_unique') {
        const existingSet = new Set([finalFirstMes, ...finalAltGreetings].map(s => String(s || '').trim()).filter(Boolean));
        const oldCandidates = [oldData.first_mes, ...(Array.isArray(oldData.alternate_greetings) ? oldData.alternate_greetings : [])];
        for (const og of oldCandidates) {
            const t = String(og || '').trim();
            if (t && !existingSet.has(t)) {
                finalAltGreetings.push(String(og));
                existingSet.add(t);
            }
        }
    }

    // 2. 世界书覆盖/合并（彻底杜绝生成 角色名(1)(2) 重复书）
    let boundWorldName = oldExt.world || '';
    if (newCard.character_book && worldMode !== 'skip') {
        const baseName = sanitizeFileName(newCard.character_book.name || newCard.name, '_');
        const targetBookName = worldMode === 'overwrite_merge'
            ? (boundWorldName || baseName)
            : await pickFreeWorldbookName(baseName);

        let bookPayload = await convertEmbeddedCharacterBook(newCard.character_book);
        if (worldMode === 'overwrite_merge') {
            try {
                const oldBookData = await fetchSingleWorldbookData(targetBookName);
                if (oldBookData?.entries) {
                    bookPayload = mergeWorldbookData(bookPayload, oldBookData, { inheritSwitchState: true });
                }
            } catch {}
        }
        await saveWorldbookData(targetBookName, bookPayload);
        boundWorldName = targetBookName;
    }

    // 3. 扩展字段：以旧卡扩展为底（保留其他插件写入的数据），新卡扩展覆盖其上
    const finalExt = { ...structuredClone(oldExt), ...newExt };
    if (newExt.regex_scripts || oldExt.regex_scripts) {
        finalExt.regex_scripts = mergeEmbeddedScripts(newExt.regex_scripts, oldExt.regex_scripts, regexMode, 'id', 'scriptName');
    }
    for (const key of ['tavern_helper', 'TavernHelper_scripts']) {
        if (newExt[key] || oldExt[key]) {
            finalExt[key] = mergeTavernHelperField(newExt[key], oldExt[key], helperMode);
        }
    }
    finalExt.world = boundWorldName;
    // 收藏标记属于本地用户状态，始终保留旧卡（分享卡里自带的 fav 不应覆盖用户收藏）
    finalExt.fav = isCharFav(oldFull);
    if (finalExt.talkativeness === undefined) finalExt.talkativeness = oldFull.talkativeness ?? 0.5;
    const depthPrompt = finalExt.depth_prompt && typeof finalExt.depth_prompt === 'object' ? finalExt.depth_prompt : {};

    // 4. 以旧卡完整 JSON 为底（保留 create_date / chat 等外键），替换为新卡设定
    const jsonData = structuredClone(oldFull);
    delete jsonData.json_data;
    delete jsonData.shallow;
    jsonData.data = {
        ...(oldFull.data && typeof oldFull.data === 'object' ? structuredClone(oldFull.data) : {}),
        name: newCard.name,
        description: newCard.description,
        personality: newCard.personality,
        scenario: newCard.scenario,
        first_mes: finalFirstMes,
        mes_example: newCard.mes_example,
        creator_notes: newCard.creator_notes,
        system_prompt: newCard.system_prompt,
        post_history_instructions: newCard.post_history_instructions,
        alternate_greetings: finalAltGreetings,
        tags: newCard.tags,
        creator: newCard.creator,
        character_version: newCard.character_version,
        extensions: finalExt,
    };
    // 导出角色卡时酒馆后端会按外置世界书文件动态内嵌 character_book，不再在卡内冗余保留旧卡内置书副本
    if (!boundWorldName || worldMode !== 'skip') delete jsonData.data.character_book;

    const buildForm = (withAvatar) => {
        const fd = new FormData();
        fd.append('avatar_url', targetChar.avatar);
        fd.append('ch_name', newCard.name);
        fd.append('description', newCard.description);
        fd.append('personality', newCard.personality);
        fd.append('scenario', newCard.scenario);
        fd.append('first_mes', finalFirstMes);
        fd.append('mes_example', newCard.mes_example);
        fd.append('creator_notes', newCard.creator_notes);
        fd.append('system_prompt', newCard.system_prompt);
        fd.append('post_history_instructions', newCard.post_history_instructions);
        fd.append('creator', newCard.creator);
        fd.append('character_version', newCard.character_version);
        fd.append('tags', (newCard.tags || []).join(','));
        for (const g of finalAltGreetings) fd.append('alternate_greetings', g);
        fd.append('talkativeness', String(finalExt.talkativeness));
        fd.append('fav', String(finalExt.fav));
        fd.append('world', boundWorldName);
        fd.append('depth_prompt_prompt', String(depthPrompt.prompt ?? ''));
        fd.append('depth_prompt_depth', String(depthPrompt.depth ?? 4));
        fd.append('depth_prompt_role', String(depthPrompt.role ?? 'system'));
        fd.append('extensions', JSON.stringify(finalExt));
        fd.append('json_data', JSON.stringify(jsonData));
        // 必须回传原 chat 文件名，否则后端会把角色当前聊天指针重置为一个全新会话
        if (oldFull.chat) fd.append('chat', oldFull.chat);
        if (oldFull.create_date) fd.append('create_date', oldFull.create_date);
        if (withAvatar) fd.append('avatar', parsedUpload.file);
        return fd;
    };

    // 5. 一次性写入（勾选替换头像且上传的是 PNG 时同时更换卡面图；100% 不动任何历史聊天 .jsonl！）
    const wantAvatar = Boolean(replaceAvatarImage && parsedUpload.isPng && parsedUpload.file);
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
 * 弹出「发现同名/近似名角色卡：快手覆盖与附属资产迁移」交互弹窗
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

        const { body, footer, close } = openModal({
            title: `🎭 发现同名/同系列角色卡：${escapeHtml(card.name)}`,
            size: 'wide',
            onClose: () => finish({ action: 'import_new' }),
        });

        const alertEl = document.createElement('div');
        alertEl.className = 'sts-alert sts-alert-warn';
        alertEl.innerHTML = '检测到馆内已有同名（或同系列）角色！选择覆盖将<strong>直接更新角色描述与设定，但 100% 保留该角色已有的全部聊天记录</strong>。你也可以选择都不覆盖直接新建。';
        body.appendChild(alertEl);

        const optionsCard = document.createElement('div');
        optionsCard.className = 'sts-card';

        const execBtn = document.createElement('button');
        execBtn.type = 'button';
        execBtn.className = 'sts-btn sts-btn-primary';

        const applyTargetState = () => {
            const none = selectedAvatar === '__none__';
            optionsCard.style.opacity = none ? '0.45' : '1';
            for (const el of optionsCard.querySelectorAll('select, input')) {
                el.disabled = none || el.dataset.stsLocked === '1';
            }
            execBtn.textContent = none ? '➕ 都不覆盖，作为新角色导入' : '✨ 覆盖选中角色（保留全部聊天）';
        };

        // 1. 选择覆盖哪一个同名角色（支持多个重名角色精确挑选）
        const targetCard = document.createElement('div');
        targetCard.className = 'sts-card';
        targetCard.innerHTML = `<div class="sts-section-title">请选择要覆盖的目标角色（存在多个重名时可任选其一，或选都不覆盖）</div>`;

        const targetList = document.createElement('div');
        targetList.className = 'sts-list';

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
                applyTargetState();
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
                    ${item.exact ? '' : '<span class="sts-badge sts-badge-warn">近似名</span>'}
                    <span class="sts-badge sts-badge-good">💬 ${item.chatCount} 份聊天存档</span>
                    ${worldName ? `<span class="sts-badge">📘 ${escapeHtml(worldName)}</span>` : ''}
                </div>
                <div class="sts-list-sub">文件标识：${escapeHtml(c.avatar)}</div>
            `);
        }
        // 都不覆盖选项
        addTargetRow('__none__', `<div class="sts-list-title">➕ 都不覆盖（按酒馆原版新建一张独立角色卡）</div>`);

        targetCard.appendChild(targetList);
        body.appendChild(targetCard);

        // 2. 附属资产迁移与覆盖细项
        optionsCard.innerHTML = `<div class="sts-section-title">附属资产覆盖与迁移选项（世界书 / 开场白 / 正则 / 卡内脚本）</div>`;

        const { lbl: imgLbl, cb: imgCb } = createCheckboxRow('同时更新角色卡面头像图片（仅 PNG 卡有效）', parsedUpload.isPng);
        if (!parsedUpload.isPng) imgCb.dataset.stsLocked = '1';
        optionsCard.appendChild(imgLbl);

        const makeSelectRow = (label, options) => {
            const r = document.createElement('div');
            r.className = 'sts-row';
            const sp = document.createElement('span');
            sp.style.minWidth = '155px';
            sp.style.fontSize = '13px';
            sp.textContent = label;
            const sel = document.createElement('select');
            sel.className = 'sts-select';
            sel.style.flex = '1';
            for (const [v, t] of options) {
                const o = document.createElement('option');
                o.value = v;
                o.textContent = t;
                sel.appendChild(o);
            }
            r.append(sp, sel);
            optionsCard.appendChild(r);
            return sel;
        };

        const greetingSel = makeSelectRow('开场白处理：', [
            ['merge_unique', '使用新卡开场白，并自动保留旧卡独有的自定义开场白'],
            ['new', '完全替换为新卡开场白'],
            ['keep_old_main', '保留旧卡主开场白不变'],
        ]);

        const hasEmbeddedBook = Boolean(card.character_book);
        const worldSel = makeSelectRow(`内置世界书 (${hasEmbeddedBook ? '新卡自带' : '新卡未附带'})：`, [
            ['overwrite_merge', '覆盖更新旧绑定世界书并继承原条目开关（不产生重复新书）'],
            ['save_new', '另存为独立新世界书并改绑'],
            ['skip', '不导入新卡世界书，维持旧绑定不变'],
        ]);
        if (!hasEmbeddedBook) worldSel.dataset.stsLocked = '1';

        const regexSel = makeSelectRow('卡内局部正则：', [
            ['replace_inherit_switch', '更新为新卡正则，并继承旧正则开关状态'],
            ['merge_all', '合并新旧正则（保留你在旧卡自建的局部正则）'],
            ['keep_old', '保留旧卡局部正则不变'],
        ]);

        const helperSel = makeSelectRow('卡内助手脚本/插件：', [
            ['replace_inherit_switch', '更新为新卡脚本，并继承旧脚本开关状态'],
            ['merge_all', '合并新旧脚本（保留旧卡自增脚本）'],
            ['keep_old', '保留旧卡脚本不变'],
        ]);

        body.appendChild(optionsCard);

        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'sts-btn';
        cancelBtn.textContent = '取消导入';
        cancelBtn.onclick = () => { finish({ action: 'cancel' }); close(); };

        execBtn.onclick = () => {
            const target = matchedCharacters.find(m => m.char.avatar === selectedAvatar)?.char;
            if (!target) {
                finish({ action: 'import_new' });
            } else {
                finish({
                    action: 'overwrite',
                    targetChar: target,
                    replaceAvatarImage: imgCb.checked,
                    greetingMode: greetingSel.value,
                    worldMode: worldSel.value,
                    regexMode: regexSel.value,
                    helperMode: helperSel.value,
                });
            }
            close();
        };

        applyTargetState();
        actions.append(cancelBtn, execBtn);
        footer.appendChild(actions);
    });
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
async function processCharacterImport(input, file) {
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

        // 查询匹配到的同名角色各自拥有多少份聊天记录（simple 模式仅列文件名，避免读取全部聊天内容）
        const matchedCharacters = await Promise.all(matches.map(async ({ char, exact }) => {
            let chatCount = 0;
            try {
                const chats = await apiPost('/api/characters/chats', { avatar_url: char.avatar, simple: true });
                if (Array.isArray(chats)) chatCount = chats.length;
                else if (chats && typeof chats === 'object' && !chats.error) chatCount = Object.keys(chats).length;
            } catch {}
            return { char, exact, chatCount };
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
                replaceAvatarImage: decision.replaceAvatarImage,
                greetingMode: decision.greetingMode,
                worldMode: decision.worldMode,
                regexMode: decision.regexMode,
                helperMode: decision.helperMode,
            });
            notify('success', `已无损更新角色「${parsedUpload.card.name}」，原有聊天记录已完整保留！`);
        } finally {
            input.value = ''; // 无论成败都清空，确保再次选择同一文件仍能触发 change
        }
    } finally {
        if (passThrough) resumeNativeFileInput(input, ['change']);
    }
}

/**
 * 初始化角色卡导入快手拦截器 & 原生删除角色连带世界书监听
 */
export function initCharacterManagerHooks() {
    if (typeof document === 'undefined' || hooksInitialized) return;
    hooksInitialized = true;

    // 1. 拦截角色卡文件导入 (#character_import_file)
    bindFileInputInterceptor({
        inputIds: ['character_import_file'],
        extRegex: /\.(png|json)$/i,
        isEnabled: () => Boolean(getSettings().interceptCharImport),
        onFile: processCharacterImport,
        errorLabel: '角色卡导入覆盖处理异常',
        events: ['change'],
    });

    // 2. 在点击原生删除角色按钮前预抓取当前角色完整数据（防 shallow 懒加载丢失绑定世界书名）
    document.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('#delete_button, #character_del_button');
        if (!btn) return;
        const ctx = getSTContext();
        const curChar = ctx?.characters?.[ctx?.characterId];
        if (curChar?.avatar) {
            apiPost('/api/characters/get', { avatar_url: curChar.avatar })
                .then((full) => {
                    if (!full?.avatar) return;
                    // 原生删除一次只删一张，仅保留最新一份，防止反复点删除又取消导致缓存无限增长
                    preDeleteCharacterCache.clear();
                    preDeleteCharacterCache.set(full.avatar, full);
                })
                .catch(() => {});
        }
    }, true);

    // 3. 监听酒馆原生 CHARACTER_DELETED 事件，弹出绑定世界书清理询问
    const ctx = getSTContext();
    const evType = ctx?.event_types?.CHARACTER_DELETED || ctx?.eventTypes?.CHARACTER_DELETED;
    if (ctx?.eventSource && evType) {
        ctx.eventSource.on(evType, safeAsync(async (eventData) => {
            if (batchDeletingInProgress) return; // 批量删除由面板末尾统一汇总询问一次
            let charObj = eventData?.character || eventData;
            const avatar = charObj?.avatar;
            if (avatar && preDeleteCharacterCache.has(avatar)) {
                charObj = preDeleteCharacterCache.get(avatar);
            }
            preDeleteCharacterCache.clear();
            if (!getSettings().promptWorldOnCharDelete) return;

            const worldName = getCharWorldName(charObj);
            if (!worldName || worldName === 'Default') return;

            const bindingIndex = await buildWorldbookBindingIndex({ preloadShallow: true });
            const info = bindingIndex.get(worldName) || bindingIndex.get(String(worldName).replace(/\.json$/i, ''));
            if (!info) return; // 该世界书不存在或已被删除

            await promptDeleteLinkedWorldbooks([{
                name: info.name,
                ...describeBookSharing(info, new Set(avatar ? [avatar] : [])),
                ownerNames: [charObj?.name || avatar || '已删角色'],
            }], `角色「${charObj?.name || ''}」已删除，是否清理其绑定世界书？`);
        }, '删卡检查绑定世界书异常'));
    }
}
