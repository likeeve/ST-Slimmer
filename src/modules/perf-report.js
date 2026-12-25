import { getSTContext, safeImport } from '../core/context.js';
import { openModal } from '../core/ui-modal.js';
import { session, monitoring, elapsed, readChat, themeStats, loadStats } from '../core/performance.js';
import { readRegexScope } from '../core/regex-scope.js';
import { scopeEntries, analyzeCombinations } from '../core/regex-combinations.js';

const prompt = '我在使用 SillyTavern，请结合以下运行记录帮我排查。如果缺少故障表现，先问我。请区分事实与猜测，别仅凭时间重合或插件数量认定冲突。优先给一个可恢复的操作，说明在哪里设置、怎样验证和恢复。';
const clock = time => new Date(performance.timeOrigin + time).toTimeString().slice(0, 8);
const unknown = '未取得';
const duration = n => Math.round(n) + ' ms';
const yes = v => typeof v === 'boolean' ? (v ? '开' : '关') : unknown;
const number = v => Number.isFinite(v) ? v : unknown;

export function runtimeSections() {
    const stats = loadStats();
    const events = session.events.slice().sort((a,b) => a.at - b.at);
    const spikes = events.filter(e => e.duration);
    const errors = Array.from(session.errors, ([key, e]) =>
        clock(e.first) + '～' + clock(e.last) + '　' + key + ' × ' + e.count);
    const last = session.lastGeneration;
    const summary = monitoring() ? [
        '前台监测 ' + Math.floor(elapsed() / 1000) + ' 秒 · ' + (session.fallback ? '定时回调延迟估计' : '主线程长任务'),
        '近期保留 ' + spikes.length + ' 次 ≥100 ms 波动' + (spikes.length ? '，最长 ' + duration(Math.max(...spikes.map(e => e.duration))) : ''),
        '本次监测保留 ' + errors.length + ' 组前端异常',
    ] : ['监测已关闭，仅提供当前快照'];
    if (last) summary.push('最近一次生成期间记录到 ' + last.count + ' 次 ≥50 ms 波动，最长 ' + duration(last.max));
    return {
        '近期运行情况': summary,
        '负荷判定（最近 10 秒）': monitoring() ? [
            '当前判定　' + stats.state,
            (session.fallback ? '回调延迟次数　' : '长任务次数　') + stats.count,
            '累计任务耗时　' + duration(stats.total),
            '超额阻塞时间　' + duration(stats.excess),
            '单次最大超额阻塞　' + duration(stats.peak),
            '发生阻塞的秒数　' + stats.seconds + ' 秒',
            '启动阶段不计入判定。每次扣除 50 ms，连续 3 秒无超额阻塞后恢复平稳。',
        ] : [stats.state],
        '近期波动记录（最多 30 分钟 / 100 条）': events.map(e => clock(e.at) + '　' + e.label + (e.duration ? ' ' + duration(e.duration) : '')),
        '前端异常分组': errors,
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

export function configuration(ctx, version) {
    const p = ctx?.powerUserSettings || {};
    const lines = [
        'SillyTavern ' + (version?.match(/SillyTavern (\d+\.\d+\.\d+)/)?.[1] || unknown),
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
    const { body, footer } = openModal({ id: 'sts-perf-report', title: '运行诊断', size: 'compact' });
    footer.hidden = true;
    body.classList.add('sts-report');
    body.innerHTML = `<p>推荐复制给 AI，告诉它你遇到的问题，让它结合报告帮你排查。</p>
        <button class="sts-btn sts-btn-primary sts-report-copy" type="button"><i class="fa-regular fa-copy"></i> 复制给 AI 排查</button>
        <button class="sts-report-save" type="button">保存报告</button>
        <div role="status"></div><div class="sts-report-list"></div>`;
    const sections = runtimeSections();
    const ctx = getSTContext() || {};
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
            item.open = opened.has(key) || key === '近期运行情况';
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
        '当前聊天': () => chatSection(document.getElementById('chat'), ctx),
        '运行设置与美化': () => configuration(ctx, document.getElementById('version_display')?.textContent),
        '插件开关': async () => extensions(ctx, await safeImport('../../../../../extensions.js')),
        '助手脚本配置': () => scripts(ctx, globalThis.TavernHelper),
        '正则配置': regexSection,
    };
    copy.disabled = save.disabled = true;
    const pending = new Set(Object.keys(tasks));
    function finish() {
        for (const key of pending) sections[key] = [unknown];
        pending.clear();
        copy.disabled = save.disabled = false;
        status.textContent = '';
        render();
    }
    const timeout = setTimeout(finish, 1200);
    Promise.all(Object.entries(tasks).map(async ([key, task]) => {
        sections[key] = [unknown];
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
