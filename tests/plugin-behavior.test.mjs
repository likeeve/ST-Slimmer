import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { startCallbackTrace } from '../src/core/callback-trace.js';
import { newPluginSample, sampleReport } from '../src/core/plugin-sampling.js';
import { behaviorSummary } from '../src/core/plugin-behavior.js';

const call = runInNewContext('(obj, key, ...args) => obj[key](...args)', {}, {
    filename: 'https://local.test/scripts/extensions/third-party/demo/main.js?PRIVATE',
});

function setup(t) {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    class Target extends EventTarget {}
    class Element {
        setAttribute(key, value) { this[key] = value; }
    }
    class XHR {
        send(value) { return value; }
    }
    const host = { EventTarget: Target, Element, XMLHttpRequest: XHR,
        fetch(arg) { assert.equal(this, host); return arg; }, setInterval: fn => fn };
    const data = newPluginSample(30, time);
    const control = startCallbackTrace(data, host);
    t.after(() => control.stop());
    const cb = call(host, 'setInterval', () => { time += 2; });
    return { host, data, cb, control, advance: ms => { time += ms; } };
}

test('repeated activity, setup, idle work and pre-switch interval give separate bounded clues', t => {
    const { host, data, cb, control, advance } = setup(t);
    const target = new host.EventTarget(), element = new host.Element(), xhr = new host.XMLHttpRequest();
    const listener = () => {};
    control.changed(0);
    for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 30; j++) cb();
        call(target, 'addEventListener', 'click', listener);
        call(host, 'setInterval', listener);
        for (let j = 0; j < 6; j++) call(element, 'setAttribute', 'text', 'PRIVATE');
        for (let j = 0; j < 3; j++) assert.equal(call(host, 'fetch', 'PRIVATE'), 'PRIVATE');
        assert.equal(call(xhr, 'send', 'PRIVATE'), 'PRIVATE');
        advance(940);
        control.tick(performance.now(), true);
        if (!i) assert.equal(data.trace.signals.size, 0);
    }
    assert.equal(element.text, 'PRIVATE');
    assert.equal(behaviorSummary(data.trace).length, 7);
    assert.equal(data.trace.signals.get('idle').score, 4);
    assert.equal(data.trace.signals.get('network').score, 4);
    assert.doesNotMatch(sampleReport(data).join(' '), /PRIVATE|https:/);
    assert.match(behaviorSummary(data.trace, () => '示例')[0], /示例.*240/);
});

test('one burst, separate targets, fresh interval and active use do not trigger warnings', t => {
    const { host, data, control, advance } = setup(t);
    control.changed(0);
    const fn = () => advance(60);
    const fresh = call(host, 'setInterval', fn);
    for (let i = 0; i < 10000; i++) call(host, 'fetch', i);
    for (let i = 0; i < 5; i++) {
        call(new host.EventTarget(), 'addEventListener', 'click', fn);
        fresh();
        advance(940);
        control.tick();
    }
    assert.ok(data.trace.limited);
    assert.equal(data.trace.signals.size, 0);
    assert.deepEqual(behaviorSummary(), []);
});

test('temporary hooks restore methods, preserve exceptions and leave later replacements alone', t => {
    const { host, control } = setup(t);
    const xhr = host.XMLHttpRequest.prototype;
    const element = host.Element.prototype;
    const error = new Error();
    assert.throws(() => call(Object.create(element, { text: { set() { throw error; } } }),
        'setAttribute', 'text', 1), e => e === error);
    const send = xhr.send, set = element.setAttribute;
    const later = host.fetch = () => 1;
    control.stop();
    assert.equal(host.fetch, later);
    assert.notEqual(xhr.send, send);
    assert.notEqual(element.setAttribute, set);
});
