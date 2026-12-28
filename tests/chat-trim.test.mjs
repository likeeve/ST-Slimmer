import test from 'node:test';
import assert from 'node:assert/strict';
import {
    discoverNonNativeExtraBloat, planChatMessagesTrim,
} from '../src/modules/chat-slimmer.js';

function message() {
    return {
        is_user: false, mes: '<think>draft</think>answer', cache: 1,
        extra: { cache: 2, model: 'test' },
        swipes: ['alternative', '<think>draft</think>answer'], swipe_id: 1,
        swipe_info: [{ extra: { cache: 3 } }, { extra: { cache: 4, model: 'test' } }],
    };
}

const scan = msg => discoverNonNativeExtraBloat([msg], { includeSmall: true });
const plan = (msg, options = {}) => planChatMessagesTrim([msg], { trimOptions: options });

test('small fields are counted once per floor', () => {
    assert.deepEqual(scan(message()).map(r => [r.id, r.floors]), [['extra:cache', 1], ['top:cache', 1]]);
});

test('same key in separate scopes, native fields, recent floors and inactive variants stay intact', () => {
    const msg = message();
    const before = structuredClone(msg);
    const opts = { trimAiText: false, dynamicExtraTargets: ['extra:cache', 'top:mes', 'extra:model'] };
    const result = planChatMessagesTrim([msg, message(), { mes: 'other' }, message()], {
        trimOptions: opts, protectRecentFloors: 1,
    });
    assert.deepEqual(result.edits.map(e => e.floor), [0, 1]);
    const next = result.edits[0].nextMsg;
    assert.equal(next.cache, 1);
    assert.equal(next.mes, msg.mes);
    assert.deepEqual(next.extra, { model: 'test' });
    assert.deepEqual(next.swipe_info, [{ extra: { cache: 3 } }, { extra: { model: 'test' } }]);
    assert.deepEqual(msg, before);
    const synced = plan(msg, { ...opts, swipesMode: 'sync' }).edits[0].nextMsg;
    assert.deepEqual(synced.swipe_info[0].extra, {});
});

test('only a verified active version can replace the version list', () => {
    const opts = { swipesMode: 'delete' };
    for (const patch of [{ swipe_id: undefined }, { swipe_id: -1 }, { swipe_id: 0 },
        { swipe_id: 2 }, { swipe_info: [{}] }, { swipe_info: null }, { mes: 'edited' }]) {
        const result = plan({ ...message(), ...patch }, opts);
        assert.equal(result.changedFloors, 0);
        assert.ok(result.skippedReport.length);
    }
    const next = plan(message(), opts).edits[0].nextMsg;
    assert.deepEqual(next.swipes, ['answer']);
    assert.equal(next.swipe_id, 0);
    assert.deepEqual(next.swipe_info, [message().swipe_info[1]]);
});

test('protected state cannot be selected and prevents deleting alternate versions', () => {
    const key = 'TavernDB_ACU_NativeSwipeState';
    const msg = { ...message(), [key]: 'x'.repeat(2000) };
    assert.ok(!scan(msg).some(item => item.key === key));
    const result = plan(msg, { swipesMode: 'delete', trimAiText: false,
        dynamicExtraTargets: ['top:' + key, 'extra:cache'] });
    const next = result.edits[0].nextMsg;
    assert.equal(next[key], msg[key]);
    assert.deepEqual(next.swipes, msg.swipes);
    assert.deepEqual(next.swipe_info[0], msg.swipe_info[0]);
});

test('variant display overrides prevent text desynchronization', () => {
    const msg = message();
    msg.swipe_info[1].extra.display_text = 'custom';
    assert.equal(plan(msg).changedFloors, 0);
});

test('signature can be selected independently of reasoning', () => {
    const msg = { mes: 'ok', extra: { reasoning: 'keep', reasoning_signature: 'sig' } };
    const result = plan(msg, { stripReasoningExtra: false, dynamicExtraTargets: ['extra:reasoning_signature'] });
    assert.deepEqual(result.edits[0].nextMsg.extra, { reasoning: 'keep' });
});
