const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parse } = require('jsonc-parser');
const { keilPathKey } = require('../out/src/KeilProjectDocument');

const uri = fsPath => ({ fsPath, scheme: 'file', toString: () => fsPath });
const translate = (key, value) => value === undefined ? key : `${key}: ${value}`;

async function fixture(t, initial) {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-debug-export-'));
    t.after(() => fs.rm(folder, { recursive: true, force: true }));
    const directory = path.join(folder, '.vscode');
    const launch = path.join(directory, 'launch.json');
    if (initial !== undefined) {
        await fs.mkdir(directory);
        await fs.writeFile(launch, initial);
    }
    const project = { path: path.join(folder, 'MDK-ARM', 'Board.uvprojx') };
    const target = { name: 'Debug Board', executable: path.join(folder, 'MDK-ARM', 'Objects', 'Board.axf') };
    const configurations = ['launch', 'attach'].map(request => ({
        name: 'Saved board',
        type: 'cortex-debug',
        request,
        servertype: 'jlink',
        device: 'STM32F103C8',
        executable: path.join(folder, 'old.axf'),
        cwd: path.join(folder, 'old'),
        ...(request === 'attach' && { loadFiles: [] })
    }));
    const saved = new Map();
    const key = request => `keilUtility.debugBinding:${JSON.stringify([keilPathKey(project.path), target.name, request])}`;
    for (const configuration of configurations) {
        saved.set(key(configuration.request), { kind: 'probe', profile: { configuration, artifact: 'target' } });
    }
    const messages = [];
    const inputs = [];
    const hooks = {};
    const workspace = {
        isTrusted: true,
        textDocuments: [],
        getWorkspaceFolder: () => ({ name: 'Board', index: 0, uri: uri(folder) }),
        getConfiguration: () => ({ inspect: () => ({ workspaceFolderValue: [], workspaceValue: [] }) }),
        fs: {
            readFile: async file => {
                const bytes = await fs.readFile(file.fsPath).catch(error => {
                    if (error.code === 'ENOENT') error.code = 'FileNotFound';
                    throw error;
                });
                await hooks.afterRead?.(file);
                return bytes;
            },
            createDirectory: async file => {
                await fs.mkdir(file.fsPath, { recursive: true });
                await hooks.afterDirectory?.(file);
            },
            writeFile: async (file, bytes) => {
                await fs.writeFile(file.fsPath, bytes);
                await hooks.afterWrite?.(file);
            },
            rename: async (source, destination, { overwrite }) => {
                assert.equal(overwrite, false, 'a new launch.json must not replace a concurrent file');
                await hooks.beforeRename?.(source, destination);
                await fs.link(source.fsPath, destination.fsPath);
                await fs.unlink(source.fsPath);
            },
            delete: file => fs.unlink(file.fsPath)
        }
    };
    const vscode = {
        Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
        workspace,
        window: {
            showInputBox: async options => {
                inputs.push(options);
                return hooks.input ? hooks.input(options) : options.value;
            },
            showWarningMessage: message => { messages.push(message); },
            showErrorMessage: message => { messages.push(message); },
            showInformationMessage: message => { messages.push(message); },
            showQuickPick: () => assert.fail('export must not choose or configure a probe')
        },
        extensions: { getExtension: () => assert.fail('export must not require an installed debugger') },
        commands: { executeCommand: () => assert.fail('export must not run commands or install extensions') },
        debug: { startDebugging: () => assert.fail('export must not start a debug session') }
    };
    const load = Module._load;
    let exportTargetDebugProfile;
    try {
        Module._load = function (request, ...args) {
            return request === 'vscode' ? vscode : load.call(this, request, ...args);
        };
        for (const name of ['debugExport', 'cortexDebug']) {
            delete require.cache[require.resolve(`../out/src/${name}`)];
        }
        ({ exportTargetDebugProfile } = require('../out/src/cortexDebug'));
    } finally {
        Module._load = load;
    }
    const state = { get: key => saved.get(key), update: () => assert.fail('export must not change the saved binding') };
    return {
        folder, directory, launch, project, target, saved, key, configurations, workspace, hooks, inputs, messages,
        export: (request = 'launch', beforeWrite = async () => {}, beforeCommit) =>
            exportTargetDebugProfile(project, target, request, state, translate, beforeWrite, beforeCommit),
        read: async () => {
            const text = await fs.readFile(launch, 'utf8');
            const errors = [];
            const document = parse(text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true });
            assert.deepEqual(errors, []);
            return { text, document };
        }
    };
}

