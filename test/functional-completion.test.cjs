const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDebugConfiguration } = require('../out/src/debugConfig');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const deletionCalls = [];
const statusBarItems = [];
const vscode = {
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    TreeItem: class {
        constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; }
    },
    ThemeIcon: class { static File = {}; constructor(id) { this.id = id; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    StatusBarAlignment: { Left: 1 },
    EventEmitter: class {
        events = new EventEmitter();
        event = listener => {
            this.events.on('change', listener);
            return { dispose: () => this.events.off('change', listener) };
        };
        fire(value) { this.events.emit('change', value); }
        dispose() { this.events.removeAllListeners(); }
    },
    workspace: {
        textDocuments: [],
        getConfiguration: () => ({ get: (_key, fallback) => fallback }),
        getWorkspaceFolder: uri => vscode.workspace.workspaceFolders?.find(folder => {
            const relative = path.relative(folder.uri.fsPath, uri.fsPath);
            return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        }),
        fs: {
            delete: async (uri, options) => {
                deletionCalls.push({ path: uri.fsPath, ...options });
                await fs.rm(uri.fsPath, { recursive: options.recursive });
            },
            rename: async (from, to) => fs.rename(from.fsPath, to.fsPath)
        }
    },
    window: {
        showQuickPick: async items => items[1],
        showWarningMessage: async (_message, _options, action) => action,
        showInputBox: async () => 'renamed.c',
        createTreeView: () => ({
            onDidChangeSelection: () => ({ dispose() {} }),
            reveal: async () => true,
            dispose() {}
        }),
        createStatusBarItem: (id, alignment, priority) => {
            const item = { id, alignment, priority, text: '', tooltip: '', command: undefined,
                show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
            statusBarItems.push(item);
            return item;
        }
    }
};
const originalLoad = Module._load;
let changeSourceOnDisk;
let WorkbenchViews;
let registerProjectCommands;
let mirrorArtifacts;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    ({ changeSourceOnDisk } = require('../out/src/sourceOperations'));
    ({ WorkbenchViews } = require('../out/src/workbenchViews'));
    ({ registerProjectCommands } = require('../out/src/controllers/commandRegistry'));
    ({ mirrorArtifacts } = require('../out/src/outputMirror'));
} finally {
    Module._load = originalLoad;
}
const { readProjectSnapshot } = require('../out/src/projectFiles');

const base = { targetName: 'Board', cwd: '/workspace/board', executable: '/workspace/board/Objects/board.axf' };

test('new J-Link debug bindings keep the exact flash serial and transport', () => {
    const config = createDebugConfiguration({
        ...base, server: 'jlink', device: 'STM32F103C8', probe: '123456789', transport: 'jtag', speed: 1200
    });
    assert.equal(config.serialNumber, '123456789');
    assert.equal(config.interface, 'jtag');
    assert.deepEqual(config.serverArgs, ['-speed', '1200']);
});

test('new OpenOCD bindings pin the adapter before initialization and reuse the selected server', () => {
    const config = createDebugConfiguration({
        ...base, server: 'openocd', configFiles: ['interface/cmsis-dap.cfg', 'target/stm32f1x.cfg'],
        probe: 'DAP-123', transport: 'swd', speed: 4000, serverpath: '/tools/openocd'
    });
    assert.deepEqual(config.configFiles, ['target/stm32f1x.cfg']);
    assert.deepEqual(config.openOCDPreConfigLaunchCommands, [
        'source [find "interface/cmsis-dap.cfg"]', 'adapter serial "DAP-123"', 'transport select swd', 'adapter speed 4000'
    ]);
    assert.deepEqual(config.openOCDLaunchCommands, ['adapter serial "DAP-123"', 'adapter speed 4000'],
        'the serial and speed are reapplied after target scripts override adapter defaults');
    assert.equal(config.serverpath, '/tools/openocd');
});

test('OpenOCD CMSIS-DAP backend override applies only to CMSIS-DAP debug bindings', () => {
    const dap = createDebugConfiguration({
        ...base, server: 'openocd', configFiles: ['interface/cmsis-dap.cfg', 'target/stm32f1x.cfg'],
        openocdCmsisDapBackend: 'hid'
    });
    assert.deepEqual(dap.configFiles, ['target/stm32f1x.cfg']);
    assert.deepEqual(dap.openOCDPreConfigLaunchCommands, [
        'source [find "interface/cmsis-dap.cfg"]', 'cmsis_dap_backend hid'
    ]);
    assert.equal(dap.openOCDLaunchCommands, undefined);

    const stlink = createDebugConfiguration({
        ...base, server: 'openocd', configFiles: ['interface/stlink.cfg', 'target/stm32f1x.cfg'],
        adapter: 'stlink', openocdCmsisDapBackend: 'hid'
    });
    assert.equal(stlink.openOCDPreConfigLaunchCommands.some(command => command.includes('cmsis_dap_backend')), false);

    const jlink = createDebugConfiguration({
        ...base, server: 'openocd', configFiles: ['interface/jlink.cfg', 'target/stm32f1x.cfg'],
        adapter: 'jlink', openocdCmsisDapBackend: 'hid'
    });
    assert.equal(jlink.openOCDPreConfigLaunchCommands.some(command => command.includes('cmsis_dap_backend')), false);
});

test('OpenOCD debug binding rejects an empty configuration instead of sourcing undefined', () => {
    assert.throws(() => createDebugConfiguration({
        ...base, server: 'openocd', configFiles: [], probe: 'DAP-123'
    }), /configuration/i);
});

test('OpenOCD debug serial cannot inject a second Tcl command', () => {
    assert.throws(() => createDebugConfiguration({
        ...base, server: 'openocd', configFiles: ['target/stm32f1x.cfg'], probe: '123}; shutdown; #'
    }), /serial/i);
});

test('J-Link debug serial cannot select another command-line device', () => {
    assert.throws(() => createDebugConfiguration({
        ...base, server: 'jlink', device: 'STM32F103C8', probe: '123 -USB 456'
    }), /serial/i);
});

test('new attach bindings reuse serial without adding firmware downloads', () => {
    const config = createDebugConfiguration({
        ...base, request: 'attach', server: 'jlink', device: 'STM32F103C8', probe: '123456789', transport: 'swd'
    });
    assert.equal(config.serialNumber, '123456789');
    assert.deepEqual(config.loadFiles, []);
});

async function sourceFixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-source-operation-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'src'));
    const source = path.join(root, 'src', 'main.c');
    await fs.writeFile(source, 'int main(void) { return 0; }\n');
    const file = path.join(root, 'Board.uvprojx');
    const xml = `<Project><Targets>${['Debug', 'Release'].map(name => `<Target><TargetName>${name}</TargetName>
