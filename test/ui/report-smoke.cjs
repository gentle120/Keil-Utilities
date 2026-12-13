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
    build: { action: 'build', at: Date.now() - 4200, elapsedMs: 4200, result: 'success', errors: 1, warnings: 2, compiler: 'ARMCC', hasTotals: true },
    capacity: { flash: 1048576, ram: 196608 },
    size: { kind: 'arm', code: 30000, ro: 11000, rw: 234, zi: 18668, flash: 41234, ram: 18902 },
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
    memorySource: 'captured',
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
    notes: [],
    generatedAt: Date.now()
};

function postReport(data) {
    window.postMessage({ type: 'data', data, reportId: 300 + data.revision }, '*');
}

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

function navigationGeometry(page) {
    return page.$$eval('.ku-nav-item', nodes => {
        const tablist = nodes[0]?.closest('[role="tablist"]');
        const navigation = tablist?.getBoundingClientRect();
        const main = document.querySelector('.ku-page-panel')?.getBoundingClientRect();
        const tabs = nodes.map(node => node.getBoundingClientRect());
        return {
            orientation: tablist ? (tablist.getAttribute('aria-orientation') ?? 'horizontal') : null,
            inOneRow: tabs.length === 6 && tabs.slice(1).every((tab, i) =>
                tab.left >= tabs[i].right - 1 && Math.abs(tab.top - tabs[i].top) <= 1),
            stacked: tabs.length === 6 && tabs.slice(1).every((tab, i) => tab.top >= tabs[i].bottom - 1),
            aboveContent: Boolean(navigation && main && navigation.bottom <= main.top + 1 &&
                navigation.left < main.right && navigation.right > main.left),
            offscreen: tabs.filter(tab => tab.width <= 0 || tab.height <= 0 || tab.left < -1 ||
                tab.right > innerWidth + 1 || tab.top < -1 || tab.bottom > innerHeight + 1).length
        };
    });
}

