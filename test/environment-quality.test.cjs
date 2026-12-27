const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const test = require('node:test');
const { createDebugConfiguration, pyOcdExecutableForPython } = require('../out/src/debugConfig');

function loadWithHost(modulePath, overrides, environment = process) {
    const filename = require.resolve(modulePath);
    const localRequire = createRequire(filename);
    const load = name => Object.hasOwn(overrides, name) ? overrides[name] : localRequire(name);
    const module = { exports: {} };
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', 'exports', 'process'], { filename })(
        load, module, module.exports, environment
    );
    return module.exports;
}

function minimalPeImage() {
    // A tiny but structurally valid PE header: MZ, e_lfanew at 0x3c, and the PE signature.
    const image = Buffer.alloc(0x60);
    image.write('MZ', 0, 'latin1');
    image.writeUInt32LE(0x40, 0x3c);
    image.write('PE\0\0', 0x40, 'latin1');
    return image;
}

function temporaryTools(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-environment-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return {
        directory,
        file(name, contents = process.platform === 'win32' ? minimalPeImage() : 'simulated native executable') {
            const filename = path.join(directory, name);
            fs.mkdirSync(path.dirname(filename), { recursive: true });
            fs.writeFileSync(filename, contents);
            return filename;
        }
    };
}

function debugHost(options = {}) {
    const directory = path.join(os.tmpdir(), 'keil-debug-connection');
    const file = fsPath => ({ scheme: 'file', fsPath });
    const target = { name: 'Debug', device: 'STM32F103C8', executable: path.join(directory, 'Board.axf') };
    const project = { path: path.join(directory, 'Board.uvprojx') };
    const folder = { name: 'Board', index: 0, uri: file(directory) };
    const saved = new Map();
    const starts = [];
    const warnings = [];
    const inputs = [];
    const picks = [];
    const available = new Set([target.executable, ...(options.available ?? [])]);
    const entries = options.entries ?? [];
    const vscode = {
        Uri: { file, joinPath: (root, ...parts) => file(path.join(root.fsPath, ...parts)) },
        FileType: { File: 1 },
        extensions: { getExtension: id => id === 'marus25.cortex-debug' ? {} : undefined },
        workspace: {
            getWorkspaceFolder: () => folder,
            getConfiguration: () => ({ get: (_key, fallback) => fallback, inspect: () => ({ workspaceValue: entries }) }),
            fs: { stat: async uri => {
                if (!available.has(uri.fsPath)) throw Object.assign(new Error('Missing'), { code: 'ENOENT' });
                return { type: 1 };
            } }
        },
        debug: { startDebugging: async (_, configuration) => { starts.push(configuration); return true; } },
        window: {
            showQuickPick: async (items, context) => {
                picks.push({ items, context });
                if (context.placeHolder === 'pickDebug' && options.pickDebug) {
                    return options.pickDebug(items, context);
                }
                if (context.title?.startsWith('debugConfirm:') && options.confirmDebug) {
                    return options.confirmDebug(items, context);
                }
                if (context.placeHolder === 'pickDebug') {
                    return items.find(item => options.existing ? item.action === 'select' : item.action === 'new');
                }
                if (context.placeHolder === 'selectArtifact') return items[0];
                if (context.placeHolder === 'pickProbe') return items.find(item => item.server === 'pyocd');
                if (context.placeHolder === 'debugConnectionChoice') {
                    return options.cancelReuse ? undefined : items.find(item => item.reuse === (options.reuse !== false));
                }
                if (context.title === 'debugConfirm') return items.find(item => item.label === 'debug');
                if (context.title === 'debugConfirm:Debug') {
                    return items.find(item => item.label === 'debug' || item.label === 'attach');
                }
                throw new Error(`Unexpected quick pick: ${JSON.stringify(context)}`);
            },
            showInputBox: async context => {
                inputs.push(context);
                return options.targetId ?? context.value;
            },
            showWarningMessage: async (message, ...actions) => {
                warnings.push(message);
                return options.warningMessage?.(message, ...actions);
            }
        }
    };
    const projectCommands = loadWithHost('../out/src/projectCommands', { vscode });
    const debugExport = loadWithHost('../out/src/debugExport', { vscode });
    const flashCommands = loadWithHost('../out/src/flashCommands', { vscode });
    const flashConfiguration = loadWithHost('../out/src/flashConfiguration', { vscode });
    const debug = loadWithHost('../out/src/cortexDebug', {
        vscode, './projectCommands': projectCommands, './debugExport': debugExport,
        './flashCommands': flashCommands, './flashConfiguration': flashConfiguration
    });
    const state = { get: key => saved.get(key), update: async (key, value) => saved.set(key, value) };
    const t = (key, value) => value === undefined ? key : `${key}:${value}`;
    const args = [project, target, 'launch', state, t];
    return { debug, args, target, saved, starts, warnings, inputs, picks, available };
}

