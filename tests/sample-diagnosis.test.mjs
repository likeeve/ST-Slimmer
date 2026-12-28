import test from 'node:test';
import assert from 'node:assert/strict';
import { newPluginSample, collectPluginFrame, sampleDiagnosis, sampleReport } from '../src/core/plugin-sampling.js';
import { startCallbackTrace } from '../src/core/callback-trace.js';

function sample(scripts = [], render = {}) {
    const data = newPluginSample(30, 0, true);
    startCallbackTrace(data, {}).stop();
    if (scripts.length || Object.keys(render).length) collectPluginFrame(data, {
        duration: 120, startTime: 500, ...render,
        scripts: scripts.map(([plugin, duration, extra]) => ({
            sourceURL: 'https://local.test/scripts/extensions/third-party/' + plugin + '/main.js',
            duration, ...extra,
        })),
    }, () => '');
    Object.assign(data, { running: false, since: null, elapsed: 30000 });
    return data;
}

test('one recommendation for overlapping listener, script and timer evidence, shared with export', () => {
    const data = sample([['demo', 70, { invokerType: 'event-listener', invoker: 'BUTTON.onclick' }]]);
    data.trace.rows.set('demo/动画更新', { plugin: 'demo', kind: '动画更新', peak: 70, ms: 70, count: 1 });
    const diagnosis = sampleDiagnosis(data);
    assert.match(sampleDiagnosis(data, () => '示例插件').title, /示例插件/);
    assert.match(diagnosis.finding, /点击.*70.*动画更新.*重叠/);
    const report = sampleReport(data);
    assert.ok(report.includes(diagnosis.title) && report.includes(diagnosis.finding));
    assert.deepEqual(report.filter(line => line.startsWith('可以这样试')), ['可以这样试　' + diagnosis.tip]);
    assert.doesNotMatch(report.join(' '), /140 毫秒|210 毫秒/);
});

test('close calls do not select a plugin by insertion order, even near threshold', () => {
    const rows = [['alpha', 17], ['beta', 15]];
    const a = sampleDiagnosis(sample(rows));
    assert.deepEqual(a, sampleDiagnosis(sample(rows.reverse())));
    assert.match(a.title, /接近/);
    assert.doesNotMatch(JSON.stringify(a), /alpha|beta/);
});

test('prominent rendering beats a weak script and unrelated sampled tasks', () => {
    const data = sample([['demo', 18]], { styleDuration: 12, layoutDuration: 60 });
    data.trace.rows.set('other', { plugin: 'other', kind: '动画更新', peak: 98, ms: 98, count: 1 });
    const diagnosis = sampleDiagnosis(data);
    assert.match(diagnosis.tip, /消息较少/);
    assert.doesNotMatch(JSON.stringify(diagnosis), /demo|other/);
});

test('when sources are missing recommend opt-in once, then point to timeline', () => {
    const data = sample([], { styleDuration: 0 });
    assert.match(sampleDiagnosis(data).tip, /帮我看看/);
    delete data.trace;
    assert.match(sampleDiagnosis(data).tip, /同时排查插件影响/);
    data.running = true;
    assert.doesNotMatch(sampleReport(data).join(' '), /可以这样试/);
});

test('distinguish an empty run, page tasks and sampled callbacks without any slow frames', () => {
    const data = sample();
    assert.match(sampleDiagnosis(data).title, /没测到/);
    data.tasks.count = 2;
    assert.match(sampleDiagnosis(data).finding, /2 次/);
    data.trace.rows.set('demo', { plugin: 'demo', kind: '重复任务', peak: 58, ms: 58, count: 1 });
    assert.match(sampleDiagnosis(data).finding, /demo.*58.*不能确定/);
    data.trace.rows.set('other', { plugin: 'other', kind: '动画更新', peak: 57, ms: 57, count: 1 });
    assert.match(sampleDiagnosis(data).title, /接近/);
});

test('offer extra checks only when a regular run lacks a clear lead', () => {
    const missing = sample([], {styleDuration:0});
    assert.equal(Boolean(sampleDiagnosis(missing).retryTrace), false);
    delete missing.trace;
    assert.equal(sampleDiagnosis(missing).retryTrace, true);
    const tied = sample([['left',25],['right',24]]);
    delete tied.trace;
    assert.equal(sampleDiagnosis(tied).retryTrace, true);
    const partial = sample([], { layoutDuration:65 });
    delete partial.trace;
    assert.equal(sampleDiagnosis(partial).retryTrace, true);
    for (const data of [sample(), sample([['one',50]]), sample([], {styleDuration:0, layoutDuration:65})]) {
        delete data.trace;
        assert.equal(Boolean(sampleDiagnosis(data).retryTrace), false);
    }
});
