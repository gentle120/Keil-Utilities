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