test('generated pyOCD profiles pin an explicit board using the field the adapter consumes', () => {
    const configuration = createDebugConfiguration({
        server: 'pyocd', targetName: 'Debug', cwd: 'D:/Board', executable: 'D:/Board/Board.axf',
        targetId: 'stm32f103c8', probe: '0483ABC123', python: 'D:/Python/python.exe', request: 'attach'
    });
    assert.deepEqual(configuration, {
        name: 'Keil Utilities: Debug', type: 'cortex-debug', request: 'attach',
        cwd: 'D:/Board', executable: 'D:/Board/Board.axf', servertype: 'pyocd',
        targetId: 'stm32f103c8', boardId: '0483ABC123',
        serverpath: 'D:\\Python\\Scripts\\pyocd.exe', loadFiles: []
    });
    const automatic = createDebugConfiguration({
        server: 'pyocd', targetName: 'Debug', cwd: 'D:/Board', executable: 'D:/Board/Board.axf',
        targetId: 'stm32f103c8'
    });
    assert.equal(Object.hasOwn(automatic, 'boardId'), false, 'automatic selection must not pin a discovered or generic probe');
    assert.equal(Object.hasOwn(automatic, 'serverpath'), false, 'no Python setting preserves Cortex-Debug tool resolution');
});

test('Python linkage follows native and virtual-environment console script locations', () => {
    assert.equal(pyOcdExecutableForPython('C:\\Python312\\python.exe'), 'C:\\Python312\\Scripts\\pyocd.exe');
    assert.equal(pyOcdExecutableForPython('C:\\Board\\.venv\\Scripts\\python.exe'), 'C:\\Board\\.venv\\Scripts\\pyocd.exe');
    assert.equal(pyOcdExecutableForPython('/opt/venv/bin/python3'), '/opt/venv/bin/pyocd');
    assert.equal(pyOcdExecutableForPython('python'), undefined);
    assert.equal(pyOcdExecutableForPython('./python'), undefined);
    assert.throws(() => createDebugConfiguration({
        server: 'pyocd', targetName: 'Debug', cwd: '/Board', executable: '/Board/Board.axf',
        targetId: 'stm32f103c8', python: 'python'
    }), /absolute/i);
});

function chipHandlerFixture(options = {}) {
    const calls = [];
    const vscode = {
        ProgressLocation: { Notification: 1 },
        workspace: {
            isTrusted: options.trusted ?? true,
            getConfiguration: () => ({ get: () => '' })
        },
        window: {
            withProgress: async (_options, action) => action(),
            showInformationMessage: async () => undefined,
            showWarningMessage: async () => undefined,
            showErrorMessage: async () => undefined
        }
    };
    let releaseDetection;
    let started;
    const detectionStarted = new Promise(resolve => { started = resolve; });
    const handlersModule = loadWithHost('../out/src/handlers/envHandlers', {
        vscode,
        '../chipDetect': {
            detectChip: async input => {
                calls.push(input);
                started();
                if (options.hold && calls.length === 1) {
                    await new Promise(resolve => { releaseDetection = resolve; });
                }
                return { family: 'STM32' };
            }
        }
    });
    let leased = false;
    let blocked = !!options.blocked;
    const host = {
        t: key => key,
        extensionRoot: 'D:/extension',
        flashProfile: () => ({ backend: 'openocd', adapter: 'stlink' }),
        selectedTarget: () => ({ projectPath: 'D:/board/Board.uvprojx', device: 'STM32F103' }),
        tryBeginChipDetection: () => {
            if (!vscode.workspace.isTrusted || blocked || leased) return undefined;
            leased = true;
            return () => { leased = false; };
        },
        patchChipState: () => {},
        logError: () => {},
        autoDetectFlashTools: async () => {}
    };
    return {
        handlers: handlersModule.createEnvironmentHandlers(host),
        calls,
        detectionStarted,
        release: () => releaseDetection?.(),
        setTrusted: value => { vscode.workspace.isTrusted = value; },
        setBlocked: value => { blocked = value; }
    };
}

test('chip identification requires workspace trust and an available probe reservation', async () => {
    const fixture = chipHandlerFixture({ trusted: false });
    assert.equal(await fixture.handlers.detectChip(), false);
    assert.equal(await fixture.handlers.detectAnyChip(), false);
    assert.equal(fixture.calls.length, 0, 'an untrusted workspace cannot start OpenOCD');

    fixture.setTrusted(true);
    fixture.setBlocked(true);
    assert.equal(await fixture.handlers.detectChip(), false);
    assert.equal(await fixture.handlers.detectAnyChip(), false);
    assert.equal(fixture.calls.length, 0, 'an occupied probe cannot start a second OpenOCD session');
});

