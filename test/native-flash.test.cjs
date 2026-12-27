const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const {
    NativeFlashError, NativeFlashExecutionError, nativeFlashConfigurationIssue,
    classifyOpenOcdFlashFailure, isNativeProbeSerial, openOcdFlashCompleted, suggestOpenOcdTargetConfig,
    openOcdAdapterCommands, openOcdConfigFiles, openOcdTransport, quoteOpenOcdWord,
    prepareNativeFlash, resolveNativeFlashExecutable, runNativeFlashTool, shouldRetryOpenOcdWithHid
} = require('../out/src/nativeFlash');

const vscode = {
    workspace: { getConfiguration: () => ({ get: () => '' }) },
    window: {
        showQuickPick: async () => assert.fail('Unexpected wizard pick'),
        showInputBox: async () => assert.fail('Unexpected wizard input'),
        showOpenDialog: async () => assert.fail('Unexpected file picker')
    },
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) }
};
const originalLoad = Module._load;
let nativeFlashToolReason, selectNativeFlashProfile;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    ({ nativeFlashToolReason, selectNativeFlashProfile } = require('../out/src/flashConfiguration'));
} finally {
    Module._load = originalLoad;
}

function armElf() {
    const bytes = Buffer.alloc(260);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    bytes.writeUInt16LE(2, 16);
    bytes.writeUInt16LE(40, 18);
    bytes.writeUInt32LE(1, 20);
    bytes.writeUInt32LE(52, 28);
    bytes.writeUInt16LE(52, 40);
    bytes.writeUInt16LE(32, 42);
    bytes.writeUInt16LE(1, 44);
    bytes.writeUInt32LE(1, 52);
    bytes.writeUInt32LE(256, 56);
    bytes.writeUInt32LE(0x08000000, 60);
    bytes.writeUInt32LE(0x08000000, 64);
    bytes.writeUInt32LE(4, 68);
    bytes.writeUInt32LE(4, 72);
    bytes.set([1, 2, 3, 4], 256);
    return bytes;
}

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-native-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const tool = path.join(directory, process.platform === 'win32' ? 'flasher.exe' : 'flasher');
    const imagePath = path.join(directory, 'firmware with spaces.axf');
    const config = path.join(directory, 'board with spaces.cfg');
    await fs.writeFile(tool, '', { mode: 0o700 });
    const bytes = armElf();
    await fs.writeFile(imagePath, bytes);
    await fs.writeFile(config, 'source [find target/stm32f4x.cfg]\n');
    return { directory, tool, config, bytes, image: {
        path: imagePath, digest: createHash('sha256').update(bytes).digest('hex')
    } };
}

function setOpenOcdScripts(t, directory) {
    const original = process.env.OPENOCD_SCRIPTS;
    process.env.OPENOCD_SCRIPTS = directory;
    t.after(() => {
        if (original === undefined) delete process.env.OPENOCD_SCRIPTS;
        else process.env.OPENOCD_SCRIPTS = original;
    });
}

async function assertOpenOcdInputPaths(args, flag, expected) {
    const inputs = args.flatMap((arg, index) => arg === flag ? [args[index + 1]] : []);
    const resolvePaths = files => Promise.all(files.map(file => fs.realpath(file)));
    assert.deepEqual(await resolvePaths(inputs), await resolvePaths(expected));
}

function processDouble(t) {
    const child = new EventEmitter();
    child.pid = 24680;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let count = 0;
    let stops = 0;
    let closed = false;
    let resolveStarted;
    const started = new Promise(resolve => { resolveStarted = resolve; });
    child.kill = () => { stops++; return true; };
    child.finish = (code = 0, signal = null) => {
        if (closed) return;
        closed = true;
        child.exitCode = code;
        child.signalCode = signal;
        child.stdout.end();
        child.stderr.end();
        child.emit('close', code, signal);
    };
    t.mock.method(childProcess, 'spawn', (executable, args, options) => {
        count++;
        resolveStarted({ executable, args, options });
        return child;
    });
    t.mock.method(childProcess, 'execFile', (executable, args, options, callback) => {
        assert.equal(path.basename(executable).toLowerCase(), 'taskkill.exe');
        assert.deepEqual(args, ['/pid', '24680', '/t', '/f']);
        assert.equal(options.windowsHide, true);
        stops++;
        queueMicrotask(() => callback(null, '', ''));
        return new EventEmitter();
    });
    t.after(() => child.finish(null, 'SIGKILL'));
    return { child, started, get count() { return count; }, get stops() { return stops; } };
}

const openOcd = { backend: 'openocd', probe: 'ABC01234', adapter: 'cmsis-dap',
    targetConfig: 'target/stm32f4x.cfg', transport: 'swd', speed: 4000 };
const jlink = { backend: 'jlink', probe: '123456789', target: 'STM32F407VG',
    transport: 'swd', speed: 4000 };

test('OpenOCD suggests the family script only for recognizable, unambiguous devices', () => {
    for (const [device, expected] of [
        ['STM32F103C8', 'target/stm32f1x.cfg'],
        ['  stm32f407vgTx  ', 'target/stm32f4x.cfg'],
        ['STM32G431KBTx', 'target/stm32g4x.cfg'],
        ['nRF52840_xxAA', 'target/nrf52.cfg'],
        ['RP2040', 'target/rp2040.cfg'],
        ['STM32F103ZG', undefined], // XL-density F1 needs a different flash bank layout.
        ['STM32H745ZITx', undefined], // H7 needs explicit bank and core setup.
        ['GD32F103C8', undefined],
        ['APM32F103C8', undefined],
        ['Board using STM32F103C8', undefined],
        ['unknown', undefined],
        [undefined, undefined]
    ]) {
        assert.equal(suggestOpenOcdTargetConfig?.(device), expected, device);
    }
});

test('the RP2040 preset is not suggested or accepted for the ST-Link HLA interface', () => {
    const hla = { ...openOcd, adapter: 'stlink', targetConfig: 'target/rp2040.cfg' };
    assert.equal(suggestOpenOcdTargetConfig('RP2040', hla), undefined);
    assert.equal(nativeFlashConfigurationIssue(hla), 'interfaceConfig');
    assert.equal(nativeFlashConfigurationIssue({ ...hla, targetConfig: undefined, configFiles: ['target/rp2040.cfg'] }), 'interfaceConfig');
    assert.equal(suggestOpenOcdTargetConfig('RP2040', openOcd), 'target/rp2040.cfg');
    assert.equal(nativeFlashConfigurationIssue({ ...hla, adapter: 'cmsis-dap' }), undefined);
    assert.equal(suggestOpenOcdTargetConfig('STM32F407VG', hla), 'target/stm32f4x.cfg');
});

