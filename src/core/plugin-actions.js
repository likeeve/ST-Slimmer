import { apiPost, escapeHtml, getSTContext, isGenerating, notify, safeImport } from './context.js';
import { getSettings, saveSettings } from './settings.js';
import { confirmModal, openModal } from './ui-modal.js';
import { needsReload, saveConfirmed, savingCheck } from './group-save.js';
import { planActions } from './plugin-groups.js';
import { scanAllInstalledExtensions, CORE_EXTENSION_SETTING_KEYS, SYSTEM_PROTECTED_IDB_RE, createPluginStorageOwnershipMatcher, normPluginKey } from './plugin-scan.js';
import { deleteScanSnapshot, SCAN_CACHE_DB_NAME } from './scan-store.js';
import { uninstalledRawNames } from './plugin-inventory.js';

export const cacheKey = 'plugin_manager_v1';
export const titles = {enable:'启用', disable:'停用', clean:'清理数据', uninstall:'卸载'};
let executing = false;
export const actionBusy = () => executing;
const extensions = () => safeImport('../../../../../extensions.js');

export async function currentEntries() {
    const {extensions:list} = await scanAllInstalledExtensions({preferFreshDiscover:true, strict:true});
    if (!list.length || !Array.isArray(getSTContext()?.extensionSettings?.disabledExtensions)) throw Error('无法确认当前插件开关');
    return list.map(e => ({...e, protected:getSettings().pluginLocks.includes(e.rawName)}));
}

// 仅限已核实的版本与固定结构。任何未知字段或版本均不授权删除。
const rules = [
    {slug:'Extension-TopInfoBar', version:'1.0.0', repo:'SillyTavern/Extension-TopInfoBar',
        store:'localStorage', key:'topBarPanelsState', keys:['sidebarVisible','connectionProfilesVisible']},
    {slug:'ST-Extension-Cleanup-World-Lorebook', version:'1.5.3', repo:'Nythyl/ST-Extension-Cleanup-World-Lorebook',
        store:'extensionSettings', key:'world-info-cleanup',
        keys:['enabled','showConfirmation','forceLoadCharacterData','autoReplaceWorldOnImport','autoUpdateOnRename','autoPreloadForBulkEdit']},
];

