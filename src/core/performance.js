import { describeError, errorLabel, trackError } from './plugin-errors.js';
import { collectPageTask, collectPluginFrame, newPluginSample, sampleElapsed } from './plugin-sampling.js';
import { startCallbackTrace } from './callback-trace.js';
import { markSampleScene, disabledPlugins, comparisonSummary, comparisonIssue, saveComparison, loadComparison, removeComparison } from './sample-comparison.js';
import { getSTContext } from './context.js';
import { checkpoint, clearHistory, historyState, markHistoryDirty, startHistory } from './perf-history.js';
import { stopWatch, watchSevere } from './stall-watch.js';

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
const HISTORY = 180;
const RETENTION = 30 * 60 * SECOND;
const now = () => performance.now();
const second = t => Math.floor(t / SECOND);
const observers = [];
const subscribers = new Set();
// 同一轮共用已算好的负荷。主动打开诊断时仍按当时的数据计算。
function publish(stats) {
    for (const fn of subscribers) {
        try { fn(stats); }
        catch (err) {
            subscribers.delete(fn);
            console.warn('[ST-Slimmer] 已停止刷新出错的监测视图', err);
        }
    }
}

export function subscribePerformance(fn) {
    fn();
    subscribers.add(fn);
    return () => subscribers.delete(fn);
}