<TargetOption><TargetArmAds><Cads><VariousControls><IncludePath>.\\src</IncludePath></VariousControls></Cads></TargetArmAds></TargetOption>
<Groups><Group><GroupName>Sources</GroupName><Files><File><FileName>main.c</FileName><FileType>1</FileType>
<FilePath>.\\src\\main.c</FilePath></File></Files></Group></Groups></Target>`).join('')}</Targets></Project>`;
    await fs.writeFile(file, xml);
    const snapshot = await readProjectSnapshot(file);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    vscode.workspace.textDocuments = [];
    return { root, source, file, snapshot, xml };
}

function workbench(state) {
    const views = Object.create(WorkbenchViews.prototype);
    views.state = () => state;
    views.t = key => key;
    return views;
}

test('active target shows physical source folders and root files directly while protecting external sources', async t => {
    const { root, snapshot } = await sourceFixture(t);
    const similarlyNamed = path.join(root, '源码目录');
    const rootFile = path.join(root, 'startup.c');
    await fs.mkdir(similarlyNamed);
    await fs.writeFile(rootFile, '');
    const external = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-external-source-'));
    t.after(() => fs.rm(external, { recursive: true, force: true }));
    vscode.workspace.workspaceFolders.push({ uri: vscode.Uri.file(external) });
    const target = snapshot.project.targets[0];
    target.groups.push({ name: 'Custom', directory: similarlyNamed, files: [] });
    target.groups.push({ name: 'Startup', files: [{ name: 'startup.c', path: rootFile, type: 1 }] });
    target.groups.push({ name: 'External', files: [{ name: 'external.c', path: path.join(external, 'external.c'), type: 1 }] });
    const views = workbench({ snapshot, target, revision: 1 });
    views.t = key => key === 'sourceDirectories' ? '源码目录' : key;
    const targetItem = views.activeProjectItems()[0];
    const roots = views.activeProjectItems(targetItem);
    assert(!roots.some(item => item.path === root), 'the project root is represented only by the target row');
    const physicalSourceFolder = roots.find(item => item.label === '源码目录');
    assert.equal(physicalSourceFolder?.path, similarlyNamed);
    assert.equal(physicalSourceFolder.contextValue, 'sourceDirectory');
    assert.equal(roots.find(item => item.path === rootFile)?.command?.command, 'keilUtility.openSource');
    const externalRoot = roots.find(item => item.path === external);
    assert.equal(externalRoot?.contextValue, 'sourceDirectoryProtected');
    const directory = roots.find(item => item.path === path.join(root, 'src'));
    assert.equal(directory?.contextValue, 'sourceDirectory');
    assert.equal(views.activeProjectItems(directory)[0].contextValue, 'sourceFile');
    assert.equal(views.activeProjectItems(externalRoot)[0].contextValue, 'sourceFileProtected');
    target.groups.at(-1).files[0].excluded = true;
    assert.equal(views.activeProjectItems(externalRoot)[0].contextValue, 'sourceFileExcludedProtected');
});

