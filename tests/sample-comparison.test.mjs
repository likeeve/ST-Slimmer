import test from 'node:test';
import assert from 'node:assert/strict';
import { newPluginSample, sampleReport } from '../src/core/plugin-sampling.js';
import { comparisonSummary, compareSamples, saveComparison, loadComparison, removeComparison,
    disabledPlugins, switchChanges, markSampleScene, observedScenes } from '../src/core/sample-comparison.js';

const run = (overrides = {}) => Object.assign(newPluginSample(30, 0), {
    running: false, since: null, elapsed: 30000, frames: 12, severe: 3, longestFrame: 180,
    initialDisabled: [], inputPeak: 80, ...overrides,
});
const first = comparisonSummary(run());
const compare = options => compareSamples(first, run(options));

test('equal duration counts, direction, sparse evidence and contradictory latency', () => {
    assert.match(compare({ frames: 6 }).title, /减少/);
    assert.match(compare({ frames: 18 }).title, /增加/);
    assert.match(compare({ frames: 10 }).title, /差别不明显/);
    assert.match(compare({ frames: 6, severe: 4 }).title, /但/);
    assert.match(compare({ frames: 6, inputPeak: 290 }).title, /但/);
    const sparse = run({ frames: 1, severe: 0 });
    assert.match(compareSamples(comparisonSummary(sparse), sparse).title, /难判断/);
    assert.match(compare({ inputPeak: null }).finding, /未取得/);
    assert.match(compare({ inputPeak: 0 }).finding, /未记录到/);
});

test('invalid comparisons do not recommend a plugin', () => {
    for (const options of [{ elapsed: 20000 }, { limit: 60000, elapsed: 60000 },
        { trace: {} }, { switchChanged: true }, { startup: true }]) {
        assert.match(compare(options).title, /不能对比/);
    }
});

test('switch names are normalized, bounded, and changes are distinct from attribution', () => {
    const read = disabledExtensions => disabledPlugins({ extensionSettings: { disabledExtensions } });
    assert.deepEqual(read(['third-party/foo', 'foo', 'bar']), ['bar', 'foo']);
    assert.equal(read(['../PRIVATE']), null);
    assert.equal(disabledPlugins(null), null);
    assert.equal(switchChanges(null, []).count, null);
    assert.match(switchChanges(['bar'], ['foo']).text, /停用.*foo\n已启用.*bar/);
    assert.match(compare({ initialDisabled: ['foo', 'bar'] }).tip, /多个/);
    assert.match(compare({ initialDisabled: ['foo'] }).tip, /恢复/);
    const report = sampleReport(run({ against: first, initialDisabled: ['foo'], frames: 7 })).join('\n');
    assert.match(report, /已停用.*foo/);
    assert.match(report, /12 → 7/);
});

test('only selected summary survives reload, invalid storage and blocked access degrade safely', t => {
    const old = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    t.after(() => old ? Object.defineProperty(globalThis, 'sessionStorage', old) : delete globalThis.sessionStorage);
    let raw;
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
        setItem(_, value) { raw = value; }, getItem() { return raw; }, removeItem() { raw = null; },
    } });
    const data = run({ activity: ['PRIVATE'], chat: ['PRIVATE'], trace: { token: 'PRIVATE' } });
    assert.ok(saveComparison(comparisonSummary(data)));
    assert.doesNotMatch(raw, /PRIVATE/);
    assert.deepEqual(loadComparison(), comparisonSummary(data));
    removeComparison();
    assert.equal(raw, null);
    for (raw of ['{', '{}', 'x'.repeat(33000), JSON.stringify({ ...first, disabled: ['bad/url'] })]) {
        assert.equal(loadComparison(), null);
    }
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error(); } });
    assert.equal(saveComparison(first), false);
    assert.equal(loadComparison(), null);
    assert.doesNotThrow(removeComparison);
});

test('different observed chat actions prevent a misleading improvement claim', () => {
    const a = run();
    markSampleScene(a, 'USER_MESSAGE_RENDERED');
    markSampleScene(a, 'USER_MESSAGE_RENDERED');
    markSampleScene(a, 'GENERATION_STARTED');
    markSampleScene(a, 'PRIVATE');
    assert.equal(observedScenes(a.observed), '发送消息、开始生成');
    const b = run({frames:0,severe:0});
    const result = compareSamples(comparisonSummary(a), b);
    assert.equal(result.differentScenes,true);
    assert.doesNotMatch(result.title,/减少/);
    assert.match(result.finding,/未记录到聊天操作/);
    markSampleScene(b, 'GENERATION_STARTED');
    markSampleScene(b, 'USER_MESSAGE_RENDERED');
    assert.match(compareSamples(comparisonSummary(a),b).title,/减少/);
});
