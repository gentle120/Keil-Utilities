const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const inventory = require('../out/src/features/probeInventory');
const { parseJLinkEmuList, mergeProbeInventory } = inventory;

test('parses J-Link emulator serial numbers and model names', () => {
    const entries = parseJLinkEmuList([
        'SEGGER J-Link Commander V7.94',
        'J-Link V9 compiled Jun 24 2021 16:14:21',
        'Serial number: 59400001',
        'J-Link V10 compiled Nov  3 2023 12:00:00',
        'S/N: 59400002',
        ''
    ].join('\n'));
    assert.deepEqual(entries, [
        { id: '59400001', name: 'J-Link V9 compiled Jun 24 2021 16:14:21', backend: 'jlink' },
        { id: '59400002', name: 'J-Link V10 compiled Nov 3 2023 12:00:00', backend: 'jlink' }
    ]);
});

test('accepts ProductName and deduplicates repeated serials', () => {
    const entries = parseJLinkEmuList([
        'Serial number: 12345678, ProductName: J-Link PLUS',
        'Serial number: 12345678, ProductName: J-Link PLUS',
        'S/N: 87654321'
    ].join('\n'));
    assert.deepEqual(entries, [
        { id: '12345678', name: 'J-Link PLUS', backend: 'jlink' },
        { id: '87654321', name: 'J-Link', backend: 'jlink' }
    ]);
});

test('merges inventories without collapsing different backends', () => {
    const merged = mergeProbeInventory(
        [{ id: '12345678', name: 'pyOCD probe', target: 'cortex_m', backend: 'pyocd' }],
        [{ id: '12345678', name: 'J-Link PLUS', backend: 'jlink' }]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].backend, 'pyocd');
    assert.equal(merged[1].backend, 'jlink');
});

test('the inventory resolves and queries J-Link Commander on PATH without a configured path', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-jlink-path-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const commander = path.join(directory, process.platform === 'win32' ? 'JLink.exe' : 'JLinkExe');
    await fs.writeFile(commander, '', { mode: 0o700 });
    const oldPath = process.env.PATH;
    process.env.PATH = directory;
    t.after(() => { process.env.PATH = oldPath; });
    const load = Module._load;
    let scanProbeInventory;
    try {
        Module._load = function (request, ...args) {
            if (request === 'vscode') return { workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } };
            return load.call(this, request, ...args);
        };
        ({ scanProbeInventory } = require('../out/src/flashCommands'));
    } finally {
        Module._load = load;
    }
    const flashProbes = require('../out/src/flashProbes');
    t.mock.method(flashProbes, 'runPyOcd', async () => ({ code: 0, stdout: '{"status":0,"boards":[]}', stderr: '' }));
    t.mock.method(childProcess, 'execFile', (executable, _args, _options, callback) => {
        assert.equal(executable, commander);
        queueMicrotask(() => callback(null, 'S/N: 123456789', ''));
    });
    assert.deepEqual(await scanProbeInventory(directory, key => key), [
        { id: '123456789', name: 'J-Link', backend: 'jlink' }
    ]);
});

test('passive USB inventory groups composite interfaces under their physical probe', () => {
    const { parseUsbProbePresence } = require('../out/src/features/usbProbePresence');
    const dap = 'USB\\VID_CAFE&PID_0001\\DAP_A01';
    const dapInterface = 'USB\\VID_CAFE&PID_0001&MI_00\\7&ABCDE&0&0000';
    assert.deepEqual(parseUsbProbePresence(JSON.stringify([
        { instanceId: dap, capabilities: 16, name: 'USB Composite Device' },
        { instanceId: dapInterface, parent: dap, name: 'CMSIS-DAP v2' },
        { instanceId: 'HID\\VID_CAFE&PID_0001&MI_00\\7&ABCDE&0&0000', parent: dapInterface, name: 'CMSIS-DAP v2' },
        { instanceId: 'USB\\VID_0483&PID_374B\\002500074741500420383733', capabilities: 16 },
        { instanceId: 'USB\\VID_1366&PID_0101\\00059400001', capabilities: 16 },
        { instanceId: 'USB\\VID_0483&PID_DF11\\000000000000', name: 'STM32 BOOTLOADER' },
        { instanceId: 'USB\\VID_0483&PID_374D\\DFU', name: 'ST-LINK V3 DFU' },
        { instanceId: 'ROOT\\VIRTUAL\\0001', name: 'CMSIS-DAP' }
    ])), [
        { adapter: 'cmsis-dap', name: 'CMSIS-DAP v2', serial: 'DAP_A01' },
        { adapter: 'stlink', name: 'ST-Link', serial: '002500074741500420383733' },
        { adapter: 'jlink', name: 'J-Link', serial: '59400001' }
    ]);
});

