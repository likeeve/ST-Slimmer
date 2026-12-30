/**
 * 核心上下文与防崩溃隔离层 (Zero-Crash Isolation Layer)
 * 所有与 SillyTavern 主程序及后端 API 的交互均经过异常捕获隔离，
 * 确保即使酒馆未来版本调整内部结构，本插件也绝不会导致酒馆崩溃或卡死。
 */

export const EXTENSION_ID = 'ST-Slimmer';
export const EXTENSION_DISPLAY_NAME = '酒馆瘦身管家';

/**
 * 安全获取 SillyTavern 官方上下文对象
 */
export function getSTContext() {
    try {
        const st = globalThis.SillyTavern || globalThis.Luker || globalThis.window?.SillyTavern;
        return typeof st?.getContext === 'function' ? st.getContext() : null;
    } catch (err) {
        console.warn(`[${EXTENSION_ID}] getContext 获取异常:`, err);
        return null;
    }
}

/**
 * 安全动态导入酒馆内部模块（失败时静默降级返回 null，绝不阻塞主流程）
 */
const moduleCache = new Map();
export async function safeImport(relativePath) {
    if (moduleCache.has(relativePath)) {
        return moduleCache.get(relativePath);
    }
    try {
        const mod = await import(relativePath);
        moduleCache.set(relativePath, mod);
        return mod;
    } catch (err) {
        moduleCache.set(relativePath, null);
        console.debug(`[${EXTENSION_ID}] 可选模块未命中 (${relativePath}):`, err?.message || err);
        return null;
    }
}

/**
 * 异步错误隔离包装器：所有事件回调与按钮点击必须套此包装，防止未捕获异常外泄至酒馆主循环
 */
export function safeAsync(fn, fallbackMessage = '操作执行异常') {
    return async function (...args) {
        try {
            return await fn.apply(this, args);
        } catch (err) {
            if (err?.name === 'AbortError' && !err?._stsTimeout) return;
            console.error(`[${EXTENSION_ID}] ${fallbackMessage}:`, err);
            notify('error', `${fallbackMessage}：${err?.message || err}`);
        }
    };
}

/**
 * 获取带 CSRF Token 的请求头
 */
export function getHeaders(isJson = true) {
    const ctx = getSTContext();
    let headers = {};
    if (typeof ctx?.getRequestHeaders === 'function') {
        headers = { ...ctx.getRequestHeaders() };
    } else if (isJson) {
        headers = { 'Content-Type': 'application/json' };
    }
    if (!isJson) {
        delete headers['Content-Type'];
    }
    return headers;
}

/**
 * 封装带超时的后端 POST 请求
 */
export async function apiPost(url, body = {}, { timeoutMs = 60000, rawText = false, isFormData = false, signal } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException('请求超时', 'TimeoutError'));
    }, timeoutMs);
    try {
        const response = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: getHeaders(!isFormData),
            body: isFormData ? body : JSON.stringify(body),
            signal: controller.signal,
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new Error(`HTTP ${response.status}${detail ? ': ' + detail.slice(0, 120) : ''}`);
        }
        return rawText ? await response.text() : await response.json().catch(() => ({ ok: true }));
    } catch (err) {
        if (timedOut && err && typeof err === 'object') {
            err._stsTimeout = true;
        }
        throw err;
    } finally {
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
    }
}

/**
 * 封装带超时的后端 GET 请求
 */
