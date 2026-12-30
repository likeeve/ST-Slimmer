import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getSettings, initializeSettings, resetSettingsRuntimeCache,
    shouldAutoShowGuide, GUIDE_VERSION, saveSettings,
} from '../src/core/settings.js';

test('a later guide revision does not reset preferences a second time', t => {
    const ctx = { extensionSettings: { 'ST-Slimmer': [] }, saveSettingsDebounced: t.mock.fn() };
    globalThis.SillyTavern = { getContext: () => ctx };
    t.after(() => { delete globalThis.SillyTavern; });
    initializeSettings();
    assert.equal(Array.isArray(getSettings()), false);
    assert.equal(getSettings().showPerfOrb, true);
    getSettings().showPerfOrb = false;
    getSettings().guideSeenVersion = GUIDE_VERSION - 1;
    ctx.extensionSettings = structuredClone(ctx.extensionSettings);
    initializeSettings();
    assert.equal(shouldAutoShowGuide(), true);
    assert.equal(getSettings().showPerfOrb, false);
    assert.equal(ctx.saveSettingsDebounced.mock.callCount(), 1);
});

test('local fallback saves the migration and respects later changes', t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    let stored = JSON.stringify({ guideSeenVersion: 3, performanceEnabled: false });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: () => stored,
        setItem: (_, value) => { stored = value; },
    } });
    t.after(() => {
        resetSettingsRuntimeCache();
        if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
        else delete globalThis.localStorage;
    });
    initializeSettings();
    assert.equal(JSON.parse(stored).performanceEnabled, true);
    assert.equal(shouldAutoShowGuide(), true);
    getSettings().performanceEnabled = false;
    getSettings().guideSeenVersion = GUIDE_VERSION;
    saveSettings();
    resetSettingsRuntimeCache();
    initializeSettings();
    assert.equal(getSettings().performanceEnabled, false);
    assert.equal(shouldAutoShowGuide(), false);
});
