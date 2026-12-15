const extensionId = require('./extension-id.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const extension = require('vscode').extensions.getExtension(extensionId);
const vscode = createRequire(path.join(extension.extensionPath, 'package.json'))('vscode');

const command = (name, ...args) => vscode.commands.executeCommand(`keilUtility.${name}`, ...args);
const key = file => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file);
const explorer = () => (vscode.workspace.workspaceFolders ?? []).map(folder => key(folder.uri.fsPath));

async function projectChoices() {
    const original = vscode.window.showQuickPick;
    let choices = [];
    try {
        vscode.window.showQuickPick = async items => { choices = await items; };
        await command('useProject');
        return choices;
    } finally {
        vscode.window.showQuickPick = original;
    }
}

async function assertProjects(expected, active) {
    const choices = await projectChoices();
    assert.deepEqual(choices.map(choice => key(choice.path)).sort(), expected.map(key).sort(), 'visible Keil projects');
    if (active === null) {
        assert.equal(choices.find(choice => choice.detail), undefined, 'no Keil project is active');
    } else if (active) {
        assert.equal(choices.find(choice => choice.detail)?.path && key(choices.find(choice => choice.detail).path), key(active),
            'active Keil project');
    }
}

async function changeFolder(index, remove, folder) {
    let subscription;
    let timer;
    try {
        const changed = new Promise((resolve, reject) => {
            subscription = vscode.workspace.onDidChangeWorkspaceFolders(resolve);
            timer = setTimeout(() => reject(new Error('Explorer did not finish changing the workspace folders.')), 6000);
        });
        const additions = folder ? [{ uri: vscode.Uri.file(folder) }] : [];
        assert(vscode.workspace.updateWorkspaceFolders(index, remove, ...additions), 'Explorer accepted the folder change');
        await changed;
    } finally {
        subscription?.dispose();
        clearTimeout(timer);
    }
}

async function reloadWindow() {
    await vscode.commands.executeCommand('workbench.action.reloadWindow').catch(error => {
        if (error.name !== 'Canceled') throw error;
    });
}

async function nativeFolderRoundTrip(at, state, next, stm) {
    const nativeFolder = at('Manifest');
    const bundle = at('Manifest/Members.uvmpw');
    const member = at('Members/Arm.uvprojx');
    const closed = at('Members/Closed.uvprojx');
    if (state.step === 'initial') {
        assert(explorer().includes(key(nativeFolder)));
        await command('importARM', vscode.Uri.file(bundle));
        await assertProjects([stm, member, closed], member);
        await command('exitProject', closed);
        await assertProjects([stm, member], member);

        const index = explorer().indexOf(key(nativeFolder));
        assert(index > 0, 'removing the manifest leaves the first Explorer folder open');
        await changeFolder(index, 1);
        await assertProjects([stm], null);
        assert(!explorer().includes(key(at('Members'))), 'the obsolete managed member folder closes');
        await next('native-folder-removed');
        await reloadWindow();
    } else {
        assert.equal(state.step, 'native-folder-removed');
        assert.notEqual(process.pid, state.pid, 'the suspended native import survived an extension host restart');
        await assertProjects([stm], null);
        await changeFolder(explorer().length, 0, nativeFolder);
        await assertProjects([stm, member], null);
        assert(explorer().includes(key(at('Members'))), 'restoring the import also restores its managed member folder');

        await changeFolder(explorer().indexOf(key(nativeFolder)), 1);
        await assertProjects([stm], null);
        await command('importC51', vscode.Uri.file(bundle));
        await assertProjects([stm, at('Members/Legacy.uvproj')], at('Members/Legacy.uvproj'));
        await next('done');
    }
}

async function metadataFolderRoundTrip(at, next, stm) {
    const boardFolder = at('Board');
    const metadataFolder = at('Board/MDK-ARM');
    const member = at('Board/MDK-ARM/Arm.uvprojx');
    const sibling = at('Board/Other.uvprojx');
    await command('import', vscode.Uri.file(sibling));
    await assertProjects([stm, member, sibling], sibling);

    await changeFolder(explorer().indexOf(key(boardFolder)), 1);
    await assertProjects([stm], null);
    await changeFolder(explorer().length, 0, metadataFolder);
    await assertProjects([stm, member], null);
    await command('useProject', member);
    await assertProjects([stm, member], member);
    assert(!explorer().includes(key(boardFolder)), 'opening the metadata folder does not reopen its parent');

    await command('revealProjectFolder');
    await command('discover');
    assert(!explorer().includes(key(boardFolder)), 'revealing the restored project does not reopen its detached parent');
    await assertProjects([stm, member], member);

    await command('useProject', stm);
    await changeFolder(explorer().indexOf(key(metadataFolder)), 1);
    await assertProjects([stm], stm);
    await changeFolder(explorer().length, 0, metadataFolder);
    await assertProjects([stm, member], stm);
    await next('done');
}

