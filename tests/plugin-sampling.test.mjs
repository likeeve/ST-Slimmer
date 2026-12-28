import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { collectPageTask, collectPluginFrame, newPluginSample, sampleAdvice, sampleRanking, sampleReport, sampleSummary } from '../src/core/plugin-sampling.js';

const script = (name, duration, startTime) => ({
    sourceURL: 'https://local.test/scripts/extensions/third-party/' + name + '/index.js?token=PRIVATE',
    duration, startTime, sourceFunctionName: 'PRIVATE',
});
const frame = (startTime, ...scripts) => ({ startTime, duration: 120, scripts });

test('counts each participating plugin once per frame, never assigns the whole frame to an extension', () => {
    const data = newPluginSample(30, 1000);
    const add = entry => collectPluginFrame(data, entry, () => '');
    add(frame(900, script('before', 59)));
    add(frame(1100, script('alpha', 10), script('alpha', 15), script('beta', 35),
        { sourceURL: 'https://local.test/script.js', duration: 10 }, { duration: 20 }));
    add(frame(4600, script('alpha', 18)));
    add(frame(4900));
    add(frame(5000, { sourceURL: 'blob:PRIVATE', duration: 20 }));
    assert.deepEqual(sampleRanking(data).map(r => [r.plugin, r.ms, r.frames, r.peak]),
        [['alpha', 43, 2, 18], ['beta', 35, 1, 35]]);
    assert.equal(data.frames, 4);
    assert.equal(data.attributed, 2);
    assert.equal(data.missing, 1);
    assert.equal(data.pluginMs, 78);
    assert.equal(data.otherMs, 50);
    assert.doesNotMatch(sampleReport(data, 5200).join(' '), /PRIVATE|before|https:/);
});

test('empty script lists yield a useful frame summary without blaming a plugin', () => {
    const data = newPluginSample(30, 0, true);
    for (let i = 0; i < 29; i++) collectPluginFrame(data, frame(i * 1000), () => '');
    const report = sampleReport(data, 30000).join(' ');
    assert.match(report, /画面更新较慢 29 次，最长一次 120 毫秒/);
    assert.match(report, /没有脚本明细/);
    assert.equal(data.plugins.size, 0);
    assert.equal(data.unavailable, 0);
    assert.equal(data.tasks.count, 0);
});

test('render evidence is useful with empty scripts and keeps the comparison within one frame', () => {
    const data = newPluginSample(30, 0);
    const add = entry => collectPluginFrame(data, entry, () => '');
    add({ ...frame(0), styleDuration: 10, layoutDuration: 68, blockingDuration: 0 });
    add({ ...frame(200), duration: 250, styleDuration: 52, layoutDuration: 1, blockingDuration: 70 });
    const report = sampleReport(data, 500).join(' ');
    assert.match(report, /最长一次 250 毫秒/);
    assert.match(report, /120 毫秒，其中 78 毫秒/);
    assert.match(report, /没有脚本明细/);
    assert.match(report, /页面阻塞　70.0 ms/);
    assert.match(sampleAdvice(data).tip, /消息较少/);
    assert.equal(data.plugins.size, 0);
    add({ ...frame(500), styleDuration: 91, layoutDuration: 10 });
    assert.match(sampleAdvice(data).tip, /默认主题/);
});

test('unknown, partial and zero metrics stay distinct and small or truncated samples give no diagnosis', () => {
    const data = newPluginSample(30, 0);
    const add = entry => collectPluginFrame(data, entry, () => '');
    add({ ...frame(0), styleDuration: 0, blockingDuration: NaN });
    add({ ...frame(200), styleDuration: -1, layoutDuration: 80 });
    add({ ...frame(400), styleDuration: 1, layoutDuration: 2 });
    add({ ...frame(29960), styleDuration: 58, layoutDuration: 55, blockingDuration: 66 });
    const text = sampleSummary(data).join(' ');
    assert.match(text, /样式）　1.0 ms（2\/4 帧）/);
    assert.match(text, /布局）　82.0 ms（2\/4 帧）/);
    assert.match(text, /页面阻塞　未取得/);
    assert.equal(sampleAdvice(data).finding, '');
});

test('forced layout is a subset of script duration; combined and split fields are never counted twice', () => {
    const data = newPluginSample(30, 0);
    collectPluginFrame(data, frame(100,
        { ...script('alpha', 40), forcedStyleAndLayoutDuration: 20, forcedStyleDuration: 5, forcedLayoutDuration: 15 },
        { ...script('alpha', 25), forcedStyleDuration: 5, forcedLayoutDuration: 6 },
        { duration: 15, forcedStyleAndLayoutDuration: 9 },
    ), () => '');
    assert.equal(data.pluginMs, 65);
    assert.equal(data.plugins.get('alpha').forced, 31);
    assert.equal(data.render.forced, 40);
    assert.equal(data.render.peakForced, 20);
    assert.match(sampleAdvice(data).finding, /20 毫秒/);
    assert.match(sampleReport(data, 300).join(' '), /同步计算界面累计 31.0 ms/);
});

test('inactive monitoring never reads rendering or script details', () => {
    const data = newPluginSample(30, 0);
    data.running = false;
    let reads = 0;
    const entry = { startTime: 0, duration: 60, get styleDuration() { reads++; }, get scripts() { reads++; } };
    for (const current of [data, null]) collectPluginFrame(current, entry, () => '');
    assert.equal(reads, 0);
});