test('native serial validation works before a target config is chosen', () => {
    assert.equal(isNativeProbeSerial?.('ABC01234', 'stlink'), true);
    assert.equal(isNativeProbeSerial('ABC01234', 'jlink'), false);
    assert.equal(isNativeProbeSerial('123456789', 'jlink'), true);
    assert.equal(isNativeProbeSerial(' ABC01234', 'cmsis-dap'), false);
    assert.equal(isNativeProbeSerial('ABC*', 'cmsis-dap'), false);
    assert.equal(isNativeProbeSerial(undefined), false);
});

test('OpenOCD distinguishes configuration, USB probe, target attach, verify and flash write failures', () => {
    for (const [log, expected] of [
        ["embedded:startup.tcl:28: Error: Can't find target/stm32f1x.cfg", 'configuration'],
        ['Error: The selected interface does not define an ST-Link adapter.', 'configuration'],
        ['Error: unable to find a matching CMSIS-DAP device', 'probe'],
        ['Error: ST-LINK open failed (serial mismatch)', 'probe'],
        ['Error: libusb_open() failed with LIBUSB_ERROR_ACCESS', 'probe'],
        ['Error: No J-Link device found', 'probe'],
        ['Error: init mode failed (unable to connect to the target)', 'target'],
        ['Warn : target stm32f1x.cpu examination failed', 'target'],
        ['** Unable to reset target **', 'target'],
        ['** Verify Failed **', 'verify'],
        ['Error: checksum mismatch - attempting binary compare', 'verify'],
        ['** Programming Failed **', 'program'],
        ['Error: error writing to flash at address 0x08000000', 'program']
    ]) {
        assert.equal(classifyOpenOcdFlashFailure?.('', log), expected, log);
    }
});

test('OpenOCD reports the earliest specific failure across both streams before generic programming failure', () => {
    assert.equal(classifyOpenOcdFlashFailure?.('** Programming Failed **',
        'Error: init mode failed (unable to connect to the target)'), 'target');
    assert.equal(classifyOpenOcdFlashFailure('** Verify Failed **',
        'Error: unable to find a matching CMSIS-DAP device'), 'probe');
});

test('OpenOCD positive progress, driver messages and unrecognized errors are not classified', () => {
    assert.equal(classifyOpenOcdFlashFailure?.(
        '** Programming Started **\r\n** Programming Finished **\r\n** Verify Started **\r\n** Verified OK **\r\n** Resetting Target **\r\n',
        'Info : CMSIS-DAP: Interface Initialised (SWD)\r\nInfo : [stm32f1x.cpu] Examination succeed\r\nshutdown command invoked\r\n'
    ), undefined);
    assert.equal(classifyOpenOcdFlashFailure?.('', 'Error: unrecognized driver message'), undefined);
});

test('OpenOCD configuration offers the known chip script first and reuses the saved exact connection', async t => {
    const existing = { ...openOcd, adapter: 'stlink', interfaceConfig: 'interface/stlink-dap.cfg',
        transport: 'jtag', speed: 1200, targetConfig: undefined };
    t.mock.method(vscode.window, 'showQuickPick', async (items, options) => {
        if (options.title === 'flashTargetConfig') return items[0];
        assert.equal(options.title, 'flashProbeTitle');
        return items[0];
    });
    const selected = await selectNativeFlashProfile(existing, { device: 'STM32F103C8' }, '.', key => key);
    assert.deepEqual(selected, { ...existing, targetConfig: 'target/stm32f1x.cfg', targetConfigSource: 'installation' });
    assert.equal(existing.targetConfig, undefined);
});

test('OpenOCD ST-Link editing offers automatic probe selection for serial-less clones', async t => {
    const existing = { ...openOcd, adapter: 'stlink', probe: 'ST100ABC' };
    t.mock.method(vscode.window, 'showQuickPick', async (items, options) => {
        switch (options.title) {
            case 'flashProbeTitle': return items.find(item => item.label === 'flashEditConnection');
            case 'flashAdapter': return items.find(item => item.label === 'ST-Link');
            case 'flashSerial': return items.find(item => item.label === 'flashProbeAuto');
            case 'flashTransport': return items[0];
            default: return items[0];
        }
    });
    t.mock.method(vscode.window, 'showInputBox', async options => options.value);
    const selected = await selectNativeFlashProfile(existing, { device: 'STM32F103C8' }, '.', key => key);
    assert.equal(selected.adapter, 'stlink');
    assert.equal(selected.probe, undefined, 'the serial-less clone relies on OpenOCD selecting the only probe');
    assert(selected.targetConfig);
});

test('OpenOCD configuration retains a saved board script list without adding a default target cfg', async t => {
    const existing = { backend: 'openocd', probe: 'BP100100', configFiles: ['board/my-board.cfg', 'board/reset.cfg'] };
    t.mock.method(vscode.window, 'showQuickPick', async (items, options) => {
        assert(['flashTargetConfig', 'flashProbeTitle'].includes(options.title));
        return items[0];
    });
    const selected = await selectNativeFlashProfile(existing, { device: 'STM32F103C8' }, '.', key => key);
    assert.deepEqual(selected, existing);
    assert.deepEqual(openOcdConfigFiles(selected), [
        'interface/cmsis-dap.cfg', 'board/my-board.cfg', 'board/reset.cfg'
    ]);
});

