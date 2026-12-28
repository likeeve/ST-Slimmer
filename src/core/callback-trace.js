import { pluginLocation } from './plugin-errors.js';
import { eventSummary, installEventTrace } from './event-trace.js';
import { beginBehavior, installBehavior, behaviorSummary, execution, finishPeriod, newInterval } from './plugin-behavior.js';

const self = pluginLocation(import.meta.url).plugin;

const methods = [
    ['setTimeout', '延时任务', 8],
    ['setInterval', '重复任务', 8],
    ['requestAnimationFrame', '动画更新', 16],
];

// 只看紧邻包装函数的调用者。跳过共享调度器向上找插件容易误判。
function caller(stack) {
    if (typeof stack !== 'string') return;
    const lines = stack.slice(0, 4096).split('\n', 3);
    const frame = lines[0] === 'Error' ? lines[2] : lines[1];
    const url = frame?.trim().match(/^(?:at\s+(?:[^(]*\()?|[^@]*@)(https?:\/\/\S+?):\d+:\d+\)?$/)?.[1];
    const plugin = pluginLocation(url, 0, 0, false).plugin;
    return plugin === self ? undefined : plugin;
}

// 已交给浏览器的计时器不能取消或重排。结束后只转发，不持有采样对象。
function timed(gate, fn, plugin, kind, generation) {
    return function () {
        const state = gate.current;
        if (!state || state.calls >= 128) return Reflect.apply(fn, this, arguments);
        const start = performance.now();
        if (start >= state.deadline) return Reflect.apply(fn, this, arguments);
        state.calls++;
        try {
            return Reflect.apply(fn, this, arguments);
        } finally {
            const end = performance.now();
            if (gate.current === state && end <= state.deadline) {
                execution(state, plugin, kind, end - start, generation, start);
                const rows = state.trace.rows;
                const key = plugin + '/' + kind;
                let row = rows.get(key);
                if (!row && rows.size < 64) {
                    row = { plugin, kind, count: 0, ms: 0, peak: 0 };
                    rows.set(key, row);
                }
                if (row) {
                    row.count++;
                    row.ms += end - start;
                    row.peak = Math.max(row.peak, end - start);
                } else state.trace.limited = true;
            }
        }
    };
}

function intercept(gate, original, kind, limit) {
    let remaining = limit;
    let epoch = gate.current.epoch;
    return function (...args) {
        const state = gate.current;
        let plugin;
        if (state && !state.reading && typeof args[0] === 'function') {
            if (epoch !== state.epoch) {
                epoch = state.epoch;
                remaining = limit;
            }
            if (remaining > 0 && performance.now() < state.deadline) {
                remaining--;
                state.reading = true;
                try {
                    plugin = caller(new Error().stack);
                    if (plugin) args[0] = timed(gate, args[0], plugin, kind, state.changed);
                } catch { /* 不让来源读取失败影响任务注册 */ }
                finally { state.reading = false; }
            } else state.trace.limited = true;
        }
        const result = Reflect.apply(original, this, args);
        if (plugin && state === gate.current && kind === '重复任务') {
            newInterval(state, plugin);
        }
        return result;
    };
}

export function startCallbackTrace(sample, host = window, context) {
    const trace = sample.trace ??= { rows: new Map(), unavailable: new Set(), limited: false };
    const budgets = { page: 4, bus: 4, emit: 4, network: 6, dom: 8 };
    const gate = { current: { trace, ...budgets, epoch: 0, calls: 0, deadline: sample.since + sample.limit - sample.elapsed } };
    beginBehavior(gate.current, sample.since);
    const installed = [];
    function install(target, key, wrap) {
        try {
            if (!target) return false;
            const own = Object.getOwnPropertyDescriptor(target, key);
            if (own && !own.writable) return false;
            const original = target[key];
            if (typeof original !== 'function') return false;
            const wrapped = wrap(original);
            Object.defineProperty(target, key, own ? { ...own, value: wrapped } :
                { value: wrapped, writable: true, configurable: true });
            installed.push({ target, key, own, wrapped });
            return true;
        } catch { return false; }
    }
    for (const [key, kind, limit] of methods) {
        if (!install(host, key, original => intercept(gate, original, kind, limit))) trace.unavailable.add(kind);
    }
    try {
        installEventTrace(gate, host, context, install, caller);
    } catch { trace.unavailable.add('事件来源'); }
    try { installBehavior(gate, host, install, caller); }
    catch { trace.unavailable.add('页面修改或网络请求'); }
    return {
        changed(time) {
            if (!gate.current) return;
            gate.current.changed++;
            gate.current.switchedAt = time;
        },
        tick(time = performance.now(), quiet = false) {
            if (!gate.current) return;
            finishPeriod(gate.current, time, quiet);
            if (gate.current.calls >= 128) trace.limited = true;
            gate.current.calls = 0;
            Object.assign(gate.current, budgets);
            gate.current.epoch++;
        },
        stop() {
            if (gate.current) finishPeriod(gate.current, Math.min(performance.now(), gate.current.deadline), false);
            gate.current = null;
            for (const { target, key, own, wrapped } of installed) {
                try {
                    if (Object.getOwnPropertyDescriptor(target, key)?.value !== wrapped) continue;
                    if (own) Object.defineProperty(target, key, own);
                    else delete target[key];
                } catch { /* 已停用，保留其他插件的修改 */ }
            }
            installed.length = 0;
        },
    };
}

export function traceSummary(trace) {
    if (!trace) return [];
    const rows = [...trace.rows.values()].sort((a, b) => b.ms - a.ms);
    return [
        '额外抽查 · 定时任务和动画只看新安排的任务。同步用时可能与长帧重叠，请勿相加。',
        ...behaviorSummary(trace),
        ...(trace.signals?.size ? ['每类只列一个例子。频繁活动也可能是正常功能，不能据此认定卡顿原因。'] : []),
        ...(trace.unavailable.size ? ['无法抽查：' + [...trace.unavailable].join('、')] : []),
        ...(trace.limited ? ['已限制抽查量，部分任务未统计。'] : []),
        ...rows.map(r => r.plugin + ' · ' + r.kind + ' · 抽到 ' + r.count + ' 次 · 合计 ' +
            r.ms.toFixed(1) + ' ms · 最长 ' + r.peak.toFixed(1) + ' ms'),
        ...eventSummary(trace),
    ];
}
