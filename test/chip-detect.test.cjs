const test = require('node:test');
const assert = require('node:assert/strict');
const nativeFlash = require('../out/src/nativeFlash');
const { detectChip, targetFamily } = require('../out/src/chipDetect');

const serial = 'DAP-000023';
const defaults = {
    backend: 'openocd',
    profile: { backend: 'openocd', adapter: 'cmsis-dap', probe: serial, transport: 'swd' },
    cwd: process.cwd(),
    configuredPath: process.execPath
};

const f1Reads = 'KU_DPIDR 0x1ba01477\nKU_CPUID 0x411FC231\nKU_DBGMCU_IDCODE 0x20036410\n';
const m4Reads = 'KU_DPIDR 0x2ba01477\nKU_CPUID 0x410FC241\n';
const f4Models = ['STM32F405', 'STM32F407', 'STM32F415', 'STM32F417'];

function fakeOpenOcd(t, stderr, code = 0) {
    return t.mock.method(nativeFlash, 'runNativeFlashTool', async () => ({ code, stdout: '', stderr }));
}

test('dispatches a read-only session to the exact CMSIS-DAP serial without using project configuration', async t => {
    const run = fakeOpenOcd(t, f1Reads);
    const controller = new AbortController();
    await detectChip({
        ...defaults, signal: controller.signal, timeoutMs: 1250,
        device: 'STM32F407VG',
        profile: { ...defaults.profile, interfaceConfig: 'user-probe.cfg', targetConfig: 'board.cfg', configFiles: ['extra.cfg'] }
    });

    assert.equal(run.mock.callCount(), 1);
    const [tool, executable, args, cwd, signal, , timeout] = run.mock.calls[0].arguments;
    assert.match(tool, /openocd/i);
    assert.equal(executable, process.execPath);
    assert.equal(cwd, defaults.cwd);
    assert.equal(signal, controller.signal);
    assert.equal(timeout, 1250);
    const command = args.join(' ');
    assert.doesNotMatch(command, /(?:\.cfg\b|(?:^|\s)-f\b)/);
    assert.match(command, /adapter driver cmsis-dap\b/);
    assert.match(command, /adapter serial "DAP-000023"[\s;][\s\S]*\binit\b/);
    assert.match(command, /transport select swd\b/);
    assert.match(command, /adapter speed [1-9]\d{0,2}\b/);
    for (const port of ['gdb', 'tcl', 'telnet']) {
        assert.match(command, new RegExp(`${port}[_ ]port disabled\\b`));
    }
    assert.match(command, /reset_config none\b/);
    assert.match(command, /target create [\w.]+ mem_ap\b/);
    assert.match(command, /dpreg 0\b/);
    assert.match(command, /read_memory 0xE000ED00 32 1\b/);
    assert.doesNotMatch(command, /\b(?:halt|reset|program|erase|write_memory|mww|mmw|load_image)\b/);
});

test('reads a SWD identity even with verbose OpenOCD logging inherited', async t => {
    const marker = 'KU_DPIDR 0x1BA01477\n';
    t.mock.method(nativeFlash, 'runNativeFlashTool', async (_tool, _executable, args) => ({
        code: 0, stdout: '',
        stderr: args.includes('-d2') ? marker : `User : 99 42 command.c:640 handle_echo(): ${marker}`
    }));

    assert.deepEqual(await detectChip(defaults), { dpId: '0x1BA01477', attempts: [] });
});

test('reports STM32F1 only for a matching hardware signature', async t => {
    fakeOpenOcd(t, f1Reads);

    assert.deepEqual(await detectChip({ ...defaults, device: 'STM32F407VG' }), {
        family: 'stm32f1x', models: ['STM32F101', 'STM32F102', 'STM32F103'],
        core: 'cortex-m3', deviceId: '410',
        cpuid: '0x411FC231', dpId: '0x1BA01477', attempts: []
    });
    assert.equal(targetFamily('STM32F407VG'), 'stm32f4x');
});

test('reads the device ID for an ARM M4 SWD connection and reports the group that shares it', async t => {
    const run = fakeOpenOcd(t, `${m4Reads}KU_DBGMCU_IDCODE 0x10076413\n`);
    const found = await detectChip({ ...defaults, device: 'STM32F103C8' });

    const args = run.mock.calls[0].arguments[2].join(' ');
    assert.match(args, /0x2BA01477[\s\S]*0x410FC240[\s\S]*read_memory 0xE0042000 32 1\b/i);
    assert.deepEqual(found, {
        family: 'stm32f4x', models: f4Models,
        core: 'cortex-m4', deviceId: '413', cpuid: '0x410FC241', dpId: '0x2BA01477', attempts: []
    });
});

