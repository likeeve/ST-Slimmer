import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { acknowledgePerformance, addInterval, newSession, session, series, loadStats, monitor, errorGroup, markAppReady } from '../src/core/performance.js';
import { mountPerformance, syncOrb } from '../src/modules/perf-view.js';
import { getSettings } from '../src/core/settings.js';
import { environment, incidentLines, configuration, runtimeSections, scripts, extensions } from '../src/modules/perf-report.js';

test('long tasks span real seconds and preserve missing intervals', () => {
    const data = newSession();
    addInterval(data, 960, 1210, true);
    addInterval(data, 960, 2050, false);
    assert.deepEqual([...data.points.values()], [40,210,0]);
    addInterval(data, 10000, 11000, false);
    assert.equal(data.points.has(6), false);
    addInterval(data, 11000, 999000, false);
    assert.equal(data.points.size, 180);
});

test('grouping reports only known error fields', () => {
    const event = { filename: 'https://host/scripts/extensions/third-party/test-plugin/x.js?secret',
        error: new TypeError('private message'), lineno: 42 };
    assert.equal(errorGroup(event), 'TypeError · test-plugin 第 42 行');
    assert.equal(errorGroup({type:'unhandledrejection', reason: 'private'}), '未处理的异步异常');
});

test('snapshots expose counts, scope switches and selected fields', () => {
    const ctx = { powerUserSettings: { custom_css: '/* secret */ .secret{backdrop-filter:blur(3px);animation: a 1s infinite}' },
        extensionSettings: { disabledExtensions: ['third-party/example'], tavern_helper:{script:{enabled:{global:true}}} } };
    const config = configuration(ctx, 'SillyTavern 1.2.3 secret').join(' ');
    assert.match(config, /模糊声明 1，无限动画声明 1/);
    assert.doesNotMatch(config, /secret/);
    const helper = { getScriptTrees: () => [
        {type:'folder', enabled:false, scripts:[{enabled:true}]},
        {type:'folder', enabled:true, scripts:[{enabled:true},{enabled:false}]},
        {type:'script', enabled:true, name:'secret'},
    ] };
    assert.equal(scripts(ctx, helper)[0], '全局开关 开，条目及文件夹已开启 2 项');
    assert.deepEqual(extensions(ctx,{extensionNames:['regex','third-party/example','third-party/noversion'],getExtensionManifest:n=>n.endsWith('example')?({version:'1.0'}):{}}), ['example 1.0 · 停用', 'noversion · 启用']);
    assert.doesNotThrow(() => configuration(null, ''));
});

