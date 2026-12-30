// Run with Playwright from the repository root. All requests are intercepted.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
    const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined });
    try {
        await Promise.all([true, false].map(async upgrade => {
            const page = await browser.newPage();
            page.setDefaultTimeout(6000);
            const errors = [];
            page.on('pageerror', err => errors.push(err.message));
            await page.route('**/*', route => {
                const path = new URL(route.request().url()).pathname;
                if (path === '/') return route.fulfill({
                    contentType: 'text/html',
                    body: '<meta charset="utf-8"><link rel="stylesheet" href="/style.css"><body><div id="extensions_settings"></div>',
                });
                if (['/style.css', '/index.js'].includes(path) || path.startsWith('/src/')) {
                    return route.fulfill({ path: path.slice(1) });
                }
                return route.abort();
            });
            await page.addInitScript(old => {
                const extensionSettings = JSON.parse(localStorage.fixture || '{}');
                if (!localStorage.fixture && old) extensionSettings['ST-Slimmer'] = {
                    guideSeenVersion: 3, showPerfOrb: false, performanceEnabled: false,
                    autoTrimGlobalEnabled: true, characterProfiles: { test: { autoMode: 'on' } },
                    obsolete: true, groupCheck: { id: 1 }, tuningUndo: { test: 2 },
                };
                const ctx = {
                    extensionSettings,
                    saveSettingsDebounced() { localStorage.fixture = JSON.stringify(extensionSettings); },
                };
                window.SillyTavern = { getContext: () => ctx };
            }, upgrade);
            await page.goto('http://localhost/');
            const boot = async () => {
                await page.evaluate(() => import('/index.js').then(() => true));
                await page.locator('#sts-open-guide-btn').waitFor({ state: 'attached' });
            };
            const guide = page.locator('#sts-guide-modal');
            const orb = page.locator('#sts-perf-orb');
            const read = () => page.evaluate(() => JSON.parse(localStorage.fixture)['ST-Slimmer']);
            await boot();
            if (!upgrade) await page.locator('#sts-open-guide-btn').evaluate(el => el.click());
            await guide.waitFor();
            await orb.waitFor();
            const saved = await read();
            assert.equal(saved.showPerfOrb, true);
            assert.equal(saved.performanceEnabled, true);
            assert.equal(saved.autoTrimGlobalEnabled, false);
            assert.deepEqual(saved.characterProfiles, {});
            assert.equal(saved.obsolete, undefined);
            if (upgrade) {
                assert.deepEqual(saved.groupCheck, { id: 1 });
                assert.deepEqual(saved.tuningUndo, { test: 2 });
            }
            assert.equal(saved.guideSeenVersion, 4);
            if (!upgrade) {
                await guide.locator('.sts-modal-close').click();
                await page.waitForTimeout(2000);
                assert.equal(await guide.count(), 0);
            }
            await page.locator('[data-sts-key="showPerfOrb"]').evaluate(el => el.click());
            assert.equal((await read()).showPerfOrb, false);
            await page.reload();
            await boot();
            await page.waitForTimeout(2200);
            assert.equal(await guide.count(), 0);
            assert.equal(await orb.count(), 0);
            await page.locator('#sts-open-guide-btn').evaluate(el => el.click());
            await guide.waitFor();
            assert.deepEqual(errors, []);
            console.log(upgrade ? 'Upgrade passed' : 'Manual guide on first install passed');
        }));
    } finally {
        await browser.close();
    }
})();
