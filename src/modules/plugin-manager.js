import { escapeHtml, formatBytes, getSTContext, isGenerating, notify, safeAsync } from '../core/context.js';
import { editHelperScripts, helperRows } from '../core/helper-scripts.js';
import { getSettings, saveSettings } from '../core/settings.js';
import { classify, groupRows, movePlugins, setProtection } from '../core/plugin-groups.js';
import { actionBusy, cacheKey, cleanupTarget, currentEntries, execute, titles, rememberOwners, scanResidues, removeResidue } from '../core/plugin-actions.js';
import { comparePluginSizes, refreshPluginResources, scanAllInstalledExtensions } from '../core/plugin-scan.js';
import { deleteScanSnapshot, readScanSnapshot, writeScanSnapshot } from '../core/scan-store.js';
import { confirmModal, openModal, renderManualScanStandby } from '../core/ui-modal.js';

function el(parent, tag, text = '', cls = '') {
    const node = document.createElement(tag);
    node.className = cls;
    node.textContent = text;
    parent.append(node);
    return node;
}
const bar = parent => el(parent,'div','','sts-pm-bar');
const managed = e => e.isThirdParty && !e.isSelf;
function button(parent, title, fn, cls = '') {
    const b = el(parent,'button',title,'sts-btn sts-btn-sm ' + cls);
    b.type = 'button';
    b.onclick = safeAsync(fn, title + '失败');
    return b;
}
function select(parent, label, choices, value, fn, persistent = false) {
    const menu = el(parent,'select','','sts-pm-select');
    menu.setAttribute('aria-label', label);
    for (const [id, name] of choices) menu.add(new Option(name,id));
    menu.value = value;
    menu.onchange = safeAsync(() => {
        const id = menu.value;
        if (persistent) return fn(id);
        menu.value = value;
        if (id !== value) return fn(id);
    });
    return menu;
}

