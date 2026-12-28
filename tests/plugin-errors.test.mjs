import test from 'node:test';
import assert from 'node:assert/strict';
import { describeError, errorPanelData, errorGuidance, errorLabel, errorPrompt, errorReport, errorRows, trackError } from '../src/core/plugin-errors.js';

const base = 'https://local.test/scripts/extensions/third-party/';

test('image guidance separates counts from causes and explains nearby timing in seconds', () => {
    const errors = new Map();
    const image = describeError({ target: { tagName: 'IMG', src: 'https://local.test/PRIVATE.png',
        closest: selector => selector === '#chat .avatar' } });
    for (let i = 0; i < 96; i++) trackError(errors, image, i * 2150, '前台运行期间');
    const time = 95 * 2150;
    const events = [{ at: time - 2010, duration: 173 }, { at: time + 2001, duration: 900 }];
    const { cards: [card], report, expires } = errorPanelData({ errors, events }, new Map(), true, time);
    assert.equal(report, errorReport(errorRows({ errors, events }, time)).join('\n\n'));
    assert.ok(expires > time);
    assert.match(errorPanelData({ errors, events }, new Map(), false, expires).cards[0].times, /最近 1 分钟 27 次/);
    assert.match(card.title, /图片加载失败.*96 次/);
    assert.match(card.times, /最近 1 分钟 28 次/);
    assert.match(card.tip, /聊天头像/);
    assert.match(card.finding, /重复计数.*不会自动重试.*暂时看不出/);
    assert.match(card.nearby, /0\.17 秒.*不一定有关/);
    assert.doesNotMatch(JSON.stringify(card), /PRIVATE|https:|调用栈|173 ms/);
});

test('the beginner card uses a friendly plugin name while feedback keeps the technical location', () => {
    const data = { errors: new Map(), events: [] };
    trackError(data.errors, describeError({ filename: base + 'demo/main.js', lineno: 12,
        error: { name: 'TypeError' } }), 1000, '前台运行期间');
    const { cards: [card], report } = errorPanelData(data, new Map([['demo', '示例插件']]), false, 2000);
    assert.equal(report, '');
    assert.match(card.title, /页面脚本出错/);
    assert.match(card.finding, /示例插件.*不能断定/);
    assert.match(card.tip, /粘贴给 AI/);
    const prompt = errorPrompt(errorRows(data, 2000));
    assert.match(prompt, /新手.*聊天卡顿/);
    assert.ok(prompt.includes('demo/main.js'));
    assert.doesNotMatch(prompt + card.tip, /开发者/);
    assert.equal(errorPrompt([]), '');
    assert.equal(card.nearby, '');
    assert.doesNotMatch(JSON.stringify(card), /TypeError|main.js/);
    assert.match(errorReport(errorRows(data, 2000)).join(' '), /TypeError.*demo\/main.js 第 12 行/);
    assert.match(errorGuidance(), /聊天卡顿检测/);
});

test('a burst of repeated image failures retains only per-second counts', () => {
    const errors = new Map();
    const image = describeError({ target: { tagName: 'IMG', src: 'https://local.test/PRIVATE.png' } });
    for (let i = 0; i < 10000; i++) trackError(errors, image, i, '前台运行期间');
    assert.equal(errors.size, 1);
    const [group] = errors.values();
    assert.equal(group.count, 10000);
    assert.equal(group.recent.size, 10);
    trackError(errors, image, 65000, '前台运行期间');
    assert.equal(group.recent.size, 5);
    assert.equal(group.count, 10001);
    assert.match(errorRows({ errors, events: [] }, 65000)[0].lines[0], /近 60 秒 4001 次/);
});
const path = base + '%E6%B5%8B%E8%AF%95/src/index.js?token=PRIVATE';
const trace = 'TypeError: PRIVATE\n    at run (' + path + ':12:7)\n    at ' + base + 'other/store.js:4:5';

test('script location wins, and stack callers stay separate from the failing plugin', () => {
    const info = describeError({ filename: path, lineno: 12, colno: 7, error: { name: 'TypeError', stack: trace } });
    assert.equal(errorLabel(info), 'TypeError · 测试/src/index.js 第 12 行 7 列');
    assert.deepEqual(info.related, ['other']);
    const core = describeError({ filename: 'https://local.test/script.js', error: { stack: trace } });
    assert.equal(core.plugin, undefined);
    assert.deepEqual(core.related, ['测试', 'other']);
    assert.doesNotMatch(JSON.stringify([info, core]), /PRIVATE|token|local\.test/);
});

test('unhandled Promise looks at the first frame only, including Firefox syntax', () => {
    const reject = stack => describeError({ type: 'unhandledrejection', reason: { name: 'TypeError', stack } });
    for (const stack of [trace, 'run@' + path + ':12:7']) {
        const info = reject(stack);
        assert.equal(info.plugin, '测试');
        assert.equal(info.line, 12);
        assert.match(info.kind, /Promise/);
    }
    for (const stack of ['at https://local.test/script.js:1:3\n' + trace, 'at <anonymous>\n' + trace]) {
        assert.equal(reject(stack).plugin, undefined);
        assert.deepEqual(reject(stack).related, ['测试', 'other']);
    }
    assert.equal(reject('Error: ' + path + ':1:1').plugin, undefined);
    assert.doesNotThrow(() => describeError({ reason: { get stack() { throw Error(); } } }));
});

test('resource attribution accepts only local plugin paths and hides media filenames', t => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://local.test/') });
    t.after(() => prev ? Object.defineProperty(globalThis, 'location', prev) : delete globalThis.location);
    const image = describeError({ target: { tagName: 'IMG', currentSrc: base + 'alpha/PRIVATE.png' } });
    assert.equal(image.plugin, 'alpha');
    assert.equal(image.file, undefined);
    const avatar = describeError({ target: { tagName: 'IMG', currentSrc: 'https://local.test/PRIVATE.png',
        closest: selector => selector === '#chat .avatar' } });
    assert.equal(errorLabel(avatar), '图片加载失败 · 聊天头像');
    assert.doesNotMatch(JSON.stringify(avatar), /PRIVATE/);
    assert.equal(describeError({ target: { tagName: 'LINK', href: base + 'beta/style.css?v=1' } }).file, 'style.css');
    assert.equal(describeError({ target: { tagName: 'SCRIPT', src: path } }).plugin, '测试');
    for (const filename of [path.replace('local.test', 'other.test'), base + '%0Asecret/a.js', 'https://local.test/?next=' + path]) {
        assert.equal(describeError({ filename }).plugin, undefined);
    }
});

test('bounded frequency, newest context and nearby performance observations are safe to share', () => {
    const errors = new Map();
    const info = describeError({ filename: path, error: { name: 'Error', stack: trace } });
    for (let i = 0; i < 500; i++) trackError(errors, info, i * 1000, '生成期间', { at: i * 1000 - 100, label: '开始生成' });
    assert.equal(errors.size, 1);
    assert.equal([...errors.values()][0].recent.size, 60);
    const data = { errors, events: [{ at: 498900, duration: 300 }, { at: 100, duration: 999 }] };
    const report = errorReport(errorRows(data, 499000)).join('\n');
    for (const part of ['× 500', '近 60 秒 60 次', '生成期间', '开始生成', '300 ms', 'other']) assert.ok(report.includes(part));
    assert.doesNotMatch(report, /999 ms|PRIVATE|token|https:/);
    assert.match(errorRows(data, 560000)[0].lines[0], /近 60 秒 0 次/);
});
