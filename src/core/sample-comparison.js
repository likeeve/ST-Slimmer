// 只持久化用户选中的一份摘要。不保存聊天、角色、操作记录或原始性能条目。
const key = 'st_slimmer_comparison_v1';
const validName = name => typeof name === 'string' && /^[\p{L}\p{N}_.()@ -]{1,96}$/u.test(name);

// 复用已有酒馆事件。每种场景只记是否出现，不保留输入、消息或事件参数。
const scenes = [
    ['CHAT_CHANGED', '切换聊天'], ['USER_MESSAGE_RENDERED', '发送消息'],
    ['GENERATION_STARTED', '开始生成'], ['CHARACTER_MESSAGE_RENDERED', '显示回复'],
    ['MORE_MESSAGES_LOADED', '加载历史'], ['MESSAGE_EDITED', '编辑消息'], ['MESSAGE_DELETED', '删除消息'],
];
const bits = new Map(scenes.map(([key], i) => [key, 1 << i]));
export function markSampleScene(sample, key) {
    sample.observed |= bits.get(key) || 0;
}

export function observedScenes(mask) {
    return scenes.filter((_, i) => mask & (1 << i)).map(([, label]) => label).join('、');
}

export function disabledPlugins(ctx) {
    const names = ctx?.extensionSettings?.disabledExtensions;
    if (!Array.isArray(names) || names.length > 256) return null;
    const list = names.map(name => typeof name === 'string' ? name.replace(/^third-party\//, '') : null);
    if (!list.every(validName)) return null;
    return [...new Set(list)].sort();
}

export function comparisonSummary(data) {
    return {
        duration: data.limit, trace: !!data.trace, frames: data.frames,
        severe: data.severe, longest: Math.round(data.longestFrame),
        input: data.inputPeak == null ? null : Math.round(data.inputPeak),
        disabled: data.initialDisabled, observed: data.observed ?? 0,
    };
}

export function saveComparison(first) {
    try {
        const raw = JSON.stringify(first);
        if (raw.length > 32768) return false;
        globalThis.sessionStorage.setItem(key, raw);
        return true;
    } catch { return false; }
}

export function loadComparison() {
    try {
        const raw = globalThis.sessionStorage.getItem(key);
        if (!raw || raw.length > 32768) return null;
        const { duration, trace, frames, severe, longest, input, disabled, observed = null } = JSON.parse(raw);
        const count = x => Number.isSafeInteger(x) && x >= 0;
        if (![30000, 60000].includes(duration) || typeof trace !== 'boolean' ||
            ![frames, severe, longest].every(count) || severe > frames ||
            !(input === null || count(input)) || !(disabled === null ||
            (Array.isArray(disabled) && disabled.length <= 256 && disabled.every(validName)))) return null;
        if (observed !== null && (!count(observed) || observed >= 1 << scenes.length)) return null;
        return { duration, trace, frames, severe, longest, input, disabled, observed };
    } catch { return null; }
}

export function removeComparison() {
    try { globalThis.sessionStorage.removeItem(key); } catch { /* 本页仍可清空 */ }
}

export function switchChanges(before, after) {
    if (!before || !after) return { count: null, text: '没读到完整的插件开关，请自行核对。' };
    const old = new Set(before), current = new Set(after);
    const off = after.filter(name => !old.has(name));
    const on = before.filter(name => !current.has(name));
    const count = off.length + on.length;
    const describe = names => names.slice(0, 4).join('、') + (names.length > 4 ? '等 ' + names.length + ' 个' : '');
    const text = [off.length && '已停用　' + describe(off), on.length && '已启用　' + describe(on)].filter(Boolean).join('\n');
    return { count, text: text || '插件开关和第一次相同。' };
}

export function comparisonIssue(data) {
    if (data.startup) return '检测开始时酒馆还在加载。等页面稳定后再测一次。';
    if (data.elapsed < data.limit) return '提前结束的结果只供查看。要做对比，请让检测自动结束。';
    if (data.switchChanged) return '检测期间插件开关有变化。请刷新后保持设置不变，再测一次。';
    return '';
}

export function compareSamples(first, data) {
    const next = comparisonSummary(data);
    const changes = switchChanges(first.disabled, next.disabled);
    const issue = comparisonIssue(data) || (first.duration !== next.duration || first.trace !== next.trace
        ? '两次检测条件不同，请按第一次的设置重测。' : '');
    if (issue) return { title: '这次暂时不能对比', finding: issue, tip: '第一次的记录还在，可以重新测。' };
    if (first.observed != null && first.observed !== next.observed) return {
        title: '两次记录到的操作不同', differentScenes: true,
        finding: '第一次：' + (observedScenes(first.observed) || '未记录到聊天操作') +
            '\n这次：' + (observedScenes(next.observed) || '未记录到聊天操作') +
            '\n' + changes.text + '\n画面变慢 ' + first.frames + ' → ' + next.frames + ' 次。',
        tip: '次数变化也可能与操作不同有关。请回到同一段聊天，重复第一次的操作再测。',
    };
    const delta = next.frames - first.frames;
    const severeDelta = next.severe - first.severe;
    const inputWorse = first.input != null && next.input != null && next.input >= 200 && next.input - first.input >= 100;
    let title = '两次画面变慢的次数差别不明显';
    // 只描述这两轮的变化。至少相差三次且达到较高次数的三成才突出方向。
    if (Math.abs(delta) >= Math.max(3, 0.3 * Math.max(first.frames, next.frames))) {
        title = delta < 0 ? '这次画面变慢的次数减少了' : '这次画面变慢的次数增加了';
        if (delta < 0 && (severeDelta > 0 || inputWorse)) title = '画面变慢的次数少了，但有些停顿更明显';
    } else if (Math.max(first.frames, next.frames) < 3) title = '两次都很少卡，暂时难判断';
    const input = value => value === null ? '未取得' : value ? value + ' 毫秒' : '未记录到';
    const lines = [
        changes.text,
        '同样测 ' + first.duration / 1000 + ' 秒，第一次 → 这次',
        '画面变慢　' + first.frames + ' → ' + next.frames + ' 次',
        '其中至少 100 毫秒　' + first.severe + ' → ' + next.severe + ' 次',
        '最慢一次画面更新　' + (first.frames ? first.longest + ' 毫秒' : '未记录到') + ' → ' + (next.frames ? next.longest + ' 毫秒' : '未记录到'),
        '操作响应最慢一次（≥50 毫秒）　' + input(first.input) + ' → ' + input(next.input),
    ];
    const tip = changes.count === 1 ? '一次对比还不能确定原因。手动恢复刚改的开关，刷新后重复同样的操作再测一次。'
        : changes.count > 1 ? '一次改了多个开关，无法分清影响。先恢复原设置，再只改一个重测。'
            : '这两次不能说明某个插件的影响。请确认只改了一个开关，并在同一段聊天里重复相同操作。';
    return { title, finding: lines.join('\n'), tip };
}