test('lifecycle, generation, visibility, bounded errors, teardown and restart', t => {
    const bus = new EventEmitter();
    const eventTypes = Object.fromEntries(['APP_READY','GENERATION_STARTED','STREAM_TOKEN_RECEIVED','GENERATION_ENDED','CHAT_CHANGED'].map(k=>[k,k]));
    bus.on('APP_READY', markAppReady);
    let time = 200, observe, tick;
    const doc = new EventTarget();
    const win = new EventTarget();
    class Observer {
        static supportedEntryTypes = ['longtask'];
        constructor(fn) { observe = (startTime,duration) => fn({getEntries:()=>[{startTime,duration}]}); }
        observe() {}
        disconnect() {}
    }
    const env = { window:win, document:doc, SillyTavern:{getContext:()=>({eventSource:bus,eventTypes})},
        performance:{now:()=>time, timeOrigin:0}, PerformanceObserver:Observer, setInterval: fn => { tick = fn; } };
    for (const [key,value] of Object.entries(env)) {
        const original = Object.getOwnPropertyDescriptor(globalThis,key);
        Object.defineProperty(globalThis,key,{configurable:true,value});
        t.after(()=>original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key]);
    }
    try {
        monitor(true);
        monitor(true);
        assert.equal(bus.listenerCount('CHAT_CHANGED'),1);
        time += 70000;
        observe(time - 900, 900);
        assert.equal(loadStats().state, '等待酒馆就绪');
        assert.match(session.events.at(-1).label, /启动阶段/);
        bus.emit('APP_READY');
        for (let i = 0; i < 7; i++) {
            time += 8000;
            observe(time - 900, 900);
            assert.equal(loadStats().state, '启动观察中');
        }
        time += 4000;
        assert.equal(loadStats().state, '平稳');
        assert.equal(loadStats().count, 0);
        assert.ok(series(10).some(n => n > 0));
        const task = (duration, step = 1000) => {
            time += step;
            observe(time - duration, duration);
            return loadStats().level;
        };
        assert.equal(task(849), 0);
        assert.equal(task(850, 11000), 2);
        assert.equal(loadStats(time + 2999).level, 2);
        assert.equal(loadStats(time + 3000).level, 0);
        assert.equal(task(60, 4000), 0);
        assert.equal(task(1600, 11000), 2);
        assert.equal(task(60, 5000), 0);
        assert.equal(loadStats().total, 1660);
        assert.equal(task(750, 11000), 0);
        assert.equal(task(60, 4000), 0);
        assert.equal(task(60, 4000), 0);
        assert.equal(task(800, 11000), 0);
        assert.equal(task(800), 2);
        assert.equal(task(250, 11000), 0);
        assert.equal(task(250), 0);
        assert.equal(task(250), 1);
        tick();
        assert.match(runtimeSections()['近期运行情况'].join(' '), /最近提醒.*黄标 · 主线程长任务 · 3 次，跨度 2000 ms，超额 600 ms/);
        assert.equal(task(50), 1);
        assert.equal(loadStats().seconds, 3);
        assert.equal(loadStats().total, 800);
        assert.match(runtimeSections()['负荷判定（最近 10 秒）'].join(' '), /超额阻塞时间　600 ms/);
        assert.equal(loadStats(time + 7000).count, 3);
        bus.emit('GENERATION_STARTED','normal',{},true);
        assert.equal(session.generation,null);
        bus.emit('GENERATION_STARTED');
        time += 181000;
        tick();
        assert.equal(loadStats().level,0);
        bus.emit('STREAM_TOKEN_RECEIVED','secret');
        bus.emit('STREAM_TOKEN_RECEIVED','secret');
        observe(time,300);
        time += 500;
        bus.emit('GENERATION_ENDED');
        assert.equal(session.lastGeneration.count,1);
        assert.equal(session.events.filter(e=>e.label === '开始流式接收').length,1);
        assert.equal(loadStats().level,0);
        assert.equal(loadStats().excess,250);
        doc.hidden = true;
        doc.dispatchEvent(new Event('visibilitychange'));
        win.dispatchEvent(new Event('error'));
        assert.equal(session.errors.size, 0);
        time += 10000;
        doc.hidden = false;
        doc.dispatchEvent(new Event('visibilitychange'));
        time += 1000;
        tick();
        assert.equal(series(6)[0],null);
        bus.emit('CHAT_CHANGED');
        time += 250;
        win.dispatchEvent(Object.assign(new Event('unhandledrejection'), {
            reason: { name: 'TypeError', stack: 'TypeError: secret\n    at https://host/scripts/extensions/third-party/example/start.js?secret:20:12' },
        }));
        const diagnostic = runtimeSections()['前端异常与插件来源'].join(' ');
        assert.match(diagnostic, /example\/start.js 第 20 行 12 列/);
        assert.match(diagnostic, /聊天已切换/);
        assert.doesNotMatch(diagnostic, /secret/);
        for (let i=1;i<=125;i++) win.dispatchEvent(Object.assign(new Event('error'),{lineno:i,message:'secret'}));
        win.dispatchEvent(Object.assign(new Event('error'),{lineno:125}));
        assert.equal(session.errors.size,20);
        assert.equal([...session.errors.values()].at(-1).count,2);
        assert.equal(session.events.length,100);
        assert.doesNotMatch(JSON.stringify(runtimeSections()),/secret/);
        doc.hidden = true;
        doc.dispatchEvent(new Event('visibilitychange'));
        time += 30 * 60 * 1000 + 1;
        win.dispatchEvent(Object.assign(new Event('error'), { lineno: 125 }));
        assert.equal([...session.errors.values()].at(-1).count, 2);
        doc.hidden = false;
        doc.dispatchEvent(new Event('visibilitychange'));
        assert.equal(session.errors.size, 0);
        win.dispatchEvent(new Event('error'));
        assert.equal([...session.errors.values()][0].count, 1);
        monitor(false);
        assert.equal(bus.listenerCount('CHAT_CHANGED'),0);
        assert.equal(session.points.size,0);
        assert.equal(session.errors.size,0);
        Observer.supportedEntryTypes = [];
        monitor(true);
        assert.equal(loadStats().state, '平稳');
        time += 1320;
        tick();
        assert.equal(session.events.at(-1).duration,320);
        time += 3000;
        tick();
        assert.equal(loadStats().level, 0);
        assert.match(runtimeSections()['负荷判定（最近 10 秒）'].join(' '), /超额回调延迟估计.*长动画帧　不可用/);
    } finally { monitor(false); }
});

