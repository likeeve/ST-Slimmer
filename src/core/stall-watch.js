import { readScanSnapshot } from './scan-store.js';

const tokenKey = 'st_slimmer_stall_token';
const maxAge = 24 * 60 * 60 * 1000;
let worker;
let disabled = false;
let lastBeat;
export const stallRecovery = new EventTarget();

// The sampling timer can run before a queued probe when the main thread resumes.
// Drain messages in order before terminating a potentially challenged worker.
export function finishWatch(time) {
    if (!worker) return;
    if (time - lastBeat < 3000) return stopWatch();
    try { worker.postMessage('finish'); } catch { stopWatch(); }
}

// A token alone never triggers a warning. Only the independent worker can
// supply the matching receipt while the main thread is blocked.
export async function takeStallReceipt() {
    try {
        const token = sessionStorage.getItem(tokenKey);
        if (!token) return false;
        sessionStorage.removeItem(tokenKey);
        const receipt = await readScanSnapshot('perf-stall-v1');
        const age = Date.now() - receipt?.updatedAt;
        return age >= 0 && age < maxAge && receipt.data === token;
    } catch { return false; }
}

export function stopWatch() {
    if (!worker) return;
    worker.terminate();
    worker = null;
    try { sessionStorage.removeItem(tokenKey); } catch { /* storage blocked */ }
}

export function clearWatch() {
    stopWatch();
    try { sessionStorage.removeItem(tokenKey); } catch { /* storage blocked */ }
}

export function watchSevere(time) {
    if (disabled || document.hidden) return;
    if (worker && time - lastBeat >= 15000) return finishWatch(time);
    lastBeat = time;
    try {
        if (!worker) {
            if (!globalThis.Worker || !globalThis.indexedDB) return;
            const token = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
            const active = new Worker(new URL('./stall-worker.js', import.meta.url), { type: 'module' });
            worker = active;
            active.onerror = event => {
                event.preventDefault();
                if (worker !== active) return;
                disabled = true;
                stopWatch();
            };
            // If the page ever processes this message, it has recovered.
            active.onmessage = ({ data }) => {
                if (worker !== active) return;
                stopWatch();
                if (data === 'probe' && !document.hidden) stallRecovery.dispatchEvent(new Event('recovered'));
            };
            sessionStorage.setItem(tokenKey, token);
            active.postMessage(token);
        } else worker.postMessage(null);
    } catch {
        disabled = true;
        stopWatch();
    }
}
