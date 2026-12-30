import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { monitor } from '../src/core/performance.js';
import { historyState, startHistory } from '../src/core/perf-history.js';
import { runtimeSections } from '../src/modules/perf-report.js';

test('refresh restores a bounded checkpoint, isolated from new samples', t => {
    const localized = t.mock.method(Date.prototype, 'toLocaleString');
    const bus = new EventEmitter();
    const win = new EventTarget();
    const doc = new EventTarget();
    let tick, raw, writes = 0, time = 0;
    const storage = {
        getItem: key => key === 'st_slimmer_perf_v1' ? raw : null,
        setItem(key, value) { writes++; raw = value; },
        removeItem() { raw = null; },
    };
    const env = {
        sessionStorage: storage, window: win, document: doc,
        performance: { now: () => time, timeOrigin: 0 },
        setInterval(fn) { tick = fn; },
        SillyTavern: { getContext: () => ({ eventSource: bus, eventTypes: { CHAT_CHANGED: 'chat' } }) },
    };
    for (const [key, value] of Object.entries(env)) {
        const original = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
    }
    try {
        monitor(true);
        bus.emit('chat', 'secret');
        time = 1000;
        tick();
        assert.equal(localized.mock.callCount(), 0);
        assert.match(raw, /最后保存于 \d{4}\/\d{1,2}\/\d{1,2} \d\d:\d\d:\d\d/);
        for (let i = 0; i < 100; i++) {
            win.dispatchEvent(Object.assign(new Event('error'), { lineno: i, message: 'secret' }));
        }
        for (time = 2000; time < 11000; time += 1000) tick();
        assert.equal(writes, 1);
        tick();
        assert.equal(writes, 2);
        for (time = 12000; time <= 15000; time += 1000) tick();
        assert.equal(writes, 2);
        assert.equal(raw.match(/异常 · /g).length, 5);
        assert.doesNotMatch(raw, /secret/);
        assert.match(raw, /聊天已切换/);
        const saved = raw;
        // Simulate a reload without pagehide, retaining only browser storage.
        monitor(false);
        assert.equal(raw, null);
        raw = saved;
        monitor(true);
        time += 1800;
        tick();
        assert.match(raw, /回调延迟 800 ms/);
        assert.deepEqual(runtimeSections()['上次页面记录（黑匣子）'], JSON.parse(saved));
        bus.emit('chat');
        win.dispatchEvent(new Event('pagehide'));
        assert.match(raw, /聊天已切换/);
        monitor(false);
        assert.equal(historyState.previous, null);
        assert.equal(raw, null);
        raw = '{invalid';
        startHistory();
        assert.equal(historyState.previous, null);
        storage.setItem = () => { throw new Error('quota'); };
        monitor(true);
        bus.emit('chat');
        win.dispatchEvent(new Event('pagehide'));
        assert.equal(historyState.unavailable, true);
    } finally { monitor(false); }
});

test('escaped capacity stays bounded and retains severe evidence after event churn', async t => {
    const { checkpoint, markHistoryDirty } = await import('../src/core/perf-history.js');
    const { newSession } = await import('../src/core/performance.js');
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    let raw;
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
        getItem() {}, setItem(key, value) { raw = value; },
    } });
    t.after(() => previous ? Object.defineProperty(globalThis, 'sessionStorage', previous) : delete globalThis.sessionStorage);
    startHistory();
    const data = newSession();
    data.alertLevel = 2;
    data.events = Array.from({ length: 100 }, (_, at) => ({ at, duration: 150, label: '\u0001'.repeat(360) }));
    markHistoryDirty();
    checkpoint(data, 1);
    assert.ok(raw.length <= 8192);
    assert.match(JSON.parse(raw)[2], /橙标/);
    data.events = data.events.map(e => ({ ...e, label: '橙标 · ' + e.label }));
    markHistoryDirty();
    checkpoint(data, 11000);
    assert.ok(raw.length <= 8192);
    assert.match(JSON.parse(raw).at(-1), /橙标/);
});
