import { downloadTextFile, formatBytes, sanitizeFileName } from './context.js';
import { openModal } from './ui-modal.js';

// 逐楼计算固定长度的编辑冲突标记，避免批量备份长期保留逐楼字符串。
export function chatStamp(messages, header = null, live = false) {
    let a = 0x811c9dc5;
    let b = 5381;
    for (let i = -1; i < messages.length; i++) {
        const row = JSON.stringify(i < 0 ? header ?? null : messages[i]) ?? '';
        a = Math.imul(a ^ row.length, 16777619);
        b = Math.imul(b, 33) ^ row.length;
        for (let j = 0; j < row.length; j++) {
            const code = row.charCodeAt(j);
            a = Math.imul(a ^ code, 16777619);
            b = Math.imul(b, 33) ^ code;
        }
    }
    return [live ? 'live' : 'disk', messages.length, a, b].join(':');
}

export function assertUnchanged(expected, actual) {
    if (expected != null && expected !== actual) throw new Error('存档内容或当前会话已变化，请重新预览');
}

// 按约 256K 字符分块，单条超长消息单独编码。避免同时持有全档字符串和字节数组。
function* jsonlChunks({ header, messages }) {
    if (!header && !messages.length) throw new Error('没有可备份的聊天记录');
    const encoder = new TextEncoder();
    let buffer = '';
    for (let i = header ? -1 : 0; i < messages.length; i++) {
        buffer += JSON.stringify(i < 0 ? header : messages[i]) + '\n';
        if (buffer.length >= 262144) {
            yield encoder.encode(buffer);
            buffer = '';
        }
    }
    if (buffer) yield encoder.encode(buffer);
}

export function jsonlBytes(source) {
    const chunks = [...jsonlChunks(source)];
    if (chunks.length === 1) return chunks[0];
    const bytes = new Uint8Array(chunks.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

export async function buildTrimBackup(targets, read, progress, cancelled = () => false) {
    const zip = targets.length > 1 ? (await import('./zip.js')).createZipWriter() : null;
    const guards = new Map();
    const errors = new Map();
    let file;
    const date = new Date().toISOString().replace(/[:.]/g, '-');
    for (const [index, target] of targets.entries()) {
        if (cancelled()) return null;
        progress?.(index + 1, targets.length);
        const base = sanitizeFileName(`${target.charName || '聊天'}_${target.chatId}`).slice(0, 60);
        const name = `${index + 1}_${base}_${date}.jsonl`;
        try {
            const source = await read(target);
            if (cancelled()) return null;
            const chunks = jsonlChunks(source);
            if (zip) zip.addChunks(name, chunks);
            else {
                const parts = [];
                for (const chunk of chunks) parts.push(new Blob([chunk]));
                file = { name, blob: new Blob(parts, { type: 'application/x-ndjson' }) };
            }
            guards.set(target.uid, source.guard);
        } catch (err) {
            errors.set(target.uid, err.message);
        }
    }
    if (!guards.size) throw new Error(errors.values().next().value || '没有可备份的存档');
    if (zip) file = { name: `聊天备份_${guards.size}份_${date}.zip`, blob: zip.finish() };
    return { ...file, guards, errors };
}

// 普通浏览器下载只能确认已触发，用户核实文件后才允许写入。
export function confirmTrim({ summary, targets, read, valid }) {
    return new Promise(resolve => {
        let closed = false;
        const { body, footer, close } = openModal({
            title: '确认裁剪', size: 'compact',
            onClose() { closed = true; resolve(null); },
        });
        const info = document.createElement('div');
        info.className = 'sts-confirm-msg';
        info.textContent = summary;
        const label = document.createElement('label');
        label.className = 'sts-check-item';
        const backup = document.createElement('input');
        backup.type = 'checkbox';
        backup.checked = true;
        label.append(backup, targets.length > 1 ? '先备份为 ZIP（每份存档一个 JSONL）' : '先备份为 JSONL');
        const status = document.createElement('div');
        status.className = 'sts-hint sts-backup-status';
        status.setAttribute('aria-live', 'polite');
        body.append(info, label, status);
        const cancel = document.createElement('button');
        const retry = document.createElement('button');
        const proceed = document.createElement('button');
        for (const button of [cancel, retry, proceed]) {
            button.type = 'button';
            button.className = 'sts-btn';
        }
        cancel.textContent = '取消';
        cancel.onclick = () => close();
        retry.textContent = '重新下载';
        retry.hidden = true;
        const actions = document.createElement('div');
        actions.className = 'sts-footer-actions';
        actions.append(cancel, retry, proceed);
        footer.append(actions);
        let result;
        let downloaded = false;
        const stopped = () => closed || !valid();
        function sync() {
            proceed.className = 'sts-btn ' + (!backup.checked || downloaded ? 'sts-btn-danger' : 'sts-btn-primary');
            proceed.textContent = !backup.checked ? '直接裁剪' : downloaded ? '已保存，确认裁剪' : '下载备份';
            status.textContent = backup.checked ? '裁剪会覆盖原记录。请核实备份已保存后再继续。' : '将直接覆盖原记录，不生成备份。';
        }
        backup.onchange = sync;
        sync();
        const download = () => {
            downloadTextFile(result.blob, result.name, result.blob.type);
            downloaded = true;
            retry.hidden = false;
            sync();
            status.textContent = `请核实 ${result.name}（${formatBytes(result.blob.size)}）已保存。仅裁剪已备份的 ${result.guards.size} 份。`
                + (result.errors.size ? `另有 ${result.errors.size} 份备份失败，将跳过。` : '');
        };
        retry.onclick = download;
        proceed.onclick = async () => {
            if (stopped()) return close();
            if (!backup.checked || downloaded) {
                resolve(result ? { guards: result.guards, errors: result.errors } : { guards: new Map(), errors: new Map() });
                close();
                return;
            }
            backup.disabled = proceed.disabled = true;
            try {
                result = await buildTrimBackup(targets, read, (i, n) => {
                    status.textContent = `正在备份 ${i} / ${n}…`;
                }, stopped);
                if (stopped()) return close();
                download();
            } catch (err) {
                result = null;
                backup.disabled = false;
                status.textContent = `备份失败，尚未裁剪。 ${err.message}`;
            } finally {
                proceed.disabled = false;
            }
        };
        cancel.focus();
    });
}