test('the active target shows an existing legacy out folder next to its source tree', async t => {
    const { root, snapshot } = await sourceFixture(t);
    const directory = path.join(root, 'out', 'Debug');
    const artifact = path.join(directory, 'board.elf');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(artifact, 'previous build');

    const views = workbench({ snapshot, target: snapshot.project.targets[0], revision: 1 });
    const children = views.activeProjectItems(views.activeProjectItems()[0]);
    const output = children.find(item => item.contextValue === 'outputMirror');
    assert.equal(output?.label, 'out');
    assert.equal(output.path, directory);
    assert.equal(views.activeProjectItems(output)[0]?.path, artifact);
});

test('an old out row stops expanding after the active target publishes new artifacts', async t => {
    const { root, snapshot } = await sourceFixture(t);
    const target = snapshot.project.targets[0];
    const legacy = path.join(root, 'out', 'Debug');
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'board.elf'), 'previous build');
    const views = workbench({ snapshot, target, revision: 1 });
    const rootItem = views.activeProjectItems()[0];
    const oldOutput = views.activeProjectItems(rootItem).find(item => item.contextValue === 'outputMirror');
    assert.equal(oldOutput?.path, legacy);

    const source = path.join(root, 'board.elf');
    await fs.writeFile(source, 'new build');
    const result = await mirrorArtifacts(snapshot.project, target, [source]);
    const newOutput = views.activeProjectItems(rootItem).find(item => item.contextValue === 'outputMirror');
    assert.equal(newOutput?.path, result.directory);
    assert.deepEqual(views.activeProjectItems(oldOutput), []);
    assert.equal(views.activeProjectItems(newOutput)[0]?.path, path.join(result.directory, 'board.elf'));
});

