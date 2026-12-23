/**
 * 酒馆瘦身管家 · 单窗口平滑切换总控台 (Unified Smooth-Switching Hub)
 * - 顶部精简短标签导航栏：在同一窗口内原地平滑切换全部模块，绝不层层叠弹出新窗口
 * - 切换标签时自动保留全馆聊天存档扫描缓存，无需重复等待扫描
 * - 点击任意历史旧档右侧「📖 TXT」同样在当前窗口内平滑滑入导出界面，一键返回
 */

import {
    apiPost,
    escapeHtml,
    formatBytes,
    getActiveChatTarget,
    getArchiveCacheEpoch,
    getSTContext,
    nextFrame,
    notify,
    parseSizeToBytes,
} from '../core/context.js';
import { getSettings, saveSettings } from '../core/settings.js';
import { refreshQuickInputBarButtons } from '../core/shortcuts.js';
import { confirmModal, openModal } from '../core/ui-modal.js';

let activeHubController = null;
let cachedArchives = null;
let cachedArchivesEpoch = -1;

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

    for (let i = 0; i < characters.length; i += concurrency) {
        if (shouldAbort?.()) break;
        const batch = characters.slice(i, i + concurrency);
        await Promise.all(batch.map(async (char) => {
            if (!char?.avatar || shouldAbort?.()) return;
            try {
                const res = await apiPost('/api/characters/chats', { avatar_url: char.avatar }, { timeoutMs: 25000 });
                // 酒馆后端可能返回数组，也可能返回以序号为键的对象（前端原生用 Object.values 读取）；出错时返回 { error: true }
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
            }
        }));
        onProgress?.(completed, totalTargets, archives.length);
        await nextFrame();
    }

    for (let i = 0; i < groupJobs.length; i += concurrency) {
        if (shouldAbort?.()) break;
        const batch = groupJobs.slice(i, i + concurrency);
        await Promise.all(batch.map(async (job) => {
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
            }
        }));
        onProgress?.(completed, totalTargets, archives.length);
        await nextFrame();
    }

    return archives;
}

/**
 * 删除单份非当前打开的历史聊天存档（支持单人角色与群聊）
 */
async function deleteSavedChatArchive(item) {
    const active = getActiveChatTarget();
    if (active && active.chatId === item.chatId && active.isGroup === Boolean(item.isGroup)
        && (item.isGroup ? active.groupId === item.groupId : active.avatar === item.avatar)) {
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
            const idx = grp.chats.indexOf(item.chatId);
            if (idx !== -1) {
                grp.chats.splice(idx, 1);
                try { await apiPost('/api/groups/edit', grp); } catch {}
            }
        }
    } else {
        await apiPost('/api/chats/delete', {
            chatfile: `${item.chatId}.jsonl`,
            avatar_url: item.avatar,
        });
    }
}

/**
 * 原地渲染「全馆聊天存档体积排行 & 旧档直剪」子视图
 */