test('observation restarts at 100 ms and ends after ten quiet seconds', async t => {
    const perf = await import('../src/core/performance.js?quiet');
    const doc = new EventTarget();
    let observe;
    class Observer {
        static supportedEntryTypes = ['longtask'];
        constructor(fn) { observe = (startTime,duration) => fn({getEntries:()=>[{startTime,duration}]}); }
        observe() {}
        disconnect() {}
    }
    const env = { window:new EventTarget(), document:doc, PerformanceObserver:Observer, performance:{now:()=>100} };
    for (const [key,value] of Object.entries(env)) {
        const original = Object.getOwnPropertyDescriptor(globalThis,key);
        Object.defineProperty(globalThis,key,{configurable:true,value});
        t.after(()=>original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key]);
    }
    try {
        perf.monitor(true);
        observe(9000,100);
        observe(15000,99);
        assert.equal(perf.loadStats(19099).state, '启动观察中');
        assert.equal(perf.loadStats(19100).state, '平稳');
        observe(19100,850);
        assert.equal(perf.loadStats(19950).level, 2);
    } finally { perf.monitor(false); }
});

test('orb keeps drag offset, relative position, and visible bounds', t => {
    const win = new EventTarget();
    const view = win.visualViewport = Object.assign(new EventTarget(), {width:434, height:834});
    const doc = new EventTarget();
    let orb;
    doc.body = { append(el) { orb = el; } };
    doc.createElement = () => ({
        style:{}, dataset:{}, offsetWidth:34, offsetHeight:34,
        setAttribute(){}, setPointerCapture(){}, remove(){},
        getBoundingClientRect() { return {left:parseFloat(this.style.left), top:parseFloat(this.style.top)}; },
    });
    globalThis.window = win;
    globalThis.document = doc;
    const settings = getSettings();
    t.after(() => {
        settings.showPerfOrb = false;
        syncOrb();
        delete globalThis.window;
        delete globalThis.document;
    });
    settings.showPerfOrb = true;
    syncOrb();
    assert.deepEqual(orb.style, { left:'360px', top:'520px' });
    const pointer = (clientX, clientY) => ({clientX, clientY, isPrimary:true, button:0, pointerId:1, type:'pointerup'});
    orb.onpointerdown(pointer(365,530));
    orb.onpointermove(pointer(105,410));
    orb.onpointerup(pointer(105,410));
    assert.deepEqual(settings.perfOrbPos, { left:0.25, top:0.5 });
    syncOrb();
    assert.deepEqual(orb.style, { left:'100px', top:'400px' });
    view.width = 834;
    view.height = 434;
    view.dispatchEvent(new Event('resize'));
    assert.deepEqual(orb.style, { left:'200px', top:'200px' });
    orb.onpointerdown(pointer(205,210));
    orb.onpointermove(pointer(-10,900));
    assert.deepEqual(orb.style, { left:'0px', top:'400px' });
});

