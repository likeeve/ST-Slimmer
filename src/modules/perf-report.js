import { errorReport, errorRows } from '../core/plugin-errors.js';
import { sampleReport } from '../core/plugin-sampling.js';
import { EXTENSION_ID, getSTContext, safeImport } from '../core/context.js';
import { openModal } from '../core/ui-modal.js';
import { historyState } from '../core/perf-history.js';
import { acknowledgePerformance, session, monitoring, elapsed, readChat, themeStats, loadStats } from '../core/performance.js';
import { readRegexScope } from '../core/regex-scope.js';
import { scopeEntries, analyzeCombinations } from '../core/regex-combinations.js';

const prompt = '我在使用酒馆，请结合记录帮我排查。若缺少故障表现，请先问我。区分事发时的记录和打开报告时的快照，标明事实、推测和缺失的证据。时间重合、版本和插件数量都不能单独证明原因。';
const clock = time => new Date(performance.timeOrigin + time).toTimeString().slice(0, 8);
const unknown = '未取得';
const duration = n => Math.round(n) + ' ms';
const yes = v => typeof v === 'boolean' ? (v ? '开' : '关') : unknown;
const number = v => Number.isFinite(v) ? v : unknown;

const scale = s => clock(s.at) + '　' + s.floors + ' 楼 / ' + s.nodes + ' 节点 / ' + s.frames + ' 个嵌入页面';

// Merge overlapping observations for display only. Durations from different
// performance APIs can describe the same work and must never be summed.
export function incidentLines(spikes, actions, snapshots) {
    const groups = [];
    for (const item of spikes) {
        const end = item.at + item.duration;
        let group = groups.at(-1);
        if (!group || item.at > group.end + 500) {
            group = { at: item.at, end, peaks: new Map() };
            groups.push(group);
        }
        group.end = Math.max(end, group.end);
        group.peaks.set(item.label, Math.max(group.peaks.get(item.label) || 0, item.duration));
    }
    return groups.slice(-3).reverse().flatMap(({ at, end, peaks }) => {
        const before = snapshots.filter(s => s.at <= at && at - s.at < 60000).at(-1);
        const after = snapshots.find(s => s.at >= end && s.at - end < 5000);
        const nearby = actions.filter(e => e.at >= at - 1500 && e.at <= end + 1500);
        return [
            clock(at) + '　' + [...peaks].map(([label, ms]) => label + ' 最长 ' + duration(ms)).join('，'),
            nearby.length ? '附近事件　' + nearby.map(e => clock(e.at) + ' ' + e.label).join('、') : '附近无已记录的酒馆事件',
            '此前采样　' + (before ? scale(before) : unknown),
            '随后采样　' + (after ? scale(after) : unknown),
        ];
    });
}

