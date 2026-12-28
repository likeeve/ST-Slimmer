import { pluginLocation } from './plugin-errors.js';
import { traceSummary } from './callback-trace.js';
import { collectPageListener } from './event-trace.js';
import { compareSamples, observedScenes } from './sample-comparison.js';

// 浏览器可能把被计时的整个回调记到包装函数上，不能据此给管家排名。
const wrapperUrl = new URL('./callback-trace.js', import.meta.url).href;

// 只在用户发起的前台采样期间读取脚本条目，不保留原始条目、URL 或 DOM。
export function newPluginSample(seconds, time, hasTasks = false) {
    return {
        limit: seconds * 1000, elapsed: 0, since: time, running: true,
        frames: 0, severe: 0, attributed: 0, missing: 0, otherMs: 0, pluginMs: 0,
        longestFrame: 0, longestScene: '', unavailable: 0,
        render: {
            styles: 0, styleCount: 0, layout: 0, layoutCount: 0,
            blocking: 0, blockingCount: 0, forced: 0, forcedCount: 0,
            pairedStyle: 0, pairedLayout: 0, peakRender: 0, peakFrame: 0, peakForced: 0,
        },
        plugins: new Map(), inputs: [], activity: [], observed: 0,
        tasks: hasTasks ? { count: 0, ms: 0 } : null,
    };
}

export function sampleElapsed(sample, time) {
    const current = sample.since == null ? 0 : Math.max(0, time - sample.since);
    return Math.min(sample.limit, sample.elapsed + current);
}

export function sampleScene(sample, at, generation) {
    if (generation) return generation;
    const last = sample.activity.findLast(e => e.at <= at && at - e.at <= 3000);
    if (last) return last.label;
    if (sample.inputs.some(t => t <= at && at - t <= 3000)) return '交互期间';
    return at - sample.since >= 3000 ? '无近期操作' : '其他前台';
}

// 长任务只能用于同期页面对照，不能把一整条任务的耗时算到某个插件上。
export function collectPageTask(sample, at, duration) {
    if (!sample?.running || !sample.tasks || sample.since == null || at < sample.since) return;
    const remaining = sample.limit - sample.elapsed - (at - sample.since);
    if (remaining <= 0 || duration < 50 || !Number.isFinite(at + duration)) return;
    sample.tasks.count++;
    sample.tasks.ms += Math.min(duration, remaining);
}

// 只读浏览器已经计算的数字。不能用整帧减去脚本耗时来推算排版耗时。
const validTime = value => Number.isFinite(value) && value >= 0;
function collectRendering(render, frame, duration) {
    const style = frame.styleDuration;
    const layout = frame.layoutDuration;
    const blocking = frame.blockingDuration;
    if (validTime(blocking)) {
        render.blocking += blocking;
        render.blockingCount++;
    }
    if (validTime(style)) {
        render.styles += style;
        render.styleCount++;
    }
    if (validTime(layout)) {
        render.layout += layout;
        render.layoutCount++;
    }
    // 只在同一帧两个字段都已知时比较。保存耗时最高的一次，不保留逐帧数据。
    if (validTime(style) && validTime(layout) && style + layout <= duration) {
        render.pairedStyle += style;
        render.pairedLayout += layout;
        if (style + layout > render.peakRender) {
            render.peakRender = style + layout;
            render.peakFrame = duration;
        }
    }
}

function forcedTime(script) {
    const combined = script.forcedStyleAndLayoutDuration;
    if (validTime(combined)) return combined;
    const style = script.forcedStyleDuration, layout = script.forcedLayoutDuration;
    return validTime(style) && validTime(layout) ? style + layout : null;
}

