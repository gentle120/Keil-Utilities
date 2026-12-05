const assert = require('node:assert/strict');
const test = require('node:test');

const { mapBrowserItems } = require('../out/src/features/mapBrowser.js');

function report(overrides = {}) {
    return {
        format: 'armlink',
        source: 'firmware.map',
        regions: [],
        nodes: { ram: [], rom: [] },
        modules: [],
        sections: [],
        warnings: [],
        ...overrides
    };
}

test('orders modules by size and keeps sections separate', () => {
    const items = mapBrowserItems(report({
        modules: [
            { name: 'small.o', code: 1, ro: 0, rw: 0, zi: 0, total: 1 },
            { name: 'large.o', code: 10, ro: 5, rw: 2, zi: 3, total: 20 }
        ],
        sections: [
            { name: '.data', size: 200 },
            { name: '.text', size: 100, address: '0x08000000' }
        ]
    }));
    assert.deepEqual(items.map(item => item.label), [
        '$(symbol-module) large.o',
        '$(symbol-module) small.o',
        '$(symbol-array) .data',
        '$(symbol-array) .text'
    ]);
    assert.equal(items[0].description, '20 B · code 10 / ro 5 / rw 2 / zi 3');
    assert.equal(items[3].description, '100 B · 0x08000000');
});

test('drops empty entries and respects the limit', () => {
    const modules = Array.from({ length: 5 }, (_, index) => ({
        name: `m${index}.o`, code: index, ro: 0, rw: 0, zi: 0, total: index
    }));
    modules.push({ name: 'empty.o', code: 0, ro: 0, rw: 0, zi: 0, total: 0 });
    const items = mapBrowserItems(report({ modules }), 2);
    assert.equal(items.length, 2);
    assert.ok(items.every(item => !item.label.includes('empty.o')));
});