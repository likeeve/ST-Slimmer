import test from 'node:test';
import assert from 'node:assert/strict';
import { createReview, reviewedPlan, setReviewed, createReviewList, createArchiveChoices } from '../src/core/trim-review.js';
import { planChatMessagesTrim, extractUserInput, trimSavedChatFile, renderTrimRuleConfigurator, createTrimInspector } from '../src/modules/chat-slimmer.js';

const user = mes => ({ mes, is_user: true, extra: { reasoning: 'note' } });
const ai = mes => ({ mes, is_user: false, extra: { reasoning: 'note' } });
const db = text => '以下是用户的本轮输入：\n<本轮用户输入>\n' + text + '\n</本轮用户输入>\n以下输入的代码为既定事实记忆的对应索引编码：123';
const extract = { trimUserText: true, userMode: 'extract' };
const large = ai('<think>' + 'x'.repeat(100) + '</think>ok');

test('数据库提取默认关闭，长召回不触发 AI 大幅删减，保留输入排版与备注', () => {
    const input = 'first\n\n\nlast';
    const msg = user(db(input) + 'x'.repeat(500));
    assert.equal(planChatMessagesTrim([msg]).changedFloors, 0);
    const plan = reviewedPlan(planChatMessagesTrim([msg], { trimOptions: extract }));
    assert.deepEqual(plan.edits[0].nextMsg, user(input));
    assert.equal(extractUserInput(db(input), { userUnwrap: false }).text, '<本轮用户输入>\n' + input + '\n</本轮用户输入>');
    assert.equal(extractUserInput('x[a]text[/a]y', { userStart: '[a]', userEnd: '[/a]', userOnly: false }).text, 'xtexty');
});

test('未命中、示例、空白、重复、嵌套和未知前后文均保护整楼', () => {
    const pair = '<本轮用户输入>input</本轮用户输入>';
    for (const mes of ['plain', '示例' + pair, pair + '还有补充', pair + pair, db(pair), db('  '),
        '<本轮用户输入>broken', '`' + pair + '`', '<!--' + pair + '-->']) {
        const plan = planChatMessagesTrim([{ ...user(mes), cache: true }], {
            trimOptions: { ...extract, dynamicExtraTargets: ['top:cache'] },
        });
        assert.equal(plan.edits.length, 0, mes);
        assert.equal(plan.skippedReport.length, 1);
    }
});

test('AI 与 User 自定义规则、注释和版本同步独立', () => {
    const mes = '<a>1</a><b>2</b>ok<!--note-->';
    const msg = { ...user(mes), swipes: [mes, mes], swipe_id: 1 };
    const remove = name => ({ enabled: true, start: '<' + name + '>', end: '</' + name + '>', mode: 'remove' });
    const plan = planChatMessagesTrim([ai(mes), msg], {
        tagRules: [remove('a')],
        trimOptions: { trimUserText: true, userRules: [remove('b')], swipesMode: 'sync' },
    });
    assert.equal(plan.edits[0].afterMes, '<b>2</b>ok');
    const expected = '<a>1</a>ok<!--note-->';
    assert.equal(plan.edits[1].afterMes, expected);
    assert.deepEqual(plan.edits[1].nextMsg.swipes, [expected, expected]);
});

test('重新预览保留排除项，大幅删减需逐档确认，正文有变化时失效', () => {
    const review = createReview();
    const plan = planChatMessagesTrim([large, ai('ordinary')]);
    assert.equal(reviewedPlan(plan).changedFloors, 1);
    setReviewed(review, plan.edits[0], true);
    setReviewed(review, plan.edits[1], false);
    const selected = reviewedPlan(plan, review);
    assert.deepEqual(selected.edits, [plan.edits[0]]);
    assert.equal(selected.savedBytes, plan.edits[0].deltaBytes);
    assert.deepEqual(reviewedPlan(plan, createReview()).edits, [plan.edits[1]]);
    const changed = planChatMessagesTrim([ai(large.mes + '!'), ai('ordinary')]);
    assert.equal(reviewedPlan(changed, review).changedFloors, 0);
});

