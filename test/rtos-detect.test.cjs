const test = require('node:test');
const assert = require('node:assert/strict');
const { detectRtos } = require('../out/src/features/rtosDetect');

function target(overrides = {}) {
    return {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC6',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: 'C:\\workspace\\main.c' }] }],
        native: { paths: [], memory: [] },
        ...overrides
    };
}

test('detects FreeRTOS from RTE membership', () => {
    assert.equal(detectRtos(target({
        rte: [{ name: 'FreeRTOSConfig.h', path: 'C:\\packs\\FreeRTOSConfig.h', component: 'FreeRTOS' }]
    })), 'FreeRTOS');
});

test('detects RTX5 from its configuration source', () => {
    assert.equal(detectRtos(target({
        groups: [{ name: 'RTOS', files: [{ name: 'RTX_Config.c', path: 'C:\\workspace\\RTX_Config.c' }] }]
    })), 'RTX5');
});

test('detects ThreadX and Zephyr without matching ordinary source names', () => {
    assert.equal(detectRtos(target({
        groups: [{ name: 'App', files: [{ name: 'tx_api.c', path: 'C:\\workspace\\tx_api.c' }] }]
    })), 'ThreadX');
    assert.equal(detectRtos(target({
        groups: [{ name: 'zephyr', files: [{ name: 'main.c', path: 'C:\\workspace\\main.c' }] }]
    })), 'Zephyr');
    assert.equal(detectRtos(target({
        groups: [{ name: 'App', files: [{ name: 'myfreertoshelper.c', path: 'C:\\workspace\\myfreertoshelper.c' }] }]
    })), undefined);
});

test('leaves a plain target without an RTOS', () => {
    assert.equal(detectRtos(target()), undefined);
});