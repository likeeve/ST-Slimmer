import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeEntries } from '../src/core/regex-combinations.js';
import { readRegexScope } from '../src/core/regex-scope.js';

class Element {
    children = [];
    isConnected = true;
    value = '';
    appendChild(node) { this.children.push(node); }
    checkValidity() { return true; }
    get valueAsNumber() { return Number(this.value); }
    remove() { this.isConnected = false; }
    find(label) {
        if (this.textContent === label) return this;
        for (const child of this.children) {
            const match = child.find(label);
            if (match) return match;
        }
    }
}

test('native scope, preview, floor controls, save, undo and stale scope protection', async t => {
    const scripts = new Map([[0, []], [1, []], [2, [{
        scriptName: 'test', findRegex: 'x', replaceString: '<div>x</div>', markdownOnly: true, placement: [2],
    }]]]);
    let preset = 'test', confirmed = false, writes = 0, refreshes = 0;
    const ctx = { extensionSettings: {}, characterId: 0, characters: [{ avatar: 'a', name: 'a' }] };
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.document = { createElement: () => new Element() };
    globalThis.testConfirm = () => confirmed;
    globalThis.testEngine = {
        SCRIPT_TYPES: { GLOBAL: 0, PRESET: 2, SCOPED: 1 },
        getCurrentPresetAPI: () => 'openai', getCurrentPresetName: () => preset,
        isScopedScriptsAllowed: () => false, isPresetScriptsAllowed: () => true,
        getScriptsByType: type => scripts.get(type),
        saveScriptsByType: (list, type) => { writes++; scripts.set(type, list); },
    };
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier.endsWith('/regex/engine.js')) return { url: 'data:text/javascript,export default null;export const {SCRIPT_TYPES,getCurrentPresetAPI,getCurrentPresetName,isScopedScriptsAllowed,isPresetScriptsAllowed,getScriptsByType,saveScriptsByType}=globalThis.testEngine', shortCircuit: true };
            if (specifier.endsWith('/ui-modal.js')) return { url: 'data:text/javascript,export const confirmModal=globalThis.testConfirm', shortCircuit: true };
            return next(specifier, context);
        },
    });
    t.after(() => {
        hooks.deregister();
        for (const key of ['testEngine', 'document', 'SillyTavern', 'testConfirm']) delete globalThis[key];
    });
    const { mountCombinationPanel } = await import('../src/modules/regex-health.js');
    async function mount() {
        const state = await readRegexScope();
        assert.deepEqual(state.groups.map(g => g.type), [0, 2, 1]);
        assert.equal(state.groups[2].allowed, false);
        const root = new Element();
        const panel = mountCombinationPanel(root, state, scopeEntries(state.groups), () => refreshes++);
        return { root, panel, state };
    }
    const { root } = await mount();
    assert.ok(root.find('3 层'));
    await root.find('−').onclick();
    assert.ok(root.find('−').disabled);
    for (let i = 0; i < 4; i++) await root.find('＋').onclick();
    assert.ok(root.find('＋').disabled);
    await root.find('确认楼层').onclick();
    assert.equal(writes, 0);
    confirmed = true;
    await root.find('确认楼层').onclick();
    assert.equal(scripts.get(2)[0].maxDepth, 8);
    assert.equal(refreshes, 1);
    const next = await mount();
    await next.root.find('撤销上次修改').onclick();
    assert.equal(scripts.get(2)[0].maxDepth, undefined);
    // Manual edit with untouched undefined depths should not report spurious null-vs-undefined changes
    const editMount = await mount();
    await editMount.root.find('查看 / 编辑').onclick();
    await editMount.root.find('预览修改').onclick();
    assert.equal(writes, 2);
    const last = await mount();
    preset = 'changed';
    await assert.rejects(last.panel.bulk(scopeEntries(last.state.groups), true), /配置已变化/);
    assert.equal(writes, 2);

    const original = scripts.get(2)[0];
    scripts.set(0, [{ ...original, scriptName: 'global', findRegex: 'global' }]);
    scripts.set(2, ['one','two','three'].map(id => ({ ...original, scriptName: id, findRegex: id })));
    const batch = (await mount()).root;
    const nodes = node => [node, ...node.children.flatMap(nodes)];
    const all = nodes(batch);
    assert.equal(all.filter(n => n.textContent === '预设 · changed').length, 1);
    assert.equal(all.filter(n => n.textContent === '美化未限制楼层数 · 3 条').length, 1);
    const checks = all.filter(n => n.type === 'checkbox');
    assert.equal(checks.length, 3);
    const apply = batch.find('确认勾选楼层');
    assert.ok(apply.disabled);
    await all.filter(n => n.textContent === '＋')[1].onclick();
    assert.ok(checks[0].checked);
    checks[1].checked = true;
    checks[1].onchange();
    assert.equal(apply.textContent, '确认勾选楼层（2）');
    confirmed = false;
    await apply.onclick();
    assert.equal(writes, 2);
    confirmed = true;
    await apply.onclick();
    assert.equal(writes, 3);
    assert.deepEqual(scripts.get(2).map(s => s.maxDepth), [4, 2, undefined]);
    assert.equal(scripts.get(0)[0].maxDepth, undefined);
    await (await mount()).root.find('撤销上次修改').onclick();
    assert.deepEqual(scripts.get(2).map(s => s.maxDepth), [undefined, undefined, undefined]);

    // Inverted depth range quick fix, literal floor limit + optional history cleaner, and active regex_presets sync
    scripts.set(0, []);
    scripts.set(2, [
        { scriptName: 'inverted', findRegex: '/x/g', replaceString: '<b>x</b>', markdownOnly: true, placement: [2], minDepth: 5, maxDepth: 2 },
        { scriptName: 'literalSkin', findRegex: '/<box>([\\s\\S]*?)<\\/box>/g', replaceString: '<div>$1</div>', markdownOnly: true, placement: [2], minDepth: 0, maxDepth: null },
    ]);
    const extMount = await mount();
    await extMount.root.find('交换深度').onclick();
    assert.equal(scripts.get(2)[0].minDepth, 2);
    assert.equal(scripts.get(2)[0].maxDepth, 5);

    const cleanMount = await mount();
    const allNodes = nodes(cleanMount.root);
    const cleanerCheck = allNodes.find(n => n.type === 'checkbox');
    assert.ok(cleanerCheck);
    assert.equal(cleanerCheck.checked, false);
    cleanerCheck.checked = true;
    await cleanMount.root.find('确认楼层').onclick();
    assert.equal(scripts.get(2)[1].maxDepth, 2);
    assert.equal(scripts.get(2).length, 3);
    assert.equal(scripts.get(2)[2].scriptName, '[管家] 隐藏历史 box');
    assert.equal(scripts.get(2)[2].minDepth, 3);

    ctx.extensionSettings.regex_presets = [{ id: 'rp1', name: 'ActiveSet', isSelected: true, global: [] }];
    const filterMount = await mount();
    await filterMount.panel.addPromptFilter({ scriptName: '瘦身管家-不发送正文注释', findRegex: '/<!--[\\s\\S]*?-->/g' });
    assert.equal(scripts.get(0).length, 1);
    assert.equal(ctx.extensionSettings.regex_presets[0].global.length, 1);
    assert.equal(ctx.extensionSettings.regex_presets[0].global[0].id, scripts.get(0)[0].id);
});
