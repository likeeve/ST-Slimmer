import { comparisonIssue, comparisonSummary, disabledPlugins } from './sample-comparison.js';

// 依赖连通分量是最小开关单位。内置功能和管家始终保留，包括它们直接或间接需要的插件。
export function pluginGroups(extensions) {
    const active = extensions.filter(e => !e.isDisabled);
    const candidates = new Map(active.filter(e => e.isThirdParty && !e.isSelf && e.rawName.startsWith('third-party/'))
        .map(e => [e.rawName, e]));
    const edges = new Map([...candidates.keys()].map(id => [id, new Set()]));
    const locked = new Set();
    for (const e of active) {
        for (const dep of e.dependencies || []) {
            if (!edges.has(dep)) continue;
            if (!edges.has(e.rawName)) locked.add(dep);
            else {
                edges.get(e.rawName).add(dep);
                edges.get(dep).add(e.rawName);
            }
        }
    }
    const groups = [], visited = new Set();
    for (const id of candidates.keys()) {
        if (visited.has(id)) continue;
        const queue = new Set([id]);
        for (const name of queue) {
            visited.add(name);
            for (const neighbor of edges.get(name)) queue.add(neighbor);
        }
        if (![...queue].some(name => locked.has(name))) groups.push([...queue]);
    }
    return groups;
}

export function sameSwitches(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    const left = new Set(a), right = new Set(b);
    return left.size === right.size && [...left].every(x => right.has(x));
}

// 用原始开关重建分组，避免刷新期间新增或更新的插件依赖被拆开。
export function groupsStillSafe(state, entries) {
    const off = new Set(state.original);
    const list = entries.map(e => ({ ...e, isDisabled: off.has(e.rawName) }));
    if (list.some(e => !e.isDisabled && e.manifestMissing)) return false;
    const current = new Map();
    for (const group of pluginGroups(list)) for (const name of group) current.set(name, group);
    return state.groups.every(group => sameSwitches(group, current.get(group[0])));
}

export function paused(state) {
    const enabled = new Set(state.current);
    return state.groups.flatMap((group, i) => enabled.has(i) ? [] : group);
}

export function targetSwitches(state) {
    return [...state.original, ...paused(state)];
}

// 若用户在外部调整过开关，只撤销管家仍在暂停的项目，不覆盖额外调整。
export function restoreSwitches(state, actual) {
    const off = paused(state);
    if (sameSwitches(actual, [...state.original, ...off])) return [...state.original];
    const changed = new Set(off);
    return actual.filter(id => !changed.has(id));
}

function indices(state, xs) {
    return Array.isArray(xs) && new Set(xs).size === xs.length &&
        xs.every(i => Number.isInteger(i) && !!state.groups[i]);
}

// 恢复只需要原始开关、分组和本轮启用项，历史损坏不应阻断恢复。
export function validBackup(state) {
    const strings = xs => Array.isArray(xs) && xs.every(x => typeof x === 'string' && x.length > 0);
    if (state?.version !== 1 || !strings(state.original) || !Array.isArray(state.groups) ||
        !state.groups.length || !state.groups.every(g => strings(g) && g.length)) return false;
    const names = state.groups.flat();
    const original = new Set(state.original);
    return new Set(names).size === names.length && names.every(x => /^third-party\/[^/]+$/.test(x) && !original.has(x)) &&
        indices(state, state.current);
}

const phases = new Set(['quick','control','left','right','joint','combine','subtract','single','verifyOff','verifyOn','done']);
export function validCheck(state) {
    if (!validBackup(state) || !phases.has(state.phase) || !indices(state, state.pool) || !state.pool.length ||
        !Array.isArray(state.log) || !state.log.length || state.log.length > 49 ||
        !state.log.every(row => indices(state, row?.on) && typeof row.problem === 'boolean')) return false;
    if (state.phase === 'subtract') return Number.isInteger(state.parts) && state.parts >= 2 &&
        state.parts <= state.pool.length && Number.isInteger(state.index) && state.index >= 0 && state.index < state.parts;
    if (state.phase === 'combine') {
        if (state.pool.length < 2 || (state.anchor != null && (!Number.isInteger(state.anchor) ||
            state.anchor < 1 || state.anchor >= state.pool.length))) return false;
        const expected = combinationPlan(state);
        return expected.phase === 'combine' && expected.current.join() === state.current.join();
    }
    if (state.phase === 'quick') {
        const { good, bad } = quickRange(state);
        const prefix = xs => xs.every((id, i) => id === i);
        return state.pool.length === state.groups.length && prefix(state.pool) && prefix(state.current) &&
            state.log.every(row => prefix(row.on)) && good < state.current.length && state.current.length < bad;
    }
    return true;
}

