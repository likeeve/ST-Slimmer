/**
 * 极轻量扫描快照持久化存储 (IndexedDB Scan Snapshot Store)
 * - 独立于酒馆 settings.json 与 localStorage 5MB 配额限制，异步读写对酒馆运行 0 负担；
 * - 内存一级缓存 + IndexedDB 二级持久化：首次安装扫描一次后跨会话秒出列表，手动重扫或馆内操作时原地同步更新；
 * - memoryOnly 只使用同一内存缓存，刷新页面即失效。读写和删除同一个键时需使用相同选项；
 * - 插件卸载或执行官方 clean 钩子时一键删库，零残留。
 */

export const SCAN_CACHE_DB_NAME = 'st_slimmer_scan_cache_v1';
const STORE_NAME = 'snapshots';
const DB_VERSION = 1;

const memCache = new Map();
let dbPromise = null;

function cloneSnapshotRecord(rec) {
    if (!rec || typeof rec !== 'object') return null;
    if (typeof globalThis.structuredClone === 'function') {
        return globalThis.structuredClone(rec);
    }
    return JSON.parse(JSON.stringify(rec));
}

function openScanDb() {
    if (dbPromise) return dbPromise;
    const idb = globalThis.indexedDB;
    if (!idb || typeof idb.open !== 'function') {
        return Promise.resolve(null);
    }
    dbPromise = new Promise((resolve) => {
        let settled = false;
        const finish = (db) => {
            if (settled) return;
            settled = true;
            if (!db) dbPromise = null;
            resolve(db);
        };
        const timer = setTimeout(() => finish(null), 2500);
        try {
            const req = idb.open(SCAN_CACHE_DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'key' });
                }
            };
            req.onsuccess = () => {
                clearTimeout(timer);
                const db = req.result;
                if (settled) {
                    try { db?.close?.(); } catch {}
                    return;
                }
                const resetDbRef = () => {
                    if (dbPromise) dbPromise = null;
                };
                db.onversionchange = () => {
                    try { db.close(); } catch {}
                    resetDbRef();
                };
                db.onclose = resetDbRef;
                finish(db);
            };
            req.onerror = () => { clearTimeout(timer); finish(null); };
            req.onblocked = () => { clearTimeout(timer); finish(null); };
        } catch {
            clearTimeout(timer);
            finish(null);
        }
    });
    return dbPromise;
}

/**
 * 读取指定模块的持久化扫描快照
 * @param {string} key
 * @returns {Promise<{ key: string, data: any, updatedAt: number } | null>}
 */
export async function readScanSnapshot(key, { memoryOnly = false } = {}) {
    if (!key) return null;
    if (memCache.has(key)) {
        try {
            return cloneSnapshotRecord(memCache.get(key));
        } catch {
            memCache.delete(key);
        }
    }
    if (memoryOnly) return null;
    const db = await openScanDb();
    if (!db) return null;
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(key);
            req.onsuccess = () => {
                const rec = req.result && typeof req.result === 'object' ? req.result : null;
                if (rec) {
                    try { memCache.set(key, cloneSnapshotRecord(rec)); } catch {}
                }
                resolve(rec);
            };
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

/**
 * 写入或原地更新指定模块的扫描快照（立即刷新内存缓存，异步落盘 IndexedDB）
 * @param {string} key
 * @param {any} data 仅限可结构化克隆的纯数据对象/数组
 */
export async function writeScanSnapshot(key, data, { memoryOnly = false } = {}) {
    if (!key) return false;
    let clonedRecord;
    try {
        clonedRecord = cloneSnapshotRecord({
            key,
            data,
            updatedAt: Date.now(),
        });
    } catch {
        return false;
    }
    memCache.set(key, clonedRecord);
    if (memoryOnly) return true;
    const db = await openScanDb();
    if (!db) return false;
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(clonedRecord);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        } catch {
            resolve(false);
        }
    });
}

/**
 * 删除单个模块的扫描快照
 * @param {string} key
 */
export async function deleteScanSnapshot(key, { memoryOnly = false } = {}) {
    if (!key) return;
    memCache.delete(key);
    if (memoryOnly) return;
    const db = await openScanDb();
    if (!db) return;
    await new Promise((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        } catch {
            resolve();
        }
    });
}

/**
 * 彻底清空并删除快照数据库（供卸载 / clean 钩子 / 浏览器缓存清理调用）
 */
export async function clearAllScanSnapshots() {
    memCache.clear();
    if (dbPromise) {
        const pending = dbPromise;
        dbPromise = null;
        try {
            const db = await pending;
            db?.close?.();
        } catch {}
    }
    const idb = globalThis.indexedDB;
    if (!idb || typeof idb.deleteDatabase !== 'function') {
        return { ok: true, blocked: false };
    }
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok, blocked = false) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ ok, blocked });
        };
        const timer = setTimeout(() => finish(false, true), 3000);
        try {
            const req = idb.deleteDatabase(SCAN_CACHE_DB_NAME);
            req.onsuccess = () => finish(true, false);
            req.onerror = () => finish(false, false);
            req.onblocked = () => finish(false, true);
        } catch {
            finish(false, false);
        }
    });
}