test('chip identification serializes detect-any and selected-device probes', async () => {
    const fixture = chipHandlerFixture({ hold: true });
    const first = fixture.handlers.detectAnyChip();
    try {
        await fixture.detectionStarted;
        assert.equal(await fixture.handlers.detectChip(), false);
        assert.equal(fixture.calls.length, 1, 'the shared probe reservation admits only the first detection');
    } finally {
        fixture.release();
        await first;
    }
    assert.equal(await fixture.handlers.detectChip(), true, 'the probe reservation is released after detection');
    assert.equal(fixture.calls.length, 2);
});

test('new pyOCD binding can reuse Flash target and explicit probe without touching launch settings', async () => {
    const python = path.join(os.tmpdir(), 'configured-python', process.platform === 'win32' ? 'python.exe' : 'python3');
    const serverpath = pyOcdExecutableForPython(python);
    const host = debugHost({ available: [serverpath] });
    await host.debug.configureTargetDebug(...host.args, async () => {}, {
        probe: 'FLASH-EXACT-ID', target: 'stm32f407vg', python
    });
    const [selection] = host.saved.values();
    assert.equal(selection.profile.configuration.boardId, 'FLASH-EXACT-ID');
    assert.equal(selection.profile.configuration.targetId, 'stm32f407vg');
    assert.equal(selection.profile.configuration.serverpath, serverpath);
    assert.equal(host.inputs[0].value, 'stm32f407vg');
    assert.equal(selection.profile.artifact, 'target');
});

test('debug start forwards the Flash connection when it creates the first saved profile', async () => {
    const host = debugHost();
    assert.equal(await host.debug.startTargetDebug(...host.args, async () => {}, false, {
        probe: 'START-EXACT-ID', target: 'stm32f407vg'
    }), 'started');
    assert.equal(host.starts[0].boardId, 'START-EXACT-ID');
    assert.equal(host.starts[0].targetId, 'stm32f407vg');
});

