const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const path = require('node:path');
const extension = require('vscode').extensions.getExtension('keil-utility-local.keil-utility');
// Intercept Keil Utility's VS Code API rather than the test driver's API.
const vscode = createRequire(path.join(extension.extensionPath, 'package.json'))('vscode');

const command = (name, ...args) => vscode.commands.executeCommand(`keilUtility.${name}`, ...args);
const explorer = () => vscode.workspace.workspaceFolders.map(folder => folder.uri.fsPath);

async function withDeadline(operation, description, ms = 8000) {
    let timer;
    try {
        return await Promise.race([operation, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(description)), ms);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

async function pickerChoices(name) {
    const showQuickPick = vscode.window.showQuickPick;
    let choices;
    try {
        vscode.window.showQuickPick = async items => { choices = await items; };
        await withDeadline(command(name), `${name} did not finish after dismissing the quick pick.`);
    } finally {
        vscode.window.showQuickPick = showQuickPick;
    }
    assert(Array.isArray(choices), `${name} exposes actual choices`);
    return choices;
}

async function assertSelection(projects, active, target) {
    const choices = await pickerChoices('useProject');
    assert.deepEqual(choices.map(choice => choice.path).sort(), [...projects].sort());
    assert.equal(choices.find(choice => choice.detail)?.path, active, 'active project');
    assert.equal((await pickerChoices('selectTarget')).find(choice => choice.detail)?.label, target, 'active target');
}

async function captureSwitches(action, reopen) {
    const executeCommand = vscode.commands.executeCommand;
    const calls = [];
    try {
        vscode.commands.executeCommand = function (name, ...args) {
            if (name === 'vscode.openFolder' || name === 'workbench.action.reloadWindow') {
                const call = { name, args };
                calls.push(call);
                if (reopen) return reopen(call, executeCommand.bind(this));
                return Promise.resolve();
            }
            return executeCommand.call(this, name, ...args);
        };
        await action();
    } finally {
        vscode.commands.executeCommand = executeCommand;
    }
    return calls;
}

async function cancelPickerAndReview(at) {
    const { createQuickPick, showOpenDialog } = vscode.window;
    const previews = [];
    try {
        vscode.window.showOpenDialog = async () => undefined;
        await withDeadline(command('importARM'), 'The cancelled import picker did not finish.');
        vscode.window.showOpenDialog = async () => [vscode.Uri.file(at('Review.uvmpw'))];
        vscode.window.createQuickPick = function (...args) {
            const picker = createQuickPick.apply(this, args);
            setImmediate(() => {
                previews.push(picker.items.map(item => item.label));
                picker.hide();
            });
            return picker;
        };
        await withDeadline(command('importARM'), 'The cancelled import preview did not finish.');
    } finally {
        vscode.window.showOpenDialog = showOpenDialog;
        vscode.window.createQuickPick = createQuickPick;
    }
    assert.equal(previews.length, 1, 'the mixed workspace was reviewed once');
    assert(previews[0].includes('Imported.uvprojx') && previews[0].includes('Invalid.uvprojx'),
        'the cancelled preview identified eligible and rejected projects');
}

async function nextPhase(phaseFile, step, workspace) {
    await fs.writeFile(phaseFile, JSON.stringify({ step, workspace: workspace.fsPath, pid: process.pid }));
}

async function expectReload(workspace) {
    await new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`Workspace switch to ${workspace.fsPath} did not reload VS Code.`)), 15000);
    });
}