test('recognizes the early F4 revision reporting an F2 device ID without rewriting the observed ID', async t => {
    fakeOpenOcd(t, `${m4Reads}KU_DBGMCU_IDCODE 0x20006411\n`);
    const found = await detectChip(defaults);

    assert.deepEqual(found.models, f4Models);
    assert.equal(found.deviceId, '411');
});

test('recognizes the later F4 revisions documented for device ID 0x413', async t => {
    fakeOpenOcd(t, `${m4Reads}KU_DBGMCU_IDCODE 0x101F6413\n`);
    const found = await detectChip(defaults);

    assert.deepEqual(found.models, f4Models);
});

test('reports a single model prefix when the observed ID identifies one series', async t => {
    for (const [idcode, deviceId, model] of [
        ['0x10016423', '423', 'STM32F401'],
        ['0x10016433', '433', 'STM32F401'],
        ['0x10006431', '431', 'STM32F411'],
        ['0x10006421', '421', 'STM32F446']
    ]) {
        const run = fakeOpenOcd(t, `${m4Reads}KU_DBGMCU_IDCODE ${idcode}\n`);
        const found = await detectChip(defaults);

        assert.deepEqual(found.models, [model]);
        assert.equal(found.deviceId, deviceId);
        run.mock.restore();
    }
});

test('identifies STM32G4 candidates from their own device and revision ID', async t => {
    fakeOpenOcd(t, `${m4Reads}KU_DBGMCU_IDCODE 0x20036468\n`);
    const found = await detectChip(defaults);

    assert.equal(found.family, 'stm32g4x');
    assert.deepEqual(found.models, ['STM32G431', 'STM32G441']);
    assert.equal(found.deviceId, '468');
});

test('reports the STM32L49x/L4Ax candidates for both documented silicon revisions', async t => {
    for (const idcode of ['0x20006461', '0x10006461']) {
        const run = fakeOpenOcd(t, `${m4Reads}KU_DBGMCU_IDCODE ${idcode}\n`);

        assert.deepEqual(await detectChip(defaults), {
            family: 'stm32l4x', models: ['STM32L496', 'STM32L4A6'],
            core: 'cortex-m4', deviceId: '461', cpuid: '0x410FC241', dpId: '0x2BA01477', attempts: []
        }, idcode);
        run.mock.restore();
    }
});

test('a known ID with an unsupported revision or a conflicting core does not identify a model', async t => {
    for (const output of [
        `${m4Reads}KU_DBGMCU_IDCODE 0x13036413\n`,
        `${m4Reads}KU_DBGMCU_IDCODE 0x10070413\n`,
        `${m4Reads}KU_DBGMCU_IDCODE 0x10016421\n`,
        `${m4Reads}KU_DBGMCU_IDCODE 0x30006461\n`,
        `${m4Reads}KU_DBGMCU_IDCODE 0x20000461\n`,
        'KU_DPIDR 0x1BA01477\nKU_CPUID 0x411FC231\nKU_DBGMCU_IDCODE 0x10076413\n',
        'KU_DPIDR 0x2BA01477\nKU_CPUID 0x412FC230\nKU_DBGMCU_IDCODE 0x20006411\n'
    ]) {
        const run = fakeOpenOcd(t, output);
        const found = await detectChip({ ...defaults, device: 'STM32F407VG' });

        assert.ok(found.core);
        assert.equal(found.family, undefined);
        assert.equal(found.models, undefined);
        assert.equal(found.deviceId, undefined);
        run.mock.restore();
    }
});

test('a shared DBGMCU device ID with a conflicting revision is not a verified family', async t => {
    fakeOpenOcd(t, f1Reads.replace('20036410', '13030410'));
    const found = await detectChip(defaults);
    assert.equal(found.family, undefined);
    assert.equal(found.core, 'cortex-m3');
    assert.equal(found.cpuid, '0x411FC231');
    assert.equal(found.dpId, '0x1BA01477');
});

test('does not substitute the project target when only the DPIDR and CPUID were read', async t => {
    fakeOpenOcd(t, m4Reads);
    assert.deepEqual(await detectChip({ ...defaults, device: 'STM32L496VETx' }), {
        core: 'cortex-m4', cpuid: '0x410FC241', dpId: '0x2BA01477', attempts: []
    });
});

