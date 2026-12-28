// 仅在进阶检测中创建。周期计数随已有监测节拍清零，结果只保留每类最明显的一例。
export function beginBehavior(state, since) {
    state.trace.signals ??= new Map();
    state.behavior = new Map();
    state.identities = new WeakMap();
    state.nextId = 0;
    state.period = since;
    state.changed = 0;
    state.switchedAt = Infinity;
}

function rowFor(state, plugin) {
    let row = state.behavior.get(plugin);
    if (!row) {
        if (state.behavior.size >= 32) {
            state.trace.limited = true;
            return;
        }
        row = { plugin, timer: 0, network: 0, dom: 0, ms: 0,
            idle: 0, busy: 0, interval: false };
        state.behavior.set(plugin, row);
    }
    row.active = true;
    return row;
}

function flag(state, row, kind, score, message) {
    const signals = state.trace.signals;
    if ((signals.get(kind)?.score || 0) < score) signals.set(kind, { plugin: row.plugin, score, message });
}

function identity(state, obj) {
    if (!state.identities.has(obj)) state.identities.set(obj, ++state.nextId);
    return state.identities.get(obj);
}

export function registration(state, plugin, target, listener, label) {
    if (!label) return;
    const row = rowFor(state, plugin);
    if (!row) return;
    row.seen ??= new Map();
    row.registrations ??= new Set();
    const key = identity(state, target) + '/' + identity(state, listener) + '/' + label;
    if (!row.seen.has(key) && row.seen.size >= 64) {
        state.trace.limited = true;
        return;
    }
    const count = (row.seen.get(key) || 0) + 1;
    row.seen.set(key, count);
    row.registrations.add(key);
    if (count >= 3) flag(state, row, 'listener', count,
        '为同一处的“' + label + '”登记了 ' + count + ' 次相同的操作。这不代表它真的会执行 ' + count + ' 次。');
}

export function newInterval(state, plugin) {
    const row = rowFor(state, plugin);
    if (row) row.interval = true;
}

export function execution(state, plugin, kind, duration, generation, start) {
    const row = rowFor(state, plugin);
    if (!row) return;
    row.ms += duration;
    if (kind !== '动画更新') row.timer++;
    if (kind === '重复任务' && generation < state.changed && start >= state.switchedAt + 3000) {
        flag(state, row, 'switch', 1, '切换聊天 3 秒后，之前的定时任务还在运行。全局功能也会这样，留意是否越切越卡。');
    }
}

export function finishPeriod(state, now, quiet) {
    const span = now - state.period;
    const valid = span >= 750 && span <= 1500;
    for (const row of state.behavior.values()) {
        if (!row.active) {
            row.idle = row.busy = 0;
            continue;
        }
        row.active = false;
        for (const [key, threshold, label] of rates) {
            if (valid && row[key] >= threshold) {
                row[key + 'Hits'] = (row[key + 'Hits'] || 0) + 1;
                const hits = row[key + 'Hits'];
                if (hits >= 3) flag(state, row, key, hits, '检测中有 ' + hits + ' 个时段（每段约 1 秒），每段至少' + label + threshold + ' 次。');
            }
            row[key] = 0;
        }
        if (row.interval && row.registrations?.size) for (const key of row.registrations) {
            row.setup ??= new Map();
            const count = (row.setup.get(key) || 0) + 1;
            row.setup.set(key, count);
            if (count >= 2) flag(state, row, 'setup', count,
                '有 ' + count + ' 次同时安排了相同的事件处理和新的定时任务。可能在重复启动，留意点一次是否执行多次。');
        }
        row.interval = false;
        row.registrations?.clear();
        if (valid && quiet && row.ms >= 50) {
            row.idle++;
            row.busy += row.ms;
            if (row.idle >= 3) flag(state, row, 'idle', row.idle,
                '没检测到操作时，连续约 ' + row.idle + ' 秒都在忙，任务共用时约 ' + Math.round(row.busy) + ' 毫秒。');
        } else row.idle = row.busy = 0;
        row.ms = 0;
    }
    state.period = now;
}

const rates = [['timer', 30, '执行定时任务 '], ['network', 4, '发起网络请求 '], ['dom', 6, '尝试修改页面 ']];

// 不读请求、响应、节点或属性。预算用完后只转发。
function observe(gate, original, key, caller) {
    return function () {
        const state = gate.current;
        if (!state || state.reading) return Reflect.apply(original, this, arguments);
        if (state[key] <= 0) {
            state.trace.limited = true;
            return Reflect.apply(original, this, arguments);
        }
        let plugin;
        if (performance.now() < state.deadline) {
            state[key]--;
            state.reading = true;
            try { plugin = caller(new Error().stack); }
            catch { /* 无法定位时跳过 */ }
            finally { state.reading = false; }
        }
        const result = Reflect.apply(original, this, arguments);
        if (plugin && state === gate.current) {
            const row = rowFor(state, plugin);
            if (row) row[key]++;
        }
        return result;
    };
}

export function installBehavior(gate, host, install, caller) {
    for (const [target, key, methods] of [
        [host, 'network', ['fetch']], [host.XMLHttpRequest?.prototype, 'network', ['send']],
        [host.Node?.prototype, 'dom', ['appendChild', 'insertBefore', 'removeChild', 'replaceChild']],
        [host.Element?.prototype, 'dom', ['setAttribute', 'removeAttribute', 'append', 'replaceChildren']],
    ]) {
        for (const method of methods) {
            if (!install(target, method, original => observe(gate, original, key, caller))) {
                gate.current.trace.unavailable.add(key === 'dom' ? '部分页面修改' : '部分网络请求');
            }
        }
    }
}

export function behaviorSummary(trace, name = id => id) {
    if (!trace?.signals) return [];
    if (!trace.signals.size) return ['这次抽查没发现明显的重复活动。检测前已开始的任务可能看不到。'];
    const lines = [];
    for (const key of ['idle', 'setup', 'listener', 'switch', 'timer', 'network', 'dom']) {
        const signal = trace.signals.get(key);
        if (signal) lines.push(name(signal.plugin) + '：' + signal.message);
    }
    return lines;
}
