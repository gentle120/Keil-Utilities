/**
 * Frontend edge-case probe (Lit panels): cross-tab invalid-save focus, report
 * state preservation across data refresh, notice/export protocol, keyboard
 * navigation and narrow-viewport overflow for every panel.
 */
const { createServer } = require('node:http');
const { readFileSync, existsSync, mkdirSync } = require('node:fs');
const { extname, join, resolve } = require('node:path');
const { chromium } = require('playwright-core');
const { webviewMessages } = require('../../out/src/webviewText.js');
const { uiStrings } = require('../../out/src/strings');

const root = resolve(__dirname, '..', '..');
const out = join(root, 'out', 'webview');
const shot = join(root, 'dist', 'validation');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.ttf': 'font/ttf' };

const THEME = `:root{color-scheme:dark;--vscode-font-family:"Segoe UI",sans-serif;--vscode-font-size:13px;
--vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;
--vscode-input-background:#3c3c3c;--vscode-input-foreground:#cccccc;--vscode-textLink-foreground:#3794ff;
--vscode-button-background:#0e639c;--vscode-button-foreground:#ffffff;--vscode-focusBorder:#007fd4;
--vscode-list-hoverBackground:rgba(255,255,255,.08);--vscode-list-activeSelectionBackground:#04395e;
--vscode-list-activeSelectionForeground:#ffffff;--vscode-panel-border:#454545;
--vscode-sideBar-background:#252526;--vscode-sideBarSectionHeader-foreground:#bbbbbb;
--vscode-editorWidget-background:#252526;--vscode-editorWidget-border:#454545;
--vscode-dropdown-background:#3c3c3c;--vscode-dropdown-foreground:#cccccc;--vscode-dropdown-border:#454545;
--vscode-settings-headerBorder:#474747;--vscode-settings-modifiedItemIndicator:#0c7d9d;
--vscode-input-border:#5a5a5a;--vscode-errorForeground:#f48771;--vscode-testing-iconPassed:#89d185;
--vscode-editorWarning-foreground:#cca700}body{margin:0}`;

const reportFixture = {
    language: 'zh-cn', revision: 1,
    project: { name: 'motion', path: 'D:\\demo\\motion', target: 'Debug', device: 'STM32F407VG', toolchain: 'ARMCC5' },
    outputDirectory: 'D:\\demo\\motion\\Objects', listingDirectory: 'D:\\demo\\motion\\Listings',
    build: { result: 'success', errors: 0, warnings: 0, hasTotals: true },
    diagnostics: [], units: [], phases: [], artifacts: [], notes: [], generatedAt: Date.now(),
    memory: {
        format: 'armlink', source: 'm.map', warnings: [],
        regions: [
            { id: 'rom', label: 'Flash', used: 30000, total: 1048576, segments: [{ label: 'Code', size: 30000 }] },
            { id: 'ram', label: 'RAM', used: 17000, total: 196608, segments: [{ label: 'ZI', size: 17000 }] }
        ],
        nodes: {
            rom: [{ name: 'src', size: 30000, children: [{ name: 'motor.c', size: 18000 }, { name: 'main.c', size: 12000 }] }],
            ram: [{ name: 'bss', size: 17000, children: [{ name: 'stack', size: 4096 }] }]
        },
        modules: [], sections: []
    }
};

const settingsFixture = {
    type: 'settings', language: 'en', text: uiStrings('en'), product: 'ARM',
    project: 'Motion', path: 'D:\\Board\\Motion.uvprojx', name: 'Debug', device: 'STM32F4', toolchain: 'AC6',
    compiler: { includePath: '../Drivers', define: 'A', undefine: '', misc: '-Wall' },
    output: { directory: '.\\Objects', name: 'fw', hex: true },
    native: {
        paths: [], commands: [],
        memory: [{
            name: 'IROM1', section: 'internalRom', fields: [
                { id: 'IROM1-start', label: 'memoryStart', kind: 'address', value: '0x08000000' },
                { id: 'IROM1-size', label: 'memorySize', kind: 'address', value: '0x10000' }
            ]
        }]
    }
};

