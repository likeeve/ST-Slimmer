import { getSTContext } from './context.js';

const SECOND = 1000;
const WINDOW = 10 * SECOND;
const RECOVERY = 3 * SECOND;
// 就绪事件只触发一次，关闭再开启监测时仍需知道酒馆是否已启动。
let readyAt = null;
export function markAppReady() {
    readyAt ??= now();
}
const HISTORY = 180;
const RETENTION = 30 * 60 * SECOND;
const now = () => performance.now();
const second = t => Math.floor(t / SECOND);
const subscribers = new Set();
const publish = () => subscribers.forEach(fn => fn());

export function subscribePerformance(fn) {
    subscribers.add(fn);
    fn();
    return () => subscribers.delete(fn);
}

export function newSession() {
    return {
        points: new Map(), events: [], errors: new Map(), snapshot: null,
        start: null, elapsed: 0, fallback: false, generation: null, lastGeneration: null,
        disabled: null, theme: null, tasks: [], quietSince: 0,
    };
}

export const session = newSession();
let stop, tick, observer, pending, idle, lastTick;
export const monitoring = () => Boolean(stop);
export const elapsed = () => session.elapsed + (session.start === null ? 0 : now() - session.start);

function record(label, at = now(), duration = 0) {
    session.events.push({ label, at, duration });
    if (session.events.length > 100) session.events.shift();
}

export function addInterval(data, from, until, blocked) {
    const end = second(until);
    for (let i = Math.max(second(from), end - HISTORY + 1); i <= end; i++) {
        const overlap = Math.min(until, (i + 1) * SECOND) - Math.max(from, i * SECOND);
        data.points.set(i, Math.min(SECOND, (data.points.get(i) || 0) + (blocked ? overlap : 0)));
    }
    if (data.points.size > HISTORY) {
        for (const key of data.points.keys()) if (key <= end - HISTORY) data.points.delete(key);
    }
}

export function series(count, time = now()) {
    const end = second(time);
    return Array.from({ length: count }, (_, i) => session.points.get(end - count + i + 1) ?? null);
}

function blocking(start, duration) {
    if (session.start === null || start < session.start || duration < 50) return;
    addInterval(session, start, start + duration, true);
    const startup = startupPhase(start);
    const end = start + duration;
    if (startup && duration >= 100) session.quietSince = end;
    if (!startup) session.tasks.push({ end, duration });
    const gen = session.generation ?? session.lastGeneration;
    const during = gen && start >= gen.start && start <= (gen.end ?? Infinity);
    if (during) {
        gen.count++;
        gen.max = Math.max(gen.max, duration);
    }
    if (duration >= 100) {
        const context = during ? (start >= gen.stream ? '流式接收期间' : '生成期间') : '';
        record((startup ? '启动阶段 · ' : '') + context + (session.fallback ? '回调延迟' : '页面长任务'), start, duration);
    }
}

function startupPhase(time) {
    if (readyAt === null || time < readyAt) return '等待酒馆就绪';
    const until = Math.min(readyAt + 60 * SECOND, Math.max(readyAt, session.quietSince) + WINDOW);
    return time < until ? '启动观察中' : '';
}

// 以任务结束时间归窗，每个任务只占一个秒桶，跨秒波峰不会被当作多次卡顿。
export function loadStats(time = now()) {
    const phase = monitoring() ? startupPhase(time) : '监测已关闭';
    let count = 0, total = 0, excess = 0, peak = 0, last = -Infinity;
    let recentSpike = false;
    const seconds = new Set();
    for (const { end, duration } of session.tasks) {
        if (end <= time - WINDOW || end > time) continue;
        count++;
        total += duration;
        if (duration <= 50) continue;
        seconds.add(second(end));
        excess += duration - 50;
        peak = Math.max(peak, duration - 50);
        // 单次提醒独立到期，后续轻微波动不能重新触发旧峰值。
        if (duration - 50 >= 800 && time - end < RECOVERY) recentSpike = true;
        last = Math.max(last, end);
    }
    let level = 0;
    if (!phase && time - last < RECOVERY) {
        if (excess >= 1500 || recentSpike) level = 2;
        else if (excess >= 600 && seconds.size >= 3) level = 1;
    }
    const state = phase || ['平稳', '偏高', '波动明显'][level];
    return { count, total, excess, peak, seconds: seconds.size, level, state, phase };
}

