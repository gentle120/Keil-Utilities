const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { uiStrings } = require('../out/src/strings');

const root = path.resolve(__dirname, '..');
const origin = 'http://keil-settings.test';
const output = path.join(root, 'dist', 'validation');
const settings = {
    type: 'settings', language: 'zh-CN', text: uiStrings('zh-CN'), product: 'ARM',
    project: 'Motion Controller', path: 'D:\\Board\\Motion Controller.uvprojx',
    name: 'ProductionBootloaderForSTM32F429WithLongerTargetName',
    device: 'STM32F429ZITx', toolchain: 'AC6',
    compiler: { includePath: '../Drivers;../CMSIS/Include', define: 'STM32F429xx,  PAIR(1,2) ', undefine: '', misc: '-Wall' },
    output: { directory: '.\\Objects\\Production', name: 'firmware', hex: true }
};

function nativeWithValues(native, values) {
    const update = fields => fields.map(field => Object.hasOwn(values, field.id) ? { ...field, value: values[field.id] } : field);
    return { paths: update(native.paths), memory: native.memory.map(group => ({ ...group, fields: update(group.fields) })) };
}

async function checkPathPreviews() {
    const { previewSettingsPath } = require('../out/src/settingsPaths');
    const file = path.join(root, 'res', 'template', 'ARM.uvprojx');
    const template = path.dirname(file);
    const missing = path.join(template, '__not_a_keil_layout__.sct');
    assert.deepEqual(await previewSettingsPath(root, '".\\res/template";.\\res\\__not_a_keil_directory__', 'paths', true), [
        { configured: '".\\res/template"', resolved: template },
        { configured: '.\\res\\__not_a_keil_directory__', resolved: path.join(root, 'res', '__not_a_keil_directory__'), status: 'missing' }
    ]);
    assert.deepEqual(await previewSettingsPath(template, './ARM.uvprojx', 'file', true), [
        { configured: './ARM.uvprojx', resolved: file }
    ]);
    assert.deepEqual(await previewSettingsPath(template, '../icon;../__not_a_keil_directory__', 'paths', true, [root]), [
        { configured: '../icon', resolved: path.join(root, 'res', 'icon') },
        { configured: '../__not_a_keil_directory__', resolved: path.join(root, 'res', '__not_a_keil_directory__'), status: 'missing' }
    ], 'parent-relative paths within a trusted workspace receive existence checks');
    assert.deepEqual(await previewSettingsPath(template, '.\\__not_a_keil_layout__.sct', 'file', false), [
        { configured: '.\\__not_a_keil_layout__.sct', resolved: missing }
    ], 'dormant scatter files can be resolved without warning about their existence');
    const lstat = fs.lstat;
    const attempted = [];
    fs.lstat = async location => { attempted.push(location); throw new Error('unexpected filesystem probe'); };
    try {
        const unchecked = ['\\\\untrusted.invalid\\share\\headers', '//untrusted.invalid/share', '$P\\Headers',
            '${workspaceFolder}/Includes', '%SDKROOT%\\Include'];
        assert.deepEqual(await previewSettingsPath(root, unchecked.join(';'), 'paths', true),
            unchecked.map(configured => ({ configured, status: 'unchecked' })));
        assert.deepEqual(await previewSettingsPath('\\\\untrusted.invalid\\share\\project', '..\\SDK', 'paths', true),
            [{ configured: '..\\SDK', status: 'unchecked' }]);
        assert.deepEqual(await previewSettingsPath(root, '..\\SDK', 'paths', true, [root, '\\\\untrusted.invalid\\share']),
            [{ configured: '..\\SDK', resolved: path.resolve(root, '..', 'SDK'), status: 'unchecked' }]);
    } finally {
        fs.lstat = lstat;
    }
    assert.deepEqual(attempted, [], 'path previews must not probe uninterpreted paths');
    const junction = path.join(root, '__include_junction__');
    const throughJunction = path.join(junction, 'Includes');
    fs.lstat = async location => {
        attempted.push(location);
        return location === junction ? { isSymbolicLink: () => true } : lstat(location);
    };
    try {
        assert.deepEqual(await previewSettingsPath(template, '../../__include_junction__/Includes', 'paths', true, [root]), [
            { configured: '../../__include_junction__/Includes', resolved: throughJunction, status: 'unchecked' }
        ]);
    } finally {
        fs.lstat = lstat;
    }
    assert(attempted.includes(junction) && !attempted.includes(throughJunction), 'a path preview must not follow a directory link');
}

