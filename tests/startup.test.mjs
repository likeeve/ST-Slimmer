import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { EventEmitter } from 'node:events';

test('bootstrap and APP_READY leave the dashboard and archive snapshots cold', async t => {
    const loaded = [], timers = [];
    const hooks = registerHooks({
        load(url, context, next) {
            loaded.push(url);
            if (url.endsWith('/shortcuts.js')) {
                const mod = next(url, context);
                return { ...mod, source: mod.source + '\nexport { registeredHandlers as handlers };' };
            }
            if (url.endsWith('/dashboard.js')) return {
                format: 'module', shortCircuit: true,
                source: 'export const opened = []; export function openSlimmerDashboard(tab){ opened.push(tab); }',
            };
            if (url.endsWith('/updater.js')) return {
                format: 'module', shortCircuit: true,
                source: 'export function installAutoUpdateCheckLifecycle(){} export function runSilentAutoUpdateCheck(){}',
            };
            return next(url, context);
        },
    });
    const eventSource = new EventEmitter();
    const ctx = {
        extensionSettings: { 'ST-Slimmer': { settingsResetVersion: 1, performanceEnabled: false, showPerfOrb: false, guideSeenVersion: 999 } },
        eventSource, eventTypes: { APP_READY: 'ready' }, registerSlashCommand() {},
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.jQuery = fn => fn();
    t.after(() => {
        hooks.deregister();
        delete globalThis.SillyTavern;
        delete globalThis.jQuery;
    });
    t.mock.method(globalThis, 'setTimeout', fn => timers.push(fn));
    await import('../index.js');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(eventSource.listenerCount('ready'), 1);
    await eventSource.listeners('ready')[0]();
    for (const run of timers) await run();
    assert.ok(loaded.some(url => url.endsWith('/updater.js')));
    assert.deepEqual(loaded.filter(url => /\/(?:ui-modal|dashboard|perf-view|plugin-manager|regex-theme-manager)\.js$/.test(url)), []);

    const { handlers } = await import('../src/core/shortcuts.js');
    const count = () => loaded.filter(url => url.endsWith('/dashboard.js')).length;
    handlers.prepareDashboard({ button: 2 });
    handlers.prepareDashboard({ button: 0, isPrimary: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(count(), 0);
    handlers.prepareDashboard({ button: 0 });
    handlers.prepareDashboard({ button: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(count(), 1);
    const { opened } = await import('../src/modules/dashboard.js');
    assert.deepEqual(opened, []);
    await handlers.openDashboard();
    assert.deepEqual(opened, ['overview']);
    assert.equal(count(), 1);
    assert.ok(!loaded.some(url => /\/(?:plugin-manager|regex-theme-manager)\.js$/.test(url)));
});
