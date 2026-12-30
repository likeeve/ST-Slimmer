import { describeError, errorLabel, trackError } from './plugin-errors.js';
import { getSTContext } from './context.js';
import { checkpoint, clearHistory, historyState, markHistoryDirty, startHistory } from './perf-history.js';
import { finishWatch, stopWatch, watchSevere } from './stall-watch.js';

const SECOND = 1000;
const WINDOW = 10 * SECOND;
const RECOVERY = 3 * SECOND;
// 允许每秒采样少量抖动，避免把相隔两三秒的独立操作串成一次持续波动。
const MAX_GAP = 1250;
// 就绪事件只触发一次，关闭再开启监测时仍需知道酒馆是否已启动。
let readyAt = null;
export function markAppReady() {
    readyAt ??= now();
}
const HISTORY = 12;
const RETENTION = 30 * 60 * SECOND;
const now = () => performance.now();
const second = t => Math.floor(t / SECOND);
const observers = [];
export function newSession() {
    return {
        points: new Map(), events: [], errorWindow: -Infinity, errorCount: 0, errors: new Map(), snapshot: null, learnedAt: null,
        start: null, elapsed: 0, fallback: false, generation: null, lastGeneration: null,
        frames: [], interactions: [], capabilities: {}, baselines: new Map(), alertLevel: 0, incidents: [],
        snapshots: [], actions: [], disabled: null, theme: null, tasks: [], quietSince: 0, lastChatAt: -Infinity, lastCss: null,
    };
}

export const session = newSession();
let stop, tick, pending, idle, lastTick;
export const monitoring = () => Boolean(stop);
export const elapsed = () => session.elapsed + (session.start === null ? 0 : now() - session.start);