for (const request of ['launch', 'attach']) {
    test(`exports the current saved ${request} profile without changing or running it`, async t => {
        const f = await fixture(t);
        const original = structuredClone(f.configurations);
        let checked = false;
        await f.export(request, async () => { checked = true; });
        const { document } = await f.read();
        assert.equal(checked, true);
        assert.equal(document.version, '0.2.0');
        assert.deepEqual(document.configurations, [{
            ...original[request === 'launch' ? 0 : 1],
            name: `Keil Utilities: Debug Board (${request})`,
            cwd: path.dirname(f.project.path),
            executable: f.target.executable
        }]);
        assert.deepEqual(f.configurations, original);
        assert.equal(f.messages.at(-1), translate('debugExported', f.launch));
        assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
    });
}

test('appends a selected existing configuration and preserves JSONC comments, BOM, CRLF and other settings', async t => {
    const existing = '{ "name": "Other adapter", "type": "node", "request": "launch" }';
    const initial = '\uFEFF{\r\n\t// workspace settings\r\n\t"version": "0.2.0",\r\n' +
        `\t"configurations": [\r\n\t\t${existing}, // keep this note\r\n\t\t// trailing note\r\n\t],\r\n` +
        '\t"compounds": [{"name":"Both","configurations":["Other adapter"]}],\r\n}\r\n';
    const f = await fixture(t, initial);
    const selected = {
        name: 'Selected workspace attach', type: 'cortex-debug', request: 'attach', servertype: 'openocd',
        executable: '${workspaceFolder}/bin/board.elf', cwd: '${workspaceFolder}',
        configFiles: ['interface/cmsis-dap.cfg', 'target/stm32f1x.cfg'],
        windows: { serverpath: '${config:openocdPath}' }, loadFiles: [], preAttachCommands: ['monitor halt']
    };
    const original = structuredClone(selected);
    f.workspace.workspaceFile = uri(path.join(f.folder, 'Boards.code-workspace'));
    f.workspace.getConfiguration = () => ({ inspect: () => ({ workspaceFolderValue: [], workspaceValue: [selected] }) });
    f.saved.set(f.key('attach'), { kind: 'launch', scope: 'workspace', name: selected.name });
    await f.export('attach');
    const { text, document } = await f.read();
    assert.equal(text[0], '\uFEFF');
    assert(!/(?<!\r)\n/.test(text), 'existing CRLF line endings are retained');
    for (const retained of [existing, '// workspace settings', '// keep this note', '// trailing note',
        '"compounds": [{"name":"Both","configurations":["Other adapter"]}]']) assert(text.includes(retained), retained);
    assert.deepEqual(document.configurations, [
        { name: 'Other adapter', type: 'node', request: 'launch' },
        { ...original, name: 'Keil Utilities: Debug Board (attach)' }
    ]);
    assert.deepEqual(selected, original);
});

test('a valid launch.json without configurations gains one array without losing its existing properties', async t => {
    const f = await fixture(t, '{\n    // retained\n    "version": "0.2.0",\n    "inputs": []\n}\n');
    await f.export();
    const { text, document } = await f.read();
    assert(text.includes('// retained'));
    assert.deepEqual(document.inputs, []);
    assert.equal(document.configurations.length, 1);
});

for (const [label, initial] of [
    ['zero bytes', ''],
    ['whitespace', ' \t\r\n\t'],
    ['BOM only', '\uFEFF'],
    ['a line comment without a final newline', '// Keep this note'],
    ['UTF-8 BOM and CRLF comments', '\uFEFF// Keep this note\r\n/* and this one */\r\n']
]) {
    test(`initializes launch.json with ${label}`, async t => {
        const f = await fixture(t, initial);
        await f.export();
        assert.equal(f.messages.at(-1), translate('debugExported', f.launch));
        const { text, document } = await f.read();
        assert(text.startsWith(initial), 'preserve the existing BOM, whitespace and comments');
        if (initial.includes('\r\n')) {
            assert(!/(?<!\r)\n/.test(text), 'use the existing CRLF line endings');
        }
        assert.equal(document.version, '0.2.0');
        assert.deepEqual(document.configurations.map(entry => entry.name), ['Keil Utilities: Debug Board (launch)']);
        assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
    });
}

test('suggests a unique target-and-request name and refuses an explicitly duplicated name', async t => {
    const initial = JSON.stringify({ version: '0.2.0', configurations: [
        { name: 'Keil Utilities: Debug Board (launch)', type: 'node' },
        { name: 'Keil Utilities: Debug Board (launch) (2)', type: 'node' }
    ] });
    const f = await fixture(t, initial);
    f.hooks.input = options => {
        assert.equal(options.value, 'Keil Utilities: Debug Board (launch) (3)');
        assert.equal(options.validateInput('   '), 'debugExportNameInvalid');
        assert.equal(options.validateInput('bad\nname'), 'debugExportNameInvalid');
        assert.match(options.validateInput('Keil Utilities: Debug Board (launch)'), /^debugExportDuplicate/);
        return 'Keil Utilities: Debug Board (launch)';
    };
    await f.export();
    assert.equal(await fs.readFile(f.launch, 'utf8'), initial);
    assert.match(f.messages.at(-1), /^debugExportDuplicate/);
    assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
    f.hooks.input = undefined;
    await f.export();
    assert.equal((await f.read()).document.configurations.at(-1).name, 'Keil Utilities: Debug Board (launch) (3)');
});