function overviewMemory(page) {
    return page.$$eval('.ku-region-row', rows => rows.map(row => {
        const bar = row.querySelector('.ku-bar');
        const usedWidth = bar ? [...bar.querySelectorAll('.ku-bar-seg')]
            .reduce((sum, segment) => sum + segment.getBoundingClientRect().width, 0) : 0;
        return {
            text: row.innerText.replace(/\s+/g, ' ').trim(),
            occupied: bar ? usedWidth / bar.clientWidth : null,
            height: bar?.getBoundingClientRect().height ?? 0
        };
    }));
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
        const page = await browser.newPage({ viewport: { width: 1080, height: 760 } });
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
        const topHeading = page.locator('.ku-panel-header .page-title');
        const loadingTitle = await topHeading.textContent();
        const tabs = await page.$$eval('.ku-nav-item', nodes => nodes.map(node => node.textContent.trim()));
        if (tabs.length !== 6) failures.push(`expected 6 nav items, got ${tabs.length}: ${tabs.join(',')}`);
        const selected = await page.$eval('.ku-nav-item[aria-selected="true"]', node => node.getAttribute('data-page-id'));
        if (selected !== 'overview') failures.push(`initial page is ${selected}, expected overview`);
        await page.evaluate(postReport, fixture);
        await page.waitForSelector('.ku-bar', { timeout: 5000 });
        const reportTitle = await topHeading.textContent();
        if (loadingTitle !== '构建报告' || reportTitle !== '构建报告') {
            failures.push(`report navigation title should stay 构建报告 after loading: "${loadingTitle}" -> "${reportTitle}"`);
        }
        const reportContext = page.locator('.ku-panel-header .page-subtitle');
        const subtitle = await reportContext.textContent();
        if (!subtitle.includes('motion / Debug') || !subtitle.includes('STM32F407VG')) {
            failures.push(`report subtitle should show the project, target and device: "${subtitle}"`);
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 1) failures.push(`overview overflows horizontally by ${overflow}px`);
        const conclusion = await page.$$eval('.ku-conclusion', nodes => nodes.length);
        if (conclusion !== 1) failures.push(`expected one conclusion strip, got ${conclusion}`);
        const capacityRows = await overviewMemory(page);
        for (const [index, label, usage, occupied] of [
            [0, 'Flash', '40.3 KB / 1.00 MB 3.9%', 0.0393],
            [1, 'RAM', '18.5 KB / 192.0 KB 9.6%', 0.0961]
        ]) {
            const row = capacityRows[index];
            if (!row?.text.includes(`${label} ${usage}`)) {
                failures.push(`${label} should show used and total capacity next to its bar: ${row?.text}`);
            }
            if (row?.occupied == null || Math.abs(row.occupied - occupied) > 0.002 || row.height > 12) {
                failures.push(`${label} should show its share of total capacity in a thin bar: ${JSON.stringify(row)}`);
            }
        }
        if (!capacityRows[0]?.text.includes('Code 29.3 KB') || !capacityRows[1]?.text.includes('ZI data 16.6 KB')) {
            failures.push('capacity bars should retain the segment byte counts');
        }
        for (const width of [721, 1080]) {
            await page.setViewportSize({ width, height: 760 });
            const nav = await navigationGeometry(page);
            if (nav.orientation !== 'horizontal' || !nav.inOneRow || !nav.aboveContent || nav.offscreen) {
                failures.push(`expected one visible horizontal row of tabs above the report at ${width}px, got ${JSON.stringify(nav)}`);
            }
        }
        const sections = await page.evaluate(() =>
            ['attributes', 'build', 'memory-summary'].map(name => {
                const section = document.querySelector(`.ku-report-${name}`);
                if (!section) return null;
                const { left, top, right, bottom } = section.getBoundingClientRect();
                return { left, top, right, bottom, text: section.innerText.replace(/\s+/g, ' ').trim() };
            })
        );
        if (!sections.every(Boolean) || !sections.slice(1).every((section, i) => {
            const previous = sections[i];
            return section.top >= previous.bottom - 1 && Math.abs(section.left - previous.left) <= 1 &&
                Math.abs(section.right - previous.right) <= 1;
        })) failures.push('overview should stack build attributes, build and outputs, and memory in one column');
        const memoryHeadings = await page.$$eval('.ku-overview h2', nodes => nodes.map(node => node.textContent.trim()));
        if (!memoryHeadings.includes('内存') || memoryHeadings.some(heading => /内存摘要|内存分布|memoryBreakdown/.test(heading))) {
            failures.push(`overview should show one localized memory section, got ${memoryHeadings.join(', ')}`);
        }
        if (!sections[0]?.text.includes('STM32F407VG')) failures.push('build attributes do not display the target device');
        if (!sections[1]?.text.includes('motion.axf')) failures.push('build and outputs does not display the primary output');
        const buildText = sections[1]?.text ?? '';
        if (!buildText.includes('开始时间') || !sections[2]?.text.includes('内存来源：本次构建的链接列表')) {
            failures.push('overview should identify build start and listing provenance');
        }
        if (!/(?:\b1\s*错误|错误\s*[:：]?\s*1\b)/.test(buildText)) failures.push('build and outputs does not display the reported error count of 1');
        const rebuild = await page.$eval('.ku-conclusion .ku-button-primary', node => node.textContent.trim());
        if (!rebuild) failures.push('conclusion strip has no rebuild action');
        await page.setViewportSize({ width: 1080, height: 960 });
        await page.screenshot({ path: join(shot, 'report-overview-dark.png'), fullPage: false });
        await page.setViewportSize({ width: 1080, height: 760 });
        await page.click('.ku-conclusion .ku-button-primary');
        if (!(await page.$eval('.ku-conclusion .ku-button-primary', node => node.disabled))) {
            failures.push('rebuild action was not disabled while pending');
        }

        // Memory page via nav click; sunburst + tree must render.
        await page.click('.ku-nav-item[data-page-id="memory"]');
        await page.waitForSelector('.ku-arc', { timeout: 5000 });
        const detailCapacity = async () => (await page.locator('.ku-memory-capacities').allTextContents())
            .join(' ').replace(/\s+/g, ' ').trim();
        const allCapacity = await detailCapacity();
        if (!allCapacity.includes('Flash 40.3 KB / 1.00 MB 3.9%') || !allCapacity.includes('RAM 18.5 KB / 192.0 KB 9.6%')) {
            failures.push(`memory details should show both capacities in the total view: ${allCapacity}`);
        }
        await page.getByRole('tab', { name: 'RAM', exact: true }).click();
        const ramCapacity = await detailCapacity();
        if (ramCapacity.includes('Flash') || !ramCapacity.includes('RAM 18.5 KB / 192.0 KB')) {
            failures.push(`RAM view should only display RAM capacity: ${ramCapacity}`);
        }
        await page.getByRole('tab', { name: '总计', exact: true }).click();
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

        // Search reveals matching descendants without changing the expansion or chart inputs.
        const tree = page.locator('ku-memory-tree');
        const sourceGroup = tree.locator('[data-key="/rom/src"]');
        const motorRow = tree.locator('[data-key="/rom/src/motor.c"]');
        const mainRow = tree.locator('[data-key="/rom/src/main.c"]');
        await sourceGroup.press('ArrowLeft');
        if (await sourceGroup.getAttribute('aria-expanded') !== 'false' || await motorRow.count()) {
            failures.push('expected the source group to be collapsed before searching');
        }
        const chart = page.locator('ku-memory-sunburst');
        const chartInputs = await chart.evaluateHandle(node => ({ roots: node.roots, update: node.updateComplete }));
        const searchMemory = async query => {
            await page.locator('.ku-search').fill(query);
            await tree.evaluate(node => node.updateComplete);
        };
        await searchMemory('SRC');
        if ((await sourceGroup.locator('mark').allTextContents()).join('') !== 'src' ||
            await sourceGroup.getAttribute('aria-expanded') === 'true' || await motorRow.count() || await mainRow.count()) {
            failures.push('matching a group name should not reveal its unrelated descendants');
        }
        await searchMemory('MOTOR');
        if (await sourceGroup.getAttribute('aria-expanded') !== 'true' ||
            (await motorRow.locator('mark').allTextContents()).join('') !== 'motor' || await mainRow.count()) {
            failures.push('memory search should reveal and highlight matches under collapsed groups');
        }
        if (!await chart.evaluate((node, saved) => node.roots === saved.roots && node.updateComplete === saved.update, chartInputs)) {
            failures.push('list-only search should not replace chart inputs or schedule a chart render');
        }
        await chartInputs.dispose();
        if (await motorRow.count()) await motorRow.click();
        await searchMemory('');
        if (await sourceGroup.getAttribute('aria-expanded') !== 'false' || await motorRow.count()) {
            failures.push('clearing search should restore the explicit collapse even after selecting a result');
        }
        await sourceGroup.press('ArrowRight');

        // Sunburst → tree selection sync: clicking a different ROM leaf arc selects its tree row.
        // The tree still has motor.c selected from the search check above, so clicking the
        // same first arc would toggle that selection off; main.c is the next ROM leaf.
        await page.evaluate(() => {
            const arcs = [...document.querySelectorAll('.ku-arc')];
            arcs[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await page.waitForSelector('.ku-tree-selected', { timeout: 5000 });
        const selectedKey = await page.$eval('.ku-tree-selected', node => node.getAttribute('data-key'));
        if (!selectedKey || !selectedKey.startsWith('/rom/')) failures.push(`sunburst click selected "${selectedKey}", expected a /rom/ key`);
        await page.screenshot({ path: join(shot, 'report-memory-dark.png'), fullPage: false });

        // Keyboard navigation moves selection and focus across the top tabs.
        for (const [key, expected] of [
            ['ArrowRight', 'artifacts'],
            ['ArrowLeft', 'diagnostics'],
            ['Home', 'overview'],
            ['End', 'log']
        ]) {
            await page.click('.ku-nav-item[data-page-id="memory"]');
            await page.keyboard.press(key);
            const keyboardPage = await page.$eval('.ku-nav-item[aria-selected="true"]', node => node.getAttribute('data-page-id'));
            if (keyboardPage !== expected) failures.push(`${key} selected ${keyboardPage}, expected ${expected}`);
            const keyboardFocus = await page.evaluate(() => document.activeElement?.dataset.pageId);
            if (keyboardFocus !== expected) failures.push(`${key} focused ${keyboardFocus}, expected ${expected}`);
        }

        // Every nav page renders without errors.
        for (const id of ['overview', 'compile', 'diagnostics', 'memory', 'artifacts', 'log']) {
            await page.click(`.ku-nav-item[data-page-id="${id}"]`);
            await page.waitForTimeout(60);
        }
        const posted = await page.evaluate(() => globalThis.__posted);
        if (!posted.some(message => message && message.type === 'ready')) failures.push('webview never posted ready');
        if (!posted.some(message => message && message.type === 'rebuild' && message.reportId === 307)) {
            failures.push('rebuild action was not bound to the displayed report');
        }
        const exportDisabled = await page.locator('.ku-header-actions').getByRole('button', { name: /导出/ }).isDisabled();
        if (exportDisabled) failures.push('export button disabled with data present');

        // Narrow window: all six tabs and the dashboard must stay on-screen.
        await page.click('.ku-nav-item[data-page-id="overview"]');
        await page.setViewportSize({ width: 360, height: 760 });
        const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (narrowOverflow > 1) failures.push(`narrow overview overflows horizontally by ${narrowOverflow}px`);
        const narrowNav = await navigationGeometry(page);
        if (narrowNav.orientation !== 'horizontal' || narrowNav.stacked || !narrowNav.aboveContent) {
            failures.push(`expected horizontal tabs above the report at 360px, got ${JSON.stringify(narrowNav)}`);
        }
        if (narrowNav.offscreen) failures.push(`${narrowNav.offscreen} nav items are off-screen at 360px`);
        await page.screenshot({ path: join(shot, 'report-overview-narrow.png'), fullPage: false });
        await page.evaluate(postReport, {
            ...fixture,
            capacity: { ram: 196608 },
            memory: { ...fixture.memory, regions: [
                { ...fixture.memory.regions[0], label: 'Flash (unconfigured)', total: undefined },
                fixture.memory.regions[1]
            ] }
        });
        await page.getByText('Flash (unconfigured)', { exact: true }).first().waitFor();
        const [unknown] = await overviewMemory(page);
        if (unknown?.occupied !== null || !unknown.text.includes('40.3 KB 总容量未知') || !unknown.text.includes('Code 29.3 KB')) {
            failures.push(`unknown total should keep the used amount and legend without a bar: ${JSON.stringify(unknown)}`);
        }
        await page.evaluate(postReport, { ...fixture, memory: undefined, memorySource: 'log' });
        await page.getByText('Flash', { exact: true }).first().waitFor();
        await page.getByText('内存来源：本次构建日志中的 Program Size').waitFor();
        const [buildSizeOnly] = await overviewMemory(page);
        if (!buildSizeOnly?.text.includes('Flash 40.3 KB / 1.00 MB 3.9%') ||
            buildSizeOnly.occupied == null || Math.abs(buildSizeOnly.occupied - 0.0393) > 0.003 ||
            !buildSizeOnly.text.includes('Code 29.3 KB') || !buildSizeOnly.text.includes('RW data 234 B')) {
            failures.push(`capacity should also work with the build size when there is no map: ${JSON.stringify(buildSizeOnly)}`);
        }
        await page.evaluate(postReport, {
            ...fixture, memorySource: 'log', memory: {
                ...fixture.memory, format: 'unknown', regions: [], nodes: { rom: [], ram: [] }, sections: [], modules: []
            }
        });
        await page.click('.ku-nav-item[data-page-id="memory"]');
        await page.waitForSelector('.ku-memory');
        await page.getByText('内存来源：本次构建日志中的 Program Size').waitFor();
        const whenMapIsUnreadable = await detailCapacity();
        if (!whenMapIsUnreadable.includes('Flash 40.3 KB / 1.00 MB 3.9%') ||
            await page.locator('ku-memory-sunburst').count()) {
            failures.push(`memory details should keep the build-size fallback instead of an empty map chart: ${whenMapIsUnreadable}`);
        }
        await page.evaluate(postReport, {
            ...fixture, revision: 8, capacity: { flash: 1024 },
            memory: {
                ...fixture.memory,
                regions: [{ id: 'rom', label: 'Flash', used: 100, total: 128, segments: [{ label: 'Code', size: 100 }] }],
                nodes: { ram: [], rom: [{ name: 'A', size: 60, children: [{ name: 'A1', size: 60 }] }, { name: 'B', size: 40 }] }
            }
        });
        await page.waitForFunction(() => document.querySelectorAll('.ku-arc').length === 2);
        const plot = await page.$$eval('.ku-arc', ([a, b]) => {
            const fill = (path, x) => path.isPointInFill(new DOMPoint(x, 0));
            return {
                a: [fill(a, 80), fill(a, -80)],
                b: [fill(b, 80), fill(b, -80)]
            };
        });
        if (JSON.stringify(plot) !== JSON.stringify({ a: [true, false], b: [false, true] })) {
            failures.push(`flat donut sectors must not cover their siblings: ${JSON.stringify(plot)}`);
        }
        const capped = await detailCapacity();
        if (!capped.includes('100 B / 128 B 78.1%') || !capped.includes('链接上限') || !capped.includes('芯片总容量 1.00 KB')) {
            failures.push(`memory detail should show the linker limit and full chip capacity independently: ${capped}`);
        }
        const narrowChartOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (narrowChartOverflow > 1) failures.push(`narrow memory view overflows horizontally by ${narrowChartOverflow}px`);
        await page.locator('.ku-sunburst').focus();
        await page.keyboard.press('Home');
        await page.keyboard.press('Enter');
        const keyboardArc = await page.evaluate(() => document.querySelector('.ku-tree-selected')?.getAttribute('data-key'));
        if (keyboardArc !== '/rom/A/A1') failures.push(`sunburst Home and Enter should select the first leaf A1, got ${keyboardArc}`);
        await page.evaluate(postReport, {
            ...fixture, revision: 9, project: { ...fixture.project, target: 'Release' },
            memory: {
                ...fixture.memory,
                regions: [{ id: 'rom', label: 'Flash', used: 100000, segments: [{ label: 'Code', size: 100000 }] }],
                nodes: { ram: [], rom: [{ name: 'Big', size: 99999 }, { name: 'Small', size: 1 }] }
            }
        });
        await page.waitForFunction(() =>
            document.querySelector('.ku-panel-header .page-subtitle')?.textContent?.includes('motion / Release'));
        const refreshedTitle = await topHeading.textContent();
        const refreshedSubtitle = await reportContext.textContent();
        if (refreshedTitle !== '构建报告' || !refreshedSubtitle.includes('motion / Release')) {
            failures.push(`changing the report target should update only the content subtitle: "${refreshedTitle}", "${refreshedSubtitle}"`);
        }
        const almostFull = await page.$$eval('.ku-arc', ([big, small]) => {
            const angle = -Math.PI / 2 - Math.PI / 100000;
            const shared = new DOMPoint(80 * Math.cos(angle), 80 * Math.sin(angle));
            return { big: big.isPointInFill(shared), small: small.isPointInFill(shared),
                dimmed: [big, small].some(path => path.getAttribute('opacity') === '0.25') };
        });
        if (almostFull.big || !almostFull.small || almostFull.dimmed) {
            failures.push(`tiny sibling sectors must keep their angle and clear a previous target's selection: ${JSON.stringify(almostFull)}`);
        }

        // A failed unit may list a warning before the compiler reaches its first error.
        await page.click('.ku-nav-item[data-page-id="compile"]');
        await page.evaluate(postReport, {
            ...fixture, revision: 9,
            diagnostics: [{ ...fixture.diagnostics[0], severity: 'warning', line: 3 }, fixture.diagnostics[0]],
            units: [{ ...fixture.units[0], warnings: 1, diagnostics: [0, 1] }]
        });
        await page.waitForFunction(() => document.querySelectorAll('.ku-units tbody tr').length === 1);
        await page.locator('.ku-units .ku-link').click();
        const failedUnit = await page.evaluate(() => globalThis.__posted.findLast(message => message.type === 'open'));
        if (failedUnit?.line !== 42 || failedUnit.column !== 9 || failedUnit.reportId !== 309) {
            failures.push(`failed compile unit should open the first error: ${JSON.stringify(failedUnit)}`);
        }

        // The Info chip is only available while a report contains informational diagnostics.
        await page.click('.ku-nav-item[data-page-id="diagnostics"]');
        const infoEntry = { ...fixture.diagnostics[0], severity: 'information', message: 'Information from the previous build' };
        await page.evaluate(postReport, { ...fixture, revision: 10, diagnostics: [...fixture.diagnostics, infoEntry] });
        const infoChip = page.getByRole('button', { name: '信息 1', exact: true });
        await infoChip.click();
        if (await infoChip.getAttribute('aria-pressed') !== 'true') failures.push('could not select the Info filter');
        await page.evaluate(postReport, { ...fixture, revision: 11 });
        await infoChip.waitFor({ state: 'detached' });
        const allChip = page.getByRole('button', { name: '全部 2', exact: true });
        if (await allChip.getAttribute('aria-pressed') !== 'true' ||
            !await page.locator('.ku-diagnostics-body').getByText(fixture.diagnostics[0].message, { exact: true }).count()) {
            failures.push('refreshing without Info should select All and show the new diagnostics');
        }
        const search = page.locator('.ku-diagnostics input[type="search"]');
        const diagnosticRows = page.locator('.ku-diagnostics-body tbody tr');
        await page.keyboard.press('/');
        await search.waitFor({ timeout: 2500 });
        if (!await search.evaluate(node => node === document.activeElement)) failures.push('slash should focus diagnostic search');
        await search.fill('SRC\\MOTOR.c  #20  SPEED');
        await page.locator('.ku-diagnostics .ku-link').filter({ hasText: 'motor.c:42:9' }).waitFor();
        if (await diagnosticRows.count() !== 1) failures.push('file, code and message must all match');
        await search.press('Enter');
        const hit = await page.evaluate(() => globalThis.__posted.filter(m => m.type === 'open').at(-1));
        if (hit?.path !== fixture.diagnostics[0].file || hit.line !== 42 || hit.column !== 9 || hit.reportId !== 311) {
            failures.push('Enter must open the first matching source location in the displayed report');
        }
        await page.getByRole('button', { name: '警告 1', exact: true }).click();
        await page.getByText('没有符合筛选条件的消息。').waitFor();
        await search.press('Escape');
        if (await search.inputValue() || await diagnosticRows.count() !== 1) failures.push('Escape must clear only the text search');
        await search.fill('loop.c');
        if (await diagnosticRows.locator('.ku-badge').evaluate(node => node.scrollHeight > node.clientHeight + 2)) {
            failures.push('narrow severity badges should fit their labels');
        }
        if (await page.locator('.ku-content').evaluate(node => node.scrollWidth > node.clientWidth + 1)) {
            failures.push('diagnostic search overflows the narrow viewport');
        }
        await page.screenshot({ path: join(shot, 'report-diagnostics-narrow.png') });
        const longFile = 'src/device/board/firmware_communication_protocol_adapter.c';
        await page.evaluate(postReport, { ...fixture, revision: 11, diagnostics: [
            { ...fixture.diagnostics[1], displayFile: longFile, message: 'loop.c: undefined_symbol_communication_protocol_adapter_register' }
        ] });
        await diagnosticRows.getByText(`${longFile}:12:3`, { exact: true }).waitFor();
        if (await page.locator('.ku-diagnostics .ku-table-wrap').evaluate(node => node.scrollWidth > node.clientWidth + 1)) {
            failures.push('narrow diagnostics should wrap long paths and symbols');
        }

        // Unlocated errors link to the current log without fabricating a source location.
        const linker = 'demo.axf: Error: L6218E: Undefined symbol missing (referred from main.o).';
        const failed = {
            ...fixture, revision: 12, diagnostics: [], memory: undefined, size: undefined, memorySource: 'unavailable',
            build: { ...fixture.build, at: fixture.build.at + 5000, result: 'failed', errors: 1, warnings: 0 },
            toolMessages: [{ severity: 'error', message: linker }],
            log: { text: linker, truncated: false }
        };
        const diagnostics = page.locator('.ku-diagnostics-body');
        const viewLog = page.getByRole('button', { name: '查看日志' });
        await page.evaluate(postReport, failed);
        await diagnostics.getByText(linker, { exact: true }).waitFor();
        if (await search.inputValue()) failures.push('a new build must clear stale filters');
        await search.fill('l6218e missing');
        await diagnostics.getByText(linker, { exact: true }).waitFor();
        if (await diagnostics.locator('.ku-link').count() || await diagnostics.getByText('没有诊断信息。').count()) {
            failures.push('an unlocated linker failure must not show a source link or an empty state');
        }
        await viewLog.click();
        await page.locator('.ku-log-pre').filter({ hasText: linker }).waitFor();
        await page.click('.ku-nav-item[data-page-id="overview"]');
        await page.locator('.ku-overview').getByText(linker, { exact: true }).waitFor();
        await page.getByText('本次操作没有可核验的内存数据。').waitFor();
        if (await page.locator('.ku-region-row').count()) failures.push('a failed build kept old capacity rows');
        await page.click('.ku-nav-item[data-page-id="memory"]');
        await page.locator('.ku-memory').getByText('本次操作没有可核验的内存数据。').waitFor();
        if (await page.getByText(/生成完整 MAP/).count() || await page.locator('.ku-arc, .ku-region-row').count()) {
            failures.push('a failed build should not imply listings were disabled or reuse the previous chart');
        }
        await page.click('.ku-nav-item[data-page-id="artifacts"]');
        await page.getByText('当前磁盘文件').waitFor();
        await page.getByRole('button', { name: 'motion.axf', exact: true }).waitFor();
        await page.click('.ku-nav-item[data-page-id="diagnostics"]');
        if (await search.inputValue() !== 'l6218e missing') failures.push('search lost when returning from the log');
        await search.press('Escape');

        const legacy = '*** ERROR L107: ADDRESS SPACE OVERFLOW\n    SPACE: DATA\n    LENGTH: 0008H';
        const warning = '*** WARNING L16: UNCALLED SEGMENT';
        const sourceError = { ...fixture.diagnostics[0], file: 'D:\\demo\\main.c', displayFile: 'main.c', line: 3, column: 4 };
        await page.evaluate(postReport, {
            ...failed, revision: 13, diagnostics: [sourceError], log: undefined,
            build: { ...failed.build, errors: 2, warnings: 1 },
            toolMessages: [{ severity: 'error', message: legacy }, { severity: 'warning', message: warning }]
        });
        const legacyRow = diagnostics.locator('.ku-tool-message').filter({ hasText: 'L107' });
        await legacyRow.waitFor();
        if (await legacyRow.textContent() !== legacy || await legacyRow.evaluate(node => getComputedStyle(node).whiteSpace) !== 'pre-wrap' ||
            await viewLog.count()) failures.push('legacy context must keep newlines and indentation, and hide the missing log');
        await page.getByRole('button', { name: '警告 1', exact: true }).click();
        await diagnostics.getByText(warning, { exact: true }).waitFor();
        if (await diagnostics.locator('tbody tr').count() !== 1) failures.push('warning filter should hide tool and source errors');
        await page.getByRole('button', { name: '错误 2', exact: true }).click();
        await diagnostics.getByRole('button', { name: 'main.c:3:4', exact: true }).click();
        const opened = await page.evaluate(() => globalThis.__posted.filter(message => message.type === 'open').at(-1));
        if (opened?.path !== sourceError.file || opened.line !== 3 || opened.column !== 4 || opened.reportId !== 313) {
            failures.push(`mixed diagnostics lost the source location or report: ${JSON.stringify(opened)}`);
        }
        await page.evaluate(postReport, { ...failed, revision: 14, toolMessages: [], log: { text: 'summary only', truncated: true } });
        await diagnostics.getByText('仅列出已解析的消息，请查看日志。').waitFor();
        if (await diagnostics.getByText('没有诊断信息。').count()) failures.push('summary-only failures should point to the log');
        await viewLog.click();
        await page.getByText('日志过长，仅保留开头和末尾。').waitFor();
        await page.locator('.ku-log-pre').filter({ hasText: 'summary only' }).waitFor();
        await page.click('.ku-nav-item[data-page-id="memory"]');
        await page.evaluate(postReport, { ...fixture, revision: 15, memorySource: 'reused' });
        await page.getByText('内存来源：未重新链接，沿用已验证结果').waitFor();
        await page.evaluate(postReport, { ...fixture, revision: 16, memorySource: 'disk' });
        await page.getByText('内存来源：磁盘记录，未核验构建来源').waitFor();
        await page.evaluate(postReport, {
            ...fixture, revision: 17, memorySource: 'unavailable', listingIssue: 'missing', memory: undefined, size: undefined
        });
        await page.getByText(/生成完整 MAP/).waitFor();
        if (await page.locator('.ku-arc, .ku-region-row').count()) failures.push('missing disk listing left a previous chart visible');
        const measured = (started, value) => ({
            started, description: `build #${started}`, detail: `detail ${started}`, elapsedMs: value * 10,
            metrics: { Flash: value, RAM: 100 }, modules: { 'motor.o': value }, functions: { 'run · motor.o(.text)': value }
        });
        const history = [measured(3, 150), measured(2, 110), measured(1, 100),
            { started: 0, description: 'failed build', detail: 'one error', metrics: {} }];
        await page.evaluate(postReport, { ...fixture, revision: 18, history, capacityWarningPercent: 8 });
        await page.click('.ku-nav-item[data-page-id="overview"]');
        const overview = page.locator('.ku-overview');
        if (!await overview.locator('section:first-child').getByText(/声明所在的头文件/).count()) {
            failures.push('failure triage should lead with the error and its suggested fix');
        }
        if (await overview.locator('.ku-region-row').filter({ hasText: '容量预警' }).count() !== 1) {
            failures.push('only RAM should reach the configured threshold');
        }
        const viewer = overview.locator('.ku-history');
        if (!await viewer.count()) failures.push('missing historical build selector');
        else {
            if (await viewer.locator('.ku-trend').count() !== 3 ||
                !await viewer.getByText('run · motor.o(.text)', { exact: true }).count()) failures.push('missing trends or function growth');
            await viewer.locator('select').nth(1).selectOption({ label: 'build #1' });
            await viewer.getByText('+50 B', { exact: true }).first().waitFor();
            await viewer.locator('select').first().selectOption({ label: 'failed build' });
            await viewer.getByText('one error', { exact: true }).waitFor();
            if (await viewer.locator('table').count()) failures.push('an unmeasured attempt retained the previous comparison');
            await page.evaluate(postReport, { ...fixture, revision: 19, history: [], project: { ...fixture.project, target: 'Other' } });
            await viewer.waitFor({ state: 'detached' });
        }
        await page.evaluate(postReport, { ...fixture, revision: 20, diagnostics: Array(60).fill(fixture.diagnostics).flat() });
        await page.setViewportSize({ width: 1080, height: 760 });
        await page.click('.ku-nav-item[data-page-id="diagnostics"]');
        await page.getByRole('button', { name: '警告 60', exact: true }).click();
        await search.fill('loop');
        await page.screenshot({ path: join(shot, 'report-diagnostics-dark.png') });
        await page.locator('.ku-content').evaluate(node => { node.scrollTop = 400; });
        await page.click('.ku-nav-item[data-page-id="memory"]');
        await page.fill('.ku-search', 'MOTOR');
        await page.click('.ku-nav-item[data-page-id="diagnostics"]');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (await page.locator('.ku-diagnostics-body tbody tr').count() !== 60 ||
            await page.locator('.ku-content').evaluate(node => node.scrollTop) < 350) failures.push('diagnostic filter or scroll lost on tab switch');
        await page.click('.ku-nav-item[data-page-id="memory"]');
        if (await page.inputValue('.ku-search') !== 'MOTOR') failures.push('memory search lost on tab switch');
        await page.evaluate(() => window.postMessage({ type: 'tab', tab: 'diagnostics' }, '*'));
        await page.getByRole('button', { name: '全部 120', pressed: true }).waitFor({ timeout: 3000 });
        if (await search.inputValue() || await diagnosticRows.count() !== 120) failures.push('status bar should reveal all messages');
        await page.getByRole('button', { name: '警告 60', exact: true }).click();
        await page.evaluate(() => window.postMessage({ type: 'tab', tab: 'diagnostics' }, '*'));
        await page.getByRole('button', { name: '全部 120', pressed: true }).waitFor({ timeout: 3000 });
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