export function collectPluginFrame(sample, frame, generationAt) {
    if (!sample?.running || sample.since == null) return;
    const { startTime, duration } = frame;
    const deadline = sample.since + sample.limit - sample.elapsed;
    if (!Number.isFinite(startTime + duration) || duration <= 0 || startTime < sample.since || startTime >= deadline) return;
    sample.frames++;
    if (duration >= 100) sample.severe++;
    if (duration > sample.longestFrame) {
        sample.longestFrame = duration;
        sample.longestScene = sampleScene(sample, startTime, generationAt(startTime));
    }
    const render = sample.render;
    // 跨越结束边界的整帧指标无法精确拆分。
    if (startTime + duration <= deadline) collectRendering(render, frame, duration);
    let attributed = false;
    let hasTiming = false;
    try {
        const scripts = frame.scripts;
        if (scripts == null) sample.unavailable++;
        for (const script of scripts || []) {
            if (!Number.isFinite(script.duration) || script.duration <= 0) continue;
            const at = Number.isFinite(script.startTime) ? script.startTime : startTime;
            const ms = Math.min(deadline, at + script.duration) - Math.max(at, sample.since);
            if (ms <= 0) continue;
            hasTiming = true;
            const forced = at >= sample.since && at + script.duration <= deadline ? forcedTime(script) : null;
            if (forced != null) {
                render.forced += forced;
                render.forcedCount++;
                render.peakForced = Math.max(render.peakForced, forced);
            }
            const source = script.sourceURL;
            const plugin = source === wrapperUrl ? null : pluginLocation(source, 0, 0, false).plugin;
            if (!plugin || (!sample.plugins.has(plugin) && sample.plugins.size >= 200)) {
                sample.otherMs += ms;
                continue;
            }
            let row = sample.plugins.get(plugin);
            if (!row) {
                row = { plugin, ms: 0, peak: 0, frames: 0, lastFrame: 0, forced: 0, scenes: new Map() };
                sample.plugins.set(plugin, row);
            }
            const scene = sampleScene(sample, at, generationAt(at));
            row.scenes.set(scene, (row.scenes.get(scene) || 0) + ms);
            row.ms += ms;
            if (forced != null) row.forced += forced;
            row.peak = Math.max(row.peak, ms);
            if (row.lastFrame !== sample.frames) {
                row.lastFrame = sample.frames;
                row.frames++;
            }
            attributed = true;
            sample.pluginMs += ms;
            collectPageListener(sample, script, plugin, ms);
        }
    } catch { if (!hasTiming) sample.unavailable++; }
    if (!hasTiming) sample.missing++;
    if (attributed) sample.attributed++;
}

export const sampleNote = '排行仅统计浏览器在长动画帧中列出的插件脚本。普通帧及未知来源无法排名。页面长任务与长帧可能重叠，耗时不能相加。结果不代表 CPU 占用，也不能单独证明卡顿原因。';
export const msLabel = n => n.toFixed(1) + ' ms';
export const sampleRanking = (sample, mode = 'ms') => [...sample.plugins.values()].sort((a, b) =>
    mode === 'frames' ? b.frames - a.frames || b.ms - a.ms : b.ms - a.ms || b.frames - a.frames);
export const sceneSummary = row => [...row.scenes].sort((a, b) => b[1] - a[1])
    .map(([scene, ms]) => scene + ' ' + msLabel(ms)).join(' · ');

export function sampleResult(sample) {
    if (!sample.frames) return sample.tasks?.count
        ? '记录到 ' + sample.tasks.count + ' 次页面长任务，但没有可用于定位插件的长帧。'
        : '这次没有记录到画面更新较慢的情况。';
    if (sample.attributed) return '有 ' + sample.plugins.size + ' 个插件参与了较慢的画面更新，按记录到的脚本耗时排列。';
    if (sample.trace && sample.missing === sample.frames) return '浏览器没有提供慢画面的脚本明细。';
    if (sample.unavailable === sample.frames) return '浏览器没有提供脚本明细，无法判断涉及哪些插件。';
    if (sample.missing === sample.frames) return '没有脚本明细，无法确认涉及哪些插件。';
    return '记录到了脚本耗时，但无法对应到具体插件。';
}

export function frameSummary(sample) {
    if (!sample.frames) return '';
    const scene = !sample.longestScene || sample.longestScene === '其他前台' ? '' : '（' + sample.longestScene + '）';
    return '画面更新较慢 ' + sample.frames + ' 次，最长一次 ' + Math.round(sample.longestFrame) + ' 毫秒' + scene + '。';
}