test('OpenOCD configuration keeps a custom interface and timing when editing an explicit target and serial', async t => {
    const existing = { ...openOcd, adapter: 'stlink', interfaceConfig: 'interface/stlink-dap.cfg',
        transport: 'jtag', speed: 1000, targetConfigSource: 'installation', configFiles: ['board/reset.cfg'] };
    const replacement = path.resolve('my board.cfg');
    t.mock.method(vscode.window, 'showQuickPick', async (items, options) => {
        switch (options.title) {
            case 'flashTargetConfig': return items.find(item => item.label === 'flashCustomConfig');
            case 'flashProbeTitle': return items.find(item => item.label === 'flashEditConnection');
            case 'flashAdapter':
            case 'flashTransport': return items[0];
            case 'flashSerial': return items.find(item => item.label === 'flashEnterSerial');
            default: assert.fail(`Unexpected pick: ${options.title}`);
        }
    });
    t.mock.method(vscode.window, 'showInputBox', async options => {
        if (options.title === 'flashSerial') {
            assert.equal(options.validateInput('BAD*'), 'flashInvalidSerial');
            assert.equal(options.validateInput('ST100ABC'), undefined);
            return 'ST100ABC';
        }
        assert.equal(options.title, 'flashSpeed');
        return options.value;
    });
    t.mock.method(vscode.window, 'showOpenDialog', async options => {
        assert.equal(options.title, 'flashTargetConfig');
        return [vscode.Uri.file(replacement)];
    });
    const selected = await selectNativeFlashProfile(existing, { device: 'STM32F103C8' }, '.', key => key);
    const { targetConfigSource: _source, ...custom } = existing;
    assert.deepEqual(selected, { ...custom, targetConfig: replacement, probe: 'ST100ABC' });
});

test('OpenOCD configuration prefers an explicit target cfg to the chip-family suggestion', async t => {
    const existing = { ...openOcd, targetConfig: 'board/custom-stm32.cfg' };
    t.mock.method(vscode.window, 'showQuickPick', async (items, options) => {
        assert(['flashTargetConfig', 'flashProbeTitle'].includes(options.title));
        return items[0];
    });
    const selected = await selectNativeFlashProfile(existing, { device: 'STM32F103C8' }, '.', key => key);
    assert.deepEqual(selected, existing);
});

test('OpenOCD configuration can switch a saved relative cfg to the installation preset of the same name', async t => {
    t.mock.method(vscode.window, 'showQuickPick', async (items, options) => {
        if (options.title === 'flashProbeTitle') return items[0];
        assert.equal(options.title, 'flashTargetConfig');
        const matching = items.filter(item => item.label === 'target/stm32f4x.cfg');
        assert.equal(matching.length, 2, 'the saved cfg and installation preset must both be selectable');
        const installed = matching.find(item => item.description === 'flashInstalledConfig');
        assert(installed, 'the picker should identify the installation copy');
        return installed;
    });
    const selected = await selectNativeFlashProfile(openOcd, { device: 'STM32F407VG' }, '.', key => key);
    assert.deepEqual(selected, { ...openOcd, targetConfigSource: 'installation' });
});

test('OpenOCD validates a manually entered cfg independently of the probe settings', async t => {
    const existing = { backend: 'openocd', transport: 'invalid' };
    t.mock.method(vscode.window, 'showQuickPick', async (items, options) => {
        assert.equal(options.title, 'flashTargetConfig');
        return items.find(item => item.label === 'flashBuiltinConfig');
    });
    t.mock.method(vscode.window, 'showInputBox', async options => {
        assert.equal(options.validateInput('target/a.cfg; init'), 'flashInvalidConfig');
        assert.equal(options.validateInput('board/custom.cfg'), undefined);
        return undefined;
    });
    assert.equal(await selectNativeFlashProfile(existing, { device: 'GD32F103C8' }, '.', key => key), undefined);
    assert.equal(existing.targetConfig, undefined);
});

test('native profiles require an exact usable serial, target configuration and bounded transport speed', () => {
    assert.equal(nativeFlashConfigurationIssue(openOcd), undefined);
    assert.equal(nativeFlashConfigurationIssue(jlink), undefined);
    assert.equal(nativeFlashConfigurationIssue({ ...openOcd, adapter: 'stlink', probe: undefined }), undefined,
        'OpenOCD may select the only connected ST-Link when a clone exposes no serial');
    assert.equal(nativeFlashConfigurationIssue({ ...openOcd, adapter: 'cmsis-dap', probe: undefined }), 'probe');
    const invalid = [
        [{ ...openOcd, probe: undefined }, 'probe'],
        [{ ...openOcd, probe: '*' }, 'probe'],
        [{ ...openOcd, probe: '123; shutdown' }, 'probe'],
        [{ ...openOcd, probe: '[exec x]' }, 'probe'],
        [{ ...jlink, probe: 'USB' }, 'probe'],
        [{ ...jlink, probe: '0' }, 'probe'],
        [{ ...jlink, probe: '4294967296' }, 'probe'],
        [{ ...jlink, target: 'STM32F4\nexit' }, 'target'],
        [{ ...jlink, target: 'STM32F4\n' }, 'target'],
        [{ ...jlink, target: 1234 }, 'target'],
        [{ ...jlink, target: '' }, 'target'],
        [{ ...openOcd, targetConfig: undefined }, 'targetConfig'],
        [{ ...openOcd, targetConfig: 'target/a.cfg; init' }, 'targetConfig'],
        [{ ...openOcd, targetConfig: 'target/[exec x].cfg' }, 'targetConfig'],
        [{ ...openOcd, targetConfig: '-f' }, 'targetConfig'],
        [{ ...openOcd, interfaceConfig: 1234 }, 'interfaceConfig'],
        [{ ...openOcd, configFiles: ['target/good.cfg', '-c init'] }, 'configFiles'],
        [{ ...openOcd, configFiles: 'target/good.cfg' }, 'configFiles'],
        [{ ...openOcd, transport: 'auto' }, 'transport'],
        [{ ...openOcd, speed: 0 }, 'speed'],
        [{ ...openOcd, speed: 1.5 }, 'speed'],
        [{ ...openOcd, speed: 100001 }, 'speed'],
        [{ ...openOcd, adapter: 'ftdi' }, 'adapter']
    ];
    for (const [profile, expected] of invalid) {
        assert.equal(nativeFlashConfigurationIssue(profile), expected, JSON.stringify(profile));
    }
    assert.equal(nativeFlashConfigurationIssue({
        backend: 'openocd', probe: 'CMSIS-DAP:123-ABC', configFiles: ['board/stm32f4discovery.cfg']
    }), undefined);
});