export function runtimeSections() {
    const stats = loadStats();
    const events = session.events.slice().sort((a,b) => a.at - b.at);
    const spikes = events.filter(e => e.duration);
    const alert = events.filter(e => /^(黄标|橙标) · /.test(e.label)).at(-1);
    const errors = errorRows(session);
    const last = session.lastGeneration;
    const status = stats.phase || (stats.level ? stats.state + ' · ' + stats.cause :
        !session.points.size ? '采集中' : spikes.length ? '曾有波动，当前未达到提醒条件' : '未检测到持续波动');
    const summary = monitoring() ? [
        '前台监测 ' + Math.floor(elapsed() / 1000) + ' 秒 · ' + (session.fallback ? '定时回调延迟估计' : '主线程长任务'),
        '当前状态　' + status,
        ...(alert ? ['最近提醒　' + clock(alert.at) + ' ' + alert.label] : []),
        ...(spikes.length ? ['最近记录　' + clock(spikes.at(-1).at) + ' ' + spikes.at(-1).label + ' ' + duration(spikes.at(-1).duration)] : []),
        '本次监测保留 ' + errors.length + ' 组前端异常',
    ] : ['监测已关闭，仅提供当前快照'];
    if (last) summary.push('最近一次生成期间记录到 ' + last.count + ' 次 ≥50 ms 波动，最长 ' + duration(last.max));
    const metric = (enabled, rows) => !enabled ? '不可用' : rows.length
        ? rows.length + ' 次，最长 ' + duration(Math.max(...rows.map(e => e.duration))) : '已开启，未记录到';
    return {
        ...(historyState.previous ? { '上次页面记录（黑匣子）': historyState.previous } : {}),
        '近期运行情况': summary,
        ...(monitoring() ? {
            '最近波动现场（最多 3 组）': spikes.length ? [
                '相邻记录合并展示。事件和页面变化只说明先后顺序，不能确定原因。',
                ...incidentLines(spikes, session.actions, session.snapshots),
            ] : [],
        } : {}),
        '负荷判定（最近 10 秒）': monitoring() ? [
            '当前判定　' + status,
            (session.fallback ? '回调延迟次数　' : '长任务次数　') + stats.count,
            (session.fallback ? '累计回调延迟　' : '累计任务耗时　') + duration(stats.total),
            (session.fallback ? '超额回调延迟估计　' : '超额阻塞时间　') + duration(stats.excess),
            (session.fallback ? '单次最大超额延迟估计　' : '单次最大超额阻塞　') + duration(stats.peak),
            '有记录的秒数　' + stats.seconds + ' 秒',
            '长动画帧　' + metric(session.capabilities.frames, stats.frames),
            '交互响应（≥50 ms）　' + metric(session.capabilities.interactions, stats.interactions),
            '样本场景　' + (session.generation ? (session.generation.stream === Infinity ? '生成期间' : '流式接收期间') : '生成以外'),
            '当前场景基线　' + (stats.reference == null ? '样本不足' : '平稳时每秒耗时的第 90 百分位为 ' + duration(stats.reference)),
            (session.fallback ? '回调延迟估计' : '主线程长任务') + '持续偏高门槛　' + duration(stats.threshold) + ' 超额时间。每次扣除 50 ms，启动期不计入。',
            '黄标只看同一指标最近一段连续波动。相邻结束时间相隔超过 1.25 秒即分段，需跨至少 3 个秒段且跨度至少 1.5 秒。长帧和交互各用 600 ms 超额门槛。',
            '实测单次达到 850 ms 或近 3 秒超额累计达到 1500 ms 可判为明显波动。回调延迟估计不单独触发此级别。',
            '各指标独立判定。连续 3 秒无明显波动后恢复。十秒统计包含分散和已恢复的波动，不能直接用总和判断黄标。',
            '时间线保留 ≥100 ms 的任务、延迟和长帧，交互从 200 ms 起记录。',
        ] : [stats.state],
        '近期波动记录（最多 30 分钟 / 100 条）': events.map(e => clock(e.at) + '　' + e.label + (e.duration ? ' ' + duration(e.duration) : '')),
        '前端异常与插件来源': errorReport(errors),
        ...(session.pluginSample ? { '插件性能采样': sampleReport(session.pluginSample) } : {}),
    };
}

export function chatSection(chat, ctx) {
    const s = readChat(chat);
    if (!s) return [unknown];
    const top = Array.from(chat.getElementsByClassName('mes'), el =>
        ({ id: el.getAttribute('mesid'), nodes: el.getElementsByTagName('*').length }))
        .filter(item => /^\d{1,8}$/.test(item.id)).sort((a,b) => b.nodes - a.nodes).slice(0,3);
    const count = tag => chat.getElementsByTagName(tag).length;
    return [
        '存档 ' + number(ctx?.chat?.length) + ' 楼，已加载 ' + s.floors + ' 楼，' + s.nodes + ' 个节点',
        '嵌入页面 ' + s.frames + '，画布 ' + count('canvas') + '，图片 ' + count('img') + '，视频 ' + count('video') + '，音频 ' + count('audio'),
        ...top.map(item => '消息 #' + item.id + ' · ' + item.nodes + ' 个节点'),
    ];
}