test('host detection uses declared markers and strips revision, branch and unknown text', () => {
    const api = { getContext() {} };
    const ctx = { eventSource: { on() {} }, eventTypes: { APP_READY: 'ready' }, powerUserSettings: {} };
    const mod = { getExtensionManifest: () => ({version: '1.2.6'}) };
    const version = 'SillyTavern 1.20.1 private';
    const report = environment(ctx, version, mod, { SillyTavern: api }).join(' ');
    assert.match(report, /原生特征.*1.20.1.*1.2.6/);
    assert.doesNotMatch(report, /private/);
    assert.match(environment(ctx, version, mod, { Luker: api })[0], /非原生/);
    assert.match(environment(null, version, null, {})[0], /无法确认/);
    assert.match(environment(ctx, 'TauriTavern', null, {})[0], /非原生/);
});

test('incident evidence merges overlapping signals and limits nearby context', () => {
    const rows = incidentLines([
        { at: 5000, duration: 900, label: '交互响应' },
        { at: 5010, duration: 870, label: '页面长任务' },
    ], [{ at: 5890, label: '历史消息已插入' }, { at: 20000, label: '较晚操作' }],
    [{ at: 4000, floors: 10, nodes: 200, frames: 1 }, { at: 7000, floors: 20, nodes: 350, frames: 2 }]);
    assert.equal(rows.length, 4);
    assert.match(rows[0], /900 ms.*870 ms/);
    assert.match(rows[1], /历史消息已插入/);
    assert.doesNotMatch(rows.join(' '), /较晚操作|1770/);
    assert.match(rows[2], /10 楼/);
    assert.match(rows[3], /20 楼/);
});

test('independent observers, scene baseline, recovery, acknowledgement and cleanup', async t => {
    const perf = await import('../src/core/performance.js?metrics');
    let time = 0, tick;
    const handlers = new Map();
    class Observer {
        static supportedEntryTypes = ['longtask','long-animation-frame','event'];
        constructor(fn) { this.fn = fn; }
        observe({type}) {
            this.type = type;
            handlers.set(type, (...entries) => this.fn({ getEntries: () => entries }));
        }
        disconnect() { handlers.delete(this.type); }
    }
    const doc = new EventTarget();
    const env = { window: new EventTarget(), document: doc, performance: { now: () => time },
        PerformanceObserver: Observer, setInterval(fn) { tick = fn; } };
    for (const [key, value] of Object.entries(env)) {
        const original = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
    }
    try {
        perf.monitor(true);
        assert.equal(handlers.size, 3);
        const task = handlers.get('longtask');
        for (time = 1000; time <= 55000; time += 1000) {
            task({startTime: time - 80, duration: 80});
            tick();
        }
        assert.equal(perf.loadStats().reference, 80);
        perf.session.generation = { start: time, stream: Infinity };
        assert.equal(perf.loadStats().reference, null);
        perf.session.generation = null;
        // Approximate the phone report. Its timestamps have only second precision.
        const origin = time;
        for (const [offset, duration] of [[100,300], [450,130], [650,159], [1040,109],
            [3100,377], [3570,100], [6010,151], [9020,226], [10060,109]]) {
            const startTime = origin + offset;
            time = startTime + duration;
            handlers.get('long-animation-frame')({ startTime, duration });
            assert.equal(perf.loadStats().level, 0, 'separate mobile UI bursts should not turn yellow');
            tick();
        }
        assert.equal(perf.session.unreadAt, null);
        assert.equal(perf.session.frames.length, 9);
        time += 11000;
        for (let id = 1; id <= 4; id++) {
            time += 2400;
            task({ startTime: time - 320, duration: 320 });
            handlers.get('event')({ startTime: time - 432, duration: 432, interactionId: 100 + id });
            assert.equal(perf.loadStats().level, 0);
        }
        assert.equal(perf.loadStats().excess, 1080);
        time += 11000;
        for (let i = 0; i < 3; i++) {
            time += 1000;
            task({ startTime: time - 250, duration: 250 });
        }
        assert.equal(perf.loadStats().level, 0);
        const interaction = handlers.get('event');
        for (const duration of [320, 304, 416]) {
            interaction({ startTime: time - duration, duration, interactionId: 123, target: 'secret' });
        }
        assert.equal(perf.loadStats().interactions.length, 1);
        assert.equal(perf.loadStats().interactions[0].duration, 416);
        assert.doesNotMatch(JSON.stringify(perf.session.events), /secret/);
        assert.equal(perf.loadStats().level, 0);
        for (let id = 1; id <= 5; id++) interaction({ startTime: time - 400, duration: 400, interactionId: id });
        assert.equal(perf.loadStats().level, 0);
        handlers.get('long-animation-frame')({ startTime: time - 920, duration: 920 });
        tick();
        assert.equal(perf.loadStats().cause, '长动画帧');
        assert.match(perf.session.events.at(-1).label, /橙标 · 长动画帧 · 单次 920 ms/);
        assert.equal(perf.session.unreadAt, time);
        perf.acknowledgePerformance();
        time += 1000;
        tick();
        assert.equal(perf.session.unreadAt, null);
        doc.hidden = true;
        doc.dispatchEvent(new Event('visibilitychange'));
        assert.equal(handlers.size, 0);
        doc.hidden = false;
        doc.dispatchEvent(new Event('visibilitychange'));
        interaction({ startTime: time, duration: 1000, interactionId: 888 });
        assert.equal(perf.loadStats(time + 1000).level, 0);
        assert.equal(perf.session.interactions.length, 0);
    } finally { perf.monitor(false); }
    assert.equal(handlers.size, 0);
    assert.equal(perf.session.baselines.size, 0);
});

