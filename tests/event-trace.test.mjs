import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { startCallbackTrace } from '../src/core/callback-trace.js';
import { collectPluginFrame, newPluginSample, sampleReport, sampleDiagnosis } from '../src/core/plugin-sampling.js';

const filename = 'https://local.test/scripts/extensions/third-party/demo/main.js?PRIVATE';
const call = runInNewContext('(target, key, ...args) => target[key](...args)', {}, { filename });
function setup(bus = new EventEmitter()) {
    class Target extends EventTarget {}
    const data = newPluginSample(30, performance.now());
    const control = startCallbackTrace(data, { EventTarget: Target }, {
        eventSource: bus, event_types: { MESSAGE_RECEIVED: 'message_received' },
    });
    return { bus, data, control, target: new Target() };
}

test('page listener identity, duplicate removal, object listeners, abort and once survive tracing', () => {
    const { target, control, data } = setup();
    let count = 0;
    const obj = { handleEvent() { count++; } };
    const add = (fn, options) => call(target, 'addEventListener', 'click', fn, options);
    add(obj);
    add(obj);
    target.dispatchEvent(new Event('click'));
    target.removeEventListener('click', obj);
    const controller = new AbortController();
    add(() => count++, { signal: controller.signal });
    controller.abort();
    add(() => count++, { once: true });
    control.stop();
    target.dispatchEvent(new Event('click'));
    target.dispatchEvent(new Event('click'));
    assert.equal(count, 2);
    assert.equal(target.addEventListener, EventTarget.prototype.addEventListener);
    assert.equal(data.trace.activities.get('demo/页面监听 · 点击').count, 4);
    assert.equal(data.trace.listeners.size, 0);
});

test('tavern registrations and emits retain original arguments, order, identity and return values', () => {
    const { bus, data, control } = setup();
    const key = 'message_received', log = [];
    const fn = x => log.push(x);
    assert.equal(call(bus, 'on', key, fn), bus);
    bus.off(key, fn);
    call(bus, 'once', key, fn);
    assert.equal(call(bus, 'emit', key, 'PRIVATE'), true);
    assert.equal(call(bus, 'emit', key, 'PRIVATE'), false);
    assert.deepEqual(log, ['PRIVATE']);
    call(bus, 'emit', 'PRIVATE');
    assert.match(sampleDiagnosis(data).finding, /无法判断/);
    const report = sampleReport(data).join('\n');
    assert.match(report, /触发酒馆事件 · 收到消息 · 2 次/);
    assert.doesNotMatch(report, /PRIVATE|https:/);
    control.stop();
    assert.equal(Object.hasOwn(bus, 'emit'), false);
});

test('only native event listener timings feed the hint and are not double counted', () => {
    const { data, control } = setup();
    const script = { sourceURL: filename, duration: 25, invokerType: 'event-listener', invoker: 'BUTTON#PRIVATE.onclick' };
    collectPluginFrame(data, { startTime: Math.ceil(data.since), duration: 90, scripts: [
        script, { ...script, invokerType: 'user-callback', duration: 40 },
    ] }, () => '');
    assert.equal(data.pluginMs, 65);
    assert.equal(data.trace.listeners.get('demo/点击').ms, 25);
    assert.match(sampleDiagnosis(data).title, /demo/);
    assert.match(sampleDiagnosis(data).finding, /40/);
    assert.doesNotMatch(sampleDiagnosis(data).finding, /点击/);
    assert.match(sampleReport(data).join(' '), /点击.*25/);
    assert.doesNotMatch(sampleReport(data).join(' '), /PRIVATE/);
    control.stop();
});

test('source checks are bounded, preserve promises and leave later patches alone', () => {
    const result = Promise.resolve();
    let count = 0;
    const { bus, data, control } = setup({ emit() { count++; return result; } });
    for (let i = 0; i < 200; i++) assert.equal(call(bus, 'emit', 'message_received'), result);
    assert.equal(count, 200);
    assert.ok(data.trace.limited);
    const [row] = data.trace.activities.values();
    assert.equal(row.count, 4);
    control.tick();
    call(bus, 'emit', 'message_received');
    assert.equal(row.count, 5);
    const old = bus.emit, newer = () => {};
    bus.emit = newer;
    control.stop();
    assert.equal(bus.emit, newer);
    assert.equal(old(), result);
    assert.equal(row.count, 5);
});
