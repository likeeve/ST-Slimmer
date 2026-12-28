export function retainedData(ext) {
    return ext.isDisabled && ext.footprint?.totalDataBytes > 0;
}

// 仅在展开时计算。未测到的资源不参与分母，关闭插件仍可能保留设置。
export function sizeShares(plugins, field) {
    const ranked = plugins.filter(e => (field !== 'resourceBytes' || !e.isDisabled) &&
        Number.isFinite(e.footprint?.[field]) && e.footprint[field] > 0)
        .sort((a, b) => b.footprint[field] - a.footprint[field]);
    const total = ranked.reduce((n, e) => n + e.footprint[field], 0);
    const rows = ranked.slice(0, 3).map(e => ({
        name: e.displayName, bytes: e.footprint[field], disabled: e.isDisabled,
    }));
    if (ranked.length > 3) rows.push({
        name: '其他 ' + (ranked.length - 3) + ' 个插件',
        bytes: total - rows.reduce((n, row) => n + row.bytes, 0),
    });
    return rows.map(row => ({ ...row, percent: row.bytes * 100 / total }));
}

const activities = {
    idle: '没有操作时仍在忙', setup: '可能重复启动', listener: '重复登记同一操作',
    switch: '切换聊天后旧任务仍在运行', timer: '频繁执行定时任务', network: '频繁发出请求', dom: '频繁修改页面',
};

// 只按浏览器明确给出的目录匹配。报错调用栈中的其他参与者不计入次数。
export function runtimeHints(sample, errors) {
    const hints = new Map();
    function row(id) {
        if (!hints.has(id)) hints.set(id, {});
        return hints.get(id);
    }
    if (sample && !sample.running) {
        for (const [id, entry] of sample.plugins) {
            Object.assign(row(id), { ms: entry.ms, frames: entry.frames });
        }
        for (const [key, signal] of sample.trace?.signals || []) {
            if (activities[key] && signal.plugin) (row(signal.plugin).activities ??= []).push(activities[key]);
        }
    }
    for (const { info, count } of errors.values()) {
        if (!info.plugin) continue;
        const item = row(info.plugin);
        item.errors = (item.errors || 0) + count;
        if (info.evidence === '资源路径') item.resources = (item.resources || 0) + count;
    }
    return hints;
}

export function hintText(hint) {
    if (!hint) return '';
    const parts = [];
    if (hint.frames) parts.push('上次检测 · 画面变慢时出现 ' + hint.frames + ' 次，用时 ' + hint.ms.toFixed(1) + ' 毫秒');
    if (hint.activities) parts.push(hint.activities.join('、'));
    const scripts = (hint.errors || 0) - (hint.resources || 0);
    if (scripts) parts.push('脚本报错 ' + scripts + ' 次');
    if (hint.resources) parts.push('资源加载失败 ' + hint.resources + ' 次');
    return parts.join(' · ');
}

export function compareRuntime(a, b, key, hints) {
    const first = hints.get(a.folderSlug)?.[key] ?? -1;
    const second = hints.get(b.folderSlug)?.[key] ?? -1;
    return second - first || a.displayName.localeCompare(b.displayName, 'zh-CN');
}
