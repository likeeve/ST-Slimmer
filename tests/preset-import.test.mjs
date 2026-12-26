import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';

class Element {
    children = [];
    style = {};
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.append(node); }
    replaceChildren(...nodes) { this.children = nodes; }
}

test('preset import hands the file to the native input listener once unless cancelled', async t => {
    const preset = { prompts: [] };
    const footer = new Element();
    const ctx = { extensionSettings: {} };
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.HTMLSelectElement = Element;
    globalThis.document = { createElement: () => new Element(), getElementById: () => null };
    globalThis.presetModal = { body: new Element(), footer };
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        openai_setting_names: ['Example'], openai_settings: [preset],
    }));
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier !== '../core/ui-modal.js' || !context.parentURL.endsWith('/preset-manager.js')) {
                return next(specifier, context);
            }
            const source = `
                export * from "${next(specifier, context).url}";
                export function openModal({ onClose }) {
                    return { ...globalThis.presetModal, close: onClose };
                }
                export function renderMergeGroupSelector() {}
            `;
            return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
        },
    });
    t.after(() => {
        hooks.deregister();
        delete globalThis.SillyTavern;
        delete globalThis.HTMLSelectElement;
        delete globalThis.document;
        delete globalThis.presetModal;
    });
    const { processPresetImport } = await import('../src/modules/preset-manager.js');
    for (const choice of ['共存导入', '取消', null]) {
        footer.replaceChildren();
        const file = new File([JSON.stringify(preset)], choice ? 'Example.json' : 'Other.json');
        const input = new EventTarget();
        input.files = [file];
        const received = [];
        input.addEventListener('input', () => received.push([input.files[0], input._stsBypass]));
        const pending = processPresetImport(input, file);
        await new Promise(resolve => setImmediate(resolve));
        if (choice) {
            const button = footer.children.at(-1)?.children.find(el => el.textContent === choice);
            assert.ok(button, choice);
            button.onclick();
        } else {
            assert.equal(footer.children.length, 0);
        }
        await pending;
        assert.deepEqual(received, choice === '取消' ? [] : [[file, true]]);
        assert.ok(!input._stsBypass);
    }
});
