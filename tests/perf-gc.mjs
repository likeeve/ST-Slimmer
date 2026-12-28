// 单独执行 node --expose-gc tests/perf-gc.mjs，不依赖真实酒馆或网络。
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { startCallbackTrace } from '../src/core/callback-trace.js';
import { newPluginSample } from '../src/core/plugin-sampling.js';
import { subscribePerformance } from '../src/core/performance.js';

const register = runInNewContext(`(host, fn, node, listener) => {
    node.addEventListener('click', listener);
    node.setAttribute('test', 'ok');
    host.fetch();
    return host.setInterval(fn, 20);
}`, {}, {
    filename: 'https://local.test/scripts/extensions/third-party/demo/main.js',
});
class Target extends EventTarget {}
class Element extends Target { setAttribute() {} }
const host = { setInterval: fn => fn, EventTarget: Target, Element, fetch() {} };
const refs = [], retainedTimers = [];
// 外部插件的原始函数独立创建，避免测试代码自身捕获面板的闭包。
const pluginCallback = () => 1;
function cycle() {
    const sample = newPluginSample(30, performance.now());
    const panel = { sample };
    const dispose = subscribePerformance(() => panel.sample);
    const trace = startCallbackTrace(sample, host);
    const node = new Element(), listener = {handleEvent: pluginCallback};
    const callback = register(host, pluginCallback, node, listener);
    callback();
    assert.equal(sample.trace.rows.size, 1);
    refs.push(new WeakRef(sample), new WeakRef(sample.trace), new WeakRef(panel), new WeakRef(node), new WeakRef(listener));
    retainedTimers.push(callback);
    trace.stop();
    dispose();
}
for (let i = 0; i < 1000; i++) cycle();
for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setImmediate(resolve));
    global.gc();
}
const retained = refs.filter(ref => ref.deref()).length;
console.log({ objects: refs.length, retained, timers: retainedTimers.length });
assert.equal(retained, 0);
assert.equal(retainedTimers.reduce((n, callback) => n + callback(), 0), 1000);
