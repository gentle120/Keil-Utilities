/**
 * Build report webview smoke test.
 *
 * Serves the compiled webview over http (module imports need real URLs),
 * injects a mock VS Code API and a dark theme, then asserts the six tabs,
 * the memory sunburst/tree and the responsive layout.
 */
const { createServer } = require('node:http');
const { existsSync, mkdirSync, readFileSync, statSync } = require('node:fs');
const { extname, join, normalize } = require('node:path');
const { chromium } = require('playwright-core');

const root = join(__dirname, '..', '..');
const shot = join(root, 'dist', 'validation');
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.json': 'application/json' };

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
        { name: 'motion.axf', path: 'D:\\demo\\motion\\Objects\\motion.axf', size: 512000, modified: Date.now(), primary: true, kind: 'elf' },
        { name: 'motion.hex', path: 'D:\\demo\\motion\\Objects\\motion.hex', size: 120000, modified: Date.now(), primary: false, kind: 'hex' }
    ],
    log: { text: 'compiling motor.c...\nmotor.c(42): error:  #20: identifier "speed" is undefined\nBuild Time Elapsed: 00:00:04', truncated: false },
    notes: ['内存数据来自 Objects/motion.map'],
    generatedAt: Date.now()
};

function serve() {
    const server = createServer((request, response) => {
        const path = decodeURIComponent(new URL(request.url, 'http://local').pathname);
        if (path === '/favicon.ico') { response.writeHead(204); response.end(); return; }
        if (path === '/__report__.html') {
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end(`<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/out/webview/src/webview/shared/base.css">
<link rel="stylesheet" href="/out/webview/src/webview/shared/panel.css">
<link rel="stylesheet" href="/out/webview/src/webview/report/report.css">
<style>:root{color-scheme:dark;--vscode-font-family:"Segoe UI",sans-serif;--vscode-font-size:13px;
--vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;
--vscode-input-background:#3c3c3c;--vscode-input-foreground:#cccccc;--vscode-textLink-foreground:#3794ff;
--vscode-button-background:#0e639c;--vscode-button-foreground:#ffffff;--vscode-focusBorder:#007fd4;
--vscode-list-hoverBackground:rgba(255,255,255,.08);--vscode-list-activeSelectionBackground:#04395e;
--vscode-editorWidget-background:#252526;--vscode-editorWidget-border:#454545}
body{margin:0}</style></head><body class="ku-report"><div id="root"></div>
<script type="module" src="/out/webview/src/webview/report/index.js"></script></body></html>`);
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
    if (!existsSync(join(root, 'out', 'webview', 'src', 'webview', 'report', 'index.js'))) {
        console.error('report-smoke: run `npm run compile` first (missing out/webview/src/webview/report/index.js)');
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
        await page.waitForSelector('.ku-tab', { timeout: 10000 });
        const tabs = await page.$$eval('.ku-tab', nodes => nodes.map(node => node.textContent));
        if (tabs.length !== 6) failures.push(`expected 6 tabs, got ${tabs.length}: ${tabs.join(',')}`);
        await page.evaluate(data => window.postMessage({ type: 'data', data }, '*'), fixture);
        await page.waitForSelector('.ku-bar', { timeout: 5000 });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 1) failures.push(`overview overflows horizontally by ${overflow}px`);
        await page.screenshot({ path: join(shot, 'report-overview-dark.png'), fullPage: false });
        await page.click('.ku-tab:nth-child(4)');
        await page.waitForSelector('.ku-arc', { timeout: 5000 });
        const arcs = await page.$$eval('.ku-arc', nodes => nodes.length);
        if (arcs < 4) failures.push(`sunburst rendered ${arcs} arcs`);
        const rows = await page.$$eval('.ku-tree-row', nodes => nodes.length);
        if (rows < 2) failures.push(`tree table rendered ${rows} rows`);
        await page.screenshot({ path: join(shot, 'report-memory-dark.png'), fullPage: false });
        const posted = await page.evaluate(() => globalThis.__posted);
        if (!posted.some(message => message && message.type === 'ready')) failures.push('webview never posted ready');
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
