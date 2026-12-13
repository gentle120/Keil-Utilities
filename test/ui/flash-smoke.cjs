/**
 * Flash editor smoke: serves the compiled bundle and exercises the separate
 * programming, chip identification, and debugging flows.
 * Screenshots land in dist/validation.
 */
const { strict: assert } = require('node:assert');
const { createServer } = require('node:http');
const { readFileSync, existsSync, mkdirSync } = require('node:fs');
const { extname, join, resolve } = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright-core');
const { webviewMessages } = require('../../out/src/webviewText.js');

const root = resolve(__dirname, '..', '..');
const out = join(root, 'out', 'webview');
const shotDir = join(root, 'dist', 'validation');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.ttf': 'font/ttf' };

const projectView = {
    language: 'zh-cn',
    revision: 7,
    project: { name: 'motion', path: 'D:/work/motion/Objects/motion.uvprojx', target: 'Debug', device: 'STM32F407VGTx', toolchain: 'ARMCC', multipleTargets: false },
    idle: true,
    firmwareSource: 'target',
    canBuildFirmware: true,
    targetFirmwarePath: 'D:/work/motion/Objects/motion.elf',
    firmware: { name: 'motion.elf', path: 'D:/work/motion/Objects/motion.elf', provenance: 'old' },
    build: { enabled: true, result: 'warnings', label: '编译成功（1 警告）', summary: '0 错误 · 1 警告', elapsed: '4.2 s', metrics: [{ label: 'Flash', value: '40.3 KB' }, { label: 'RAM', value: '18.5 KB' }], artifacts: [{ name: 'motion.axf', path: 'D:/work/motion/Objects/motion.axf' }] },
    connection: {
        backend: 'pyocd', backends: ['pyocd', 'openocd', 'jlink'],
        probe: 'CMSIS-DAP (E6624A8D)', chip: 'STM32F407VGTx',
        rows: [{ label: '传输', value: 'SWD' }],
        profileRows: [{ label: '速率', value: '4000 kHz' }],
        reason: '探针被占用，先关闭调试会话', canConfigure: true, canProgram: false, canBuildAndProgram: false
    },
    probe: {
        scanning: false, canScan: true, selected: 'E6624A8D',
        probes: [
            { id: 'E6624A8D', name: 'CMSIS-DAP', ambiguous: false },
            { id: 'B5224103', name: 'DAPLink', ambiguous: false },
            { id: 'DUPLICATE', name: 'CMSIS-DAP', ambiguous: true }
        ]
    },
    debug: {
        executable: 'D:/work/motion/Objects/motion.axf',
        launchFile: 'D:/work/motion/.vscode/launch.json',
        canConfigure: true
    }
};

const readyView = {
    ...projectView,
    connection: { ...projectView.connection, reason: undefined, canProgram: true, canBuildAndProgram: true }
};

test('a C251 target offers the native HEX without ARM controls', async t => {
    const hex = 'D:/legacy/Objects/SEEKFREE.hex';
    const legacy = {
        ...readyView, legacy: true,
        project: { ...readyView.project, name: 'seekfree', target: 'STC32G', toolchain: 'C251' },
        firmware: { path: hex, name: 'SEEKFREE.hex', provenance: 'recent' }, targetFirmwarePath: hex,
        connection: { backend: 'uv4', backends: ['uv4'], rows: [], canConfigure: false, canProgram: true, canBuildAndProgram: true },
        probe: { scanning: false, canScan: false, probes: [] }, debug: undefined
    };
    const { page, action } = await openFlash(t, legacy, 'en');
    assert.match(await page.locator('.ku-flash-file').innerText(), /Target HEX/);
    assert.equal(await page.locator('.ku-flash-path').innerText(), hex);
    assert.equal(await page.getByText('Browse ELF…', { exact: true }).count(), 0);
    assert.equal(await page.locator('#ku-tab-probe, #ku-tab-debug, #ku-tab-connection').count(), 0);
    await action('openArtifact').click();
    await posted(page, 'openArtifact', legacy.revision, hex);
    await action('flash').click();
    await posted(page, 'flash', legacy.revision);
    await update(page, {
        ...legacy, revision: legacy.revision + 1,
        connection: { ...legacy.connection, reason: 'The configured µVision downloader is unavailable.',
            canProgram: false, canBuildAndProgram: false, recoveryAction: { action: 'openKeil', label: 'Open in µVision' } }
    });
    assert.equal(await action('flash').isDisabled(), true);
    await action('openKeil').click();
    await posted(page, 'openKeil', legacy.revision + 1, legacy.project.path);
});
const detector = {
    scanning: false, canScan: true, detecting: false, canDetect: false,
    probes: [
        { id: 'USB-101', name: 'ST-LINK', ambiguous: false },
        { id: 'DAP-208', name: 'CMSIS-DAP', ambiguous: false },
        { id: 'DUPLICATE', name: 'CMSIS-DAP', ambiguous: true }
    ]
};
const standaloneView = {
    language: 'zh-cn', revision: 21, idle: true, firmwareSource: 'target',
    connection: { backend: 'pyocd', backends: [], rows: [], canConfigure: false, canProgram: false, canBuildAndProgram: false },
    probe: { scanning: false, canScan: false, probes: [] },
    detector: { ...detector, probes: [] }
};