test('overlapping page tasks stay out of plugin totals and missing script evidence is explicit', () => {
    const data = newPluginSample(30, 100, true);
    collectPageTask(data, 90, 70);
    collectPageTask(data, 500, 150);
    collectPluginFrame(data, frame(500), () => '');
    assert.equal(data.missing, 1);
    assert.doesNotMatch(sampleReport(data, 1000).join(' '), /插件脚本 0/);
    collectPluginFrame(data, frame(1000, script('abc', 18)), () => '');
    collectPageTask(data, 30090, 88);
    assert.equal(data.pluginMs, 18);
    assert.deepEqual(data.tasks, { count: 2, ms: 160 });
});

test('sample boundary clips partial script times and ignores late, hidden and inactive observations', () => {
    const data = newPluginSample(30, 0);
    const add = entry => collectPluginFrame(data, entry, () => '');
    add(frame(29930, script('a', 60, 29980), script('b', 10, 30001)));
    add(frame(30000, script('b', 90)));
    assert.equal(data.pluginMs, 20);
    assert.equal(data.plugins.size, 1);
    data.since = null;
    add(frame(300, script('hidden', 90)));
    data.running = false;
    data.since = 0;
    add({ startTime: 400, duration: 90, get scripts() { assert.fail('inactive script collection'); } });
    assert.equal(data.frames, 1);
});

test('sampling reuses frame observer, follows chat scenes, pauses and clears with monitoring', async t => {
    const perf = await import('../src/core/performance.js?plugin-sampling');
    const doc = new EventTarget(), bus = new EventEmitter();
    const types = ['CHAT_CHANGED', 'GENERATION_STARTED', 'GENERATION_ENDED', 'USER_MESSAGE_RENDERED'];
    let time = 0, tick, send, pending = [];
    class Observer {
        static supportedEntryTypes = ['long-animation-frame'];
        constructor(fn) { send = e => fn({getEntries: () => [e]}); }
        observe() {}
        disconnect() {}
        takeRecords() { return pending.splice(0); }
    }
    const env = { window: new EventTarget(), document: doc, performance: { now: () => time },
        SillyTavern: { getContext: () => ({ eventSource: bus, eventTypes: Object.fromEntries(types.map(k => [k,k])) }) },
        PerformanceObserver: Observer, setInterval(fn) { tick = fn; } };
    for (const [key, value] of Object.entries(env)) {
        const old = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => old ? Object.defineProperty(globalThis,key,old) : delete globalThis[key]);
    }
    try {
        assert.equal(perf.startPluginSample(), false);
        perf.monitor(true);
        const original = window.setTimeout = () => {};
        const originalEmit = bus.emit;
        assert.equal(perf.startPluginSample(30, true), true);
        assert.notEqual(bus.emit, originalEmit);
        assert.notEqual(window.setTimeout, original);
        assert.equal(perf.startPluginSample(60), false);
        const data = perf.session.pluginSample;
        const emit = key => { bus.emit(key); send(frame(time, script('a', 15))); time += 500; };
        emit('CHAT_CHANGED');
        emit('USER_MESSAGE_RENDERED');
        emit('GENERATION_STARTED');
        bus.emit('GENERATION_ENDED');
        time = 6000;
        doc.dispatchEvent(new Event('keydown'));
        send(frame(time, script('a', 20)));
        time = 10000;
        pending.push(frame(9800, script('a', 25)));
        const stale = send;
        doc.hidden = true;
        doc.dispatchEvent(new Event('visibilitychange'));
        assert.equal(data.elapsed, 10000);
        assert.equal(data.since, null);
        assert.equal(bus.emit, originalEmit);
        assert.equal(window.setTimeout, original);
        time += 90000;
        doc.hidden = false;
        doc.dispatchEvent(new Event('visibilitychange'));
        assert.notEqual(bus.emit, originalEmit);
        assert.notEqual(window.setTimeout, original);
        stale(frame(time, script('stale', 60)));
        time += 20001;
        tick();
        assert.equal(data.elapsed, 30000);
        assert.equal(data.running, false);
        assert.equal(bus.emit, originalEmit);
        assert.equal(window.setTimeout, original);
        assert.equal(data.plugins.size, 1);
        perf.keepFirstSample();
        assert.equal(perf.session.comparison, null, 'startup sample is excluded');
        assert.deepEqual([...data.plugins.get('a').scenes.keys()], ['切换聊天后','聊天操作后','生成期间','交互期间','无近期操作']);
        assert.equal(perf.startPluginSample(60), true);
        assert.equal(bus.emit, originalEmit);
        assert.equal(window.setTimeout, original);
        time += 700;
        perf.stopPluginSample();
        assert.equal(perf.session.pluginSample.elapsed, 700);
        perf.keepFirstSample();
        assert.equal(perf.session.comparison, null, 'short run cannot become baseline');
        perf.startPluginSample(30, true);
        send(frame(time + 300));
        time += 30000;
        tick();
        perf.keepFirstSample();
        const first = perf.session.comparison.first;
        assert.equal(first.severe, 1);
        assert.equal(perf.startPluginSample(30, false), false);
        assert.equal(perf.startPluginSample(60, true), false);
        assert.equal(perf.startPluginSample(30, true), true);
        time += 30000;
        tick();
        assert.equal(perf.session.pluginSample.against, first);
        assert.equal(perf.session.comparison.first, first);
        perf.endComparison();
        assert.equal(perf.session.comparison, null);
        assert.equal(perf.session.pluginSample.against, null);
        perf.clearPluginSample();
        assert.equal(perf.session.pluginSample, null);
        perf.startPluginSample(30, true);
        perf.monitor(false);
        assert.equal(bus.emit, originalEmit);
        assert.equal(window.setTimeout, original);
        assert.equal(perf.session.pluginSample, null);
        Observer.supportedEntryTypes = ['longtask'];
        perf.monitor(true);
        assert.equal(perf.startPluginSample(), false);
    } finally { perf.monitor(false); }
});
