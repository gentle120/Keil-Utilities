const extensionId = require('./extension-id.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const path = require('node:path');
const extension = require('vscode').extensions.getExtension(extensionId);
// Intercept Keil Utilities's VS Code API rather than the test driver's API.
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
    const project = choices.find(choice => choice.detail);
    if (!active) {
        assert.equal(project, undefined, 'no project is active before the user picks one');
        return;
    }
    assert.equal(project?.path, active, 'active project');
    assert.ok(project.description.includes(target) && project.description.includes(path.dirname(active)));
    const selection = (await pickerChoices('selectTarget')).find(choice => choice.detail);
    assert.equal(selection?.label, target, 'active target');
    assert.match(selection.description, /\b(AC[56]|C51|C251)\b/);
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
    const { createQuickPick, showOpenDialog, showQuickPick } = vscode.window;
    const previews = [];
    try {
        vscode.window.showOpenDialog = async () => undefined;
        let askedForArchitecture = false;
        vscode.window.showQuickPick = async (...args) => {
            askedForArchitecture = true;
            return showQuickPick.apply(vscode.window, args);
        };
        await withDeadline(command('import'), 'Generic import did not open the project picker.');
        assert.equal(askedForArchitecture, false, 'generic import infers each selected project architecture');
        vscode.window.showQuickPick = showQuickPick;
        await withDeadline(command('importARM'), 'The cancelled import picker did not finish.');
        vscode.window.showOpenDialog = async () => [vscode.Uri.file(at('Review.uvmpw')),
            vscode.Uri.file(at('Product/Board/MDK-ARM/Imported.uvprojx'))];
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
        vscode.window.showQuickPick = showQuickPick;
    }
    assert.equal(previews.length, 1, 'the mixed workspace was reviewed once');
    assert(previews[0].includes('Imported.uvprojx') && previews[0].includes('Invalid.uvprojx'),
        'the cancelled preview identified eligible and rejected projects');
    assert.equal(previews[0].filter(name => name === 'Imported.uvprojx').length, 1,
        'the review lists a project only once even if it was also selected directly');
}

