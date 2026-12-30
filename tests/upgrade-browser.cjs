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
            await guide.locator('.sts-modal-close').click();
            await guide.waitFor({ state: 'detached' });

            // Git sees a commit before the CDN catches up, or the CDN has a new version.
            await page.route('**/manifest.json', route => {
                const local = new URL(route.request().url()).hostname === 'localhost';
                return route.fulfill({
                    headers: { 'Access-Control-Allow-Origin': '*' },
                    json: { version: local || upgrade ? '1.2.11' : '1.2.12', whatsNew: 'STALE_NOTES' },
                });
            });
            await page.route('**/api/extensions/version', route => route.fulfill({
                json: { currentBranchName: 'main', currentCommitHash: 'abcdef0', isUpToDate: false },
            }));
            await page.route('**/api/extensions/update', route => route.fulfill({
                json: { shortCommitHash: 'fedcba0' },
            }));
            const button = page.locator('#sts-check-update-btn');
            await button.evaluate(el => el.click());
            const prompt = page.locator('#sts-modal-update-prompt');
            await prompt.waitFor();
            assert.doesNotMatch(await prompt.innerText(), /STALE_NOTES|已有设置/);
            assert.match(await prompt.innerText(), upgrade ? /main/ : /v1\.2\.11.*v1\.2\.12/);
            assert.doesNotMatch(await button.getAttribute('title'), /1\.2\.11/);
            await prompt.locator('.sts-btn-primary').click();
            await prompt.getByText('fedcba0').waitFor();
            assert.doesNotMatch(await prompt.innerText(), /1\.2\.11/);
            assert.deepEqual(errors, []);
            console.log(upgrade ? 'Upgrade passed' : 'Manual guide on first install passed');
        }));
    } finally {
        await browser.close();
    }
})();
