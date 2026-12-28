import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { startCallbackTrace } from '../src/core/callback-trace.js';
import { newPluginSample, sampleReport, sampleDiagnosis } from '../src/core/plugin-sampling.js';

const register = runInNewContext('(host, key, fn) => host[key](fn, 20, "PRIVATE")', {}, {
    filename: 'https://local.test/scripts/extensions/third-party/demo/main.js?token=PRIVATE',
});
const sample = () => newPluginSample(30, performance.now());

test('three schedulers preserve receiver, arguments, return values, errors and late calls', () => {
    const data = sample();
    const schedule = function (fn, delay, arg) {
        assert.equal(this, host);
        assert.equal(delay, 20);
        assert.equal(arg, 'PRIVATE');
        return fn;
    };
    const host = { setTimeout: schedule, setInterval: schedule, requestAnimationFrame: schedule };
    const control = startCallbackTrace(data, host);
    const fn = function (n) { return this.x + n; };
    for (const key of Object.keys(host)) {
        const cb = register(host, key, fn);
        assert.equal(cb.call({ x: 4 }, 3), 7);
    }
    const error = new Error('PRIVATE');
    const cb = register(host, 'setInterval', () => { throw error; });
    assert.throws(cb, e => e === error);
    assert.equal(data.trace.rows.size, 3);
    const row = data.trace.rows.get('demo/重复任务');
    assert.equal(row.count, 2);
    row.peak = 20;
    assert.match(sampleDiagnosis(data).finding, /demo.*重复任务.*20/);
    Object.assign(row, { count: 50, ms: 110, peak: 4 });
    assert.match(sampleDiagnosis(data).finding, /demo.*50.*110/);
    assert.doesNotMatch(sampleReport(data).join(' '), /PRIVATE|https:|main.js/);
    control.stop();
    assert.throws(cb, e => e === error);
    assert.equal(row.count, 50);
    assert.ok(Object.values(host).every(fn => fn === schedule));
});

test('bounds registration and execution, resets on tick, preserves later replacements', () => {
    const data = sample(), fn = () => {};
    const host = { setTimeout: cb => cb };
    Object.defineProperty(host, 'setInterval', { value: fn });
    const control = startCallbackTrace(data, host);
    assert.ok(data.trace.unavailable.has('重复任务'));
    assert.ok(data.trace.unavailable.has('动画更新'));
    for (let i = 0; i < 200; i++) register(host, 'setTimeout', fn)();
    const [row] = data.trace.rows.values();
    assert.equal(row.count, 8);
    assert.ok(data.trace.limited);
    control.tick();
    const cb = register(host, 'setTimeout', fn);
    for (let i = 0; i < 300; i++) cb();
    assert.equal(row.count, 136);
    host.setTimeout = fn;
    control.stop();
    assert.equal(host.setTimeout, fn);
});

test('unknown callers, expired samples and string timers pass through unchanged', () => {
    const data = sample(), fn = () => {};
    const host = { setTimeout: cb => cb };
    const control = startCallbackTrace(data, host);
    assert.equal(host.setTimeout(fn), fn);
    assert.equal(register(host, 'setTimeout', 'string'), 'string');
    control.stop();
    data.elapsed = data.limit;
    const expired = startCallbackTrace(data, host);
    assert.equal(register(host, 'setTimeout', fn), fn);
    assert.equal(data.trace.rows.size, 0);
    expired.stop();
});