const update = (page, data, messages) => page.evaluate(({ data, messages }) => new Promise(resolve => {
    window.addEventListener('message', () => requestAnimationFrame(() => resolve()), { once: true });
    window.postMessage({ type: 'data', data, messages, epoch: `${data.revision}` }, '*');
}), { data, messages });
const posted = (page, action, revision, value) => page.waitForFunction(expected => window.__posted.some(message =>
    message.type === 'action' && message.action === expected.action && message.revision === expected.revision &&
    message.value === expected.value), { action, revision, value });

let baseUrl = '';
let http;
let browser;
before(async () => {
    const html = language => `<!doctype html><html lang="${language}"><head><meta charset="utf-8">
        <link rel="stylesheet" href="${baseUrl}/flash/index.css">
        <link rel="stylesheet" href="${baseUrl}/assets/codicon.css">
        <style>:root{color-scheme:dark;--vscode-font-family:"Segoe UI",sans-serif;--vscode-font-size:13px;
        --vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;
        --vscode-input-background:#3c3c3c;--vscode-input-foreground:#cccccc;--vscode-textLink-foreground:#3794ff;
        --vscode-button-background:#0e639c;--vscode-button-foreground:#ffffff;--vscode-focusBorder:#007fd4;
        --vscode-list-hoverBackground:rgba(255,255,255,.08);--vscode-list-activeSelectionBackground:#04395e;
        --vscode-list-activeSelectionForeground:#ffffff;--vscode-panel-border:#454545;
        --vscode-sideBar-background:#252526;--vscode-sideBarSectionHeader-foreground:#bbbbbb;
        --vscode-editorWidget-background:#252526;--vscode-editorWidget-border:#454545;
        --vscode-dropdown-background:#3c3c3c;--vscode-dropdown-foreground:#cccccc;--vscode-dropdown-border:#454545;
        --vscode-progressBar-background:#0e70c0;--vscode-editorWarning-foreground:#cca700;
        --vscode-errorForeground:#f48771;--vscode-testing-iconPassed:#89d185}
        body{margin:0}</style>
        </head><body class="ku-flash"><div id="root"></div>
        <script type="application/json" id="ku-messages">${JSON.stringify(webviewMessages('flash', language)).replace(/</g, '\\u003c')}</script>
        <script src="${baseUrl}/flash/index.js"></script></body></html>`;
    http = createServer((request, response) => {
        const requestUrl = new URL(request.url ?? '/', baseUrl);
        const url = decodeURIComponent(requestUrl.pathname);
        if (url === '/favicon.ico') { response.writeHead(204).end(); return; }
        if (url === '/__flash__.html') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            response.end(html(requestUrl.searchParams.get('lang') === 'en' ? 'en' : 'zh-cn'));
            return;
        }
        const file = join(out, url);
        if (!file.startsWith(out) || !existsSync(file)) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
        response.end(readFileSync(file));
    });
    await new Promise(done => http.listen(0, '127.0.0.1', done));
    const port = http.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    browser = await chromium.launch({ channel: 'msedge' });
    mkdirSync(shotDir, { recursive: true });
});

after(async () => {
    await browser?.close();
    await new Promise(done => http.close(done));
});

