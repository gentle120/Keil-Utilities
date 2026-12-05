const assert = require('node:assert/strict');
const { test } = require('node:test');

const { formatRteReport } = require('../out/src/features/rteReport');

test('reports packages, component identities and missing packs', () => {
    const lines = formatRteReport({
        includePath: ['C:\\packs\\include'],
        defines: ['DEBUG'],
        forcedInclude: ['C:\\packs\\RTE_Components.h'],
        unresolved: ['ARM::CMSIS:5.9.0'],
        packages: [{
            vendor: 'Keil', name: 'STM32F4xx_DFP', version: '2.17.0',
            components: [
                { className: 'Device', group: 'Startup', sub: 'Startup' },
                { className: 'CMSIS', group: 'RTOS2', sub: 'Keil RTX5' },
            ],
        }],
    });
    assert.deepEqual(lines, [
        'Keil::STM32F4xx_DFP 2.17.0',
        '  - Device / Startup / Startup',
        '  - CMSIS / RTOS2 / Keil RTX5',
        'UNRESOLVED ARM::CMSIS:5.9.0',
        'include paths: 1',
        'defines: 1',
        'forced includes: 1',
    ]);
});

test('describes an empty RTE selection and device-only packs', () => {
    assert.deepEqual(formatRteReport({ includePath: [], defines: [], unresolved: [], packages: [] }), [
        'No RTE components are selected for this target.',
        'include paths: 0',
        'defines: 0',
        'forced includes: 0',
    ]);
    const lines = formatRteReport({
        includePath: [], defines: [], unresolved: [],
        packages: [{ vendor: 'Keil', name: 'MCB', version: '1.0', components: [] }],
    });
    assert.equal(lines[1], '  (device pack, no component instances)');
});