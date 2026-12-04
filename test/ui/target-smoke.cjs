/**
 * Target options panel smoke: renders the real settings page through
 * targetSettingsHtml(), feeds it a settings message built from the compiled UI
 * strings, then checks the tabs, the build command fields and the absence of
 * horizontal overflow. Screenshots land in dist/validation.
 */
const { strict: assert } = require('node:assert');
const { createServer } = require('node:http');
const { readFileSync, existsSync, mkdirSync } = require('node:fs');
const { extname, join, resolve } = require('node:path');
const { chromium } = require('playwright-core');

const root = resolve(__dirname, '..', '..');
const shotDir = join(root, 'dist', 'validation');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml' };
const { uiStrings } = require(join(root, 'out', 'src', 'strings.js'));
const { targetSettingsHtml } = require(join(root, 'out', 'src', 'targetSettingsHtml.js'));

const fixture = {
    language: 'zh-cn',
    text: uiStrings('zh-cn'),
    project: 'motion',
    path: 'D:/work/motion/Objects/motion.uvprojx',
    name: 'Debug',
    device: 'STM32F407VGTx',
    toolchain: 'ARMCC',
    product: 'ARM',
    compiler: { includePath: 'Inc', define: 'USE_HAL_DRIVER\nSTM32F407xx', undefine: '', misc: '--c99' },
    output: { directory: 'Objects\\', name: 'motion', hex: true },
    native: {
        paths: [
            { id: 'listingDirectory', label: 'listingDirectory', kind: 'directory', value: 'Listings\\' },
            { id: 'linkerFile', label: 'scatterFile', kind: 'file', value: 'motion.sct' }
        ],
        memory: [
            { fields: [{ id: 'useTargetMemory', label: 'useTargetMemory', kind: 'boolean', value: true }] },
            { name: 'IROM1', section: 'internalRom', fields: [
                { id: 'IROM1-start', label: 'memoryStart', kind: 'address', value: '0x08000000' },
                { id: 'IROM1-size', label: 'memorySize', kind: 'address', value: '0x00100000' },
                { id: 'IROM1-enabled', label: 'memoryEnabled', kind: 'boolean', value: true }
            ] }
        ],
        commands: [
            { id: 'beforeBuildEnabled', label: 'beforeBuildEnabled', kind: 'boolean', value: false },
            { id: 'beforeBuildCommand', label: 'beforeBuildCommand', kind: 'text', value: '' },
            { id: 'afterBuildEnabled', label: 'afterBuildEnabled', kind: 'boolean', value: false },
            { id: 'afterBuildCommand', label: 'afterBuildCommand', kind: 'text', value: '' }
        ]
    }
};

(async () => {
    let origin = '';
    const icon = () => 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E';
    const page = () => targetSettingsHtml({
        nonce: 'smoke', source: origin, css: `${origin}/media/target-settings.css`,
        panelCss: `${origin}/out/webview/src/webview/shared/panel.css`,
        baseCss: `${origin}/out/webview/src/webview/shared/base.css`,
        js: `${origin}/media/target-settings.js`, textJs: `${origin}/media/settings-text.js`,
        saveIcon: icon('save.svg'), undoIcon: icon('undo-2.svg'), folderOpenIcon: icon('folder-open.svg'),
        folderPlusIcon: icon('folder-plus.svg'), chevronIcon: icon('chevron-down.svg')
    });
    const http = createServer((request, response) => {
        const url = decodeURIComponent((request.url ?? '/').split('?')[0]);
        if (url === '/favicon.ico') { response.writeHead(204).end(); return; }
        if (url === '/__target__.html') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            response.end(page());
            return;
        }
        const file = join(root, url);
        if (!file.startsWith(root) || !existsSync(file)) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
        response.end(readFileSync(file));
    });
    await new Promise(done => http.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${http.address().port}`;

    const browser = await chromium.launch({ channel: 'msedge' });
    const browserPage = await browser.newPage({ viewport: { width: 900, height: 760 } });
    const failures = [];
    browserPage.on('pageerror', error => failures.push(String(error)));
    await browserPage.addInitScript(() => {
        window.acquireVsCodeApi = () => ({
            postMessage: () => undefined,
            getState: () => ({}),
            setState: () => undefined
        });
    });
    await browserPage.goto(`${origin}/__target__.html`, { waitUntil: 'load' });
    await browserPage.evaluate(data => window.postMessage({ type: 'settings', ...data }, '*'), fixture);
    await browserPage.waitForSelector('.ku-tab');
    assert.equal(await browserPage.locator('.ku-tab').count(), 4, 'four option tabs');
    assert.equal(await browserPage.locator('.ku-tab-active').count(), 1, 'exactly one active tab');
    await browserPage.screenshot({ path: join(shotDir, 'target-compiler-dark.png') });
    await browserPage.locator('.ku-tab').nth(3).click();
    await browserPage.waitForSelector('#build-commands [data-field]');
    assert.ok(await browserPage.locator('#build-commands [data-field]').count() >= 4, 'build command fields render');
    await browserPage.screenshot({ path: join(shotDir, 'target-output-dark.png') });
    for (const [index, name] of [[1, 'paths'], [2, 'memory']]) {
        await browserPage.locator('.ku-tab').nth(index).click();
        await browserPage.waitForSelector(`#${name}:not([hidden])`);
        await browserPage.screenshot({ path: join(shotDir, `target-${name}-dark.png`), fullPage: true });
    }    const overflow = await browserPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
    assert.deepEqual(failures, [], `page errors: ${failures.join('; ')}`);
    mkdirSync(shotDir, { recursive: true });
    console.log('target-smoke OK');
    await browser.close();
    http.close();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