test('native Flash readiness resolves explicit executables and PATH without fallback or process launch', async t => {
    const f = await fixture(t);
    const openocd = path.join(f.directory, process.platform === 'win32' ? 'openocd.exe' : 'openocd');
    const jlink = path.join(f.directory, process.platform === 'win32' ? 'JLink.exe' : 'JLink');
    await fs.writeFile(openocd, '', { mode: 0o700 });
    await fs.writeFile(jlink, '', { mode: 0o700 });
    if (process.platform !== 'win32') {
        await fs.chmod(openocd, 0o700);
        await fs.chmod(jlink, 0o700);
    }
    const environment = { PATH: f.directory };
    const text = key => key === 'flashNativeToolPath' ? 'Flash tool path is unavailable.' : key;
    let launches = 0;
    t.mock.method(childProcess, 'spawn', () => { launches++; throw new Error('readiness must not launch a tool'); });

    assert.equal(await nativeFlashToolReason({ backend: 'openocd' }, text, '', environment), undefined);
    assert.equal(await nativeFlashToolReason({ backend: 'jlink' }, text, '', environment), undefined);
    assert.equal(await nativeFlashToolReason({ backend: 'openocd' }, text, openocd, environment), undefined);
    assert.equal(await nativeFlashToolReason({ backend: 'openocd' }, text, 'relative/openocd', environment),
        'Flash tool path is unavailable.', 'an invalid explicit path does not silently use PATH');
    assert.equal(await nativeFlashToolReason({ backend: 'openocd' }, text, path.join(f.directory, 'missing-openocd'), environment),
        'Flash tool path is unavailable.', 'a missing explicit path does not silently use PATH');
    assert.equal(await nativeFlashToolReason({ backend: 'jlink' }, text, path.join(f.directory, 'missing.exe'), environment),
        'Flash tool path is unavailable.');
    assert.equal(await nativeFlashToolReason({ backend: 'openocd' }, text, '', { PATH: '' }),
        'Flash tool path is unavailable.');
    assert.equal(await nativeFlashToolReason({ backend: 'pyocd' }, text, '', environment), undefined);
    assert.equal(launches, 0);
});

test('OpenOCD configuration preserves order and distinguishes native ST-Link DAP from HLA transport', () => {
    assert.deepEqual(openOcdConfigFiles({ ...openOcd, targetConfig: 'target/stm32f4x.cfg',
        configFiles: ['target/stm32f4x.cfg', 'board/reset.cfg'] }),
    ['interface/cmsis-dap.cfg', 'target/stm32f4x.cfg', 'board/reset.cfg']);
    assert.equal(openOcdTransport({ ...openOcd, adapter: 'stlink' }), 'hla_swd');
    assert.equal(openOcdTransport({ ...openOcd, adapter: 'stlink',
        interfaceConfig: 'interface/stlink-dap.cfg', transport: 'jtag' }), 'dapdirect_jtag');
    assert.equal(quoteOpenOcdWord(String.raw`C:\$fw\[board]\a"b.elf`),
        String.raw`"C:\\\$fw\\\[board\]\\a\"b.elf"`);
});

test('ST-Link transport follows the loaded driver while CMSIS-DAP and J-Link keep direct transport commands', () => {
    const commands = openOcdAdapterCommands({ ...openOcd, adapter: 'stlink', transport: 'jtag' });
    assert(commands.includes('adapter serial "ABC01234"'));
    const selection = commands.find(command => command.includes('[adapter name]'));
    assert.match(selection, /\[adapter name\] eq "st-link".*dapdirect_jtag/);
    assert.match(selection, /\[adapter name\] eq "hla".*hla_jtag/);
    assert.match(selection, /\[capture \{transport list\}\]/, 'the running OpenOCD determines the transport spelling');
    assert.match(selection, /transport select jtag/, 'newer OpenOCD uses the unprefixed spelling');
    assert(openOcdAdapterCommands(openOcd).includes('transport select swd'));
    const automatic = openOcdAdapterCommands({ ...openOcd, adapter: 'stlink', probe: undefined });
    assert.equal(automatic.some(command => command.startsWith('adapter serial')), false,
        'a serial-less ST-Link lets OpenOCD select the only connected probe');
    assert(automatic.some(command => command.startsWith('adapter speed')));
    assert(openOcdAdapterCommands({ ...openOcd, adapter: 'jlink', probe: '123456789' })
        .includes('transport select swd'));
});

test('OpenOCD preparation never connects and freezes the exact profile used by the confirmed run', async t => {
    const f = await fixture(t);
    const fake = processDouble(t);
    const profile = { ...openOcd, targetConfig: f.config, configFiles: [] };
    const prepared = await prepareNativeFlash(profile, f.image, f.directory, { openocdPath: f.tool });
    assert(Object.isFrozen(prepared));
    assert.equal(fake.count, 0);
    assert.match(prepared.connection, /ABC01234/);
    profile.probe = 'DIFFERENT';
    profile.speed = 100;
    profile.targetConfig = 'target/other.cfg';
    profile.configFiles.push('board/other.cfg');
    const pending = prepared.run(() => {});
    const invocation = await fake.started;
    fake.child.finish();
    assert.equal((await pending).code, 0);
    assert.equal(invocation.executable, f.tool);
    assert.equal(invocation.options.shell, false);
    assert.equal(invocation.options.windowsHide, true);
    assert.equal(invocation.options.cwd, f.directory);
    assert.equal(invocation.options.stdio[0], 'ignore');
    const commands = invocation.args.flatMap((value, index) =>
        invocation.args[index - 1] === '-c' ? [value] : []);
    assert(commands.some(command => command.includes('adapter serial "ABC01234"')));
    assert(commands.some(command => command.includes('adapter speed 4000')));
    assert(!invocation.args.join('\n').includes('DIFFERENT'));
    assert(!invocation.args.join('\n').includes('board/other.cfg'));
    const program = commands.find(command => command.startsWith('program '));
    assert.match(program, /^program ".+firmware\.elf" verify reset; puts stdout "\\nKEIL_UTILITY_FLASH_COMPLETE"; flush stdout; shutdown$/);
    assert(commands.some(command => /gdb_port disabled/.test(command)));
    assert(commands.some(command => /tcl_port disabled/.test(command)));
    assert(commands.some(command => /telnet_port disabled/.test(command)));
    assert(!commands.some(command => /^\s*init\s*$/.test(command)));
    assert.equal(fake.count, 1);
    await assert.rejects(prepared.run(() => {}), /only run once/);
    assert.equal(fake.count, 1);
});

