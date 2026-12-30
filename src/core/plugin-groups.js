// 分类只用于浏览，不提供清理权限或兼容性结论。
const families = [
    ['界面美化', [
        ['字体与主题', /字体|主题|美化|theme|font|css|skin/i],
        ['布局与导航', /界面|布局|导航|侧栏|top.?bar|info.?bar|sidebar|wrapfix|layout|toolbar/i],
    ]],
    ['图片与多媒体', [
        ['图片生成', /生图|绘图|图片|图像|image|diffusion|illustrat/i],
        ['语音与音频', /语音|音频|音乐|voice|audio|tts|music/i],
    ]],
    ['角色与人设', [['人设', /人设|persona/i], ['角色卡', /角色|character|card/i]]],
    ['世界书与记忆', [['世界书', /世界书|world.?info|world.?book|lorebook/i], ['记忆', /记忆|memory|summary|总结/i]]],
    ['模型与 API', [['模型与 API', /模型|接口|api\b|model|provider|proxy/i]]],
    ['脚本与自动化', [['脚本与自动化', /脚本|酒馆助手|自动化|js-slash|script|quick.?reply|快捷回复/i]]],
    ['提示词与预设', [['提示词与预设', /提示词|预设|prompt|preset/i]]],
    ['聊天增强', [['聊天增强', /聊天|消息|正则|开场白|翻译|chat|message|regex|translat/i]]],
    ['数据管理', [['数据管理', /整理|备份|导出|清理|管理器|backup|export|cleanup/i]]],
];

export function classify(entries) {
    const counts = new Map();
    const matches = entries.map(e => {
        for (const text of [e.displayName + ' ' + e.folderSlug, e.description || '']) {
            for (const [family, types] of families) {
                const match = types.find(([, pattern]) => pattern.test(text));
                if (!match) continue;
                counts.set(match[0], (counts.get(match[0]) || 0) + 1);
                return {family, types, type:match[0]};
            }
        }
    });
    return entries.map((e, i) => {
        const m = matches[i];
        const category = !m ? '其他' : m.types.every(([name]) => counts.get(name) >= 2) ? m.type : m.family;
        return {...e, category};
    });
}

export function movePlugins(groups, ids, destination) {
    const selected = new Set(ids);
    return groups.map(g => ({
        ...g, plugins: [...g.plugins.filter(id => !selected.has(id)), ...(g.id === destination ? selected : [])],
    }));
}

export function groupRows(entries, view, groups) {
    if (view === 'all') return [
        {name:'第三方拓展', rows:entries.filter(e => !e.scriptType)},
        {name:'酒馆助手脚本', scripts:true, rows:entries.filter(e => e.scriptType)},
    ].filter(group => group.rows.length);
    if (view === 'auto') {
        const map = new Map();
        for (const e of entries) {
            if (!map.has(e.category)) map.set(e.category, []);
            map.get(e.category).push(e);
        }
        return [...map].map(([name, rows]) => ({name, rows}));
    }
    const owner = new Map();
    for (const g of groups) for (const id of g.plugins) owner.set(id, g.id);
    return [{name:'未分组'}, ...groups].map(g => ({...g, rows:entries.filter(e => owner.get(e.rawName) === g.id)}));
}

export function setProtection(current, ids, lock) {
    const next = new Set(current);
    for (const id of ids) lock ? next.add(id) : next.delete(id);
    return [...next];
}

// 每个操作使用相同的保护、依赖及身份检查。先处理依赖者，再处理被依赖者。
export function planActions(entries, ids, action, locks, admin = false) {
    const selected = new Set(ids), denied = [], pending = new Map(), ready = [];
    const enabling = action === 'enable';
    for (const e of entries) {
        if (!selected.has(e.rawName)) continue;
        let reason;
        const external = e.isThirdParty && ['local','global'].includes(e.type) &&
            /^third-party\/[^/\\]+$/.test(e.rawName) && e.rawName === 'third-party/' + e.folderSlug;
        if (!external || e.isSelf || e.ambiguous || e.manifestMissing || ['.', '..'].includes(e.folderSlug)) reason = '身份无法确认';
        else if (locks.includes(e.rawName)) reason = '已保护';
        else if (action === 'uninstall' && e.type === 'global' && !admin) reason = '需要管理员权限';
        else if (action === 'clean' && e.helper) reason = '助手数据单独管理';
        else if ((enabling && !e.isDisabled) || (action === 'disable' && e.isDisabled)) reason = '无需变更';
        else if (action === 'uninstall' && selected.size > 1 && e.deleteHook) reason = '需单独执行原生卸载';
        if (reason) denied.push({e, reason});
        else pending.set(e.rawName, e);
    }
    const done = new Set();
    while (pending.size) {
        const before = pending.size;
        for (const [name, e] of pending) {
            if (enabling && e.dependencies.some(id => !done.has(id) && !entries.some(other => other.rawName === id && !other.isDisabled))) continue;
            if ((action === 'disable' || action === 'uninstall') && entries.some(other =>
                !done.has(other.rawName) && (action === 'uninstall' || !other.isDisabled) && other.dependencies.includes(name))) continue;
            pending.delete(name);
            done.add(name);
            ready.push(e);
        }
        if (pending.size === before) break;
    }
    for (const e of pending.values()) denied.push({e, reason:'需先处理依赖关系'});
    return {ready, denied};
}