export function sampleForCheck(sample, context) {
    if (!sample || sample.running || comparisonIssue(sample) || !sample.initialDisabled ||
        !sameSwitches(sample.initialDisabled, disabledPlugins(context))) return null;
    const { duration, trace, frames, severe, longest } = comparisonSummary(sample);
    return { duration, trace, frames, severe, longest };
}

export function startCheck(groups, original, sample = null) {
    const pool = groups.map((_, i) => i);
    const state = { version: 1, groups, original: [...original], pool, current: [], phase: 'control',
        log: [{ on: pool, problem: true, sample }] };
    if (!validCheck(state)) throw Error('请先选出要测试的插件，并核对原来的开关。');
    return state;
}

// 每次只改一段相邻的组，保留已测正常的组合。-1 表示尚未测出正常状态，
// 不能假定全部暂停就一定正常。两端相差一组时只说明这组在该组合中的影响。
export function quickRange(state) {
    let good = -1, bad = state.groups.length;
    for (const row of state.log) {
        if (row.problem) bad = Math.min(bad, row.on.length);
        else good = Math.max(good, row.on.length);
    }
    return { good, bad, remaining: Math.ceil(Math.log2(bad - good)) };
}

export function quickRound(state) {
    const { good, bad } = quickRange(state);
    if (bad - good <= 1) throw Error('已经完成快速排查。');
    return { ...state, phase: 'quick', current: state.pool.slice(0, Math.ceil((good + bad) / 2)) };
}

export function startQuick(groups, original, sample = null) {
    return quickRound(startCheck(groups, original, sample));
}

// 只在进入排查时看一眼现有记录，不启动检测。没有可定位的来源时不猜。
export function suggestedGroup(groups, errors, sample) {
    const byPlugin = new Map();
    for (const group of groups) for (const id of group) byPlugin.set(id.slice('third-party/'.length), group);
    let hint;
    for (const { info } of errors.values()) {
        const group = byPlugin.get(info.plugin);
        if (group && info.evidence !== '资源路径') hint = { group, plugin: info.plugin, reason: '最近的脚本报错指向' };
    }
    if (hint || !sample || sample.running || comparisonIssue(sample)) return hint;
    let peak = 0;
    for (const row of sample.plugins.values()) {
        const group = byPlugin.get(row.plugin);
        if (group && row.peak >= 16 && row.peak > peak) {
            peak = row.peak;
            hint = { group, plugin: row.plugin, reason: '上次检测中有较慢任务的插件是' };
        }
    }
    return hint;
}

export function startFocused(groups, original, sample, focus) {
    if (!groups.includes(focus)) throw Error('请先选中要测试的插件。');
    const state = startCheck([...groups.filter(g => g !== focus), focus], original, sample);
    return { ...state, phase: 'quick', current: state.pool.slice(0, -1) };
}

// 只用已有线索排序，不生成两两组合表。
export function prioritizeGroups(groups, errors, sample, findings = []) {
    const byName = new Map(), scores = new Map();
    for (const group of groups) for (const id of group) byName.set(id, group);
    function rank(id, score) {
        const group = byName.get(id);
        if (group) scores.set(group, Math.max(scores.get(group) || 0, score));
    }
    for (const { info } of errors.values()) {
        if (info.evidence !== '资源路径') rank('third-party/' + info.plugin, 4);
        for (const name of info.related || []) rank('third-party/' + name, 2);
    }
    if (sample && !sample.running && !comparisonIssue(sample)) {
        for (const row of sample.plugins.values()) if (row.frames) rank('third-party/' + row.plugin, 3);
        const first = new Map();
        for (const rows of [sample.trace?.listeners, sample.trace?.activities]) {
            for (const { label, plugin } of rows?.values() || []) {
                if (label.includes('其他') || label.startsWith('触发酒馆事件')) continue;
                const id = 'third-party/' + plugin;
                if (!byName.has(id)) continue;
                if (!first.has(label)) first.set(label, id);
                else if (byName.get(first.get(label)) !== byName.get(id)) {
                    rank(first.get(label), 3);
                    rank(id, 3);
                }
            }
        }
    }
    for (const f of findings) {
        if (!/^(code_|cap_grp_)/.test(f.id)) continue;
        for (const ext of f.plugins || []) rank(ext.rawName, f.severity === 'info' ? 1 : 2);
    }
    return [...groups].sort((a,b) => (scores.get(b) || 0) - (scores.get(a) || 0));
}

export function continueCombination(state) {
    const { good, remaining } = quickRange(state);
    if (state.result !== 'difference' || remaining || good < 1) throw Error('请先缩小排查范围。');
    return combinationPlan({ ...state, result: undefined, anchor: good });
}

