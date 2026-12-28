import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRegexCleanupView } from '../src/modules/regex-theme-manager.js';
import { readScanSnapshot, clearAllScanSnapshots } from '../src/core/scan-store.js';
import { countCurrentRegex, noteChatEdit } from '../src/core/regex-scope.js';

class View {
    children = [];
    style = { setProperty() {}, removeProperty() {} };
    isConnected = true;
    classList = { add() {}, remove() {}, toggle() {} };
    setAttribute() {}
    addEventListener() {}
    insertAdjacentHTML(_, html) { this.innerHTML = (this.innerHTML || '') + html; }
    appendChild(n) { this.children.push(n); }
    append(...nodes) { this.children.push(...nodes); }
    prepend(...nodes) { this.children.unshift(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    remove() { this.isConnected = false; }
    click() { return this.onclick(); }
    find(text) {
        if (this.textContent?.includes(text) || this.innerHTML?.includes(text)) return this;
        for (const n of this.children) {
            const hit = n.find?.(text);
            if (hit) return hit;
        }
    }
}

test('preset changes invalidate results independently of counts, guard and health scans', async t => {
    const scripts = [{ scriptName: 'status', placement: [2], markdownOnly: true, findRegex: 'x', replaceString: '<div>x</div>' }];
    const ctx = { characters: [{ avatar: 'A', name: 'A' }, { avatar: 'B', name: 'B' }], characterId: 0, extensionSettings: {}, getPresetManager: () => ({ getSelectedPresetName: () => 'Example' }) };
    let requests = 0;
    const messages = [];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => { requests++; throw Error('unexpected network request'); };
    globalThis.document = {
        documentElement: new View(),
        createElement: () => new View(),
        createDocumentFragment: () => new View(),
        getElementById: () => null,
        addEventListener() {},
        removeEventListener() {},
    };
    globalThis.HTMLSelectElement = View;
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.toastr = { success: m => messages.push(m), error: m => messages.push(m) };
    globalThis.groups = [[], [], scripts];
    globalThis.allowed = true;
    globalThis.writes = [];
    globalThis.presetName = 'Example';
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier.endsWith('/regex/engine.js')) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
                export const SCRIPT_TYPES={GLOBAL:0,SCOPED:1,PRESET:2};
                export const getRegexedString=text=>{globalThis.simulations++;return text};
                export const getCurrentPresetAPI=()=>'openai',getCurrentPresetName=()=>globalThis.presetName;
                export const getScriptsByType=t=>globalThis.groups[t],isPresetScriptsAllowed=()=>globalThis.allowed,isScopedScriptsAllowed=()=>true;
                export const saveScriptsByType=(list,t)=>{globalThis.writes.push(t);globalThis.groups[t]=list};
            `) };
            if (specifier.endsWith('/openai.js')) throw Error('must not load the full preset catalogue');
            return next(specifier, context);
        },
    });
    t.after(() => {
        hooks.deregister();
        globalThis.fetch = oldFetch;
        for (const k of ['document','HTMLSelectElement','SillyTavern','toastr','groups','presetName','allowed','writes','simulations']) delete globalThis[k];
    });
    const root = new View();
    ctx.chat = [{ mes: 'hello' }, { mes: 'test' }];
    globalThis.simulations = 0;
    const footer = new View();
    const counts = [];
    const cleanup = await renderRegexCleanupView(root, footer, { onCount: n => counts.push(n) });
    assert.equal(counts.at(-1), 1);
    await new Promise(resolve => setImmediate(resolve));
    const rescan = root.find('重扫');
    const stage = root.children[0];
    const tabs = stage.children[0].children;
    assert.deepEqual(tabs.map(b => b.textContent), ['正则体检', '外链', '预设内查重', '预设残余', '全局查重']);
    assert.match(tabs[0].className, /active/);
    assert.ok(!root.find('美化未限制楼层数'));
    assert.ok(!root.find('扫描当前聊天'));
    assert.ok(rescan.hidden);
    assert.equal(requests, 0);
    assert.equal(globalThis.simulations, 0);
    const start = root.find('开始扫描');
    const first = start.click();
    assert.equal(start.textContent, '扫描中…');
    await first;
    assert.ok(root.find('美化未限制楼层数'));
    assert.ok(root.find('扫描完成'));
    assert.ok(!rescan.hidden);
    assert.equal(globalThis.simulations, 2);
    const cancelled = rescan.click();
    root.find('停止').click();
    await cancelled;
    assert.ok(root.find('已停止重扫'));
    assert.ok(root.find('美化未限制楼层数'));
    await rescan.click();
    assert.ok(root.find('重扫完成'));
    assert.equal(globalThis.simulations, 4);
    const firstReport = root.find('美化未限制楼层数');
    await root.find('预设内查重').click();
    assert.ok(!root.find('重扫完成'));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(root.find('1 条正则中未发现重复'));
    assert.ok(!root.find('美化未限制楼层数'));
    await tabs[0].click();
    assert.equal(root.find('美化未限制楼层数'), firstReport);
    assert.equal(globalThis.simulations, 4);
    assert.equal(requests, 0);

    // A changed scope invalidates the shared report even if the count stays equal.
    scripts[0].maxDepth = 2;
    await tabs[2].click();
    assert.ok(root.find('开始扫描'));
    await start.click();
    assert.ok(root.find('1 条正则中未发现重复'));
    ctx.characterId = 1;
    await tabs[0].click();
    assert.ok(root.find('开始扫描'));
    await start.click();
    globalThis.presetName = 'Other';
    await tabs[4].click();
    assert.ok(root.find('开始扫描'));

    // Same id and index across all three sources. Never fetch presets or probe extracted URLs.
    const source = { id: 'shared', findRegex: '/a/g', replaceString: '<img src="https://example.test/x.png">', placement: [2] };
    globalThis.groups = ['global-rule', 'char-rule', 'preset-rule'].map(scriptName => [{ ...source, scriptName }]);
    await start.click();
    assert.ok(root.find('当前组合 · 3 条正则'));
    assert.equal(counts.at(-1), 3);
    assert.ok(root.find('完全一致'));
    assert.ok(root.find('global-rule'));
    assert.ok(root.find('char-rule'));
    assert.ok(root.find('preset-rule'));
    const simulations = globalThis.simulations;
    assert.equal(await countCurrentRegex(), 3);
    const snapshot = await readScanSnapshot('regex_current', { memoryOnly: true });
    assert.ok(snapshot.data.duplicates.length);
    assert.ok(!JSON.stringify(snapshot).includes('replaceString'));
    assert.ok(!JSON.stringify(snapshot).includes('hello'));
    const other = new View();
    const closeOther = await renderRegexCleanupView(other, new View());
    assert.ok(!other.find('开始扫描'));
    assert.ok(!other.find('扫描完成'));
    await other.find('全局查重').click();
    const duplicateCard = other.find('完全一致');
    assert.ok(duplicateCard);
    await other.find('外链').click();
    assert.ok(other.find('检测外链 (1)'));
    await other.find('全局查重').click();
    assert.equal(other.find('完全一致'), duplicateCard);
    noteChatEdit();
    await other.find('正则体检').click();
    assert.ok(other.find('聊天已变化'));
    closeOther();
    await tabs[1].click();
    assert.ok(root.find('检测外链 (1)'));
    await tabs[2].click();
    assert.ok(root.find('1 条正则中未发现重复'));
    await tabs[3].click();
    assert.ok(root.find('预设已自带'));
    await tabs[4].click();
    assert.equal(globalThis.simulations, simulations);
    assert.equal(requests, 0);
    const all = node => [node, ...node.children.flatMap(all)];
    const boxes = all(root).filter(n => n.type === 'checkbox');
    assert.equal(boxes.length, 3);
    // Select only the character copy, confirming the native write is scoped.
    const row = all(root).find(n => n.className === 'sts-list-item' && n.find('char-rule'));
    const cb = all(row).find(n => n.type === 'checkbox');
    cb.checked = true;
    cb.onchange();
    const deletion = footer.find('清理选项 (1)').click();
    await new Promise(resolve => setImmediate(resolve));
    document.documentElement.find('确认应用').click();
    await deletion;
    assert.deepEqual(globalThis.writes, [1]);
    assert.deepEqual(globalThis.groups.map(g => g.length), [1, 0, 1]);
    assert.ok(root.find('当前组合 · 2 条正则'));
    assert.equal(counts.at(-1), 2);
    await tabs[0].click();
    assert.ok(root.find('撤销上次修改'));
    globalThis.groups[2][0].disabled = true;
    await rescan.click();
    await tabs[4].click();
    assert.ok(root.find('当前组合 · 1 条正则'));
    assert.ok(!root.find('完全一致'));
    globalThis.allowed = false;
    globalThis.groups[2][0].disabled = false;
    await rescan.click();
    assert.ok(root.find('当前组合 · 1 条正则'));
    await tabs[2].click();
    assert.ok(root.find('当前预设没有已授权的绑定正则'));
    assert.equal(await countCurrentRegex(), 1);
    assert.equal(requests, 0);
    cleanup();
    await clearAllScanSnapshots();
    const fresh = new View();
    const closeFresh = await renderRegexCleanupView(fresh, new View());
    assert.ok(fresh.find('开始扫描'));
    closeFresh();
});