test('passive USB inventory does not offer a location ID, interface ID, or legacy encoded ST-Link serial', () => {
    const { parseUsbProbePresence } = require('../out/src/features/usbProbePresence');
    assert.deepEqual(parseUsbProbePresence(JSON.stringify([
        { instanceId: 'USB\\VID_0D28&PID_0204\\3&11583659&0&2', capabilities: 16 },
        { instanceId: 'USB\\VID_0483&PID_3748\\OLDSTLINK01', capabilities: 16, description: 'ST-LINK/V2' },
        { instanceId: 'USB\\VID_1366&PID_0101&MI_00\\123456', capabilities: 16 },
        { instanceId: 'USB\\VID_2E8A&PID_000C\\PICO-A01' }
    ])), [
        { adapter: 'cmsis-dap', name: 'CMSIS-DAP' },
        { adapter: 'stlink', name: 'ST-LINK/V2' },
        { adapter: 'cmsis-dap', name: 'CMSIS-DAP' }
    ]);
});

test('passive USB inventory withholds duplicated and deprecated J-Link serials', () => {
    const { parseUsbProbePresence } = require('../out/src/features/usbProbePresence');
    assert.deepEqual(parseUsbProbePresence(JSON.stringify([
        { instanceId: 'USB\\VID_1366&PID_0101\\00059400001', capabilities: 16 },
        { instanceId: 'USB\\VID_1366&PID_1059\\59400001', capabilities: 16 },
        { instanceId: 'USB\\VID_1366&PID_0102\\123456', capabilities: 16 },
        { instanceId: 'USB\\VID_1366&PID_1008\\DAP000001', capabilities: 16, name: 'J-Link CMSIS-DAP' }
    ])), [
        { adapter: 'jlink', name: 'J-Link' },
        { adapter: 'jlink', name: 'J-Link' },
        { adapter: 'jlink', name: 'J-Link' },
        { adapter: 'cmsis-dap', name: 'J-Link CMSIS-DAP', serial: 'DAP000001' }
    ]);
});

test('passive USB inventory distinguishes an empty snapshot from a failed or malformed query', async t => {
    const { parseUsbProbePresence, scanUsbProbePresence } = require('../out/src/features/usbProbePresence');
    assert.deepEqual(parseUsbProbePresence('[]\n'), []);
    for (const response of ['', 'null', '{}', '[null]', '[{}]']) {
        assert.throws(() => parseUsbProbePresence(response));
    }
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(scanUsbProbePresence(controller.signal), { name: 'AbortError' });
    if (process.platform !== 'win32') {
        t.mock.method(childProcess, 'execFile', () => assert.fail('must not start a tool on unsupported hosts'));
        await assert.rejects(scanUsbProbePresence(), /Windows/);
        return;
    }
    const failed = new Error('PnP query failed');
    const processMock = t.mock.method(childProcess, 'execFile', (executable, _args, options, callback) => {
        assert.equal(path.basename(executable).toLowerCase(), 'powershell.exe');
        assert.ok(options.timeout > 0 && options.maxBuffer > 0 && options.windowsHide);
        queueMicrotask(() => callback(failed, '[]', ''));
    });
    await assert.rejects(scanUsbProbePresence(), failed);
    assert.equal(processMock.mock.callCount(), 1);
});

test('parses valid 1-3 digit J-Link serials and rejects zero or overflow values', () => {
    const entries = parseJLinkEmuList([
        'Serial number: 0',
        'Serial number: 42',
        'S/N: 4294967295',
        'S/N: 4294967296'
    ].join('\n'));
    assert.deepEqual(entries.map(entry => entry.id), ['42', '4294967295']);
});
