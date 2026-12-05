const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parse } = require('jsonc-parser');
const { keilPathKey } = require('../out/src/KeilProjectDocument');

function loadDebug(vscode) {
    const load = Module._load;
    try {
        Module._load = function (request, ...args) {
            return request === 'vscode' ? vscode : load.call(this, request, ...args);
        };
        for (const name of ['cortexDebug', 'debugExport', 'projectCommands']) {
            delete require.cache[require.resolve(`../out/src/${name}`)];
        }
        return require('../out/src/cortexDebug');
    } finally {
        Module._load = load;
    }
}

test('resolved Debug and Attach bindings only report readiness for an observed executable', () => {
    const directory = path.join(os.tmpdir(), 'keil-debug-readiness');
    const project = { path: path.join(directory, 'Board.uvprojx') };
    const target = { name: 'Debug', executable: path.join(directory, 'Objects', 'Board.axf') };
    const custom = path.join(directory, 'Objects', 'Board.elf');
    const launch = { type: 'cortex-debug', request: 'launch', name: 'Launch board', executable: custom };
    const attach = { type: 'cortex-debug', request: 'attach', name: 'Attach board',
        executable: '${workspaceFolder}/Objects/Board.axf' };
    const file = fsPath => ({ fsPath, scheme: 'file' });
    const vscode = {
        Uri: { file },
        extensions: { getExtension: id => id === 'marus25.cortex-debug' ? {} : undefined },
        workspace: {
            workspaceFile: file(path.join(directory, 'Test.code-workspace')),
            getWorkspaceFolder: () => ({ name: 'Board', index: 0, uri: file(directory) }),
            getConfiguration: () => ({ inspect: () => ({ workspaceFolderValue: [launch], workspaceValue: [attach] }) })
        }
    };
    const { readTargetDebugStatus } = loadDebug(vscode);

    const key = request => `keilUtility.debugBinding:${JSON.stringify([keilPathKey(project.path), target.name, request])}`;
    const saved = new Map([
        [key('launch'), { kind: 'launch', scope: 'folder', name: launch.name }],
        [key('attach'), { kind: 'launch', scope: 'workspace', name: attach.name }]
    ]);
    const status = (request, artifacts) => readTargetDebugStatus(project, target, request, {
        get: key => saved.get(key)
    }, artifacts, key => key);

    assert.deepEqual(status('launch', [target.executable]), {
        profile: 'Launch board', source: 'folder', reason: 'debugArtifactUnverified'
    }, 'the active-target file cannot verify a different configured executable or block its Launch action');
    assert.deepEqual(status('launch', [target.executable, custom]), {
        profile: 'Launch board', source: 'folder'
    }, 'the exact observed custom file verifies the binding');
    assert.deepEqual(status('attach', [target.executable, custom]), {
        profile: 'Attach board', source: 'workspace', reason: 'debugArtifactUnverified'
    }, 'VS Code still resolves the variable on Attach');
});

async function editorFixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-debug-editor-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const project = { path: path.join(directory, 'Project', 'Board.uvprojx') };
    const target = { name: 'Debug', device: 'STM32F407VG', executable: path.join(directory, 'Project', 'Keil build.axf') };
    const destination = path.join(directory, '.vscode', 'launch.json');
    const uri = fsPath => ({ fsPath, scheme: 'file', toString: () => fsPath });
    const folder = { name: 'Board', index: 0, uri: uri(directory) };
    const calls = { messages: [], opened: [] };
    const hooks = {};
    const vscode = {
        Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
        extensions: { getExtension: () => assert.fail('configuration must not check Cortex-Debug installation') },
        workspace: {
            isTrusted: true,
            textDocuments: [],
            getWorkspaceFolder: () => folder,
            openTextDocument: async file => ({ uri: file }),
            getConfiguration: section => {
                assert.equal(section, 'keilUtility');
                return { get: (key, fallback) => hooks.settings?.[key] ?? (key === 'debug.runToEntryPoint' ? 'main' : fallback) };
            },
            fs: {
                readFile: file => fs.readFile(file.fsPath).catch(error => {
                    if (error.code === 'ENOENT') error.code = 'FileNotFound';
                    throw error;
                }),
                createDirectory: file => fs.mkdir(file.fsPath, { recursive: true }),
                writeFile: (file, bytes) => fs.writeFile(file.fsPath, bytes),
                rename: async (source, destination, options) => {
                    assert.equal(options.overwrite, false);
                    await fs.link(source.fsPath, destination.fsPath);
                    await fs.unlink(source.fsPath);
                },
                delete: file => fs.unlink(file.fsPath)
            }
        },
        window: {
            showQuickPick: async (items, options) => hooks.pick
                ? hooks.pick(items, options) : assert.fail('no prompt is needed for a known target'),
            showInputBox: async options => hooks.input
                ? hooks.input(options) : assert.fail('no manual values are needed for a known target'),
            showOpenDialog: async options => hooks.files
                ? hooks.files(options) : assert.fail('no executable or tool has to be located'),
            showErrorMessage: message => { calls.messages.push(message); },
            showWarningMessage: message => { calls.messages.push(message); },
            showInformationMessage: message => { calls.messages.push(message); },
            showTextDocument: async document => { calls.opened.push(document.uri.fsPath); }
        },
        debug: { startDebugging: async () => assert.fail('export must never start a debug session') }
    };
    const { configureFlashEditorDebug } = loadDebug(vscode);
    const tText = (key, value) => value === undefined ? key : `${key}: ${value}`;
    return {
        vscode, hooks, calls, target, destination, directory, uri,
        configure: (backend = 'pyocd', beforeWrite = async () => {}) =>
            configureFlashEditorDebug(project, target, backend, tText, beforeWrite)
    };
}