test('OpenOCD auto-selected target and its helper scripts cannot be shadowed by the project', async t => {
    const f = await fixture(t);
    const project = path.join(f.directory, 'workspace');
    const executable = path.join(f.directory, 'tool', 'bin', path.basename(f.tool));
    const scripts = path.join(f.directory, 'tool', 'openocd', 'scripts');
    const localTarget = path.join(project, 'target', 'stm32f4x.cfg');
    const stockTarget = path.join(scripts, 'target', 'stm32f4x.cfg');
    const stockInterface = path.join(scripts, 'interface', 'cmsis-dap.cfg');
    for (const [file, contents] of [[executable, ''], [localTarget, 'shutdown'],
        [stockTarget, 'source [find target/swj-dp.tcl]'], [stockInterface, 'adapter driver cmsis-dap']]) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, contents, { mode: 0o700 });
    }
    setOpenOcdScripts(t, project);
    const fake = processDouble(t);
    const prepared = await prepareNativeFlash({ ...openOcd, targetConfigSource: 'installation' },
        f.image, project, { openocdPath: executable });
    const run = prepared.run(() => {});
    const { args, options } = await fake.started;
    fake.child.finish();
    await run;
    await assertOpenOcdInputPaths(args, '-f', [stockInterface, stockTarget]);
    await assertOpenOcdInputPaths(args, '-s', [scripts]);
    assert.notEqual(options.cwd, project);
    assert(options.env, 'inheriting the environment would restore the project script search path');
    assert.equal(options.env.OPENOCD_SCRIPTS, undefined);
    const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH');
    assert.equal(options.env[pathKey], process.env[pathKey]);
});

test('OpenOCD searches installation helpers before project helpers for an explicit mixed configuration', async t => {
    const f = await fixture(t);
    const project = path.join(f.directory, 'workspace');
    const scripts = path.join(f.directory, 'scripts');
    const stockTarget = path.join(scripts, 'target', 'stm32f4x.cfg');
    const customInterface = path.join(project, 'probe.cfg');
    const extra = path.join(project, 'post-target.cfg');
    const localHelper = path.join(project, 'local-helper.cfg');
    for (const [file, contents] of [[stockTarget, 'source [find target/swj-dp.tcl]'],
        [customInterface, 'source [find local-helper.cfg]'], [extra, 'source [find local-helper.cfg]'],
        [localHelper, 'set custom_helper_loaded 1']]) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, contents);
    }
    const fake = processDouble(t);
    const prepared = await prepareNativeFlash({ ...openOcd, targetConfigSource: 'installation',
        interfaceConfig: 'probe.cfg', configFiles: ['post-target.cfg'] }, f.image, project, { openocdPath: f.tool });
    const run = prepared.run(() => {});
    const { args, options } = await fake.started;
    fake.child.finish();
    await run;
    await assertOpenOcdInputPaths(args, '-f', [customInterface, stockTarget, extra]);
    await assertOpenOcdInputPaths(args, '-s', [scripts, project]);
    assert.notEqual(options.cwd, project, 'the working directory must not take precedence over installed helpers');
});

test('an installed target preset does not silently fall back to a workspace script when the installation is incomplete', async t => {
    const f = await fixture(t);
    const localTarget = path.join(f.directory, openOcd.targetConfig);
    await fs.mkdir(path.dirname(localTarget), { recursive: true });
    await fs.writeFile(localTarget, 'shutdown');
    const fake = processDouble(t);
    void fake.started.then(() => fake.child.finish());
    await assert.rejects(async () => {
        const prepared = await prepareNativeFlash({ ...openOcd, targetConfigSource: 'installation' },
            f.image, f.directory, { openocdPath: f.tool });
        await prepared.run(() => {});
    }, error => error instanceof NativeFlashError && error.issue === 'installationScripts');
    assert.equal(fake.count, 0);
});

test('OPENOCD_SCRIPTS cannot supply a missing installation preset but is usable for an explicit profile', async t => {
    const f = await fixture(t);
    const project = path.join(f.directory, 'workspace');
    const otherInstallation = path.join(f.directory, 'another-tool', 'scripts');
    const target = path.join(otherInstallation, 'target', 'stm32f4x.cfg');
    const adapter = path.join(otherInstallation, 'interface', 'cmsis-dap.cfg');
    await fs.mkdir(project);
    for (const file of [target, adapter]) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, 'set configured 1');
    }
    setOpenOcdScripts(t, otherInstallation);
    await assert.rejects(prepareNativeFlash({ ...openOcd, targetConfigSource: 'installation' },
        f.image, project, { openocdPath: f.tool }), error =>
        error instanceof NativeFlashError && error.issue === 'installationScripts');
    const fake = processDouble(t);
    const prepared = await prepareNativeFlash(openOcd, f.image, project, { openocdPath: f.tool });
    const run = prepared.run(() => {});
    const { args, options } = await fake.started;
    fake.child.finish();
    await run;
    assert(args.includes(target));
    assert(args.includes(adapter));
    assert.equal(options.cwd, project);
});

test('OpenOCD requires a standalone stdout marker, not progress or log messages', () => {
    assert.equal(openOcdFlashCompleted('** Verified OK **\nshutdown command invoked'), false);
    assert.equal(openOcdFlashCompleted('\r\nKEIL_UTILITY_FLASH_COMPLETE\r\n'), true);
    assert.equal(openOcdFlashCompleted('Info : KEIL_UTILITY_FLASH_COMPLETE\r\n'), false);
    assert.equal(openOcdFlashCompleted('', 'KEIL_UTILITY_FLASH_COMPLETE\n'), false);
});

test('OpenOCD reports serial mismatch, USB command errors and target script syntax separately', () => {
    assert.equal(classifyOpenOcdFlashFailure('', 'Info : No device matches the serial string\nError: open failed'), 'probe');
    assert.equal(classifyOpenOcdFlashFailure('', 'Error: CMSIS-DAP transfer count mismatch\nError: init mode failed'), 'probe');
    assert.equal(classifyOpenOcdFlashFailure('', 'board.cfg:12: Error: invalid command name "wrong_chip"\n** Programming Failed **'), 'configuration');
});

