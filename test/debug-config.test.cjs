const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createDebugConfiguration } = require('../out/src/debugConfig');

function baseOptions(overrides = {}) {
    return {
        server: 'jlink',
        device: 'STM32F103C8',
        targetName: 'Debug',
        cwd: 'C:\\work',
        executable: 'build/app.elf',
        ...overrides
    };
}

test('generated launch stops at reset when no entry point is requested', () => {
    assert.deepEqual(createDebugConfiguration(baseOptions()), {
        name: 'Keil Utilities: Debug',
        type: 'cortex-debug',
        request: 'launch',
        cwd: 'C:\\work',
        executable: 'build/app.elf',
        servertype: 'jlink',
        device: 'STM32F103C8',
        breakAfterReset: true
    });
});

test('createDebugConfiguration writes svdFile, rtos, swoConfig and runToEntryPoint when supplied', () => {
    const swoConfig = { enabled: true, cpuFrequency: 72_000_000, swoFrequency: 2_000_000, source: 'probe' };
    const configuration = createDebugConfiguration(baseOptions({
        svdFile: '  C:\\packs\\Acme\\SVD\\Acme123.svd  ',
        rtos: 'FreeRTOS',
        swoConfig,
        runToEntryPoint: 'main'
    }));
    assert.equal(configuration.svdFile, 'C:\\packs\\Acme\\SVD\\Acme123.svd');
    assert.equal(configuration.rtos, 'FreeRTOS');
    assert.deepEqual(configuration.swoConfig, {
        enabled: true, cpuFrequency: 72_000_000, swoFrequency: 2_000_000, source: 'probe'
    });
    assert.notEqual(configuration.swoConfig, swoConfig);
    assert.equal(configuration.runToEntryPoint, 'main');
    assert.equal(configuration.breakAfterReset, undefined);
});

test('createDebugConfiguration omits blank optional settings and preserves attach defaults', () => {
    const configuration = createDebugConfiguration(baseOptions({
        request: 'attach',
        svdFile: '   ',
        rtos: '',
        runToEntryPoint: '  '
    }));
    assert.deepEqual(configuration, {
        name: 'Keil Utilities: Debug',
        type: 'cortex-debug',
        request: 'attach',
        cwd: 'C:\\work',
        executable: 'build/app.elf',
        servertype: 'jlink',
        device: 'STM32F103C8',
        loadFiles: []
    });
    assert.equal('svdFile' in configuration, false);
    assert.equal('rtos' in configuration, false);
    assert.equal('runToEntryPoint' in configuration, false);
    assert.equal('swoConfig' in configuration, false);
});