function serve() {
    const server = createServer((request, response) => {
        const url = decodeURIComponent((request.url ?? '/').split('?')[0]);
        if (url === '/favicon.ico') { response.writeHead(204).end(); return; }
        const match = /^\/__(\w+)__\.html$/.exec(url);
        if (match) {
            const panel = match[1];
            const messages = JSON.stringify({
                ...(panel === 'settings' ? uiStrings('en') : webviewMessages(panel, 'zh-cn')),
                loading: 'Loading…', 'init-timeout': 'Timed out.'
            }).replace(/</g, '\\u003c');
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            response.end(`<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/${panel}/index.css"><link rel="stylesheet" href="/assets/codicon.css">
<style>${THEME}</style></head><body class="ku-${panel}"><div id="root"></div>
<script type="application/json" id="ku-messages">${messages}</script>
<script src="/${panel}/index.js"></script></body></html>`);
            return;
        }
        const file = join(out, url);
        if (!file.startsWith(out) || !existsSync(file)) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
        response.end(readFileSync(file));
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function openPanel(browser, server, panel, width = 980) {
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.addInitScript(() => {
        window.__posted = [];
        window.__state = undefined;
        window.__KU_DISABLE_AUTOSAVE__ = true;
        window.acquireVsCodeApi = () => ({
            postMessage: message => window.__posted.push(message),
            getState: () => window.__state,
            setState: value => { window.__state = value; }
        });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/__${panel}__.html`);
    return { page, errors };
}

const overflow = page => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

(async () => {
    mkdirSync(shot, { recursive: true });
    const server = await serve();
    const browser = await chromium.launch({ channel: 'msedge' });
    const failures = [];
    const check = (cond, label) => { if (!cond) failures.push(label); };
    try {
        // --- Report: state preservation across refresh, notice, export, keys ---
        {
            const { page, errors } = await openPanel(browser, server, 'report');
            await page.waitForSelector('.ku-nav-item');
            await page.evaluate(d => window.postMessage({ type: 'data', data: d }, '*'), reportFixture);
            await page.waitForSelector('.ku-bar');
            await page.click('.ku-nav-item[data-page-id="memory"]');
            await page.waitForSelector('.ku-arc');
            // Expand a node, select it, type a query, switch mode to RAM.
            await page.click('.ku-tree-row[data-key="/rom/src"] .ku-tree-label');
            await page.fill('.ku-search', 'motor');
            await page.click('.ku-tabs .ku-tab:nth-child(2)'); // RAM
            await page.waitForTimeout(100);
            const beforeMode = await page.$eval('.ku-tabs .ku-tab-active', n => n.textContent);
            // Refresh data (new object, same content) — mode/query must survive.
            await page.evaluate(d => window.postMessage({ type: 'data', data: { ...d, revision: 2 } }, '*'), reportFixture);
            await page.waitForTimeout(150);
            const afterMode = await page.$eval('.ku-tabs .ku-tab-active', n => n.textContent);
            check(beforeMode === afterMode && afterMode === 'RAM', `memory mode preserved across refresh (${beforeMode}->${afterMode})`);
            check(await page.$eval('.ku-search', n => n.value) === 'motor', 'memory query preserved across refresh');
            // Notice clears stale data.
            await page.evaluate(() => window.postMessage({ type: 'notice', message: 'no target' }, '*'));
            await page.waitForSelector('.empty-state');
            check((await page.textContent('.empty-state-title')).includes('no target'), 'notice replaces stale report');
            // Export posts current tab.
            await page.evaluate(d => window.postMessage({ type: 'data', data: d }, '*'), reportFixture);
            await page.waitForSelector('.ku-nav-item[data-page-id="log"]');
            await page.click('.ku-nav-item[data-page-id="log"]');
            await page.locator('.ku-header-actions').getByRole('button', { name: /导出/ }).click();
            const posted = await page.evaluate(() => window.__posted);
            check(posted.some(m => m.type === 'export' && m.tab === 'log'), 'export posts active tab');
            // Keyboard Home/End.
            await page.focus('.ku-nav-item[data-page-id="log"]');
            await page.keyboard.press('Home');
            check(await page.$eval('.ku-nav-item[aria-selected="true"]', n => n.dataset.pageId) === 'overview', 'Home selects first page');
            await page.keyboard.press('End');
            check(await page.$eval('.ku-nav-item[aria-selected="true"]', n => n.dataset.pageId) === 'log', 'End selects last page');
            check(await overflow(page) <= 1, 'report no horizontal overflow');
            check(errors.length === 0, `report page errors: ${errors.join(';')}`);
            await page.close();
        }
        // --- Settings: cross-tab invalid save jumps to the offending field ---
        {
            const { page, errors } = await openPanel(browser, server, 'settings', 1030);
            await page.waitForFunction(() => window.__posted.length > 0);
            await page.evaluate(d => window.postMessage(d, '*'), { ...settingsFixture, resetDraft: true });
            await page.waitForSelector('.ku-nav-item[data-page-id="overview"][aria-selected="true"]');
            await page.click('.ku-nav-item[data-page-id="compiler"]');
            await page.waitForSelector('#define');
            // Make a memory address invalid, return to the compiler tab, then
            // Ctrl+S must switch back to memory and focus the bad field.
            await page.click('.ku-nav-item[data-page-id="memory"]');
            await page.waitForSelector('#IROM1-size');
            await page.fill('#IROM1-size', '0x100000000');
            await page.click('.ku-nav-item[data-page-id="compiler"]');
            await page.waitForSelector('.ku-nav-item[data-page-id="compiler"][aria-selected="true"]');
            await page.keyboard.press('Control+s');
            await page.waitForTimeout(150);
            const active = await page.$eval('.ku-nav-item[aria-selected="true"]', n => n.dataset.pageId);
            check(active === 'memory', `invalid save switches to memory tab (got ${active})`);
            const focused = await page.evaluate(() => document.activeElement?.id);
            check(focused === 'IROM1-size', `invalid save focuses bad field (got ${focused})`);
            check(errors.length === 0, `settings page errors: ${errors.join(';')}`);
            await page.close();
        }
        // --- Narrow viewport overflow for every panel ---
        for (const panel of ['report', 'flash', 'environment', 'settings']) {
            const { page, errors } = await openPanel(browser, server, panel, 400);
            if (panel === 'report') await page.evaluate(d => window.postMessage({ type: 'data', data: d }, '*'), reportFixture);
            if (panel === 'settings') await page.evaluate(d => window.postMessage(d, '*'), { ...settingsFixture, resetDraft: true });
            if (panel === 'flash') await page.evaluate(() => window.postMessage({ type: 'data', epoch: '1', data: {
                language: 'zh-cn', revision: 1, idle: true, firmwareSource: 'target',
                project: { name: 'Board', path: 'D:/Board.uvprojx', target: 'Debug', multipleTargets: true },
                connection: { backend: 'pyocd', backends: ['pyocd', 'openocd'], rows: [], canConfigure: true, canProgram: true, canBuildAndProgram: true },
                probe: { scanning: false, probes: [], canScan: true }
            } }, '*'));
            if (panel === 'environment') await page.evaluate(() => window.postMessage({ type: 'data', data: {
                language: 'zh-cn', rows: [{ id: 'uv4', label: 'Keil', kind: 'uv4', status: 'ready', path: 'C:/Keil/UV4.exe' }]
            } }, '*'));
            await page.waitForSelector(panel === 'flash' ? '#ku-act-flash' : '.ku-nav-item');
            await page.waitForTimeout(200);
            check(await overflow(page) <= 1, `${panel} narrow (400px) horizontal overflow`);
            const navDir = await page.$eval('.ku-layout', n => getComputedStyle(n).flexDirection);
            check(navDir === 'column', `${panel} narrow collapses nav to top bar`);
            check(errors.length === 0, `${panel} narrow page errors: ${errors.join(';')}`);
            await page.screenshot({ path: join(shot, `edge-${panel}-narrow.png`) });
            await page.close();
        }
    } finally {
        await browser.close();
        server.close();
    }
    if (failures.length) {
        console.error(`frontend-edge-cases FAILED\n- ${failures.join('\n- ')}`);
        process.exit(1);
    }
    console.log('frontend-edge-cases OK');
})().catch(error => { console.error(error); process.exit(1); });