test('a valid Cortex-M CPUID without a vendor fingerprint identifies a core only', async t => {
    fakeOpenOcd(t, 'KU_CPUID 0x410FC241\n');
    assert.deepEqual(await detectChip(defaults), {
        core: 'cortex-m4', cpuid: '0x410FC241', attempts: []
    });
});

test('a physical DPIDR read alone provides partial connectivity, not a family or a core', async t => {
    fakeOpenOcd(t, 'stm32f1x.cpu cortex-m3\nKU_DPIDR 0x2ba01477\nKU_CPUID 0xFFFFFFFF\n');
    const found = await detectChip({ ...defaults, device: 'STM32F103C8' });
    assert.equal(found.dpId, '0x2BA01477');
    assert.equal(found.cpuid, undefined);
    assert.equal(found.core, undefined);
    assert.equal(found.family, undefined);
    assert.equal(found.deviceId, undefined);
});

test('target listings and invalid identity values are not physical connectivity', async t => {
    fakeOpenOcd(t, 'stm32f1x.cpu cortex-m3\nKU_DPIDR 0xFFFFFFFF\nKU_CPUID 0x00000000\n');
    const { attempts, ...identity } = await detectChip(defaults);
    assert.deepEqual(identity, {});
    assert.equal(attempts.length, 1);
    assert.match(attempts[0], /no valid .*identity/i);
});

test('ignores identity-looking output when OpenOCD exits unsuccessfully', async t => {
    const run = fakeOpenOcd(t, `stm32f1x.cpu cortex-m3\n${f1Reads}Error: selected device not found\n`, 1);
    const { attempts, ...identity } = await detectChip(defaults);
    assert.deepEqual(identity, {});
    assert.equal(run.mock.callCount(), 1);
    assert.equal(attempts.length, 1);
    assert.match(attempts[0], /exit code 1.*selected device not found/i);
});

test('requires an exact serial before starting any probe connection', async t => {
    const run = fakeOpenOcd(t, f1Reads);
    await assert.rejects(detectChip({ ...defaults, profile: { backend: 'openocd' } }), /exact .*serial/i);
    await assert.rejects(detectChip({ ...defaults, profile: { ...defaults.profile, probe: ' DAP-000023' } }), /exact .*serial/i);
    assert.equal(run.mock.callCount(), 0);
});

test('an explicitly configured JTAG profile is not attached over a different transport', async t => {
    const run = fakeOpenOcd(t, f1Reads);
    await assert.rejects(detectChip({ ...defaults, profile: { ...defaults.profile, transport: 'jtag' } }), /only supports SWD/i);
    assert.equal(run.mock.callCount(), 0);
});

test('ST-Link cannot fall back to HLA or to an unbound probe', async t => {
    const run = fakeOpenOcd(t, 'Error: ST-Link version does not support DAP direct transport\n', 1);
    const found = await detectChip({ ...defaults, profile: { ...defaults.profile, adapter: 'stlink', probe: '003700323430511538363432' } });
    assert.equal(run.mock.callCount(), 1);
    const command = run.mock.calls[0].arguments[2].join(' ');
    assert.match(command, /adapter driver st-link\b/);
    assert.match(command, /adapter serial "003700323430511538363432"/);
    assert.match(command, /adapter usb vid_pid [^}]+; transport select swd\b/);
    assert.match(command, /st-link vid_pid [^}]+; transport select dapdirect_swd\b/);
    assert.doesNotMatch(command, /adapter driver hla\b|\bhla_swd\b/);
    assert.equal(found.family, undefined);
    assert.match(found.attempts[0], /native ST-Link DAP support/i);
});

test('does not attach to J-Link when OpenOCD might resolve a nickname instead of the hardware serial', async t => {
    const run = fakeOpenOcd(t, f1Reads);
    const profile = { ...defaults.profile, adapter: 'jlink', probe: '123456789' };
    await assert.rejects(detectChip({ ...defaults, profile }), /J-Link.*exact.*serial.*(?:CMSIS-DAP|ST-Link)/i);
    assert.equal(run.mock.callCount(), 0);
});

test('a cancelled probe session is not retried or reported as a missing target', async t => {
    const controller = new AbortController();
    const cancelled = new DOMException('Cancelled', 'AbortError');
    const run = t.mock.method(nativeFlash, 'runNativeFlashTool', async () => {
        controller.abort(cancelled);
        throw cancelled;
    });
    await assert.rejects(detectChip({ ...defaults, signal: controller.signal }), error => error === cancelled);
    assert.equal(run.mock.callCount(), 1);
});