test('OpenOCD chooses the matching adapter script and applies selection before the target script', async t => {
    for (const [adapter, serial, expected] of [
        ['cmsis-dap', 'CMSIS123', 'interface/cmsis-dap.cfg'],
        ['stlink', 'ABC01234', 'interface/stlink.cfg'],
        ['jlink', '123456789', 'interface/jlink.cfg']
    ]) {
        await t.test(adapter, async subtest => {
            const f = await fixture(subtest);
            const fake = processDouble(subtest);
            const prepared = await prepareNativeFlash({
                ...openOcd, adapter, probe: serial, transport: 'jtag'
            }, f.image, f.directory, { openocdPath: f.tool });
            const pending = prepared.run(() => {});
            const { args } = await fake.started;
            assert(args.includes(expected));
            const target = args.indexOf('target/stm32f4x.cfg');
            const selection = args.findIndex(value => value.includes(`adapter serial "${serial}"`));
            assert(selection > args.indexOf(expected) && selection < target);
            assert(args.some(value => value.includes('jtag')));
            fake.child.finish();
            await pending;
        });
    }
});

test('OpenOCD ST-Link without a serial omits adapter serial and uses the only probe', async t => {
    const f = await fixture(t);
    const fake = processDouble(t);
    const prepared = await prepareNativeFlash({ ...openOcd, adapter: 'stlink', probe: undefined },
        f.image, f.directory, { openocdPath: f.tool });
    assert(prepared.connection.includes('(auto)'));
    const pending = prepared.run(() => {});
    const { args } = await fake.started;
    assert(args.includes('interface/stlink.cfg'));
    assert.equal(args.some(value => value.includes('adapter serial')), false,
        'serial-less ST-Link must not send an empty adapter serial');
    assert(args.some(value => value.includes('adapter speed 4000')));
    fake.child.finish();
    await pending;
});

test('J-Link uses an exact USB serial and an ELF snapshot with a noninteractive Commander script', async t => {
    const f = await fixture(t);
    const fake = processDouble(t);
    const prepared = await prepareNativeFlash(jlink, f.image, f.directory, { jlinkPath: f.tool });
    const lines = [];
    const pending = prepared.run(line => lines.push(line));
    const { args, options } = await fake.started;
    assert.equal(options.shell, false);
    assert.equal(args[args.indexOf('-USB') + 1], '123456789');
    assert.equal(args[args.indexOf('-Device') + 1], 'STM32F407VG');
    assert.equal(args[args.indexOf('-If') + 1], 'SWD');
    assert.equal(args[args.indexOf('-Speed') + 1], '4000');
    assert.equal(args[args.indexOf('-ExitOnError') + 1], '1');
    assert.equal(args[args.indexOf('-AutoConnect') + 1], '1');
    const scriptPath = args[args.indexOf('-CommandFile') + 1];
    const script = await fs.readFile(scriptPath, 'utf8');
    const snapshot = /^loadfile "([^"]+firmware\.elf)"$/m.exec(script)?.[1];
    assert(snapshot, script);
    assert.deepEqual(await fs.readFile(snapshot), f.bytes);
    const commands = script.trim().split(/\r?\n/).filter(line => !line.startsWith('loadfile '));
    assert.equal(commands[0], 'r');
    assert.equal(commands[1], 'h');
    const verify = /^verifybin "([^"]+segment-0\.bin)" 0x8000000$/.exec(commands[2]);
    assert(verify, script);
    assert.deepEqual(await fs.readFile(verify[1]), Buffer.from([1, 2, 3, 4]),
        'the J-Link verification binary is the ELF load segment at its physical address');
    assert.deepEqual(commands.slice(3), ['r', 'g', 'exit']);
    fake.child.stdout.write('Downloading\r\nVerified OK\r\n');
    fake.child.finish();
    assert.equal((await pending).code, 0);
    assert.deepEqual(lines, ['Downloading', 'Verified OK']);
    await assert.rejects(fs.stat(scriptPath), { code: 'ENOENT' });
    await assert.rejects(fs.stat(snapshot), { code: 'ENOENT' });
    await assert.rejects(fs.stat(verify[1]), { code: 'ENOENT' });
});

test('native flash rejects a changed approved image without spawning any tool', async t => {
    const f = await fixture(t);
    const fake = processDouble(t);
    const prepared = await prepareNativeFlash(jlink, f.image, f.directory, { jlinkPath: f.tool });
    await fs.appendFile(f.image.path, 'new build');
    await assert.rejects(prepared.run(() => {}),
        error => error instanceof NativeFlashError && error.issue === 'imageChanged');
    assert.equal(fake.count, 0);
});

test('native flash rejects a changed chosen config script without spawning any tool', async t => {
    const f = await fixture(t);
    const fake = processDouble(t);
    const prepared = await prepareNativeFlash({ ...openOcd, targetConfig: f.config },
        f.image, f.directory, { openocdPath: f.tool });
    await fs.appendFile(f.config, '\nset changed 1\n');
    await assert.rejects(prepared.run(() => {}),
        error => error instanceof NativeFlashError && error.issue === 'configChanged');
    assert.equal(fake.count, 0);
});

test('native flash rejects interface or target scripts introduced after confirmation', async t => {
    for (const kind of ['interface', 'target']) {
        await t.test(kind, async subtest => {
            const f = await fixture(subtest);
            const fake = processDouble(subtest);
            const relative = `${kind}/keil-confirmed-script.cfg`;
            const profile = kind === 'interface'
                ? { ...openOcd, interfaceConfig: relative, targetConfig: f.config }
                : { ...openOcd, interfaceConfig: f.config, targetConfig: relative };
            const prepared = await prepareNativeFlash(profile, f.image, f.directory, { openocdPath: f.tool });
            const introduced = path.join(f.directory, relative);
            await fs.mkdir(path.dirname(introduced), { recursive: true });
            await fs.writeFile(introduced, 'adapter serial "different-probe"\n');
            const pending = prepared.run(() => {});
            void fake.started.then(() => fake.child.finish());
            await assert.rejects(pending,
                error => error instanceof NativeFlashError && error.issue === 'configChanged');
            assert.equal(fake.count, 0);
        });
    }
});