test('editor writes and opens Cortex-Debug launch.json without firmware, tools or a probe', async t => {
    const f = await editorFixture(t);
    await assert.rejects(fs.stat(f.target.executable), { code: 'ENOENT' });
    assert.equal(await f.configure(), true);
    const errors = [];
    const document = parse(await fs.readFile(f.destination, 'utf8'), errors);
    assert.deepEqual(errors, []);
    assert.equal(document.version, '0.2.0');
    const [config] = document.configurations;
    assert.equal(config.name, 'Keil Utility: Board / Debug (pyOCD)');
    assert.equal(config.type, 'cortex-debug');
    assert.equal(config.request, 'launch');
    assert.equal(config.cwd, '${workspaceFolder}/Project');
    assert.equal(config.executable, '${workspaceFolder}/Project/Keil build.axf');
    assert.equal(config.servertype, 'pyocd');
    assert.equal(config.targetId, 'stm32f407vg');
    assert.equal(config.boardId, undefined);
    assert.equal(config.serialNumber, undefined);
    assert(config.serverArgs.includes('auto_unlock=false'));
    assert(config.serverArgs.every(arg => !arg.startsWith('--uid')));
    const ready = new RegExp(config.overrideGDBServerStartedRegex);
    assert.match('INFO:gdbserver: GDB server listening on port 50000', ready);
    assert.match('INFO:gdbserver: GDB server started at port 50000', ready);
    assert.doesNotMatch('INFO:gdbserver: opening debug probe', ready);
    assert.equal(config.preLaunchTask, undefined);
    assert.equal(config.runToEntryPoint, 'main');
    assert.deepEqual(f.calls.opened, [f.destination]);
});

test('editor preserves JSONC comments and same-name user entries, and reuses an unchanged generated entry', async t => {
    const f = await editorFixture(t);
    const userConfig = { name: 'Keil Utility: Board / Debug (J-Link)', type: 'node', request: 'launch' };
    await fs.mkdir(path.dirname(f.destination));
    await fs.writeFile(f.destination, `{\n    // Keep this existing comment\n    "configurations": [${JSON.stringify(userConfig)}]\n}\n`);
    assert.equal(await f.configure('jlink'), true);
    const text = await fs.readFile(f.destination, 'utf8');
    const errors = [];
    const document = parse(text, errors);
    assert.deepEqual(errors, []);
    assert(text.includes('// Keep this existing comment'));
    assert.equal(document.configurations.length, 2);
    assert.deepEqual(document.configurations[0], userConfig);
    const config = document.configurations[1];
    assert.equal(config.name, `${userConfig.name} (2)`);
    assert.equal(config.servertype, 'jlink');
    assert.equal(config.device, 'STM32F407VG');
    assert.equal(config.interface, 'swd');
    assert.equal(config.serialNumber, undefined);
    assert.equal(await f.configure('jlink'), true);
    assert.equal(await fs.readFile(f.destination, 'utf8'), text);
    assert.deepEqual(f.calls.opened, [f.destination, f.destination]);
});

