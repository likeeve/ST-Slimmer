import { clearWatch, takeStallReceipt } from './stall-watch.js';

// Only the newest checkpoint is stored. Keep the prior page's copy in memory
// so the first sample after reload cannot overwrite the report being viewed.
const key = 'st_slimmer_perf_v1';
const limit = 8192;
export const historyState = { previous: null, unavailable: false };
let dirty = false;
let savedAt = -Infinity;

export function startHistory() {
    const receipt = takeStallReceipt();
    historyState.pending = false;
    historyState.previous = null;
    historyState.unavailable = false;
    savedAt = -Infinity;
    dirty = false;
    let raw;
    try { raw = globalThis.sessionStorage.getItem(key); }
    catch { historyState.unavailable = true; return; }
    if (!raw || raw.length > limit) return;
    try {
        const lines = JSON.parse(raw);
        if (Array.isArray(lines) && lines.length && lines.length <= 50 &&
            lines.every(line => typeof line === 'string')) {
            historyState.previous = lines;
            receipt.then(confirmed => {
                if (!confirmed || historyState.previous !== lines || !lines.some(s => s.includes('橙标 · '))) return;
                lines.unshift('上次前台出现严重卡顿，随后独立观察线程至少 15 秒未收到响应。原因尚不确定。');
                historyState.pending = true;
            });
        }
    } catch { /* Ignore incomplete snapshots. */ }
}

export function clearHistory() {
    clearWatch();
    historyState.pending = false;
    historyState.previous = null;
    dirty = false;
    try {
        globalThis.sessionStorage.removeItem(key);
    } catch { /* Storage blocked. */ }
}

export function markHistoryDirty() { dirty = true; }

function summary(data) {
    const clock = at => new Date(performance.timeOrigin + at).toTimeString().slice(0, 8);
    // 首次暂存也可能在酒馆启动时执行，避免在主线程初始化地区日期格式器。
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('/');
    const lines = [
        '最后保存于 ' + date + ' ' + now.toTimeString().slice(0, 8) + '。普通刷新也会留下记录，无法判定是否卡死。最后几秒可能缺失。',
        '以下为上次页面的近期记录，后面的运行情况和配置属于本次页面。',
    ];
    const gen = data.generation || data.lastGeneration;
    // 高频异常可能在同一轮严重卡顿结束前挤掉时间线里的首次橙标。
    if (data.alertLevel === 2 && !data.events.some(e => e.label.startsWith('橙标 · '))) {
        lines.push('橙标 · 保存时仍处于严重卡顿状态');
    }
    if (gen) lines.push((gen.end == null ? '生成中' : '最近一次生成') +
        ' · ≥50 ms 波动 ' + gen.count + ' 次，最长 ' + Math.round(gen.max) + ' ms');
    for (const s of data.snapshots.slice(-2)) {
        lines.push(clock(s.at) + '　' + s.floors + ' 楼 / ' + s.nodes + ' 节点 / ' + s.frames + ' 个嵌入页面');
    }
    // Separate budgets keep repeated stalls from crowding out user actions.
    const events = [
        ...data.events.filter(e => e.duration).slice(-12),
        ...data.events.filter(e => /^(黄标|橙标) · /.test(e.label)).slice(-3),
        ...data.actions.slice(-8),
        ...(data.incidents || []).slice(-3),
    ].sort((a, b) => a.at - b.at);
    for (const e of events) {
        lines.push(clock(e.at) + '　' + e.label + (e.duration ? ' ' + Math.round(e.duration) + ' ms' : ''));
    }
    for (const [name, group] of [...data.errors].slice(-5)) {
        lines.push(clock(group.last) + '　异常 · ' + name + ' × ' + group.count);
    }
    return lines;
}

export function checkpoint(data, time, flush = false) {
    if (!dirty || historyState.unavailable || (!flush && time - savedAt < 10000)) return;
    dirty = false;
    try {
        const lines = summary(data).map(line => JSON.stringify(line.slice(0, 360)));
        // Count escaped UTF-16 units, commas and brackets once. Keep the header
        // and latest severe marker first, then fill from the newest records.
        let remaining = limit - 1;
        const keep = new Set();
        const take = i => {
            if (i < 0 || keep.has(i) || lines[i].length + 1 > remaining) return;
            remaining -= lines[i].length + 1;
            keep.add(i);
        };
        take(0);
        take(1);
        take(lines.findLastIndex(line => line.includes('橙标 · ')));
        for (let i = lines.length - 1; i >= 2; i--) take(i);
        const raw = '[' + lines.filter((_, i) => keep.has(i)).join(',') + ']';
        globalThis.sessionStorage.setItem(key, raw);
        savedAt = time;
    } catch { historyState.unavailable = true; }
}