async function run(root) {
    const at = relative => path.join(root, relative);
    const originalWorkspace = at('Original.code-workspace');
    const originalRoots = [at('Unrelated'), at('Notes'), at('Discovered')];
    const auto = at('Unrelated/Auto.uvprojx');
    const discovered = at('Discovered/Board.uvprojx');
    const initialRoots = [at('Product/Board'), at('Peer')];
    const project = at('Product/Board/MDK-ARM/Imported.uvprojx');
    const peer = at('Peer/Peer.uvprojx');
    const later = at('Product/Later.uvprojx');
    const phaseFile = at('phase.json');
    const phase = await fs.readFile(phaseFile, 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
    });
    assert.equal(phase, undefined, 'this import smoke test starts in the original workspace');
    assert.equal(vscode.workspace.workspaceFile?.fsPath, originalWorkspace);
    await withDeadline(extension.activate(), 'Keil Utilities did not activate.');

    assert.deepEqual(explorer(), originalRoots);
    await assertSelection([auto, discovered], undefined);
    await command('useProject', auto);
    await assertSelection([auto, discovered], auto, 'Debug');
    const unexpected = await captureSwitches(async () => {
        await cancelPickerAndReview(at);
        const { showWarningMessage } = vscode.window;
        let failure;
        try {
            vscode.window.showWarningMessage = async (message, ...actions) => { failure = { message, actions }; };
            assert.equal(await command('import', vscode.Uri.file(at('Invalid.uvprojx'))), false);
        } finally {
            vscode.window.showWarningMessage = showWarningMessage;
        }
        assert.match(failure.message, /Invalid\.uvprojx/);
        assert.match(failure.message, /XML/);
        assert.ok(failure.actions.length, 'the full error log is accessible from the message');
    });
    assert.deepEqual(unexpected, [], 'cancelled and invalid imports do not request a workspace switch');
    assert.deepEqual(explorer(), originalRoots);
    await assertSelection([auto, discovered], auto, 'Debug');

    const opens = await captureSwitches(async () => {
        await command('importC51', vscode.Uri.file(project));
        await assertSelection([auto, discovered, project], auto, 'Debug');
        await command('useProject', project);
        await assertSelection([auto, discovered, project], project, 'Debug');
        await command('useProject', auto);
        await command('import', [project, peer].map(vscode.Uri.file));
    });
    assert.deepEqual(opens, [], 'an existing project keeps the current workspace open');
    assert.deepEqual(explorer(), [...originalRoots, ...initialRoots],
        'the imported project roots are added to the current workspace');
    await assertSelection([auto, discovered, project, peer], auto, 'Debug');

    const calls = await captureSwitches(() => command('import', vscode.Uri.file(later)));
    assert.deepEqual(calls, [], 'later imports do not reopen or reload the VS Code window');
    assert.deepEqual(explorer(), [...originalRoots, at('Product'), at('Peer')],
        'later imports replace the narrow project root with its parent and keep unrelated roots');
    await assertSelection([auto, discovered, project, peer, later], auto, 'Debug');
    assert.equal(vscode.workspace.workspaceFile.fsPath, originalWorkspace);
    assert.equal(vscode.workspace.getConfiguration('editor').inspect('tabSize').workspaceValue, 7);

    const before = await fs.readFile(discovered);
    await command('exitProject', discovered);
    await assertSelection([auto, project, peer, later], auto, 'Debug');
    assert(!explorer().includes(at('Discovered')), 'Exit removes a standalone Explorer root even if it was discovered');
    assert.deepEqual(await fs.readFile(discovered), before, 'Exit does not delete or edit the project file');
    await command('restoreProject', discovered);
    await assertSelection([auto, discovered, project, peer, later], auto, 'Debug');
    assert(explorer().includes(at('Discovered')), 'Restore adds the Explorer root back');

    const bundle = at('ExternalMembers.uvmpw');
    const nativeContent = await fs.readFile(bundle);
    await command('import', vscode.Uri.file(bundle));
    const nativeAdded = at('Native Added/New.uvprojx');
    const expectFolderChange = async (matches, action, description) => {
        let listener;
        try {
            const changed = new Promise(resolve => {
                listener = vscode.workspace.onDidChangeWorkspaceFolders(event => { if (matches(event)) resolve(); });
            });
            await action();
            await withDeadline(changed, description);
        } finally {
            listener?.dispose();
        }
    };
    await expectFolderChange(event => event.added.some(folder => folder.uri.fsPath === at('Native Added')), () =>
        fs.writeFile(bundle, nativeContent.toString().replace('</ProjectWorkspace>',
            '<project><PathAndName>Native Added/New.uvprojx</PathAndName></project></ProjectWorkspace>')),
    'Updating a native workspace outside Explorer should add its new member root.');
    assert(explorer().includes(at('Native Added')));
    const updatedNativeContent = await fs.readFile(bundle);
    const changeRoots = (index, remove, ...add) => expectFolderChange(() => true, () => {
        assert(vscode.workspace.updateWorkspaceFolders(index, remove, ...add.map(file => ({ uri: vscode.Uri.file(file) }))));
    }, 'The Explorer folder change did not arrive.');
    await changeRoots(explorer().indexOf(at('Discovered')), 1);
    await assertSelection([auto, project, peer, later, nativeAdded], auto, 'Debug');
    assert(!explorer().includes(at('Discovered')), 'an external uvmpw does not reopen a manually removed member');
    await changeRoots(explorer().length, 0, at('Discovered'));
    await assertSelection([auto, discovered, project, peer, later, nativeAdded], auto, 'Debug');
    assert.deepEqual(await fs.readFile(bundle), updatedNativeContent, 'Explorer changes do not edit native workspace membership');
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
