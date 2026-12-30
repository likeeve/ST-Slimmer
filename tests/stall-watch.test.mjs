import test from 'node:test';
import assert from 'node:assert/strict';
import { monitor, session } from '../src/core/performance.js';
import { historyState } from '../src/core/perf-history.js';
import { watchSevere, stopWatch, stallRecovery } from '../src/core/stall-watch.js';

test('only a continuous worker timeout after orange offers a report once', async t => {
    let time = 1000, tick, check, observe, active, offers = 0, workers = 0;
    const storage = new Map();
    const doc = new EventTarget();
    const records = new Map();
    const request = result => {
        const req = { result };
        queueMicrotask(() => req.onsuccess());
        return req;
    };
    const db = {
        transaction() {
            const tx = { objectStore: () => ({
                put(row) { records.set(row.key, row); queueMicrotask(() => tx.oncomplete()); },
                get(key) { return request(records.get(key)); },
            }) };
            return tx;
        },
    };
    class Worker {
        constructor() { active = this; workers++; }
        postMessage(data) { globalThis.self.onmessage({ data }); }
        terminate() { active = null; }
    }
    class Observer {
        static supportedEntryTypes = ['longtask'];
        constructor(cb) {
            observe = duration => cb({ getEntries: () => [{ startTime: time - duration, duration }] });
        }
        observe() {}
        disconnect() {}
    }
    const messages = [];
    let recoveries = 0;
    const recovered = () => recoveries++;
    stallRecovery.addEventListener('recovered', recovered);
    t.after(() => stallRecovery.removeEventListener('recovered', recovered));
    const env = {
        window: new EventTarget(), document: doc, Worker, PerformanceObserver: Observer,
        self: { postMessage: msg => messages.push(msg) },
        sessionStorage: {
            getItem: key => storage.get(key), setItem: (key, val) => storage.set(key, val),
            removeItem: key => storage.delete(key),
        },
        indexedDB: { open: () => request(db) },
        performance: { timeOrigin: 0, now: () => time },
        setInterval(fn) { if (fn.name === 'sample') tick = fn; else check = fn; return 123; },
        clearInterval() {},
        toastr: { warning() { offers++; } },
    };
    for (const [key, value] of Object.entries(env)) {
        const original = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
    }
    t.mock.method(Date, 'now', () => time);
    const reload = async () => {
        const saved = [...storage];
        monitor(false);
        for (const [key, value] of saved) storage.set(key, value);
        monitor(true);
        await new Promise(resolve => setImmediate(resolve));
        tick();
    };
    try {
        await import('../src/core/stall-worker.js?first');
        monitor(true);
        time += 12000;
        observe(500);
        tick();
        assert.equal(workers, 0);
        time += 1000;
        observe(950);
        tick();
        assert.equal(workers, 1);
        time += 3100;
        tick();
        assert.equal(messages.shift(), 'done');
        active.onmessage({ data: 'done' });
        assert.equal(recoveries, 0);
        assert.equal(active, null);
        assert.equal(storage.has('st_slimmer_stall_token'), false);
        time += 1000;
        observe(950);
        tick();
        doc.hidden = true;
        doc.dispatchEvent(new Event('visibilitychange'));
        assert.equal(active, null);
        doc.hidden = false;
        doc.dispatchEvent(new Event('visibilitychange'));
        await reload();
        assert.equal(offers, 0);
        assert.ok(historyState.previous);

        await import('../src/core/stall-worker.js?recovery');
        watchSevere(time);
        for (let i = 0; i < 3; i++) { time += 1000; await check(); }
        const challenged = active;
        tick(); // A delayed sample runs before delivery of the probe.
        assert.deepEqual(messages, ['probe', 'done']);
        for (const data of messages.splice(0)) challenged.onmessage({ data });
        assert.equal(recoveries, 1);
        assert.equal(active, null);
        assert.equal(storage.has('st_slimmer_stall_token'), false);
        watchSevere(time);
        await reload(); // Even an abrupt reload with an orange record lacks a receipt.
        assert.equal(offers, 0);

        await import('../src/core/stall-worker.js?sleep');
        watchSevere(time);
        time += 60000;
        await check();
        assert.equal(messages.shift(), 'done');
        active.onmessage({data: 'done'});
        assert.equal(recoveries, 1);
        assert.equal(records.size, 0);
        stopWatch();

        await import('../src/core/stall-worker.js?blocked');
        time += 1000;
        observe(1200);
        tick();
        assert.equal(session.alertLevel, 2);
        for (let i = 0; i < 14; i++) {
            time += 1000;
            await check();
        }
        assert.equal(messages.at(-1), 'probe');
        assert.equal(records.size, 0);
        time += 1000;
        await check();
        assert.equal(records.size, 1);
        await reload();
        assert.equal(offers, 1);
        Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true, get() { throw new Error('storage denied'); },
        });
        assert.doesNotThrow(() => watchSevere(time));
        assert.equal(active, null);
        assert.match(historyState.previous[0], /15 秒/);
        tick();
        await reload();
        assert.equal(offers, 1);
    } finally { monitor(false); }
});