test('cancelling profile selection stops debug startup and ignores a late selection', async () => {
    let resolvePick;
    let choices;
    let onPickerOpened;
    const pickerOpened = new Promise(resolve => { onPickerOpened = resolve; });
    const host = debugHost({
        pickDebug(items) {
            choices = items;
            onPickerOpened();
            return new Promise(resolve => { resolvePick = resolve; });
        }
    });
    const controller = new AbortController();
    const pending = host.debug.startTargetDebug(...host.args, async () => {}, false, undefined, controller.signal);
    await pickerOpened;
    controller.abort();
    assert.equal(await pending, 'cancelled');
    resolvePick(choices.find(item => item.action === 'new'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(host.saved.size, 0);
    assert.deepEqual(host.starts, []);
});

test('cancelling debug confirmation does not save the selected profile or launch it later', async () => {
    let resolveConfirmation;
    let confirmation;
    let onConfirmationOpened;
    const confirmationOpened = new Promise(resolve => { onConfirmationOpened = resolve; });
    const host = debugHost({
        confirmDebug(items) {
            confirmation = items;
            onConfirmationOpened();
            return new Promise(resolve => { resolveConfirmation = resolve; });
        }
    });
    const controller = new AbortController();
    const pending = host.debug.startTargetDebug(...host.args, async () => {}, false, undefined, controller.signal);
    await confirmationOpened;
    controller.abort();
    assert.equal(await pending, 'cancelled');
    resolveConfirmation(confirmation.find(item => item.label === 'debug'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(host.saved.size, 0);
    assert.deepEqual(host.starts, []);
});

test('cancelling missing-artifact recovery does not continue into profile selection', async () => {
    let resolveRecovery;
    let onRecoveryOpened;
    const recoveryOpened = new Promise(resolve => { onRecoveryOpened = resolve; });
    const missing = path.join(os.tmpdir(), 'keil-debug-connection', 'missing.axf');
    const launch = { name: 'External image', type: 'cortex-debug', request: 'launch', executable: missing };
    const host = debugHost({
        existing: true,
        entries: [launch],
        warningMessage() {
            onRecoveryOpened();
            return new Promise(resolve => { resolveRecovery = resolve; });
        }
    });
    await host.debug.configureTargetDebug(...host.args, async () => {});
    const controller = new AbortController();
    const pending = host.debug.startTargetDebug(...host.args, async () => {}, false, undefined, controller.signal);
    await recoveryOpened;
    controller.abort();
    assert.equal(await pending, 'cancelled');
    resolveRecovery('configure');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(host.picks.filter(pick => pick.context.placeHolder === 'pickDebug').length, 1);
    assert.deepEqual(host.starts, []);
});

test('cancelling during debug preflight prevents the debugger from starting', async () => {
    const launch = { name: 'Saved launch', type: 'cortex-debug', request: 'launch' };
    const host = debugHost({ existing: true, entries: [launch] });
    await host.debug.configureTargetDebug(...host.args, async () => {});
    const controller = new AbortController();
    assert.equal(await host.debug.startTargetDebug(...host.args, async () => controller.abort(),
        false, undefined, controller.signal), 'cancelled');
    assert.deepEqual(host.starts, []);
});

test('separate pyOCD binding keeps its own target and automatic probe while retaining configured Python', async () => {
    const python = path.join(os.tmpdir(), 'configured-python', process.platform === 'win32' ? 'python.exe' : 'python3');
    const host = debugHost({ reuse: false, targetId: 'nrf52840', available: [pyOcdExecutableForPython(python)] });
    await host.debug.configureTargetDebug(...host.args, async () => {}, {
        probe: 'FLASH-EXACT-ID', target: 'stm32f407vg', python
    });
    const [selection] = host.saved.values();
    assert.equal(selection.profile.configuration.targetId, 'nrf52840');
    assert.equal(Object.hasOwn(selection.profile.configuration, 'boardId'), false);
    assert.equal(host.inputs[0].value, host.target.device);
});

test('reusing automatic Flash selection never pins an observed or generic board', async () => {
    const host = debugHost();
    await host.debug.configureTargetDebug(...host.args, async () => {}, { target: 'stm32f407vg' });
    const [selection] = host.saved.values();
    assert.equal(selection.profile.configuration.targetId, 'stm32f407vg');
    assert.equal(Object.hasOwn(selection.profile.configuration, 'boardId'), false);
    const cancelled = debugHost({ cancelReuse: true });
    await cancelled.debug.configureTargetDebug(...cancelled.args, async () => {}, { probe: 'EXACT-ID' });
    assert.equal(cancelled.saved.size, 0);
});

test('missing configured Python console executable prevents saving a broken profile without fallback', async () => {
    const python = path.join(os.tmpdir(), 'missing-python', process.platform === 'win32' ? 'python.exe' : 'python3');
    const host = debugHost();
    await host.debug.configureTargetDebug(...host.args, async () => {}, {
        probe: 'FLASH-EXACT-ID', target: 'stm32f407vg', python
    });
    assert.equal(host.saved.size, 0);
    assert.deepEqual(host.starts, []);
    assert.equal(host.warnings.length, 1);
    assert.equal(host.warnings[0], `debugPyOcdExecutableMissing:${pyOcdExecutableForPython(python)}`);
});

test('new Flash context cannot override independent existing launch and attach selections', async () => {
    const launch = { name: 'Own launch', type: 'cortex-debug', request: 'launch',
        servertype: 'pyocd', targetId: 'nrf52840', boardId: 'LAUNCH-ID' };
    const attach = { name: 'Own attach', type: 'cortex-debug', request: 'attach',
        servertype: 'pyocd', targetId: 'rp2040', boardId: 'ATTACH-ID', loadFiles: [] };
    const originals = structuredClone([launch, attach]);
    const host = debugHost({ existing: true, entries: [launch, attach] });
    const context = { probe: 'FLASH-ID', target: 'stm32f407vg', python: '/missing/python3' };
    for (const request of ['launch', 'attach']) {
        const args = [...host.args];
        args[2] = request;
        await host.debug.configureTargetDebug(...args, async () => {}, context);
        assert.equal(await host.debug.startTargetDebug(...args, async () => {}, false, context), 'started');
    }
    assert.deepEqual(host.starts.map(configuration => [configuration.request, configuration.boardId, configuration.targetId]), [
        ['launch', 'LAUNCH-ID', 'nrf52840'], ['attach', 'ATTACH-ID', 'rp2040']
    ]);
    assert.equal(host.saved.size, 2);
    assert.deepEqual([launch, attach], originals);
    assert.equal(host.picks.some(pick => pick.context.placeHolder === 'debugConnectionChoice'), false);
});

function diagnosticHost(outcome, environment) {
    const calls = [];
    const childProcess = {
        execFile(executable, args, options, callback) {
            calls.push({ executable, args, options });
            const result = outcome(executable, args);
            queueMicrotask(() => callback(result.error ?? null, result.stdout ?? '', result.stderr ?? ''));
            return {};
        }
    };
    return { calls, ...loadWithHost('../out/src/environmentDiagnostics', { child_process: childProcess }, environment) };
}

function metadataReply(version = '0.36.0') {
    return JSON.stringify({
        status: 'ready', version, detail: 'Installed pyOCD package metadata found; module import was not tested.'
    });
}

const metadataCall = args => args.includes('-c');

test('diagnostics return resolved paths and bounded version checks without touching devices', async t => {
    const tools = temporaryTools(t);
    const uv4 = tools.file('UV4.exe');
    const compiler = tools.file('armclang.exe');
    const python = tools.file('python.exe');
    const openocd = tools.file('openocd.exe');
    const host = diagnosticHost((executable, args) => ({
        stdout: executable === compiler ? 'Arm Compiler for Embedded 6.22\n'
            : executable === openocd ? 'Open On-Chip Debugger 0.12.0\n'
                : metadataCall(args) ? metadataReply() : 'Python 3.12.6\n'
    }));
    const result = await host.diagnoseEnvironment({
        uv4, compiler, python, sources: { uv4: 'Registry', compiler: 'TOOLS.INI', python: 'Setting' },
        debuggerTools: [{ id: 'openocd', label: 'OpenOCD', kind: 'openocd', path: openocd, source: 'Cortex-Debug' }]
    });
    assert.deepEqual(result.map(entry => [entry.id, entry.status, entry.path]), [
        ['uv4', 'ready', uv4], ['compiler', 'ready', compiler], ['python', 'ready', python],
        ['pyocd', 'ready', python], ['openocd', 'ready', openocd]
    ]);
    assert.equal(result[0].source, 'Registry');
    assert.equal(result[1].source, 'TOOLS.INI');
    assert.equal(result[2].version, 'Python 3.12.6');
    assert.equal(result[3].version, '0.36.0');
    assert.match(result[3].detail, /metadata.*import was not tested/i);
    assert.equal(host.calls.some(call => call.executable === uv4), false, 'uVision presence must not open its GUI');
    const [versionCheck, packageCheck] = host.calls.filter(call => call.executable === python);
    assert.deepEqual(versionCheck.args, ['-I', '-S', '--version']);
    assert.deepEqual(packageCheck.args.slice(0, 3), ['-I', '-S', '-c']);
    assert.equal(packageCheck.args.length, 5, 'metadata paths are data, not interpolated code or shell arguments');
    assert(JSON.parse(packageCheck.args[4]).roots.includes(process.cwd()));
    assert.equal(JSON.parse(packageCheck.args[4]).executable, python);
    for (const call of host.calls) {
        assert.equal(call.options.shell, false);
        assert.equal(call.options.windowsHide, true);
        assert(call.options.timeout > 0 && call.options.timeout <= 5000);
        assert(call.options.maxBuffer > 0 && call.options.maxBuffer <= 65536);
        assert.equal(call.args.some(argument => ['list', 'json', '--probes', 'gdbserver'].includes(argument)), false);
    }
});

test('PATH lookup unquotes quoted entries before checking the executable', { skip: process.platform !== 'win32' }, async t => {
    const tools = temporaryTools(t);
    const uv4 = tools.file('UV4.exe');
    const environment = {
        platform: 'win32',
        cwd: () => process.cwd(),
        env: { ...process.env, PATH: `"${tools.directory}"` }
    };
    const host = diagnosticHost(() => ({ stdout: '' }), environment);
    const result = await host.diagnoseEnvironment({ uv4: 'uv4' });
    const found = result.find(entry => entry.id === 'uv4');
    assert.equal(found.status, 'ready');
    assert.equal(found.path.toLowerCase(), uv4.toLowerCase());
});

test('tools that are not launched must still resolve to a real Windows executable', { skip: process.platform !== 'win32' }, async t => {
    const tools = temporaryTools(t);
    const uv4 = tools.file('UV4.exe', 'not a portable executable, only a renamed text file');
    const jlink = tools.file('JLink.exe', 'still not an executable');
    const host = diagnosticHost(() => ({ stdout: '' }));
    const result = await host.diagnoseEnvironment({
        uv4, flashTools: [{ id: 'jlink', label: 'J-Link', kind: 'jlink', path: jlink, source: 'Setting' }]
    });
    assert.equal(result.find(entry => entry.id === 'uv4').status, 'error');
    assert.match(result.find(entry => entry.id === 'uv4').detail, /Windows executable/i);
    assert.equal(result.find(entry => entry.id === 'jlink-flash' || entry.kind === 'jlink').status, 'error');
    assert.equal(host.calls.filter(call => [uv4, jlink].includes(call.executable)).length, 0,
        'unversioned tools must still never be launched');
});

test('diagnostics distinguish missing tools and packages from unsupported or untrusted paths', async t => {
    const tools = temporaryTools(t);
    const python = tools.file('python.exe');
    const host = diagnosticHost((_, args) => metadataCall(args)
        ? { stdout: JSON.stringify({ status: 'missing', detail: 'No pyocd package metadata was found.' }) }
        : { stdout: 'Python 3.12.6' });
    const result = await host.diagnoseEnvironment({
        uv4: path.join(tools.directory, 'missing', 'UV4.exe'),
        compiler: tools.file('compiler.cmd'),
        python,
        debuggerTools: [{ id: 'gdb', label: 'GDB', kind: 'gdb', path: '${config:toolchain}/gdb' }]
    });
    assert.deepEqual(result.map(entry => [entry.id, entry.status]), [
        ['uv4', 'missing'], ['compiler', 'unchecked'], ['python', 'ready'], ['pyocd', 'missing'], ['gdb', 'unchecked']
    ]);
    assert.match(result[3].detail, /pyocd/i);
    assert.equal(host.calls.length, 2, 'neither a script nor an unresolved setting may be executed');
});

test('diagnostics do not execute workspace-local tools or an arbitrary executable labelled as Python', async t => {
    const tools = temporaryTools(t);
    const python = tools.file('workspace/python.exe');
    const arbitrary = tools.file('arbitrary.exe');
    const host = diagnosticHost(() => assert.fail('untrusted executable was invoked'));
    const result = await host.diagnoseEnvironment({
        python, workspaceRoots: [path.dirname(python)],
        debuggerTools: [{ id: 'gdb', label: 'GDB', kind: 'gdb', path: arbitrary }]
    });
    assert.equal(result.find(entry => entry.id === 'python').status, 'unchecked');
    assert.equal(result.find(entry => entry.id === 'pyocd').status, 'unchecked');
    assert.equal(result.find(entry => entry.id === 'gdb').status, 'unchecked');
    assert.deepEqual(host.calls, []);
});

test('diagnostics do not launch Windows Store application aliases', { skip: process.platform !== 'win32' }, async t => {
    const tools = temporaryTools(t);
    const python = tools.file(path.join('Microsoft', 'WindowsApps', 'python.exe'));
    const host = diagnosticHost(() => assert.fail('application alias was launched'));
    const result = await host.diagnoseEnvironment({ python });
    assert.equal(result.find(entry => entry.id === 'python').status, 'unchecked');
    assert.deepEqual(host.calls, []);
});

test('diagnostics preserve a virtual-environment Python path after resolving its safety', async t => {
    const tools = temporaryTools(t);
    const base = tools.file('base/python.exe');
    let python = path.join(tools.directory, 'venv', 'python.exe');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    try {
        fs.symlinkSync(base, python, 'file');
    } catch (error) {
        if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
        // A directory junction also resolves to the base interpreter, without file symlink privileges.
        const scripts = path.join(path.dirname(python), 'Scripts');
        fs.symlinkSync(path.dirname(base), scripts, 'junction');
        python = path.join(scripts, 'python.exe');
        t.diagnostic('Using a Windows directory junction for the interpreter alias.');
    }
    assert.notEqual(python, base);
    assert.equal(fs.realpathSync(python), fs.realpathSync(base));
    const host = diagnosticHost((_, args) => ({ stdout: metadataCall(args) ? metadataReply() : 'Python 3.12.6' }));
    const result = await host.diagnoseEnvironment({ python });
    assert.equal(result.find(entry => entry.id === 'python').path, python);
    assert.equal(host.calls.length, 2, 'the version and package checks ran');
    assert(host.calls.every(call => call.executable === python), 'running the base interpreter would bypass the venv');
});

test('default Python lookup skips relative PATH entries and workspace-local interpreters', async t => {
    const tools = temporaryTools(t);
    const binary = process.platform === 'win32' ? 'python.exe' : 'python3';
    const workspace = tools.file(path.join('workspace', binary));
    const trusted = tools.file(path.join('system', binary));
    const environment = {
        platform: process.platform,
        env: { ...process.env, PATH: ['.', path.dirname(workspace), path.dirname(trusted)].join(path.delimiter) },
        cwd: () => path.dirname(workspace)
    };
    const host = diagnosticHost((_, args) => ({ stdout: metadataCall(args) ? metadataReply() : 'Python 3.12.6' }), environment);
    const result = await host.diagnoseEnvironment({});
    const python = result.find(entry => entry.id === 'python');
    assert.equal(python.status, 'ready');
    assert.equal(python.path, trusted);
    assert.equal(python.source, 'PATH');
    assert(host.calls.every(call => call.executable === trusted));
});

test('a pyOCD console executable is not launched by tool diagnostics', async t => {
    const tools = temporaryTools(t);
    const consoleExecutable = tools.file('pyocd.exe');
    const host = diagnosticHost(() => assert.fail('pyOCD console executable was launched'));
    const result = await host.diagnoseEnvironment({
        python: tools.file('unsupported.exe'),
        debuggerTools: [{ id: 'pyocd-console', label: 'pyOCD console', kind: 'pyocd', path: consoleExecutable }]
    });
    assert.equal(result.find(entry => entry.id === 'pyocd-console').status, 'ready');
    assert.deepEqual(host.calls, []);
});

async function realMetadataInvocation(t, workspace) {
    const host = diagnosticHost((_, args) => ({ stdout: metadataCall(args) ? metadataReply() : 'Python 3.12.6' }));
    await host.diagnoseEnvironment({ workspaceRoots: [workspace] });
    const invocation = host.calls.find(call => metadataCall(call.args));
    if (!invocation) {
        t.skip('No safe Python interpreter was found on PATH for the metadata regression.');
        return;
    }
    return invocation;
}

function pythonMetadataFixture(tools) {
    const base = path.join(tools.directory, 'base');
    const userSite = path.join(tools.directory, 'user-site');
    const workspace = path.join(tools.directory, 'workspace');
    const marker = path.join(tools.directory, 'unexpected-python-execution');
    const writeMarker = `open(${JSON.stringify(marker)}, "w").write("unexpected execution")\n`;
    const metadata = version => `Metadata-Version: 2.1\nName: pyocd\nVersion: ${version}\n\n`;
    for (const root of ['base/site-packages', 'user-site', 'workspace']) {
        tools.file(`${root}/pyocd/__init__.py`, writeMarker);
        tools.file(`${root}/pyocd/__main__.py`, writeMarker);
        tools.file(`${root}/sitecustomize.py`, writeMarker);
        tools.file(`${root}/workspace-editable.pth`, `import sys; ${writeMarker}`);
    }
    tools.file('base/site-packages/pyocd-2.0.0.dist-info/METADATA', metadata('2.0.0'));
    tools.file('user-site/pyocd-0.36.0.dist-info/METADATA', metadata('0.36.0'));
    tools.file('workspace/pyocd-9.9.9.dist-info/METADATA', metadata('9.9.9'));
    return { base, userSite, workspace, marker, metadata };
}

function runMetadataFixture(invocation, tools, fixture, executable) {
    const bootstrap = [
        'import sys, os, site',
        'program, payload, base, user_site, workspace = sys.argv[1:]',
        'sys.prefix = sys.base_prefix = base',
        'sys.exec_prefix = sys.base_exec_prefix = base',
        'site.getusersitepackages = lambda: user_site',
        'site.getsitepackages = lambda prefixes: [os.path.join(p, "site-packages") for p in prefixes] + [workspace]',
        'sys.argv = ["-c", payload]',
        'exec(program)'
    ].join('\n');
    const payload = { ...JSON.parse(invocation.args[4]), executable };
    const output = execFileSync(invocation.executable, [
        '-I', '-S', '-c', bootstrap, invocation.args[3], JSON.stringify(payload),
        fixture.base, fixture.userSite, fixture.workspace
    ], {
        // The fixture is fast; the wide limit only keeps a busy parallel test run from
        // misreporting Python startup as a metadata inspection hang.
        encoding: 'utf8', timeout: 30000, maxBuffer: 16384, windowsHide: true, cwd: tools.directory,
        env: { ...process.env, PYTHONPATH: fixture.workspace, PYTHONUSERBASE: fixture.workspace }
    });
    return JSON.parse(output);
}

test('metadata inspection preserves user-site metadata without executing editable hooks or pyOCD code', async t => {
    const tools = temporaryTools(t);
    const fixture = pythonMetadataFixture(tools);
    const invocation = await realMetadataInvocation(t, fixture.workspace);
    if (!invocation) return;
    const result = runMetadataFixture(invocation, tools, fixture, path.join(fixture.base, 'bin', 'python'));
    assert.equal(result.status, 'ready');
    assert.equal(result.version, '0.36.0');
    assert.match(result.detail, /metadata.*import was not tested/i);
    assert.equal(fs.existsSync(fixture.marker), false, '.pth, customizers and pyOCD package bodies must never execute');
});

test('metadata inspection reads pyvenv.cfg as data and respects isolated versus system-enabled venvs', async t => {
    const tools = temporaryTools(t);
    const fixture = pythonMetadataFixture(tools);
    const invocation = await realMetadataInvocation(t, fixture.workspace);
    if (!invocation) return;
    const executable = path.join(tools.directory, 'venv', 'bin', 'python');
    const config = tools.file('venv/pyvenv.cfg', `home = ${fixture.base}\ninclude-system-site-packages = false\n`);
    const ownMetadata = tools.file('venv/site-packages/pyocd-1.0.0.dist-info/METADATA', fixture.metadata('1.0.0'));
    assert.equal(runMetadataFixture(invocation, tools, fixture, executable).version, '1.0.0');
    fs.rmSync(path.dirname(ownMetadata), { recursive: true, force: true });
    assert.equal(runMetadataFixture(invocation, tools, fixture, executable).status, 'missing',
        'an isolated venv cannot claim pyOCD installed only in user or base sites');
    fs.writeFileSync(config, `home = ${fixture.base}\ninclude-system-site-packages = true\n`);
    assert.equal(runMetadataFixture(invocation, tools, fixture, executable).version, '0.36.0');
    assert.equal(fs.existsSync(fixture.marker), false);
});

test('diagnostic command failures are data, with finite and clipped error output', async t => {
    const tools = temporaryTools(t);
    const python = tools.file('python.exe');
    const compiler = tools.file('armclang.exe');
    const host = diagnosticHost(executable => executable === compiler
        ? { error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', killed: true }) }
        : { error: Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
            stderr: 'x'.repeat(20000) });
    const result = await host.diagnoseEnvironment({ compiler, python });
    assert.equal(result.find(entry => entry.id === 'compiler').status, 'error');
    assert.match(result.find(entry => entry.id === 'compiler').detail, /time/i);
    assert.equal(result.find(entry => entry.id === 'python').status, 'error');
    assert(result.every(entry => !entry.detail || entry.detail.length <= 512));
    assert.equal(result.find(entry => entry.id === 'pyocd').status, 'unchecked');
    assert.equal(host.calls.length, 2);
});

test('diagnostics reject non-absolute configured flash and pyOCD Python paths even when found on PATH', async t => {
    const tools = temporaryTools(t);
    const suffix = process.platform === 'win32' ? '.exe' : '';
    tools.file(`openocd${suffix}`);
    tools.file(`python${suffix}`);
    const host = diagnosticHost(() => ({ stdout: 'Open On-Chip Debugger 0.12.0\n' }), {
        platform: process.platform,
        cwd: () => process.cwd(),
        env: { ...process.env, PATH: tools.directory }
    });
    const result = await host.diagnoseEnvironment({
        python: 'python',
        requireAbsolutePython: true,
        pythonAbsolutePathDetail: 'Use an absolute Python path.',
        flashTools: [{
            id: 'flash-openocd-server', label: 'OpenOCD', kind: 'openocd',
            path: 'openocd', source: 'Setting',
            requireAbsolute: true,
            absolutePathDetail: 'Use an absolute OpenOCD path.'
        }]
    });
    const pythonEntry = result.find(entry => entry.id === 'python');
    const pyocdEntry = result.find(entry => entry.id === 'pyocd');
    const openocdEntry = result.find(entry => entry.id === 'flash-openocd-server');
    assert.equal(pythonEntry.status, 'error');
    assert.equal(pythonEntry.detail, 'Use an absolute Python path.');
    assert.equal(pyocdEntry.status, 'unchecked');
    assert.equal(pyocdEntry.detail, 'Use an absolute Python path.');
    assert.equal(openocdEntry.status, 'error');
    assert.equal(openocdEntry.detail, 'Use an absolute OpenOCD path.');
    assert.equal(host.calls.length, 0, 'non-absolute configured tools must not be launched via PATH');
});

test('diagnostics still resolve non-absolute PATH fallbacks when requireAbsolute is not set', async t => {
    const tools = temporaryTools(t);
    const openocd = tools.file(process.platform === 'win32' ? 'openocd.exe' : 'openocd');
    const host = diagnosticHost(() => ({ stdout: 'Open On-Chip Debugger 0.12.0\n' }), {
        platform: process.platform,
        cwd: () => process.cwd(),
        env: { ...process.env, PATH: tools.directory }
    });
    const result = await host.diagnoseEnvironment({
        flashTools: [{
            id: 'flash-openocd-server', label: 'OpenOCD', kind: 'openocd',
            path: 'openocd', source: 'PATH'
        }]
    });
    const openocdEntry = result.find(entry => entry.id === 'flash-openocd-server');
    assert.equal(openocdEntry.status, 'ready');
    assert.equal(openocdEntry.path.toLowerCase(), openocd.toLowerCase());
});

test('diagnostics reject drive-relative rooted Windows paths when requireAbsolute is set', { skip: process.platform !== 'win32' }, async () => {
    const host = diagnosticHost(() => ({ stdout: '' }), {
        platform: 'win32',
        cwd: () => 'C:\\work',
        env: { PATH: '' }
    });
    const result = await host.diagnoseEnvironment({
        python: '\\tools\\python.exe',
        requireAbsolutePython: true,
        pythonAbsolutePathDetail: 'Use a drive-qualified path.',
        flashTools: [{
            id: 'flash-openocd-server', label: 'OpenOCD', kind: 'openocd',
            path: '/tools/openocd.exe', source: 'Setting',
            requireAbsolute: true,
            absolutePathDetail: 'Use a drive-qualified OpenOCD path.'
        }]
    });
    assert.equal(result.find(entry => entry.id === 'python').status, 'error');
    assert.equal(result.find(entry => entry.id === 'flash-openocd-server').status, 'error');
    assert.equal(host.calls.length, 0);
});
