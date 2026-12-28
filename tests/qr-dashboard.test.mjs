import test from 'node:test';
import assert from 'node:assert/strict';
import { initShortcutsAndMicroButtons, refreshQuickInputBarButtons } from '../src/core/shortcuts.js';

class NodeStub {
    children = [];
    dataset = {};
    classList = { add() {}, contains() { return false; } };
    setAttribute() {}
    getAttribute() { return null; }
    hasAttribute() { return false; }
    contains(el) { return this.children.includes(el); }
    closest(selector) { return selector === '[data-sts-quick-command]' ? this : null; }
    get firstElementChild() { return this.children[0]; }
    appendChild(el) { this.children.push(el); el.parentElement = this; }
    replaceChildren(el) { this.children = [el]; }
    querySelector(selector) { return selector === '.qr--button-label' ? this.firstElementChild : null; }
    remove() { this.parentElement.children = this.parentElement.children.filter(el => el !== this); }
}

test('QR 助手在首页、单聊、群聊和开关切换时只注册同一个总控台', async t => {
    const bar = new NodeStub();
    const clicks = [];
    const presses = [];
    const prepared = [];
    const opened = [];
    let time = 1000;
    t.mock.method(Date, 'now', () => time);
    const ctx = { extensionSettings: {}, registerSlashCommand() {} };
    const other = { dom_id: 'other-extension' };
    const api = [other, ...['manage', 'slim', 'txt', 'manage'].map(id => ({ dom_id:'sts-qr-btn-' + id }))];
    const qrList = ['/slimmer', '/slimmer chat', '/slimmer txt', '/custom'].map(message => ({ message }));
    const env = {
        Element: NodeStub,
        document: {
            documentElement: new NodeStub(), querySelector: () => null,
            addEventListener(type, fn, capture) {
                if (type === 'click' && capture) clicks.push(fn);
                if (type === 'pointerdown') presses.push(fn);
            },
            createElement: () => new NodeStub(),
            getElementById: id => bar.children.find(el => el.id === id),
            querySelectorAll: sel => sel === 'div[id="qr--bar"]' ? [bar] : [],
        },
        SillyTavern: { getContext: () => ctx },
        quickReplyApi: { getSetByName: () => ({ qrList }) },
        qrAssistantExtensionApi: api,
    };
    Object.assign(globalThis, env);
    t.after(() => { for (const key of Object.keys(env)) delete globalThis[key]; });

    initShortcutsAndMicroButtons({
        openDashboard: tab => opened.push(tab),
        prepareDashboard: event => prepared.push(event.target),
    });
    await refreshQuickInputBarButtons();
    const button = bar.firstElementChild.firstElementChild;
    for (const press of presses) {
        press({ target: new NodeStub(), preventDefault() {} });
        press({ target: button, preventDefault() {} });
    }
    assert.deepEqual(prepared, [button]);
    assert.deepEqual(opened, []);
    assert.equal(button.dataset.stsQuickCommand, '/slimmer');
    assert.equal(button.firstElementChild.textContent, '总控台');
    assert.deepEqual(qrList.map(q => !!q.isHidden), [true, true, true, false]);
    const action = { dom_id:'sts-qr-btn-manage', group_name:'酒馆瘦身管家', button_name:'总控台' };
    for (const state of [
        {},
        { characterId: 0, characters: [{ avatar:'a.png' }], chatId:'chat' },
        { groupId:'group' }, { chatId:null },
    ]) {
        Object.assign(ctx, state);
        await refreshQuickInputBarButtons();
        assert.deepEqual(api, [other, action]);
        assert.equal(bar.firstElementChild.children.length, 1);
        assert.equal(bar.firstElementChild.firstElementChild, button);
        time += 500;
        for (const click of clicks) click({ target: button, preventDefault() {}, stopImmediatePropagation() {} });
        assert.deepEqual(opened.splice(0), ['overview']);
    }
    const settings = ctx.extensionSettings['ST-Slimmer'];
    settings.showQrBarButtons = false;
    await refreshQuickInputBarButtons();
    assert.deepEqual(api, [other]);
    assert.equal(bar.children.length, 0);
    settings.showQrBarButtons = true;
    await refreshQuickInputBarButtons();
    assert.deepEqual(api, [other, action]);
});
