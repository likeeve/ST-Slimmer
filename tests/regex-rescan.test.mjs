import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRegexCleanupView } from '../src/modules/regex-theme-manager.js';

class View {
    children = [];
    style = { setProperty() {}, removeProperty() {} };
    isConnected = true;
    classList = { add() {}, remove() {} };
    setAttribute() {}
    addEventListener() {}
    insertAdjacentHTML() {}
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
    let requests = 0, fail = false;
    const messages = [];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        requests++;
        if (fail) return new Response('offline', { status: 503 });
        return Response.json({ openai_setting_names: [globalThis.presetName], openai_settings: [
            { extensions: { regex_scripts: scripts } },
        ] });
    };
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
    globalThis.scripts = scripts;
    globalThis.presetName = 'Example';
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier.endsWith('/regex/engine.js')) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
                export const SCRIPT_TYPES={GLOBAL:0,SCOPED:1,PRESET:2};
                export const getCurrentPresetAPI=()=>'openai',getCurrentPresetName=()=>globalThis.presetName;
                export const getScriptsByType=t=>t===2?globalThis.scripts:(t===0?(globalThis.regexEngineGlobals||[]):[]),isPresetScriptsAllowed=()=>true,isScopedScriptsAllowed=()=>true;
            `) };
            if (specifier.endsWith('/openai.js')) return { shortCircuit: true, url: 'data:text/javascript,export const openai_setting_names=["Example","Other"],openai_settings=[{},{}]' };
            return next(specifier, context);
        },
    });
    t.after(() => {
        hooks.deregister();
        globalThis.fetch = oldFetch;
        for (const k of ['document','HTMLSelectElement','SillyTavern','toastr','scripts','presetName','regexEngineGlobals']) delete globalThis[k];
    });
    const root = new View();
    await renderRegexCleanupView(root, new View(), { initialTab: 'health' });
    await new Promise(resolve => setImmediate(resolve));
    const rescan = root.find('重扫');
    const stage = root.children[0];
    await root.find('预设内查重').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(root.find('当前配置尚未扫描'));
    assert.ok(!root.find('未发现重复'));
    assert.ok(!root.find('前端美化未限制最大深度'));
    await root.find('立即重扫').click();
    assert.ok(root.find('1 条正则中未发现重复'));
    assert.equal(requests, 1);
    const checkPending = async () => {
        await root.find('预设内查重').click();
        assert.ok(root.find('正则配置已变化，待重扫'));
        assert.ok(!root.find('未发现重复'));
    };
    scripts[0].maxDepth = 2;
    await checkPending();
    await root.find('正则体检').click();
    await new Promise(resolve => setImmediate(resolve));
    await checkPending();
    scripts.push({ ...scripts[0], scriptName: 'alt', findRegex: 'z', replaceString: '' });
    await rescan.click();
    assert.equal(root.children[0], stage);
    assert.equal(requests, 2);
    assert.ok(root.find('2 条正则中未发现重复'));
    assert.ok(!root.find('前端美化未限制最大深度'));
    assert.match(messages.at(-1), /已重扫/);
    await renderRegexCleanupView(root, new View(), { initialTab: 'preset_internal' });
    assert.ok(root.find('2 条正则中未发现重复'));
    ctx.characterId = 1;
    await checkPending();
    await root.find('立即重扫').click();
    globalThis.presetName = 'Other';
    await renderRegexCleanupView(root, new View(), { initialTab: 'preset_internal' });
    assert.ok(root.find('Other (当前) · 2 条'));
    assert.ok(root.find('正则配置已变化，待重扫'));
    assert.ok(!root.find('未发现重复'));
    const retry = root.find('重扫');
    fail = true;
    t.mock.method(console, 'error', () => {});
    await retry.click();
    assert.match(messages.at(-1), /503/);
    assert.ok(root.find('正则配置已变化，待重扫'));
    assert.equal(retry.disabled, false);
    await root.find('正则体检').click();
    await retry.click();
    assert.match(messages.at(-1), /2 条正则 · 2 条生效/);
    assert.equal(requests, 4);

    // Local cleanup inside duplicate tabs should refresh scan signature instead of self-invalidating
    fail = false;
    ctx.extensionSettings.regex = [
        { id: 'g1', scriptName: 'dup', findRegex: '/a/g', replaceString: 'b' },
        { id: 'g2', scriptName: 'dup', findRegex: '/a/g', replaceString: 'b' },
    ];
    globalThis.regexEngineGlobals = ctx.extensionSettings.regex;
    const footer = new View();
    await renderRegexCleanupView(root, footer, { initialTab: 'global' });
    await root.find('立即重扫').click();
    footer.find('勾选每组其余项').click();
    const delPromise = footer.find('清理选项 (1)').click();
    await new Promise(resolve => setImmediate(resolve));
    globalThis.document.documentElement.find('确认删除 (1)').click();
    await delPromise;
    assert.equal(ctx.extensionSettings.regex.length, 1);
    await renderRegexCleanupView(root, new View(), { initialTab: 'global' });
    assert.ok(root.find('全局正则未发现重复'));
    assert.ok(!root.find('正则配置已变化，待重扫'));
});
