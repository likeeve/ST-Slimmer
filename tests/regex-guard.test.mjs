import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';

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

test('silent guard deduplicates partial fixes, ignores transient script.id changes, and distinguishes historical chat residue', async t => {
    const modals = [];
    const ctx = {
        characters: [{ avatar: 'CharA.png', name: 'CharA', data: { extensions: { regex_scripts: [] } } }],
        characterId: 0,
        extensionSettings: {},
        getPresetManager: () => ({ getSelectedPresetName: () => globalThis.guardPreset }),
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.HTMLSelectElement = View;
    globalThis.document = {
        documentElement: new View(),
        createElement: () => new View(),
        createDocumentFragment: () => new View(),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
    };
    globalThis.guardPreset = 'PresetAlpha';
    globalThis.guardGroups = [
        [],
        [{ id: 'temp-1', scriptName: 'char-clean', findRegex: '/a/g', replaceString: 'b', markdownOnly: true, maxDepth: 1, placement: [2] }],
        [
            { id: 'p-skin', scriptName: 'unbounded-skin', findRegex: '/<card>([\\s\\S]*?)<\\/card>/g', replaceString: '<div>$1</div>', markdownOnly: true, placement: [2] },
            { id: 'p-lag', scriptName: 'laggy-rule', findRegex: '/(a+)+/g', replaceString: '', markdownOnly: true, placement: [2] },
        ],
    ];
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier.endsWith('/regex/engine.js')) {
                return {
                    shortCircuit: true,
                    url: 'data:text/javascript,' + encodeURIComponent(`
                        export const SCRIPT_TYPES = { GLOBAL: 0, SCOPED: 1, PRESET: 2 };
                        export const getRegexedString = (text, _p, opts) => {
                            if (opts?.isMarkdown) return text.replace(/<style[\\s\\S]*?<\\/style>/gi, '');
                            return text;
                        };
                        export const getCurrentPresetAPI = () => 'openai';
                        export const getCurrentPresetName = () => globalThis.guardPreset;
                        export const getScriptsByType = t => globalThis.guardGroups[t];
                        export const isPresetScriptsAllowed = () => true;
                        export const isScopedScriptsAllowed = () => true;
                        export const saveScriptsByType = (list, t) => { globalThis.guardGroups[t] = list; };
                    `),
                };
            }
            if (specifier.endsWith('/ui-modal.js') && context.parentURL.endsWith('/regex-theme-manager.js')) {
                return {
                    shortCircuit: true,
                    url: 'data:text/javascript,' + encodeURIComponent(`
                        export * from "${next(specifier, context).url}";
                        export function openModal(opts) {
                            const rec = { id: opts.id, title: opts.title, body: new globalThis.HTMLSelectElement(), footer: new globalThis.HTMLSelectElement(), closed: false };
                            rec.close = () => { rec.closed = true; opts.onClose?.(); };
                            globalThis.guardModals.push(rec);
                            return rec;
                        }
                    `),
                };
            }
            return next(specifier, context);
        },
    });
    globalThis.guardModals = modals;
    t.after(() => {
        hooks.deregister();
        for (const k of ['SillyTavern', 'HTMLSelectElement', 'document', 'guardPreset', 'guardGroups', 'guardModals']) {
            delete globalThis[k];
        }
    });

    const { cancelPendingRegexGuard, getRegexGuardSeq } = await import('../src/core/interceptors.js');
    const { readRegexScope } = await import('../src/core/regex-scope.js');
    const { runSilentActiveRegexGuard, renderRegexCleanupView } = await import('../src/modules/regex-theme-manager.js');

    // 1. Transient script.id regeneration during same-character archive switch does not alter scope fingerprint
    const fpBefore = (await readRegexScope()).fingerprint;
    globalThis.guardGroups[1][0] = { ...globalThis.guardGroups[1][0], id: 'regenerated-uuid-999' };
    const fpAfter = (await readRegexScope()).fingerprint;
    assert.equal(fpBefore, fpAfter);

    // 2. Initial activation of PresetAlpha pops guard once with both findings
    await runSilentActiveRegexGuard(getRegexGuardSeq());
    assert.equal(modals.length, 1);
    assert.match(modals[0].title, /PresetAlpha/);

    // 3. Partial fix (fixing floor depth on unbounded-skin while leaving laggy-rule unresolved) + backdrop close must NOT re-pop laggy-rule
    modals[0].close();
    globalThis.guardGroups[2][0] = { ...globalThis.guardGroups[2][0], maxDepth: 2 };
    await runSilentActiveRegexGuard(getRegexGuardSeq());
    assert.equal(modals.length, 1);

    // 4. Switching to a new preset auto-closes any open stale modal and pops once for the new preset's risk
    globalThis.guardPreset = 'PresetGamma';
    await runSilentActiveRegexGuard(getRegexGuardSeq());
    assert.equal(modals.length, 2);
    assert.equal(modals[1].closed, false);
    globalThis.guardPreset = 'PresetDelta';
    cancelPendingRegexGuard({ closeStaleModal: true });
    assert.equal(modals[1].closed, true);
    await runSilentActiveRegexGuard(getRegexGuardSeq());
    assert.equal(modals.length, 3);
    assert.match(modals[2].title, /PresetDelta/);
    modals[2].close();

    // 5. Manual inspection still surfaces all unresolved risks AND differentiates historical vs active leaks on a 20-floor synthetic chat
    ctx.chat = Array.from({ length: 20 }, (_, idx) => {
        if (idx <= 5) {
            return {
                is_user: false,
                mes: `早期历史段落 ${idx} <!-- 旧对话遗留状态注释块超过二十四字节 --> <legacy_panel>旧面板数据 ${idx}</legacy_panel> <old_meter>旧数值 ${idx}</old_meter>`,
            };
        }
        if (idx >= 18) {
            return {
                is_user: false,
                mes: `近期新消息 ${idx} <style>.active-card { color: #333; padding: 8px; }</style>`,
            };
        }
        return { is_user: idx % 2 === 0, mes: `普通正文对话 ${idx}` };
    });

    const manualRoot = new View();
    const closeManual = await renderRegexCleanupView(manualRoot, new View());
    await manualRoot.find('开始扫描').click();
    assert.ok(manualRoot.find('laggy-rule'));
    assert.ok(manualRoot.find('仅旧楼层'));
    assert.ok(manualRoot.find('未匹配的自定义标签'));
    const allNodes = node => [node, ...(node.children || []).flatMap(allNodes)];
    const fixButtons = allNodes(manualRoot).filter(n => n.textContent === '＋ 补防发正则');
    assert.equal(fixButtons.length, 1);
    closeManual();
});
