import test from 'node:test';
import assert from 'node:assert/strict';
import { createPurposePicker, createRangeCard, createTrimRange, trimRangeOptions } from '../src/core/trim-range.js';
import { planChatMessagesTrim } from '../src/modules/chat-slimmer.js';

function preview(range, length) {
    const messages = Array.from({ length }, () => ({
        is_user: false, mes: '<think>draft</think>text', extra: { reasoning: 'keep on protected floors' },
        swipes: ['old', '<think>draft</think>text'], swipe_id: 1,
    }));
    const plan = planChatMessagesTrim(messages, {
        ...trimRangeOptions(range), clampCustomRange: true, trimOptions: { swipesMode: 'delete' },
    });
    return plan.edits.map(edit => edit.floor);
}

test('继续游玩按每份存档的实际长度保护，短档和刚好达到阈值的档都不修改', () => {
    const batch = createTrimRange(true, 'continue');
    assert.deepEqual(preview(batch, 20), []);
    assert.deepEqual(preview(batch, 50), []);
    assert.deepEqual(preview(batch, 52), [0, 1]);
    assert.deepEqual(preview(createTrimRange(false, 'continue'), 101), [0]);
});

test('指定单楼和多个区间都不能绕开保护，封存可重新开启保护', () => {
    const range = createTrimRange(true, 'archive');
    range.scope = 'custom';
    range.rangeText = '1, 3-100, 55';
    assert.equal(preview(range, 56).length, 54);
    range.protect = true;
    assert.deepEqual(preview(range, 56), [1, 3, 4, 5]);
    range.rangeText = '6';
    assert.deepEqual(preview(range, 56), []);
    range.count = 49;
    assert.deepEqual(preview(range, 56), [6]);
});

class Element {
    children = [];
    style = {};
    validity = { valid: true };
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.append(node); }
    setAttribute() {}
    addEventListener() {}
    find(type) {
        if (this.type === type) return this;
        for (const child of this.children) {
            const hit = child.find?.(type);
            if (hit) return hit;
        }
    }
}

test('必须先确认用途，单选楼层仍受保护，关闭保护仅影响本次操作', t => {
    const original = globalThis.document;
    globalThis.document = { createElement: () => new Element() };
    t.after(() => { globalThis.document = original; });
    let range;
    const picker = createPurposePicker({ onNext: value => { range = value; } });
    assert.equal(range, undefined);
    picker.next.onclick();
    assert.equal(trimRangeOptions(range).protectRecentFloors, 100);
    let edits;
    const card = createRangeCard(range, { floors: 105, onChange: () => { edits = preview(range, 105); } });
    card.selectFloor(100);
    assert.deepEqual(edits, []);
    const check = card.el.find('checkbox');
    check.checked = false;
    check.onchange();
    assert.deepEqual(edits, [100]);
    check.checked = true;
    check.onchange();
    const input = card.el.find('number');
    input.value = '4';
    input.oninput();
    assert.deepEqual(edits, [100]);
    picker.next.onclick();
    assert.equal(trimRangeOptions(range).protectRecentFloors, 100);
    const archive = createPurposePicker({ batch: true, count: 3, initial: 'archive', onNext: value => { range = value; } });
    archive.next.onclick();
    assert.equal(trimRangeOptions(range).protectRecentFloors, 0);
});
