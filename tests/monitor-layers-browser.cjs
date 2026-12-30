// Run only with a disposable ST 1.20.1 server and this extension installed.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const base = '/scripts/extensions/third-party/ST-Slimmer/src/core/';
const origin = 'http://127.0.0.1:18376';
assert.equal(process.argv[2], '--empty-test-copy');

async function check(browser, width) {
    const mobile = width < 500;
    const page = await browser.newPage({
        viewport: { width, height: 812 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    page.setDefaultTimeout(9000);
    let prefs = { settingsResetVersion: 1, guideSeenVersion: 999, autoUpdateCheck: false };
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || /generate|completions|\/api\/backends/.test(url.pathname)) return route.abort();
        if (url.pathname === '/api/settings/get') {
            const response = await route.fetch(), json = await response.json();
            const settings = JSON.parse(json.settings);
            settings.firstRun = false;
            settings.extension_settings['ST-Slimmer'] = prefs;
            json.settings = JSON.stringify(settings);
            return route.fulfill({response, json});
        }
        if (url.pathname === '/api/settings/save') {
            prefs = route.request().postDataJSON().extension_settings['ST-Slimmer'];
            return route.fulfill({json: {result: 'ok'}});
        }
        return route.continue();
    });
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
        configurable: true, value: { writeText: async () => {} },
    }));
    const by = selector => page.locator(selector);
    const press = el => mobile ? el.tap() : el.click();
    const orb = by('#sts-perf-orb');
    const hub = by('#sts-hub-overlay');
    const monitor = by('[data-sts-key="performanceEnabled"]');
    const toggle = by('[data-sts-key="showPerfOrb"]');
    async function open() {
        if (page.url() === 'about:blank') await page.goto(origin);
        else await page.reload();
        await by('#sts-open-dashboard-btn').waitFor({state:'attached'});
        await page.evaluate(async path => { window.perfBox = await import(path+'performance.js'); }, base);
        await press(by('#extensions-settings-button .drawer-icon'));
        await page.waitForTimeout(500);
        if (!await by('#sts-open-dashboard-btn').isVisible()) await press(by('#st-slimmer-settings-drawer .inline-drawer-toggle'));
        await by('#sts-open-dashboard-btn').waitFor();
        const section = by('details').filter({has:monitor});
        if (!await section.evaluate(el => el.open)) await press(section.locator('summary'));
    }
    await open();
    await press(by('#sts-open-dashboard-btn'));
    await press(hub.getByText('复制诊断报告', {exact:true}));
    const toast = by('#toast-container .toast-success').filter({hasText:'诊断报告已复制'});
    await toast.waitFor();
    await page.waitForTimeout(450);
    const info = await toast.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const describe = node => [node.id, node.parentElement.tagName, getComputedStyle(node).zIndex];
        return [describe(el.parentElement), describe(document.querySelector('#sts-hub-overlay')),
            [0.1,0.5,0.9].map(y => el.contains(document.elementFromPoint(rect.x+rect.width/2, rect.y+y*rect.height)))];
    });
    console.log(width, info);
    if (process.env.SCREENSHOTS) await page.screenshot({path:'.local/after'+width+'.png'});
    assert.deepEqual(info[2], [true,true,true]);
    await press(toast);
    await toast.waitFor({state:'detached'});
    await page.evaluate(async () => {
        const {Popup} = await import('/scripts/popup.js');
        window.answer = Popup.show.confirm('原生确认', '测试');
    });
    const dialog = by('dialog.popup:modal');
    await press(dialog.locator('.popup-button-ok'));
    assert.equal(await page.evaluate(()=>window.answer), 1);
    await dialog.waitFor({state:'detached'});
    await page.evaluate(async path => {
        const {confirmModal} = await import(path+'ui-modal.js');
        window.answer = confirmModal({title:'嵌套测试',confirmText:'确认测试'});
    }, base);
    await press(page.getByText('确认测试',{exact:true}));
    assert.equal(await page.evaluate(()=>window.answer), true);
    await page.evaluate(async () => {
        const {Popup} = await import('/scripts/popup.js');
        window.answer = Popup.show.confirm('原生确认', 'Esc');
    });
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});
    await press(hub.locator('.sts-modal-close'));
    await open();
    async function state(enabled, visible) {
        await orb.waitFor({state:visible ? 'visible' : 'detached'});
        assert.equal(await monitor.isChecked(), enabled);
        assert.equal(await toggle.isDisabled(), !enabled);
        assert.equal(await toggle.isChecked(), visible);
        const result = await page.evaluate(() => {
            const {session, monitoring} = perfBox;
            const before = session.errors.size;
            dispatchEvent(new ErrorEvent('error', {message:'demo', lineno:before+1,
                filename:location.origin+'/scripts/extensions/third-party/Demo/test'+before+'.js'}));
            return [monitoring(), session.errors.size-before];
        });
        assert.deepEqual(result, [enabled, Number(enabled)]);
    }
    const flip = input => press(input.locator('..'));
    await state(true,true);
    await flip(monitor);
    await state(false,false);
    await page.waitForFunction(()=>window.perfBox.session.start===null);
    await page.waitForTimeout(1800);
    assert.equal(prefs.performanceEnabled,false);
    await open();
    await state(false,false);
    await flip(monitor);
    await state(true,true);
    await flip(toggle);
    await state(true,false);
    await flip(monitor);
    await state(false,false);
    await page.waitForTimeout(1800);
    assert.equal(prefs.showPerfOrb,false);
    await open();
    await state(false,false);
    await flip(monitor);
    await state(true,false);
    await flip(toggle);
    await state(true,true);
    console.log(width, 'passed');
}

(async () => {
    const browser = await chromium.launch({channel:'msedge'});
    try { await Promise.all([390,1280].map(width => check(browser,width))); }
    finally { await browser.close(); }
})();