// 仅用于挑选值得优先尝试的对照操作，不给插件定性。
export function sampleAdvice(sample) {
    const r = sample.render;
    const peak = r.peakRender;
    if (peak >= 16 && peak >= r.peakFrame / 3 && peak > r.peakForced) {
        const layout = r.pairedLayout >= r.pairedStyle;
        return {
            finding: (r.peakFrame === sample.longestFrame ? '最慢的这次，' : '有一次更新用了 ' + Math.round(r.peakFrame) + ' 毫秒，其中 ') +
                Math.round(peak) + ' 毫秒用于计算外观和排版。',
            tip: layout
                ? '可以先换到消息较少的聊天，重复刚才的操作，看看是否更流畅。'
                : '可以先暂时换回默认主题，重复刚才的操作，看看是否更流畅。',
        };
    }
    if (r.peakForced >= 16) {
        return {
            finding: '有一次脚本运行时，浏览器花了 ' + Math.round(r.peakForced) + ' 毫秒重新计算界面。',
            tip: '如果开了实时更新的状态栏或动态面板，先收起一个，再做一次相同操作对比。',
        };
    }
    return { finding: '', tip: '' };
}

// 只在看结果或导出时比较已有汇总。相近的不同插件不按遍历顺序点名。
function strongest(rows, field, minimum) {
    let best, next;
    for (const row of rows) {
        if (row[field] < minimum * 0.8) continue;
        if (!best || row[field] > best[field]) {
            if (best?.plugin !== row.plugin) next = best;
            best = row;
        } else if (row.plugin !== best.plugin && (!next || row[field] > next[field])) next = row;
    }
    if (!best || best[field] < minimum) return {};
    return { best, close: !!next && next[field] >= best[field] * 0.8 };
}

export function sampleDiagnosis(sample, name = id => id) {
    const trace = sample.trace;
    const render = sampleAdvice(sample);
    const scripts = strongest(sample.plugins.values(), 'peak', 16);
    const row = scripts.best;
    const retry = trace
        ? '先不要停用插件。到总览点「帮我看看」，对照刚才的操作时间查看波动和报错。'
        : '勾选「同时排查插件影响」再测一次。';
    const compare = '只暂停这个插件的相关功能再试，测完记得恢复。';
    // 界面计算可能已包含在脚本耗时中，优先给出不必停用插件的对照办法。
    if (render.finding && (!row || scripts.close || sample.render.peakForced >= row.peak / 2 ||
        sample.render.peakRender >= row.peak)) {
        return { title: '界面更新用时较多', ...render };
    }
    if (scripts.close) return {
        title: '几个插件的单次用时接近',
        finding: '它们都参与过较慢的画面更新，暂时无法判断该先查哪一个。',
        tip: retry, retryTrace: !trace,
    };
    if (row) {
        const label = '「' + name(row.plugin) + '」';
        let action = '';
        if (trace) {
            for (const listener of trace.listeners.values()) {
                if (listener.plugin === row.plugin && listener.peak === row.peak) {
                    action = '处理「' + listener.label + '」时，';
                    break;
                }
            }
        }
        let extra = '';
        if (trace) {
            for (const task of trace.rows.values()) {
                if (task.plugin === row.plugin && task.peak >= 16) {
                    extra = '抽查也看到了它安排的' + task.kind + '，两处用时可能重叠。';
                    break;
                }
            }
        }
        return {
            title: '可以先查' + label,
            finding: action + '它有一次运行了 ' + Math.round(row.peak) + ' 毫秒。' + (extra || '还不能确定原因。'),
            tip: compare,
        };
    }
    // 抽查不限定慢画面，不能推断任务和慢画面同时发生。
    if (trace?.rows.size) {
        const peak = strongest(trace.rows.values(), 'peak', 16);
        const candidate = peak.best ? peak : strongest(trace.rows.values(), 'ms', 100);
        const task = candidate.best;
        if (candidate.close) return {
            title: '抽到的几项任务用时接近',
            finding: '这些任务也可能在画面流畅时运行，暂时无法判断哪一个和卡顿有关。',
            tip: retry, retryTrace: !trace,
        };
        if (task) return {
            title: '抽查发现用时较多的' + task.kind,
            finding: '「' + name(task.plugin) + '」安排的' + task.kind +
                (peak.best ? '有一次用了 ' + Math.round(task.peak) : '抽到 ' + task.count + ' 次，合计用了 ' + Math.round(task.ms)) +
                ' 毫秒。还不能确定它和卡顿有关。',
            tip: compare,
        };
    }
    if (sample.frames || sample.tasks?.count) return {
        title: '页面有些慢，暂时无法确定原因',
        finding: sample.attributed ? '有插件参与画面更新，但没有哪一次运行特别突出。'
            : sample.frames ? sampleResult(sample) : '页面有 ' + sample.tasks.count + ' 次较长时间在忙，浏览器没给出对应的插件名。',
        tip: retry, retryTrace: !trace,
    };
    return {
        title: '这次没测到明显的画面卡顿',
        smooth: true,
        finding: trace?.activities.size ? '有插件在关注或发出通知，仅凭次数无法判断它们是否拖慢聊天。'
            : '有些卡顿只在特定操作时出现。',
        tip: '如果仍然觉得卡，重测时关掉面板，重复平时会卡的操作，例如切换聊天或发送消息。',
    };
}

