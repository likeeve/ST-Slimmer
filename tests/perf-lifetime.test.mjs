import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { monitor, session, startPluginSample, clearPluginSample, subscribePerformance, acknowledgePerformance } from '../src/core/performance.js';

// 快进前台时间，不实际等待。所有外部监听、观察器和待运行任务都可计数。
function harness(t) {
    const bus = new EventEmitter(), doc = new EventTarget(), win = new EventTarget();
    const observers = new Map(), timers = new Set(), pending = new Set(), idle = new Set();
    const clock = { time: 0, reads: 0 };
    const eventTypes = { CHAT_CHANGED: 'change', SETTINGS_UPDATED: 'settings', GENERATION_STARTED: 'gen', USER_MESSAGE_RENDERED: 'sent' };
    class Target extends EventTarget {}
    class Element { setAttribute() {} }
    class Node { appendChild() {} }
    class XMLHttpRequest { send() {} }
    Object.assign(win, { EventTarget: Target, Element, Node, XMLHttpRequest, fetch() {}, setTimeout() {}, requestAnimationFrame() {}, setInterval() {} });
    doc.getElementById = () => { clock.reads++; return null; };
    class Observer {
        static supportedEntryTypes = ['long-animation-frame', 'longtask', 'event'];
        constructor(fn) { this.fn = fn; }
        observe({ type }) {
            this.type = type;
            assert.ok(!observers.has(type));
            observers.set(type, entry => this.fn({ getEntries: () => [entry] }));
        }
        disconnect() { observers.delete(this.type); }
    }
    const add = set => fn => { set.add(fn); return fn; };
    const env = {
        window: win, document: doc, performance: { now: () => clock.time, timeOrigin: 0 },
        PerformanceObserver: Observer, SillyTavern: { getContext: () => ({ eventSource: bus, eventTypes }) },
        setInterval: add(timers), clearInterval: id => timers.delete(id),
        setTimeout: add(pending), clearTimeout: id => pending.delete(id),
        requestIdleCallback: add(idle), cancelIdleCallback: id => idle.delete(id),
    };
    const originals = new Map();
    for (const [key, value] of Object.entries(env)) {
        originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    t.after(() => {
        monitor(false);
        for (const [key, prev] of originals) {
            if (prev) Object.defineProperty(globalThis, key, prev);
            else delete globalThis[key];
        }
    });
    const hide = hidden => { doc.hidden = hidden; doc.dispatchEvent(new Event('visibilitychange')); };
    const drain = set => { for (const fn of set) { set.delete(fn); fn(); } };
    return { clock, bus, doc, win, observers, timers, pending, idle, hide, drain };
}

test('200 repeated traced sessions leave no timers, observers, hooks or DOM listeners after shutdown', t => {
    const { bus, doc, win, observers, timers, pending, idle, hide, drain } = harness(t);
    const original = win.setInterval, emit = bus.emit;
    const hooks = () => [win.fetch, win.Element.prototype.setAttribute, win.Node.prototype.appendChild, win.XMLHttpRequest.prototype.send];
    const before = hooks();
    const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    for (let i = 0; i < 200; i++) {
        monitor(true);
        monitor(true);
        assert.equal(bus.listenerCount('change'), 1);
        assert.ok(startPluginSample(30, true));
        assert.notEqual(win.setInterval, original);
        assert.ok(hooks().every((fn,i) => fn !== before[i]));
        drain(pending);
        assert.equal(idle.size, 1);
        hide(true);
        assert.equal(observers.size + timers.size + pending.size + idle.size, 0);
        assert.equal(bus.emit, emit);
        assert.equal(win.setInterval, original);
        assert.deepEqual(hooks(), before);
        for (const key of [...inputs, 'click']) assert.equal(getEventListeners(doc, key).length, 0);
        hide(false);
        assert.equal(observers.size, 3);
        assert.equal(timers.size, 1);
        for (const key of inputs) assert.equal(getEventListeners(doc, key).length, 1);
        if (i % 2) clearPluginSample();
        monitor(false);
        assert.equal(observers.size + timers.size + pending.size + idle.size, 0);
        assert.equal(bus.eventNames().length, 0);
        assert.deepEqual(hooks(), before);
        assert.equal(bus.emit, emit);
        assert.equal(win.setInterval, original);
        assert.equal(win.EventTarget.prototype.addEventListener, EventTarget.prototype.addEventListener);
        for (const key of [...inputs, 'click', 'visibilitychange']) assert.equal(getEventListeners(doc, key).length, 0);
        for (const key of ['error', 'unhandledrejection', 'pagehide']) assert.equal(getEventListeners(win, key).length, 0);
    }
});

test('a simulated day of continuous foreground observations stays bounded and shares tick results', t => {
    const { clock, timers, observers, bus, win, pending, idle, drain } = harness(t);
    monitor(true);
    const [tick] = timers;
    let first, second;
    const offA = subscribePerformance(stats => { first = stats; });
    const offB = subscribePerformance(stats => { second = stats; });
    let scriptReads = 0;
    for (let i = 0; i < 86400; i++) {
        clock.time += 1000;
        if (i % 4 === 0) {
            const entry = { startTime: clock.time - 150, duration: 110, interactionId: i + 1,
                get scripts() { scriptReads++; return []; } };
            for (const send of observers.values()) send(entry);
        }
        if (i % 60 === 0) {
            bus.emit('change');
            win.dispatchEvent(Object.assign(new Event('error'), { lineno: i + 1 }));
            drain(pending);
            drain(idle);
        }
        tick();
    }
    assert.ok(first && first === second);
    offA(); offB();
    assert.equal(scriptReads, 0);
    assert.equal(session.points.size, 180);
    assert.equal(session.errors.size, 20);
    assert.equal(session.baselines.get('').length, 90);
    assert.ok(session.events.length <= 100 && session.actions.length <= 50);
    assert.ok(session.tasks.length <= 3 && session.frames.length <= 3 && session.interactions.length <= 3);
    assert.equal(timers.size, 1);
    assert.equal(observers.size, 3);
});

test('coalesces queued idle work and avoids recounting chat nodes on settings-only changes', t => {
    const { bus, pending, idle, drain, clock } = harness(t);
    monitor(true);
    drain(pending);
    bus.emit('change');
    assert.equal(idle.size, 0);
    drain(pending); drain(idle);
    assert.equal(clock.reads, 1);
    for (let i = 0; i < 50; i++) bus.emit('settings');
    drain(pending); drain(idle);
    assert.equal(clock.reads, 1);
});

test('a failed initial render and disposed subscriptions do not receive future updates', () => {
    let calls = 0;
    assert.throws(() => subscribePerformance(() => { calls++; throw Error('init'); }));
    for (let i = 0; i < 1000; i++) subscribePerformance(() => { calls++; })();
    acknowledgePerformance();
    assert.equal(calls, 1001);
});

test('an event bus without a removal API cannot accumulate handlers across restarts', t => {
    const { bus } = harness(t);
    bus.removeListener = bus.off = undefined;
    for (let i = 0; i < 10; i++) {
        monitor(true);
        monitor(false);
    }
    assert.deepEqual(bus.eventNames(), []);
});

test('only foreground chat categories inside the sampling window survive, never message payloads', t => {
    const {clock,bus,hide,timers} = harness(t);
    monitor(true);
    startPluginSample(30);
    bus.emit('gen',{}, {}, true);
    assert.equal(session.pluginSample.observed,0);
    bus.emit('change','PRIVATE');
    const initial = session.pluginSample.observed;
    assert.ok(initial);
    clock.time += 1000;
    hide(true);
    bus.emit('sent','PRIVATE');
    assert.equal(session.pluginSample.observed, initial);
    hide(false);
    clock.time += 500;
    bus.emit('sent','PRIVATE');
    const sent = session.pluginSample.observed;
    assert.notEqual(sent,initial);
    clock.time += 30000;
    bus.emit('gen');
    for (const tick of timers) tick();
    assert.equal(session.pluginSample.running,false);
    assert.equal(session.pluginSample.observed,sent);
    assert.doesNotMatch(JSON.stringify(session.pluginSample),/PRIVATE/);
});

test('late observer deliveries after hiding, resuming or stopping cannot mutate a new window', t => {
    const { clock, timers, observers, bus, pending, idle, hide } = harness(t);
    monitor(false);
    for (let i = 0; i < 100; i++) bus.emit('change');
    assert.equal(timers.size + observers.size + pending.size + idle.size, 0);
    monitor(true);
    clock.time += 70000;
    const stale = [...observers.values()];
    const entry = { startTime: clock.time, duration: 500, interactionId: 1 };
    hide(true);
    hide(false);
    for (const send of stale) send(entry);
    assert.equal(session.tasks.length + session.frames.length + session.interactions.length, 0);
    const current = [...observers.values()];
    for (const send of current) send(entry);
    assert.equal(session.tasks.length + session.frames.length + session.interactions.length, 3);
    monitor(false);
    for (const send of current) send(entry);
    assert.equal(session.events.length + session.points.size, 0);
});
