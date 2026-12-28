// 只保留来源摘要。不要持有事件、DOM、错误对象、原始消息、完整 URL 或调用栈。
const kinds = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError',
    'URIError', 'EvalError', 'AggregateError', 'AbortError', 'NetworkError', 'SecurityError', 'QuotaExceededError']);
const resources = new Map([['IMG', '图片'], ['SCRIPT', '脚本'], ['LINK', '链接资源'],
    ['AUDIO', '音频'], ['VIDEO', '视频'], ['SOURCE', '媒体资源']]);
const positive = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
const clock = at => new Date(performance.timeOrigin + at).toTimeString().slice(0, 8);

export function pluginLocation(raw, line, column, includeFile = true) {
    const loc = { line: positive(line), column: positive(column) };
    if (typeof raw !== 'string' || !raw || raw.length > 4096) return loc;
    try {
        const url = new URL(raw, globalThis.location?.href);
        if (!/^https?:$/.test(url.protocol) || (globalThis.location?.origin && url.origin !== location.origin)) return loc;
        const match = url.pathname.match(/^\/scripts\/extensions\/third-party\/([^/]+)\/(.+)$/i);
        if (!match) return loc;
        const folder = decodeURIComponent(match[1]);
        if (!/^[\p{L}\p{N}_.()@ -]{1,96}$/u.test(folder)) return loc;
        loc.plugin = folder;
        if (includeFile) {
            const file = decodeURIComponent(match[2]);
            if (/^[\p{L}\p{N}_./@-]{1,120}\.(?:[cm]?js|css|ts|jsx|tsx)$/iu.test(file)) loc.file = file;
        }
    } catch { /* 无效路径不参与定位 */ }
    return loc;
}