function renderSummary(sample) {
    if (!sample.frames) return [];
    const r = sample.render;
    const metric = (ms, count) => count ? msLabel(ms) + '（' + count + '/' + sample.frames + ' 帧）' : '未取得';
    return [
        '计算外观（样式）　' + metric(r.styles, r.styleCount),
        '计算大小和位置（布局）　' + metric(r.layout, r.layoutCount),
        '页面阻塞　' + metric(r.blocking, r.blockingCount),
        '脚本内同步计算外观和布局　' + (r.forcedCount ? msLabel(r.forced) + '（已包含在脚本耗时中）' : '未取得'),
    ];
}

export function sampleSummary(sample) {
    return [
        '共 ' + sample.frames + ' 个长帧，其中 ' + sample.attributed + ' 个涉及可定位插件，' + sample.missing + ' 个无脚本明细。',
        ...renderSummary(sample),
        ...(sample.frames > sample.missing ? [
            '插件脚本 ' + (sample.attributed ? msLabel(sample.pluginMs) : '未定位') + ' · 其他或未定位脚本 ' + msLabel(sample.otherMs),
        ] : []),
        sample.tasks ? '同期页面长任务 ' + sample.tasks.count + ' 次 · ' + msLabel(sample.tasks.ms) : '同期页面长任务数据不可用',
    ];
}

export function sceneCoverage(sample) {
    const labels = observedScenes(sample.observed);
    return labels ? '检测期间记录到：' + labels + '。' :
        '未记录到发送、生成、切换聊天等操作。若问题只在这些时候出现，请边操作边测。';
}

export function sampleReport(sample, time = performance.now(), limit = Infinity) {
    if (!sample) return [];
    const diagnosis = sample.running ? null : sample.against ? compareSamples(sample.against, sample) : sampleDiagnosis(sample);
    const rows = sampleRanking(sample);
    return [
        (sample.running ? '采样中' : '采样结束') + ' · 前台 ' + (sampleElapsed(sample, time) / 1000).toFixed(1) + ' 秒',
        sceneCoverage(sample),
        ...(diagnosis ? [diagnosis.title, diagnosis.finding, '可以这样试　' + diagnosis.tip] : ['检测尚未结束，以下是临时数据。', sampleAdvice(sample).finding].filter(Boolean)),
        ...[frameSummary(sample), sampleResult(sample)].filter(line => line && line !== diagnosis?.finding),
        ...sampleSummary(sample), sampleNote,
        ...traceSummary(sample.trace),
        ...(rows.length > limit ? ['仅列脚本耗时前 ' + limit + ' 名。'] : []),
        ...rows.slice(0, limit).map(r => r.plugin + ' · ' + msLabel(r.ms) + ' · 涉及 ' + r.frames +
            ' 帧 · 单次最长 ' + msLabel(r.peak) + (r.forced ? ' · 同步计算界面累计 ' + msLabel(r.forced) : '') + '\n' + sceneSummary(r)),
    ];
}