test('Utilities exposes compiler selection in place of the installation shortcut for an eligible target', () => {
    const state = { projects: [], revision: 7, windows: true, trusted: true, busy: false,
        buildKind: 'ready', buildStatus: 'Ready', canSelectCompiler: false,
        target: { name: 'Board', toolchain: 'AC6', compilerVersion: 'V6.22' } };
    const createTreeView = vscode.window.createTreeView;
    let tools;
    let views;
    try {
        vscode.window.createTreeView = (id, options) => {
            if (id === 'keilUtility.tools') tools = options.treeDataProvider;
            return createTreeView(id, options);
        };
        views = new WorkbenchViews(() => state, key => key);
    } finally {
        vscode.window.createTreeView = createTreeView;
    }
    try {
        assert(tools, 'the real Utilities tree provider is registered');
        const commands = [
            ['environmentPanel', 'keilUtility.showEnvironment'],
            ['keilInstallationSettings', 'keilUtility.settings']
        ];
        let refreshes = 0;
        const updates = tools.onDidChangeTreeData(() => refreshes++);
        for (const busy of [false, true, false]) {
            state.busy = busy;
            state.canSelectCompiler = !busy;
            views.update();
            const root = tools.getChildren();
            const group = root.find(item => item.id === 'toolGroup:environment');
            const rows = group ? [...root, ...tools.getChildren(group)] : root;
            for (const [id, command] of commands) {
                const row = rows.find(item => item.id === id);
                assert.equal(row?.command?.command, command, `${id} stays dispatchable while busy is ${busy}`);
                assert.equal(row.command.arguments[0].revision, 7);
            }
            assert(!rows.some(row => row.command?.command === 'keilUtility.configureInstallation'));
            const compiler = rows.find(row => row.command?.command === 'keilUtility.selectCompiler');
            assert.equal(Boolean(compiler), !busy);
            if (compiler) {
                assert.equal(compiler.description, 'AC6 · V6.22');
                assert.equal(compiler.command.arguments[0].revision, 7);
            }
        }
        assert.equal(refreshes, 3, 'an already expanded group updates when availability changes');
        state.revision++;
        views.update();
        assert.equal(refreshes, 4, 'switching to a target with the same compiler updates the command binding');
        updates.dispose();
    } finally {
        views.dispose();
    }
});

test('project commands never use a selected source file as the project path', async t => {
    const handlers = new Map();
    vscode.commands = { registerCommand: (id, handler) => handlers.set(id, handler) };
    t.after(() => { delete vscode.commands; });
    const seen = [];
    registerProjectCommands({
        context: { subscriptions: [], extension: { packageJSON: {} } },
        selectedItem: () => ({ revision: 2, path: 'main.c', ref: '2:0:1', contextValue: 'sourceFile' }),
        receive: (message, fromView = true) => seen.push({ ...message, fromView })
    });
    for (const action of ['useProject', 'exitProject', 'revealProjectFolder', 'restoreProject', 'openProject', 'openKeil']) {
        await handlers.get(`keilUtility.${action}`)();
        assert.deepEqual(seen.pop(), { action, value: undefined, fromView: false });
    }
    const useProject = handlers.get('keilUtility.useProject');
    await useProject('Other.uvprojx');
    assert.equal(seen.pop().value, 'Other.uvprojx');
    await useProject({ revision: 2, path: 'Board.uvprojx', contextValue: 'project' });
    assert.equal(seen.pop().value, 'Board.uvprojx');
    await handlers.get('keilUtility.compileFile')();
    assert.equal(seen.pop().value, '2:0:1');
});