test('native flash rejects a new higher-priority script even when the approved script is unchanged', async t => {
    const f = await fixture(t);
    const fake = processDouble(t);
    const tool = path.join(f.directory, 'tools', 'bin', path.basename(f.tool));
    const relative = 'target/keil-confirmed-script.cfg';
    const original = path.join(f.directory, 'tools', 'scripts', relative);
    await fs.mkdir(path.dirname(tool), { recursive: true });
    await fs.writeFile(tool, '', { mode: 0o700 });
    await fs.mkdir(path.dirname(original), { recursive: true });
    await fs.writeFile(original, 'set approved 1\n');
    const prepared = await prepareNativeFlash({ ...openOcd, interfaceConfig: f.config, targetConfig: relative },
        f.image, f.directory, { openocdPath: tool });
    const shadow = path.join(f.directory, relative);
    await fs.mkdir(path.dirname(shadow), { recursive: true });
    await fs.writeFile(shadow, 'set approved 0\n');
    const pending = prepared.run(() => {});
    void fake.started.then(() => fake.child.finish());
    await assert.rejects(pending,
        error => error instanceof NativeFlashError && error.issue === 'configChanged');
    assert.equal(await fs.readFile(original, 'utf8'), 'set approved 1\n');
    assert.equal(fake.count, 0);
});

test('native flash refuses non-ARM data and unsupported firmware formats before spawning', async t => {
    const f = await fixture(t);
    const fake = processDouble(t);
    for (const name of ['wrong.axf', 'wrong.bin']) {
        const imagePath = path.join(f.directory, name);
        const bytes = Buffer.from('not an ARM image');
        await fs.writeFile(imagePath, bytes);
        const image = { path: imagePath, digest: createHash('sha256').update(bytes).digest('hex') };
        await assert.rejects(async () => {
            const prepared = await prepareNativeFlash(jlink, image, f.directory, { jlinkPath: f.tool });
            await prepared.run(() => {});
        }, error => error instanceof NativeFlashError && error.issue === 'image');
    }
    assert.equal(fake.count, 0);
});

test('native tool resolution never falls back when an explicit tool path is invalid', async t => {
    const f = await fixture(t);
    for (const configured of ['relative/openocd.exe', path.join(f.directory, 'missing.exe'), f.directory]) {
        await assert.rejects(resolveNativeFlashExecutable('openocd', configured),
            error => error instanceof NativeFlashError && error.issue === 'executable');
    }
    const batch = path.join(f.directory, 'openocd.cmd');
    await fs.writeFile(batch, '@echo do not execute');
    await assert.rejects(resolveNativeFlashExecutable('openocd', batch),
        error => error instanceof NativeFlashError && error.issue === 'executable');
    assert.equal(await resolveNativeFlashExecutable('openocd', f.tool), f.tool);
});

test('pre-cancelled native flash does not create a child process', async t => {
    const fake = processDouble(t);
    const controller = new AbortController();
    controller.abort('cancelled by user');
    await assert.rejects(runNativeFlashTool('OpenOCD', 'openocd', [], '.', controller.signal),
        error => error instanceof NativeFlashExecutionError && error.reason === 'aborted');
    assert.equal(fake.count, 0);
});

test('native cancellation terminates once, waits for close and preserves bounded output', async t => {
    const fake = processDouble(t);
    const controller = new AbortController();
    let settled = false;
    const pending = runNativeFlashTool('J-Link', 'JLink.exe', [], '.', controller.signal);
    pending.catch(() => { settled = true; });
    await fake.started;
    fake.child.stdout.write('before abort\n');
    fake.child.stderr.write('driver detail\n');
    controller.abort('stop');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(settled, false);
    assert.equal(fake.stops, 1);
    fake.child.finish(null, 'SIGKILL');
    await assert.rejects(pending, error => error instanceof NativeFlashExecutionError
        && error.reason === 'aborted' && error.stdout.includes('before abort')
        && error.stderr.includes('driver detail') && error.signal === 'SIGKILL');
    assert.equal(fake.count, 1);
});

test('native timeout is not reported as success and still waits for process close', async t => {
    const fake = processDouble(t);
    const pending = runNativeFlashTool('OpenOCD', 'openocd', [], '.', undefined, undefined, 10);
    pending.catch(() => {});
    await fake.started;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(fake.stops, 1);
    fake.child.finish(null, 'SIGKILL');
    await assert.rejects(pending, error => error instanceof NativeFlashExecutionError && error.reason === 'timeout');
});

test('native output stays bounded while long live log lines are delivered in chunks', async t => {
    const fake = processDouble(t);
    const lines = [];
    const pending = runNativeFlashTool('OpenOCD', 'openocd', [], '.', undefined, line => lines.push(line));
    await fake.started;
    fake.child.stdout.write('x'.repeat(1100000) + '\nfinal progress\n');
    fake.child.stderr.write('y'.repeat(100000) + '\nfinal error\n');
    fake.child.finish(1);
    const result = await pending;
    assert.equal(result.code, 1);
    assert(result.stdout.length < 1100000);
    assert(result.stderr.length < 100000);
    assert(result.stdout.endsWith('final progress\n'));
    assert(result.stderr.endsWith('final error\n'));
    assert(lines.every(line => line.length < 16500));
    assert(lines.includes('final progress'));
});

function multiProcessDouble(t, behavior) {
    const calls = [];
    t.mock.method(childProcess, 'spawn', (executable, args, options) => {
        const child = new EventEmitter();
        child.pid = 25000 + calls.length;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => true;
        const index = calls.length;
        calls.push({ executable, args, options });
        queueMicrotask(() => behavior(child, index, args));
        return child;
    });
    return calls;
}

const cmsisDapV2FailureLog = [
    'Warn : Using CMSIS-DAPv2 interface 1 with wrong class 10 subclass 0 or protocol 0',
    'Info : Using CMSIS-DAPv2 interface with VID:PID=0xc251:0xf001, serial=0001A0000000',
    'Warn : could not claim interface: Operation not supported or unimplemented on this platform',
    'Error: error reading data: Entity not found',
    'Error: error writing data: Entity not found',
    'Error: CMSIS-DAP command CMD_INFO failed.',
    '** OpenOCD init failed **'
].join('\n');