function renderAllChatsManagerView(body, footer, { onClose, onOpenArchiveTxt }) {
    const settings = getSettings();
    const workingTrimOptions = structuredClone(settings.trimOptions);
    const workingTagRules = structuredClone(settings.tagRules || []);

    const cacheFresh = Array.isArray(cachedArchives) && cachedArchivesEpoch === getArchiveCacheEpoch();
    let archives = cacheFresh ? cachedArchives : [];
    const selectedUids = new Set();
    let filterType = 'all'; // 'all' | 'stub' (0~1 楼空废档) | 'large' (>= 500 KB)
    let sortBy = 'size';
    let searchQuery = '';
    let rangeMode = 'full';
    let keepRecentCount = 20;
    let customRangeStr = '0-50';
    let scanning = false;
    let abortScan = false;
    let busy = false;
    let hasScanned = cacheFresh;
    const ARCHIVE_PAGE_SIZE = 120;
    let archiveRenderLimit = ARCHIVE_PAGE_SIZE;

    body.replaceChildren();
    footer.replaceChildren();

    const stage = document.createElement('div');
    stage.className = 'sts-view-stage';

    const chatCard = document.createElement('div');
    chatCard.className = 'sts-card';

    const headRow = document.createElement('div');
    headRow.className = 'sts-row';
    headRow.style.justifyContent = 'space-between';
    headRow.innerHTML = `<strong class="sts-section-title" style="margin:0;"><i class="fa-solid fa-ranking-star"></i>存档体积排行</strong>`;

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'sts-btn sts-btn-sm';
    scanBtn.textContent = hasScanned ? '重新扫描' : '开始扫描';
    headRow.appendChild(scanBtn);
    chatCard.appendChild(headRow);

    const progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'margin:8px 0;display:none;';
    const progressBar = document.createElement('progress');
    progressBar.style.width = '100%';
    const progressText = document.createElement('div');
    progressText.className = 'sts-hint';
    progressText.style.marginTop = '2px';
    progressWrap.append(progressBar, progressText);
    chatCard.appendChild(progressWrap);

    const filterTabs = document.createElement('div');
    filterTabs.className = 'sts-tabs';
    chatCard.appendChild(filterTabs);

    const filterRow = document.createElement('div');
    filterRow.className = 'sts-toolbar';
    const searchIn = document.createElement('input');
    searchIn.type = 'search';
    searchIn.className = 'sts-input sts-search';
    searchIn.placeholder = '搜索角色或存档名…';
    searchIn.oninput = () => {
        searchQuery = searchIn.value.trim().toLowerCase();
        archiveRenderLimit = ARCHIVE_PAGE_SIZE;
        renderArchiveList();
    };

    const sortSel = document.createElement('select');
    sortSel.className = 'sts-select';
    sortSel.innerHTML = `
        <option value="size">体积 ↓</option>
        <option value="floors">楼层 ↓</option>
        <option value="name">角色名</option>
    `;
    sortSel.onchange = () => {
        sortBy = sortSel.value;
        archiveRenderLimit = ARCHIVE_PAGE_SIZE;
        renderArchiveList();
    };

    const selAllBtn = document.createElement('button');
    selAllBtn.type = 'button';
    selAllBtn.className = 'sts-btn sts-btn-sm';
    selAllBtn.textContent = '全选';

    const selClearBtn = document.createElement('button');
    selClearBtn.type = 'button';
    selClearBtn.className = 'sts-btn sts-btn-sm';
    selClearBtn.textContent = '清空';

    filterRow.append(searchIn, sortSel, selAllBtn, selClearBtn);
    chatCard.appendChild(filterRow);

    const listEl = document.createElement('div');
    listEl.className = 'sts-list';
    listEl.style.maxHeight = '34vh';
    chatCard.appendChild(listEl);

    // 裁剪范围与折叠规则
    const scopeBox = document.createElement('div');
    scopeBox.style.cssText = 'margin-top:12px;padding-top:12px;border-top:1px solid var(--sts-border-soft);';

    const scopeRow = document.createElement('div');
    scopeRow.className = 'sts-form-grid';
    scopeRow.style.gridTemplateColumns = 'minmax(0, 2fr) minmax(0, 1fr)';

    const modeField = document.createElement('label');
    modeField.className = 'sts-field';
    modeField.innerHTML = '<span class="sts-field-label">裁剪范围</span>';
    const modeSel = document.createElement('select');
    modeSel.className = 'sts-select';
    modeSel.innerHTML = `
        <option value="full">整档全部楼层</option>
        <option value="keep_recent">保留最近 N 楼，裁剪更早的</option>
        <option value="custom">指定楼层区间</option>
    `;
    modeSel.value = rangeMode;
    modeField.appendChild(modeSel);

    const paramField = document.createElement('label');
    paramField.className = 'sts-field';
    const paramLabel = document.createElement('span');
    paramLabel.className = 'sts-field-label';
    paramField.appendChild(paramLabel);

    const keepIn = document.createElement('input');
    keepIn.type = 'number';
    keepIn.min = '1';
    keepIn.className = 'sts-input';
    keepIn.value = String(keepRecentCount);

    const customIn = document.createElement('input');
    customIn.type = 'text';
    customIn.className = 'sts-input';
    customIn.placeholder = '如 0-100, 150-200';
    customIn.value = customRangeStr;
    paramField.append(keepIn, customIn);

    const syncScopeInputs = () => {
        paramField.style.visibility = rangeMode === 'full' ? 'hidden' : '';
        keepIn.style.display = rangeMode === 'keep_recent' ? '' : 'none';
        customIn.style.display = rangeMode === 'custom' ? '' : 'none';
        paramLabel.textContent = rangeMode === 'custom' ? '楼层区间' : '保留最近楼层数';
    };
    syncScopeInputs();

    modeSel.onchange = () => {
        rangeMode = modeSel.value;
        syncScopeInputs();
    };
    keepIn.oninput = () => { keepRecentCount = Math.max(1, parseInt(keepIn.value, 10) || 1); };
    customIn.oninput = () => { customRangeStr = customIn.value; };

    scopeRow.append(modeField, paramField);
    scopeBox.appendChild(scopeRow);

    const ruleFold = document.createElement('details');
    const ruleSum = document.createElement('summary');
    ruleSum.textContent = '裁剪项与标签规则';
    const ruleBody = document.createElement('div');
    ruleBody.style.marginTop = '8px';
    ruleFold.append(ruleSum, ruleBody);
    scopeBox.appendChild(ruleFold);

    let ruleRendered = false;
    ruleFold.addEventListener('toggle', async () => {
        if (!ruleFold.open || ruleRendered) return;
        ruleRendered = true;
        const { renderTrimRuleConfigurator } = await import('./chat-slimmer.js');
        if (!ruleBody.isConnected) return;
        renderTrimRuleConfigurator(ruleBody, {
            trimOptions: workingTrimOptions,
            tagRules: workingTagRules,
            onChange: () => {
                const cleanOpts = structuredClone(workingTrimOptions);
                delete cleanOpts.dynamicExtraTargets;
                settings.trimOptions = cleanOpts;
                settings.tagRules = structuredClone(workingTagRules);
                saveSettings();
            },
        });
    });

    chatCard.appendChild(scopeBox);
    stage.appendChild(chatCard);
    body.appendChild(stage);

    const statusSpan = document.createElement('span');
    statusSpan.className = 'sts-footer-status';

    const footerActions = document.createElement('div');
    footerActions.className = 'sts-footer-actions';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sts-btn';
    closeBtn.textContent = '关闭';
    closeBtn.onclick = () => {
        abortScan = true;
        onClose?.();
    };

    const batchDeleteBtn = document.createElement('button');
    batchDeleteBtn.type = 'button';
    batchDeleteBtn.className = 'sts-btn sts-btn-danger';
    batchDeleteBtn.disabled = true;
    batchDeleteBtn.textContent = '删整档';
    batchDeleteBtn.title = '彻底删除选中的历史存档（角色当前默认存档自动保护跳过）';

    const batchTrimBtn = document.createElement('button');
    batchTrimBtn.type = 'button';
    batchTrimBtn.className = 'sts-btn sts-btn-primary';
    batchTrimBtn.disabled = true;
    batchTrimBtn.textContent = '裁剪内容';
    batchTrimBtn.title = '按下方「裁剪范围」与规则清理选中存档内的冗余内容';

    footerActions.append(closeBtn, batchDeleteBtn, batchTrimBtn);
    footer.append(statusSpan, footerActions);

    const isStubArchive = (a) => a.isEmpty || (Number(a.floors) || 0) <= 1;

    function refreshFilterTabs() {
        const stubCount = archives.filter(isStubArchive).length;
        const largeCount = archives.filter(a => a.sizeBytes >= 512 * 1024).length;
        filterTabs.replaceChildren();
        for (const [val, label, count, tip] of [
            ['all', '全部', archives.length, ''],
            ['stub', '空废档', stubCount, '只有 0~1 楼的存档，全选时自动跳过角色当前存档'],
            ['large', '≥500KB', largeCount, '体积不小于 500KB 的存档'],
        ]) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `sts-tab ${filterType === val ? 'active' : ''}`;
            btn.innerHTML = `<span>${label}</span><span class="sts-badge">${count}</span>`;
            if (tip) btn.title = tip;
            btn.onclick = () => {
                filterType = val;
                archiveRenderLimit = ARCHIVE_PAGE_SIZE;
                renderArchiveList();
            };
            filterTabs.appendChild(btn);
        }
    }

    function getVisibleArchives() {
        const filtered = archives.filter(a => {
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
        const active = getActiveChatTarget();
        return archives.filter((a) => {
            if (!selectedUids.has(a.uid) || a.isCurrentOfOwner) return false;
            if (active && active.chatId === a.chatId && active.isGroup === Boolean(a.isGroup)
                && (a.isGroup ? active.groupId === a.groupId : active.avatar === a.avatar)) {
                return false;
            }
            return true;
        });
    }

    function updateFooter() {
        const totalBytes = archives.reduce((s, a) => s + a.sizeBytes, 0);
        const selCount = selectedUids.size;
        const delTargets = getDeletableSelected();
        statusSpan.textContent = `${archives.length} 份存档 (${formatBytes(totalBytes)}) · 已选 ${selCount} 份`;
        batchTrimBtn.textContent = selCount > 0 ? `裁剪内容 (${selCount})` : '裁剪内容';
        batchTrimBtn.disabled = busy || scanning || selCount === 0;
        batchDeleteBtn.textContent = delTargets.length > 0 ? `删整档 (${delTargets.length})` : '删整档';
        batchDeleteBtn.disabled = busy || scanning || delTargets.length === 0;
    }

    function renderArchiveList() {
        refreshFilterTabs();
        listEl.replaceChildren();

        if (!hasScanned && !scanning) {
            const ctx = getSTContext();
            const cLen = Array.isArray(ctx?.characters) ? ctx.characters.length : 0;
            const gLen = Array.isArray(ctx?.groups) ? ctx.groups.length : 0;
            const readyBox = document.createElement('div');
            readyBox.className = 'sts-empty';
            readyBox.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:10px;padding:24px 12px;';
            const tip = document.createElement('div');
            tip.innerHTML = `共 <b>${cLen}</b> 个角色、<b>${gLen}</b> 个群聊<br><span class="sts-hint">扫描会读取全部聊天文件，结果在本次会话内缓存</span>`;
            const startBtn = document.createElement('button');
            startBtn.type = 'button';
            startBtn.className = 'sts-btn sts-btn-primary';
            startBtn.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i><span>扫描全馆存档</span>';
            startBtn.onclick = triggerScan;
            readyBox.append(tip, startBtn);
            listEl.appendChild(readyBox);
            updateFooter();
            return;
        }

        const visible = getVisibleArchives();
        if (!visible.length) {
            const empty = document.createElement('div');
            empty.className = 'sts-empty';
            empty.textContent = scanning ? '正在扫描全馆存档…' : (archives.length ? '当前筛选下没有匹配存档' : '暂无历史聊天存档');
            listEl.appendChild(empty);
            updateFooter();
            return;
        }

        const frag = document.createDocumentFragment();
        const slice = visible.length > archiveRenderLimit ? visible.slice(0, archiveRenderLimit) : visible;

        for (const item of slice) {
            const row = document.createElement('div');
            row.className = 'sts-list-item';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = selectedUids.has(item.uid);
            cb.disabled = busy;
            cb.onchange = () => {
                if (cb.checked) selectedUids.add(item.uid);
                else selectedUids.delete(item.uid);
                row.classList.toggle('is-selected', cb.checked);
                updateFooter();
            };

            const main = document.createElement('div');
            main.className = 'sts-list-main';
            main.style.cursor = 'pointer';
            main.onclick = () => {
                if (busy) return;
                cb.checked = !cb.checked;
                cb.onchange();
            };

            const sizeBadgeType = item.sizeBytes >= 5 * 1024 * 1024 ? 'danger' : item.sizeBytes >= 1024 * 1024 ? 'warn' : '';
            if (selectedUids.has(item.uid)) row.classList.add('is-selected');
            main.innerHTML = `
                <div class="sts-list-title">
                    <span>${escapeHtml(item.charName)}</span>
                    ${item.isGroup ? '<span class="sts-badge">群聊</span>' : ''}
                    <span class="sts-badge ${sizeBadgeType ? 'sts-badge-' + sizeBadgeType : ''}">${escapeHtml(item.sizeBytes > 0 ? formatBytes(item.sizeBytes) : item.sizeStr)}</span>
                    <span class="sts-badge">${item.floors} 楼</span>
                    ${item.isCurrentOfOwner ? `<span class="sts-badge sts-badge-em" title="角色/群聊当前指向的默认存档，批量删整档时自动保护跳过">当前档</span>` : ''}
                    ${item.resultNote ? `<span class="sts-badge sts-badge-${item.resultBad ? 'danger' : 'good'}">${escapeHtml(item.resultNote)}</span>` : ''}
                </div>
                <div class="sts-list-sub">${escapeHtml(item.chatId)}</div>
            `;

            const txtBtn = document.createElement('button');
            txtBtn.type = 'button';
            txtBtn.className = 'sts-btn sts-btn-sm sts-btn-ghost';
            txtBtn.title = '预览并导出纯净小说 TXT';
            txtBtn.innerHTML = '<i class="fa-solid fa-book-open"></i><span>TXT</span>';
            txtBtn.disabled = busy;
            txtBtn.onclick = (e) => {
                e.stopPropagation();
                onOpenArchiveTxt?.(item);
            };

            row.append(cb, main, txtBtn);
            frag.appendChild(row);
        }

        if (visible.length > archiveRenderLimit) {
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'sts-btn sts-btn-sm';
            moreBtn.style.cssText = 'width:100%;justify-content:center;margin-top:4px;';
            moreBtn.textContent = `加载更多（已显示 ${slice.length} / ${visible.length} 份存档）`;
            moreBtn.onclick = () => {
                archiveRenderLimit += ARCHIVE_PAGE_SIZE;
                renderArchiveList();
            };
            frag.appendChild(moreBtn);
        }

        listEl.appendChild(frag);
        updateFooter();
    }

    selAllBtn.onclick = () => {
        if (busy) return;
        for (const a of getVisibleArchives()) {
            // 在「0~1 楼空废档」视图下全选时自动跳过各角色当前默认存档，方便一键直接删废档
            if (filterType === 'stub' && a.isCurrentOfOwner) continue;
            selectedUids.add(a.uid);
        }
        renderArchiveList();
    };
    selClearBtn.onclick = () => {
        if (busy) return;
        selectedUids.clear();
        renderArchiveList();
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
        progressWrap.style.display = 'block';
        progressBar.value = 0;
        progressBar.max = 100;
        renderArchiveList();

        try {
            let lastUiAt = 0;
            const result = await scanAllTavernChats({
                concurrency: 6,
                shouldAbort: () => abortScan,
                onProgress: (done, total, foundCount) => {
                    const now = Date.now();
                    if (done < total && now - lastUiAt < 80) return;
                    lastUiAt = now;
                    progressBar.max = total || 1;
                    progressBar.value = done;
                    progressText.textContent = `扫描角色 ${done}/${total} · 已发现 ${foundCount} 份存档`;
                },
            });
            archives = result;
            hasScanned = true;
            archiveRenderLimit = ARCHIVE_PAGE_SIZE;
            // 中途停止/切走得到的是不完整结果，不写入全局缓存，下次进入可重扫
            if (!abortScan) {
                cachedArchives = result;
                cachedArchivesEpoch = getArchiveCacheEpoch();
            }
        } catch (err) {
            notify('error', `扫描存档失败：${err?.message || err}`);
        } finally {
            scanning = false;
            scanBtn.textContent = hasScanned ? '重新扫描' : '开始扫描';
            progressWrap.style.display = 'none';
            if (listEl.isConnected) renderArchiveList();
        }
    }

    scanBtn.onclick = triggerScan;

    batchDeleteBtn.onclick = async () => {
        if (busy || scanning) return;
        const targets = getDeletableSelected();
        if (!targets.length) return;
        const skippedProtected = selectedUids.size - targets.length;
        const previewHtml = targets.slice(0, 12)
            .map(t => `<li>${escapeHtml(t.charName)} · <code>${escapeHtml(t.chatId)}</code> (${t.floors} 楼)</li>`)
            .join('');
        const moreHtml = targets.length > 12 ? `<li>…等共 ${targets.length} 份存档</li>` : '';

        const ok = await confirmModal({
            title: '确认永久删除聊天存档',
            messageHtml: `即将彻底删除以下 <strong>${targets.length}</strong> 份历史聊天文件（不可恢复）：${skippedProtected > 0 ? `<br><span class="sts-hint">（已自动跳过 ${skippedProtected} 份角色当前默认存档）</span>` : ''}<ul style="margin:8px 0;padding-left:20px;max-height:160px;overflow:auto;">${previewHtml}${moreHtml}</ul>确认删除？`,
            confirmText: `确认删除 (${targets.length})`,
            danger: true,
        });
        if (!ok) return;

        busy = true;
        updateFooter();
        progressWrap.style.display = 'block';
        progressBar.max = targets.length;
        progressBar.value = 0;

        let deletedCount = 0;
        let freedBytes = 0;
        let failCount = 0;
        const deletedSet = new Set();

        try {
            for (let i = 0; i < targets.length; i++) {
                const t = targets[i];
                progressBar.value = i;
                progressText.textContent = `删除存档 (${i + 1}/${targets.length})：${t.charName} - ${t.chatId}`;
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
            }
            notify(
                failCount ? 'warning' : 'success',
                `已删除 ${deletedCount} 份聊天存档，释放约 ${formatBytes(freedBytes)}${failCount ? `（${failCount} 份跳过）` : ''}`,
            );
        } finally {
            busy = false;
            progressWrap.style.display = 'none';
            renderArchiveList();
        }
    };

    batchTrimBtn.onclick = async () => {
        if (busy || scanning || !selectedUids.size) return;
        if (rangeMode === 'custom' && !/\d/.test(customRangeStr)) {
            notify('warning', '请先填写有效的楼层区间，例如 0-100, 150-200');
            return;
        }
        const targets = archives.filter(a => selectedUids.has(a.uid));
        const scopeDesc = rangeMode === 'full'
            ? '整档全部楼层（0 ~ 末楼）'
            : rangeMode === 'keep_recent'
                ? `保留末尾最近 ${keepRecentCount} 楼，裁剪前面楼层`
                : `指定楼层区间 (${customRangeStr})`;

        const ok = await confirmModal({
            title: '确认批量裁剪',
            messageHtml: `即将裁剪选中的 <strong>${targets.length}</strong> 份存档：<br>范围：<strong>${escapeHtml(scopeDesc)}</strong><br><span class="sts-hint">直接覆盖原档，不生成备份。</span>`,
            confirmText: `确认裁剪 (${targets.length})`,
            danger: true,
        });
        if (!ok) return;

        busy = true;
        updateFooter();
        progressWrap.style.display = 'block';
        progressBar.max = targets.length;
        progressBar.value = 0;

        let successCount = 0;
        let failCount = 0;
        let totalSaved = 0;

        try {
            const { trimSavedChatFile } = await import('./chat-slimmer.js');
            for (let i = 0; i < targets.length; i++) {
                const t = targets[i];
                progressBar.value = i;
                progressText.textContent = `裁剪中 (${i + 1}/${targets.length})：${t.charName} - ${t.chatId}`;
                try {
                    const res = await trimSavedChatFile(t, {
                        scope: rangeMode === 'custom' ? 'custom' : 'all',
                        rangeText: customRangeStr,
                        protectRecentFloors: rangeMode === 'keep_recent' ? keepRecentCount : 0,
                        trimOptions: workingTrimOptions,
                        tagRules: workingTagRules,
                    });
                    t.resultBad = false;
                    if (res.changedFloors > 0) {
                        successCount++;
                        totalSaved += res.savedBytes;
                        t.sizeBytes = Math.max(0, t.sizeBytes - res.savedBytes);
                        t.resultNote = `−${formatBytes(res.savedBytes)} (${res.changedFloors}楼)`;
                    } else {
                        t.resultNote = '已干净';
                    }
                } catch (err) {
                    failCount++;
                    t.resultBad = true;
                    t.resultNote = `跳过: ${err?.message || err}`;
                }
                await nextFrame();
            }
            if (cachedArchives === archives) {
                cachedArchivesEpoch = getArchiveCacheEpoch();
            }
            progressBar.value = targets.length;
            notify(
                failCount ? 'warning' : 'success',
                `清理完成：处理 ${successCount} 份存档，累计释放 ${formatBytes(totalSaved)}${failCount ? `；${failCount} 份失败已跳过` : ''}`,
            );
        } finally {
            busy = false;
            progressWrap.style.display = 'none';
            renderArchiveList();
        }
    };

    renderArchiveList();

    return () => { abortScan = true; };
}

/**
 * 打开或平滑切换单窗口瘦身总控台
 * @param {string | { initialTab?: string }} [arg='chats']
 */
export function openSlimmerDashboard(arg = 'chats') {
    const requestedTab = typeof arg === 'string' ? arg : (arg?.initialTab || 'chats');

    // 若总控台已打开，直接平滑切换到目标标签页，绝不重复弹窗！
    if (activeHubController) {
        activeHubController.switchTo(requestedTab);
        return;
    }

    const hasActiveChat = Boolean(getActiveChatTarget());
    // 侧栏分组导航：会话 / 资产 / 维护
    const navGroups = [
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

    const { navSlot, body, footer, close } = openModal({
        id: 'sts-hub-overlay',
        title: '<i class="fa-solid fa-broom"></i><span>酒馆瘦身管家</span>',
        size: 'hub',
        withNavSlot: true,
        onClose: () => {
            closed = true;
            try { cleanupCurrentView?.(); } catch {}
            cleanupCurrentView = null;
            activeHubController = null;
        },
    });

    const tabButtons = new Map();
    navGroups.forEach((group, gi) => {
        if (gi > 0) {
            const sep = document.createElement('span');
            sep.className = 'sts-hub-sep';
            navSlot.appendChild(sep);
        }
        const head = document.createElement('div');
        head.className = 'sts-hub-group';
        head.textContent = group.label;
        navSlot.appendChild(head);
        for (const item of group.items) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sts-hub-tab';
            btn.innerHTML = `<i class="fa-solid ${item.icon}"></i><span>${item.label}</span>`;
            btn.onclick = () => switchTo(item.id);
            navSlot.appendChild(btn);
            tabButtons.set(item.id, btn);
        }
    });

    // 每次切换递增序号：异步视图（如插件体检、世界书扫描）加载期间若用户已切到别的标签，旧视图的晚到渲染必须作废
    let switchSeq = 0;

    /**
     * 为每次切换创建独立的 display:contents 包装层：旧视图异步完成后只会写入已脱离文档的旧包装层，
     * 绝不会覆盖新标签页内容；display:contents 保证不影响 body 滚动与 footer 的 flex 布局
     */
    function mountFreshViewSlots() {
        const viewBody = document.createElement('div');
        viewBody.style.display = 'contents';
        const viewFooter = document.createElement('div');
        viewFooter.style.display = 'contents';
        body.replaceChildren(viewBody);
        footer.replaceChildren(viewFooter);
        return { viewBody, viewFooter };
    }

    async function switchTo(tabId, extraPayload = null) {
        if (closed) return;
        const isArchiveTxt = tabId === 'archive_txt' && Boolean(extraPayload);
        // 若未打开具体聊天但请求了 current_chat / novel_txt，自动回退到全馆存档；未知标签同样回退
        const targetId = isArchiveTxt
            ? 'chats'
            : (tabButtons.has(tabId) ? tabId : 'chats');

        const mySeq = ++switchSeq;
        try { cleanupCurrentView?.(); } catch {}
        cleanupCurrentView = null;

        for (const [id, btn] of tabButtons) {
            const isActive = id === targetId;
            btn.classList.toggle('active', isActive);
            if (isActive) {
                btn.scrollIntoView?.({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
            }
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
                    case 'current_chat': {
                        const { renderCurrentChatSlimmerView } = await import('./chat-slimmer.js');
                        if (mySeq !== switchSeq || closed) return;
                        cleanup = renderCurrentChatSlimmerView(viewBody, viewFooter, {
                            ...common,
                            onStateChanged: () => refreshQuickInputBarButtons(false),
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
                        cleanup = await renderRegexCleanupView(viewBody, viewFooter, common);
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
                        cleanup = await renderPluginDoctorView(viewBody, viewFooter, common);
                        break;
                    }
                    case 'chats':
                    default:
                        cleanup = renderAllChatsManagerView(viewBody, viewFooter, {
                            ...common,
                            onOpenArchiveTxt: (archiveItem) => switchTo('archive_txt', archiveItem),
                        });
                        break;
                }
            }
            if (typeof cleanup === 'function') {
                // 若期间已切走，立即执行旧视图清理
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
