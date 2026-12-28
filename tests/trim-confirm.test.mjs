import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';

class Element {
    children = [];
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    focus() {}
}

test('确认窗下载后等待核实，取消、失败和明确关闭备份分别处理', async t => {
    globalThis.document = { createElement: () => new Element() };
    globalThis.downloads = [];
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (!context.parentURL?.endsWith('/trim-backup.js')) return next(specifier, context);
            let source;
            if (specifier === './ui-modal.js') {
                source = 'export const openModal = ({onClose}) => ({ ...globalThis.modal, close: onClose });';
            } else if (specifier === './context.js') {
                source = `export * from "${next(specifier, context).url}";
                    export const downloadTextFile = (...args) => globalThis.downloads.push(args);`;
            } else return next(specifier, context);
            return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
        },
    });
    t.after(() => {
        hooks.deregister();
        delete globalThis.document;
        delete globalThis.modal;
        delete globalThis.downloads;
    });
    const { confirmTrim } = await import('../src/core/trim-backup.js');
    for (const mode of ['cancel', 'direct', 'download', 'failed', 'cancelAfterDownload']) {
        let reads = 0;
        globalThis.modal = { body: new Element(), footer: new Element() };
        const result = confirmTrim({
            summary: 'test', targets: [{ uid: 'a', chatId: 'demo' }], valid: () => true,
            read: async () => {
                reads++;
                if (mode === 'failed') throw new Error('不可读');
                return { messages: [{ mes: 'test' }], guard: { version: 'v' } };
            },
        });
        const box = modal.body.children[1].children[0];
        const [cancel, retry, proceed] = modal.footer.children[0].children;
        assert.equal(box.checked, true);
        if (mode === 'cancel') {
            cancel.onclick();
            assert.equal(await result, null);
            assert.equal(reads, 0);
        } else if (mode === 'direct') {
            box.checked = false;
            box.onchange();
            await proceed.onclick();
            assert.equal((await result).guards.size, 0);
            assert.equal(reads, 0);
        } else {
            const before = downloads.length;
            let resolved = false;
            result.then(() => { resolved = true; });
            await proceed.onclick();
            assert.equal(resolved, false);
            assert.equal(downloads.length, before + Number(mode !== 'failed'));
            if (mode === 'failed') assert.equal(box.disabled, false);
            if (mode === 'download') {
                retry.onclick();
                assert.equal(downloads.length, before + 2);
                assert.equal(reads, 1);
                await proceed.onclick();
                assert.equal((await result).guards.get('a').version, 'v');
            } else {
                cancel.onclick();
                assert.equal(await result, null);
            }
        }
    }
});
