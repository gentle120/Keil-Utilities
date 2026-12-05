const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createArmccMacroQuery } = require('../out/src/armccMacros');

const executable = 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe';
const target = (cpu, misc = '') => ({
    cpu,
    controls: { includePath: '', define: '', undefine: '', misc }
});

test('ARMCC macro query passes the selected CPU and FPU as argv and keeps only ARM target macros', async () => {
    let invocation;
    const query = createArmccMacroQuery(async (file, args, options) => {
        invocation = { file, args, options };
        return [
            '#define __STDC__ 1',
            '#define __EDG__ 1',
            '#define __CC_ARM 1',
            '#define __ARMCC_VERSION 5060750',
            '#define __TARGET_CPU_CORTEX_M4 1',
            '#define __TARGET_FPU_FPV4_SP 1',
            '#define __TARGET_FEATURE_EXTENSION_REGISTER_COUNT 16',
            '#define __sizeof_ptr 4',
            '#define __sizeof_long 4',
            '#define __thumb 1',
            '#define __EDG_SIZE_TYPE__ unsigned int',
            '#define __TARGET_CPU_CORTEX_M4 bad value',
            '#define __TARGET_CPU_CORTEX_M4() 1'
        ].join('\n');
    });

    const defines = await query(executable, target(
        'IRAM(0x20000000,0x10000) CPUTYPE("Cortex-M3")',
        '--cpu=Cortex-M4 --fpu FPv4-SP'
    ));

    assert.equal(invocation.file, executable);
    assert.deepEqual(invocation.args, ['--list_macros', '--cpu', 'Cortex-M4', '--fpu', 'FPv4-SP']);
    assert.deepEqual(defines, [
        '__CC_ARM=1', '__ARMCC_VERSION=5060750', '__TARGET_CPU_CORTEX_M4=1',
        '__TARGET_FPU_FPV4_SP=1', '__TARGET_FEATURE_EXTENSION_REGISTER_COUNT=16',
        '__sizeof_ptr=4', '__sizeof_long=4', '__thumb=1'
    ]);
    assert.equal(invocation.options.shell, false);
    assert.equal(invocation.options.windowsHide, true);
    assert.equal(invocation.options.timeout, 5000);
    assert.equal(invocation.options.maxBuffer, 1024 * 1024);
});

test('ARMCC macro query accepts separated CPU and FPU arguments', async () => {
    let argumentsUsed;
    const query = createArmccMacroQuery(async (_file, args) => {
        argumentsUsed = args;
        return '#define __CC_ARM 1\n#define __ARMCC_VERSION 5060750\n#define __TARGET_CPU_CORTEX_M3 1\n';
    });

    await query(executable, target('Cortex-M4', '--cpu Cortex-M3 --fpu=none'));

    assert.deepEqual(argumentsUsed, ['--list_macros', '--cpu', 'Cortex-M3', '--fpu', 'none']);
});

test('ARMCC macro query returns no macros when the target CPU is missing', async () => {
    let calls = 0;
    const query = createArmccMacroQuery(async () => {
        calls++;
        return '#define __CC_ARM 1\n#define __ARMCC_VERSION 5060750\n';
    });

    assert.deepEqual(await query(executable, target(undefined)), []);
    assert.equal(calls, 0);
});

test('ARMCC macro query caches only matching compiler path, CPU, and FPU inputs', async () => {
    let calls = 0;
    const query = createArmccMacroQuery(async (_file, args) => {
        calls++;
        const cpu = args[args.indexOf('--cpu') + 1];
        const fpu = args.includes('--fpu') ? args[args.indexOf('--fpu') + 1] : 'soft';
        return `#define __CC_ARM 1\n#define __ARMCC_VERSION 5060750\n#define __TARGET_CPU_${cpu.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')} 1\n` +
            `#define __TARGET_FPU_${fpu.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')} 1\n`;
    });

    const m3 = target('Cortex-M3', '--fpu=none');
    const m4 = target('Cortex-M4', '--fpu=none');
    const m4Soft = target('Cortex-M4', '');
    await query(executable, m3);
    await query(executable, m3);
    await query(executable, m4);
    await query(executable, m4Soft);
    await query('D:\\Other Keil\\ARMCC\\bin\\armcc.exe', m3);

    assert.equal(calls, 4);
});

test('ARMCC query failures and timeouts return no compiler macros', async () => {
    let optionsUsed;
    const query = createArmccMacroQuery(async (_file, _args, options) => {
        optionsUsed = options;
        throw Object.assign(new Error('ARMCC query timed out'), { code: 'ETIMEDOUT' });
    });

    assert.deepEqual(await query(executable, target('Cortex-M3')), []);
    assert.equal(optionsUsed.timeout, 5000);
    assert.equal(optionsUsed.maxBuffer, 1024 * 1024);
});