async function main() {
    await checkPathPreviews();
    const browser = await chromium.launch({ channel: 'msedge' });
    try {
        const page = await browser.newPage({ viewport: { width: 1030, height: 810 } });
        const failures = [];
        page.on('pageerror', error => failures.push(error.message));
        page.on('response', response => { if (!response.ok()) failures.push(response.url()); });
        await page.addInitScript(() => {
            window.__KU_DISABLE_AUTOSAVE__ = true;
            window.messages = [];
            window.previewRequests = [];
            window.acquireVsCodeApi = () => ({
                postMessage: message => (message.action === 'previewPaths' ? window.previewRequests : window.messages).push(message),
                getState: () => undefined,
                setState: () => undefined
            });
        });
        const messagesBundle = JSON.stringify({
            ...uiStrings('zh-CN'),
            loading: '正在读取目标设置…',
            'init-timeout': '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
        }).replace(/</g, '\\u003c');
        const html = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${origin}/settings/index.css">
<link rel="stylesheet" href="${origin}/assets/codicon.css">
</head><body class="ku-settings"><div id="root"></div>
<script type="application/json" id="ku-messages">${messagesBundle}</script>
<script src="${origin}/settings/index.js"></script></body></html>`;
        const assets = new Map([
            ['/settings/index.css', path.join(root, 'out', 'webview', 'settings', 'index.css')],
            ['/settings/index.js', path.join(root, 'out', 'webview', 'settings', 'index.js')],
            ['/assets/codicon.css', path.join(root, 'out', 'webview', 'assets', 'codicon.css')],
            ['/assets/codicon.ttf', path.join(root, 'out', 'webview', 'assets', 'codicon.ttf')]
        ]);
        await page.route(`${origin}/**`, async route => {
            const asset = new URL(route.request().url()).pathname;
            if (asset === '/') return route.fulfill({ contentType: 'text/html', body: html });
            if (assets.has(asset)) return route.fulfill({ path: assets.get(asset) });
            return route.fulfill({ status: 404 });
        });
        const publish = data => page.evaluate(value => new Promise(resolve => {
            const received = event => {
                if (event.source !== window || event.data?.type !== value.type) return;
                window.removeEventListener('message', received);
                resolve();
            };
            window.addEventListener('message', received);
            window.postMessage(value, '*');
        }), data);
        const publishSettings = data => publish({ ...data, resetDraft: true });
        const messages = () => page.evaluate(() => window.messages);
        const noOverflow = async () => assert(await page.evaluate(() => {
            const content = document.querySelector('.settings-scroll');
            return document.documentElement.scrollWidth <= innerWidth && content.scrollWidth <= content.clientWidth;
        }));
        const checkTopNavigation = async () => {
            const nav = page.getByRole('tablist');
            const [bar, panel] = await Promise.all([nav.boundingBox(), page.getByRole('tabpanel').boundingBox()]);
            assert.ok(bar && panel && bar.y + bar.height <= panel.y + 1, 'target options tabs stay above the content');
            assert.equal(await nav.getAttribute('aria-orientation'), 'horizontal');
        };
        const checkControls = async panel => {
            const issues = await panel.evaluate(section => {
                const result = [];
                const bounds = section.getBoundingClientRect();
                const measure = document.createElement('canvas').getContext('2d');
                for (const field of section.querySelectorAll('[data-field]')) {
                    const controls = [...field.querySelectorAll('input, textarea, select, button')]
                        .filter(control => control.getClientRects().length);
                    const boxes = controls.map(control => control.getBoundingClientRect());
                    const name = field.dataset.field;
                    if (controls.filter(control => control.id === name).length > 1) {
                        result.push(`${name}: duplicate field control`);
                    }
                    for (let index = 0; index < boxes.length; index++) {
                        const box = boxes[index];
                        if (box.left < bounds.left - 1 || box.right > bounds.right + 1 || box.width < 12) {
                            result.push(`${name}: clipped control`);
                        }
                        if (boxes.slice(index + 1).some(other =>
                            Math.min(other.right, box.right) - Math.max(other.left, box.left) > 1 &&
                            Math.min(other.bottom, box.bottom) - Math.max(other.top, box.top) > 1)) {
                            result.push(`${name}: overlapping controls`);
                        }
                        const control = controls[index];
                        if (field.matches('.memory-address [data-field]') && control.matches('input')) {
                            const style = getComputedStyle(control);
                            measure.font = `${style.fontSize} ${style.fontFamily}`;
                            const space = control.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
                            if (measure.measureText(control.value).width > space + 1) {
                                result.push(`${name}: address is not fully readable`);
                            }
                        }
                    }
                }
                return result;
            });
            assert.deepEqual(issues, [], `controls are readable at ${page.viewportSize().width}px`);
            await noOverflow();
        };
        const checkSaveBar = () => page.evaluate(() => {
            const content = document.querySelector('.settings-scroll');
            const bar = document.querySelector('footer');
            const before = bar.getBoundingClientRect();
            content.scrollTop = content.scrollHeight;
            const after = bar.getBoundingClientRect();
            const scroll = content.scrollTop;
            content.scrollTop = 0;
            return scroll > 0 && before.top === after.top && content.getBoundingClientRect().bottom <= after.top && after.bottom <= innerHeight;
        });
        const theme = light => page.evaluate(light => {
            const style = document.createElement('style');
            style.textContent = `:root {
                --vscode-editor-background: ${light ? '#ffffff' : '#1e1e1e'};
                --vscode-foreground: ${light ? '#333333' : '#cccccc'};
                --vscode-editor-foreground: ${light ? '#333333' : '#cccccc'};
                --vscode-descriptionForeground: ${light ? '#616161' : '#a0a0a0'};
                --vscode-settings-headerForeground: ${light ? '#444444' : '#e7e7e7'};
                --vscode-settings-headerBorder: ${light ? '#d4d4d4' : '#474747'};
                --vscode-settings-modifiedItemIndicator: ${light ? '#0066bf' : '#0c7d9d'};
                --vscode-input-background: ${light ? '#ffffff' : '#313131'};
                --vscode-input-foreground: ${light ? '#333333' : '#cccccc'};
                --vscode-input-border: ${light ? '#8d8d8d' : '#5a5a5a'};
                --vscode-button-background: ${light ? '#005fb8' : '#0078d4'};
                --vscode-button-foreground: #ffffff;
                --vscode-button-hoverBackground: ${light ? '#0258a8' : '#026ec1'};
                --vscode-toolbar-hoverBackground: ${light ? '#e8e8e8' : '#333333'};
                --vscode-focusBorder: ${light ? '#005fb8' : '#007fd4'};
                --vscode-errorForeground: ${light ? '#a31515' : '#f48771'};
                --vscode-testing-iconPassed: ${light ? '#007100' : '#89d185'};
                --vscode-editorWarning-foreground: ${light ? '#855f00' : '#cca700'};
                --vscode-panel-border: ${light ? '#d4d4d4' : '#474747'};
                --vscode-sideBar-background: ${light ? '#f3f3f3' : '#252526'};
                --vscode-list-hoverBackground: ${light ? '#e8e8e8' : '#2a2d2e'};
                --vscode-list-activeSelectionBackground: ${light ? '#0060c0' : '#04395e'};
                --vscode-list-activeSelectionForeground: #ffffff;
                --vscode-editorWidget-background: ${light ? '#f3f3f3' : '#252526'};
            }`;
            document.head.append(style);
            document.body.className = light ? 'vscode-light' : 'vscode-dark';
        }, light);
        await page.goto(origin);
        await theme(false);
        await page.waitForFunction(() => window.messages.length > 0);
        assert.deepEqual(await messages(), [{ action: 'ready' }]);
        const topHeading = page.locator('.ku-topbar-heading');
        const loadingTitle = await topHeading.textContent();
        assert.ok(await topHeading.isVisible(), 'target options shows its title while loading on a wide editor');
        await page.setViewportSize({ width: 278, height: 810 });
        await publishSettings(settings);
        const save = page.locator('#save');
        await page.getByRole('heading', { name: settings.text.targetSettings }).waitFor();
        assert.equal(await page.locator('#save').isVisible(), true);
        assert.equal(await page.locator('#save').isDisabled(), true);
        assert.equal(await page.locator('#debug-tab').count(), 0, 'debug settings live in the simulation panel');
        assert.equal(await page.locator('.ku-nav-item').count(), 4, 'the overview tab is present');
        assert.equal(await page.locator('.ku-nav-item[aria-selected="true"]').getAttribute('data-page-id'), 'overview', 'target settings opens on the overview');
        await checkTopNavigation();
        await page.setViewportSize({ width: 1030, height: 810 });
        await checkTopNavigation();
        assert.deepEqual([loadingTitle, await topHeading.textContent()], ['目标选项', '目标选项'],
            'the localized target options navigation title remains fixed when a project loads');
        const context = page.getByRole('tabpanel').locator('.page-subtitle');
        const identityLabel = `${settings.project} / ${settings.name}`;
        assert.ok(await context.isVisible(), 'target options overview shows project context in the content');
        assert.equal(await context.textContent(), identityLabel);
        const overview = page.getByRole('region', { name: settings.text.overview, exact: true });
        const identity = overview.getByRole('region', { name: settings.text.targetIdentity, exact: true });
        for (const value of [settings.project, settings.name, settings.path, settings.device, settings.toolchain]) {
            assert.equal(await identity.getByText(value, { exact: true }).isVisible(), true, `overview shows ${value}`);
        }
        const summaryValue = (group, label) => group.getByText(label, { exact: true })
            .evaluate(term => term.nextElementSibling?.textContent.trim());
        const compilerSummary = overview.getByRole('region', { name: settings.text.compilerOptions, exact: true });
        const pathsSummary = overview.getByRole('region', { name: settings.text.pathSettings, exact: true });
        const outputSummary = overview.getByRole('region', { name: settings.text.outputOptions, exact: true });
        assert.equal(await summaryValue(compilerSummary, settings.text.defines), '2', 'a function macro with a comma counts once');
        assert.equal(await summaryValue(pathsSummary, settings.text.includePath), '2');
        assert.equal(await summaryValue(outputSummary, settings.text.outputName), 'firmware');
        const groups = await Promise.all([identity, compilerSummary, pathsSummary, outputSummary].map(group => group.boundingBox()));
        assert.ok(groups.every((group, index) => group && (!index ||
            Math.abs(group.x - groups[0].x) <= 1 && group.y >= groups[index - 1].y + groups[index - 1].height - 1)),
        'overview sections stack in one readable column even at the wide editor size');
        await page.setViewportSize({ width: 1030, height: 720 });
        const [overviewBounds, saveBarBounds] = await Promise.all([
            overview.boundingBox(), page.locator('footer').boundingBox()
        ]);
        assert.ok(overviewBounds && saveBarBounds && overviewBounds.y + overviewBounds.height <= saveBarBounds.y,
            'the full overview fits above the save bar in a shorter wide editor');
        await page.setViewportSize({ width: 1030, height: 810 });
        await fs.mkdir(output, { recursive: true });
        await page.screenshot({ path: path.join(output, 'target-overview-wide-dark.png') });
        await page.setViewportSize({ width: 278, height: 810 });
        await noOverflow();
        await page.screenshot({ path: path.join(output, 'target-overview-dark.png') });
        await compilerSummary.getByRole('button', { name: settings.text.compilerOptions, exact: true }).press('Enter');
        await page.waitForFunction(() => document.activeElement?.id === 'define');
        const definitions = page.getByLabel('预处理宏定义', { exact: true });
        await definitions.fill('PRIMARY_DRAFT');
        await page.getByRole('tab', { name: settings.text.overview, exact: true }).click();
        assert.equal(await summaryValue(compilerSummary, settings.text.defines), '1', 'the overview reflects the draft without saving');
        await page.reload();
        await page.waitForFunction(() => window.messages?.some(message => message.action === 'ready'));
        await publish(settings);
        await page.locator('.ku-nav-item[data-page-id="compiler"]').click();
        assert.equal(await definitions.inputValue(), 'PRIMARY_DRAFT', 'a closed settings panel restores its target draft');
        await publishSettings({ ...settings, name: 'Secondary' });
        assert.equal(await definitions.inputValue(), 'STM32F429xx\nPAIR(1,2)', 'another target starts from its own baseline');
        await definitions.fill('SECONDARY_DRAFT');
        await publish(settings);
        assert.equal(await definitions.inputValue(), 'PRIMARY_DRAFT', 'drafts stay isolated by target name');
        await publishSettings(settings);
        await publishSettings({ ...settings, name: 'Secondary' });
        await publishSettings(settings);
        await definitions.fill('DISCARD_ON_RELOAD');
        await publish({ type: 'projectState', state: 'changed' });
        await page.locator('#reload').click();
        assert.deepEqual((await messages()).at(-1), { action: 'reload', dirty: true });
        await publish(settings);
        assert.equal(await definitions.inputValue(), 'STM32F429xx\nPAIR(1,2)', 'confirmed reload discards the saved draft');
        await page.reload();
        await page.waitForFunction(() => window.messages?.some(message => message.action === 'ready'));
        await publish(settings);
        await page.locator('.ku-nav-item[data-page-id="compiler"]').click();
        assert.equal(await definitions.inputValue(), 'STM32F429xx\nPAIR(1,2)', 'discarded drafts do not return after reopening');
        const tab = name => page.getByRole('tab', { name, exact: true });
        await tab(settings.text.outputOptions).click();
        assert.equal(await page.locator('#output .fields').evaluate(fields => getComputedStyle(fields).display), 'block', 'output settings stack one per row');
        assert.ok(await page.locator('#output .field').count() >= 3, 'output rows render');
        await tab(settings.text.compilerOptions).click();
        await noOverflow();
        await page.setViewportSize({ width: 278, height: 480 });
        assert(await checkSaveBar(), 'form fields scroll above the visible save bar');
        await page.getByLabel('预处理宏定义', { exact: true }).fill('STM32F429xx\nPAIR(1,2)\nDEBUG=1');
        await page.getByText('1 项未保存', { exact: true }).waitFor();
        await noOverflow();
        await page.setViewportSize({ width: 278, height: 1080 });
        await page.screenshot({ path: path.join(output, 'target-options-zh-narrow-dark.png') });
        await page.setViewportSize({ width: 1030, height: 740 });
        await theme(true);
        const text = uiStrings('en');
        const publishSaved = settings => publish({ type: 'result', success: true, label: text.settingsSaved, settings });
        await publishSettings({ ...settings, text, language: 'en' });
        await page.getByRole('tab', { name: 'Compiler options', selected: true }).waitFor();
        assert.equal(await topHeading.textContent(), 'Target options');
        assert.equal(await context.textContent(), `${identityLabel} · ${settings.device} · ${settings.toolchain}`,
            'configuration tabs show the project, target, device and toolchain');
        await tab(text.outputOptions).click();
        const sideBySide = await page.locator('#output .field').first().evaluate(field => {
            const heading = field.querySelector('.field-heading').getBoundingClientRect();
            const control = field.querySelector('input, textarea, .path-control').getBoundingClientRect();
            return control.x > heading.x + 8;
        });
        assert.ok(sideBySide, 'label and control sit side by side on a wide editor');
        await tab(text.compilerOptions).click();
        const defines = page.getByLabel('Preprocessor definitions', { exact: true });
        const name = page.getByLabel('Output file name', { exact: true });
        const hex = page.getByLabel('Create HEX file');
        assert.equal(await defines.inputValue(), 'STM32F429xx\nPAIR(1,2)');
        await defines.fill('Changed');
        await tab(text.outputOptions).click();
        await name.fill('temporary');
        await page.getByText('2 unsaved', { exact: true }).waitFor();
        await tab(text.compilerOptions).click();
        assert.equal(await defines.inputValue(), 'Changed');
        const macroField = page.locator('.field').filter({ has: defines });
        assert(await macroField.evaluate(field => field.hasAttribute('data-modified')));
        await macroField.getByRole('button', { name: 'Revert', exact: true }).click();
        assert.equal(await defines.inputValue(), 'STM32F429xx\nPAIR(1,2)');
        await page.getByText('1 unsaved', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Revert all', exact: true }).click();
        assert.equal(await name.inputValue(), settings.output.name);
        assert.equal(await page.locator('#save').isVisible(), true);

        await defines.fill('');
        await defines.evaluate(field => {
            const clipboardData = new DataTransfer();
            clipboardData.setData('text/plain', 'STM32F429xx,PAIR(1,2),DEBUG=1');
            field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        });
        assert.equal(await defines.inputValue(), 'STM32F429xx\nPAIR(1,2)\nDEBUG=1');
        await tab(text.pathSettings).click();
        const addInclude = page.getByRole('button', { name: 'Add folder (Include paths)', exact: true });
        assert.equal((await addInclude.textContent()).trim(), '', 'path picker does not take space for a text label');
        await addInclude.click();
        assert.deepEqual((await messages()).at(-1), {
            action: 'browse', field: 'includePath', includePaths: '../Drivers\n../CMSIS/Include'
        });
        const includes = page.getByLabel('Include paths', { exact: true });
        await publish({ type: 'picked', field: 'includePath', value: '.\\Headers' });
        await page.waitForFunction(() => document.getElementsByName('includePath')[0].value.endsWith('\\Headers'));
        await publish({ type: 'picked', field: 'includePath', value: '.\\Headers' });
        assert.equal(await includes.inputValue(), '../Drivers\n../CMSIS/Include\n.\\Headers');
        await tab(text.outputOptions).click();
        await page.getByRole('button', { name: 'Browse (Output directory)', exact: true }).click();
        assert.deepEqual((await messages()).at(-1), { action: 'browse', field: 'directory' });
        await publish({ type: 'picked', field: 'directory', value: '.\\Build Results\\' });
        const directory = page.getByLabel('Output directory', { exact: true });
        assert.equal(await directory.inputValue(), '.\\Build Results\\');
        await directory.fill('./Build Results');
        await name.fill('firmware-debug');
        await hex.uncheck();
        const beforeSave = (await messages()).length;
        await page.keyboard.press("Control+s");
        const expected = {
            action: 'save',
            compiler: { ...settings.compiler, includePath: '../Drivers;../CMSIS/Include;.\\Headers', define: 'STM32F429xx,PAIR(1,2),DEBUG=1' },
            output: { directory: './Build Results', name: 'firmware-debug', hex: false }
        };
        assert.deepEqual((await messages()).slice(beforeSave), [expected]);
        await publish({ type: 'result', label: text.settingsBusy });
        await page.getByText(text.settingsBusy).waitFor();
        assert.equal(await page.locator('#save').isEnabled(), true);
        assert.equal(await name.inputValue(), 'firmware-debug');
        assert.equal(await directory.inputValue(), './Build Results');
        await name.press('Control+s');
        assert.deepEqual((await messages()).slice(beforeSave), [expected, expected]);
        await publishSaved({
            ...settings, text, language: 'en', compiler: expected.compiler,
            output: { ...expected.output, directory: '.\\Build Results\\' }
        });
        await page.getByText(text.settingsSaved).waitFor();
        assert.equal(await tab(text.outputOptions).getAttribute('aria-selected'), 'true');
        assert.equal(await directory.inputValue(), '.\\Build Results\\');
        assert.equal(await page.locator('#save').isVisible(), true);
        await noOverflow();
        await page.setViewportSize({ width: 1030, height: 810 });
        await page.screenshot({ path: path.join(output, 'target-options-en-light.png') });
        await publish({ type: 'projectState', state: 'changed' });
        await page.locator('#disk-change-message').getByText('The Keil project changed on disk.', { exact: true }).waitFor();
        assert.equal(await save.isEnabled(), false, 'a clean form waits for an explicit reload');
        assert.equal((await messages()).filter(message => message.action === 'reload').length, 0,
            'a disk notification no longer starts a reload automatically');
        await publishSettings({ ...settings, text, language: 'en' });
        await name.fill('edited while Keil was open');
        const beforeDiskChange = (await messages()).length;
        await publish({ type: 'projectState', state: 'changed' });
        assert.equal(await save.isEnabled(), false, 'a disk notification disables saving before a save attempt');
        await name.press('Control+s');
        assert.equal((await messages()).length, beforeDiskChange);
        assert.equal(await name.inputValue(), 'edited while Keil was open');
        await page.getByRole('button', { name: 'Reload', exact: true }).click();
        assert.deepEqual((await messages()).at(-1), { action: 'reload', dirty: true });
        await publish({ type: 'result', label: text.settingsBusy });
        assert.equal(await name.inputValue(), 'edited while Keil was open');
        assert.equal(await page.locator('#disk-change-message').textContent(), text.settingsDiskChanged);
        await page.getByRole('button', { name: 'Reload', exact: true }).click();
        await publishSettings({ ...settings, text, language: 'en' });
        await name.fill('unrelated edit');
        const preserved = (await messages()).length;
        await page.keyboard.press('Control+s');
        assert.equal((await messages())[preserved].compiler.define, settings.compiler.define);
        await publish({ type: 'result', label: text.settingsChanged, conflict: true });
        assert.equal(await page.locator('#save').isVisible(), true);
        await publish({ type: 'projectState', state: 'changed' });
        await page.locator('#disk-change-message').getByText('The Keil project changed on disk.', { exact: true }).waitFor();
        assert.equal(await name.inputValue(), 'unrelated edit');
        assert.equal((await messages()).length, preserved + 1, 'a dirty form waits before requesting a reload');
        await name.press('Control+s');
        assert.equal((await messages()).length, preserved + 1, 'a known conflict blocks the save shortcut as well');
        await page.getByRole('button', { name: 'Reload', exact: true }).click();
        assert.deepEqual((await messages()).at(-1), { action: 'reload', dirty: true });
        await publish({ type: 'reloadCancelled' });
        assert.equal(await name.inputValue(), 'unrelated edit');
        assert.equal(await page.locator('#save').isVisible(), true);
        await page.getByRole('button', { name: 'Reload', exact: true }).click();
        assert.deepEqual((await messages()).at(-1), { action: 'reload', dirty: true });
        await publishSettings({ ...settings, output: { ...settings.output, name: 'saved-in-keil' }, text, language: 'en' });
        await page.waitForFunction(() => document.getElementsByName('name')[0].value === 'saved-in-keil');
        assert.equal(await page.locator('#save').isVisible(), true);
        await publish({ type: 'projectState', state: 'changed' });
        assert.equal(await page.locator('form').evaluate(form => form.inert), false,
            'a changed project must not lock the form before the user confirms a reload');
        assert.equal(await save.isEnabled(), false);
        await page.locator('#disk-change-message').getByText('The Keil project changed on disk.', { exact: true }).waitFor();
        await publish({ type: 'result', label: text.settingsChanged, unavailable: true });
        await page.getByRole('status').getByText(text.settingsChanged).waitFor();
        const reload = page.getByRole('button', { name: 'Reload', exact: true });
        assert.equal(await reload.isVisible(), true, 'an unavailable target keeps the recovery action visible');
        await name.fill('make this change when the target returns');
        assert.equal(await page.locator('#save').isVisible(), true);
        await publish({ type: 'projectState', state: 'current' });
        assert.equal(await name.inputValue(), 'make this change when the target returns');
        assert.equal(await save.isEnabled(), true, 'the restored baseline accepts the existing draft');
        assert.equal(await reload.isVisible(), false);
        await publish({ type: 'projectState', state: 'unavailable' });
        assert.equal(await page.locator('#save').isVisible(), true);
        await publish({ type: 'projectState', state: 'changed' });
        assert.equal(await name.inputValue(), 'make this change when the target returns');
        assert.equal(await save.isEnabled(), false, 'a different replacement baseline still needs confirmation');
        await reload.click();
        assert.deepEqual((await messages()).at(-1), { action: 'reload', dirty: true });
        await publishSettings({ ...settings, text, language: 'en' });
        await name.fill('restored target');
        assert.equal(await page.locator('#save').isEnabled(), true);
        const { parseKeilProject } = require('../out/src/KeilProjectDocument');
        const armXml = await fs.readFile(path.join(root, 'res/template/ARM.uvprojx'), 'utf8');
        const { native } = (await parseKeilProject('Test.uvprojx',
            armXml.replace('<ScatterFile></ScatterFile>', '<ScatterFile>.\\dormant.sct</ScatterFile>'))).targets[0];
        const armSettings = { ...settings, text, language: 'en', native };
        await publishSettings(armSettings);
        assert.equal(await page.getByRole('tab').count(), 5);
        await tab(text.overview).click();
        const memorySummary = page.getByRole('region', { name: text.memorySettings, exact: true });
        assert.equal(await summaryValue(memorySummary, 'IROM1'), '0x10000', 'the overview shows the native region size');
        await publish({ type: 'focusSettings', section: 'paths' });
        assert.equal(await tab(text.pathSettings).getAttribute('aria-selected'), 'true');
        assert.equal(await tab(text.pathSettings).evaluate(button => button === document.activeElement), true);
        const libraries = page.getByLabel('Library search paths', { exact: true });
        const linker = page.getByLabel('Scatter file', { exact: true });
        const paths = page.locator('#paths');
        const memory = page.locator('#memory');
        const outputPanel = page.locator('#output');
        const listing = page.getByLabel('Listing directory', { exact: true });
        assert.equal(await paths.getByText(text.pathGeneratedGroup, { exact: true }).count(), 0);
        assert.equal(await listing.isVisible(), false);
        await tab(text.outputOptions).click();
        assert.equal(await outputPanel.getByLabel('Listing directory', { exact: true }).inputValue(), '.\\Listings\\');
        await outputPanel.getByRole('button', { name: 'Browse (Listing directory)', exact: true }).click();
        assert.deepEqual((await messages()).at(-1), { action: 'browse', field: 'listingDirectory' });
        await publish({ type: 'picked', field: 'listingDirectory', value: '.\\Build Reports\\' });
        assert.equal(await listing.inputValue(), '.\\Build Reports\\');
        await checkControls(outputPanel);
        await page.screenshot({ path: path.join(output, 'target-output-en-light.png') });
        await tab(text.pathSettings).click();
        await paths.getByText(text.linkerSource, { exact: true }).waitFor();
        await paths.getByText('Target memory layout', { exact: true }).waitFor();
        assert.equal(await linker.isEnabled(), false);
        assert.equal(await linker.inputValue(), '.\\dormant.sct');
        await libraries.fill('.\\Libraries');
        const previewRequest = await page.waitForFunction(() => window.previewRequests.at(-1)?.paths?.libraryPath === '.\\Libraries'
            && window.previewRequests.at(-1));
        const request = await previewRequest.jsonValue();
        const preview = { type: 'pathPreviews', revision: request.revision, fields: {
            includePath: [
                { configured: '../Drivers', resolved: 'D:\\Drivers' },
                { configured: '../CMSIS/Include', resolved: 'D:\\CMSIS\\Include', status: 'unchecked' }
            ],
            libraryPath: [{ configured: '.\\Libraries', resolved: 'D:\\Board\\Libraries', status: 'missing' }]
        } };
        await publish(preview);
        const libraryGroup = paths.getByRole('group', { name: 'Search paths' });
        await libraryGroup.getByText('D:\\Board\\Libraries', { exact: true }).waitFor();
        await libraryGroup.getByText(text.pathMissing, { exact: true }).waitFor();
        await libraryGroup.getByText(text.pathUnchecked, { exact: true }).waitFor();
        const resolution = libraryGroup.getByText(text.pathResolved, { exact: true });
        const resolvedDriver = libraryGroup.getByText('D:\\Drivers', { exact: true });
        assert.equal(await resolvedDriver.isVisible(), false, 'successful resolutions do not take up space by default');
        await resolution.click();
        assert.equal(await resolvedDriver.isVisible(), true);
        await resolution.click();
        assert(await save.isEnabled(), 'path warnings must not block saving');
        await libraries.fill('.\\Other Libraries');
        await publish(preview);
        assert.equal(await libraryGroup.getByText('D:\\Board\\Libraries', { exact: true }).isVisible(), false);
        await libraries.fill('.\\Libraries');

        const jumpToMemory = paths.getByRole('button', { name: text.memorySettings, exact: true });
        assert.equal((await jumpToMemory.textContent()).trim(), '', 'the jump does not repeat the tab label');
        await jumpToMemory.click();
        assert.equal(await tab(text.memorySettings).getAttribute('aria-selected'), 'true');
        assert.equal(await tab(text.memorySettings).evaluate(button => button === document.activeElement), true);
        const targetLayout = memory.getByLabel(text.useTargetMemory, { exact: true });
        const flash = memory.getByLabel('IROM1 Size (bytes)', { exact: true });
        assert.equal(await memory.getByRole('table').count(), 1, 'ARM regions share a single table');
        assert.equal(await memory.getByRole('columnheader', { name: 'Start address' }).count(), 1);
        const beforeInvalidAddress = (await messages()).length;
        await flash.fill('0x100000000');
        const invalidAddress = memory.locator('[data-field="IROM1-size"]');
        await invalidAddress.getByRole('alert').waitFor();
        assert.match(await invalidAddress.locator('.field-error').textContent(), /Size \(bytes\).*0 to 4294967295 \(0xFFFFFFFF\)/);
        await page.keyboard.press('Control+s');
        assert.equal(await tab(text.memorySettings).getAttribute('aria-selected'), 'true');
        assert.equal(await flash.evaluate(field => field === document.activeElement), true,
            'an invalid memory option focuses the field that needs correction');
        assert.equal((await messages()).length, beforeInvalidAddress, 'invalid native fields do not reach the save handler');
        await flash.fill('0x10000');
        assert.equal(await invalidAddress.getByRole('alert', { includeHidden: true }).count(), 1);
        assert.equal(await invalidAddress.getByRole('alert').count(), 0, 'corrected values remove the error from the accessibility tree');
        assert.equal(await invalidAddress.locator('.field-error').isVisible(), false);
        for (const [section, region] of [[text.internalRom, 'IROM1'], [text.internalRam, 'IRAM1'],
            [text.externalRom, 'ROM1'], [text.externalRam, 'RAM1']]) {
            const rows = memory.getByRole('rowgroup').filter({ has: page.getByRole('rowheader', { name: section, exact: true }) });
            await rows.getByRole('rowheader', { name: region, exact: true }).waitFor();
        }
        assert.equal(await memory.getByLabel('IRAM1 Start address', { exact: true }).inputValue(), '0x20000000');
        assert.equal(await memory.getByText(text.linkerTargetLayout, { exact: true }).isVisible(), false,
            'the active layout checkbox does not need a second status heading');
        await targetLayout.uncheck();
        await memory.getByText('.\\dormant.sct', { exact: true }).waitFor();
        assert.equal(await flash.isEnabled(), false);
        assert.equal(await flash.inputValue(), '0x10000');
        await memory.getByRole('button', { name: text.pathLinkerGroup, exact: true }).click();
        assert.equal(await tab(text.pathSettings).getAttribute('aria-selected'), 'true');
        assert.equal(await paths.getByRole('heading', { name: text.pathLinkerGroup }).evaluate(heading => heading === document.activeElement), true);
        assert.equal(await linker.isEnabled(), true);
        await linker.fill('');
        await paths.getByText('Linker options (no scatter file)', { exact: true }).waitFor();
        await page.locator('[data-browse="linkerFile"]').click();
        assert.deepEqual((await messages()).at(-1), { action: 'browse', field: 'linkerFile' });
        await publish({ type: 'picked', field: 'linkerFile', value: '.\\layout.sct' });
        assert.equal(await linker.inputValue(), '.\\layout.sct');
        assert.equal(await paths.getByText('.\\layout.sct', { exact: true }).isVisible(), false,
            'the active Scatter path is shown in its editable field, not repeated in the summary');
        await checkControls(paths);
        await page.screenshot({ path: path.join(output, 'target-paths-en-light.png') });
        await tab(text.pathSettings).press('ArrowRight');
        await memory.getByText('.\\layout.sct', { exact: true }).waitFor();
        await memory.locator('[data-field="useTargetMemory"]').getByRole('button', { name: 'Revert', exact: true }).click();
        assert.equal(await targetLayout.isChecked(), true);
        await flash.fill('73728');
        await page.screenshot({ path: path.join(output, 'target-memory-en-light.png') });
        await checkControls(memory);
        await page.setViewportSize({ width: 278, height: 810 });
        await theme(false);
        await publish({ type: 'focusSettings', section: 'memory' });
        assert.equal(await tab(text.memorySettings).evaluate(button => button === document.activeElement), true);
        await checkControls(memory);
        const start = await memory.getByLabel('IROM1 Start address', { exact: true }).boundingBox();
        const size = await flash.boundingBox();
        assert(start && size && start.y === size.y, 'a revert icon does not shift the narrow memory input off its row');
        await page.screenshot({ path: path.join(output, 'target-memory-narrow.png') });
        await publish({ type: 'focusSettings', section: 'paths' });
        assert.equal(await linker.isEnabled(), false);
        assert.equal(await linker.inputValue(), '.\\layout.sct');
        await checkControls(paths);
        await page.screenshot({ path: path.join(output, 'target-paths-narrow.png') });
        await tab(text.outputOptions).click();
        assert.equal(await listing.inputValue(), '.\\Build Reports\\', 'tab changes retain the native output draft');
        await checkControls(outputPanel);
        await page.screenshot({ path: path.join(output, 'target-output-narrow.png') });
        for (const [width, light] of [[278, true], [721, false], [1030, false]]) {
            await page.setViewportSize({ width, height: 810 });
            await theme(light);
            await tab(text.memorySettings).click();
            await checkControls(memory);
            await page.screenshot({ path: path.join(output, `target-memory-${width}-${light ? 'light' : 'dark'}.png`) });
            await tab(text.pathSettings).click();
            await checkControls(paths);
            await tab(text.outputOptions).click();
            await checkControls(outputPanel);
        }
        await page.setViewportSize({ width: 278, height: 810 });
        await theme(false);
        await listing.fill('.\\Build Reports');
        const draftPreview = await page.waitForFunction(() => {
            const request = window.previewRequests.at(-1);
            return request?.paths.listingDirectory === '.\\Build Reports' && request.revision;
        });
        const draftRevision = await draftPreview.jsonValue();
        await tab(text.memorySettings).click();
        await flash.press('Control+s');
        const draft = { listingDirectory: '.\\Build Reports', libraryPath: '.\\Libraries', linkerFile: '.\\layout.sct', 'IROM1-size': '73728' };
        assert.deepEqual((await messages()).at(-1).native, draft);
        const persisted = { ...draft, listingDirectory: '.\\Build Reports\\', 'IROM1-size': '0x12000' };
        const savedArmSettings = { ...armSettings, native: nativeWithValues(native, persisted) };
        await publishSaved(savedArmSettings);
        await page.getByText(text.settingsSaved).waitFor();
        assert.equal(await tab(text.memorySettings).getAttribute('aria-selected'), 'true');
        assert.equal(await flash.evaluate(field => field === document.activeElement), true);
        assert.equal(await flash.inputValue(), persisted['IROM1-size']);
        assert.equal(await page.locator('#save').isVisible(), true);
        assert.equal(await page.locator('#dirty').isVisible(), false);
        await flash.fill('0x14000');
        await memory.locator('[data-field="IROM1-size"]').getByRole('button', { name: 'Revert', exact: true }).click();
        assert.equal(await flash.inputValue(), persisted['IROM1-size']);

        await tab(text.outputOptions).click();
        assert.equal(await listing.inputValue(), persisted.listingDirectory);
        const savedPreview = await page.waitForFunction(({ after, listingDirectory }) => {
            const request = window.previewRequests.at(-1);
            return request?.revision > after && request.paths.listingDirectory === listingDirectory && request.revision;
        }, { after: draftRevision, listingDirectory: persisted.listingDirectory });
        const resolvedListing = 'D:\\Board\\Build Reports';
        await publish({ type: 'pathPreviews', revision: await savedPreview.jsonValue(), fields: {
            listingDirectory: [{ configured: persisted.listingDirectory, resolved: resolvedListing }]
        } });
        const listingPreview = outputPanel.locator('#listingDirectory-preview');
        await listingPreview.getByText(text.pathResolved, { exact: true }).click();
        await listingPreview.getByText(resolvedListing, { exact: true }).waitFor();
        await listing.fill('.\\Temporary Reports');
        await page.getByRole('button', { name: 'Revert all', exact: true }).click();
        assert.equal(await listing.inputValue(), persisted.listingDirectory);
        assert.equal(await page.locator('#save').isVisible(), true);

        await tab(text.memorySettings).click();
        await targetLayout.uncheck();
        assert.equal(await flash.inputValue(), '0x12000');
        await page.keyboard.press('Control+s');
        assert.deepEqual((await messages()).at(-1).native, { useTargetMemory: false });
        await publishSaved({ ...savedArmSettings, native: nativeWithValues(savedArmSettings.native, { useTargetMemory: false }) });

        const implicitXml = await fs.readFile(path.join(__dirname, 'fixtures', 'ARM-implicit-memory.uvprojx'), 'utf8');
        const implicitTarget = (await parseKeilProject('stm32l496.uvprojx', implicitXml)).targets[0];
        await publishSettings({ ...armSettings, name: implicitTarget.name, device: implicitTarget.device, native: implicitTarget.native });
        for (const [bank, startAddress, bankSize] of [
            ['IROM1', '0x8000000', '0x80000'],
            ['IRAM1', '0x20000000', '0x40000'],
            ['IRAM2', '0x10000000', '0x10000']
        ]) {
            assert.equal(await memory.getByLabel(`${bank} Start address`, { exact: true }).inputValue(), startAddress);
            assert.equal(await memory.getByLabel(`${bank} Size (bytes)`, { exact: true }).inputValue(), bankSize);
        }
        await checkControls(memory);

        const c251Xml = `<Project><Targets><Target><TargetName>C251</TargetName><TargetOption><Target251>
            <Target251Misc><OnChipMemories>
                <IRO><StartAddress>0x0</StartAddress><Size>0x800</Size></IRO>
                <Ocm1><Type>1</Type><StartAddress>0x8000</StartAddress><Size>0x4000</Size></Ocm1>
            </OnChipMemories></Target251Misc></Target251></TargetOption></Target></Targets></Project>`;
        const c51Xml = await fs.readFile(path.join(root, 'res/template/C51.uvproj'), 'utf8');
        for (const [product, xml] of [['C51', c51Xml], ['C251', c251Xml]]) {
            const { native } = (await parseKeilProject('Test.uvproj', xml)).targets[0];
            await publishSettings({ ...settings, product, text, language: 'en', native });
            const values = product === 'C51'
                ? [['IROM Size (bytes)', '0x2000'], ['CODE 1 Start address', '0x0']]
                : [['IROM Size (bytes)', '0x800'], ['Ocm1 Region type', '1']];
            for (const section of ['On-chip memory', 'External memory']) {
                await memory.getByRole('rowheader', { name: section, exact: true }).waitFor();
            }
            for (const [label, value] of values) {
                assert.equal(await memory.getByLabel(label, { exact: true }).inputValue(), value);
            }
            assert.equal(await memory.getByText(text.linkerSource, { exact: true }).isVisible(), false);
            await checkControls(memory);
        }
        assert.deepEqual(failures, []);
        console.log('Target options: path previews, linker modes and native memory groups, plus revert, browse, paste, save and reload passed.');
    } finally {
        await browser.close();
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
