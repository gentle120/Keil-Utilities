const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function eventually(probe, description) {
    const deadline = Date.now() + 15_000;
    do {
        const result = await probe();
        if (result) return result;
        await wait(100);
    } while (Date.now() < deadline);
    assert.fail(description);
}

async function smoke() {
    const {
        KEIL_SMOKE_MANIFEST, KEIL_SMOKE_EXTENSIONS, KEIL_SMOKE_PROJECT, KEIL_SMOKE_WITH_CPPTOOLS
    } = process.env;
    const expected = JSON.parse(KEIL_SMOKE_MANIFEST);
    const id = `${expected.publisher}.${expected.name}`;
    const extension = vscode.extensions.getExtension(id);
    assert(extension, `VSIX did not expose ${id}`);
    assert.equal(await fs.realpath(path.dirname(extension.extensionPath)), await fs.realpath(KEIL_SMOKE_EXTENSIONS),
        'Keil Utilities must be loaded from the isolated VSIX installation');
    assert.equal(extension.packageJSON.version, expected.version);
    assert.equal(extension.packageJSON.engines.vscode, expected.engine);
    assert.equal(extension.packageJSON.main, expected.main);
    assert.deepEqual(extension.packageJSON.extensionDependencies ?? [], [],
        'Keil Utilities must install and activate without a hard extension dependency');

    const requiredAssets = [
        expected.main, extension.packageJSON.icon, 'package.nls.json', 'package.nls.zh-CN.json',
        'res/icon/keil-utility-muted.svg', 'res/keil-armcc-intellisense.h', 'res/keil-8051-intellisense.h',
        'out/webview/assets/codicon.css', 'out/webview/assets/codicon.ttf',
        ...['settings', 'environment', 'report', 'flash', 'source'].flatMap(panel =>
            ['index.js', 'index.css'].map(file => `out/webview/${panel}/${file}`)),
        ...extension.packageJSON.contributes.walkthroughs.flatMap(walkthrough =>
            walkthrough.steps.map(step => step.media.markdown))
    ];
    for (const asset of requiredAssets) {
        const stat = await fs.stat(path.join(extension.extensionPath, asset));
        assert(stat.isFile() && stat.size, `Missing or empty runtime asset: ${asset}`);
    }

    const cpptools = vscode.extensions.getExtension('ms-vscode.cpptools');
    assert.equal(!!cpptools, KEIL_SMOKE_WITH_CPPTOOLS === '1', 'Microsoft C/C++ presence did not match the selected case');
    if (cpptools) {
        assert((await cpptools.activate())?.getApi(3)?.registerCustomConfigurationProvider,
            'Microsoft C/C++ exposes configuration provider API v3');
    }
    await extension.activate();
    assert(extension.isActive, 'the installed extension activated');

    const project = vscode.Uri.file(KEIL_SMOKE_PROJECT);
    assert(!vscode.workspace.getWorkspaceFolder(project), 'the fixture starts outside the open workspace');
    await vscode.commands.executeCommand('keilUtility.import', project);
    await eventually(() => vscode.workspace.getWorkspaceFolder(project), 'import did not add the project folder');
    await vscode.commands.executeCommand('keilUtility.useProject', project.fsPath);
    await vscode.commands.executeCommand('keilUtility.openProject');
    await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === project.toString(),
        'the active Keil project did not open its original µVision file');

    const propertiesFile = path.join(path.dirname(project.fsPath), '.vscode', 'c_cpp_properties.json');
    const profile = await eventually(async () => {
        const content = await fs.readFile(propertiesFile, 'utf8').catch(error => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        });
        return content && JSON.parse(content).configurations.find(config => config.name === 'Keil Utilities');
    }, 'import did not generate the Keil Utilities C/C++ profile');
    assert.equal(profile.configurationProvider, cpptools ? id : undefined);

    for (const [command, viewType] of [
        ['targetSettings', 'settings'], ['buildReport', 'buildReport'],
        ['showEnvironment', 'environment'], ['flashDebug', 'flashDebug'], ['previewFileOptions', 'sourceOptions']
    ]) {
        await vscode.commands.executeCommand(`keilUtility.${command}`, ...(command === 'previewFileOptions'
            ? [vscode.Uri.file(path.join(path.dirname(project.fsPath), 'debug.c'))] : []));
        const panelId = `keilUtility.${viewType}`;
        await eventually(() => vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab =>
            tab.input instanceof vscode.TabInputWebview &&
            [panelId, `mainThreadWebview-${panelId}`].includes(tab.input.viewType)),
        `keilUtility.${command} did not open its installed webview`);
    }
    console.log(`Installed VSIX smoke passed: ${id}@${expected.version}, VS Code ${vscode.version}, ` +
        `Microsoft C/C++ ${cpptools?.packageJSON.version ?? 'absent'}.`);
}

async function run() {
    let timer;
    try {
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Installed VSIX host checks did not finish in 90 seconds')), 90_000);
        });
        await Promise.race([smoke(), deadline]);
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { run };
