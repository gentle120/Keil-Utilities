const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { memoryCapacity } = require('../out/src/buildReportData');
const { readMapReport } = require('../out/src/mapFile');

function project(body) {
    return `<?xml version="1.0"?><Project><Targets>${body}</Targets></Project>`;
}

test('reads the hyphen range form used by uVision target options', () => {
    const text = project(`<Target><TargetName>car</TargetName>
        <Cpu>IRAM(0x20000000-0x20004FFF) IROM(0x8000000-0x800FFFF) CLOCK(8000000) CPUTYPE("Cortex-M3") TZ</Cpu>
    </Target>`);
    assert.deepEqual(memoryCapacity(text, 'car'), { flash: 0x10000, ram: 0x5000 });
});

test('still reads the comma size form', () => {
    const text = project(`<Target><TargetName>demo</TargetName>
        <Cpu>IRAM(0x20000000,0x00005000) IROM(0x08000000,0x00010000)</Cpu>
    </Target>`);
    assert.deepEqual(memoryCapacity(text, 'demo'), { flash: 0x10000, ram: 0x5000 });
});

test('falls back to per-bank Size elements when the Cpu string has no layout', () => {
    const text = project(`<Target><TargetName>banked</TargetName>
        <Cpu>CLOCK(8000000)</Cpu>
        <IRAM><StartAddress>0x20000000</StartAddress><Size>0x5000</Size></IRAM>
        <IROM><StartAddress>0x08000000</StartAddress><Size>0x10000</Size></IROM>
    </Target>`);
    assert.deepEqual(memoryCapacity(text, 'banked'), { flash: 0x10000, ram: 0x5000 });
});

test('scopes the layout to the requested target', () => {
    const text = project(`
        <Target><TargetName>first</TargetName><Cpu>IRAM(0x20000000,0x1000)</Cpu></Target>
        <Target><TargetName>second</TargetName><Cpu>IROM(0x08000000,0x8000)</Cpu></Target>`);
    assert.deepEqual(memoryCapacity(text, 'second'), { flash: 0x8000 });
});

test('keeps RW_IRAM capacity when the map also has execution regions', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-map-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const map = path.join(root, 'demo.map');
    await fs.writeFile(map, [
        '    *** Image component sizes ***',
        '',
        '    Execution Region ER_IROM1 (Exec base: 0x08000000, Load base: 0x08000000, Size: 0x00000984, Max: 0x00010000, ABSOLUTE)',
        '    Execution Region RW_IRAM1 (Exec base: 0x20000000, Load base: 0x08000984, Size: 0x00000670, Max: 0x00005000, ABSOLUTE)',
        ''
    ].join('\n'));
    const report = await readMapReport(map);
    assert.equal(report.regions.find(region => region.id === 'ram')?.total, 0x5000);
    assert.equal(report.regions.find(region => region.id === 'rom')?.total, 0x10000);
});
