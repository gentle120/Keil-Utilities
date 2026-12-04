/**
 * Build report webview smoke test (Lit migration).
 *
 * Serves the compiled webview over http, injects the same merged text bundle
 * the host injects (ku-messages), a mock VS Code API and a dark theme, then
 * asserts the six nav pages, the memory sunburst/tree, sorting, selection
 * sync, keyboard navigation and the responsive layout.
 */
const { createServer } = require('node:http');
const { existsSync, mkdirSync, readFileSync, statSync } = require('node:fs');
const { extname, join, normalize } = require('node:path');
const { chromium } = require('playwright-core');
const { webviewMessages } = require('../../out/src/webviewText.js');

const root = join(__dirname, '..', '..');
const shot = join(root, 'dist', 'validation');
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.json': 'application/json', '.ttf': 'font/ttf' };

const fixture = {
    language: 'zh-cn',
    revision: 7,
    project: { name: 'motion', path: 'D:\\demo\\motion', target: 'Debug', device: 'STM32F407VG', toolchain: 'ARMCC5' },
    outputDirectory: 'D:\\demo\\motion\\Objects',
    listingDirectory: 'D:\\demo\\motion\\Listings',
    build: { action: 'build', started: Date.now() - 4200, elapsedMs: 4200, result: 'success', errors: 1, warnings: 2, compiler: 'ARMCC', hasTotals: true },
    capacity: { flash: 1048576, ram: 196608 },
    size: { kind: 'arm', flash: 41234, ram: 18902 },
    diagnostics: [
        { severity: 'error', file: 'D:\\demo\\motion\\src\\motor.c', displayFile: 'src/motor.c', line: 42, column: 9, code: '#20', message: "identifier \"speed\" is undefined" },
        { severity: 'warning', file: 'D:\\demo\\motion\\src\\loop.c', displayFile: 'src/loop.c', line: 12, column: 3, code: '#1295', message: 'deprecated declaration' }
    ],
    units: [
        { name: 'motor.o', displayFile: 'src/motor.c', kind: 'c', status: 'failed', errors: 1, warnings: 0, diagnostics: [0] },
        { name: 'loop.o', displayFile: 'src/loop.c', kind: 'c', status: 'warning', errors: 0, warnings: 1, diagnostics: [1] },
        { name: 'main.o', displayFile: 'src/main.c', kind: 'c', status: 'ok', errors: 0, warnings: 0, diagnostics: [] }
    ],
    phases: [
        { id: 'compile', label: '编译', durationMs: 3100, status: 'failed' },
        { id: 'link', label: '链接', durationMs: 900, status: 'ok' },
        { id: 'post', label: '生成', durationMs: 200, status: 'ok' }
    ],
    memory: {
        format: 'armlink',
        source: 'D:\\demo\\motion\\Objects\\motion.map',
        warnings: [],
        regions: [
            { id: 'rom', label: 'Flash', used: 41234, total: 1048576, delta: 512, segments: [{ label: 'Code', size: 30000 }, { label: 'RO data', size: 11234 }] },
            { id: 'ram', label: 'RAM', used: 18902, total: 196608, delta: -256, segments: [{ label: 'RW data', size: 1902 }, { label: 'ZI data', size: 17000 }] }
        ],
        nodes: {
            rom: [{ name: 'src', size: 30000, children: [{ name: 'motor.c', size: 18000 }, { name: 'main.c', size: 12000 }] },
                { name: 'lib', size: 11234, children: [{ name: 'cmsis.a', size: 11234 }] }],
            ram: [{ name: 'bss', size: 17000, children: [{ name: 'stack', size: 4096 }, { name: 'heap', size: 2048 }] },
                { name: 'data', size: 1902 }]
        },
        modules: [{ name: 'src/motor.c', code: 18000, ro: 0, rw: 900, zi: 400, total: 19300, delta: 120 }],
        sections: [{ name: 'ER_IROM1', address: '0x08000000', size: 41234, max: 1048576 }]
    },
    artifacts: [
        { name: 'motion.axf', path: 'D:\\demo\\motion\\Objects\\motion.axf', size: 512000, modified: Date.now(), primary: true, kind: 'axf' },
        { name: 'motion.hex', path: 'D:\\demo\\motion\\Objects\\motion.hex', size: 120000, modified: Date.now(), primary: false, kind: 'hex' }
    ],
    log: { text: 'compiling motor.c...\nmotor.c(42): error:  #20: identifier "speed" is undefined\nBuild Time Elapsed: 00:00:04', truncated: false },
    notes: ['内存数据来自 Objects/motion.map'],
    generatedAt: Date.now()
};