export async function apiGet(url, { timeoutMs = 30000, rawText = false } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException('请求超时', 'TimeoutError'));
    }, timeoutMs);
    try {
        const response = await fetch(url, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: getHeaders(false),
            signal: controller.signal,
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        return rawText ? await response.text() : await response.json();
    } catch (err) {
        if (timedOut && err && typeof err === 'object') {
            err._stsTimeout = true;
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 轻量消息通知（优先调用酒馆原生 toastr）
 */
export function notify(type, message, title = EXTENSION_DISPLAY_NAME) {
    const safeMsg = String(message ?? '');
    try {
        const t = globalThis.toastr;
        if (t && typeof t[type] === 'function') {
            t[type](safeMsg, title, { escapeHtml: true });
            return;
        }
    } catch {}
    const prefix = `[${title}]`;
    if (type === 'error') console.error(prefix, safeMsg);
    else console.log(prefix, safeMsg);
}

/**
 * 判断酒馆当前是否正处于流式生成中（生成中严禁修改当前会话）
 * 优先使用酒馆原生内存布尔态，避免每次判断都触发 DOM getClientRects/getComputedStyle 同步回流
 */
export function isGenerating() {
    const ctx = getSTContext();
    if (typeof ctx?.isGenerating === 'function') {
        if (ctx.isGenerating()) return true;
        const sp = ctx.streamingProcessor;
        return Boolean(sp && !sp.isFinished && !sp.isStopped);
    }
    const sp = ctx?.streamingProcessor;
    if (sp && !sp.isFinished && !sp.isStopped) return true;
    if (typeof document !== 'undefined') {
        const stopBtn = document.getElementById('mes_stop');
        if (stopBtn && !stopBtn.hidden && stopBtn.style.display !== 'none'
            && stopBtn.getClientRects().length > 0 && getComputedStyle(stopBtn).display !== 'none') {
            return true;
        }
    }
    return false;
}

/**
 * 32 位 FNV-1a 快速指纹哈希（返回 8 位十六进制短串，供轻量拦截器与 CSS 基线共用）
 */
export function fnv1aHash(str) {
    const s = String(str ?? '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 判断当前是否已进入某个具体会话（单聊或群聊）
 */
export function getActiveChatTarget() {
    const ctx = getSTContext();
    if (!ctx) return null;
    const chatId = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId;
    const isGroup = ctx.groupId != null && ctx.groupId !== '';
    const charObj = !isGroup && ctx.characterId != null ? ctx.characters?.[ctx.characterId] : null;
    const avatar = charObj?.avatar || '';
    const charName = isGroup
        ? (ctx.groups?.find?.(g => g.id === ctx.groupId)?.name || '群聊')
        : (charObj?.name || '');

    if (!chatId || (!isGroup && !avatar)) {
        return null;
    }
    return {
        chatId: String(chatId).replace(/\.jsonl$/i, ''),
        isGroup,
        groupId: isGroup ? ctx.groupId : null,
        characterId: ctx.characterId,
        avatar,
        charName,
        profileKey: isGroup ? `group:${ctx.groupId}` : `char:${avatar}`,
    };
}

/**
 * 判断给定的存档目标是否正处于当前打开的会话中
 */
export function isTargetActiveChat(target) {
    if (!target) return false;
    const active = getActiveChatTarget();
    if (!active) return false;
    const targetChatId = String(target.chatId || '').replace(/\.jsonl$/i, '');
    if (!targetChatId || active.chatId !== targetChatId) return false;
    return target.isGroup
        ? Boolean(active.isGroup && active.groupId === target.groupId)
        : Boolean(!active.isGroup && active.avatar === target.avatar);
}

/**
 * 安全转义正则元字符
 */
export function escapeRegExp(str) {
    return String(str ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 安全解码 URI 组件（遇到含裸 % 的文件名时不抛 URIError）
 */
export function safeDecodeURIComponent(str) {
    const raw = String(str ?? '');
    if (!raw.includes('%')) return raw;
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

/**
 * 零堆分配计算 UTF-8 字节体积并格式化（与 TextEncoder.encode(s).byteLength 逐字节一致，消除海量扫描时的 Uint8Array GC 抖动）
 */
export function byteLength(str) {
    const s = typeof str === 'string' ? str : String(str ?? '');
    const len = s.length;
    let bytes = 0;
    for (let i = 0; i < len; i++) {
        const code = s.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
            const next = s.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i++;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

export function formatBytes(bytes) {
    const num = Number(bytes) || 0;
    const abs = Math.abs(num);
    if (abs >= 1024 * 1024) return (num / (1024 * 1024)).toFixed(2) + ' MB';
    if (abs >= 1024) return (num / 1024).toFixed(1) + ' KB';
    return num + ' B';
}

export function parseSizeToBytes(sizeText) {
    if (typeof sizeText === 'number') return sizeText;
    const m = String(sizeText || '').replace(/,/g, '').trim().match(/^([\d.]+)\s*([kmgt]?b?)/i);
    if (!m) return 0;
    const val = parseFloat(m[1]) || 0;
    const unit = (m[2] || '').toLowerCase()[0] || 'b';
    const power = { b: 0, k: 1, m: 2, g: 3, t: 4 }[unit] ?? 0;
    return Math.round(val * (1024 ** power));
}

export function sanitizeFileName(name, fallback = 'file') {
    return String(name || '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .trim()
        .replace(/[. ]+$/, '') || fallback;
}

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 触发浏览器下载文本或二进制文件
 */
export function downloadTextFile(content, filename, mimeType = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    try {
        a.click();
    } finally {
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 25000);
    }
}

/**
 * 以旁路标记重新派发文件选择事件，把文件无损交还给酒馆原生导入处理器
 */
export function resumeNativeFileInput(input, events = ['input', 'change']) {
    input._stsBypass = true;
    try {
        for (const evName of events) {
            input.dispatchEvent(new Event(evName, { bubbles: true }));
        }
    } finally {
        input._stsBypass = false;
    }
}

/**
 * 统一挂载文件导入捕获拦截器（自动合并同一文件先后触发的 input + change 伴随事件）
 */
export function bindFileInputInterceptor({
    inputIds = [],
    matchInput = null,
    extRegex,
    isEnabled,
    onFile,
    multiple = false,
    errorLabel = '导入查重处理异常',
    events = ['input', 'change'],
}) {
    if (typeof document === 'undefined') return;
    const idSet = inputIds instanceof Set ? inputIds : new Set(inputIds);
    const matchesTarget = typeof matchInput === 'function'
        ? matchInput
        : (input) => idSet.has(input.id);
    const run = safeAsync(onFile, errorLabel);

    const handler = (event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== 'file') return;
        if (!matchesTarget(input) || input._stsBypass) return;
        const file = (multiple || input.files?.length === 1) ? input.files?.[0] : null;
        if (!file) return;

        if (input._stsPendingFile === file) {
            event.stopImmediatePropagation();
            return;
        }
        if (!isEnabled() || (extRegex && !extRegex.test(file.name))) return;

        event.stopImmediatePropagation();
        if (event.type === 'change') event.preventDefault();
        input._stsPendingFile = file;
        run(input, multiple ? Array.from(input.files) : file).finally(() => {
            setTimeout(() => {
                if (input._stsPendingFile === file) input._stsPendingFile = null;
            }, 0);
        });
    };

    for (const evName of events) {
        document.addEventListener(evName, handler, true);
    }
}

let archiveCacheEpoch = 0;
const dirtyArchiveProfileKeys = new Set();
export const bumpArchiveCacheEpoch = (explicitProfileKey = '') => {
    if (typeof explicitProfileKey === 'string' && /^(?:char|group):/.test(explicitProfileKey)) {
        dirtyArchiveProfileKeys.add(explicitProfileKey);
    }
    const active = getActiveChatTarget();
    if (active?.profileKey) {
        dirtyArchiveProfileKeys.add(active.profileKey);
    }
    return ++archiveCacheEpoch;
};
export const getArchiveCacheEpoch = () => archiveCacheEpoch;
export const consumeDirtyArchiveProfileKeys = () => {
    const keys = [...dirtyArchiveProfileKeys];
    dirtyArchiveProfileKeys.clear();
    return keys;
};

export function nextFrame() {
    return new Promise(resolve => setTimeout(resolve, 0));
}
