const assert = require('node:assert/strict');
const test = require('node:test');

const { mapBrowserItems, mapSymbolItems } = require('../out/src/features/mapBrowser.js');

test('ARM symbol rows keep size, address, object and line, even for duplicate local names', () => {
    const entries = mapSymbolItems([
        'Image Symbol Table', '    Local Symbols',
        '    Symbol Name                  Value     Ov Type        Size  Object(Section)',
        '    handler                      0x0800009d   Thumb Code     6  drv A.o(.text)',
        '    foo.c                        0x00000000   Number         0  foo.o ABSOLUTE',
        '    handler                      0x08000151   Thumb Code    12  b.o(.text.handler)',
        '    Global Symbols',
        '    App::run(int, int)           0x0800015d   ARM Code      32  main.o(.text.main)',
        '    counter                      0x20000060   Data           4  data.o(.bss.counter)',
        'Memory Map of the image',
        '    skipped                      0x0800025d   Thumb Code    20  unrelated.o(.text)'
    ].join('\r\n'));
    assert.deepEqual(entries.map(e => e.line), [8, 6, 4, 9]);
    assert.match(entries[0].label, /App::run\(int, int\)/);
    assert.match(entries[0].description, /32 B.*0x0800015d/);
    assert.match(entries[2].detail, /drv A\.o\(\.text\)/);
    assert.equal(mapSymbolItems('name 0x08000001 Thumb Code 3 app.o(.text)').length, 0);
});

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