test('模拟后台重新读取存档，排除项连同版本和隐藏字段原样保存，全部保留时不写入', async t => {
    const msg = { ...ai('text'), swipes: ['other', 'text'], swipe_id: 1, record: 42 };
    const messages = [msg, large, ai('<think>abc</think>ok')];
    const header = { chat_metadata: { test: true } };
    const opts = { trimOptions: { swipesMode: 'delete', dynamicExtraTargets: ['top:record'] } };
    const review = createReview();
    const plan = planChatMessagesTrim(messages, opts);
    setReviewed(review, plan.edits[0], false);
    const writes = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url.endsWith('/get')) return Response.json([header, ...messages]);
        assert.ok(url.endsWith('/save'));
        writes.push(JSON.parse(options.body).chat);
        return Response.json({ ok: true });
    });
    for (const isGroup of [false, true]) {
        const result = await trimSavedChatFile({ chatId: 'demo', isGroup }, opts, review);
        assert.equal(result.changedFloors, 1);
        assert.equal(result.heldFloors, 2);
        assert.deepEqual(writes.at(-1).slice(0, 3), [header, msg, large]);
        assert.equal(writes.at(-1)[3].mes, 'ok');
    }
    setReviewed(review, plan.edits[2], false);
    await trimSavedChatFile({ chatId: 'demo' }, opts, review);
    assert.equal(writes.length, 2);
});

class Element {
    children = [];
    style = {};
    classList = { toggle() {}, add() {} };
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.append(node); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute() {}
    addEventListener() {}
    all() { return [this, ...this.children.flatMap(child => child.all?.() || [])]; }
}

test('单楼勾选不遍历其余页，累计字节与最终计划一致', t => {
    globalThis.document = { createElement: () => new Element() };
    t.after(() => { delete globalThis.document; });
    let summary;
    const list = createReviewList({ onSelection: value => { summary = value; } });
    const review = createReview();
    const plan = planChatMessagesTrim(Array.from({ length: 100 }, () => ai('ok')));
    let reads = 0;
    plan.edits[99] = new Proxy(plan.edits[99], { get(obj, key) { reads++; return obj[key]; } });
    list.update(plan, review);
    reads = 0;
    list.select(plan.edits[1], false);
    list.select(plan.edits[1], false);
    assert.equal(reads, 0);
    assert.equal(summary.changedFloors, 99);
    assert.equal(summary.savedBytes, reviewedPlan(plan, review).savedBytes);
    list.update(null, null);
    assert.equal(list.el.children.length, 0);
});

test('审阅控件每页 10 楼，跨页与异常筛选、批量存档勾选、预览单楼选择', t => {
    globalThis.document = { createElement: () => new Element(), createTextNode: text => text };
    t.after(() => { delete globalThis.document; });
    let selected;
    const onSelection = plan => { selected = plan; };
    const list = createReviewList({ onSelection });
    const messages = [...Array.from({ length: 11 }, () => ai('ok')), large];
    const plan = planChatMessagesTrim(messages);
    list.update(plan, createReview());
    const rows = () => list.el.all().filter(node => node.className === 'sts-review-row');
    const click = label => list.el.all().find(node => node.textContent === label).onclick();
    assert.equal(rows().length, 10);
    click('下一页');
    assert.equal(rows().length, 2);
    click('仅看异常 (1)');
    assert.equal(rows().length, 1);
    click('全选');
    assert.equal(selected.changedFloors, 12);
    click('显示全部');
    click('全不选');
    assert.equal(selected.changedFloors, 0);
    const omitted = new Set();
    const archives = createArchiveChoices([{ uid: 'a' }, { uid: 'b' }], omitted, () => {});
    const check = archives.all().find(node => node.type === 'checkbox');
    check.checked = false;
    check.onchange();
    assert.deepEqual([...omitted], ['a']);
    const inspector = createTrimInspector({ onSelection });
    inspector.update({ plan, messages });
    const pick = inspector.el.all().find(node => node.type === 'checkbox');
    assert.equal(pick.checked, false);
    pick.checked = true;
    pick.onchange();
    assert.equal(selected.changedFloors, 12);
    const root = new Element();
    renderTrimRuleConfigurator(root, { trimOptions: { ...extract }, tagRules: [] });
    assert.equal(root.all().find(node => node.className === 'sts-user-rules').hidden, false);
});
