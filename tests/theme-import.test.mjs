import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { prepareThemeBatch } from '../src/core/theme-import.js';
import { bindFileInputInterceptor } from '../src/core/context.js';

const defaults = name => ({ name, custom_css: 'unsaved', main_text_color: '#fff' });
const file = (name, data) => new File([JSON.stringify(data)], name);

test('internal names, pure colors, empty CSS and malformed files', async () => {
    const rows = await prepareThemeBatch([
        file('a.json', { name: 'Moon', custom_css: '' }),
        file('b.json', { name: 'moon', main_text_color: '#222' }),
        file('Moon.json', { name: 'Sun', main_text_color: '#eee', theme: 'override' }),
        file('bad.json', { name: 'Other', prompts: [] }),
        new File(['{'], 'broken.json'),
        file('bad2.json', { name: 'Other', custom_css: [] }),
        file('empty.json', { name: 'Zero', custom_css: '' }),
        file('long.json', { name: '月'.repeat(100), custom_css: '' }),
    ], defaults);
    assert.ok(rows[0].skip && rows[1].skip);
    assert.deepEqual(rows[2].theme, { name: 'Sun', main_text_color: '#eee', custom_css: '' });
    assert.ok(rows.slice(3, 6).every(r => r.error));
    assert.equal(rows[6].theme.name, 'Zero');
    assert.ok(rows[7].error);
});

test('native picker bypass when off and full batch capture when on', async t => {
    const input = new EventTarget();
    Object.assign(input, { type: 'file', id: 'ui_preset_import_file', multiple: false, files: [{}, {}] });
    const ctx = { extensionSettings: {} };
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.HTMLInputElement = EventTarget;
    globalThis.document = { getElementById: id => id === input.id ? input : null,
        addEventListener: (...args) => input.addEventListener(...args) };
    t.after(() => { delete globalThis.document; delete globalThis.HTMLInputElement; delete globalThis.SillyTavern; });
    const { getSettings } = await import('../src/core/settings.js');
    const { syncThemePicker } = await import('../src/core/interceptors.js');
    let native = 0, received;
    bindFileInputInterceptor({ inputIds: [input.id], multiple: true, events: ['change'],
        isEnabled: () => getSettings().interceptThemeImport, onFile: (_, files) => { received = files; } });
    input.addEventListener('change', () => native++);
    for (const enabled of [true, false]) {
        getSettings().interceptThemeImport = enabled;
        syncThemePicker();
        assert.equal(input.multiple, enabled);
        input.files = [{}, {}];
        input.dispatchEvent(new Event('change'));
        if (enabled) assert.deepEqual(received, input.files);
    }
    assert.equal(native, 1);
});

test('batch saves in selection order, retries only failed files and preserves current theme', async t => {
    const saves = [], prompts = [], dialogs = [];
    let library = [{ name: 'Default' }];
    class Element {
        children = [];
        append(...nodes) { this.children.push(...nodes); }
        appendChild(node) { this.append(node); }
        replaceChildren(...nodes) { this.children = nodes; }
    }
    globalThis.themeDialog = ({ onClose }) => {
        const modal = { body: new Element(), footer: new Element(), close: onClose };
        dialogs.push(modal);
        queueMicrotask(() => modal.footer.children.at(-1)?.children[0].onclick());
        return modal;
    };
    class Select extends EventTarget {
        options = [{ value: 'Default' }];
        value = 'Default';
        appendChild(node) { this.options.push(node); }
    }
    const select = new Select();
    globalThis.HTMLSelectElement = Select;
    globalThis.document = { getElementById: () => select, createElement: () => new Element() };
    globalThis.themePrompt = opts => { prompts.push(opts); return opts.confirmText === '重试失败项' && prompts.length === 1; };
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            let source;
            if (specifier.endsWith('/power-user.js')) source = 'export const getThemeObject = ' + defaults.toString();
            else if (specifier === '../core/ui-modal.js' && context.parentURL.endsWith('/regex-theme-manager.js')) {
                source = 'export * from "' + next(specifier, context).url + '"; export const confirmModal = globalThis.themePrompt; export const openModal = globalThis.themeDialog; export function renderMergeGroupSelector() {}';
            } else return next(specifier, context);
            return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
        },
    });
    t.after(() => { hooks.deregister(); delete globalThis.document; delete globalThis.HTMLSelectElement; delete globalThis.themePrompt; delete globalThis.themeDialog; });
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url === '/api/settings/get') return Response.json({ themes: library });
        assert.equal(url, '/api/themes/save');
        saves.push(JSON.parse(options.body).name);
        return new Response('', { status: saves.length === 2 ? 503 : 200 });
    });
    const { processThemeImport } = await import('../src/modules/regex-theme-manager.js');
    await processThemeImport(['Z', 'A', 'C', 'D', 'D'].map((name, i) => file(i + '.json', { name, custom_css: '' })));
    assert.deepEqual(saves, ['Z', 'A', 'C', 'A']);
    assert.equal(select.value, 'Default');
    assert.deepEqual(select.options.map(o => o.value), ['Default', 'Z', 'C', 'A']);
    assert.equal(prompts.length, 1);
    await processThemeImport([file('single.json', { name: 'Solo', custom_css: '' })]);
    assert.equal(prompts[1].confirmText, '立即应用');
    assert.equal(select.value, 'Default');
    library = ['Z', 'A'].map(defaults).map(t => ({ ...t, custom_css: '' }));
    const before = saves.length;
    await processThemeImport(['Z', 'A'].map(name => file('other.json', { name, custom_css: '' })));
    assert.equal(dialogs.length, 2);
    assert.equal(saves.length, before);
    for (const dialog of dialogs) {
        const coexist = dialog.footer.children.at(-1).children.find(el => el.textContent === '共存导入');
        assert.equal(coexist.disabled, true);
    }
    await processThemeImport([file('another.json', { name: 'Z', custom_css: '' })]);
    assert.equal(dialogs.length, 3);
    assert.match(prompts[0].messageHtml, /成功 2 · 跳过 2 · 失败 1/);
});