test('cancelling the name prompt creates no launch.json or .vscode directory', async t => {
    const f = await fixture(t);
    f.hooks.input = () => undefined;
    await f.export();
    assert.deepEqual(await fs.readdir(f.folder), []);
    assert.deepEqual(f.messages, []);
});

for (const initial of ['{', '[]', '/* unterminated comment', '// comment\n;', '{"configurations":{}}',
    '{"configurations":[],"configurations":[]}']) {
    test(`refuses an invalid launch document without changing its bytes: ${initial}`, async t => {
        const f = await fixture(t, initial);
        await f.export();
        assert.equal(await fs.readFile(f.launch, 'utf8'), initial);
        assert.match(f.messages.at(-1), /^debugExportInvalid/);
        assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
    });
}

test('unsaved launch.json buffers block export even before the file exists', async t => {
    const f = await fixture(t);
    f.workspace.textDocuments.push({ uri: uri(f.launch), isDirty: true });
    await f.export();
    assert.equal(f.messages.at(-1), 'debugExportDirty');
    assert.deepEqual(await fs.readdir(f.folder), []);
});

test('a launch.json made dirty while choosing its name is not overwritten', async t => {
    const initial = '{"version":"0.2.0","configurations":[]}';
    const f = await fixture(t, initial);
    f.hooks.input = options => {
        f.workspace.textDocuments.push({ uri: uri(f.launch), isDirty: true });
        return options.value;
    };
    await f.export();
    assert.equal(await fs.readFile(f.launch, 'utf8'), initial);
    assert.equal(f.messages.at(-1), 'debugExportDirty');
    assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
});

test('external edits during the name prompt are retained and the export is rejected', async t => {
    const f = await fixture(t, '{"configurations":[]}');
    const external = '{ "configurations": [], "inputs": ["external edit"] }';
    f.hooks.input = async options => {
        await fs.writeFile(f.launch, external);
        return options.value;
    };
    await f.export();
    assert.equal(await fs.readFile(f.launch, 'utf8'), external);
    assert.equal(f.messages.at(-1), 'debugExportChanged');
    assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
});

test('external edits made after staging win and only this operation temporary file is removed', async t => {
    const f = await fixture(t, '{"configurations":[]}');
    const external = '{ "configurations": [], "external": true }';
    await fs.writeFile(path.join(f.directory, '.unrelated.tmp'), 'keep');
    f.hooks.afterWrite = async () => { await fs.writeFile(f.launch, external); };
    await f.export();
    assert.equal(await fs.readFile(f.launch, 'utf8'), external);
    assert.equal(f.messages.at(-1), 'debugExportChanged');
    assert.deepEqual((await fs.readdir(f.directory)).sort(), ['.unrelated.tmp', 'launch.json']);
});

test('a new launch.json created while staging is not replaced', async t => {
    const f = await fixture(t);
    const external = '{"configurations":[{"name":"Created elsewhere"}]}';
    f.hooks.afterWrite = async () => { await fs.writeFile(f.launch, external); };
    await f.export();
    assert.equal(await fs.readFile(f.launch, 'utf8'), external);
    assert.equal(f.messages.at(-1), 'debugExportChanged');
    assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
});

test('a concurrent file appearing at the no-overwrite rename is kept', async t => {
    const f = await fixture(t);
    const external = '{"configurations":[{"name":"Concurrent owner"}]}';
    f.hooks.beforeRename = async () => { await fs.writeFile(f.launch, external); };
    await f.export();
    assert.equal(await fs.readFile(f.launch, 'utf8'), external);
    assert.equal(f.messages.at(-1), 'debugExportChanged');
    assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
});

test('a preflight rejection writes nothing and is propagated to the command handler', async t => {
    const f = await fixture(t);
    const rejected = new Error('target changed');
    await assert.rejects(f.export('launch', async () => { throw rejected; }), error => error === rejected);
    assert.deepEqual(await fs.readdir(f.folder), []);
    assert.deepEqual(f.messages, []);
});

test('preflight is repeated after staging and a late rejection cleans the temporary file', async t => {
    const f = await fixture(t, '{"configurations":[]}');
    const rejected = new Error('project changed after staging');
    let staged = false;
    f.hooks.afterWrite = () => { staged = true; };
    await assert.rejects(f.export('launch', async () => { if (staged) throw rejected; }), error => error === rejected);
    assert.equal(await fs.readFile(f.launch, 'utf8'), '{"configurations":[]}');
    assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
});