test('editor OpenOCD config uses a chosen interface type and the project target without a probe serial', async t => {
    const f = await editorFixture(t);
    f.hooks.pick = items => items.find(item => item.label === 'ST-Link');
    assert.equal(await f.configure('openocd'), true);
    const { configurations: [config] } = parse(await fs.readFile(f.destination, 'utf8'));
    assert.equal(config.servertype, 'openocd');
    assert.deepEqual(config.configFiles, ['target/stm32f4x.cfg']);
    assert.deepEqual(config.openOCDPreConfigLaunchCommands.slice(0, 1), ['source [find "interface/stlink.cfg"]']);
    assert.match(config.openOCDPreConfigLaunchCommands[1], /hla_swd/);
    assert(config.openOCDPreConfigLaunchCommands.every(command => !command.includes('adapter serial')));
    assert.equal(config.openOCDLaunchCommands, undefined);
});

test('editor configuration reuses Keil Utility tool paths without running the tools', async t => {
    const f = await editorFixture(t);
    const openocd = path.join(f.directory, 'OpenOCD bin', 'openocd.exe');
    const windows = process.platform === 'win32';
    const scripts = path.join(f.directory, windows ? 'Scripts' : 'bin');
    f.hooks.settings = { openocdPath: openocd, pyocdPython: path.join(scripts, windows ? 'python.exe' : 'python3') };
    f.hooks.pick = items => items.find(item => item.adapter === 'cmsis-dap');
    assert.equal(await f.configure('openocd'), true);
    assert.equal(await f.configure('pyocd'), true);
    const { configurations: [openOcd, pyOcd] } = parse(await fs.readFile(f.destination, 'utf8'));
    assert.equal(openOcd.serverpath, openocd);
    assert.equal(pyOcd.serverpath, path.join(scripts, windows ? 'pyocd.exe' : 'pyocd'));
    assert.equal(openOcd.serialNumber, undefined);
    assert.equal(pyOcd.boardId, undefined);
});

test('editor OpenOCD with a J-Link explicitly selects SWD before the target script', async t => {
    const f = await editorFixture(t);
    f.hooks.pick = items => items.find(item => item.label === 'J-Link');
    assert.equal(await f.configure('openocd'), true);
    const { configurations: [config] } = parse(await fs.readFile(f.destination, 'utf8'));
    assert.deepEqual(config.configFiles, ['target/stm32f4x.cfg']);
    assert.deepEqual(config.openOCDPreConfigLaunchCommands, [
        'source [find "interface/jlink.cfg"]', 'transport select swd'
    ]);
});

test('editor OpenOCD does not offer the ST-Link HLA preset for RP2040 multidrop', async t => {
    const f = await editorFixture(t);
    f.target.device = 'RP2040';
    f.hooks.pick = items => {
        assert(!items.some(item => item.label === 'ST-Link'));
        return undefined;
    };
    assert.equal(await f.configure('openocd'), false);
});

test('editor configuration cancels cleanly when an unrecognized OpenOCD target needs a custom script', async t => {
    const f = await editorFixture(t);
    f.target.device = undefined;
    f.hooks.files = () => undefined;
    assert.equal(await f.configure('openocd', () => assert.fail('cancelling must not reach writes')), false);
    assert.deepEqual(await fs.readdir(f.directory), []);
});

test('editor does not substitute a command variable embedded in a Keil path or target name', async t => {
    const f = await editorFixture(t);
    f.target.name = 'Debug ${command:unexpected}';
    assert.equal(await f.configure(), true);
    const { configurations: [config] } = parse(await fs.readFile(f.destination, 'utf8'));
    assert.equal(config.name, 'Keil Utility: Board / Debug $ {command:unexpected} (pyOCD)');
    f.target.executable = path.join(f.directory, '${command:unexpected}.axf');
    assert.equal(await f.configure(), false);
    assert(f.calls.messages.includes('debugEditorExecutable'));
});

test('editor configuration aborts a write if workspace trust changes during preflight', async t => {
    const f = await editorFixture(t);
    assert.equal(await f.configure('pyocd', async () => { f.vscode.workspace.isTrusted = false; }), false);
    assert.deepEqual(await fs.readdir(f.directory), []);
    assert.deepEqual(f.calls.opened, []);
});

test('editor configuration requires a local workspace folder and never writes outside one', async t => {
    const f = await editorFixture(t);
    f.vscode.workspace.getWorkspaceFolder = () => undefined;
    assert.equal(await f.configure(), false);
    assert.deepEqual(f.calls.messages, ['debugExportLocal']);
    assert.deepEqual(await fs.readdir(f.directory), []);
});
