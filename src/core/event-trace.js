import { registration } from './plugin-behavior.js';

// 只输出固定名称。自定义事件、选择器和事件参数可能含有用户内容。
const pageNames = new Map(Object.entries({
    click: '点击', dblclick: '双击', input: '输入', change: '修改选项',
    keydown: '按键', keyup: '松开按键', scroll: '滚动', wheel: '滚轮',
    pointerdown: '按下', pointermove: '移动指针', mousemove: '移动鼠标',
    touchstart: '触摸', touchmove: '滑动', resize: '调整窗口', message: '页面通信',
}));
const tavernNames = {
    CHAT_CHANGED: '切换聊天', CHAT_LOADED: '加载聊天', MORE_MESSAGES_LOADED: '加载更多消息',
    MESSAGE_SENT: '发送消息', MESSAGE_RECEIVED: '收到消息', MESSAGE_EDITED: '编辑消息',
    MESSAGE_DELETED: '删除消息', MESSAGE_SWIPED: '切换回复', USER_MESSAGE_RENDERED: '显示用户消息',
    CHARACTER_MESSAGE_RENDERED: '显示角色回复', GENERATION_STARTED: '开始生成',
    GENERATION_ENDED: '结束生成', GENERATION_STOPPED: '停止生成', STREAM_TOKEN_RECEIVED: '流式接收',
    SETTINGS_UPDATED: '更新设置', THEME_UPDATED: '更换主题',
};

function record(map, trace, plugin, label, ms = 0) {
    const key = plugin + '/' + label;
    if (!map.has(key) && map.size >= 32) {
        trace.limited = true;
        return;
    }
    const row = map.get(key) || { plugin, label, count: 0, ms: 0, peak: 0 };
    row.count++;
    row.ms += ms;
    row.peak = Math.max(row.peak, ms);
    map.set(key, row);
}

// 浏览器原生长帧能覆盖抽查开始前已存在的页面监听。只提取事件类型。
export function collectPageListener(sample, script, plugin, ms) {
    if (!sample.trace || !plugin || script.invokerType !== 'event-listener') return;
    const raw = script.invoker;
    const type = typeof raw === 'string' ? raw.slice(-64).split('.').pop().replace(/^on/, '') : '';
    record(sample.trace.listeners, sample.trace, plugin, pageNames.get(type) || '其他页面操作', ms);
}

// 调用原方法时原样传入监听函数，保留去重、移除、once、signal 和调用顺序。
function observe(gate, original, names, page, emit, caller, register = page) {
    const budget = emit ? 'emit' : page ? 'page' : 'bus';
    return function (event, listener) {
        const state = gate.current;
        if (!state || state.reading) return Reflect.apply(original, this, arguments);
        let plugin;
        if (state[budget] <= 0) state.trace.limited = true;
        else if ((emit || typeof listener === 'function' || (page && listener && typeof listener === 'object')) &&
            performance.now() < state.deadline) {
            state[budget]--;
            state.reading = true;
            try {
                plugin = caller(new Error().stack);
            } catch { /* 来源不可读时仍然执行原操作 */ }
            finally { state.reading = false; }
        }
        const result = Reflect.apply(original, this, arguments);
        if (plugin && gate.current === state) {
            if (register && this && (typeof this === 'object' || typeof this === 'function')) {
                registration(state, plugin, this, listener, names.get(event));
            }
            const kind = page ? '页面监听' : emit ? '触发酒馆事件' : '酒馆监听';
            record(state.trace.activities, state.trace, plugin, kind + ' · ' + (names.get(event) || '其他'));
        }
        return result;
    };
}

export function installEventTrace(gate, host, context, install, caller) {
    const trace = gate.current.trace;
    trace.listeners ??= new Map();
    trace.activities ??= new Map();
    const names = new Map();
    const types = context?.eventTypes || context?.event_types;
    for (const [key, label] of Object.entries(tavernNames)) {
        if (typeof types?.[key] === 'string') names.set(types[key], label);
    }
    if (!install(host.EventTarget?.prototype, 'addEventListener',
        original => observe(gate, original, pageNames, true, false, caller))) trace.unavailable.add('页面监听登记');
    const bus = context?.eventSource;
    for (const key of ['on', 'once', 'makeFirst', 'makeLast', 'emit', 'emitAndWait']) {
        const emit = key.startsWith('emit');
        const ok = install(bus, key, original => observe(gate, original, names, false, emit, caller, key === 'on' || key === 'once'));
        if (!ok && (key === 'on' || key === 'emit')) trace.unavailable.add(emit ? '酒馆事件触发' : '酒馆监听登记');
    }
}

export function eventSummary(trace) {
    const lines = [];
    if (trace.listeners.size) {
        lines.push('慢画面中实际执行的页面监听（已计入脚本耗时）');
        for (const r of [...trace.listeners.values()].sort((a, b) => b.ms - a.ms)) {
            lines.push(r.plugin + ' · ' + r.label + ' · ' + r.count + ' 次 · 合计 ' +
                r.ms.toFixed(1) + ' ms · 最长 ' + r.peak.toFixed(1) + ' ms');
        }
    }
    if (trace.activities.size) {
        lines.push('抽到的监听登记和事件触发（仅供对照，登记次数不代表实际执行次数或耗时）');
        for (const r of trace.activities.values()) lines.push(r.plugin + ' · ' + r.label + ' · ' + r.count + ' 次');
    }
    return lines;
}
