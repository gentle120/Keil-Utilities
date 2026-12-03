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
    openOcdAdapterCommands, openOcdConfigFiles, openOcdTransport, quoteOpenOcdWord,
    prepareNativeFlash, resolveNativeFlashExecutable, runNativeFlashTool
} = require('../out/src/nativeFlash');

const originalLoad = Module._load;
let nativeFlashToolReason;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? { workspace: { getConfiguration: () => ({ get: () => '' }) } }
            : originalLoad.call(this, request, parent, isMain);
    };
    ({ nativeFlashToolReason } = require('../out/src/flashConfiguration'));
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

test('native profiles require an exact usable serial, target configuration and bounded transport speed', () => {
    assert.equal(nativeFlashConfigurationIssue(openOcd), undefined);
    assert.equal(nativeFlashConfigurationIssue(jlink), undefined);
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
    assert(commands.includes('if {[adapter name] eq "st-link"} {transport select dapdirect_jtag}'
        + ' elseif {[adapter name] eq "hla"} {transport select hla_jtag}'
        + ' else {error {The selected interface does not define an ST-Link adapter.}}'));
    assert(openOcdAdapterCommands(openOcd).includes('transport select swd'));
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
    assert.match(program, /^program ".+firmware\.elf" verify reset exit$/);
    assert(commands.some(command => /gdb_port disabled/.test(command)));
    assert(commands.some(command => /tcl_port disabled/.test(command)));
    assert(commands.some(command => /telnet_port disabled/.test(command)));
    assert(!commands.some(command => /^\s*init\s*$/.test(command)));
    fake.child.finish();
    assert.equal((await pending).code, 0);
    assert.equal(fake.count, 1);
    await assert.rejects(prepared.run(() => {}), /only run once/);
    assert.equal(fake.count, 1);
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
    assert.deepEqual(script.trim().split(/\r?\n/).filter(line => !line.startsWith('loadfile ')),
        ['r', 'h', 'r', 'g', 'exit']);
    fake.child.stdout.write('Downloading\r\nVerified OK\r\n');
    fake.child.finish();
    assert.equal((await pending).code, 0);
    assert.deepEqual(lines, ['Downloading', 'Verified OK']);
    await assert.rejects(fs.stat(scriptPath), { code: 'ENOENT' });
    await assert.rejects(fs.stat(snapshot), { code: 'ENOENT' });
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
