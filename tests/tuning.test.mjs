import test from 'node:test';
import assert from 'node:assert/strict';
import { commitTuning, readTuning, readUndo, suggestedValue, tuningFields, validValue, validTarget } from '../src/core/tuning.js';
import { versionNote } from '../src/modules/tuning.js';
import { checkRelease, releaseCache } from '../src/core/tavern-version.js';

function fixture(t) {
    const settings = { chat_truncation: 100, streaming_fps: 30, fast_ui_mode: false, smooth_streaming: true };
    const ctx = { powerUserSettings: settings, extensionSettings: {}, saveSettingsDebounced() {}, isGenerating: () => false };
    const controls = {};
    const events = [];
    for (const [key, value] of Object.entries(settings)) {
        const control = controls[key] = new EventTarget();
        const numeric = typeof value === 'number';
        const prop = numeric ? 'valueAsNumber' : 'checked';
        control.type = numeric ? 'range' : 'checkbox';
        control[prop] = value;
        control.addEventListener(key === 'fast_ui_mode' ? 'change' : 'input', e => {
            events.push(e.type);
            settings[key] = control[prop];
        });
    }
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.document = { getElementById: id => controls[id] };
    t.after(() => { delete globalThis.SillyTavern; delete globalThis.document; });
    return { ctx, settings, controls, events };
}

test('recommended modes reduce load, handling zero as unlimited and respecting lighter choices', () => {
    const [messages, fps] = tuningFields;
    assert.deepEqual([0, 1, 2].map(i => suggestedValue(messages, 0, i)), [20, 10, 5]);
    assert.deepEqual([0, 1, 2].map(i => suggestedValue(fps, 60, i)), [20, 15, 10]);
    assert.equal(suggestedValue(messages, 5, 0), 5);
    assert.equal(suggestedValue(fps, 10, 1), 10);
    assert.equal(validValue(fps, 0), false);
    assert.equal(validValue(messages, 1005), false);
    assert.equal(validValue(messages, 13), false);
    assert.equal(validValue(fps, 100), true);
});

test('preview is read-only, native input/change apply and partial undo respects manual edits', t => {
    const { events, settings, controls } = fixture(t);
    assert.equal(readTuning().chat_truncation, 100);
    assert.deepEqual(events, []);
    const changes = {
        chat_truncation: { before: 100, after: 10 },
        fast_ui_mode: { before: false, after: true },
        unrelated: { before: false, after: true },
    };
    assert.equal(commitTuning(changes).count, 2);
    assert.deepEqual(events, ['input', 'change']);
    assert.equal(settings.chat_truncation, 10);
    assert.deepEqual(Object.keys(readUndo()), ['chat_truncation', 'fast_ui_mode']);
    settings.chat_truncation = controls.chat_truncation.valueAsNumber = 15;
    const restored = commitTuning({
        chat_truncation: { before: 10, after: 100 },
        fast_ui_mode: { before: true, after: false },
    }, true);
    assert.equal(restored.count, 1);
    assert.equal(settings.chat_truncation, 15);
    assert.equal(settings.fast_ui_mode, false);
    assert.deepEqual(readUndo(), { chat_truncation: changes.chat_truncation });
});

test('unsupported, stale, disabled and invalid fields are skipped and generation blocks changes', t => {
    const { ctx, controls, events } = fixture(t);
    controls.fast_ui_mode.disabled = true;
    const changes = {
        chat_truncation: { before: 0, after: 5 },
        streaming_fps: { before: 30, after: 7 },
        fast_ui_mode: { before: false, after: true },
        reduced_motion: { before: false, after: true },
    };
    assert.equal(commitTuning(changes).skipped.length, 4);
    assert.deepEqual(events, []);
    ctx.isGenerating = () => true;
    assert.throws(() => commitTuning(changes), /回复结束/);
    assert.deepEqual(readUndo(), {});
});

test('a missing native handler does not create a false success or replace undo', t => {
    const { controls } = fixture(t);
    const first = { smooth_streaming: { before: true, after: false } };
    commitTuning(first);
    controls.streaming_fps.dispatchEvent = () => true;
    assert.equal(commitTuning({ streaming_fps: { before: 30, after: 15 } }).count, 0);
    assert.equal(controls.streaming_fps.valueAsNumber, 30);
    assert.deepEqual(readUndo(), first);
});

test('tuning limits new values to the recommended interval and preserves native originals for undo', t => {
    const { settings, controls, events } = fixture(t);
    const [messages, fps] = tuningFields;
    for (const value of [5, 10, 15, 20, 25, 30]) assert.ok(validTarget(messages, value));
    for (const value of [10, 15, 20, 25, 30]) assert.ok(validTarget(fps, value));
    for (const value of [0, 7, 35, 1000]) assert.ok(!validTarget(messages, value));
    for (const value of [5, 12, 35, 100]) assert.ok(!validTarget(fps, value));
    assert.equal(commitTuning({
        chat_truncation: { before: 100, after: 0 },
        streaming_fps: { before: 30, after: 35 },
    }).count, 0);
    assert.deepEqual(events, []);
    settings.chat_truncation = controls.chat_truncation.valueAsNumber = 0;
    assert.equal(commitTuning({ chat_truncation: { before: 0, after: 5 } }).count, 1);
    assert.equal(commitTuning({ chat_truncation: { before: 5, after: 0 } }, true).count, 1);
    assert.equal(settings.chat_truncation, 0);
});

test('version guidance compares numbers and avoids assumptions about forks', () => {
    assert.match(versionNote("SillyTavern 1.9.0 'release' (abcdef)"), /建议检查更新/);
    assert.match(versionNote('SillyTavern 1.20.1'), /暂未确认/);
    assert.match(versionNote('SillyTavern 1.21.0'), /暂未确认/);
    const cache = { version: '1.21.0', checkedAt: 123 };
    assert.match(versionNote('SillyTavern 1.20.1', cache, true), /有新版本 1.21.0/);
    assert.match(versionNote('SillyTavern 1.21.0', cache, true), /已是最新稳定版/);
    assert.match(versionNote('SillyTavern 1.21.0', cache), /暂未确认/);
    assert.match(versionNote("SillyTavern 1.20.0 'staging' (abcdef)"), /原发布渠道/);
    assert.match(versionNote('Luker 1.0.0'), /原发布渠道/);
});

test('release checks deduplicate, expire after a day and preserve prior results on failure', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        if (calls === 2) throw new Error('offline');
        return Response.json({ tag_name: 'v1.23.0', prerelease: calls === 3 });
    });
    const first = checkRelease();
    assert.equal(checkRelease(), first);
    await first;
    now += 86400000 - 1;
    assert.equal(checkRelease(), null);
    now++;
    await checkRelease();
    assert.equal(calls, 2);
    assert.equal(releaseCache().failed, true);
    assert.match(versionNote('SillyTavern 1.21.0', releaseCache()), /上次检测到新版本 1.23.0/);
    now += 1800000 - 1;
    assert.equal(checkRelease(), null);
    now++;
    await checkRelease();
    assert.equal(releaseCache().failed, true);
    await checkRelease(true);
    assert.equal(calls, 4);
    assert.equal(releaseCache().failed, false);
    assert.equal(releaseCache().fresh, true);
});