async function openFlash(t, view, language = 'zh-cn', width = 900) {
    const page = await browser.newPage({ viewport: { width, height: 640 } });
    const failures = [];
    page.on('pageerror', error => failures.push(String(error)));
    t.after(async () => {
        await page.close();
        assert.deepEqual(failures, [], `page errors: ${failures.join('; ')}`);
    });
    await page.addInitScript(() => {
        window.__posted = [];
        window.acquireVsCodeApi = () => ({
            postMessage: message => window.__posted.push(message),
            getState: () => ({}),
            setState: () => undefined
        });
    });
    page.setDefaultTimeout(3000);
    await page.goto(`${baseUrl}/__flash__.html?lang=${language}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__posted.some(message => message.type === 'ready'));
    await update(page, view);
    const tabs = page.getByRole('tablist');
    const main = page.getByRole('tabpanel');
    const tab = name => tabs.getByRole('tab', { name, exact: true });
    const action = name => main.locator(`#ku-act-${name}`);
    const switchTo = async name => {
        await tab(name).click();
        await page.getByRole('tabpanel', { name, exact: true }).waitFor();
    };
    return { page, tabs, main, tab, action, switchTo };
}

test('Flash guides an empty workspace into import and then switches project or target in place', async t => {
    const { page, action, main } = await openFlash(t, standaloneView);
    assert.equal(await action('import').count(), 1);
    assert.equal(await action('flash').count(), 0);
    await page.screenshot({ path: join(shotDir, 'flash-start-zh.png') });
    await action('import').click();
    await posted(page, 'import', 21);
    const view = { ...readyView, revision: 22, multipleProjects: true,
        project: { ...readyView.project, multipleTargets: true } };
    await update(page, view);
    assert.equal(await action('import').count(), 0);
    for (const command of ['project', 'target', 'buildAndProgram']) {
        await action(command).click();
        await posted(page, command, 22);
    }
    await page.screenshot({ path: join(shotDir, 'flash-multi-zh.png') });
    await update(page, { ...view, idle: false, operation: { label: '正在编译', cancelling: false } });
    for (const command of ['project', 'target', 'buildAndProgram']) assert.ok(await action(command).isDisabled());
    await update(page, { ...view, firmwareSource: 'manual' });
    assert.equal(await action('buildAndProgram').count(), 0);
    assert.ok(await main.getByText('手选 ELF').isVisible());
});

test('Debug keeps independent choices per project and target across refreshes', async t => {
    const { page, main, switchTo, action } = await openFlash(t, readyView);
    await switchTo('调试');
    const backend = main.getByRole('combobox');
    await backend.selectOption('openocd');
    await update(page, { ...readyView, project: { ...readyView.project, target: 'Release' } });
    assert.equal(await backend.inputValue(), 'pyocd');
    await backend.selectOption('jlink');
    await update(page, { ...readyView, project: { ...readyView.project, path: 'D:/another/motion.uvprojx' } });
    assert.equal(await backend.inputValue(), 'pyocd');
    await update(page, { ...readyView, revision: 9 });
    assert.equal(await backend.inputValue(), 'openocd');
    await update(page, { ...readyView, revision: 9, language: 'en' }, webviewMessages('flash', 'en'));
    assert.equal(await page.locator('.page-title').textContent(), 'Flash & Debug');
    assert.equal(await main.getByRole('combobox', { name: 'Debug server' }).inputValue(), 'openocd');
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
    await action('configureEditorDebug').click();
    await posted(page, 'configureEditorDebug', 9, 'openocd');
});

test('Flash opens on the project ELF and programs without a detector result', async t => {
    const { page, main, tabs, action } = await openFlash(t, { ...readyView, detector });
    assert.equal(await tabs.count(), 1, 'one top navigation bar');
    const navBounds = await tabs.boundingBox();
    assert.ok(navBounds.y + navBounds.height <= (await main.boundingBox()).y, 'tabs are above the content');
    assert.equal(await page.locator('.ku-panel-header .page-title').textContent(), '烧录与调试');
    assert.equal(await page.locator('#ku-tab-workbench').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('.ku-panel-header .page-subtitle').textContent(), 'motion / Debug · STM32F407VGTx');
    await page.getByRole('button', { name: '复制路径' }).click();
    assert.ok(await page.evaluate(() => window.__posted.some(m => m.type === 'firmwarePath' && m.mode === 'copy')));
    assert.ok(await page.locator('.ku-panel-header .page-subtitle').isVisible());
    assert.ok(await main.getByText(projectView.firmware.path, { exact: true }).isVisible());
    assert.ok(await main.getByText('CMSIS-DAP (E6624A8D)', { exact: true }).isVisible());
    assert.ok(await main.getByText('pyOCD', { exact: true }).isVisible());
    assert.equal(await main.getByRole('combobox').count(), 0, 'programming parameters are read-only on Flash');
    assert.equal(await action('debugQuick').count(), 0);
    assert.equal(await action('detectAnyChip').count(), 0);
    for (const command of ['browseFirmware', 'flash']) {
        const box = await action(command).boundingBox();
        assert.ok(box && box.y + box.height <= 640, `${command} is on the first screen`);
        await action(command).click();
        await posted(page, command, 7);
    }
    await page.screenshot({ path: join(shotDir, 'flash-debug-workbench-dark.png'), animations: 'disabled' });

    const custom = 'D:/work/firmware/validation/release.elf';
    await update(page, {
        ...readyView, revision: 8, firmwareSource: 'manual',
        firmware: { name: 'release.elf', path: custom, provenance: 'unknown' },
        connection: { ...readyView.connection, canBuildAndProgram: false }
    });
    assert.ok(await main.getByText(custom, { exact: true }).isVisible());
    assert.equal(await main.getByText(projectView.firmware.path, { exact: true }).count(), 0);
    await action('flash').click();
    await posted(page, 'flash', 8);
    await action('useTargetFirmware').click();
    await posted(page, 'useTargetFirmware', 8);
    await update(page, { ...readyView, revision: 9 });
    assert.ok(await main.getByText(projectView.firmware.path, { exact: true }).isVisible());
    assert.equal(await action('useTargetFirmware').count(), 0, 'host confirms return to the project output');
    assert.equal(await main.locator('.ku-button-primary:not(:disabled)').count(), 1);
});

test('Flash shows previous failure detail without blocking retries', async t => {
    const detail = 'OpenOCD 无法连接目标芯片。';
    const failedView = {
        ...readyView,
        connection: { ...readyView.connection, backend: 'openocd' },
        result: { kind: 'failed', label: '烧录失败' },
        detail
    };
    const { page, main, action } = await openFlash(t, failedView);
    const status = main.getByRole('status');
    const failure = status.getByText(detail, { exact: true });
    assert.equal(await failure.count(), 1, 'the failed result has one explanation in the status region');
    assert.ok(await failure.isVisible());
    assert.ok(await action('flash').isEnabled(), 'the previous failure does not prevent a retry');
    await action('flash').click();
    await posted(page, 'flash', 7);

    const blocked = { ...failedView.connection, canProgram: false, canBuildAndProgram: false };
    await update(page, {
        ...failedView, revision: 8,
        connection: { ...blocked, reason: projectView.connection.reason }
    });
    assert.ok(await status.getByText(projectView.connection.reason, { exact: true }).isVisible());
    assert.ok(await failure.isVisible(), 'a current readiness blocker does not hide a distinct failure');
    assert.ok(await action('flash').isDisabled());

    await update(page, { ...failedView, revision: 9, connection: { ...blocked, reason: detail } });
    assert.equal(await failure.count(), 1, 'identical readiness and failure text is not duplicated');

    await update(page, {
        ...failedView, revision: 10, idle: false,
        operation: { label: '正在烧录…', cancelling: false }
    });
    assert.equal(await failure.count(), 0, 'a running retry hides the previous failure');
});

test('Flash shows the host reason and the applicable connection recovery', async t => {
    const { page, main, action, tab, switchTo } = await openFlash(t, projectView);
    assert.ok(await action('flash').isDisabled());
    assert.equal(await action('flash').getAttribute('title'), projectView.connection.reason);
    assert.ok(await main.getByRole('status').filter({ hasText: projectView.connection.reason }).isVisible());
    assert.equal(await action('configureFlash').count(), 0, 'an occupied probe is not a missing target configuration');

    const missingConfig = '请选择与芯片匹配的 OpenOCD 目标配置。';
    const suggested = 'stm32f4x.cfg';
    const configBlocked = {
        ...projectView, revision: 10,
        connection: {
            ...projectView.connection, backend: 'openocd', chip: suggested, targetConfigSuggested: true,
            reason: missingConfig, recovery: 'configuration'
        }
    };
    await update(page, configBlocked);
    assert.ok(await main.getByText('建议目标配置', { exact: true }).isVisible());
    assert.ok(await main.getByText(suggested, { exact: true }).isVisible());
    assert.ok(await main.getByRole('status').filter({ hasText: missingConfig }).isVisible());
    assert.equal(await main.locator('[role="status"] button').count(), 0);
    assert.ok(await action('configureFlash').isVisible(), 'missing configuration has a direct recovery');
    await action('configureFlash').click();
    await posted(page, 'configureFlash', 10);
    await update(page, { ...configBlocked, revision: 11, connection: { ...configBlocked.connection, canConfigure: false } });
    assert.equal(await action('configureFlash').count(), 0, 'does not offer an unavailable configuration action');

    await update(page, {
        ...projectView, revision: 12,
        connection: { ...projectView.connection, reason: '没有找到烧录工具。', recovery: 'tool' }
    });
    await action('flashToolSettings').click();
    await posted(page, 'flashToolSettings', 12);
    await update(page, {
        ...projectView, revision: 13,
        connection: { ...projectView.connection, reason: '请选择用于烧录的探针。', recovery: 'probe' }
    });
    await main.getByRole('button', { name: '选择探针' }).click();
    assert.equal(await page.locator('.ku-nav-item[data-page-id="connection"][aria-selected="true"]').count(), 1,
        'the recovery action opens the advanced connection tab');
    assert.ok(await main.getByRole('heading', { level: 2 }).isVisible());
    assert.ok(await tab('高级连接').evaluate(node => node === document.activeElement), 'navigation leaves keyboard focus on the new tab');
    assert.ok(await main.getByText('4000 kHz', { exact: true }).isVisible());
    const probe = main.locator('#ku-probe-select');
    assert.equal(await probe.inputValue(), 'E6624A8D');
    assert.ok(await probe.locator('option[value="DUPLICATE"]').isDisabled());
    await probe.selectOption('B5224103');
    await posted(page, 'setFlashProbe', 13, 'B5224103');
    assert.equal(await probe.inputValue(), 'E6624A8D', 'host confirmation precedes changing the programming probe');
    await action('scanProbes').click();
    await posted(page, 'scanProbes', 13);
    const backend = main.locator('#ku-backend-select');
    assert.equal(await backend.inputValue(), 'pyocd');
    assert.equal(await backend.locator('option[value="uv4"]').count(), 0);
    await backend.selectOption('openocd');
    await posted(page, 'setFlashBackend', 13, 'openocd');
    await switchTo('烧录');
    await main.getByRole('button', { name: '高级连接', exact: true }).click();
    assert.equal(await tab('高级连接').getAttribute('aria-selected'), 'true');
});

test('missing OpenOCD offers a manual install without triggering programming', async t => {
    const missingTool = {
        ...projectView,
        connection: { ...projectView.connection, backend: 'openocd', reason: 'OpenOCD not found.',
            recovery: 'tool', toolInstall: { backend: 'openocd', installing: false } }
    };
    const { page, main, action, switchTo } = await openFlash(t, missingTool, 'en');
    const install = main.getByRole('button', { name: 'Install OpenOCD' });
    assert.ok(await install.isEnabled());
    assert.match(await install.getAttribute('class'), /\bku-button-primary\b/);
    assert.ok(await action('flashToolSettings').isEnabled());
    assert.ok(await action('flash').isDisabled());
    await switchTo('Advanced connection');
    assert.ok(await install.isEnabled());
    assert.ok(await action('flashToolSettings').isEnabled());
    await switchTo('Flash');
    await install.click();
    await posted(page, 'installFlashTool', missingTool.revision);

    await update(page, { ...missingTool, revision: 8, connection: {
        ...missingTool.connection, toolInstall: { backend: 'openocd', installing: true }
    } });
    const installing = main.getByRole('button', { name: 'Installing OpenOCD…' });
    const progress = main.getByRole('progressbar', { name: 'Installing OpenOCD…' });
    assert.ok(await installing.isDisabled());
    assert.ok(await progress.isVisible());
    assert.ok(await action('flashToolSettings').isEnabled());
    await switchTo('Advanced connection');
    assert.ok(await installing.isDisabled());
    assert.ok(await progress.isVisible());

    await update(page, { ...readyView, revision: 9, connection: { ...readyView.connection, backend: 'openocd' } });
    assert.equal(await action('installFlashTool').count(), 0);
    await switchTo('Flash');
    assert.equal(await action('installFlashTool').count(), 0);
    assert.ok(await action('flash').isEnabled());
    assert.deepEqual(await page.evaluate(() => window.__posted.filter(message => message.type === 'action')),
        [{ type: 'action', action: 'installFlashTool', revision: missingTool.revision }]);
});

test('Flash offers to install pyOCD or open the J-Link download', async t => {
    const { page, main, action } = await openFlash(t, projectView, 'en');
    assert.equal(await action('installFlashTool').count(), 0);
    for (const [backend, label, revision] of [['pyocd', 'Install pyOCD', 8], ['jlink', 'Download J-Link', 9]]) {
        await update(page, { ...projectView, revision, connection: { ...projectView.connection, backend,
            reason: `${backend} not found.`, recovery: 'tool', toolInstall: { backend, installing: false } } });
        await main.getByRole('button', { name: label, exact: true }).click();
        await posted(page, 'installFlashTool', revision);
        assert.ok(await action('flashToolSettings').isEnabled());
        assert.ok(await action('flash').isDisabled());
    }
    assert.deepEqual(await page.evaluate(() => window.__posted.filter(message => message.type === 'action')), [
        { type: 'action', action: 'installFlashTool', revision: 8 },
        { type: 'action', action: 'installFlashTool', revision: 9 }
    ]);
});

test('missing ELF offers a build without programming or switching to another artifact', async t => {
    const noElf = '请先编译活动目标，生成 ELF 固件。';
    const { page, main, action, switchTo } = await openFlash(t, {
        ...readyView, firmware: undefined, firmwareIssue: noElf,
        connection: { ...readyView.connection, canProgram: false }
    });
    assert.ok(await action('flash').isDisabled());
    assert.ok(await main.getByRole('status').filter({ hasText: noElf }).isVisible());
    assert.equal(await action('configureFlash').count(), 0);
    assert.equal(await action('build').count(), 1);
    await action('build').click();
    await posted(page, 'build', 7);
    assert.deepEqual(await page.evaluate(() => window.__posted.filter(m => m.type === 'action').map(m => m.action)), ['build']);
    await update(page, {
        ...readyView, firmware: undefined, firmwareIssue: '已关闭输出镜像。', canBuildFirmware: false,
        connection: { ...readyView.connection, canProgram: false, canBuildAndProgram: false }
    });
    assert.equal(await action('build').count(), 0, 'do not suggest a build when it cannot produce the target ELF');
    assert.equal(await action('buildAndProgram').count(), 0);
    assert.ok(await action('browseFirmware').isEnabled());
    const manualPath = 'D:/work/firmware/validation/release.elf';
    await update(page, {
        ...readyView, revision: 8, firmwareSource: 'manual',
        firmware: { name: 'release.elf', path: manualPath, provenance: 'unknown' },
        firmwareIssue: '所选固件文件不存在或为空。',
        connection: { ...readyView.connection, canProgram: false, canBuildAndProgram: false }
    });
    assert.ok(await main.getByText(manualPath, { exact: true }).isVisible());
    assert.ok(await main.getByText('不可用', { exact: true }).isVisible());
    assert.ok(await action('flash').isDisabled());
    await switchTo('编译');
    assert.ok(await action('buildAndProgram').isDisabled());
});

test('an active project without µVision explains why it cannot build and offers installation settings', async t => {
    const reason = '未检测到 µVision';
    const recoveryAction = { action: 'configureInstallation', label: '选择 Keil 安装目录' };
    const { page, action, switchTo } = await openFlash(t, {
        ...readyView, firmware: undefined, firmwareIssue: reason, canBuildFirmware: false,
        build: { ...readyView.build, enabled: false, reason, recoveryAction },
        connection: { ...readyView.connection, reason, recoveryAction, canProgram: false, canBuildAndProgram: false }
    });
    assert.equal(await action('build').count(), 0);
    await action('configureInstallation').click();
    await posted(page, 'configureInstallation', readyView.revision);
    await switchTo('编译');
    assert.equal(await action('build').getAttribute('title'), reason);
    assert.ok(await action('configureInstallation').isEnabled());
    await update(page, { ...readyView, connection: {
        ...readyView.connection, canBuildAndProgram: false, buildAndProgramReason: '已关闭输出镜像。'
    } });
    assert.equal(await action('buildAndProgram').getAttribute('title'), '已关闭输出镜像。');
    assert.ok(await action('build').isEnabled());
    assert.equal(await action('configureInstallation').count(), 0);
});

test('Advanced connection shows passive USB arrivals without submitting any scan action', async t => {
    const view = {
        ...projectView, probe: { scanning: false, canScan: true, probes: [] }
    };
    const { page } = await openFlash(t, view, 'en');
    await page.locator('#ku-tab-connection').click();
    const select = page.locator('#ku-probe-select');
    assert(await select.isDisabled());
    const value = 'usb:cmsis-dap:USB123';
    await update(page, { ...view, probe: { ...view.probe, usbProbes: [
        { name: 'DAP from Windows', serial: 'USB123', value }, { name: 'ST-Link without a serial' }
    ] } });
    assert(await select.isEnabled());
    await page.getByText('Connected via USB: ST-Link without a serial').waitFor();
    assert.deepEqual(await page.evaluate(() => window.__posted.filter(message => message.type === 'action')), []);
    assert(await page.evaluate(() => window.__posted.some(message => message.type === 'page' && message.id === 'connection')));
    await select.selectOption(value);
    await posted(page, 'setFlashProbe', view.revision, value);
    await update(page, view);
    assert(await select.isDisabled());
});

test('Advanced connection shows each OpenOCD config file once and in order', async t => {
    const { page, main, switchTo } = await openFlash(t, {
        ...readyView, language: 'en',
        connection: {
            ...readyView.connection, backend: 'openocd',
            rows: [{ label: 'Transport', value: 'SWD' }],
            profileRows: [
                { label: 'Transport', value: 'SWD' },
                { label: 'Config file', value: 'board/setup.cfg' },
                { label: 'Config file', value: 'board/setup.cfg' },
                { label: 'Config file', value: 'target/extra.cfg' }
            ]
        }
    }, 'en');
    await switchTo('Advanced connection');
    const configRows = main.locator('.ku-kv').filter({ has: page.getByText('Config file', { exact: true }) });
    assert.deepEqual(await configRows.locator('.ku-kv-value').allTextContents(), ['board/setup.cfg', 'target/extra.cfg']);
    assert.equal(await main.getByText('SWD', { exact: true }).count(), 1, 'shared details are not duplicated');
});

test('chip identification can scan, select, and read SWD without a project or ELF', async t => {
    const { page, main, tab, action } = await openFlash(t, standaloneView);
    assert.ok(await tab('芯片识别').isVisible(), 'chip identification is reachable without a project');
    await tab('烧录').press('ArrowRight');
    await page.getByRole('tabpanel', { name: '芯片识别' }).waitFor();
    assert.ok(await tab('芯片识别').evaluate(node => node === document.activeElement));
    assert.equal(await action('flash').count(), 0);
    assert.equal(await action('browseFirmware').count(), 0);
    assert.ok(await action('detectAnyChip').isDisabled(), 'enumeration is not a chip read');
    await action('scanDetectionProbes').click();
    await posted(page, 'scanDetectionProbes', 21);
    await update(page, { ...standaloneView, revision: 22, idle: false, detector: { ...detector, scanning: true } });
    assert.ok(await action('scanDetectionProbes').isDisabled());
    assert.ok(await main.getByRole('status').filter({ hasText: '正在扫描探针' }).isVisible());
    await update(page, { ...standaloneView, revision: 23, detector });
    const probe = main.locator('#ku-detection-probe-select');
    assert.ok(await probe.locator('option[value="DUPLICATE"]').isDisabled());
    await probe.selectOption('USB-101');
    await posted(page, 'setDetectionProbe', 23, 'USB-101');
    assert.equal(await probe.inputValue(), '', 'host must confirm the physical probe');
    const selected = { ...detector, selected: 'USB-101', canDetect: true };
    await update(page, { ...standaloneView, revision: 24, detector: selected });
    assert.equal(await probe.inputValue(), 'USB-101');
    await action('detectAnyChip').click();
    await posted(page, 'detectAnyChip', 24);

    await update(page, { ...standaloneView, revision: 25, idle: false, detector: { ...selected, detecting: true, canDetect: false } });
    assert.ok(await action('detectAnyChip').isDisabled());
    assert.ok(await action('scanDetectionProbes').isDisabled());
    assert.ok(await probe.isDisabled());
    assert.equal(await action('stop').count(), 0, 'the read is not a programming operation');
    const result = main.getByRole('region', { name: 'SWD 识别结果' });
    const project = { ...projectView.project, device: 'STM32F103C8' };
    const model = result.locator('.ku-kv').filter({ has: page.getByText('芯片型号', { exact: true }) });
    const projectDevice = result.locator('.ku-kv').filter({ has: page.getByText('工程目标', { exact: true }) });
    await update(page, { ...standaloneView, project, revision: 26, detector: {
        ...selected, detection: { core: 'Cortex-M4', cpuid: '0x410fc241', dpId: '0x2ba01477' }
    } });
    assert.ok(await result.getByText('部分识别', { exact: true }).isVisible());
    assert.ok(await model.getByText('未识别', { exact: true }).isVisible(), 'ARM identifiers do not identify the chip model');
    assert.ok(await projectDevice.getByText('STM32F103C8', { exact: true }).isVisible(), 'the project device is shown separately');
    for (const value of ['Cortex-M4', '0x410fc241', '0x2ba01477']) {
        assert.ok(await result.getByText(value, { exact: true }).isVisible());
    }
    await update(page, { ...standaloneView, project, revision: 27, detector: {
        ...selected, detection: {
            family: 'STM32F4', core: 'Cortex-M4', deviceId: '0x413',
            models: ['STM32F405', 'STM32F407', 'STM32F415', 'STM32F417']
        }
    } });
    assert.ok(await model.getByText(/候选.*STM32F405.*STM32F407/).isVisible(), 'shared hardware IDs are displayed as candidates');
    assert.ok(await projectDevice.getByText('STM32F103C8', { exact: true }).isVisible());
    assert.ok(await result.getByText('STM32F4', { exact: true }).isVisible());
    assert.ok(await result.getByText('0x413', { exact: true }).isVisible());
    assert.equal(await result.getByText('部分识别', { exact: true }).count(), 0, 'a known family is not shown as unknown');
    const actions = await page.evaluate(() => window.__posted.filter(message => message.type === 'action').map(message => message.action));
    assert.deepEqual(actions, ['scanDetectionProbes', 'setDetectionProbe', 'detectAnyChip']);
    await page.screenshot({ path: join(shotDir, 'flash-chip-identification-dark.png'), animations: 'disabled' });
});

test('detector reports discovery and read failures separately and offers tool settings/manual selection', async t => {
    const scanError = '没有可用的 USB 探针枚举工具。';
    const { page, main, action, switchTo } = await openFlash(t, {
        ...standaloneView, detector: { ...standaloneView.detector, error: scanError }
    });
    await switchTo('芯片识别');
    const inventory = main.getByRole('region', { name: '物理探针' });
    const result = main.getByRole('region', { name: 'SWD 识别结果' });
    assert.ok(await inventory.getByText(scanError, { exact: true }).isVisible());
    assert.equal(await result.getByText(scanError, { exact: true }).count(), 0);
    await action('configureDetectionProbe').click();
    await posted(page, 'configureDetectionProbe', 21);
    const missingTool = '未找到 OpenOCD。';
    const selected = { ...detector, selected: 'DAP-208' };
    await update(page, { ...standaloneView, revision: 22, detector: { ...selected, reason: missingTool } });
    assert.ok(await result.getByText(missingTool, { exact: true }).isVisible());
    assert.ok(await action('detectAnyChip').isDisabled());
    await action('probeToolSettings').click();
    await posted(page, 'probeToolSettings', 22);
    const probeError = 'SWD 无响应';
    await update(page, { ...standaloneView, revision: 23, detector: { ...selected, canDetect: true, detectionError: probeError } });
    assert.ok(await result.getByText(probeError, { exact: true }).isVisible());
    assert.equal(await inventory.getByText(probeError, { exact: true }).count(), 0);
    assert.ok(await action('detectAnyChip').isEnabled(), 'a failed read allows a retry');
});

test('detector selection stays separate from the programming connection', async t => {
    const { page, main, action, switchTo } = await openFlash(t, { ...readyView, idle: false, detector });
    await switchTo('芯片识别');
    assert.equal(await page.locator('.ku-panel-header .page-title').textContent(), '烧录与调试');
    assert.equal(await page.locator('.ku-panel-header .page-subtitle').textContent(), 'motion / Debug · STM32F407VGTx');
    assert.equal(await main.locator('.page-subtitle').count(), 0);
    assert.ok(await action('scanDetectionProbes').isEnabled(), 'a broken project does not prevent standalone detection');
    await main.locator('#ku-detection-probe-select').selectOption('USB-101');
    await posted(page, 'setDetectionProbe', 7, 'USB-101');
    await update(page, { ...readyView, revision: 8, detector: { ...detector, selected: 'USB-101', canDetect: true } });
    await switchTo('高级连接');
    assert.equal(await main.locator('#ku-probe-select').inputValue(), 'E6624A8D');
    assert.equal(await main.locator('#ku-backend-select').inputValue(), 'pyocd');
    await switchTo('烧录');
    assert.equal(await page.locator('.ku-panel-header .page-title').textContent(), '烧录与调试');
    assert.ok(await main.getByText('CMSIS-DAP (E6624A8D)', { exact: true }).isVisible());
});

test('Debug generates Cortex-Debug configuration without a probe or a built image', async t => {
    const offlineView = {
        ...projectView, firmware: undefined,
        connection: {
            ...projectView.connection, backend: 'jlink', probe: undefined, reason: '没有连接探针。',
            canConfigure: false, canProgram: false, canBuildAndProgram: false
        },
        probe: { scanning: false, canScan: false, probes: [] }
    };
    const { page, main, action, switchTo } = await openFlash(t, offlineView);
    await switchTo('调试');
    const backend = main.getByRole('combobox', { name: '调试后端' });
    const configure = action('configureEditorDebug');
    assert.ok(await main.getByText('D:/work/motion/Objects/motion.axf', { exact: true }).isVisible(), 'shows the planned symbol path before build');
    assert.ok(await main.getByText('D:/work/motion/.vscode/launch.json', { exact: true }).isVisible());
    assert.equal(await main.getByRole('combobox').count(), 1, 'no physical-probe controls on Debug');
    assert.equal(await main.getByRole('button').count(), 1, 'the tab never offers Start or Attach');
    assert.equal(await main.locator('.ku-button-primary:not(:disabled)').count(), 1);
    assert.match(await configure.textContent(), /一键配置 Cortex-Debug/);
    assert.equal(await backend.inputValue(), 'pyocd', 'the debug server has an independent default');
    await configure.click();
    await posted(page, 'configureEditorDebug', 7, 'pyocd');
    await backend.selectOption('openocd');
    await switchTo('烧录');
    const manual = 'D:/work/firmware/unrelated.elf';
    await update(page, {
        ...offlineView, revision: 8, firmwareSource: 'manual',
        firmware: { name: 'unrelated.elf', path: manual, provenance: 'unknown' },
        connection: { ...offlineView.connection, backend: 'pyocd' }
    });
    await switchTo('调试');
    assert.equal(await backend.inputValue(), 'openocd', 'changing the programming backend does not reset the debug choice');
    assert.equal(await main.getByText(manual, { exact: true }).count(), 0, 'programming firmware does not replace target symbols');
    await configure.click();
    await posted(page, 'configureEditorDebug', 8, 'openocd');
    const actions = await page.evaluate(() => window.__posted.filter(message => message.type === 'action').map(message => message.action));
    assert.deepEqual(actions, ['configureEditorDebug', 'configureEditorDebug'], 'generation never asks the host to scan or start a session');
    await page.screenshot({ path: join(shotDir, 'flash-cortex-debug-dark.png'), animations: 'disabled' });

    const blockedReason = '请在本地工作区打开 Keil 工程。';
    await update(page, { ...offlineView, revision: 9, debug: { canConfigure: false, reason: blockedReason } });
    assert.ok(await main.getByRole('status').filter({ hasText: blockedReason }).isVisible());
    assert.ok(await configure.isDisabled());
});

test('Programming progress remains visible in Flash and the log', async t => {
    const { page, main, action, switchTo, tab } = await openFlash(t, readyView);
    await switchTo('烧录');
    const operation = { label: '正在烧录…', cancelling: false };
    const log = 'Erasing…\nWriting 0x08000000';
    await update(page, { ...readyView, revision: 9, idle: false, operation, log });
    assert.ok(await action('flash').isDisabled());
    assert.ok(await action('browseFirmware').isDisabled());
    assert.ok(await main.getByRole('progressbar').isVisible());
    await switchTo('烧录日志');
    assert.equal(await action('flash').count(), 0);
    assert.ok(await main.getByText(log, { exact: true }).isVisible());
    assert.ok(await main.getByRole('progressbar').isVisible());
    await action('stop').click();
    await posted(page, 'stop', 9);
    await update(page, { ...readyView, revision: 10, idle: false, operation: { label: '正在停止…', cancelling: true }, log });
    assert.ok(await main.getByRole('status').filter({ hasText: '正在停止…' }).isVisible());
    assert.ok(await action('stop').isDisabled());
    assert.equal(await tab('烧录日志').getAttribute('aria-selected'), 'true');
    await switchTo('编译');
    assert.ok(await action('output').isVisible(), 'show the live log even when another operation is running');
    await action('output').click();
    await posted(page, 'output', 10);
    await update(page, { ...readyView, revision: 11 });
    await switchTo('编译');
    for (const command of ['build', 'rebuild', 'clean', 'openReport', 'buildAndProgram', 'problems', 'refreshArtifacts', 'openOutputFolder']) {
        assert.ok(await action(command).isVisible(), `${command} is reachable from Build`);
    }
    await action('buildAndProgram').click();
    await posted(page, 'buildAndProgram', 11);
});

test('compact tabs stay readable and panes scroll without horizontal overflow', async t => {
    const manualPath = 'D:/work/firmware/validation/' + 'very-long-firmware-release-name-'.repeat(4) + 'signed.elf';
    const { page, main, tabs, tab, action, switchTo } = await openFlash(t, {
        ...readyView, language: 'en', firmwareSource: 'manual',
        firmware: { name: 'release.elf', path: manualPath, provenance: 'unknown' },
        log: Array.from({ length: 72 }, (_, i) => `Writing block ${i + 1}`).join('\n'),
        detector: { ...detector, selected: 'USB-101', canDetect: true, detection: { family: 'STM32F4', cpuid: '0x410fc241' } },
        connection: { ...readyView.connection, canBuildAndProgram: false },
        debug: { ...readyView.debug, executable: `${manualPath}.axf`, launchFile: `${manualPath}/.vscode/launch.json` }
    }, 'en', 360);
    const names = ['Flash', 'Chip identification', 'Debug', 'Flash log', 'Build', 'Advanced connection'];
    assert.deepEqual((await tabs.getByRole('tab').allTextContents()).map(text => text.trim()), names);
    for (const width of [280, 360, 561, 721, 900]) {
        await page.setViewportSize({ width, height: 640 });
        for (const name of names) {
            const labelFits = await tab(name).evaluate(node => {
                const label = node.querySelector('.ku-nav-label');
                const range = document.createRange();
                range.selectNodeContents(label);
                const text = range.getBoundingClientRect();
                const available = label.getBoundingClientRect();
                const tabBounds = node.getBoundingClientRect();
                return text.left >= Math.max(0, available.left - 1) && text.right <= Math.min(innerWidth, available.right + 1) &&
                    text.top >= tabBounds.top && text.bottom <= tabBounds.bottom;
            });
            assert.ok(labelFits, `${name} is not clipped at ${width}px`);
        }
    }
    await page.setViewportSize({ width: 360, height: 640 });
    for (const name of names) {
        await switchTo(name);
        const overflow = await main.evaluate(node =>
            Math.max(document.documentElement.scrollWidth - innerWidth, node.scrollWidth - node.clientWidth));
        assert.ok(overflow <= 1, `${name} has no horizontal overflow (${overflow}px)`);
    }
    await switchTo('Flash');
    for (const command of ['browseFirmware', 'useTargetFirmware', 'flash']) {
        const box = await action(command).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 360 && box.y + box.height <= 640,
            `${command} fits on the first narrow screen`);
    }
    await page.screenshot({ path: join(shotDir, 'flash-debug-workbench-narrow.png'), animations: 'disabled' });
    await switchTo('Chip identification');
    await page.screenshot({ path: join(shotDir, 'flash-chip-identification-narrow.png'), animations: 'disabled' });
    await switchTo('Debug');
    const configureBox = await action('configureEditorDebug').boundingBox();
    assert.ok(configureBox && configureBox.x >= 0 && configureBox.x + configureBox.width <= 360 &&
        configureBox.y + configureBox.height <= 640, 'the Cortex-Debug action fits on the first narrow screen');
    await page.screenshot({ path: join(shotDir, 'flash-cortex-debug-narrow.png'), animations: 'disabled' });
    await switchTo('Flash log');
    assert.ok(await page.locator('.ku-content').evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop > 0; }));
    const tabsAfterScroll = await tabs.boundingBox();
    assert.ok(tabsAfterScroll && tabsAfterScroll.y >= 0 && tabsAfterScroll.y + tabsAfterScroll.height <= 640,
        'top navigation stays in view while the log scrolls');
    await switchTo('Build');
    await switchTo('Flash log');
    await page.waitForFunction(() => document.querySelector('.ku-content').scrollTop > 0, undefined, { timeout: 2000 });
});
