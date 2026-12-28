import { apiPost, downloadTextFile, formatBytes, sanitizeFileName } from './context.js';
import { openModal } from './ui-modal.js';

// 不解析或重排原档。分块时避免拆开 UTF-16 代理对。
function* encodeChunks(text) {
    const encoder = new TextEncoder();
    for (let start = 0; start < text.length;) {
        let end = Math.min(start + 262144, text.length);
        const last = text.charCodeAt(end - 1);
        if (end < text.length && last >= 0xd800 && last <= 0xdbff) end++;
        yield encoder.encode(text.slice(start, end));
        start = end;
    }
}

function shortName(value) {
    return Array.from(sanitizeFileName(value)).slice(0, 48).join('').replace(/[. ]+$/, '') || '聊天';
}

export async function buildArchiveExport(targets, signal, progress) {
    const zip = targets.length > 1 ? (await import('./zip.js')).createZipWriter() : null;
    const failures = [];
    let file;
    for (const [index, item] of targets.entries()) {
        if (signal?.aborted) return null;
        progress?.(index + 1, targets.length);
        const fileName = item.chatId + '.jsonl';
        const owner = shortName(item.charName);
        const name = shortName(item.chatId) + '.jsonl';
        try {
            const data = await apiPost('/api/chats/export', {
                is_group: !!item.isGroup, avatar_url: item.isGroup ? undefined : item.avatar,
                file: fileName, exportfilename: fileName, format: 'jsonl',
            }, { signal });
            if (signal?.aborted) return null;
            if (data?.error || typeof data?.result !== 'string' || !/\S/.test(data.result)) {
                throw new Error('未返回有效的存档内容');
            }
            if (zip) {
                const folder = (item.isGroup ? '群聊_' : '角色_') + owner;
                zip.addChunks(folder + '/' + (index + 1) + '_' + name, encodeChunks(data.result));
            } else {
                file = { name: owner + '_' + name, blob: new Blob([data.result], { type: 'application/x-ndjson' }) };
            }
        } catch (err) {
            if (signal?.aborted) return null;
            failures.push({ item, reason: err.message });
        }
    }
    const count = targets.length - failures.length;
    if (zip && count) {
        const date = new Date().toISOString().replace(/[:.]/g, '-');
        file = { name: '聊天存档_' + count + '份_' + date + '.zip', blob: zip.finish() };
    }
    return { file, failures, count };
}

export function openArchiveExport(targets) {
    const controller = new AbortController();
    const { signal } = controller;
    const { body, footer, close } = openModal({
        title: '导出存档', size: 'compact', onClose: () => controller.abort(),
    });
    const info = document.createElement('div');
    info.className = 'sts-confirm-msg';
    info.textContent = '导出酒馆已保存的聊天记录，不含未保存的修改、角色卡和外部资源。'
        + (targets.length > 1 ? '下载后解压 ZIP，再将 JSONL 导入对应角色或群聊。' : '可将 JSONL 导入对应角色或群聊。');
    const status = document.createElement('div');
    status.className = 'sts-hint sts-backup-status';
    status.setAttribute('aria-live', 'polite');
    body.append(info, status);
    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';
    const cancel = document.createElement('button');
    const download = document.createElement('button');
    cancel.type = download.type = 'button';
    cancel.className = 'sts-btn';
    cancel.textContent = '取消';
    cancel.onclick = close;
    download.className = 'sts-btn sts-btn-primary';
    download.textContent = targets.length > 1 ? '下载 ZIP' : '下载 JSONL';
    download.disabled = true;
    actions.append(cancel, download);
    footer.append(actions);
    cancel.focus();

    buildArchiveExport(targets, signal, (i, n) => {
        status.textContent = '正在准备 ' + i + ' / ' + n + '…';
    }).then(result => {
        if (signal.aborted || !result) return;
        const { file, failures, count } = result;
        cancel.textContent = '关闭';
        status.textContent = file ? '已准备 ' + count + ' 份 · ' + formatBytes(file.blob.size) : '没有可下载的存档';
        if (failures.length) {
            const warning = document.createElement('div');
            warning.className = 'sts-alert sts-alert-danger';
            warning.textContent = failures.length + ' 份未导出，请保留原档。';
            const list = document.createElement('ul');
            for (const { item, reason } of failures) {
                const row = document.createElement('li');
                row.textContent = item.charName + ' · ' + item.chatId + '（' + reason + '）';
                list.append(row);
            }
            warning.append(list);
            body.append(warning);
        }
        if (!file) return;
        download.disabled = false;
        download.onclick = () => {
            try {
                downloadTextFile(file.blob, file.name, file.blob.type);
                close();
            } catch (err) {
                status.textContent = '下载失败，请重试。' + err.message;
            }
        };
    }).catch(err => {
        if (!signal.aborted) status.textContent = '导出失败。' + err.message;
    });
}
