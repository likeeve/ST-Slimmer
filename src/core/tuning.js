import { getSTContext, isGenerating } from './context.js';
import { getSettings, saveSettings } from './settings.js';

// null 表示该档位保持原样。仅通过酒馆自己的设置处理器应用变更。
export const tuningFields = [
    { key: 'chat_truncation', label: '加载消息数量', targets: [20, 10, 5], min: 0, max: 1000,
        hint: '首次打开和每次加载更多的条数。' },
    { key: 'streaming_fps', label: '流式刷新帧率', targets: [20, 15, 10], min: 5, max: 100,
        hint: '降低每秒刷新次数，文字更新的间隔会变长。' },
    { key: 'smooth_streaming', label: '平滑流式', targets: [false, false, false],
        hint: '关闭模拟逐字输出，仍可正常流式回复。' },
    { key: 'stream_fade_in', label: '流式文字淡入', targets: [false, false, false],
        hint: '省去新文字出现时的淡入动画。' },
    { key: 'fast_ui_mode', label: '禁用背景模糊', targets: [null, true, true], event: 'change',
        hint: '去掉酒馆原生毛玻璃效果，可能影响主题外观。' },
    { key: 'reduced_motion', label: '减少动态效果', targets: [null, true, true], optional: [1],
        hint: '减少界面的动画和过渡效果。' },
    { key: 'noShadows', id: 'noShadowsmode', label: '禁用文字阴影', targets: [null, null, true],
        optional: [2], event: 'change', hint: '可能降低文字在复杂背景上的可读性。' },
    { key: 'auto_load_chat', id: 'auto-load-chat-checkbox', label: '启动时打开上次聊天',
        targets: [false, false, false], optional: [0, 1, 2], hint: '关闭后先进入首页，避免启动时直接加载大型聊天。' },
];

export function validValue(field, value) {
    return field.min == null ? typeof value === 'boolean'
        : Number.isInteger(value) && value >= field.min && value <= field.max && value % 5 === 0;
}

// 原生范围用于读取和恢复。自定义沿用最轻档的下限，上限放宽到 30。
export function recommendedRange(field) {
    return { min: Math.min(...field.targets), max: 30 };
}

export function validTarget(field, value, restoring = false) {
    if (!validValue(field, value)) return false;
    if (restoring || field.min == null) return true;
    const { min, max } = recommendedRange(field);
    return value >= min && value <= max;
}

export function suggestedValue(field, current, mode) {
    const target = field.targets[mode] ?? current;
    // 加载数量为 0 代表全部加载，负担最大。
    if (field.min != null && current > 0) return Math.min(current, target);
    return target;
}

function readControl(field) {
    const ctx = getSTContext();
    const control = document.getElementById(field.id || field.key);
    const value = ctx?.powerUserSettings?.[field.key];
    if (!ctx?.extensionSettings || typeof ctx.saveSettingsDebounced !== 'function'
        || !control || control.disabled || !validValue(field, value)) return null;
    if (field.min == null) {
        if (control.type !== 'checkbox' || control.checked !== value) return null;
    } else if (control.type !== 'range' || control.valueAsNumber !== value) return null;
    return { value, control };
}

export function readTuning() {
    return Object.fromEntries(tuningFields.map(field => [field.key, readControl(field)?.value]));
}

export function readUndo() {
    const records = getSettings().tuningUndo;
    const undo = {};
    for (const field of tuningFields) {
        const item = records?.[field.key];
        if (item && validValue(field, item.before) && validValue(field, item.after) && item.before !== item.after) {
            undo[field.key] = { before: item.before, after: item.after };
        }
    }
    return undo;
}

// 确认后重新校验，防止预览期间切换主题或手动调参导致覆盖。
export function commitTuning(changes, restoring = false) {
    if (isGenerating()) throw new Error('请等本次回复结束后再修改设置。');
    const undo = readUndo();
    const applied = {};
    const skipped = [];
    for (const field of tuningFields) {
        const key = field.key;
        const change = changes[key];
        if (!change) continue;
        const { before, after } = change;
        const live = readControl(field);
        if (!live || live.value !== before || !validTarget(field, after, restoring) || before === after
            || (restoring && (undo[key]?.after !== before || undo[key]?.before !== after))) {
            skipped.push(field.label);
            continue;
        }
        const { control } = live;
        const prop = field.min == null ? 'checked' : 'valueAsNumber';
        try {
            control[prop] = after;
            if (control[prop] === after) control.dispatchEvent(new Event(field.event || 'input', { bubbles: true }));
        } catch (err) {
            console.warn('[ST-Slimmer] 无法应用设置', key, err);
        }
        const actual = getSTContext()?.powerUserSettings?.[key];
        if (actual !== after) {
            if (validValue(field, actual)) control[prop] = actual;
            skipped.push(field.label);
            continue;
        }
        applied[key] = { before, after };
        delete undo[key];
    }
    const count = Object.keys(applied).length;
    if (count) {
        getSettings().tuningUndo = restoring ? undo : applied;
        saveSettings();
    }
    return { count, skipped, reloadChat: Boolean(applied.chat_truncation) };
}