async function run(root) {
    const at = relative => path.join(root, relative);
    const originalWorkspace = at('Original.code-workspace');
    const originalRoots = [at('Unrelated'), at('Notes')];
    const auto = at('Unrelated/Auto.uvprojx');
    const initialRoots = [at('Product/Board'), at('Peer')];
    const project = at('Product/Board/MDK-ARM/Imported.uvprojx');
    const peer = at('Peer/Peer.uvprojx');
    const later = at('Product/Later.uvprojx');
    const phaseFile = at('phase.json');
    const phase = await fs.readFile(phaseFile, 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
    });
    assert.notEqual(phase?.step, 'appending', 'a later import must not reload the extension host');
    assert.equal(vscode.workspace.workspaceFile?.fsPath, phase?.workspace ?? originalWorkspace);
    if (phase) assert.notEqual(process.pid, phase.pid, 'VS Code restarted the extension host');
    await withDeadline(extension.activate(), 'Keil Utility did not activate.');

    if (!phase) {
        assert.deepEqual(explorer(), originalRoots);
        await assertSelection([auto], auto, 'Debug');
        const unexpected = await captureSwitches(async () => {
            await cancelPickerAndReview(at);
            assert.equal(await command('import', vscode.Uri.file(at('Invalid.uvprojx'))), false);
        });
        assert.deepEqual(unexpected, [], 'cancelled and invalid imports do not request a workspace switch');
        assert.deepEqual(explorer(), originalRoots);
        await assertSelection([auto], auto, 'Debug');

        let nextWorkspace;
        let openFailure;
        const opens = await captureSwitches(() => command('import', [project, peer].map(vscode.Uri.file)),
            async ({ name, args }, execute) => {
                try {
                    assert.equal(name, 'vscode.openFolder');
                    const [workspace, options] = args;
                    assert.equal(workspace.scheme, 'file');
                    assert.equal(path.extname(workspace.fsPath), '.code-workspace');
                    assert.notEqual(workspace.fsPath, originalWorkspace);
                    const relative = path.relative(root, workspace.fsPath);
                    assert(relative !== '..' && !path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`),
                        'open only an isolated test workspace');
                    assert.equal(options.forceReuseWindow, true, 'the import reuses the current VS Code window');
                    assert.notEqual(options.forceNewWindow, true);
                    nextWorkspace = workspace;
                    await nextPhase(phaseFile, 'imported', workspace);
                    await execute(name, ...args);
                } catch (error) {
                    openFailure = error;
                    throw error;
                }
            });
        if (openFailure) throw openFailure;
        assert.equal(opens.length, 1, 'the first explicit import opens a generated workspace even with auto-discovered projects');
        return expectReload(nextWorkspace);
    }

    if (phase.step === 'imported') {
        assert.deepEqual(explorer(), initialRoots, 'Explorer contains the imported roots, including the parent of MDK-ARM');
        await assertSelection([project, peer], project, 'Release');
        await fs.writeFile(phaseFile, JSON.stringify({ ...phase, step: 'appending' }));
        const calls = await captureSwitches(() => command('import', vscode.Uri.file(later)));
        assert.deepEqual(calls, [], 'later imports do not reopen or reload the VS Code window');
        assert.equal(vscode.workspace.workspaceFile.fsPath, phase.workspace);
        assert.deepEqual(explorer(), [...initialRoots, at('Product')], 'later imports append without collapsing the first root');
        await assertSelection([project, peer, later], project, 'Release');
        const original = vscode.Uri.file(originalWorkspace);
        await nextPhase(phaseFile, 'original', original);
        await vscode.commands.executeCommand('vscode.openFolder', original, { forceReuseWindow: true });
        return expectReload(original);
    }

    assert.equal(phase.step, 'original');
    assert.deepEqual(explorer(), originalRoots, 'the original workspace keeps its roots');
    assert.equal(vscode.workspace.getConfiguration('editor').inspect('tabSize').workspaceValue, 7);
    await assertSelection([auto], auto, 'Debug');
    await fs.writeFile(phaseFile, JSON.stringify({ step: 'done' }));
}

async function drive() {
    const fixture = process.env.KEIL_WORKSPACE_IMPORT_FIXTURE;
    assert(fixture, 'use the isolated test runner');
    const root = vscode.Uri.file(fixture).fsPath;
    try {
        await run(root);
    } catch (error) {
        await fs.writeFile(path.join(root, 'failure.txt'), String(error.stack ?? error));
    }
    await vscode.commands.executeCommand('workbench.action.quit');
}

function activate() {
    setImmediate(() => { void drive(); });
}

module.exports = { activate };