export async function renderPluginManagerView(body, footer, {onCount = () => {}} = {}) {
    let stopped = false, snapshot, standby, pending = false, reload = false;
    let view = 'all', filter = '', query = '', sort = 'name', category = '';
    const chosen = new Set(), collapsed = new Set();
    const active = () => !stopped && body.isConnected;
    const prefs = getSettings();
    const locked = e => prefs.pluginLocks.includes(e.rawName);
    const copy = async extra => (await import('./perf-report.js')).copyDiagnosis(undefined,extra);
    const foot = () => {
        footer.replaceChildren();
        const row = bar(footer);
        if (reload) button(row,'刷新酒馆',() => location.reload(),'sts-btn-primary');
        if (!reload) button(row,'分组排查',diagnose);
        button(row,'复制诊断报告',() => copy());
    };
    async function diagnose() {
        if (pending || actionBusy()) return;
        const {showGroupCheck} = await import('./group-check-view.js');
        if (!active()) return;
        body.replaceChildren();
        footer.replaceChildren();
        const panel = el(body,'div','','sts-group-check');
        const row = bar(footer);
        let history;
        if (!prefs.groupCheck) button(row,'返回管理',render);
        button(row,'复制诊断报告',() => copy(history?.()));
        showGroupCheck(panel,currentEntries,snapshot?.rows || [],actionBusy,fn => {history = fn;});
    }
    function startScan(retry = false) {
        if (pending || actionBusy()) return;
        foot();
        standby = renderManualScanStandby(body,{
            summaryHtml:'查看第三方拓展和酒馆助手脚本，检查本页加载的文件、保存的设置和卸载残留。扫描不会改变开关。',
            onStart:async ({progress,shouldAbort}) => {
                pending = true;
                try {
                    const {extensions} = await scanAllInstalledExtensions({
                        includeFootprint:true, preferFreshDiscover:true, strict:true, shouldAbort,
                        onProgress:(done,total,label) => progress.update(done,total,label),
                    });
                    if (shouldAbort()) return;
                    const rows = classify(extensions.filter(managed));
                    const readOnly = extensions.filter(e => e.isThirdParty && e.isSelf)
                        .map(e => ({...e, category:'管家自身'}));
                    // 保留固定规则的归属证据，不因清单暂时缺项改写分组和保护。
                    progress.show('正在保存扫描结果…');
                    rememberOwners(extensions);
                    snapshot = {rows, readOnly, at:Date.now()};
                    chosen.clear();
                    category = '';
                    collapsed.clear();
                    await writeScanSnapshot(cacheKey,snapshot);
                } catch (err) {
                    if (shouldAbort()) return;
                    if (!snapshot) throw err;
                    notify('warning','重新扫描失败，已保留上次结果。' + err.message);
                } finally {
                    pending = false;
                    if (active() && snapshot) render();
                }
            },
        });
        if (retry) standby.trigger();
    }

    function changeGroup(group, direction) {
        const groups = prefs.pluginGroups;
        const i = groups.indexOf(group);
        const j = i + direction;
        if (i < 0 || j < 0 || j >= groups.length) return;
        [groups[i],groups[j]] = [groups[j],groups[i]];
        saveSettings();
        render();
    }
    function nameGroup(group) {
        const dialog = openModal({title:group ? '重命名分组' : '新建分组', size:'compact'});
        const input = el(dialog.body,'input','','text_pole');
        input.placeholder = '分组名称';
        input.setAttribute('aria-label', input.placeholder);
        input.value = group?.name || '';
        input.maxLength = 40;
        button(dialog.footer,'取消',dialog.close);
        const submit = button(dialog.footer,'保存分组',() => {
            const name = input.value.trim();
            if (!name || name === '未分组' || prefs.pluginGroups.some(g => g !== group && g.name === name)) {
                return notify('warning','请填写不重复的分组名称。');
            }
            if (group) group.name = name;
            else prefs.pluginGroups.push({id:'g-' + Date.now(), name, plugins:[]});
            saveSettings();
            dialog.close();
            render();
        },'sts-btn-primary');
        input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) submit.click(); };
        input.focus();
        input.select();
    }
    function move(ids, id) {
        prefs.pluginGroups = movePlugins(prefs.pluginGroups,ids,id);
        saveSettings();
        chosen.clear();
        render();
    }
    function protect(ids, value) {
        if (actionBusy() || prefs.groupCheck) return;
        prefs.pluginLocks = setProtection(prefs.pluginLocks,ids,value);
        chosen.clear();
        saveSettings();
        render();
    }
    async function run(action, rows) {
        if (reload || pending || actionBusy()) return;
        pending = true;
        try {
            const result = await execute(action, rows, active);
            if (!result || !active()) return;
            reload = result.reload;
            chosen.clear();
            snapshot.rows = snapshot.rows.filter(e => !result.removed.includes(e.rawName));
            const all = snapshot.rows.concat(snapshot.readOnly || []);
            for (const e of all) e.isDisabled = getSTContext().extensionSettings.disabledExtensions.includes(e.rawName);
            if (result.removed.length) {
                prefs.pluginGroups = movePlugins(prefs.pluginGroups, result.removed, null);
                saveSettings();
            }
            if (action === 'clean') {
                const {collectPluginFootprintMetrics} = await import('../core/plugin-scan.js');
                await collectPluginFootprintMetrics(all, () => !active());
                if (active()) await writeScanSnapshot(cacheKey,snapshot);
            }
            if (active()) render();
        } finally { pending = false; }
    }

    async function showResidues(root) {
        const here = () => active() && root.isConnected;
        el(root,'div','只清理曾核实插件版本、配置格式且当前已卸载的项目。其余名称可能来自酒馆本身或仍在使用的插件，已锁定。','sts-hint');
        if (reload) return;
        const status = el(root,'strong','正在核对安装清单和存储…');
        try {
            const {items,unavailable} = await scanResidues();
            if (!here()) return;
            const labels = {extensionSettings:'酒馆设置',localStorage:'浏览器本地存储',indexedDB:'浏览器数据库'};
            const ready = items.filter(i => i.value);
            status.textContent = '可清理 ' + ready.length + ' 项 · 锁定 ' + (items.length-ready.length) + ' 项';
            if (unavailable.length) el(root,'div','本次无法读取：' + unavailable.join('、'),'sts-hint');
            for (const item of ready) {
                const row = bar(root);
                el(row,'strong',item.owner + ' · ' + labels[item.store] + ' · ' + item.key);
                button(row,'清理残留',async () => {
                    if (await removeResidue(item,here) && here()) render();
                },'sts-btn-danger');
            }
            for (const [store,label] of Object.entries(labels)) {
                const lockedItems = items.filter(i => !i.value && i.store === store);
                if (!lockedItems.length) continue;
                const group = el(root,'details','','sts-pm-details');
                el(group,'summary','🔒 ' + label + ' · 只读 (' + lockedItems.length + ')');
                for (const item of lockedItems) el(group,'div',item.key + (item.owner ? ' · 可能来自 ' + item.owner : ''),'sts-pm-key');
            }
        } catch (err) {
            if (here()) status.textContent = '无法核实卸载残留，请重新扫描。' + err.message;
        }
    }

    async function editScripts(entries,action,root) {
        if (pending || reload || actionBusy()) return;
        const remove = action === 'delete';
        const verb = remove ? '删除' : action === 'enable' ? '启用' : '停用';
        const changes = entries.filter(e => remove || e.isDisabled === (action === 'enable'));
        if (!changes.length) return notify('info','所选脚本已经全部' + verb + '。');
        const helper = globalThis.TavernHelper;
        pending = true;
        try {
            const ok = await confirmModal({
                title:verb + '酒馆助手脚本 · ' + changes.length + ' 项',
                messageHtml:(remove ? '将删除下列脚本及其自带数据，无法撤销。文件夹和其他脚本会保留。' :
                        action === 'enable' ? '启用后脚本可能立即运行。不会自动开启脚本库或文件夹。' : '仅关闭下列脚本的开关，保留脚本和数据。') +
                    '<hr>' + changes.map(e => escapeHtml(e.folderSlug + ' / ' + e.displayName)).join('<br>'),
                confirmText:'确认' + verb, danger:remove, focusCancel:true,
            });
            if (!ok || !active() || !root.isConnected) return;
            try {
                await editHelperScripts(changes,action,helper,getSTContext(),() => {
                    if (!active() || !root.isConnected || helper !== globalThis.TavernHelper || actionBusy() ||
                        isGenerating() || getSettings().groupCheck ||
                        snapshot.rows.some(e => e.helper && getSettings().pluginLocks.includes(e.rawName)))
                        throw Error('助手已受保护或当前状态不允许修改。');
                });
                notify('success','已' + verb + ' ' + changes.length + ' 个脚本');
            } finally {
                if (active() && root.isConnected) render();
            }
        } finally { pending = false; }
    }

    function render() {
        if (!active()) return;
        if (!snapshot) return startScan();
        body.replaceChildren();
        foot();
        const root = el(body,'div','','sts-pm');
        const all = snapshot.rows.concat(snapshot.readOnly);
        const assistant = snapshot.rows.find(e => e.helper);
        const library = view === 'all' && (assistant || globalThis.TavernHelper)
            ? helperRows(globalThis.TavernHelper,getSTContext()) : {rows:[],unavailable:[]};
        const rows = view === 'all' ? all.concat(library.rows) : snapshot.rows;
        const scriptSelection = new Set();
        const canEdit = e => e.writable && !(assistant && locked(assistant));
        if (category && !rows.some(e => e.category === category)) category = '';
        onCount(snapshot.rows.length);
        const head = bar(root);
        el(head,'strong','第三方拓展 ' + all.length + ' · 停用 ' + all.filter(e => e.isDisabled).length +
            (view === 'all' ? ' · 酒馆助手脚本 ' + library.rows.length : ''));
        if (!reload) button(head,'重新扫描',() => startScan(true));
        el(root,'div',reload ? '开关或安装列表有变动，请刷新酒馆后继续。' :
            '扫描于 ' + new Date(snapshot.at).toLocaleString() + '。文件大小来自本页加载记录，设置和本地存储大小为估算，不含数据库。','sts-hint');
        const tabs = bar(root);
        const grouped = view === 'auto' || view === 'custom';
        const switchView = key => {
            if (pending || actionBusy() || view === key) return;
            view = key; chosen.clear(); category = ''; render();
        };
        for (const [key,name] of [['all','全部插件/拓展'],['auto','插件分组管理'],['residue','卸载残留']]) {
            const selected = key === 'auto' ? grouped : key === view;
            button(tabs,name,() => {if (!selected) switchView(key);},selected ? 'sts-btn-primary' : '');
        }
        if (view === 'residue') { void showResidues(root); return; }
        if (library.unavailable.length) el(root,'div','暂时无法读取：' + library.unavailable.join('、') + '。请检查酒馆助手是否已启用并加载。','sts-hint');
        if (grouped) {
            const modes = bar(root);
            for (const [key,name] of [['auto','扫描分组'],['custom','自定义分组']])
                button(modes,name,() => switchView(key),view === key ? 'sts-btn-primary' : '');
            if (view === 'custom') button(modes,'＋ 新建分组',() => nameGroup());
        }
        if (view === 'auto') el(root,'div','自动分类仅供参考，重新扫描时更新，不改变自定义分组。','sts-hint');
        const tools = bar(root);
        const search = el(tools,'input','','text_pole');
        search.type = 'search';
        search.placeholder = '搜索插件或拓展';
        search.value = query;
        function resetSelection() { chosen.clear(); scriptSelection.clear(); draw(); }
        search.oninput = () => {query = search.value; resetSelection();};
        // 筛选和排序只重绘列表，避免向助手重复请求整棵脚本树。
        select(tools,'状态',[['','全部状态'],['on','启用'],['off','停用'],['kept','停用有数据'],['lock','已保护']],filter,v => {filter=v; resetSelection();},true);
        select(tools,'类型',[['','全部类型'],...[...new Set(rows.map(e => e.category))].map(x => [x,x])],category,v => {category=v; resetSelection();},true);
        select(tools,'排序',[['name','名称'],['resource_desc','加载文件大小 ↓'],['data_desc','存储占用 ↓']],sort,v => {sort=v;draw();},true);
        const batch = bar(root);
        const list = el(root,'div','','sts-pm-list');
        function draw() {
            batch.replaceChildren();
            list.replaceChildren();
            const selected = snapshot.rows.filter(e => chosen.has(e.rawName));
            if (selected.length || scriptSelection.size) {
                button(batch,'清空选择',resetSelection);
            }
            if (selected.length && !reload) {
                select(batch,'批量操作',[['','拓展操作 (' + selected.length + ')'],['lock','保护'],['unlock','解除保护'],...Object.entries(titles)],'',action => {
                    if (action === 'lock' || action === 'unlock') return protect(chosen,action === 'lock');
                    return run(action,selected);
                });
                if (view === 'custom') select(batch,'移动分组',[['','移动到…'],['none','未分组'],...prefs.pluginGroups.map(g => [g.id,g.name])],'',id => move(chosen,id));
            }
            if (scriptSelection.size && !reload) {
                select(batch,'批量脚本操作',[['','脚本操作 (' + scriptSelection.size + ')'],['enable','启用'],['disable','停用'],['delete','删除']],'',
                    action => editScripts([...scriptSelection],action,root));
            }
            const matches = rows.filter(e => {
                const f = e.footprint || {};
                const kept = f.totalDataBytes > 0 || f.indexedDbNames?.length;
                return (!category || e.category === category) &&
                    (!filter || ({on:!e.isDisabled,off:e.isDisabled,kept:e.isDisabled && kept,lock:locked(e)})[filter]) &&
                    (e.displayName + ' ' + e.folderSlug + ' ' + e.category).toLowerCase().includes(query.trim().toLowerCase());
            }).sort((a,b) => comparePluginSizes(a,b,sort));
            if (!selected.length && !reload && filter === 'kept' && matches.some(managed))
                button(batch,'一键清理当前列表',() => run('clean',matches.filter(managed)));
            if (!matches.length) el(list,'div','没有匹配的插件','sts-empty');
            for (const group of groupRows(matches,view,prefs.pluginGroups)) {
                const ids = group.scripts ? group.rows.filter(canEdit) : group.rows.filter(managed).map(e => e.rawName);
                const selection = group.scripts ? scriptSelection : chosen;
                const g = group.id && prefs.pluginGroups.find(x => x.id === group.id);
                const key = view + (group.id || group.name);
                const section = el(list,'section','','sts-pm-section');
                const header = bar(section);
                header.classList.add('sts-pm-header');
                const check = el(header,'input');
                check.type = 'checkbox';
                check.setAttribute('aria-label',group.scripts ? '选择本组当前显示的脚本' : '选择本组当前显示的插件');
                check.disabled = reload || !ids.length;
                check.checked = ids.length > 0 && ids.every(id => selection.has(id));
                check.indeterminate = !check.checked && ids.some(id => selection.has(id));
                check.onchange = () => { for (const id of ids) check.checked ? selection.add(id) : selection.delete(id); draw(); };
                check.title = group.scripts ? '选择当前显示的可修改脚本' : '仅选择可管理的第三方插件';
                const toggle = el(header,'button',group.name + ' (' + group.rows.length + ')','sts-pm-toggle');
                toggle.type = 'button';
                toggle.setAttribute('aria-expanded',String(!collapsed.has(key)));
                toggle.onclick = () => {
                    const hide = !collapsed.has(key);
                    if (hide) collapsed.add(key); else collapsed.delete(key);
                    const index = Array.from(list.children).indexOf(section);
                    draw();
                    list.children[index]?.querySelector('.sts-pm-toggle')?.focus({preventScroll:true});
                };
                header.onclick = event => { if (event.target === header) toggle.click(); };
                const count = group.rows.filter(e => managed(e) && locked(e)).length;
                if (ids.length && view !== 'all') button(header,count === ids.length ? '解除整组保护' : '保护本组 ' + count + '/' + ids.length,() => protect(ids,count !== ids.length));
                if (g) select(header,'管理分组',[['','管理分组'],['rename','重命名'],['up','上移'],['down','下移'],['delete','删除分组']],'',async action => {
                    if (action === 'rename') return nameGroup(g);
                    if (action !== 'delete') return changeGroup(g,action === 'up' ? -1 : 1);
                    if (await confirmModal({title:'删除分组',messageHtml:'组内插件将移回未分组，保护状态保持不变，不会卸载插件。'})) {
                        prefs.pluginGroups = prefs.pluginGroups.filter(x => x !== g);
                        saveSettings();
                        render();
                    }
                });
                if (collapsed.has(key)) continue;
                for (const e of group.rows) {
                    const row = el(section,'div','','sts-pm-row');
                    const line = bar(row);
                    if (managed(e) || e.scriptType) {
                        const id = e.scriptType ? e : e.rawName;
                        const cb = el(line,'input');
                        cb.type = 'checkbox';
                        cb.setAttribute('aria-label','选择 ' + e.displayName);
                        cb.disabled = reload || Boolean(e.scriptType && !canEdit(e));
                        cb.checked = selection.has(id);
                        cb.onchange = () => {cb.checked ? selection.add(id) : selection.delete(id);draw();};
                    }
                    el(line,'strong',e.displayName);
                    if (e.scriptType) {
                        el(line,'span',e.isDisabled ? '脚本已关闭' : '脚本已开启','sts-hint');
                        el(row,'div',[e.folderSlug,e.libraryOff && '脚本库已关闭',e.folderOff && '文件夹已关闭'].filter(Boolean).join(' · '),'sts-hint');
                        if (reload) continue;
                        if (assistant && locked(assistant)) el(row,'small','酒馆助手已保护','sts-hint');
                        else if (!e.writable) el(row,'small','无法确认脚本身份或助手不支持修改，仅供查看。','sts-hint');
                        else {
                            const ops = bar(row);
                            button(ops,e.isDisabled ? '启用' : '停用',() => editScripts([e],e.isDisabled ? 'enable' : 'disable',root));
                            button(ops,'删除',() => editScripts([e],'delete',root),'sts-btn-danger');
                        }
                        continue;
                    }
                    el(line,'span',e.isDisabled ? '已停用' : '启用','sts-hint');
                    const f = e.footprint || {};
                    el(row,'div',[e.version && 'v' + e.version.replace(/^v/i,''),e.category,
                        f.resourceBytes > 0 ? '本页加载文件 ' + formatBytes(f.resourceBytes) : '',
                        f.settingsBytes > 0 ? '酒馆设置约 ' + formatBytes(f.settingsBytes) : '',
                        f.localStorageBytes > 0 ? '浏览器本地存储约 ' + formatBytes(f.localStorageBytes) : '',
                        f.indexedDbNames?.length ? '可能使用 ' + f.indexedDbNames.length + ' 个数据库' : ''].filter(Boolean).join(' · '),'sts-hint');
                    const details = el(row,'details','','sts-pm-details');
                    el(details,'summary',managed(e) ? '数据与清理范围' : '管家信息 · 只读');
                    el(details,'div',e.rawName + (e.type === 'global' ? ' · 全局安装' : ''));
                    if (!f.resourceBytes) el(details,'div','浏览器没有提供本页加载文件的大小。');
                    if (e.isThirdParty && !f.totalDataBytes && !f.indexedDbNames?.length)
                        el(details,'div','未匹配到此插件的设置、浏览器存储键或数据库。');
                    for (const [label,keys,bytes] of [
                        ['酒馆设置',f.matchedSettingKeys,f.settingsBytes],
                        ['本地存储',f.matchedLsKeys,f.localStorageBytes],
                        ['数据库',f.indexedDbNames],
                    ]) {
                        if (keys?.length) el(details,'div',label + (bytes > 0 ? '（约 ' + formatBytes(bytes) + '）' : '') + ' · ' + keys.join('、'));
                    }
                    if (!managed(e)) continue;
                    const clean = cleanupTarget(e,snapshot.rows,getSTContext());
                    el(details,'div',e.helper ? '在「酒馆助手脚本」组内勾选脚本，可批量启停或删除。' :
                        clean?.native ? '由插件的原生小扫把决定清理范围，需单独执行。' :
                        clean ? '仅允许清理 ' + clean.key + '，执行前会再次核对版本与配置结构。' :
                        '没有可安全清理的项目。');
                    const ops = bar(row);
                    button(ops,locked(e) ? '已保护 · 解锁' : '保护',() => protect([e.rawName],!locked(e)));
                    if (e.ambiguous || !['local','global'].includes(e.type)) {
                        el(ops,'small','安装位置无法确认，请在酒馆扩展管理中核对。');
                        continue;
                    }
                    if (reload || locked(e)) continue;
                    button(ops,e.isDisabled ? '启用' : '停用',() => run(e.isDisabled ? 'enable' : 'disable',[e]));
                    if (clean) button(ops,clean.native ? '🧹 原生清理' : '清理配置',() => run('clean',[e]));
                    button(ops,'卸载',() => run('uninstall',[e]),'sts-btn-danger');
                }
            }
        }
        draw();
    }

    // 仅在打开管理时淘汰旧版能力缓存，不改动其他模块的快照。
    try {
        localStorage.removeItem('st_slimmer_ext_caps_v1');
        sessionStorage.removeItem('st_slimmer_comparison_v1');
    } catch { /* 浏览器存储不可用 */ }
    for (const key of ['plugins_v3','storage_browser_v1','storage_settings_v1']) deleteScanSnapshot(key).catch(()=>{});
    if (prefs.groupCheck) await diagnose();
    else {
        const record = await readScanSnapshot(cacheKey);
        if (active() && Array.isArray(record?.data?.rows) && Array.isArray(record.data.readOnly)) {
            snapshot = record.data;
            snapshot.readOnly = snapshot.readOnly.filter(e => e.isThirdParty && e.isSelf);
            const disabled = getSTContext()?.extensionSettings?.disabledExtensions;
            const all = snapshot.rows.concat(snapshot.readOnly);
            for (const e of all) if (Array.isArray(disabled)) e.isDisabled = disabled.includes(e.rawName);
            refreshPluginResources(all);
        }
        render();
    }
    return () => {stopped = true; standby?.abort();};
}

export async function openPluginManagerModal() {
    let dispose;
    const {body,footer,close} = openModal({id:'sts-modal-manager',title:'插件管理',size:'wide',onClose:() => dispose?.()});
    dispose = await renderPluginManagerView(body,footer);
    return {close};
}