test('OpenOCD classifies CMSIS-DAPv2 interface claim failures as probe errors without hiding target init failures', () => {
    assert.equal(classifyOpenOcdFlashFailure('', cmsisDapV2FailureLog), 'probe');
    assert.equal(classifyOpenOcdFlashFailure('', 'Error: init mode failed (unable to connect to the target)\n** OpenOCD init failed **'), 'target');
    assert.equal(shouldRetryOpenOcdWithHid('', cmsisDapV2FailureLog, 1), true);
    assert.equal(shouldRetryOpenOcdWithHid('', cmsisDapV2FailureLog, 0), false);
    assert.equal(shouldRetryOpenOcdWithHid('** Programming Started **\n', cmsisDapV2FailureLog, 1), false);
    assert.equal(shouldRetryOpenOcdWithHid('', 'Error: init mode failed\n** OpenOCD init failed **', 1), false);
});

test('OpenOCD retries once with cmsis_dap_backend hid when CMSIS-DAPv2 grabs a bad interface during init', async t => {
    const f = await fixture(t);
    const calls = multiProcessDouble(t, (child, index) => {
        if (index === 0) {
            child.stderr.write(cmsisDapV2FailureLog + '\n');
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 1, null);
        } else {
            child.stdout.write('\nKEIL_UTILITY_FLASH_COMPLETE\n');
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 0, null);
        }
    });
    const lines = [];
    const prepared = await prepareNativeFlash({ ...openOcd, speed: undefined }, f.image, f.directory, { openocdPath: f.tool });
    assert(!prepared.connection.includes('4000 kHz'));
    const result = await prepared.run(line => lines.push(line));
    assert.equal(result.code, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.some(arg => arg.includes('cmsis_dap_backend')), false);
    const ifaceIndex = calls[1].args.indexOf('interface/cmsis-dap.cfg');
    assert.equal(calls[1].args[ifaceIndex + 1], '-c');
    assert.equal(calls[1].args[ifaceIndex + 2], 'cmsis_dap_backend hid');
    const targetIndex = calls[1].args.indexOf('target/stm32f4x.cfg');
    assert(ifaceIndex + 2 < targetIndex);
    const preCommands = calls[0].args.slice(0, calls[0].args.indexOf('target/stm32f4x.cfg'));
    const postCommands = calls[0].args.slice(calls[0].args.indexOf('target/stm32f4x.cfg') + 1);
    assert(preCommands.some(arg => arg === 'adapter speed 1000'), 'uses 1000 kHz fallback before target script');
    assert(!postCommands.some(arg => arg.includes('adapter speed')), 'does not override target script speed when unset');
    assert(lines.some(line => line.includes('CMSIS-DAP v1 (HID)')));
});

test('OpenOCD preserves the initial interface error if cmsis_dap_backend is unsupported', async t => {
    const f = await fixture(t);
    const calls = multiProcessDouble(t, (child, index) => {
        child.stderr.write(index === 0 ? cmsisDapV2FailureLog + '\n' : 'Error: invalid command name "cmsis_dap_backend"\n');
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 1, null);
    });
    const prepared = await prepareNativeFlash(openOcd, f.image, f.directory, { openocdPath: f.tool });
    const result = await prepared.run(() => {});
    assert.equal(calls.length, 2);
    assert.match(result.stderr, /CMD_INFO failed/);
});

test('OpenOCD does not retry with HID for ST-Link or custom interface configs', async t => {
    const f = await fixture(t);
    const calls = multiProcessDouble(t, child => {
        child.stderr.write(cmsisDapV2FailureLog + '\n');
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 1, null);
    });
    await (await prepareNativeFlash({ ...openOcd, adapter: 'stlink' }, f.image, f.directory, { openocdPath: f.tool })).run(() => {});
    await (await prepareNativeFlash({ ...openOcd, interfaceConfig: f.config }, f.image, f.directory, { openocdPath: f.tool })).run(() => {});
    assert.equal(calls.length, 2);
});

test('OpenOCD prefers Error lines over earlier Warn lines and classifies libusb/no-device probe errors', () => {
    assert.equal(classifyOpenOcdFlashFailure('', 'Warn : target stm32f1x.cpu examination failed\nError: ** Verify Failed **'), 'verify');
    assert.equal(classifyOpenOcdFlashFailure('', 'Error: libusb_get_device_list() failed'), 'probe');
    assert.equal(classifyOpenOcdFlashFailure('', 'Error: no device found'), 'probe');
});

test('J-Link skips Cortex-M SRAM PT_LOAD segments during verifybin generation', async t => {
    const f = await fixture(t);
    const bytes = Buffer.alloc(300);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    bytes.writeUInt16LE(2, 16);
    bytes.writeUInt16LE(40, 18);
    bytes.writeUInt32LE(1, 20);
    bytes.writeUInt32LE(52, 28);
    bytes.writeUInt16LE(52, 40);
    bytes.writeUInt16LE(32, 42);
    bytes.writeUInt16LE(2, 44);
    // Flash segment at 0x08000000
    bytes.writeUInt32LE(1, 52);
    bytes.writeUInt32LE(256, 56);
    bytes.writeUInt32LE(0x08000000, 60);
    bytes.writeUInt32LE(0x08000000, 64);
    bytes.writeUInt32LE(4, 68);
    bytes.writeUInt32LE(4, 72);
    // SRAM segment at 0x20000000
    bytes.writeUInt32LE(1, 84);
    bytes.writeUInt32LE(260, 88);
    bytes.writeUInt32LE(0x20000000, 92);
    bytes.writeUInt32LE(0x20000000, 96);
    bytes.writeUInt32LE(4, 100);
    bytes.writeUInt32LE(4, 104);
    bytes.set([1, 2, 3, 4, 5, 6, 7, 8], 256);
    const elfPath = path.join(f.directory, 'flash-and-ram.elf');
    await fs.writeFile(elfPath, bytes);
    const fake = processDouble(t);
    const logs = [];
    const prepared = await prepareNativeFlash(jlink, {
        path: elfPath, digest: createHash('sha256').update(bytes).digest('hex')
    }, f.directory, { jlinkPath: f.tool });
    const pending = prepared.run(line => logs.push(line));
    const { args } = await fake.started;
    const script = await fs.readFile(args[args.indexOf('-CommandFile') + 1], 'utf8');
    assert.match(script, /verifybin "[^"]+segment-0\.bin" 0x8000000/);
    assert.doesNotMatch(script, /0x20000000/);
    assert(logs.some(line => line.includes('outside flash (SRAM)')));
    fake.child.finish();
    await pending;
});