for (const change of ['trust', 'profile', 'target']) {
    test(`a ${change} change during the final launch.json read prevents publication`, async t => {
        const initial = '{"configurations":[]}';
        const f = await fixture(t, initial);
        let staged = false;
        let changed = false;
        f.hooks.afterWrite = () => { staged = true; };
        f.hooks.afterRead = () => {
            if (!staged) return;
            changed = true;
            if (change === 'trust') f.workspace.isTrusted = false;
            if (change === 'profile') f.configurations[0].device = 'ChangedDevice';
        };
        const invalidTarget = new Error('target changed during final read');
        const invocation = f.export('launch', async () => {}, () => {
            if (change === 'target' && changed) throw invalidTarget;
        });
        if (change === 'target') await assert.rejects(invocation, error => error === invalidTarget);
        else {
            await invocation;
            assert.equal(f.messages.at(-1), change === 'trust' ? 'editTrust' : 'debugProfileChanged');
        }
        assert(changed, 'the mutation happened during the final asynchronous destination read');
        assert.equal(await fs.readFile(f.launch, 'utf8'), initial);
        assert.deepEqual(await fs.readdir(f.directory), ['launch.json']);
    });
}

test('trust revoked by preflight prevents directory and file creation', async t => {
    const f = await fixture(t);
    await f.export('launch', async () => { f.workspace.isTrusted = false; });
    assert.equal(f.messages.at(-1), 'editTrust');
    assert.deepEqual(await fs.readdir(f.folder), []);
});

test('a saved profile changed during preflight cannot publish an obsolete configuration', async t => {
    const f = await fixture(t);
    await f.export('launch', async () => {
        f.saved.set(f.key('launch'), {
            kind: 'probe', profile: {
                artifact: 'target',
                configuration: { ...f.configurations[0], device: 'DifferentDevice' }
            }
        });
    });
    assert.equal(f.messages.at(-1), 'debugProfileChanged');
    assert.deepEqual(await fs.readdir(f.folder), []);
});

test('a selected existing configuration changed during preflight is rejected without editing the source', async t => {
    const f = await fixture(t);
    const configuration = { ...f.configurations[1], cwd: '${workspaceFolder}', executable: '${workspaceFolder}/a.elf' };
    f.workspace.getConfiguration = () => ({ inspect: () => ({ workspaceFolderValue: [configuration] }) });
    f.saved.set(f.key('attach'), { kind: 'launch', scope: 'folder', name: configuration.name });
    await f.export('attach', async () => { configuration.executable = '${workspaceFolder}/b.elf'; });
    assert.equal(f.messages.at(-1), 'debugProfileChanged');
    assert.deepEqual(await fs.readdir(f.folder), []);
    assert.equal(configuration.executable, '${workspaceFolder}/b.elf');
});

test('staging failures preserve the original document and unrelated files', async t => {
    const initial = '{"configurations":[]}';
    const f = await fixture(t, initial);
    await fs.writeFile(path.join(f.directory, 'settings.json'), '{}');
    const rejected = new Error('temporary write failed');
    f.hooks.afterWrite = () => { throw rejected; };
    await assert.rejects(f.export(), error => error === rejected);
    assert.equal(await fs.readFile(f.launch, 'utf8'), initial);
    assert.deepEqual((await fs.readdir(f.directory)).sort(), ['launch.json', 'settings.json']);
});

test('a directory creation failure never removes unrelated files or publishes launch.json', async t => {
    const f = await fixture(t);
    const rejected = new Error('directory failed');
    f.hooks.afterDirectory = async () => {
        await fs.writeFile(path.join(f.directory, 'settings.json'), '{}');
        throw rejected;
    };
    await assert.rejects(f.export(), error => error === rejected);
    assert.deepEqual(await fs.readdir(f.directory), ['settings.json']);
});

for (const reason of ['untrusted', 'no folder', 'remote folder', 'missing profile', 'unavailable profile']) {
    test(`export refuses ${reason} before creating files`, async t => {
        const f = await fixture(t);
        if (reason === 'untrusted') f.workspace.isTrusted = false;
        if (reason === 'no folder') f.workspace.getWorkspaceFolder = () => undefined;
        if (reason === 'remote folder') f.workspace.getWorkspaceFolder = () => ({ uri: { ...uri(f.folder), scheme: 'vscode-remote' } });
        if (reason === 'missing profile') f.saved.delete(f.key('launch'));
        if (reason === 'unavailable profile') f.saved.set(f.key('launch'), { kind: 'launch', scope: 'folder', name: 'Gone' });
        await f.export();
        assert.deepEqual(await fs.readdir(f.folder), []);
        assert.equal(f.inputs.length, 0);
        assert(f.messages.length > 0);
    });
}