// 找到首次复现的最短前缀，固定最后加入的一组，再二分寻找另一组。
// 快速排查已经找到了第一组。完整排查从分开正常、合并异常的范围开始。
function combinationPlan(state) {
    const { pool, log, anchor } = state;
    const known = new Map(log.slice(1).map(row => [row.on.join(), row.problem]));
    const ask = current => ({ ...state, phase: 'combine', current });
    const unstable = () => ({ ...state, phase: 'done', result: 'unstable' });
    const confirm = ids => anchor == null ? verify({ ...state, pool: ids }) :
        { ...state, phase: 'done', result: 'combined', pool: ids };
    if (!known.has('')) return ask([]);
    if (known.get('')) return unstable();
    function boundary(list, fixed) {
        let low = 0, high = list.length;
        while (high - low > 1) {
            const mid = Math.ceil((low + high) / 2);
            const on = [...list.slice(0, mid), ...fixed];
            const result = known.get(on.join());
            if (result === undefined) return { pending: ask(on) };
            if (result) high = mid;
            else low = mid;
        }
        return { index: low };
    }
    const first = anchor == null ? boundary(pool, []) : { index: anchor };
    if (first.pending) return first.pending;
    const single = [pool[first.index]];
    if (!known.has(single.join())) return ask(single);
    if (known.get(single.join())) return confirm(single);
    if (!first.index) return unstable();
    const second = boundary(pool.slice(0, first.index), single);
    if (second.pending) return second.pending;
    const other = pool[second.index];
    if (!known.has(String(other))) return ask([other]);
    if (known.get(String(other))) return unstable();
    const pair = [other, ...single];
    if (!known.has(pair.join())) return ask(pair);
    if (known.get(pair.join())) return confirm(pair);
    // 两组不足以重现，回到已知有问题的较大组合，继续逐块排除。
    const wider = [...pool.slice(0, second.index + 1), ...single];
    if (wider.length <= 2) return unstable();
    return subtract({ ...state, pool: wider }, Math.min(4, wider.length), 0);
}

function verify(state) {
    return { ...state, phase: 'verifyOff', current: [] };
}

function split(state) {
    const pool = state.pool;
    if (pool.length === 1) return { ...state, phase: 'single', current: pool };
    return { ...state, phase: 'left', current: pool.slice(0, Math.ceil(pool.length / 2)) };
}

// 两半都正常时先复测合并，再逐步缩小每次移除的块，直到每次只去掉一组。
function subtract(state, parts, index) {
    const pool = state.pool;
    // 缩小范围时复用已经测过的正常组合，保留末尾独立的关闭、开启验证。
    const normal = new Set(state.log.filter(row => !row.problem).map(row => row.on.join(',')));
    while (true) {
        if (index >= parts) {
            if (parts === pool.length) return verify(state);
            parts = Math.min(parts * 2, pool.length);
            index = 0;
        }
        const start = Math.floor(index * pool.length / parts);
        const end = Math.floor((index + 1) * pool.length / parts);
        const current = [...pool.slice(0, start), ...pool.slice(end)];
        if (!normal.has(current.join(','))) return { ...state, phase: 'subtract', parts, index, current };
        index++;
    }
}

export function nextCheck(previous, problem, sample = null) {
    if (problem == null) return previous;
    const { phase, pool, current, parts, index } = previous;
    const state = { ...previous, log: [...previous.log, { on: current, problem, sample }] };
    const finish = result => ({ ...state, phase: 'done', result });
    if (phase === 'quick') {
        const { bad, remaining } = quickRange(state);
        if (bad === 0) return finish('outside');
        if (!remaining) return finish('difference');
        if (state.log.length >= 3) return finish('shortlist');
        return quickRound(state);
    }
    if (phase === 'verifyOn') return finish(problem ? 'confirmed' : 'unstable');
    if (state.log.length >= 48) return finish('limit');
    switch (phase) {
        case 'control': return problem ? finish('outside') : split(state);
        case 'left':
        case 'right':
            if (problem) return current.length === 1 ? verify({ ...state, pool: current }) : split({ ...state, pool: current });
            return phase === 'left'
                ? { ...state, phase: 'right', current: pool.slice(current.length) }
                : { ...state, phase: 'joint', current: pool };
        case 'single': return problem ? verify(state) : finish('unstable');
        case 'joint':
            if (!problem) return finish('unstable');
            return pool.length === 2 ? verify(state) : combinationPlan(state);
        case 'combine': return combinationPlan(state);
        case 'subtract':
            if (!problem) return subtract(state, parts, index + 1);
            if (current.length === 1) return verify({ ...state, pool: current });
            return subtract({ ...state, pool: current }, Math.min(current.length, Math.max(2, parts - 1)), 0);
        case 'verifyOff': return problem ? finish('unstable') : { ...state, phase: 'verifyOn', current: pool };
        default: throw Error('本轮已结束，请恢复原来的开关。');
    }
}
