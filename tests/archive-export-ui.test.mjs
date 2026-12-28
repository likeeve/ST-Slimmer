import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

class Element {
    children = [];
    append(...nodes) { this.children.push(...nodes); }
    setAttribute() {}
    focus() {}
}

test('导出说明位于弹窗中，准备完毕后仅在点击下载时触发一次并关闭', async t => {
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (!context.parentURL?.endsWith('/archive-export.js')) return next(specifier, context);
            let source;
            if (specifier === './ui-modal.js') {
                source = 'export const openModal = options => globalThis.fakeModal(options);';
            } else if (specifier === './context.js') {
                source = 'export * from "' + next(specifier, context).url + '"; export const downloadTextFile = globalThis.fakeDownload;';
            } else return next(specifier, context);
            return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
        },
    });
    const body = new Element();
    const footer = new Element();
    let closed = false;
    const downloads = [];
    globalThis.document = { createElement: () => new Element() };
    globalThis.fakeModal = ({ onClose }) => ({ body, footer, close() { closed = true; onClose(); } });
    globalThis.fakeDownload = (...args) => downloads.push(args);
    t.after(() => {
        hooks.deregister();
        delete globalThis.document;
        delete globalThis.fakeModal;
        delete globalThis.fakeDownload;
    });
    t.mock.method(globalThis, 'fetch', async () => Response.json({ result: '{"name":"demo"}' }));
    const { openArchiveExport } = await import('../src/core/archive-export.js');
    openArchiveExport([{ charName: '角色', avatar: 'test.png', chatId: '聊天' }]);
    assert.match(body.children[0].textContent, /已保存/);
    const download = footer.children[0].children[1];
    assert.equal(download.disabled, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(download.disabled, false);
    assert.equal(downloads.length, 0);
    download.onclick();
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0][1], '角色_聊天.jsonl');
    assert.equal(closed, true);
});
