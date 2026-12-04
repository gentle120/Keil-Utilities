/**
 * Flash & debug panel smoke: serves the compiled webview bundle over HTTP,
 * injects a state message and checks the five sections render without a
 * horizontal overflow. Screenshots land in dist/validation.
 */
const { strict: assert } = require('node:assert');
const { createServer } = require('node:http');
const { readFileSync, existsSync, mkdirSync } = require('node:fs');
const { extname, join, resolve } = require('node:path');
const { chromium } = require('playwright-core');

const root = resolve(__dirname, '..', '..');
const out = join(root, 'out', 'webview');
const shotDir = join(root, 'dist', 'validation');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8' };

const fixture = {
    language: 'zh-cn',
    revision: 7,
    project: { name: 'motion', path: 'D:/work/motion/Objects/motion.uvprojx', target: 'Debug', device: 'STM32F407VGTx', toolchain: 'ARMCC', multipleTargets: false },
    idle: true,
    firmware: { name: 'motion.axf', path: 'D:/work/motion/Objects/motion.axf', provenance: 'old', reason: '固件比源文件旧' },
    build: { enabled: true, result: 'warnings', label: '编译成功（1 警告）', summary: '0 错误 · 1 警告', elapsed: '4.2 s', metrics: [{ label: 'Flash', value: '40.3 KB' }, { label: 'RAM', value: '18.5 KB' }], artifacts: [{ name: 'motion.axf', path: 'D:/work/motion/Objects/motion.axf' }] },
    connection: {
        backend: 'pyocd', backends: ['uv4', 'pyocd', 'openocd', 'jlink'],
        probe: 'CMSIS-DAP (E6624A8D)', chip: 'STM32F407VGTx',
        rows: [{ label: '传输', value: 'SWD' }, { label: '速率', value: '4 MHz' }],
        reason: '探针被占用，先关闭调试会话', canProgram: false, canBuildAndProgram: true
    },
    debug: {
        launch: { label: 'Cortex-Debug (pyOCD)', reason: '缺少 launch.json，可一键写入', enabled: false },
        attach: { label: '附加到运行中的目标', enabled: true }
    }
};

(async () => {
    let origin = '';
    const html = () => `<!doctype html><html><head><meta charset="utf-8">
        <link rel="stylesheet" href="${origin}/src/webview/shared/base.css">
        <link rel="stylesheet" href="${origin}/src/webview/shared/panel.css">
        <style>:root { --vscode-font-size: 13px; }</style>
        </head><body class="ku-flash"><script type="module" src="${origin}/src/webview/flash/index.js"></script></body></html>`;
    const http = createServer((request, response) => {
        const url = decodeURIComponent((request.url ?? '/').split('?')[0]);
        if (url === '/favicon.ico') { response.writeHead(204).end(); return; }
        if (url === '/__flash__.html') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            response.end(html());
            return;
        }
        const file = join(out, url);
        if (!file.startsWith(out) || !existsSync(file)) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
        response.end(readFileSync(file));
    });
    await new Promise(done => http.listen(0, '127.0.0.1', done));
    const port = http.address().port;
    origin = `http://127.0.0.1:${port}`;

    const browser = await chromium.launch({ channel: 'msedge' });
    const page = await browser.newPage({ viewport: { width: 900, height: 760 } });
    const failures = [];
    page.on('pageerror', error => failures.push(String(error)));
    await page.addInitScript(() => {
        window.__posted = [];
        window.acquireVsCodeApi = () => ({
            postMessage: message => window.__posted.push(message),
            getState: () => ({}),
            setState: () => undefined
        });
    });
    await page.goto(`${origin}/__flash__.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__posted.length > 0);
    await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), fixture);
    await page.waitForSelector('.ku-card');
    if (failures.length) console.error('page errors:', failures);

    assert.equal(await page.locator('.ku-tab').count(), 6, 'six tabs');
    assert.ok(await page.locator('.ku-card').count() >= 1, 'overview renders cards');
    await page.screenshot({ path: require('node:path').join(require('node:path').resolve(__dirname, '..', '..'), 'dist', 'validation', 'flash-debug-overview-dark.png') });
    assert.equal(await page.locator('button.ku-button-primary').count(), 1, 'one primary flash action');
    await page.locator('.ku-tab').nth(1).click();
    await page.waitForSelector('.ku-card');
    assert.ok(await page.locator('.ku-button-primary').count() >= 1, 'compile tab offers a primary build action');
    assert.equal(await page.locator('.ku-badge-warn').count(), 1, 'build result badge');
    assert.ok(await page.locator('.ku-kv').count() >= 2, 'build metrics render');
    await page.screenshot({ path: require('node:path').join(require('node:path').resolve(__dirname, '..', '..'), 'dist', 'validation', 'flash-debug-build-dark.png') });
    await page.locator('.ku-tab').nth(2).click();
    await page.waitForSelector('.ku-detect-row');
    const rows = await page.locator('.ku-detect-row').count();
    assert.ok(rows >= 5, `connection rows render (${rows})`);
    const backend = page.locator('.ku-select');
    assert.equal(await backend.inputValue(), 'pyocd', 'backend select reflects the state');
    assert.equal(await backend.locator('option').count(), 4, 'every backend is offered');
    await backend.selectOption('openocd');
    assert.ok(await page.evaluate(() => window.__posted.some(message =>
        message.action === 'setFlashBackend' && message.value === 'openocd')), 'backend change is posted');
    await page.screenshot({ path: require('node:path').join(require('node:path').resolve(__dirname, '..', '..'), 'dist', 'validation', 'flash-debug-flash-dark.png') });
    await page.locator('.ku-tab').nth(3).click();
    await page.waitForSelector('.ku-card');
    assert.ok(await page.locator('.ku-card').count() >= 2, 'probe tab renders probe and chip cards');
    await page.screenshot({ path: require('node:path').join(require('node:path').resolve(__dirname, '..', '..'), 'dist', 'validation', 'flash-debug-probe-dark.png') });
    await page.locator('.ku-tab').nth(4).click();
    await page.waitForSelector('.ku-debug-card');
    assert.equal(await page.locator('.ku-debug-card').count(), 2, 'launch and attach cards');
    assert.ok(await page.locator('button', { hasText: '一键调试' }).count() >= 1, 'quick debug action is offered');
    await page.screenshot({ path: require('node:path').join(require('node:path').resolve(__dirname, '..', '..'), 'dist', 'validation', 'flash-debug-debug-dark.png') });
    await page.locator('.ku-tab').nth(5).click();
    await page.waitForSelector('.ku-page .ku-card');
    assert.equal(await page.locator('.ku-card').count(), 1, 'output tab shows one card');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
    assert.ok(await page.evaluate(() => window.__posted.some(message => message.type === 'ready')), 'ready handshake');
    assert.deepEqual(failures, [], `page errors: ${failures.join('; ')}`);

    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, 'flash-debug-dark.png'), fullPage: true });
    console.log(`flash-smoke: rows=${rows}`);
    await browser.close();
    http.close();
    console.log('flash-smoke OK');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
