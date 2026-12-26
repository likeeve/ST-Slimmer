export const baseline = '1.20.1';
const cacheKey = 'st_slimmer_tavern_release';
const day = 24 * 60 * 60 * 1000;
const retryDelay = 30 * 60 * 1000;
const stableTag = /^v?(\d+\.\d+\.\d+)$/;
let memory = {};
let pending;

export function stableVersion(raw) {
    return /^SillyTavern (\d+\.\d+\.\d+)(?:\s+'release'\s+\([\da-f]+\))?$/i.exec(raw?.trim() || '')?.[1];
}

export function compareVersions(local, reference) {
    const target = reference.split('.').map(Number);
    return local.split('.').map((n, i) => Number(n) - target[i]).find(n => n !== 0) || 0;
}

function recent(time, duration) {
    const age = Date.now() - time;
    return Number.isFinite(time) && age >= 0 && age < duration;
}

export function releaseCache() {
    let data = memory;
    try {
        const stored = JSON.parse(globalThis.localStorage?.getItem(cacheKey) || 'null');
        const timestamp = Math.max(stored?.checkedAt || 0, stored?.failedAt || 0);
        if (stored && timestamp <= Date.now()
            && timestamp >= Math.max(memory.checkedAt || 0, memory.failedAt || 0)) data = stored;
    } catch { /* 禁用本地存储时使用本页缓存 */ }
    const version = stableTag.exec(data.version)?.[1];
    const checkedAt = version && Number.isFinite(data.checkedAt) ? data.checkedAt : undefined;
    return { version, checkedAt, fresh: recent(checkedAt, day), failed: recent(data.failedAt, retryDelay) };
}

async function queryRelease(previous) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
        const res = await fetch('https://api.github.com/repos/SillyTavern/SillyTavern/releases/latest', {
            signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer',
        });
        if (!res.ok) throw new Error();
        const release = await res.json();
        const version = stableTag.exec(release.tag_name)?.[1];
        if (!version || release.draft || release.prerelease) throw new Error();
        memory = { version, checkedAt: Date.now() };
    } catch {
        memory = { version: previous.version, checkedAt: previous.checkedAt, failedAt: Date.now() };
    } finally {
        clearTimeout(timer);
    }
    try { globalThis.localStorage?.setItem(cacheKey, JSON.stringify(memory)); } catch {}
    return memory;
}

// 只由宝宝配置调用。手动检查可跳过缓存，快速重开窗口共享同一请求。
export function checkRelease(manual = false) {
    if (pending) return pending;
    const cache = releaseCache();
    if (!manual && (cache.fresh || cache.failed)) return null;
    pending = queryRelease(cache).finally(() => { pending = null; });
    return pending;
}