async function run(root, scenario, state, next) {
    const at = relative => vscode.Uri.file(path.join(root, relative)).fsPath;
    const stm = at('stm32l496/MDK-ARM/Board.uvprojx');
    const car = at('car/Car.uvprojx');
    const stmRoot = key(at('stm32l496'));
    const carRoot = key(at('car'));
    const workspace = key(at('Projects.code-workspace'));
    assert.equal(key(vscode.workspace.workspaceFile.fsPath), workspace, 'keeps the original named workspace');
    await extension.activate();
    if (scenario === 'native-folder-round-trip') {
        await nativeFolderRoundTrip(at, state, next, stm);
    } else if (scenario === 'metadata-folder-round-trip') {
        await metadataFolderRoundTrip(at, next, stm);
    } else if (scenario === 'last-root') {
        if (state.step === 'initial') {
            assert.deepEqual(explorer(), [stmRoot]);
            await assertProjects([stm], null);
            await next('closed');
            await command('exitProject', stm);
            assert.deepEqual(explorer(), [], 'explicit Exit removes the final Explorer root in a named workspace');
            // Either VS Code restarts itself on index zero, or we reload to verify persistence.
            await reloadWindow();
        } else if (state.step === 'closed') {
            assert.notEqual(process.pid, state.pid, 'the closed state is observed in a fresh extension host');
            assert.deepEqual(explorer(), [], 'the final root stays removed after restart');
            await assertProjects([]);
            await fs.access(stm);
            await next('restored');
            await command('restoreProject', stm);
            assert.deepEqual(explorer(), [stmRoot], 'Restore adds the original folder back');
            await reloadWindow();
        } else {
            assert.equal(state.step, 'restored');
            assert.notEqual(process.pid, state.pid, 'the restored state is observed in a fresh extension host');
            assert.deepEqual(explorer(), [stmRoot]);
            await assertProjects([stm], null);
            await next('done');
        }
    } else if (state.step === 'initial') {
        assert.deepEqual(explorer(), [stmRoot, carRoot]);
        await command('import', vscode.Uri.file(at('External Membership.uvmpw')));
        await command('useProject', stm);
        await assertProjects([stm, car], stm);
        await next('first-root-removed');
        assert.equal(vscode.workspace.updateWorkspaceFolders(0, 1), true, 'Explorer accepts removal of its first folder');
        // Removing index zero restarts VS Code's extension host. Do not manually rescan.
    } else {
        assert.equal(state.step, 'first-root-removed');
        assert.notEqual(process.pid, state.pid, 'changing the first Explorer folder restarted the extension host');
        assert.deepEqual(explorer(), [carRoot], 'startup does not reopen the removed root');
        await assertProjects([car]);
        await command('discover');
        assert.deepEqual(explorer(), [carRoot]);
        await assertProjects([car]);
        await fs.access(stm);
        await next('done');
    }
}

async function drive() {
    const { KEIL_WORKSPACE_SYNC_ROOT: root, KEIL_WORKSPACE_SYNC_SCENARIO: scenario } = process.env;
    const stateFile = path.join(root, 'phase.json');
    const next = step => fs.writeFile(stateFile, JSON.stringify({ step, pid: process.pid }));
    try {
        const state = await fs.readFile(stateFile, 'utf8').then(JSON.parse, error => {
            if (error.code !== 'ENOENT') throw error;
            return { step: 'initial' };
        });
        await run(root, scenario, state, next);
        if ((await fs.readFile(stateFile, 'utf8').then(JSON.parse)).step !== 'done') return;
    } catch (error) {
        await fs.writeFile(path.join(root, 'failure.txt'), String(error.stack ?? error));
    }
    await vscode.commands.executeCommand('workbench.action.quit');
}

exports.activate = () => setImmediate(() => { void drive(); });
