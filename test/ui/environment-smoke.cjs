/**
 * Environment panel smoke (Lit migration): grouped left navigation by tool
 * kind, ready/total pill, locate/fix action messages and the recheck button.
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
    installation: 'C:/Keil_v5',
    rows: [
        { id: 'uv4', label: 'Keil uVision', kind: 'uv4', status: 'ready', path: 'C:/Keil_v5/UV4/UV4.exe', version: '5.38', source: '设置' },
        { id: 'compiler', label: 'Compiler', kind: 'compiler', status: 'ready', path: 'C:/Keil_v5/ARM/ARMCC/bin/armcc.exe', version: '5.06' },
        { id: 'python', label: 'Python', kind: 'python', status: 'missing', detail: 'python not found', action: 'keilUtility.pythonSettings' },
        { id: 'pyocd', label: 'pyOCD', kind: 'pyocd', status: 'unchecked', detail: 'Python unavailable' },
        { id: 'arm-none-eabi-gdb', label: 'Arm GNU Debugger', kind: 'gdb', status: 'ready', path: 'C:/tools/gdb.exe', version: '13.2' },
        { id: 'flash-openocd-server', label: 'OpenOCD (Flash)', kind: 'openocd', status: 'error', path: 'C:/tools/openocd.exe',
            detail: 'The tool check timed out.', action: 'keilUtility.openocdPath' },
        { id: 'cortex-debug', label: 'Cortex-Debug', kind: 'gdb', status: 'ready', version: '1.12.1' }
    ]
};

(async () => {
    let origin = '';
    const messages = JSON.stringify(webviewMessages('environment', 'zh-cn')).replace(/</g, '\\u003c');
    const html = () => `<!doctype html><html><head><meta charset="utf-8">
        <link rel="stylesheet" href="${origin}/environment/index.css">
        <link rel="stylesheet" href="${origin}/assets/codicon.css">
        <style>:root{color-scheme:dark;--vscode-font-family:"Segoe UI",sans-serif;--vscode-font-size:13px;
        --vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;
        --vscode-button-background:#0e639c;--vscode-button-foreground:#ffffff;--vscode-focusBorder:#007fd4;
        --vscode-list-hoverBackground:rgba(255,255,255,.08);--vscode-list-activeSelectionBackground:#04395e;
        --vscode-list-activeSelectionForeground:#ffffff;--vscode-panel-border:#454545;
        --vscode-sideBar-background:#252526;--vscode-sideBarSectionHeader-foreground:#bbbbbb;
        --vscode-editorWidget-background:#252526;--vscode-editorWidget-border:#454545}
        body{margin:0}</style>
        </head><body class="ku-environment"><div id="root"></div>
        <script type="application/json" id="ku-messages">${messages}</script>
        <script src="${origin}/environment/index.js"></script></body></html>`;
    const http = createServer((request, response) => {
        const url = decodeURIComponent((request.url ?? '/').split('?')[0]);
        if (url === '/favicon.ico') { response.writeHead(204).end(); return; }
        if (url === '/__env__.html') {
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
    origin = `http://127.0.0.1:${http.address().port}`;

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
    await page.goto(`${origin}/__env__.html`, { waitUntil: 'load' });
    const topHeading = page.locator('.page-title');
    const loadingTitle = await topHeading.textContent();
    await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), fixture);
    await page.waitForSelector('.ku-env-row');

    // Missing optional tools must not downgrade a build-ready installation.
    const navIds = await page.$$eval('.ku-nav-item', nodes => nodes.map(node => node.getAttribute('data-page-id')));
    assert.deepEqual(navIds, ['overview', 'build', 'flash', 'debugger', 'optional'], `group nav: ${navIds.join(',')}`);
    assert.equal(await page.locator('.ku-env-row').count(), 7, 'overview shows every row');
    const pill = await page.locator('.ku-header-actions .status').textContent();
    assert.ok(pill.includes('2/2'), `build requirements only, got "${pill}"`);
    assert.equal(await page.locator('.ku-env-card').count(), 4);
    await page.locator('.ku-env-row').first().getByRole('button', { name: '复制路径' }).click();
    assert.ok(await page.evaluate(() => window.__posted.some(m => m.type === 'copy' && m.path === 'C:/Keil_v5/UV4/UV4.exe')));
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, 'environment-overview-zh.png') });

    // Group page filters rows and shows the group count badge.
    await page.click('.ku-nav-item[data-page-id="debugger"]');
    await page.waitForSelector('.ku-env-row');
    assert.deepEqual([loadingTitle, await topHeading.textContent()], ['环境与工具', '环境与工具'],
        'the localized environment navigation title remains fixed when a tool group is selected');
    assert.equal(await page.locator('.ku-env-row').count(), 2, 'debugger group shows gdb + cortex-debug');
    const count = await page.locator('.ku-nav-item[data-page-id="debugger"] .ku-nav-count').textContent();
    assert.equal(count, '2/2', 'debugger group count badge');

    // Locate / fix / recheck messages keep the host protocol.
    await page.click('.ku-nav-item[data-page-id="optional"]');
    await page.waitForSelector('.ku-env-row');
    await page.locator('.ku-env-actions button', { hasText: '打开设置' }).click();
    await page.click('#ku-env-recheck');
    const posted = await page.evaluate(() => window.__posted);
    assert.ok(posted.some(m => m.type === 'command' && m.command === 'keilUtility.pythonSettings'), 'fix command posted');
    assert.ok(posted.some(m => m.type === 'refresh'), 'recheck posted');
    assert.ok(posted.some(m => m.type === 'ready'), 'ready handshake');

    await page.click('.ku-nav-item[data-page-id="flash"]');
    const openOcd = page.locator('.ku-env-row').filter({ hasText: 'OpenOCD (Flash)' });
    const pathVisible = await openOcd.getByText('C:/tools/openocd.exe').isVisible();
    const detailVisible = await openOcd.getByText('The tool check timed out.').isVisible();

    const missingTools = [
        ['openocd', 'OpenOCD (Flash)', '安装 OpenOCD'],
        ['pyocd', 'pyOCD', '安装 pyOCD'],
        ['jlink', 'J-Link (Flash)', '下载 J-Link']
    ];
    const installableView = { ...fixture, rows: [
        ...fixture.rows.filter(row => !['openocd', 'pyocd'].includes(row.kind)),
        ...missingTools.map(([backend, label]) => ({
            id: `missing-${backend}`, label, kind: backend, status: 'missing',
            installBackend: backend, action: `test.settings.${backend}`
        }))
    ] };
    await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), installableView);
    await page.getByText('J-Link (Flash)', { exact: true }).waitFor();
    for (const [, label, button] of missingTools) {
        const row = page.locator('.ku-env-row').filter({ has: page.getByText(label, { exact: true }) });
        const install = row.getByRole('button', { name: button, exact: true });
        assert.ok(await install.isVisible(), `${button} appears on the corresponding missing tool`);
        assert.ok(await row.getByRole('button', { name: '打开设置', exact: true }).isVisible());
        await install.click();
    }
    const installs = await page.evaluate(() => window.__posted.filter(message => message.type === 'install'));
    assert.deepEqual(installs, missingTools.map(([backend]) => ({ type: 'install', backend })));
    await page.setViewportSize({ width: 320, height: 760 });
    await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), { ...installableView, rows:
        installableView.rows.map(row => row.installBackend === 'openocd'
            ? { ...row, installing: true, path: 'C:/tools/openocd.exe' } : row)
    });
    const installing = openOcd.getByRole('button', { name: '正在安装 OpenOCD…', exact: true });
    assert.ok(await installing.isDisabled({ timeout: 3000 }));
    assert.ok(await openOcd.getByRole('button', { name: '打开设置', exact: true }).isEnabled());
    const rowLayout = await openOcd.evaluate(row => ({
        width: row.querySelector('.ku-env-body').getBoundingClientRect().width,
        overflow: row.scrollWidth - row.clientWidth
    }));
    assert.ok(rowLayout.width > 100 && rowLayout.overflow <= 0, `narrow tool row still fits its text and actions: ${JSON.stringify(rowLayout)}`);
    await page.setViewportSize({ width: 900, height: 760 });

    await page.click('.ku-nav-item[data-page-id="debugger"]');
    await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), { ...fixture, rows: [], checking: true });
    await page.getByText('正在读取环境…').waitFor();
    await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), fixture);
    await page.waitForSelector('.ku-nav-item[data-page-id="debugger"][aria-selected="true"]');
    assert.equal(await page.locator('.ku-env-row').count(), 2, 'automatic checks restore the selected group when its tools remain');

    for (const language of ['en', 'zh-cn']) {
        const messages = webviewMessages('environment', language);
        await page.evaluate(message => window.postMessage(message, '*'), {
            type: 'data', data: { ...fixture, language }, messages
        });
        await page.waitForFunction(lang => document.documentElement.lang === lang, language, { timeout: 3000 });
        assert.equal(await topHeading.textContent(), messages.title);
        assert.ok(await page.getByRole('button', { name: messages.recheck }).isVisible());
        assert.equal(await page.locator('.ku-nav-item[aria-selected="true"]').getAttribute('data-page-id'), 'debugger');
    }

    const remaining = fixture.rows.filter(row => row.kind !== 'gdb');
    await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), { ...fixture, rows: remaining });
    await page.waitForSelector('.ku-nav-item[data-page-id="debugger"]', { state: 'detached' });
    assert.deepEqual({
        pathVisible, detailVisible,
        overviewSelected: await page.locator('.ku-nav-item[data-page-id="overview"]').getAttribute('aria-selected'),
        overviewRowCount: await page.locator('.ku-env-row').count()
    }, {
        pathVisible: true, detailVisible: true, overviewSelected: 'true', overviewRowCount: 5
    }, 'tool errors stay visible and a removed group falls back to the Overview content');

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
    assert.deepEqual(failures, [], `page errors: ${failures.join('; ')}`);
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, 'environment-dark.png') });
    console.log('environment-smoke OK');
    await browser.close();
    http.close();
})().catch(error => { console.error(error); process.exit(1); });