export function newSession() {
    return {
        points: new Map(), events: [], errors: new Map(), snapshot: null, unreadAt: null, acknowledgedAt: -Infinity, lastProbe: -Infinity, learnedAt: null,
        start: null, elapsed: 0, fallback: false, generation: null, lastGeneration: null,
        frames: [], interactions: [], capabilities: {}, baselines: new Map(), alertLevel: 0, pluginSample: null,
        snapshots: [], actions: [], disabled: null, theme: null, tasks: [], quietSince: 0, comparison: null,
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

export function series(count, time = now()) {
    const end = second(time);
    return Array.from({ length: count }, (_, i) => session.points.get(end - count + i + 1) ?? null);
}

// Never retain PerformanceEntry objects, input targets, script URLs or key values.
const metrics = { tasks: '页面长任务', frames: '长动画帧', interactions: '交互响应' };
let frameObserver, taskObserver, inputObserver;
const inputTypes = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
function sampleInput() {
    const data = session.pluginSample;
    if (!data?.running || data.since == null) return;
    const time = now();
    if (time - data.inputs.at(-1) < 100) return;
    data.inputs.push(time);
    if (data.inputs.length > 40) data.inputs.shift();
}

let callbackTrace;
function resumePluginSample(data, ctx, trace = !!data.trace) {
    for (const type of inputTypes) document.addEventListener(type, sampleInput, { capture: true, passive: true });
    if (trace) callbackTrace = startCallbackTrace(data, window, ctx);
}
export function keepFirstSample() {
    const data = session.pluginSample;
    if (!data || data.running || session.comparison || comparisonIssue(data)) return;
    const first = comparisonSummary(data);
    session.comparison = { first, saved: saveComparison(first) };
    publish();
}

export function endComparison() {
    removeComparison();
    session.comparison = null;
    if (session.pluginSample) session.pluginSample.against = null;
    publish();
}

export function comparisonReady() {
    return !startupPhase(now());
}

export function startPluginSample(seconds = 30, trace = false) {
    if (!monitoring() || !session.capabilities.frames || session.start == null ||
        session.pluginSample?.running || ![30, 60].includes(seconds)) return false;
    const first = session.comparison?.first;
    if (first && (!comparisonReady() || first.duration !== seconds * SECOND || first.trace !== trace)) return false;
    const ctx = getSTContext();
    const data = session.pluginSample = newPluginSample(seconds, now(), session.capabilities.tasks);
    data.startup = !comparisonReady();
    data.initialDisabled = disabledPlugins(ctx);
    data.against = first;
    data.inputPeak = session.capabilities.interactions ? 0 : null;
    resumePluginSample(data, ctx, trace);
    publish();
    return true;
}

function observeFrame(entry) {
    collectPluginFrame(session.pluginSample, entry, sceneAt);
    measure('frames', entry.startTime, entry.duration);
}

function observeTask(entry) {
    collectPageTask(session.pluginSample, entry.startTime, entry.duration);
    blocking(entry.startTime, entry.duration);
}

function observeInteraction(e) {
    if (!(e.interactionId > 0)) return;
    const data = session.pluginSample;
    if (data?.running && data.since != null && data.inputPeak != null && e.duration >= 50 &&
        e.startTime >= data.since && e.startTime + e.duration <= data.since + data.limit - data.elapsed) {
        data.inputPeak = Math.max(data.inputPeak, e.duration);
    }
    measure('interactions', e.startTime, e.duration, e.interactionId);
}

function suspendPluginSample(time, finish = false) {
    const data = session.pluginSample;
    if (!data?.running) return;
    callbackTrace?.stop();
    callbackTrace = null;
    for (const type of inputTypes) document.removeEventListener(type, sampleInput, { capture: true });
    for (const entry of frameObserver?.takeRecords?.() || []) observeFrame(entry);
    for (const entry of taskObserver?.takeRecords?.() || []) observeTask(entry);
    for (const entry of inputObserver?.takeRecords?.() || []) observeInteraction(entry);
    data.elapsed = sampleElapsed(data, time);
    data.since = null;
    data.inputs.length = data.activity.length = 0;
    if (finish || data.elapsed >= data.limit) {
        data.running = false;
        data.switchChanged = JSON.stringify(data.initialDisabled) !== JSON.stringify(disabledPlugins(getSTContext()));
    }
}

export function stopPluginSample() {
    suspendPluginSample(now(), true);
    publish();
}

export function clearPluginSample() {
    suspendPluginSample(now(), true);
    session.pluginSample = null;
    publish();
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
// may light the orb. Never add frame, interaction and task durations together.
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

export function describe(count = 180, stats) {
    if (!monitoring()) return '监测已关闭';
    const time = now();
    const { level, phase, cause } = stats ?? loadStats(time);
    if (phase) return phase + '，暂不提醒';
    if (!level && !session.points.size) return '正在记录运行情况…';
    const last = session.events.reduce((at, e) => e.duration ? Math.max(at, e.at + e.duration) : at, -Infinity);
    if (level) return cause + (level === 2 ? ' · 波动明显' : ' · 持续偏高');
    if (session.unreadAt && time - last >= count * SECOND) return '当前平稳，有较早的波动记录可查看';
    if (time - last < count * SECOND) return Math.max(0, Math.floor((time - last) / SECOND)) + ' 秒前有波动，当前平稳';
    return session.fallback ? '暂未发现持续波动（回调延迟估计）' : '当前运行平稳';
}

export function errorGroup(event) {
    return errorLabel(describeError(event), false);
}

function onError(event) {
    if (session.start === null || document.hidden) return;
    try {
        const at = now();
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
    if (typeof css === 'string') {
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
    const prev = session.snapshot;
    const next = readChat(document.getElementById?.('chat'));
    session.snapshot = next;
    if (next) {
        session.snapshots.push({ at: now(), ...next });
        if (session.snapshots.length > 60) session.snapshots.shift();
    }
    if (!next) return;
    if (!prev || next.floors !== prev.floors || next.frames !== prev.frames || Math.abs(next.nodes - prev.nodes) >= 500) {
        const scale = s => s.floors + ' 楼 / ' + s.nodes + ' 节点 / ' + s.frames + ' 嵌入';
        record((prev ? scale(prev) + ' → ' : '') + scale(next));
    }
}

function scheduleSnapshot(settings = false, chat = true) {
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
    }, 800);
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
    if (key === 'CHAT_CHANGED') session.generation = null;
    if (key === 'CHAT_CHANGED') callbackTrace?.changed(now());
    const data = session.pluginSample;
    if (data?.running && data.since != null && sampleElapsed(data, now()) < data.limit) {
        markSampleScene(data, key);
        const scene = key === 'CHAT_CHANGED' ? '切换聊天后'
            : key.includes('MESSAGE') ? '聊天操作后' : label;
        data.activity.push({ at: now(), label: scene });
        if (data.activity.length > 40) data.activity.shift();
    }
    action(label);
    if (!['GENERATION_STARTED','STREAM_TOKEN_RECEIVED'].includes(key)) scheduleSnapshot(key === 'THEME_UPDATED');
}

function offerPreviousReport() {
    historyState.pending = false;
    const previous = historyState.previous;
    const open = async () => {
        const { openDiagnosis } = await import('../modules/perf-report.js');
        if (previous === historyState.previous && monitoring()) openDiagnosis();
    };
    const show = () => open().catch(() => {});
    if (!globalThis.toastr?.warning) return show();
    try {
        globalThis.toastr.warning('严重卡顿后至少 15 秒未收到响应。点击查看上次记录。', '瘦身管家 · 上次页面疑似卡死',
            { onclick: show, closeButton: true, timeOut: 15000 });
    } catch { show(); }
}

function sample() {
    const time = now();
    const data = session.pluginSample;
    if (data?.running && sampleElapsed(data, time) >= data.limit) suspendPluginSample(time, true);
    if (callbackTrace) {
        const last = Math.max(data.since, data.inputs.at(-1) ?? 0, data.activity.at(-1)?.at ?? 0,
            session.lastGeneration?.end ?? 0);
        callbackTrace.tick(time, !session.generation && time - last >= 5000);
    }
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
    if (stats.level && stats.latest > session.acknowledgedAt) {
        if (time - session.lastProbe >= 5000) {
            session.lastProbe = time;
            scheduleSnapshot();
        }
        session.unreadAt = stats.latest;
    }
    checkpoint(session, time, enteringSevere);
    if (stats.level === 2 && !historyState.unavailable) watchSevere(time);
    else stopWatch();
    if (historyState.pending && readyAt !== null && !document.hidden) offerPreviousReport();
    if (subscribers.size) publish(stats);
}

export function acknowledgePerformance() {
    session.acknowledgedAt = now();
    session.unreadAt = null;
    publish();
}

function prune(time) {
    if (time - session.unreadAt > RETENTION) session.unreadAt = null;
    for (const kind of Object.keys(metrics)) {
        if (session[kind].some(e => e.end <= time - WINDOW)) session[kind] = session[kind].filter(e => e.end > time - WINDOW);
    }
    for (const kind of ['snapshots', 'actions']) {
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
    suspendPluginSample(now());
    frameObserver = null;
    taskObserver = null;
    inputObserver = null;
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
    session.snapshot = null;
    session.lastProbe = -Infinity;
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
            if (type === 'long-animation-frame') frameObserver = observer;
            if (type === 'longtask') taskObserver = observer;
            if (type === 'event') inputObserver = observer;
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
    if (session.pluginSample?.running) {
        if (!session.capabilities.interactions) session.pluginSample.inputPeak = null;
        if (!session.capabilities.tasks) session.pluginSample.tasks = null;
        if (session.capabilities.frames) session.pluginSample.since = session.start;
        else suspendPluginSample(now(), true);
    }
    tick = setInterval(sample, SECOND);
    if (session.pluginSample?.running) resumePluginSample(session.pluginSample, getSTContext());
    scheduleSnapshot(true);
    publish();
}

function flushHistory() {
    stopWatch();
    if (session.start !== null) checkpoint(session, now(), true);
}

export function monitor(enabled) {
    if (!enabled) {
        clearHistory();
        removeComparison();
    }
    if (Boolean(enabled) === monitoring()) return;
    if (!enabled) {
        stop();
        stop = null;
        Object.assign(session, newSession());
        publish();
        return;
    }
    const first = loadComparison();
    session.comparison = first ? { first, saved: true } : null;
    startHistory();
    const ctx = getSTContext();
    const bus = ctx?.eventSource;
    const types = ctx?.eventTypes || ctx?.event_types;
    if (!types?.APP_READY || !bus?.on) markAppReady();
    // 仅挂接可以成对解绑的酒馆事件源，防止反复启停时遗留永久监听。
    const detach = typeof bus?.off === 'function' ? bus.off : bus?.removeListener;
    const listeners = [];
    stop = () => {
        suspendPluginSample(now(), true);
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