const repo = url => String(url || '').split(/[?#]/)[0].replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();

export function cleanupTarget(e, list, ctx, host = globalThis) {
    if (e.helper || e.isSelf || e.ambiguous || e.manifestMissing || !e.isThirdParty || !['local','global'].includes(e.type)) return;
    if (e.cleanHook) return {native:true, key:'酒馆原生小扫把'};
    const rule = rules.find(r => e.rawName === 'third-party/' + r.slug && e.version === r.version &&
        e.jsEntry === 'index.js' && e.homePage === 'https://github.com/' + r.repo);
    if (!rule) return;
    if (list.some(other => other !== e && repo(other.homePage) === repo(e.homePage))) return;
    return fixedTarget(rule,ctx,host);
}

function fixedTarget(rule,ctx,host) {
    try {
        const settings = rule.store === 'extensionSettings';
        const store = settings ? ctx.extensionSettings : host.localStorage;
        const value = settings ? store[rule.key] : JSON.parse(store.getItem(rule.key));
        if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
            Object.keys(value).length !== rule.keys.length || !rule.keys.every(k => typeof value[k] === 'boolean' && Object.hasOwn(value,k))) return;
        return {key:rule.key, store, settings, value:JSON.stringify(value)};
    } catch { return; }
}

// 只记住核实过的固定规则编号。账号设置中不保存扫描到的键值或未知项。
const ruleId = r => r.repo + '@' + r.version;
const related = (r,e) => repo(e.homePage) === repo('https://github.com/' + r.repo) ||
    normPluginKey(e.folderSlug) === normPluginKey(r.slug) ||
    [e.folderSlug,e.displayName].some(name => normPluginKey(name) === normPluginKey(r.key));

export function verifiedOwners(entries, previous, ctx, host = globalThis) {
    return rules.filter(r => {
        const candidates = entries.filter(e => related(r,e));
        if (!candidates.length) return previous.includes(ruleId(r));
        return candidates.length === 1 && cleanupTarget(candidates[0],entries,ctx,host)?.key === r.key;
    }).map(ruleId);
}

export function rememberOwners(entries) {
    const prefs = getSettings();
    const before = Array.isArray(prefs.verifiedPluginOwners) ? prefs.verifiedPluginOwners : [];
    const next = verifiedOwners(entries,before,getSTContext());
    if (JSON.stringify(before) !== JSON.stringify(next)) {
        prefs.verifiedPluginOwners = next;
        saveSettings();
    }
}

// 名称匹配只用于排除在用项。未知键不取值，数据库不打开、不删除。
export async function residueList(entries, prefs, ctx, host = globalThis, loaded = []) {
    const matcher = createPluginStorageOwnershipMatcher(entries);
    const items = [], unavailable = [];
    const owners = Array.isArray(prefs.verifiedPluginOwners) ? prefs.verifiedPluginOwners : [];
    function add(store,key) {
        const r = rules.find(rule => rule.store === store && rule.key === key);
        const item = {store,key,owner:r?.slug};
        if (r && owners.includes(ruleId(r)) && !entries.some(e => related(r,e)) &&
            Array.isArray(loaded) && !loaded.includes('third-party/' + r.slug) &&
            !prefs.pluginLocks.includes('third-party/' + r.slug)) {
            const target = fixedTarget(r,ctx,host);
            if (target) item.value = target.value;
        }
        items.push(item);
    }
    for (const key of Object.keys(ctx.extensionSettings)) {
        if (!CORE_EXTENSION_SETTING_KEYS.has(key) && key !== 'ST-Slimmer' && !matcher.matchSettingOwner(key))
            add('extensionSettings',key);
    }
    try {
        const ls = host.localStorage;
        for (let i=0; i<ls.length; i++) {
            const key = ls.key(i);
            if (key && !/^st_slimmer_/i.test(key) && !matcher.matchLsOwner(key)) add('localStorage',key);
        }
    } catch { unavailable.push('浏览器本地存储'); }
    try {
        for (const {name} of await host.indexedDB.databases()) {
            if (name && name !== SCAN_CACHE_DB_NAME && !SYSTEM_PROTECTED_IDB_RE.test(name) && !matcher.matchIdbOwner(name))
                add('indexedDB',name);
        }
    } catch { unavailable.push('浏览器数据库'); }
    return {items,unavailable};
}

export async function scanResidues() {
    const entries = await currentEntries();
    const mod = await extensions();
    rememberOwners(entries);
    return residueList(entries,getSettings(),getSTContext(),globalThis,mod?.extensionNames ?? null);
}

export async function removeResidue(item,active) {
    if (executing || !item.value) return;
    const rule = rules.find(r => r.key === item.key && r.store === item.store);
    if (!rule) return;
    executing = true;
    try {
        guard();
        const confirmed = await confirmModal({
            title:'清理卸载残留',
            messageHtml:escapeHtml(rule.slug + ' · ' + rule.key) + '<br>' +
                (rule.store === 'localStorage' ? '将删除此浏览器中本站共享的设置，可能影响同站其他账号。' : '将删除当前账号的这项酒馆配置。') +
                '此操作无法撤销。',
            confirmText:'确认清理残留',danger:true,
        });
        if (!confirmed || !active()) return;
        await invalidate();
        const mod = await extensions();
        const entries = await currentEntries();
        const ctx = getSTContext(), prefs = getSettings();
        const matcher = createPluginStorageOwnershipMatcher(entries);
        const claimed = rule.store === 'localStorage' ? matcher.matchLsOwner(rule.key) : matcher.matchSettingOwner(rule.key);
        const target = fixedTarget(rule,ctx,globalThis);
        guard();
        if (!active()) return;
        if (!Array.isArray(prefs.verifiedPluginOwners) || !prefs.verifiedPluginOwners.includes(ruleId(rule)) ||
            prefs.pluginLocks.includes('third-party/' + rule.slug) || entries.some(e => related(rule,e)) ||
            !Array.isArray(mod?.extensionNames) || mod.extensionNames.includes('third-party/' + rule.slug) ||
            claimed || !target || target.value !== item.value)
            throw Error('插件仍在本页加载、已受保护或数据已变化，请刷新酒馆后重新扫描。');
        await clearTarget(target,ctx);
        prefs.verifiedPluginOwners = prefs.verifiedPluginOwners.filter(id => id !== ruleId(rule));
        saveSettings();
        notify('success','已清理 ' + rule.key);
        return true;
    } finally { executing = false; }
}

async function save(ctx) {
    const direct = ctx.saveSettings || (await safeImport('../../../../../../script.js'))?.saveSettings;
    // 酒馆会捕获网络错误并正常返回，仍需等 SETTINGS_UPDATED。
    await saveConfirmed(direct ? {...ctx, saveSettings:direct.bind(ctx)} : ctx);
}

async function clearTarget(target, ctx) {
    if (!target.settings) {
        target.store.removeItem(target.key);
        if (target.store.getItem(target.key) !== null) throw Error('存储仍存在');
        return;
    }
    const old = target.store[target.key];
    delete target.store[target.key];
    try { await save(ctx); }
    catch (err) {
        if (!Object.hasOwn(target.store, target.key)) target.store[target.key] = old;
        throw err;
    }
}

function guard() {
    if (needsReload()) throw Error('排查开关已变，请先刷新酒馆。');
    if (isGenerating() || savingCheck() || getSettings().groupCheck) throw Error('请先结束生成或恢复分组排查开关。');
}

async function nativeBroom(e, active) {
    const find = () => [...document.querySelectorAll('.extensions_info .extension_block .btn_clean')]
        .find(b => b.dataset.name === '/' + e.folderSlug || b.dataset.name === e.rawName);
    if (!find()) document.getElementById('extensions_details')?.click();
    for (let i = 0; i < 40; i++) {
        if (!active()) return;
        const button = find();
        if (button) {
            guard();
            if (getSettings().pluginLocks.includes(e.rawName)) return;
            button.click(); // 由酒馆确认、执行插件钩子并决定何时刷新。
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    notify('warning','请打开酒馆扩展管理，点击该插件旁的小扫把。');
}

const invalidate = () => Promise.all([cacheKey,'storage_settings_v2','storage_browser_v2'].map(key => deleteScanSnapshot(key).catch(()=>{})));
const signature = e => JSON.stringify([e.rawName,e.type,e.version,e.homePage,e.jsEntry,e.cleanHook,e.deleteHook,e.isDisabled,e.dependencies]);

function confirmRemoval(options, details) {
    return new Promise(resolve => {
        const {body, footer, close} = openModal({title:options.title,size:'compact',onClose:() => resolve(null)});
        body.innerHTML = '<div class="sts-confirm-msg">' + options.messageHtml + '</div>';
        const label = document.createElement('label');
        const check = document.createElement('input');
        check.type = 'checkbox';
        label.append(check,' 同时清理以下项目（无法撤销） · ' + details.join('、'));
        body.append(label);
        const cancel = document.createElement('button'), ok = document.createElement('button');
        cancel.className = 'sts-btn';
        ok.className = 'sts-btn sts-btn-danger';
        cancel.textContent = '取消';
        ok.textContent = options.confirmText;
        cancel.onclick = () => close();
        ok.onclick = () => { resolve(check.checked); close(); };
        footer.append(cancel,ok);
        cancel.focus();
    });
}

export async function execute(action, selected, active) {
    if (executing || !selected.length || !Object.hasOwn(titles, action)) return;
    executing = true;
    try {
        guard();
        const ctx = getSTContext();
        const mod = await extensions();
        const admin = action === 'uninstall' && (await safeImport('../../../../../user.js'))?.isAdmin?.();
        const ids = selected.map(e => e.rawName);
        const inspect = async () => {
            const entries = await currentEntries();
            const {ready, denied} = planActions(entries, ids, action, getSettings().pluginLocks, admin);
            const targets = ready.map(e => ({e, clean:action === 'clean' || action === 'uninstall' ? cleanupTarget(e, entries, ctx) : undefined}));
            const eligible = targets.filter(({e, clean}) => {
                if (action !== 'clean' || (clean && (!clean.native || ids.length === 1))) return true;
                denied.push({e,reason:clean ? '请单独点击原生小扫把' : '没有已核实的清理规则'});
                return false;
            });
            return {eligible, denied};
        };
        const {eligible, denied} = await inspect();
        if (!active()) return;
        if (eligible.length + denied.length !== ids.length || eligible.some(({e}) => !selected.some(x => x.rawName === e.rawName && signature(x) === signature(e)))) throw Error('插件已变化，请重新扫描。');
        if (action === 'clean' && eligible[0]?.clean?.native) {
            await invalidate();
            return await nativeBroom(eligible[0].e, active);
        }
        const skipped = denied.map(({e,reason}) => e.displayName + '（' + reason + '）').join('、');
        if (!eligible.length) return notify('info','没有可执行的项目。' + skipped);
        const describe = ({e,clean}) => e.displayName + ' · ' + e.rawName + (e.type === 'global' ? '（全局，影响所有用户）' : '') +
            (action === 'clean' ? ' · ' + clean.key : '');
        const note = action === 'clean' ? '只清除下列配置，无法撤销。启用中的插件可能再次写入。' :
            action === 'uninstall' ? '删除插件文件，默认保留配置。原生卸载钩子可能自行修改数据。请先保存工作。' : '请先保存工作，刷新酒馆后生效。';
        const summaryHtml = ids.length > 1 ? '<strong>已选 ' + ids.length + ' 项 · 可执行 ' + eligible.length +
            ' 项 · 跳过 ' + denied.length + ' 项</strong><br>' : '';
        const options = {title:titles[action] + ' · ' + eligible.length + ' 项',
            messageHtml:summaryHtml + escapeHtml(note) + '<hr>' + eligible.map(x => escapeHtml(describe(x))).join('<br>') +
                (skipped ? '<hr>跳过：' + escapeHtml(skipped) : ''),
            confirmText:'确认' + titles[action], danger:['clean','uninstall'].includes(action), focusCancel:true};
        const usesNative = e => ids.length === 1 && mod?.deleteExtension && mod.extensionTypes?.[e.rawName] === e.type;
        // 酒馆 deleteExtension(name, true) 会在删除文件前执行清理，即使删除最终失败。
        const removable = action === 'uninstall' ? eligible.filter(({clean}) => clean && !clean.native) : [];
        if (action === 'uninstall' && eligible.some(({clean}) => clean?.native)) {
            options.messageHtml += '<hr>卸载不会调用原生小扫把。如需清理，请取消并在卸载前单独操作。';
        }
        const cleanAlso = removable.length ? await confirmRemoval(options, removable.map(({e,clean}) => e.displayName + ' / ' + clean.key))
            : (await confirmModal(options) ? false : null);
        if (cleanAlso === null || !active()) return;
        const again = (await inspect()).eligible;
        const stamp = rows => JSON.stringify(rows.map(({e,clean}) => [signature(e),clean?.key,clean?.value]).sort(([a],[b]) => a.localeCompare(b)));
        if (stamp(again) !== stamp(eligible)) throw Error('插件、保护状态或数据已变化，请重试。');
        if (!active()) return;
        await invalidate();
        if (!active()) return;
        const failed = [], removed = [];
        let count = 0, attempted = 0;
        for (const {e,clean} of again) {
            attempted++;
            try {
                guard();
                if (getSettings().pluginLocks.includes(e.rawName)) throw Error('已保护');
                if (action === 'clean') {
                    const check = cleanupTarget(e, again.map(x => x.e), ctx);
                    if (!check || check.value !== clean.value) throw Error('数据已变化');
                    await clearTarget(check,ctx);
                } else if (action === 'uninstall') {
                    if (usesNative(e)) {
                        if (!await mod.deleteExtension(e.rawName, false)) throw Error('卸载失败');
                    } else {
                        if (e.deleteHook) throw Error('请使用酒馆原生卸载');
                        await apiPost('/api/extensions/delete',{extensionName:e.folderSlug,global:e.type === 'global'},{rawText:true});
                    }
                    removed.push(e.rawName);
                    uninstalledRawNames.add(e.rawName);
                    if (cleanAlso && clean && !clean.native) {
                        const current = cleanupTarget(e, again.map(x => x.e), ctx);
                        if (current?.value !== clean.value) throw Error('已卸载，配置发生变化，未清理');
                        await clearTarget(current,ctx);
                    }
                } else {
                    const toggle = action === 'enable' ? mod?.enableExtension : mod?.disableExtension;
                    if (!toggle) throw Error('当前酒馆不支持原生启停');
                    const settings = ctx.extensionSettings;
                    const before = [...settings.disabledExtensions];
                    if (before.includes(e.rawName) !== e.isDisabled) throw Error('插件开关已变化，请重新扫描');
                    try {
                        await saveConfirmed({...ctx, saveSettings:() => toggle(e.rawName,false)});
                    } catch (error) {
                        // 原生启停在保存前就修改内存。只撤回本项，保留同时发生的其他改动。
                        const current = settings.disabledExtensions;
                        if (Array.isArray(current) && current.includes(e.rawName) !== e.isDisabled) {
                            const others = current.filter(id => id !== e.rawName);
                            if (e.isDisabled) others.splice(before.indexOf(e.rawName), 0, e.rawName);
                            settings.disabledExtensions = others;
                        }
                        throw error;
                    }
                    if (ctx.extensionSettings.disabledExtensions.includes(e.rawName) !== (action === 'disable')) {
                        throw Error('未能核实插件开关');
                    }
                }
                count++;
            } catch (err) {
                failed.push(e.displayName + '：' + err.message);
                if (action !== 'clean') break; // 后续成员可能依赖失败项
            }
        }
        if (removed.length) {
            ctx.extensionSettings.disabledExtensions = ctx.extensionSettings.disabledExtensions.filter(id => !removed.includes(id));
            try { await save(ctx); } catch { failed.push('文件已卸载，请刷新后核对插件开关。'); }
        }
        const reload = action !== 'clean' && (count > 0 || removed.length > 0);
        const unattempted = again.length - attempted;
        const summary = ['已完成 ' + count + ' 项', skipped && '跳过：' + skipped,
            ...failed, unattempted > 0 && '因前项失败，未执行 ' + unattempted + ' 项', reload && '请刷新酒馆'].filter(Boolean).join('。');
        notify(failed.length ? 'warning' : 'success', summary);
        return {removed, reload};
    } finally { executing = false; }
}
