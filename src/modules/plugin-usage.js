import { formatBytes } from '../core/context.js';
import { sizeShares } from '../core/plugin-insights.js';

function usagePanel(plugins, preview) {
    const box = document.createElement('div');
    box.className = 'sts-usage-analysis';
    for (const [field, title] of [['resourceBytes','本页加载'], ['totalDataBytes','关联存储']]) {
        const group = document.createElement('div');
        const heading = document.createElement('strong');
        heading.textContent = title;
        group.append(heading);
        const rows = sizeShares(plugins, field);
        for (const row of rows) {
            const item = document.createElement('div');
            item.className = 'sts-usage-item';
            const name = document.createElement('span');
            name.textContent = row.name + (row.disabled ? '（已关闭）' : '');
            const value = document.createElement('span');
            value.textContent = formatBytes(row.bytes) + ' · ' + (row.percent < 1 ? '<1' : row.percent > 99 && row.percent < 100 ? '>99' : row.percent.toFixed(1).replace(/\.0$/, '')) + '%';
            const bar = document.createElement('div');
            bar.style.width = row.percent + '%';
            item.append(name, value, bar);
            group.append(item);
        }
        if (!rows.length) group.append(document.createElement('br'), field === 'resourceBytes' ? '没有测到加载体积'
            : preview ? '扫描后可查看' : '没有测到存储数据');
        box.append(group);
    }
    const note = document.createElement('div');
    note.className = 'sts-hint';
    note.textContent = '加载只算本页测到的文件。存储估算设置和本地数据，不含独立数据库。想精简时先看不常用的插件，体积大不代表聊天会卡。';
    box.append(note);
    return box;
}

export function mountUsage(tools, totals, plugins, preview, retained, toggleFilter) {
    const analysis = document.createElement('button');
    analysis.type = 'button';
    analysis.className = 'sts-usage-toggle';
    analysis.setAttribute('aria-expanded', 'false');
    analysis.textContent = '占用分析';
    const panel = document.createElement('div');
    panel.hidden = true;
    analysis.onclick = () => {
        if (!panel.childElementCount) panel.append(usagePanel(plugins, preview));
        panel.hidden = !panel.hidden;
        analysis.setAttribute('aria-expanded', String(!panel.hidden));
    };
    totals.append(analysis);
    tools.append(totals, panel);
    if (!retained.length) return null;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sts-retained-filter';
    const bytes = retained.reduce((sum, ext) => sum + ext.footprint.totalDataBytes, 0);
    button.textContent = retained.length + ' 个已关闭插件仍保留约 ' + formatBytes(bytes);
    button.onclick = () => {
        if (!panel.hidden) analysis.onclick();
        toggleFilter();
    };
    tools.append(button);
    return button;
}
