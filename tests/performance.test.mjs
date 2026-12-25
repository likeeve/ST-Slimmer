import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { addInterval, newSession, session, series, loadStats, monitor, errorGroup, markAppReady } from '../src/core/performance.js';
import { syncOrb } from '../src/modules/perf-view.js';
import { getSettings } from '../src/core/settings.js';
import { configuration, runtimeSections, scripts, extensions } from '../src/modules/perf-report.js';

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
        assert.equal(task(800, 11000), 0);
        assert.equal(task(800), 2);
        assert.equal(task(250, 11000), 0);
        assert.equal(task(250), 0);
        assert.equal(task(250), 1);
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
        time += 10000;
        doc.hidden = false;
        doc.dispatchEvent(new Event('visibilitychange'));
        time += 1000;
        tick();
        assert.equal(series(6)[0],null);
        for (let i=1;i<=125;i++) win.dispatchEvent(Object.assign(new Event('error'),{lineno:i,message:'secret'}));
        win.dispatchEvent(Object.assign(new Event('error'),{lineno:125}));
        assert.equal(session.errors.size,20);
        assert.equal([...session.errors.values()].at(-1).count,2);
        assert.equal(session.events.length,100);
        assert.doesNotMatch(JSON.stringify(runtimeSections()),/secret/);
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
