/**
 * Flash & debug panel smoke (Lit migration): serves the compiled bundle over
 * HTTP, injects the host text bundle + a state message, and checks the six nav
 * pages, the vscode-single-select backend switch and the action protocol.
 * Screenshots land in dist/validation.
 */
const { strict: assert } = require('node:assert');
const { createServer } = require('node:http');
const { readFileSync, existsSync, mkdirSync } = require('node:fs');
const { extname, join, resolve } = require('node:path');
const { chromium } = require('playwright-core');
const { webviewMessages } = require('../../out/src/webviewText.js');

const root = resolve(__dirname, '..', '..');
const out = join(root, 'out', 'webview');
const shotDir = join(root, 'dist', 'validation');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.ttf': 'font/ttf' };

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
    probe: { scanning: false, probes: [], detecting: false },
    debug: {
        launch: { label: 'Cortex-Debug (pyOCD)', reason: '缺少 launch.json，可一键写入', enabled: false },
        attach: { label: '附加到运行中的目标', enabled: true }
    }
};

(async () => {
    let origin = '';
    const messages = JSON.stringify(webviewMessages('flash', 'zh-cn')).replace(/</g, '\\u003c');
    const html = () => `<!doctype html><html><head><meta charset="utf-8">
        <link rel="stylesheet" href="${origin}/flash/index.css">
        <link rel="stylesheet" href="${origin}/assets/codicon.css">
        <style>:root{color-scheme:dark;--vscode-font-family:"Segoe UI",sans-serif;--vscode-font-size:13px;
        --vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;
        --vscode-input-background:#3c3c3c;--vscode-input-foreground:#cccccc;--vscode-textLink-foreground:#3794ff;
        --vscode-button-background:#0e639c;--vscode-button-foreground:#ffffff;--vscode-focusBorder:#007fd4;
        --vscode-list-hoverBackground:rgba(255,255,255,.08);--vscode-list-activeSelectionBackground:#04395e;
        --vscode-list-activeSelectionForeground:#ffffff;--vscode-panel-border:#454545;
        --vscode-sideBar-background:#252526;--vscode-sideBarSectionHeader-foreground:#bbbbbb;
        --vscode-editorWidget-background:#252526;--vscode-editorWidget-border:#454545;
        --vscode-dropdown-background:#3c3c3c;--vscode-dropdown-foreground:#cccccc;--vscode-dropdown-border:#454545}
        body{margin:0}</style>
        </head><body class="ku-flash"><div id="root"></div>
        <script type="application/json" id="ku-messages">${messages}</script>
        <script src="${origin}/flash/index.js"></script></body></html>`;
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
    await page.evaluate(data => window.postMessage({ type: 'data', data, epoch: '1' }, '*'), fixture);
    await page.waitForSelector('.ku-card');
    if (failures.length) console.error('page errors:', failures);

    assert.equal(await page.locator('.ku-nav-item').count(), 6, 'six nav items');
    assert.ok(await page.locator('.ku-card').count() >= 1, 'overview renders cards');
    await page.screenshot({ path: join(shotDir, 'flash-debug-overview-dark.png') });
    assert.equal(await page.locator('button.ku-button-primary').count(), 1, 'one primary flash action');
    await page.locator('.ku-nav-item[data-page-id="build"]').click();
    await page.waitForSelector('.ku-card');
    assert.ok(await page.locator('.ku-button-primary').count() >= 1, 'compile tab offers a primary build action');
    assert.equal(await page.locator('.ku-badge-warn').count(), 1, 'build result badge');
    assert.ok(await page.locator('.ku-kv').count() >= 2, 'build metrics render');
    await page.screenshot({ path: join(shotDir, 'flash-debug-build-dark.png') });
    await page.locator('.ku-nav-item[data-page-id="flash"]').click();
    await page.waitForSelector('.ku-detect-row');
    const rows = await page.locator('.ku-detect-row').count();
    assert.ok(rows >= 5, `connection rows render (${rows})`);
    const backend = page.locator('#ku-backend-select');
    assert.equal(await backend.evaluate(node => node.value), 'pyocd', 'backend select reflects the state');
    assert.equal(await backend.locator('vscode-option').count(), 4, 'every backend is offered');
    await backend.locator('.select-face').click();
    await page.locator('#ku-backend-select li.option', { hasText: 'OPENOCD' }).click();
    assert.ok(await page.evaluate(() => window.__posted.some(message =>
        message.action === 'setFlashBackend' && message.value === 'openocd')), 'backend change is posted');
    await page.screenshot({ path: join(shotDir, 'flash-debug-flash-dark.png') });
    await page.locator('.ku-nav-item[data-page-id="probe"]').click();
    await page.waitForSelector('.ku-card');
    assert.ok(await page.locator('.ku-card').count() >= 2, 'probe tab renders probe and chip cards');
    await page.screenshot({ path: join(shotDir, 'flash-debug-probe-dark.png') });
    await page.locator('.ku-nav-item[data-page-id="debug"]').click();
    await page.waitForSelector('.ku-debug-card');
    assert.equal(await page.locator('.ku-debug-card').count(), 2, 'launch and attach cards');
    assert.ok(await page.locator('button', { hasText: '一键调试' }).count() >= 1, 'quick debug action is offered');
    await page.screenshot({ path: join(shotDir, 'flash-debug-debug-dark.png') });
    await page.locator('.ku-nav-item[data-page-id="output"]').click();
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