export function environment(ctx, version, mod, host = globalThis) {
    const displayed = String(version || '').trim();
    const st = displayed.match(/^SillyTavern\s+(\d+\.\d+\.\d+)\b/i)?.[1];
    const other = typeof host.Luker?.getContext === 'function' || /^(?:Luker|TauriTavern)\b/i.test(displayed);
    const native = st && typeof host.SillyTavern?.getContext === 'function' &&
        ctx?.eventSource?.on && (ctx.eventTypes || ctx.event_types)?.APP_READY && ctx.powerUserSettings;
    const platform = other ? '检测到非原生酒馆标识，兼容性未验证' :
        native ? '符合 SillyTavern 原生特征（无法排除兼容平台）' : '无法确认';
    const own = mod?.getExtensionManifest?.(EXTENSION_ID)?.version;
    return ['运行平台　' + platform, '页面显示的 SillyTavern 版本　' + (st || unknown),
        '管家版本　' + (/^v?\d+\.\d+\.\d+$/.test(own) ? own : unknown)];
}

export function configuration(ctx) {
    const p = ctx?.powerUserSettings || {};
    const lines = [
        '加载楼层设置 ' + number(p.chat_truncation) + '，快速 UI ' + yes(p.fast_ui_mode) + '，模糊强度 ' + number(p.blur_strength),
        '平滑流式 ' + yes(p.smooth_streaming),
    ];
    if (typeof p.custom_css === 'string') {
        lines.push('自定义 CSS ' + themeStats(p.custom_css) + '（静态统计）');
    }
    return lines;
}

export function scripts(ctx, helper) {
    const enabled = ctx?.extensionSettings?.tavern_helper?.script?.enabled;
    const avatar = ctx?.characters?.[ctx?.characterId]?.avatar;
    const preset = ctx?.chatCompletionSettings?.preset_settings_openai;
    const rows = [
        ['全局','global',enabled?.global],
        ['预设','preset',preset ? enabled?.presets?.includes(preset) : undefined],
        ['角色','character',avatar ? enabled?.characters?.includes(avatar) : undefined],
    ];
    return rows.map(([label,type,on]) => {
        try {
            const tree = helper.getScriptTrees({type});
            const count = tree.filter(t => t.enabled).reduce((n,t) => n +
                (t.type === 'folder' ? (t.scripts || []).filter(s => s.enabled).length : 1), 0);
            return label + '开关 ' + yes(on) + '，条目及文件夹已开启 ' + count + ' 项';
        } catch { return label + '脚本 ' + unknown; }
    });
}

export function extensions(ctx, mod) {
    const disabled = ctx?.extensionSettings?.disabledExtensions;
    return mod.extensionNames.filter(name => name.startsWith('third-party/')).map(name => {
        const slug = name.slice(12);
        const label = /^[\w.\-\u4e00-\u9fff ]{1,80}$/.test(slug) ? slug : '未识别扩展';
        const rawVer = mod.getExtensionManifest?.(name)?.version ?? mod.manifests?.[name]?.version;
        const ver = /^v?\d+(\.\d+){0,3}$/.test(rawVer) ? ' ' + rawVer : '';
        return label + ver + ' · ' +
            (Array.isArray(disabled) ? disabled.includes(name) ? '停用' : '启用' : unknown);
    });
}

async function regexSection() {
    const { engine, groups } = await readRegexScope();
    const { GLOBAL, SCOPED, PRESET } = engine.SCRIPT_TYPES;
    const labels = { [GLOBAL]: '全局', [PRESET]: '预设', [SCOPED]: '角色' };
    const entries = scopeEntries(groups);
    const active = entries.filter(e => e.active).map(e => e.script);
    const tags = new Set(analyzeCombinations(entries).map(i => i.tag));
    return [
        ...groups.map(g => labels[g.type] + ' ' + entries.filter(e => e.group === g && e.active).length + ' 条已启用'),
        '显示侧标记 ' + active.filter(s => s.markdownOnly).length + '，发送侧标记 ' + active.filter(s => s.promptOnly).length +
        '，限制深度 ' + active.filter(s => s.minDepth != null || s.maxDepth != null).length,
        ...Array.from(tags, tag => '组合审查提示 · ' + tag),
    ];
}