test('the build status bar runs Build instead of opening the report', async t => {
    const { snapshot } = await sourceFixture(t);
    const target = snapshot.project.targets[0];
    const state = { projects: [snapshot.project.path], snapshot, target, revision: 1, busy: false,
        trusted: true, windows: true, buildKind: 'ready', buildStatus: 'Ready' };
    const views = new WorkbenchViews(() => state, key => key);
    t.after(() => views.dispose());
    views.update();
    const item = statusBarItems.filter(entry => entry.id === 'keilUtility.build').at(-1);
    assert.equal(item?.command, 'keilUtility.build');
    state.report = { errors: 3, warnings: 7 };
    views.update();
    const counts = statusBarItems.findLast(entry => entry.id === 'keilUtility.diagnostics');
    assert.match(counts?.text ?? '', /3.*7/);
    assert.equal(counts.command.command, 'keilUtility.buildReport');
    assert.deepEqual(counts.command.arguments, ['diagnostics']);
    assert.doesNotMatch(item.text, /\$\(error\) 3/);
    state.simpleMode = true;
    views.update();
    assert.deepEqual((await views.toolTree.getChildren()).map(row => row.command?.command), [
        'keilUtility.targetSettings', 'keilUtility.flashDebug', 'keilUtility.buildReport', 'keilUtility.showEnvironment'
    ]);
    const targetStatus = statusBarItems.filter(entry => entry.id === 'keilUtility.target').at(-1);
    const projectStatus = statusBarItems.findLast(entry => entry.id === 'keilUtility.project');
    assert.equal(projectStatus?.visible, false);
    state.projects.push(path.join(path.dirname(snapshot.project.path), 'Other Board.uvprojx'));
    views.update();
    assert.equal(projectStatus.visible, true);
    assert.match(projectStatus.text, new RegExp(snapshot.project.name));
    assert.equal(projectStatus.command, 'keilUtility.useProject');
    assert.ok(projectStatus.tooltip.includes(snapshot.project.path));
    assert.equal(targetStatus.command, 'keilUtility.selectTarget');
    assert.match(targetStatus.text, new RegExp(target.name));
    assert.match(targetStatus.tooltip, new RegExp(snapshot.project.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    state.snapshot = { ...snapshot, project: { ...snapshot.project, targets: [target] } };
    views.update();
    assert.equal(targetStatus.command, 'keilUtility.targetSettings');
    state.trusted = false;
    views.update();
    assert.notEqual(targetStatus.command, 'keilUtility.targetSettings');
    state.snapshot = state.target = undefined;
    state.projects.shift();
    views.update();
    assert.equal(targetStatus.visible, false);
    assert.equal(projectStatus.visible, true);
    assert.equal(projectStatus.command, 'keilUtility.useProject');
    assert.doesNotMatch(projectStatus.text, /Board/);
    state.projects = [];
    views.update();
    assert.equal(projectStatus.visible, false);
});

test('the status bar can stop the current build once and never stops an unrelated operation', async t => {
    const { snapshot } = await sourceFixture(t);
    const state = { projects: [snapshot.project.path], snapshot, target: snapshot.project.targets[0], revision: 8,
        busy: true, trusted: true, windows: true, buildKind: 'running', buildStatus: 'Building', buildControl: 'stop' };
    const views = new WorkbenchViews(() => state, key => key);
    t.after(() => views.dispose());
    const item = statusBarItems.findLast(entry => entry.id === 'keilUtility.build');
    views.update();
    assert.equal(item.command.command, 'keilUtility.stop');
    assert.deepEqual(item.command.arguments, [{ revision: 8 }]);
    assert.match(item.text, /stop/i);
    assert.equal(statusBarItems.findLast(entry => entry.id === 'keilUtility.target').command, undefined);
    state.buildControl = 'stopping';
    views.update();
    assert.equal(item.command, undefined);
    assert.match(item.text, /stopping/i);
    state.buildControl = undefined;
    state.buildKind = 'success';
    views.update();
    assert.equal(item.command, undefined, 'the flash phase of a combined build must not be stoppable here');
    state.busy = false;
    views.update();
    assert.equal(item.command, 'keilUtility.build');
    assert.doesNotMatch(item.text, /stop/i);
});

test('status-only updates preserve source tree handles until source or workspace context changes', async t => {
    const { snapshot } = await sourceFixture(t);
    const state = { projects: [snapshot.project.path], snapshot, target: snapshot.project.targets[0], revision: 1, busy: false,
        trusted: true, windows: true, buildKind: 'ready', buildStatus: 'Ready' };
    let language = 'en';
    const views = new WorkbenchViews(() => state, key => `${language}:${key}`);
    t.after(() => views.dispose());
    let changes = 0;
    const listener = views.activeProjectTree.onDidChangeTreeData(() => changes++);
    t.after(() => listener.dispose());

    views.update();
    assert.equal(changes, 1);
    state.busy = true;
    state.buildKind = 'running';
    state.buildStatus = 'Building';
    views.update();
    state.busy = false;
    state.buildKind = 'success';
    views.update();
    assert.equal(changes, 1, 'build and admission updates must not discard the row behind an open context menu');

    state.revision++;
    views.update();
    assert.equal(changes, 2, 'native source edits refresh the tree');
    state.target = snapshot.project.targets[1];
    views.update();
    assert.equal(changes, 3, 'switching targets refreshes the tree');
    state.snapshot = { ...snapshot };
    views.update();
    assert.equal(changes, 4, 'reloading project metadata refreshes the tree');
    language = 'zh-CN';
    views.update();
    assert.equal(changes, 5, 'changing language refreshes the labels');
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: '/different-workspace', toString: () => 'file:///different-workspace' } }];
    views.update();
    assert.equal(changes, 6, 'workspace membership updates directory capabilities');
    views.update(true);
    assert.equal(changes, 7, 'explicit refresh rechecks physical directory capabilities');
});