function stackLocations(error) {
    const frames = [];
    try {
        const stack = error?.stack;
        if (typeof stack !== 'string') return frames;
        for (const row of stack.slice(0, 8192).split('\n', 18)) {
            // 只接受浏览器栈帧格式，避免把异常消息里提到的网址当作来源。
            const m = row.trim().match(/^(?:at\s+(?:[^(]*\()?|[^@\s]*@)((?:https?:\/\/|blob:|file:)[^\s]+?):(\d+):(\d+)\)?$/);
            if (m) frames.push(pluginLocation(m[1], Number(m[2]), Number(m[3])));
            else if (/^(?:at\s|[^@\s]*@)/.test(row.trim())) frames.push({});
        }
    } catch { /* 跨域异常和自定义 getter 可能无法读取 */ }
    return frames;
}

export function describeError(event) {
    const asyncError = event.type === 'unhandledrejection';
    const tag = event.target?.tagName;
    if (!asyncError && resources.has(tag)) {
        const el = event.target;
        const loc = pluginLocation(el.currentSrc || el.src || el.href, 0, 0, tag === 'SCRIPT' || tag === 'LINK');
        // 只按固定界面区域区分图片，不记录地址、角色名或消息内容。
        let area = '';
        if (tag === 'IMG') {
            if (el.closest?.('#chat .avatar')) area = '聊天头像';
            else if (el.closest?.('#chat')) area = '聊天区';
            else if (el.closest?.('#rm_print_characters_block')) area = '角色列表';
            else if (el.closest?.('#extensions_settings, #extensions_settings2')) area = '扩展设置';
        }
        return { kind: resources.get(tag) + '加载失败', area, evidence: '资源路径', ...loc, related: [] };
    }
    let kind = asyncError ? '未处理的异步异常' : '脚本异常';
    let error;
    try {
        error = event.error ?? event.reason;
        const name = error?.name;
        if (kinds.has(name)) kind = asyncError ? '未处理的 Promise · ' + name : name;
    } catch { /* 保留基础分类 */ }
    const frames = stackLocations(error);
    const direct = pluginLocation(event.filename, event.lineno, event.colno);
    const top = !event.filename && frames[0]?.plugin;
    const loc = top ? frames[0] : direct;
    const related = [...new Set(frames.map(f => f.plugin).filter(p => p && p !== loc.plugin))].slice(0, 3);
    return { kind, evidence: top ? '调用栈首帧' : '浏览器报错位置', ...loc, related };
}

export function errorLabel(info, detailed = true) {
    const place = info.plugin ? ' · ' + info.plugin + (detailed && info.file ? '/' + info.file : '') : '';
    const line = info.line ? ' 第 ' + info.line + ' 行' + (detailed && info.column ? ' ' + info.column + ' 列' : '') : '';
    return info.kind + (info.area ? ' · ' + info.area : '') + place + line;
}

export function trackError(errors, info, at, scene, action) {
    const key = errorLabel(info);
    const group = errors.get(key) || { first: at, count: 0, recent: new Map() };
    const sec = Math.floor(at / 1000);
    // 时间按秒递增，重复报错时只检查最早的桶。
    for (const t of group.recent.keys()) {
        if (t > sec - 60) break;
        group.recent.delete(t);
    }
    group.recent.set(sec, (group.recent.get(sec) || 0) + 1);
    if (info.related?.length && (info.plugin || info.related.length > 1)) {
        const last = group.info?.related;
        group.together = last?.length === info.related.length && last.every((p, i) => p === info.related[i])
            ? (group.together || 0) + 1 : 1;
    } else group.together = 0;
    Object.assign(group, { info, last: at, scene, action });
    group.count++;
    if (errors.size !== 1 || group.count === 1) {
        errors.delete(key);
        errors.set(key, group);
    }
    if (errors.size > 20) errors.delete(errors.keys().next().value);
    return group;
}

// 面板和反馈摘要共用同一组数字，不从技术文案反推异常类型。
function errorFacts(data, time) {
    const cutoff = Math.floor(time / 1000) - 60;
    return [...data.errors.values()].reverse().map(group => {
        let recent = 0, peak = 0, expires = Infinity;
        for (const [sec, n] of group.recent) {
            if (sec <= cutoff) continue;
            if (!recent) expires = (sec + 60) * 1000;
            recent += n;
        }
        for (const e of data.events) {
            if (e.duration && e.at <= group.last + 2000 && e.at + e.duration >= group.last - 2000) {
                peak = Math.max(peak, e.duration);
            }
        }
        return { group, recent, peak, expires };
    });
}

export function errorKind(info) {
    return info.kind.endsWith('加载失败') ? info.kind : '页面脚本出错';
}

export function errorGuidance(info) {
    if (!info) return '如果聊天还是卡，可以试试上面的「聊天卡顿检测」。';
    if (info.kind === '图片加载失败') {
        const where = info.area ? '「' + info.area + '」里的图片' : '头像、背景或聊天图片';
        return '先看看' + where + '有没有空白或裂图。显示正常、聊天也顺畅的话，可以先不用处理。';
    }
    if (info.kind === '音频加载失败' || info.kind === '视频加载失败') {
        return '先试试这段' + info.kind.slice(0, 2) + '能否播放，再检查文件是否还在。';
    }
    if (info.kind === '链接资源加载失败') return '先看看页面的样式或图标有没有缺失。显示正常的话，可以先不用处理。';
    return '再试一次刚才的操作。如果功能仍然用不了，可以把异常摘要粘贴给 AI，告诉它刚才做了什么。';
}

export function errorPanelData(data, names, technical, time = performance.now()) {
    const facts = errorFacts(data, time);
    return {
        cards: facts.map(item => cardFromFacts(item, names)),
        report: technical ? errorReport(facts.map(rowFromFacts)).join('\n\n') : '',
        expires: facts.reduce((at, item) => Math.min(at, item.expires), Infinity),
    };
}

function cardFromFacts({ group, recent, peak }, names) {
    const { info, count, first, last } = group;
    const kind = errorKind(info);
    const source = info.plugin
        ? '记录指向「' + (names.get(info.plugin) || info.plugin) + '」，仅凭这条记录还不能断定是插件引起的。'
        : '暂时看不出是否与插件有关。';
    const image = info.kind === '图片加载失败';
    const together = group.together ? [info.plugin, ...info.related].filter(Boolean)
        .map(id => names.get(id) || id).join('、') : '';
    return {
        title: kind + (info.area ? ' · ' + info.area : '') + '（共 ' + count + ' 次）',
        times: '首次 ' + clock(first) + ' · 最近 ' + clock(last) + ' · 最近 1 分钟 ' + recent + ' 次',
        finding: together ? (info.plugin ? '报错位置指向「' + (names.get(info.plugin) || info.plugin) + '」。' : '') +
            (group.together > 1 ? '这类报错最近连续 ' + group.together + ' 次' : '最近一次报错') +
            '涉及' + together + '。插件之间正常调用也会这样，不能断定有冲突。' :
            (image ? '同一张图反复加载失败也会重复计数。本工具不会自动重试。' : '') + source,
        tip: together ? '如果功能失灵，先重复刚才的操作。仍然报错时，一次只暂停一个相关功能再试，测完恢复。' : errorGuidance(info),
        nearby: peak ? '最近一次异常前后 2 秒内，页面也有变慢的记录，最长约 ' +
            (peak / 1000).toFixed(2) + ' 秒。两者不一定有关。' : '',
    };
}

export function errorRows(data, time = performance.now()) {
    return errorFacts(data, time).map(rowFromFacts);
}

function rowFromFacts({ group, recent, peak }) {
    const { info, first, last, scene, action, count } = group;
    const lines = [
        '首次 ' + clock(first) + ' · 最近 ' + clock(last) + ' · 近 60 秒 ' + recent + ' 次',
        (info.plugin ? '来源依据 · ' + info.evidence : '未定位到第三方插件') + ' · ' + scene,
    ];
    if (info.kind === '图片加载失败') lines.push('同一张图反复加载失败也会重复计数，管家不会重试加载。' +
        (info.area ? '可检查「' + info.area + '」的图片是否正常显示。' : '可检查头像、背景或聊天图片是否正常显示。'));
    if (info.related.length) lines.push('最近调用栈还涉及 ' + info.related.join('、') + '（仅供排查）');
    if (group.together > 1) lines.push('最近连续 ' + group.together + ' 次同类报错出现相同的插件调用顺序（仅比较可见摘要）');
    if (action) lines.push('报错前 ' + ((last - action.at) / 1000).toFixed(1) + ' 秒 · ' + action.label);
    if (peak) lines.push('前后 2 秒内记录到波动，最长 ' + Math.round(peak) + ' ms');
    return { plugin: info.plugin, title: errorLabel(info) + ' × ' + count, lines };
}

export const errorNotice = '按类型和可见位置合并。调用栈关联、相邻操作和波动不能单独证明插件冲突或卡顿原因。';
export function errorReport(rows) {
    return rows.length ? [errorNotice, ...rows.map(row => [row.title, ...row.lines].join('\n'))] : [];
}

export function errorPrompt(rows) {
    if (!rows.length) return '';
    return ['这是我的酒馆页面异常记录。请用新手能懂的话解释发生了什么、是否需要处理、可能和聊天卡顿有什么关系，以及我可以先检查哪一步。证据不足时请说明，不要仅凭报错次数或插件名认定原因。', ...errorReport(rows)].join('\n\n');
}