function format(sections) {
    return '酒馆瘦身管家 · 运行诊断\n' + Object.entries(sections).map(([heading, lines]) =>
        '\n【' + heading + '】\n' + (lines.join('\n') || '暂无记录')).join('\n');
}

export function openDiagnosis() {
    historyState.pending = false;
    const { body, footer } = openModal({ id: 'sts-perf-report', title: '运行诊断', size: 'compact' });
    footer.hidden = true;
    body.classList.add('sts-report');
    body.innerHTML = `<p>报告含插件名称和版本，可先展开预览。复制后请自行粘贴给 AI，并描述遇到的问题。管家不会自动发送。</p>
        <button class="sts-btn sts-btn-primary sts-report-copy" type="button"><i class="fa-regular fa-copy"></i> 复制给 AI 排查</button>
        <button class="sts-report-save" type="button">保存报告</button>
        <div role="status"></div><div class="sts-report-list"></div>`;
    const sections = runtimeSections();
    acknowledgePerformance();
    const ctx = getSTContext() || {};
    const version = document.getElementById('version_display')?.textContent;
    const extensionModule = safeImport('../../../../../extensions.js');
    sections['运行环境'] = environment(ctx, version);
    sections['快照说明'] = ['以下配置采集于打开报告时（' + clock(performance.now()) + '），可能与事发时不同。未取得的项目不代表未启用。'];
    const status = body.querySelector('[role=status]');
    const list = body.querySelector('.sts-report-list');
    function render() {
        const opened = new Set([...list.querySelectorAll('details[open]')].map(d => d.firstChild.textContent));
        list.replaceChildren();
        for (const [key, lines] of Object.entries({ ...sections, '查看完整报告': [format(sections)] })) {
            const item = document.createElement('details');
            const title = document.createElement('summary');
            const text = document.createElement('div');
            title.textContent = key;
            text.textContent = lines.join('\n') || '暂无记录';
            item.open = opened.has(key) || key === '近期运行情况' || key === '上次页面记录（黑匣子）';
            item.append(title, text);
            list.append(item);
        }
    }
    const copy = body.querySelector('.sts-report-copy');
    const save = body.querySelector('.sts-report-save');
    copy.onclick = async () => {
        const text = prompt + '\n\n' + format(sections);
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            const input = document.createElement('textarea');
            input.value = text;
            input.readOnly = true;
            status.replaceChildren(input);
            input.focus();
            input.select();
            try { if (!document.execCommand('copy')) throw new Error(); }
            catch {
                status.prepend('请手动复制下方文字，粘贴给 AI。');
                return;
            }
        }
        status.textContent = '已复制，粘贴给 AI 后告诉它你遇到了什么问题就好啦。';
    };
    save.onclick = () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([format(sections)], { type: 'text/plain;charset=utf-8' }));
        a.download = '酒馆运行诊断.txt';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    };
    render();
    status.textContent = '正在整理快照…';
    const tasks = {
        '运行环境': async () => environment(ctx, version, await extensionModule),
        '当前聊天': () => chatSection(document.getElementById('chat'), ctx),
        '运行设置与美化': () => configuration(ctx),
        '插件开关': async () => extensions(ctx, await extensionModule),
        '助手脚本配置': () => scripts(ctx, globalThis.TavernHelper),
        '正则配置': regexSection,
    };
    copy.disabled = save.disabled = true;
    const pending = new Set(Object.keys(tasks));
    function finish() {
        for (const key of pending) sections[key] ??= [unknown];
        pending.clear();
        copy.disabled = save.disabled = false;
        status.textContent = '';
        render();
    }
    const timeout = setTimeout(finish, 1200);
    Promise.all(Object.entries(tasks).map(async ([key, task]) => {
        sections[key] ??= [unknown];
        try {
            const rows = await task();
            if (pending.has(key)) sections[key] = rows;
        } catch { /* 保留缺项标记 */ }
        pending.delete(key);
    })).then(() => {
        clearTimeout(timeout);
        if (copy.disabled) finish();
    });
}