test('overview refresh preserves text nodes and skips unchanged DOM writes', t => {
    let writes = 0;
    const elements = new Map();
    class Field {
        attrs = new Map();
        firstChild = null;
        get textContent() { return this.firstChild?.data ?? ''; }
        set textContent(value) {
            writes++;
            this.firstChild = { nodeType: 3, get data() { return value; }, set data(next) { writes++; value = next; } };
        }
        getAttribute(key) { return this.attrs.get(key) ?? null; }
        setAttribute(key, value) { writes++; this.attrs.set(key, String(value)); }
        get hidden() { return this.attrs.has('hidden'); }
        set hidden(flag) { writes++; if (flag) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
        querySelector(sel) {
            if (!elements.has(sel)) elements.set(sel, new Field());
            return elements.get(sel);
        }
    }
    const original = globalThis.document;
    globalThis.document = Object.assign(new EventTarget(), { createElement: () => new Field(), getElementById: () => null });
    t.after(() => {
        if (original === undefined) delete globalThis.document;
        else globalThis.document = original;
        session.acknowledgedAt = -Infinity;
    });
    const detach = mountPerformance({ append() {} });
    t.after(detach);
    const note = elements.get('.sts-perf-note');
    const node = note.firstChild;
    writes = 0;
    acknowledgePerformance();
    assert.equal(writes, 0);
    node.data = '旧状态';
    writes = 0;
    acknowledgePerformance();
    assert.equal(writes, 1);
    assert.equal(note.firstChild, node);
    assert.equal(node.data, '监测已关闭');

    const win = globalThis.window;
    globalThis.window = new EventTarget();
    try {
        monitor(true);
        session.snapshot = { floors: 25, nodes: 1234567, frames: 1 };
        const locale = t.mock.method(Number.prototype, 'toLocaleString');
        acknowledgePerformance();
        assert.match(elements.get('.sts-perf-stats').textContent, /1,234,567 个节点/);
        assert.equal(locale.mock.callCount(), 0);
    } finally {
        monitor(false);
        if (win === undefined) delete globalThis.window;
        else globalThis.window = win;
    }
});