function record(label, at = now(), duration = 0) {
    markHistoryDirty();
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


// Never retain PerformanceEntry objects, input targets, script URLs or key values.
const metrics = { tasks: '页面长任务', frames: '长动画帧', interactions: '交互响应' };
// 只读取长帧附带的脚本计时，绝不保存原始条目、网址或事件目标。
export function frameIncident(entry, origin) {
    if (entry.duration < 100 || !origin) return;
    const scripts = entry.scripts || [];
    const totals = new Map();
    for (let i = 0; i < Math.min(64, scripts.length); i++) {
        const script = scripts[i];
        if (!(script.duration > 0) || !script.sourceURL?.startsWith(origin + '/scripts/extensions/third-party/')) continue;
        const id = script.sourceURL.slice(origin.length).match(/^\/scripts\/extensions\/third-party\/([\w.%-]{1,100})\//)?.[1];
        if (!id) continue;
        const row = totals.get(id) || { id, ms: 0, layout: 0 };
        row.ms += script.duration;
        row.layout += script.forcedStyleAndLayoutDuration ?? ((script.forcedStyleDuration || 0) + (script.forcedLayoutDuration || 0));
        totals.set(id, row);
    }
    if (!totals.size) return;
    const rows = [...totals.values()].sort((a,b) => b.ms - a.ms).slice(0, 4);
    return { at: entry.startTime, label: '长帧 ' + Math.round(entry.duration) + 'ms · ' +
        rows.map(r => r.id + ' ' + Math.round(r.ms) + 'ms' + (r.layout ? '（含布局 ' + Math.round(r.layout) + 'ms）' : '')).join('、') };
}

function observeFrame(entry) {
    measure('frames', entry.startTime, entry.duration);
    if (entry.startTime < session.start || entry.duration < 100) return;
    const incident = frameIncident(entry, globalThis.location?.origin);
    if (incident) {
        session.incidents.push(incident);
        if (session.incidents.length > 24) session.incidents.shift();
        markHistoryDirty();
    }
}

function observeTask(entry) {
    blocking(entry.startTime, entry.duration);
}

function observeInteraction(e) {
    if (!(e.interactionId > 0)) return;
    measure('interactions', e.startTime, e.duration, e.interactionId);
}

function sceneAt(start) {
    for (const gen of [session.generation, session.lastGeneration]) {
        if (gen && start >= gen.start && start <= (gen.end ?? Infinity)) {
            return start >= gen.stream ? '流式接收期间' : '生成期间';
        }
    }
    return '';
}

function measure(kind, start, duration, id) {
    if (session.start === null || start < session.start || !Number.isFinite(start + duration) || duration < 50) return;
    const startup = startupPhase(start);
    const end = start + duration;
    const scene = sceneAt(start);
    const label = (startup ? '启动阶段 · ' : '') + scene +
        (kind === 'tasks' && session.fallback ? '回调延迟' : metrics[kind]);
    if (startup) {
        if (kind === 'tasks' && duration >= 100) {
            session.quietSince = end;
            record(label, start, duration);
        }
        return;
    }
    const list = session[kind];
    // Several pointer/key events can belong to one interaction. Keep its longest latency.
    const previous = id && list.find(item => item.id === id);
    if (previous && previous.duration >= duration) return;
    if (previous) {
        list.splice(list.indexOf(previous), 1);
        const index = session.events.indexOf(previous);
        if (index >= 0) session.events.splice(index, 1);
    }
    const item = { label, at: start, end, duration, id, scene };
    list.push(item);
    if (list.length > 256) list.shift();
    if (duration >= (kind === 'interactions' ? 200 : 100)) {
        markHistoryDirty();
        session.events.push(item);
        if (session.events.length > 100) session.events.shift();
    }
}

function blocking(start, duration) {
    if (session.start === null || start < session.start || duration < 50) return;
    addInterval(session, start, start + duration, true);
    measure('tasks', start, duration);
    for (const gen of [session.generation, session.lastGeneration]) {
        if (gen && start >= gen.start && start <= (gen.end ?? Infinity)) {
            gen.count++;
            markHistoryDirty();
            gen.max = Math.max(gen.max, duration);
            break;
        }
    }
}

function startupPhase(time) {
    if (readyAt === null || time < readyAt) return '等待酒馆就绪';
    const until = Math.min(readyAt + 60 * SECOND, Math.max(readyAt, session.quietSince) + WINDOW);
    return time < until ? '启动观察中' : '';
}

// Only completed foreground seconds enter the baseline. Compare like scenes and
// leave the current decision window out of the reference sample.
function learn(time) {
    const at = (second(time) - 2) * SECOND;
    if (at < session.start || startupPhase(at) || at <= (session.learnedAt ?? -1)) return;
    session.learnedAt = at;
    const value = session.points.get(second(at));
    if (value == null || value >= 200) return;
    const scene = sceneAt(at);
    const samples = session.baselines.get(scene) || [];
    samples.push({ at, value });
    if (samples.length > 90) samples.shift();
    session.baselines.set(scene, samples);
}

function baseline(time) {
    const samples = session.baselines.get(sceneAt(time));
    if (!samples || samples.length < 30) return null;
    const values = samples
        .filter(s => s.at < time - WINDOW && time - s.at <= RETENTION)
        .map(s => s.value).sort((a,b) => a-b);
    return values.length < 30 ? null : values[Math.floor(values.length * 0.9)];
}

// Keep ten-second totals for diagnostics. Only the latest uninterrupted burst
// affects severity. Never add frame, interaction and task durations together.
function evaluate(list, time, minimum, threshold, estimated = false, interaction = false) {
    if (!list.length) return { samples: [], level: 0, last: -Infinity, evidence: '' };
    const samples = list.filter(e => e.end > time - WINDOW && e.end <= time).sort((a,b) => a.end - b.end);
    const significant = samples.filter(e => e.duration >= minimum);
    let first = significant.length - 1;
    while (first > 0 && significant[first].end - significant[first - 1].end <= MAX_GAP) first--;
    const burst = significant.slice(first);
    const last = burst.at(-1)?.end ?? -Infinity;
    let level = 0;
    let evidence = '';
    if (time - last < RECOVERY) {
        // Orange still covers every significant observation in the last three seconds.
        const severe = significant.filter(e => time - e.end < RECOVERY);
        // Different inputs can wait on the same frozen frame. Count overlapping
        // parts only once, even when those inputs carry different IDs.
        function excess(rows) {
            if (!interaction) return rows.reduce((n,e) => n + e.duration - 50, 0);
            let total = 0, until = -Infinity;
            for (const e of [...rows].sort((a,b) => a.at - b.at)) {
                total += Math.max(0, e.end - Math.max(until, e.at + 50));
                until = Math.max(until, e.end);
            }
            return total;
        }
        const span = last - burst[0].end;
        const peak = severe.reduce((max, e) => Math.max(max, e.duration), 0);
        const recentExcess = estimated || peak >= 850 ? 0 : excess(severe);
        if (!estimated && peak >= 850) {
            level = 2;
            evidence = '单次 ' + Math.round(peak) + ' ms';
        } else if (recentExcess >= 1500) {
            level = 2;
            evidence = '近 3 秒超额 ' + Math.round(recentExcess) + ' ms';
        } else if (span >= 1500 && new Set(burst.map(e => second(e.end))).size >= 3) {
            const amount = excess(burst);
            if (amount >= threshold) {
                level = 1;
                evidence = burst.length + ' 次，跨度 ' + Math.round(span) + ' ms，超额 '
                    + Math.round(amount) + ' ms，门槛 ' + Math.round(threshold) + ' ms';
            }
        }
    }
    return { samples, level, last, evidence };
}

export function loadStats(time = now()) {
    const phase = !monitoring() ? '监测已关闭' : session.start === null ? '后台暂停' : startupPhase(time);
    const reference = baseline(time);
    const threshold = 600 + (reference ?? 0) * 2;
    const tasks = evaluate(session.tasks, time, 100, threshold, session.fallback);
    const frames = evaluate(session.frames, time, 100, 600);
    const interactions = evaluate(session.interactions, time, 200, 600, false, true);
    const sources = [tasks, frames, interactions];
    const level = phase ? 0 : Math.max(...sources.map(s => s.level));
    const source = level ? sources.findIndex(s => s.level === level) : -1;
    const cause = ['主线程长任务', '长动画帧', '交互响应慢'][source] || '';
    const total = tasks.samples.reduce((n,e) => n + e.duration, 0);
    const count = tasks.samples.length;
    const state = phase || ['平稳', '偏高', '波动明显'][level];
    return { count, total, excess: total - count * 50, peak: Math.max(0, ...tasks.samples.map(e => e.duration - 50)),
        seconds: new Set(tasks.samples.filter(e => e.duration > 50).map(e => second(e.end))).size,
        level, state, phase, reference, threshold, evidence: sources[source]?.evidence,
        latest: Math.max(...sources.filter(s => s.level).map(s => s.last)),
        frames: frames.samples, interactions: interactions.samples,
        cause: session.fallback && cause === '主线程长任务' ? '回调延迟估计' : cause };
}

export function errorGroup(event) {
    return errorLabel(describeError(event), false);
}

function onError(event) {
    if (session.start === null || document.hidden) return;
    try {
        const at = now();
        if (at - session.errorWindow >= SECOND) {
            session.errorWindow = at;
            session.errorCount = 0;
        }
        if (++session.errorCount > 64) {
            if (session.errorCount === 65) record('异常密集，已限制重复解析',at);
            return;
        }
        const info = describeError(event);
        const action = session.actions.at(-1);
        const nearby = action && action.at >= session.start && at - action.at <= 5000 ? action : null;
        const scene = sceneAt(at) || startupPhase(at) || '前台运行期间';
        const group = trackError(session.errors, info, at, scene, nearby);
        if (group.count === 1) record((startupPhase(at) ? '启动阶段 · ' : '') + errorLabel(info), at);
        markHistoryDirty();
    } catch { /* 不干预原始异常的传播 */ }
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
    if (typeof css === 'string' && css !== session.lastCss) {
        session.lastCss = css;
        const next = themeStats(css);
        if (session.theme && session.theme !== next) record('美化 CSS ' + session.theme + ' → ' + next);
        session.theme = next;
    }
}

let settingsDirty = false, chatDirty = false;
function snapshot() {
    idle = null;
    if (session.start === null) return;
    if (settingsDirty) {
        settingsDirty = false;
        settingsSnapshot();
    }
    if (!chatDirty) return;
    chatDirty = false;
    if (session.snapshot && now() - session.lastChatAt < 5000) {
        scheduleSnapshot(false, true, 5000 - (now() - session.lastChatAt));
        return;
    }
    session.lastChatAt = now();
    const prev = session.snapshot;
    const next = readChat(document.getElementById?.('chat'));
    session.snapshot = next;
    if (next) {
        session.snapshots.push({ at: now(), ...next });
        if (session.snapshots.length > 30) session.snapshots.shift();
    }
    if (!next) return;
    if (!prev || next.floors !== prev.floors || next.frames !== prev.frames || Math.abs(next.nodes - prev.nodes) >= 500) {
        const scale = s => s.floors + ' 楼 / ' + s.nodes + ' 节点 / ' + s.frames + ' 嵌入';
        record((prev ? scale(prev) + ' → ' : '') + scale(next));
    }
}

function scheduleSnapshot(settings = false, chat = true, delay = 800) {
    settingsDirty ||= settings;
    chatDirty ||= chat;
    if (idle != null) {
        globalThis.cancelIdleCallback?.(idle);
        idle = null;
    }
    clearTimeout(pending);
    pending = setTimeout(() => {
        pending = null;
        if (globalThis.requestIdleCallback) {
            idle = requestIdleCallback(snapshot, { timeout: 2000 });
        } else snapshot();
    }, delay);
}

function action(label) {
    session.actions.push({ label, at: now() });
    if (session.actions.length > 50) session.actions.shift();
    record(label);
}

// 仅标记明确的按钮操作，不读取扩展内容，也不把相邻的波动归因给按钮。
function onPanelClick(event) {
    if (session.start === null) return;
    const button = event.target?.closest?.('#show_more_messages, #extensions-settings-button > .drawer-toggle');
    if (button) {
        action(button.id === 'show_more_messages' ? '点击加载历史消息' : '点击扩展面板开关');
        // Capture before the click handler can block the main thread.
        checkpoint(session, now());
    }
}

function tavernEvent(key, label, dryRun) {
    if (key === 'GENERATION_ENDED' || key === 'GENERATION_STOPPED') {
        if (!session.generation) return;
        session.generation.end = now();
        session.lastGeneration = session.generation;
        session.generation = null;
    }
    if (session.start === null) return;
    if (key === 'SETTINGS_UPDATED') {
        scheduleSnapshot(true, false);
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
    if (key === 'CHAT_CHANGED') { session.generation = null; session.lastChatAt = -Infinity; }
    action(label);
    if (!['GENERATION_STARTED','STREAM_TOKEN_RECEIVED'].includes(key)) scheduleSnapshot(key === 'THEME_UPDATED');
}

function offerPreviousReport() {
    historyState.pending = false;
    const previous = historyState.previous;
    const open = async () => {
        const { offerRecovery } = await import('../modules/perf-report.js');
        if (previous === historyState.previous && monitoring()) await offerRecovery();
    };
    if (!document.createElement) return globalThis.toastr?.warning?.('上次页面疑似卡死，请在总控台复制诊断报告。');
    open().catch(() => globalThis.toastr?.warning?.('上次页面疑似卡死，请在总控台复制诊断报告。'));
}

function sample() {
    const time = now();
    if (session.fallback) blocking(lastTick + SECOND, time - lastTick - SECOND);
    addInterval(session, lastTick, time, false);
    learn(time);
    lastTick = time;
    prune(time);
    const stats = loadStats(time);
    if (stats.level > session.alertLevel) {
        record((stats.level === 1 ? '黄标' : '橙标') + ' · ' + stats.cause + ' · ' + stats.evidence, time);
    }
    const enteringSevere = stats.level === 2 && session.alertLevel !== 2;
    session.alertLevel = stats.level;
    checkpoint(session, time, enteringSevere);
    if (stats.level === 2 && !historyState.unavailable) watchSevere(time);
    else finishWatch(time);
    if (historyState.pending && readyAt !== null && !document.hidden) offerPreviousReport();
}

function prune(time) {
    for (const kind of Object.keys(metrics)) {
        if (session[kind].some(e => e.end <= time - WINDOW)) session[kind] = session[kind].filter(e => e.end > time - WINDOW);
    }
    for (const kind of ['snapshots', 'actions', 'incidents']) {
        const list = session[kind];
        while (list.length && time - list[0].at > RETENTION) list.shift();
    }
    for (const [key, group] of session.errors) if (time - group.last > RETENTION) session.errors.delete(key);
    for (const rows of session.baselines.values()) {
        while (rows.length && time - rows[0].at > RETENTION) rows.shift();
    }
    if (session.events.some(e => time - e.at > RETENTION)) {
        session.events = session.events.filter(e => time - e.at <= RETENTION);
    }
    if (time - session.lastGeneration?.end > RETENTION) session.lastGeneration = null;
}

function pause() {
    document.removeEventListener('click', onPanelClick, { capture: true });
    window.removeEventListener('error', onError, { capture: true });
    window.removeEventListener('unhandledrejection', onError);
    if (session.start !== null) session.elapsed += now() - session.start;
    session.start = null;
    clearInterval(tick);
    clearTimeout(pending);
    tick = pending = null;
    settingsDirty = chatDirty = false;
    if (idle != null) {
        globalThis.cancelIdleCallback?.(idle);
        idle = null;
    }
    for (const observer of observers.splice(0)) observer.disconnect();
    session.tasks = [];
    session.alertLevel = 0;
    session.frames = [];
    session.interactions = [];
    session.generation = null;
    session.snapshot = session.lastCss = null;
}

function visibility() {
    if (document.hidden) flushHistory();
    pause();
    if (document.hidden) return;
    session.start = lastTick = now();
    document.addEventListener('click', onPanelClick, true);
    window.addEventListener('error', onError, true);
    window.addEventListener('unhandledrejection', onError);
    prune(lastTick);
    const epoch = session.start;
    function watch(type, handle) {
        let observer;
        try {
            if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes(type)) return false;
            observer = new PerformanceObserver(list => {
                if (session.start !== epoch || !observers.includes(observer)) return;
                for (const entry of list.getEntries()) handle(entry);
            });
            observer.observe(type === 'event' ? { type, durationThreshold: 48 } : { type });
            observers.push(observer);
            return true;
        } catch { observer?.disconnect(); return false; }
    }
    session.capabilities = {
        tasks: watch('longtask', observeTask),
        frames: watch('long-animation-frame', observeFrame),
        interactions: watch('event', observeInteraction),
    };
    session.fallback = !session.capabilities.tasks;
    tick = setInterval(sample, SECOND);
    scheduleSnapshot(true);
}

function flushHistory() {
    stopWatch();
    if (session.start !== null) checkpoint(session, now(), true);
}

export function monitor(enabled) {
    if (!enabled) {
        clearHistory();
    }
    if (Boolean(enabled) === monitoring()) return;
    if (!enabled) {
        stop();
        stop = null;
        Object.assign(session, newSession());
        return;
    }
    startHistory();
    const ctx = getSTContext();
    const bus = ctx?.eventSource;
    const types = ctx?.eventTypes || ctx?.event_types;
    if (!types?.APP_READY || !bus?.on) markAppReady();
    // 仅挂接可以成对解绑的酒馆事件源，防止反复启停时遗留永久监听。
    const detach = typeof bus?.off === 'function' ? bus.off : bus?.removeListener;
    const listeners = [];
    stop = () => {
        pause();
        window.removeEventListener('pagehide', flushHistory);
        document.removeEventListener('visibilitychange', visibility);
        for (const [type, fn] of listeners) detach.call(bus, type, fn);
    };
    const labels = {
        CHAT_CHANGED: '聊天已切换', MORE_MESSAGES_LOADED: '历史消息已插入', THEME_UPDATED: '更新主题',
        SETTINGS_UPDATED: '设置更新',
        GENERATION_STARTED: '开始生成', STREAM_TOKEN_RECEIVED: '开始流式接收',
        GENERATION_ENDED: '生成结束', GENERATION_STOPPED: '停止生成',
        CHARACTER_MESSAGE_RENDERED: '回复已渲染', USER_MESSAGE_RENDERED: '发送消息',
        MESSAGE_DELETED: '删除消息', MESSAGE_EDITED: '编辑消息',
    };
    for (const [key, label] of Object.entries(labels)) {
        if (!types?.[key] || typeof bus?.on !== 'function' || typeof detach !== 'function') continue;
        const fn = (a, b, dryRun) => tavernEvent(key, label, dryRun);
        bus.on(types[key], fn);
        listeners.push([types[key], fn]);
    }
    window.addEventListener('pagehide', flushHistory);
    document.addEventListener('visibilitychange', visibility);
    visibility();
}