export function describe(count = 180) {
    if (!monitoring()) return '监测已关闭';
    const time = now();
    const { level, phase } = loadStats(time);
    if (phase) return phase + '，暂不提醒';
    const points = series(count, time);
    if (!points.some(n => n !== null)) return '正在记录运行情况…';
    const recent = session.events.filter(e => e.duration && time - e.at < count * SECOND);
    const last = recent.at(-1);
    if (level) {
        const phase = last && time - last.at < 6000 ? last.label.replace(/页面长任务|回调延迟/, '') : '';
        return (phase || '近期') + (level === 2 ? '波动明显' : '有所升高');
    }
    if (last) return Math.max(0, Math.floor((time - last.at) / SECOND)) + ' 秒前有波动，当前平稳';
    return '当前运行平稳';
}

export function errorGroup(event) {
    let kind = '脚本异常';
    try {
        const name = (event.error ?? event.reason)?.name;
        if (['Error','TypeError','SyntaxError','RangeError','ReferenceError','URIError','EvalError'].includes(name)) kind = name;
        else if (event.type === 'unhandledrejection') kind = '未处理的异步异常';
        else if (['IMG','SCRIPT','LINK','AUDIO','VIDEO'].includes(event.target?.tagName)) kind = event.target.tagName + ' 加载失败';
    } catch { /* 异常对象可能无法读取 */ }
    const file = String(event.filename || '').split(/[?#]/)[0];
    const source = file.match(/\/scripts\/extensions\/third-party\/([\w.-]{1,60})\//)?.[1];
    const line = Number.isSafeInteger(event.lineno) && event.lineno > 0 ? ' 第 ' + event.lineno + ' 行' : '';
    return kind + (source ? ' · ' + source : '') + line;
}

function onError(event) {
    if (session.start === null) return;
    const key = (startupPhase(now()) ? '启动阶段 · ' : '') + errorGroup(event);
    const { errors } = session;
    const group = errors.get(key) || { first: now(), count: 0 };
    group.last = now();
    if (!group.count) record(key);
    group.count++;
    errors.delete(key);
    errors.set(key, group);
    if (errors.size > 20) errors.delete(errors.keys().next().value);
}

export function readChat(chat) {
    if (!chat) return null;
    return {
        floors: chat.getElementsByClassName('mes').length,
        nodes: chat.getElementsByTagName('*').length,
        frames: chat.getElementsByTagName('iframe').length,
    };
}

export function themeStats(css) {
    const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const blur = (source.match(/backdrop-filter\s*:[^;{}]*blur\(/gi) || []).length;
    const animation = (source.match(/animation(?:-iteration-count)?\s*:[^;{}]*\binfinite\b/gi) || []).length;
    return new Blob([css]).size + ' 字节，模糊声明 ' + blur + '，无限动画声明 ' + animation;
}

function settingsSnapshot() {
    const ctx = getSTContext();
    const disabled = ctx?.extensionSettings?.disabledExtensions;
    if (Array.isArray(disabled)) {
        const next = new Set(disabled.filter(name => typeof name === 'string' && name.startsWith('third-party/')));
        const prev = session.disabled;
        if (prev) {
            const on = [...prev].filter(id => !next.has(id)).length;
            const off = [...next].filter(id => !prev.has(id)).length;
            if (on || off) record('扩展停用列表移出 ' + on + ' 项，新增 ' + off + ' 项');
        }
        session.disabled = next;
    }
    const css = ctx?.powerUserSettings?.custom_css;
    if (typeof css === 'string') {
        const next = themeStats(css);
        if (session.theme && session.theme !== next) record('美化 CSS ' + session.theme + ' → ' + next);
        session.theme = next;
    }
}

let settingsDirty = false;
function snapshot() {
    if (session.start === null) return;
    if (settingsDirty) {
        settingsDirty = false;
        settingsSnapshot();
    }
    const prev = session.snapshot;
    const next = readChat(document.getElementById?.('chat'));
    session.snapshot = next;
    if (!next) return;
    if (!prev || next.floors !== prev.floors || next.frames !== prev.frames || Math.abs(next.nodes - prev.nodes) >= 500) {
        const scale = s => s.floors + ' 楼 / ' + s.nodes + ' 节点 / ' + s.frames + ' 嵌入';
        record((prev ? scale(prev) + ' → ' : '') + scale(next));
    }
}

function scheduleSnapshot(settings = false) {
    settingsDirty ||= settings;
    clearTimeout(pending);
    pending = setTimeout(() => {
        if (globalThis.requestIdleCallback) {
            globalThis.cancelIdleCallback?.(idle);
            idle = requestIdleCallback(snapshot, { timeout: 2000 });
        } else snapshot();
    }, 800);
}

function tavernEvent(key, label, dryRun) {
    if (key === 'GENERATION_ENDED' || key === 'GENERATION_STOPPED') {
        if (!session.generation) return;
        session.generation.end = now();
        session.lastGeneration = session.generation;
        session.generation = null;
    }
    if (session.start === null) return;
    if (key === 'SETTINGS_UPDATED' || key === 'THEME_UPDATED') {
        if (key === 'THEME_UPDATED') record(label);
        scheduleSnapshot(true);
        return;
    }
    if (key === 'GENERATION_STARTED') {
        if (dryRun) return;
        session.generation = { start: now(), stream: Infinity, count: 0, max: 0 };
    }
    if (key === 'STREAM_TOKEN_RECEIVED') {
        if (session.generation?.stream !== Infinity) return;
        session.generation.stream = now();
    }
    if (key === 'CHAT_CHANGED') session.generation = null;
    record(label);
    if (!['GENERATION_STARTED','STREAM_TOKEN_RECEIVED'].includes(key)) scheduleSnapshot();
}

function sample() {
    const time = now();
    if (session.fallback) blocking(lastTick + SECOND, time - lastTick - SECOND);
    addInterval(session, lastTick, time, false);
    lastTick = time;
    prune(time);
    if (subscribers.size) publish();
}

function prune(time) {
    while (session.tasks.length && session.tasks[0].end <= time - WINDOW) session.tasks.shift();
    if (session.events.some(e => time - e.at > RETENTION)) {
        session.events = session.events.filter(e => time - e.at <= RETENTION);
    }
    if (time - session.lastGeneration?.end > RETENTION) session.lastGeneration = null;
}

function pause() {
    if (session.start !== null) session.elapsed += now() - session.start;
    session.start = null;
    clearInterval(tick);
    clearTimeout(pending);
    if (idle != null) {
        globalThis.cancelIdleCallback?.(idle);
        idle = null;
    }
    observer?.disconnect();
    observer = null;
}

function visibility() {
    pause();
    if (document.hidden) return;
    session.start = lastTick = now();
    prune(lastTick);
    session.fallback = true;
    try {
        if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
            observer = new PerformanceObserver(list => {
                for (const entry of list.getEntries()) blocking(entry.startTime, entry.duration);
            });
            observer.observe({ type: 'longtask' });
            session.fallback = false;
        }
    } catch { observer?.disconnect(); }
    tick = setInterval(sample, SECOND);
    scheduleSnapshot(true);
    publish();
}

export function monitor(enabled) {
    if (Boolean(enabled) === monitoring()) return;
    if (!enabled) {
        stop();
        stop = null;
        Object.assign(session, newSession());
        publish();
        return;
    }
    const ctx = getSTContext();
    const bus = ctx?.eventSource;
    const types = ctx?.eventTypes || ctx?.event_types;
    if (!types?.APP_READY || !bus?.on) markAppReady();
    const listeners = [];
    stop = () => {
        pause();
        document.removeEventListener('visibilitychange', visibility);
        window.removeEventListener('error', onError, true);
        window.removeEventListener('unhandledrejection', onError);
        for (const [type, fn] of listeners) (bus?.off || bus?.removeListener)?.call(bus, type, fn);
    };
    const labels = {
        CHAT_CHANGED: '切换聊天', MORE_MESSAGES_LOADED: '加载历史消息', THEME_UPDATED: '更新主题',
        SETTINGS_UPDATED: '设置更新',
        GENERATION_STARTED: '开始生成', STREAM_TOKEN_RECEIVED: '开始流式接收',
        GENERATION_ENDED: '生成结束', GENERATION_STOPPED: '停止生成',
        CHARACTER_MESSAGE_RENDERED: '回复已渲染', USER_MESSAGE_RENDERED: '发送消息',
        MESSAGE_DELETED: '删除消息', MESSAGE_EDITED: '编辑消息',
    };
    for (const [key, label] of Object.entries(labels)) {
        if (!types?.[key] || !bus?.on) continue;
        const fn = (a, b, dryRun) => tavernEvent(key, label, dryRun);
        bus.on(types[key], fn);
        listeners.push([types[key], fn]);
    }
    window.addEventListener('error', onError, true);
    window.addEventListener('unhandledrejection', onError);
    document.addEventListener('visibilitychange', visibility);
    visibility();
}