test('disk deletion uses Trash and removes source membership from every target', async t => {
    const { source, file, snapshot } = await sourceFixture(t);
    const next = await changeSourceOnDisk(snapshot, snapshot.project.targets[0], source, 'file', false,
        [snapshot], key => key, () => {});
    assert(next);
    assert.deepEqual(deletionCalls.at(-1), { path: source, recursive: false, useTrash: true });
    assert.equal(await fs.stat(source).then(() => true, () => false), false);
    const saved = await readProjectSnapshot(file);
    assert(saved.project.targets.every(target => target.groups.every(group => group.files.length === 0)));
});

test('failed Trash operation restores the original native XML without deleting the source', async t => {
    const { source, file, snapshot, xml } = await sourceFixture(t);
    const remove = vscode.workspace.fs.delete;
    vscode.workspace.fs.delete = async () => { throw new Error('Trash is unavailable'); };
    try {
        await assert.rejects(changeSourceOnDisk(snapshot, snapshot.project.targets[0], source, 'file', false,
            [snapshot], key => key, () => {}), /sourceOperationFailed/);
    } finally {
        vscode.workspace.fs.delete = remove;
    }
    assert.equal(await fs.readFile(file, 'utf8'), xml);
    assert.match(await fs.readFile(source, 'utf8'), /main/);
});

test('physical rename updates native source references in every target', async t => {
    const { root, source, file, snapshot } = await sourceFixture(t);
    const next = await changeSourceOnDisk(snapshot, snapshot.project.targets[0], source, 'file', true,
        [snapshot], key => key, () => {});
    assert(next);
    assert.equal(await fs.stat(source).then(() => true, () => false), false);
    assert.match(await fs.readFile(path.join(root, 'src', 'renamed.c'), 'utf8'), /main/);
    const saved = await readProjectSnapshot(file);
    assert(saved.project.targets.every(target => path.basename(target.groups[0].files[0].path) === 'renamed.c'));
});

test('dirty source buffers block a destructive operation before metadata is edited', async t => {
    const { source, file, snapshot, xml } = await sourceFixture(t);
    vscode.workspace.textDocuments = [{ isDirty: true, uri: vscode.Uri.file(source) }];
    await assert.rejects(changeSourceOnDisk(snapshot, snapshot.project.targets[0], source, 'file', false,
        [snapshot], key => key, () => {}), /sourceDirtyFile/);
    assert.equal(await fs.readFile(file, 'utf8'), xml);
    vscode.workspace.textDocuments = [];
});

test('a file changed during confirmation is not deleted and metadata is restored', async t => {
    const { source, file, snapshot, xml } = await sourceFixture(t);
    let checks = 0;
    await assert.rejects(changeSourceOnDisk(snapshot, snapshot.project.targets[0], source, 'file', false,
        [snapshot], key => key, () => {
            if (++checks === 3) fsSync.appendFileSync(source, '/* a concurrent edit */');
        }), /sourcePathChanged/);
    assert.match(await fs.readFile(source, 'utf8'), /a concurrent edit/);
    assert.equal(await fs.readFile(file, 'utf8'), xml);
});