function serve() {
    const messages = JSON.stringify(webviewMessages('report', 'zh-cn')).replace(/</g, '\\u003c');
    const server = createServer((request, response) => {
        const path = decodeURIComponent(new URL(request.url, 'http://local').pathname);
        if (path === '/favicon.ico') { response.writeHead(204); response.end(); return; }
        if (path === '/__report__.html') {
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end(`<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/out/webview/report/index.css">
<link rel="stylesheet" href="/out/webview/assets/codicon.css">
<style>:root{color-scheme:dark;--vscode-font-family:"Segoe UI",sans-serif;--vscode-font-size:13px;
--vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;
--vscode-input-background:#3c3c3c;--vscode-input-foreground:#cccccc;--vscode-textLink-foreground:#3794ff;
--vscode-button-background:#0e639c;--vscode-button-foreground:#ffffff;--vscode-focusBorder:#007fd4;
--vscode-list-hoverBackground:rgba(255,255,255,.08);--vscode-list-activeSelectionBackground:#04395e;
--vscode-list-activeSelectionForeground:#ffffff;--vscode-panel-border:#454545;
--vscode-sideBar-background:#252526;--vscode-sideBarSectionHeader-foreground:#bbbbbb;
--vscode-editorWidget-background:#252526;--vscode-editorWidget-border:#454545}
body{margin:0}</style></head><body class="ku-report"><div id="root"></div>
<script type="application/json" id="ku-messages">${messages}</script>
<script src="/out/webview/report/index.js"></script></body></html>`);
            return;
        }
        const file = normalize(join(root, path));
        if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
            response.writeHead(404); response.end('not found'); return;
        }
        response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
        response.end(readFileSync(file));
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
    if (!existsSync(join(root, 'out', 'webview', 'report', 'index.js'))) {
        console.error('report-smoke: run `npm run compile` first (missing out/webview/report/index.js)');
        process.exit(1);
    }
    mkdirSync(shot, { recursive: true });
    const server = await serve();
    const url = `http://127.0.0.1:${server.address().port}/__report__.html`;
    const browser = await chromium.launch({ channel: 'msedge' });
    const failures = [];
    try {
        const page = await browser.newPage({ viewport: { width: 980, height: 760 } });
        const errors = [];
        page.on('pageerror', error => errors.push(String(error)));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        await page.addInitScript(() => {
            globalThis.__posted = [];
            const state = { value: undefined };
            globalThis.acquireVsCodeApi = () => ({
                postMessage: message => { globalThis.__posted.push(message); },
                getState: () => state.value,
                setState: value => { state.value = value; }
            });
        });
        await page.goto(url);
        await page.waitForSelector('.ku-nav-item', { timeout: 10000 });
        const tabs = await page.$$eval('.ku-nav-item', nodes => nodes.map(node => node.textContent.trim()));
        if (tabs.length !== 6) failures.push(`expected 6 nav items, got ${tabs.length}: ${tabs.join(',')}`);
        const selected = await page.$eval('.ku-nav-item[aria-selected="true"]', node => node.getAttribute('data-page-id'));
        if (selected !== 'overview') failures.push(`initial page is ${selected}, expected overview`);
        await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), fixture);
        await page.waitForSelector('.ku-bar', { timeout: 5000 });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 1) failures.push(`overview overflows horizontally by ${overflow}px`);
        await page.screenshot({ path: join(shot, 'report-overview-dark.png'), fullPage: false });

        // Memory page via nav click; sunburst + tree must render.
        await page.click('.ku-nav-item[data-page-id="memory"]');
        await page.waitForSelector('.ku-arc', { timeout: 5000 });
        const arcs = await page.$$eval('.ku-arc', nodes => nodes.length);
        if (arcs < 4) failures.push(`sunburst rendered ${arcs} arcs`);
        const rows = await page.$$eval('.ku-tree-row', nodes => nodes.length);
        if (rows < 2) failures.push(`tree table rendered ${rows} rows`);

        // Sorting: default size-desc puts the largest top node (src, 30000) first.
        const firstSize = await page.$eval('.ku-tree-row .ku-tree-size', node => node.textContent);
        if (!firstSize.includes('29.3 KB')) failures.push(`size-desc sort: first row size is "${firstSize}"`);
        await page.click('.ku-tree-sort:nth-child(1)'); // name asc
        const firstName = await page.$eval('.ku-tree-row .ku-tree-label', node => node.textContent);
        if (firstName !== 'bss') failures.push(`name-asc sort: first row is "${firstName}", expected bss`);

        // Sunburst → tree selection sync: clicking the src arc selects the tree row.
        await page.evaluate(() => {
            const arcs = [...document.querySelectorAll('.ku-arc')];
            // depth-1 arcs are the first four; find the one whose tooltip path starts with rom/src
            arcs[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await page.waitForSelector('.ku-tree-selected', { timeout: 5000 });
        const selectedKey = await page.$eval('.ku-tree-selected', node => node.getAttribute('data-key'));
        if (!selectedKey || !selectedKey.startsWith('/rom/')) failures.push(`sunburst click selected "${selectedKey}", expected a /rom/ key`);
        await page.screenshot({ path: join(shot, 'report-memory-dark.png'), fullPage: false });

        // Keyboard navigation: ArrowDown from memory moves to artifacts.
        await page.focus('.ku-nav-item[data-page-id="memory"]');
        await page.keyboard.press('ArrowDown');
        const keyboardPage = await page.$eval('.ku-nav-item[aria-selected="true"]', node => node.getAttribute('data-page-id'));
        if (keyboardPage !== 'artifacts') failures.push(`ArrowDown selected ${keyboardPage}, expected artifacts`);

        // Every nav page renders without errors.
        for (const id of ['overview', 'compile', 'diagnostics', 'memory', 'artifacts', 'log']) {
            await page.click(`.ku-nav-item[data-page-id="${id}"]`);
            await page.waitForTimeout(60);
        }
        const posted = await page.evaluate(() => globalThis.__posted);
        if (!posted.some(message => message && message.type === 'ready')) failures.push('webview never posted ready');
        const exportDisabled = await page.$eval('.ku-header-actions .ku-button:nth-child(3)', node => node.disabled);
        if (exportDisabled) failures.push('export button disabled with data present');
        if (errors.length) failures.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
        console.log(`report-smoke: tabs=${tabs.join('/')} arcs=${arcs} rows=${rows}`);
    } finally {
        await browser.close();
        server.close();
    }
    if (failures.length) {
        console.error(`report-smoke FAILED\n- ${failures.join('\n- ')}`);
        process.exit(1);
    }
    console.log('report-smoke OK');
})().catch(error => { console.error(error); process.exit(1); });
