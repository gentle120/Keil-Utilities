const { strict: assert } = require('node:assert');
const { resolve } = require('node:path');
const { chromium } = require('playwright-core');
const { inspectSourceOptions, sourcePanelData } = require('../../out/src/sourceOptions');
const { translate } = require('../../out/src/strings');

(async () => {
    const path = resolve('a very long path'.repeat(18), 'main.c');
    const target = {
        name: 'Debug', product: 'ARM', toolchain: 'AC6', armCpu: 'Cortex-M4',
        groups: [{ name: 'App', files: [{ name: 'main.c', path }] }],
        controls: { define: 'DEBUG', native: { Optim: '4' }, includePath: 'include' }
    };
    const inspection = inspectSourceOptions({ path: resolve('board.uvprojx') }, target,
        { group: 0, file: 0 }, () => undefined, { armclang: resolve('bin/armclang.exe') });
    assert.equal(typeof sourcePanelData, 'function', 'source preview must supply a webview model');
    const browser = await chromium.launch({ channel: 'msedge' });
    try {
        const page = await browser.newPage();
        page.setDefaultTimeout(3500);
        const errors = [];
        page.on('pageerror', error => errors.push(String(error)));
        for (const [language, width] of [['zh-CN', 340], ['en', 1080]]) {
            const data = sourcePanelData(inspection, key => translate(language, key), language);
            await page.setViewportSize({ width, height: 780 });
            await page.goto('about:blank');
            await page.setContent('<div id="root"></div>');
            await page.evaluate(() => {
                window.posted = [];
                window.acquireVsCodeApi = () => ({
                    postMessage: msg => window.posted.push(msg),
                    setState: state => { window.saved = state; },
                    getState: () => window.saved
                });
            });
            await page.addStyleTag({ path: 'out/webview/source/index.css' });
            const load = async () => {
                await page.addScriptTag({ path: 'out/webview/source/index.js' });
                await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), data);
                await page.getByRole('tablist').waitFor();
            };
            await load();
            await page.getByText('-O3', { exact: true }).waitFor();
            await page.getByRole('button', { name: data.copy + ' ' + path, exact: true }).first().click();
            await page.getByRole('button', { name: data.reveal + ' ' + path, exact: true }).first().click();
            assert.deepEqual(await page.evaluate(() => window.posted.slice(-2).map(msg => msg.type)), ['copy', 'reveal']);
            for (const tab of await page.getByRole('tab').all()) {
                await tab.click();
                assert.ok(await page.locator('main').evaluate(main => main.scrollWidth <= main.clientWidth + 1));
            }
            await page.getByRole('tab').first().focus();
            await page.keyboard.press('ArrowRight');
            const saved = await page.evaluate(() => window.saved);
            assert.equal(saved.page, data.pages[1].id);
            await page.evaluate(() => document.querySelector('#root').replaceChildren(document.createElement('ku-source-app')));
            await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), data);
            await page.getByRole('tab', { selected: true, name: data.pages[1].label }).waitFor();
        }
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
