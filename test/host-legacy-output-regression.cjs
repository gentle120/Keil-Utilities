const extensionId = require('./extension-id.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

async function verifySharedLegacyOutput(root, previousProject) {
    if (process.platform !== 'win32') return;
    const uv4 = require('../out/src/uv4');
    const { FlashPanel } = require('../out/src/flashPanel');
    const originalRun = uv4.runUv4;
    const originalUpdate = FlashPanel.prototype.update;
    const command = (name, ...args) => vscode.commands.executeCommand(`keilUtility.${name}`, ...args);
    const configuration = vscode.workspace.getConfiguration('keilUtility');
    const previousInstallation = configuration.get('installDirectory');
    const directory = path.join(root, 'Shared Legacy');
    const installation = path.join(root, 'Mock Legacy Tools');
    const tool = path.join(installation, 'UV4', 'UV4.exe');
    const driver51 = path.join(installation, 'C51', 'BIN', 'Test51.dll');
    const driver251 = path.join(installation, 'C251', 'BIN', 'Test251.dll');
    const first = path.join(directory, 'First.uvproj');
    const second = path.join(directory, 'Second.uvproj');
    const program = path.join(directory, 'Objects', 'firmware');
    const hex = `${program}.hex`;
    const uniqueProgram = path.join(directory, 'Objects', 'unique');
    const project = (name, product, output) => `<Project><Targets><Target><TargetName>${name}</TargetName><TargetOption>` +
        '<TargetCommonOption><OutputDirectory>Objects\\</OutputDirectory>' +
        `<OutputName>${output}</OutputName><CreateExecutable>1</CreateExecutable><CreateHexFile>1</CreateHexFile>` +
        `</TargetCommonOption><Target${product}/><Utilities><Flash1><UseTargetDll>1</UseTargetDll>` +
        `</Flash1><Flash2>BIN\\Test${product}.dll</Flash2></Utilities></TargetOption></Target></Targets></Project>`;
    const flashes = [];
    let operations;
    let dispatch;
    try {
        FlashPanel.prototype.update = function () {
            operations = this.readState();
            dispatch = this.receive;
            return originalUpdate.call(this);
        };
        uv4.runUv4 = async (_tool, action, projectPath, target, _signal, beforeSpawn) => {
            await beforeSpawn();
            if (action === 'flash') {
                flashes.push({ projectPath, target, output: await fs.readFile(program, 'utf8') });
                return { code: 0, signal: null, output: 'Flash Load finished.' };
            }
            assert.equal(action, 'build');
            await fs.appendFile(program, `\nbuild from ${target}`);
            await fs.appendFile(hex, `\nbuild from ${target}`);
            return { code: 0, signal: null, output: `"${target}" - 0 Error(s), 0 Warning(s).` };
        };
        await Promise.all([tool, driver51, driver251, program].map(file =>
            fs.mkdir(path.dirname(file), { recursive: true })));
        await Promise.all([
            ...[tool, driver51, driver251].map(file => fs.writeFile(file, 'placeholder only')),
            fs.writeFile(first, project('First target', '51', 'firmware')),
            fs.writeFile(second, project('Second target', '251', 'unique')),
            fs.writeFile(program, 'external build of the first target'),
            fs.writeFile(hex, ':00000001FF\n'),
            fs.writeFile(uniqueProgram, 'separate output'),
            fs.writeFile(`${uniqueProgram}.hex`, ':00000001FF\n')
        ]);
        await vscode.extensions.getExtension(extensionId).activate();
        await configuration.update('installDirectory', installation, vscode.ConfigurationTarget.Global);
        await command('detectInstallation');
        await command('discover');
        await command('useProject', first);
        await command('buildFlash');
        await waitFor(() => operations?.project?.path === first && operations.flash.canProgram);
        const openHex = { action: 'openArtifact', value: hex, revision: operations.revision };
        assert.equal(await dispatch({ ...openHex, revision: operations.revision - 1 }), false);
        assert.equal(await dispatch({ ...openHex, value: `${uniqueProgram}.hex` }), false);
        assert.equal(await dispatch(openHex), true, 'Open HEX uses the legacy target file even before a mirror exists');
        await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath === hex);
        assert.equal(await command('flash'), true, 'unique legacy firmware works with one click before any tracked build');
        assert.equal(flashes.length, 1);

        await fs.writeFile(second, project('Second target', '251', 'firmware'));
        assert.equal(await command('flash'), false, 'a newly shared output is checked before launch even if the peer is inactive');
        assert.equal(flashes.length, 1);
        await command('useProject', second);
        assert.equal(await command('build'), true, 'the second project overwrites both shared artifacts');
        assert.match(await fs.readFile(program, 'utf8'), /build from Second target$/);
        await command('useProject', first);
        await waitFor(() => operations?.project?.path === first && operations.flash.firmware?.path === hex);
        assert.equal(await command('flash'), false, 'a different open project produced the executable and HEX');
        assert.equal(flashes.length, 1, 'the unrelated firmware cannot reach the native downloader');
        assert.equal(operations.flash.canProgram, false, 'the editor offers recovery instead of standalone programming');
        assert.equal(await dispatch({ action: 'flash', revision: operations.revision }), false);
        assert.equal(operations.flash.canBuildAndProgram, true);
        assert.equal(await command('buildAndProgram'), true, 'a fresh build proves both artifacts for the current target');
        assert.deepEqual(flashes.map(({ projectPath, target }) => [projectPath, target]),
            [[first, 'First target'], [first, 'First target']]);
        assert.match(flashes.at(-1).output, /build from First target$/);
        assert.equal(operations.flash.canProgram, true, 'recent output for the selected target can be programmed again');
        assert.equal(operations.flash.kind, 'success');
        await fs.appendFile(program, '\nexternally replaced executable');
        await dispatch({ action: 'refreshArtifacts', revision: operations.revision });
        assert.equal(operations.flash.kind, 'ready', 'the HEX alone cannot carry success over to a different executable');
        assert.equal(operations.flash.log, undefined);
    } finally {
        uv4.runUv4 = originalRun;
        FlashPanel.prototype.update = originalUpdate;
        await configuration.update('installDirectory', previousInstallation, vscode.ConfigurationTarget.Global);
        if (previousProject) {
            await command('useProject', previousProject);
            await command('openProject');
        }
        await command('exitProject', first);
        await command('exitProject', second);
        await fs.rm(directory, { recursive: true, force: true });
        await fs.rm(installation, { recursive: true, force: true });
    }
    console.log('Extension Host: legacy flash blocks other projects’ shared firmware until both outputs are verified.');
}

async function waitFor(check) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert(check(), 'legacy flash state should settle');
}

module.exports = { verifySharedLegacyOutput };
