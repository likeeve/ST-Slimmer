// node --expose-gc tests/blackbox-load.mjs (fresh process, synthetic events only)
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { monitor, session } from '../src/core/performance.js';

const bus = new EventEmitter();
const ctx = { eventSource: bus, eventTypes: { SETTINGS_UPDATED: 'settings' },
    extensionSettings: { disabledExtensions: Array.from({ length: 500 }, (_, i) => 'third-party/P' + i) } };
let time = 0, tick, snapshot, writes = 0, maxLength = 0, parsed = 0;
const storage = new Map();
Object.assign(globalThis, {
    window: new EventTarget(), document: new EventTarget(),
    SillyTavern: { getContext: () => ctx },
    performance: { now: () => time, timeOrigin: 0 },
    setInterval(fn) { tick = fn; }, clearInterval() { tick = null; },
    setTimeout(fn) { snapshot = fn; }, clearTimeout() { snapshot = null; },
    sessionStorage: {
        getItem: key => storage.get(key), removeItem: key => storage.delete(key),
        setItem(key, value) {
            writes++;
            maxLength = Math.max(maxLength, value.length);
            storage.set(key, value);
        },
    },
});
document.getElementById = () => null;
const event = Object.assign(new Event('error'), { filename: 'https://test.invalid/scripts/extensions/third-party/Fake/x.js?PRIVATE', lineno: 1 });
Object.defineProperty(event, 'error', { get() { parsed++; return null; } });
function heap() {
    global.gc();
    return Math.round(process.memoryUsage().heapUsed / 1024);
}
function run(enabled) {
    monitor(enabled);
    const samples = [];
    for (let hour = 0; hour < 6; hour++) {
        const start = process.cpuUsage();
        for (let second = 0; second < 3600; second++) {
            time += 1000;
            if (second % 10 === 0) {
                bus.emit('settings');
                const fn = snapshot;
                snapshot = null;
                fn?.();
            }
            for (let i = 0; i < 256; i++) {
                event.lineno = 1 + (i + second) % 500;
                window.dispatchEvent(event);
            }
            tick?.();
        }
        const cpu = process.cpuUsage(start);
        samples.push({ hour: hour + 1, cpuMs: Math.round((cpu.user + cpu.system) / 1000), heapKiB: heap(), writes });
        if (enabled) {
            assert.equal(session.errors.size, 20);
            assert.equal(session.disabled.size, 500);
            assert.equal(session.events.length, 100);
            assert.equal(parsed, (hour + 1) * 3600 * 64);
            assert.equal(writes, (hour + 1) * 360);
            assert.ok(maxLength <= 8192);
            assert.doesNotMatch([...storage.values()][0], /PRIVATE/);
        }
    }
    console.log({ enabled, samples, maxLength });
    monitor(false);
    assert.equal(storage.size, 0);
}
run(false);
run(true);
