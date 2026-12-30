import { EXTENSION_ID } from './context.js';
import { targetSwitches, sameSwitches, restoreSwitches, validBackup, validCheck } from './group-check.js';

// 一次设置保存同时携带进度与开关。酒馆的防抖方法返回时可能还没有发出请求。
export function saveConfirmed(ctx, timeout = 12000) {
    const bus = ctx.eventSource;
    const event = (ctx.eventTypes || ctx.event_types)?.SETTINGS_UPDATED;
    const detach = typeof bus?.off === 'function' ? bus.off : bus?.removeListener;
    const save = ctx.saveSettings || ctx.saveSettingsDebounced;
    if (typeof save !== 'function') return Promise.reject(Error('酒馆的设置保存功能还没准备好。'));
    const listen = event && typeof bus?.on === 'function' && typeof detach === 'function';
    return new Promise((resolve, reject) => {
        let settled = false, notified = false, completed = false;
        const finish = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (listen) {
                try { detach.call(bus, event, saved); } catch { /* 不阻断保存结果 */ }
            }
            if (error) reject(error);
            else resolve();
        };
        const saved = () => {
            notified = true;
            if (completed) finish();
        };
        const timer = setTimeout(() => finish(Error('没有收到保存成功的消息，请检查连接后重试。')), timeout);
        try {
            if (listen) bus.on(event, saved);
            const promise = save.call(ctx);
            if (promise?.then) promise.then(result => {
                completed = true;
                if (result === false) finish(Error('保存失败，请检查连接后重试。'));
                else if (!listen || notified) finish();
            }, error => finish(error || Error('保存失败，请重试。')));
            else {
                completed = true;
                if (promise === false || !listen) finish(Error('无法确认保存结果，请使用支持设置保存通知的酒馆。'));
                else if (notified) finish();
            }
        } catch (error) { finish(error); }
    });
}

let saving = false;
let reloadNeeded = false;
export const needsReload = () => reloadNeeded;
export const savingCheck = () => saving;

export async function commitCheck(ctx, previous, next, expected, timeout, discardInvalid = false) {
    const settings = ctx?.extensionSettings;
    const owner = settings?.[EXTENSION_ID];
    const actual = settings?.disabledExtensions;
    if (saving || !owner || (owner.groupCheck ?? null) !== previous || !sameSwitches(actual, expected)) {
        throw Error('插件开关或排查进度已变，请重新打开插件管理。');
    }
    if (discardInvalid && (next || !previous || validBackup(previous))) throw Error('只能清除无法读取的排查记录。');
    if (!discardInvalid && (next ? !validCheck(next) || (previous && !validCheck(previous)) : !validBackup(previous))) {
        throw Error('无法核对备份，请到酒馆扩展管理里核对开关。');
    }
    if (previous && next && (previous.groups !== next.groups || previous.original !== next.original)) {
        throw Error('排查范围已改变，请先恢复原开关。');
    }
    if (next && (reloadNeeded || !sameSwitches(actual, previous ? targetSwitches(previous) : next.original))) {
        throw Error('本页的插件开关和记录不同，先刷新或恢复原来的开关。');
    }
    if (!ctx.saveSettings && (!ctx.saveSettingsDebounced || !(ctx.eventTypes || ctx.event_types)?.SETTINGS_UPDATED ||
        !ctx.eventSource?.on || !(ctx.eventSource.off || ctx.eventSource.removeListener))) {
        throw Error('酒馆无法确认设置保存，未调整开关。');
    }
    const target = discardInvalid ? [...actual] : next ? targetSwitches(next) : restoreSwitches(previous, actual);
    saving = true;
    let confirmed = false;
    try {
        settings.disabledExtensions = [...target];
        if (next) owner.groupCheck = next;
        else delete owner.groupCheck;
        await saveConfirmed(ctx, timeout);
        confirmed = true;
        if ((owner.groupCheck ?? null) !== next || !sameSwitches(settings.disabledExtensions, target) ||
            settings[EXTENSION_ID] !== owner) {
            reloadNeeded = true;
            throw Error('保存时开关或进度有变化。请手动刷新，再打开插件管理核对。');
        }
        reloadNeeded = true;
    } catch (error) {
        if (!confirmed && settings[EXTENSION_ID] === owner && sameSwitches(settings.disabledExtensions, target) && (owner.groupCheck ?? null) === next) {
            settings.disabledExtensions = actual;
            if (previous) owner.groupCheck = previous;
            else delete owner.groupCheck;
        } else {
            // 恢复失败且开关并发变动时，保留备份，不能覆盖别人写入的新进度。
            if (!confirmed && !next && previous && settings[EXTENSION_ID] === owner && owner.groupCheck == null) {
                owner.groupCheck = previous;
            }
            reloadNeeded = true;
        }
        throw error;
    } finally { saving = false; }
}
