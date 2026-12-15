const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { captureReportMemory, collectReportData, memoryCapacity } = require('../out/src/buildReportData');
const { parseBuildLog } = require('../out/src/buildLog');
const { reportEntrySummary } = require('../out/src/report/protocol');
const { keilPathKey } = require('../out/src/KeilProjectDocument');
const { mapTotals, parseMapText, readMapReport } = require('../out/src/mapFile');

test('failure triage prioritizes errors without moving compile unit links and suggests fixes in both languages', () => {
    const { diagnosticHint } = require('../out/src/report/protocol');
    const { webviewMessages } = require('../out/src/webviewText');
    const data = {
        build: { result: 'failed', errors: 1, warnings: 1 },
        toolMessages: [{ severity: 'warning', message: '*** WARNING L16: UNCALLED SEGMENT' }],
        diagnostics: [{ severity: 'error', code: '#20', file: 'main.c', message: 'identifier "foo" is undefined' }]
    };
    const entries = reportEntrySummary(data).entries;
    assert.equal(entries[0], data.diagnostics[0]);
    const key = diagnosticHint(entries[0]);
    assert.match(webviewMessages('report', 'en')[key], /declar/i);
    assert.match(webviewMessages('report', 'zh-cn')[key], /声明/);
    for (const [message, hint] of [
        ['demo.axf: Error: L6218E: Undefined symbol missing', /definition/i],
        ['*** ERROR L107: ADDRESS SPACE OVERFLOW\nSPACE: DATA', /DATA/],
        ['fatal error: "board.h" file not found', /include/i],
        ['Error: L6200E: Symbol foo multiply defined', /duplicate/i]
    ]) assert.match(webviewMessages('report', 'en')[diagnosticHint({ severity: 'error', message })], hint);
    assert.equal(diagnosticHint({ severity: 'error', message: 'unknown error' }), undefined);
});

test('report warning threshold respects zero, validates configuration and includes scoped history', async t => {
    const { input } = await reportFixture(t);
    const { capacityWarning } = require('../out/src/report/protocol');
    const { BuildHistoryStore } = require('../out/src/features/buildHistory');
    const history = new BuildHistoryStore(path.join(path.dirname(input.project.path), 'history.jsonl'));
    await history.record({ projectPath: input.project.path, target: input.target.name, action: 'build', started: 123, status: 'failed' });
    const data = await collectReportData(input, undefined, { history, capacityWarningPercent: 75 });
    assert.deepEqual(data.history?.map(row => row.started), [123]);
    assert.equal(capacityWarning(75, 100, data.capacityWarningPercent), true);
    assert.equal(capacityWarning(74, 100, data.capacityWarningPercent), false);
    assert.equal(capacityWarning(99, 100, 0), false);
    assert.equal(capacityWarning(99, undefined, 90), false);
    assert.equal((await collectReportData(input, undefined, { capacityWarningPercent: -1 })).capacityWarningPercent, 90);
    assert.equal((await collectReportData(input, undefined, { capacityWarningPercent: 0 })).capacityWarningPercent, 0);
});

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

test('8051 targets report chip capacity from the same target options', async t => {
    const { input } = await reportFixture(t, {
        targets: `<Target><TargetName>Debug</TargetName>
            <Cpu>IRAM(0x0-0xFF) IROM(0x0-0x1FFF) CLOCK(12000000) CPUTYPE("STC89C52")</Cpu>
            <OnChipMemories>
                <XRAM><Type>0</Type><StartAddress>0x0</StartAddress><Size>0x200</Size></XRAM>
            </OnChipMemories>
        </Target>`,
        target: { product: 'C51', toolchain: 'C51', executable: path.join(os.tmpdir(), 'demo.hex') }
    });
    const data = await collectReportData(input, undefined);
    assert.deepEqual(data.capacity, { flash: 0x2000, ram: 0x100 });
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
        armRows(0x984)
    ].join('\n'));
    const report = await readMapReport(map);
    assert.equal(report.regions.find(region => region.id === 'ram')?.total, 0x5000);
    assert.equal(report.regions.find(region => region.id === 'rom')?.total, 0x10000);
});

test('an unsupported linker map does not imply zero usage', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-map-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const projectPath = path.join(root, 'demo.uvprojx');
    await fs.writeFile(projectPath, project(
        '<Target><TargetName>Debug</TargetName><Cpu>IROM(0x08000000,0x10000)</Cpu></Target>'
    ));
    await fs.writeFile(path.join(root, 'demo.map'), 'Unsupported map format');
    const result = await collectReportData({
        language: 'en', revision: 1,
        project: { name: 'demo', path: projectPath },
        target: { name: 'Debug', product: 'ARM', toolchain: 'ARMCC', executable: path.join(root, 'demo.axf') }
    }, undefined);
    assert.equal(result.memory?.format, 'unknown');
    assert.equal(result.memorySource, 'unavailable');
    assert.equal(result.listingIssue, 'unreadable');
    assert.equal(result.capacity?.flash, 0x10000);
    assert.equal(result.size, undefined);
});

test('a region-only ARM listing preserves limits without hiding Program Size or replacing the delta baseline', async t => {
    const { root, input, storage } = await reportFixture(t);
    const listing = path.join(root, 'demo.map');
    await fs.writeFile(listing, [
        'Image Symbol Table',
        'Load Region LR_APP (Base: 0x08000000, Size: 0x00000064, Max: 0x00000080, ABSOLUTE)'
    ].join('\n'));
    const capturedMemory = await captureReportMemory(input.project, input.target, storage);
    const log = 'Program Size: Code=98 RO-data=2 RW-data=0 ZI-data=16';
    const result = await collectReportData({ ...input, capturedMemory, report: parseBuildLog(root, log) }, storage);
    assert.deepEqual(result.memory?.regions, []);
    assert.deepEqual(result.memory?.linkerLimits, { flash: 128 });
    assert.equal(result.memorySource, 'log');
    assert.equal(result.size?.flash, 100);
    assert.equal(result.size?.ram, 16);
    await assert.rejects(fs.stat(storage.fsPath), { code: 'ENOENT' });
});

test('reports the actual ARM program sizes when a successful build has no listing', async t => {
    const { root, input, storage } = await reportFixture(t);
    const log = 'Program Size: Code=232 RO-data=18 RW-data=6 ZI-data=512\n"demo.axf" - 0 Error(s), 0 Warning(s).';
    const capturedMemory = await captureReportMemory(input.project, input.target, storage, new Set());
    const result = await collectReportData({
        ...input, log, capturedMemory, report: parseBuildLog(root, log)
    }, storage);
    assert.equal(result.build.result, 'success');
    assert.equal(result.memory, undefined);
    assert.deepEqual(result.size, { kind: 'arm', code: 232, ro: 18, rw: 6, zi: 512, flash: 256, ram: 518 });
});

function armRows(flash) {
    const code = flash - 2;
    return [
        'Image component sizes',
        '',
        '      Code (inc. data)   RO Data    RW Data    ZI Data      Debug   Object Name',
        `        ${code}          2         2          0          0       2087   demo.o`,
        '',
        '      Code (inc. data)   RO Data    RW Data    ZI Data      Debug',
        `        ${code}          2         2          0          0       2087   Grand Totals`,
        ''
    ].join('\n');
}

async function reportFixture(t, options = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-report-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const projectPath = path.join(root, 'demo.uvprojx');
    await fs.writeFile(projectPath, project(options.targets || '<Target><TargetName>Debug</TargetName><Cpu>IROM(0x8000000,0x400)</Cpu></Target>'));
    const target = {
        name: 'Debug', product: 'ARM', toolchain: 'AC5', executable: path.join(root, 'demo.axf'),
        groups: [], output: { name: 'demo', directory: '' }, ...options.target
    };
    const input = { language: 'en', revision: 1, project: { name: 'demo', path: projectPath }, target };
    return { root, input, storage: { fsPath: path.join(root, 'storage') } };
}

test('reports unlocated linker errors with their continuation lines and without invented locations', async t => {
    const { root, input } = await reportFixture(t);
    for (const message of [
        'demo.axf: Error: L6218E: Undefined symbol missing (referred from main.o).',
        '*** ERROR L107: ADDRESS SPACE OVERFLOW\n    SPACE: DATA\n    LENGTH: 0008H'
    ]) {
        const log = `linking...\n${message}\n"demo.axf" - 1 Error(s), 0 Warning(s).`;
        const data = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
        assert.deepEqual(data.toolMessages, [{ severity: 'error', message }]);
        assert.deepEqual(data.diagnostics, []);
        assert.equal(data.build.errors, 1);
    }
});

test('mixed tool messages preserve source indexes, original totals and the bounded log', async t => {
    const { root, input } = await reportFixture(t);
    const warning = 'error.axf: Warning: L1234W: message mentions an error';
    const log = [
        'compiling main.c...', 'main.c:3:4: error: bad expression', 'linking...', warning,
        'x'.repeat(410 * 1024), '*** Build aborted.', '"demo.axf" - 1 Error(s), 1 Warning(s).'
    ].join('\n');
    const data = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
    assert.deepEqual(data.toolMessages, [
        { severity: 'warning', message: warning }, { severity: 'error', message: '*** Build aborted.' }
    ]);
    assert.equal(data.build.errors, 1);
    assert.equal(data.build.warnings, 1);
    assert.deepEqual(data.units[0].diagnostics, [0]);
    assert.equal(data.diagnostics[0].line, 3);
    assert.equal(data.diagnostics[0].column, 4);
    assert.equal(data.log.truncated, true);
    assert.ok(data.log.text.startsWith('compiling main.c...') && data.log.text.endsWith('1 Warning(s).'));
});

test('logs without totals distinguish exactly twelve messages from a truncated tool summary', async t => {
    const { root, input } = await reportFixture(t);
    const twelve = Array.from({ length: 12 }, (_, index) => `Warning: L1234W: warning ${index}`).join('\n');
    for (const [extra, incomplete] of [['Build Time Elapsed: 00:00:01', false], ['Error: missing symbol', true]]) {
        const log = `${twelve}\n${extra}`;
        const data = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
        assert.equal(data.build.hasTotals, false);
        assert.equal(data.toolMessages.length, 12);
        assert.equal(reportEntrySummary(data).incomplete, incomplete);
    }
    const log = `*** ERROR L107: ADDRESS SPACE OVERFLOW\n    FILE: ${'x'.repeat(520)}`;
    const data = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
    assert.equal(data.toolMessages[0].message.length, 512);
    assert.equal(reportEntrySummary(data).incomplete, true);
});

test('reads ARM object rows and grand totals across the armlink six-column subsections', () => {
    const map = parseMapText('demo.map', [
        'Image component sizes',
        '',
        '      Code (inc. data)   RO Data    RW Data    ZI Data      Debug   Object Name',
        '        16          2          5          3          7       2087   src\\audit.o',
        '',
        '      Code (inc. data)   RO Data    RW Data    ZI Data      Debug   Library Member Name',
        '         2          2          1          0          0         17   memcpy.o',
        '',
        '      Code (inc. data)   RO Data    RW Data    ZI Data      Debug   Library Name',
        '         2          2          1          0          0         17   c_w.l',
        '',
        '================================================================================',
        '        18          4          6          4          9       2104   Grand Totals'
    ].join('\n'));
    assert.deepEqual(map.modules.map(({ name, code, ro, rw, zi, total }) => [name, code, ro, rw, zi, total]), [
        ['src/audit.o', 16, 5, 3, 7, 31],
        ['memcpy.o', 2, 1, 0, 0, 3]
    ]);
    assert.deepEqual(mapTotals(map), { code: 18, ro: 6, rw: 4, zi: 9, flash: 28, ram: 13 });
});

test('reporting keeps linker limits separate from the full chip capacity', async t => {
    const { root, input } = await reportFixture(t);
    await fs.writeFile(path.join(root, 'demo.map'), [
        'Load Region LR_APP (Base: 0x08000000, Size: 0x00000064, Max: 0x00000080, ABSOLUTE)',
        'Execution Region ER_APP (Exec base: 0x08000000, Load base: 0x08000000, Size: 0x00000064, Max: 0x00000080, ABSOLUTE)',
        'Execution Region RW_DATA (Exec base: 0x20000000, Load base: 0x08000064, Size: 0x00000008, Max: 0x00000040, ABSOLUTE)',
        'Load Region LR_SCRATCH (Base: 0x20001000, Size: 0x00000010, Max: 0x00001000, ABSOLUTE)',
        'Execution Region ER_SCRATCH (Exec base: 0x20001000, Load base: 0x20001000, Size: 0x00000010, Max: 0x00000100, ABSOLUTE)',
        armRows(100)
    ].join('\n'));
    const result = await collectReportData(input, undefined);
    assert.equal(result.capacity?.flash, 1024);
    assert.equal(result.memory?.regions.find(region => region.id === 'rom').used, 100);
    assert.equal(result.memory?.regions.find(region => region.id === 'rom').total, 128);
    assert.equal(result.memory?.regions.find(region => region.id === 'ram').total, 0x140);
});

test('legacy log data uses byte and bit counts, consistent with BL51 segments', async t => {
    const { root, input } = await reportFixture(t, { target: { product: 'C51', toolchain: 'C51' } });
    const log = 'Program Size: data=12.3 xdata=0 code=78';
    const result = await collectReportData({ ...input, report: parseBuildLog(root, log), log }, undefined);
    assert.equal(result.size.data, 12.375);
});

test('reads register allocations and fractional bit segments in a legacy BL51 listing', () => {
    const report = parseMapText('demo.m51', [
        'LINK MAP OF MODULE: DEMO (DEMO)',
        'TYPE    BASE      LENGTH    RELOCATION   SEGMENT NAME',
        'REG     0000H     0008H     ABSOLUTE     "REG BANK 0"',
        'DATA    0008H     0014H     UNIT         _DATA_GROUP_',
        'BIT     0020H.0   0001H.1   UNIT         _BIT_GROUP_',
        'CODE    0000H     0003H     ABSOLUTE',
        'OVERLAY MAP OF MODULE: DEMO (DEMO)'
    ].join('\n'));
    assert.equal(report.format, 'm51');
    const ram = report.regions.find(region => region.id === 'ram');
    assert.equal(ram.used, 29.125);
    assert.deepEqual(ram.segments, [{ label: 'REG', size: 8 }, { label: 'DATA', size: 20 }, { label: 'BIT', size: 1.125 }]);
});

test('loads .m251 listings and reads L251 segments without including gaps', async t => {
    const { root, input } = await reportFixture(t, { target: { product: 'C251', toolchain: 'C251' } });
    const listing = path.join(root, 'demo.m251');
    await fs.writeFile(listing, [
        'L251 LINKER/LOCATER V4.66.93.0',
        'MEMORY MAP OF MODULE:  DEMO (DEMO)',
        'START     STOP      LENGTH    ALIGN  RELOC    MEMORY CLASS   SEGMENT NAME',
        '000000H   000007H   000008H   ---    AT..     DATA           "REG BANK 0"',
        '000008H   00001BH   000014H   BYTE   UNIT     EDATA          ?ED?DEMO',
        '00001CH   007FFFH   007FE4H   ---    ---      **GAP**',
        '008000H   00800AH   00000BH   BYTE   UNIT     NCONST         ?NC?DEMO',
        'FF0000H   FF0018H   000019H   BYTE   INSEG    CODE           ?PR?MAIN?DEMO'
    ].join('\n'));
    const result = await collectReportData(input, undefined);
    assert.equal(result.memory?.source, listing);
    assert.deepEqual(result.memory.regions.map(({ id, used }) => [id, used]), [['rom', 36], ['ram', 28]]);
    assert.equal(result.memory.sections.length, 4);
    assert.ok(result.notes.every(note => !note.includes('no linker listing')));
});

test('C251 segment names are decoded and wrapped names are joined for the memory tree', () => {
    const report = parseMapText('demo.m251', [
        'L251 LINKER/LOCATER V4.66.93.0',
        'MEMORY MAP OF MODULE:  DEMO (DEMO)',
        'START     STOP      LENGTH    ALIGN  RELOC    MEMORY CLASS   SEGMENT NAME',
        '000000H   000007H   000008H   ---    AT..     DATA           "REG BANK 0"',
        '000008H   00001BH   000014H   BYTE   UNIT     EDATA          ?ED?DEMO',
        'FF0000H   FF0018H   000019H   BYTE   INSEG    CODE           ?PR?MAIN?DEMO',
        'FF0019H   FF002AH   000012H   BYTE   INSEG    CODE           ?PR?LONG_FUNCTION_NAME_THAT_WRAPS?DEM',
        '                                                          -O',
        'FF002BH   FF0030H   000006H   BYTE   INSEG    CODE           ?C?LIB_CODE',
        '010000H   0107FFH   000800H   BYTE   UNIT     XDATA          ?STACK'
    ].join('\n'));
    assert.deepEqual(report.nodes.rom.map(node => node.name),
        ['MAIN (DEMO)', 'LONG_FUNCTION_NAME_THAT_WRAPS (DEMO)', 'LIB_CODE']);
    assert.equal(report.nodes.ram[0].name, 'STACK');
    assert.equal(report.sections.find(section => section.name === 'MAIN (DEMO)')?.size, 25);
});

test('only a report without a build attempt can read an unverified listing from disk', async t => {
    const { root, input, storage } = await reportFixture(t);
    const missing = await collectReportData(input, storage);
    assert.equal(missing.memorySource, 'unavailable');
    assert.equal(missing.listingIssue, 'missing');
    await fs.writeFile(path.join(root, 'demo.map'), armRows(100));
    for (const status of ['failed', 'cancelled', 'running', 'success']) {
        const build = { status, started: 1797120000000 };
        const data = await collectReportData({ ...input, build }, storage);
        assert.equal(data.memory, undefined);
        assert.equal(data.size, undefined);
        assert.equal(data.memorySource, 'unavailable');
        assert.equal(data.listingIssue, undefined);
        assert.equal(data.build.at, build.started);
    }
    const other = await captureReportMemory(input.project, { ...input.target, name: 'Release' }, undefined);
    for (const attempt of [{ capturedMemory: other }, { log: 'compiling main.c...' }, { report: parseBuildLog(root, '') }]) {
        const data = await collectReportData({ ...input, ...attempt }, storage);
        assert.equal(data.memorySource, 'unavailable');
        assert.equal(data.memory, undefined);
        assert.equal(data.size, undefined);
    }
    const disk = await collectReportData({ ...input, log: '' }, storage);
    assert.equal(disk.memorySource, 'disk');
    assert.equal(disk.memory.regions[0].used, 100);
    assert.equal(disk.memory.regions[0].delta, undefined);
    await assert.rejects(fs.stat(storage.fsPath), { code: 'ENOENT' });
});

test('captured, verified reused and log-only sizes remain separate when the file on disk changes', async t => {
    const { root, input } = await reportFixture(t);
    const file = path.join(root, 'demo.map');
    await fs.writeFile(file, armRows(100));
    const build = { status: 'success', started: 1797120000000 };
    const snapshot = await captureReportMemory(input.project, input.target, undefined);
    await fs.writeFile(file, armRows(900));
    const capture = await collectReportData({ ...input, build, capturedMemory: snapshot }, undefined);
    assert.equal(capture.memorySource, 'captured');
    assert.equal(capture.memory.regions[0].used, 100);
    const reuse = await collectReportData({ ...input, build, capturedMemory: { ...snapshot, reused: true } }, undefined);
    assert.equal(reuse.memorySource, 'reused');
    assert.equal(reuse.memory.regions[0].used, 100);
    assert.equal(reuse.memory.regions[0].delta, undefined);
    const log = 'Program Size: Code=240 RO-data=16 RW-data=0 ZI-data=32';
    const data = await collectReportData({ ...input, build, log, report: parseBuildLog(root, log) }, undefined);
    assert.equal(data.memorySource, 'log');
    assert.equal(data.size.flash, 256);
    assert.equal(data.memory, undefined);
});

test('a build without ownership of a shared listing does not capture it or write a baseline', async t => {
    const { root, input, storage } = await reportFixture(t);
    const listing = path.join(root, 'demo.map');
    await fs.writeFile(listing, armRows(100));
    const capturedMemory = await captureReportMemory(input.project, input.target, storage, new Set());
    const result = await collectReportData({ ...input, capturedMemory }, storage);
    assert.equal(result.memory, undefined);
    assert.equal(result.memorySource, 'unavailable');
    await assert.rejects(fs.stat(storage.fsPath), { code: 'ENOENT' });
    await fs.writeFile(listing, armRows(120));
    const firstBuild = await captureReportMemory(input.project, input.target, storage, new Set([keilPathKey(listing)]));
    assert.equal(firstBuild.map.regions.find(region => region.id === 'rom').used, 120);
    assert.equal(firstBuild.previous, undefined);
});

test('captures the verified listing beside a nested target image', async t => {
    const { root, input, storage } = await reportFixture(t);
    const imageDirectory = path.join(root, 'Objects', 'Nested');
    const listingDirectory = path.join(root, 'Listings');
    await Promise.all([fs.mkdir(imageDirectory, { recursive: true }), fs.mkdir(listingDirectory)]);
    input.target = {
        ...input.target, executable: path.join(imageDirectory, 'firmware.axf'), listing: listingDirectory,
        output: { name: 'Nested\\firmware', directory: 'Objects\\' }
    };
    const map = path.join(imageDirectory, 'firmware.map');
    await fs.writeFile(map, armRows(120));
    const capturedMemory = await captureReportMemory(input.project, input.target, storage, new Set([keilPathKey(map)]));
    const result = await collectReportData({ ...input, capturedMemory }, storage);
    assert(result.artifacts.some(file => file.path === map));
    assert.equal(result.memory?.source, map);
    assert.equal(result.memory?.regions.find(region => region.id === 'rom')?.used, 120);
});

for (const [detail, text] of [
    ['linker limits only', 'Load Region LR_APP (Base: 0x08000000, Size: 0x00000064, Max: 0x00000080, ABSOLUTE)'],
    ['grand totals only', '98 2 2 0 0 2087 Grand Totals']
]) {
    test(`a listing with ${detail} does not hide object details in a second listing`, async t => {
        const { root, input } = await reportFixture(t);
        const listingDirectory = path.join(root, 'Listings');
        await fs.mkdir(listingDirectory);
        input.target.listing = listingDirectory;
        const complete = path.join(root, 'demo.map');
        await fs.writeFile(path.join(listingDirectory, 'demo.map'), text);
        await fs.writeFile(complete, armRows(120));
        const result = await collectReportData(input, undefined);
        assert.equal(result.memory?.source, complete);
        assert.equal(result.memory?.regions.find(region => region.id === 'rom')?.used, 120);
    });
}

test('captures one immutable delta per build and keeps exact target names separate', async t => {
    const { root, input, storage } = await reportFixture(t);
    const first = { ...input.target, name: '\u8c03\u8bd5\u7532' };
    const second = { ...input.target, name: '\u8c03\u8bd5\u4e59' };
    const listing = path.join(root, 'demo.map');
    await fs.writeFile(listing, armRows(100));
    await captureReportMemory(input.project, first, storage);
    await fs.writeFile(listing, armRows(500));
    const firstSecondBuild = await captureReportMemory(input.project, second, storage);
    const firstSecondReport = await collectReportData({ ...input, target: second, capturedMemory: firstSecondBuild }, storage);
    assert.equal(firstSecondReport.memory.regions.find(region => region.id === 'rom').delta, undefined);
    await fs.writeFile(listing, armRows(120));
    const capturedMemory = await captureReportMemory(input.project, first, storage);
    const storagePath = path.join(storage.fsPath, 'builds');
    const files = await fs.readdir(storagePath);
    assert.equal(files.length, 2);
    const written = await Promise.all(files.map(async name => {
        const item = path.join(storagePath, name);
        return (await fs.stat(item, { bigint: true })).mtimeNs;
    }));
    await fs.writeFile(listing, armRows(900));
    for (let view = 0; view < 2; view++) {
        const result = await collectReportData({ ...input, target: first, capturedMemory }, storage);
        const rom = result.memory.regions.find(region => region.id === 'rom');
        assert.equal(rom.used, 120);
        assert.equal(rom.delta, 20);
        assert.equal(result.memory.modules[0].delta, 20);
    }
    const withoutDelta = await collectReportData({ ...input, target: first, capturedMemory }, storage, { memoryDelta: false });
    assert.equal(withoutDelta.memory.regions.find(region => region.id === 'rom').delta, undefined);
    assert.deepEqual(await Promise.all(files.map(async name =>
        (await fs.stat(path.join(storagePath, name), { bigint: true })).mtimeNs)), written);
});

test('a linker-only ARM failure marks the link phase failed, not the compile or post phases', async t => {
    const { root, input } = await reportFixture(t);
    const log = [
        'compiling main.c...',
        'linking...',
        'demo.axf: Error: L6218E: Undefined symbol missing (referred from main.o).',
        '"demo.axf" - 1 Error(s), 0 Warning(s).',
        'Build Time Elapsed: 00:00:01'
    ].join('\n');
    const result = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
    assert.equal(result.build.result, 'failed');
    assert.deepEqual(result.phases.map(phase => phase.status), ['ok', 'failed', 'unknown']);
});

test('filenames cannot change severity on a diagnostic with an invalid location', async t => {
    const { input, root } = await reportFixture(t);
    const log = 'warning.c:0:1: error: bad macro\nerror.c:3:0: warning: bad argument';
    const data = await collectReportData({ ...input, report: parseBuildLog(root, log), log }, undefined);
    assert.deepEqual(data.toolMessages.map(item => item.severity), ['error', 'warning']);
});

test('C51 compiler and post-build errors are not attributed to the linker', async t => {
    const { root, input } = await reportFixture(t);
    const compile = 'compiling main.c...\nC51: ERROR C123: internal compiler failure\n"demo" - 1 Error(s), 0 Warning(s).';
    const post = 'compiling main.c...\nlinking...\ncreating hex file from "demo"...\nfromelf: Error: cannot open image';
    for (const [log, expected] of [[compile, ['failed', 'unknown', 'unknown']], [post, ['ok', 'ok', 'failed']]]) {
        const result = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
        assert.deepEqual(result.phases.map(phase => phase.status), expected);
    }
});

test('diagnostics attach to the right compile units when source basenames match', async t => {
    const { root, input } = await reportFixture(t);
    const log = [
        'compiling "src\\one\\init.c"...',
        'src\\one\\init.c(4): warning: missing prototype',
        'compiling ./src/two/init.c...',
        `${path.join(root, 'src', 'two', 'init.c')}(7): error: undeclared function`,
        '"demo.axf" - 1 Error(s), 1 Warning(s).'
    ].join('\n');
    const result = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
    assert.deepEqual(result.units.map(unit => [unit.displayFile, unit.status, unit.diagnostics]), [
        ['src/one/init.c', 'warning', [0]],
        ['src/two/init.c', 'failed', [1]]
    ]);
    assert.equal(result.phases.find(phase => phase.id === 'link').status, 'unknown');
});

test('bare compiler banners with duplicate basenames stay distinct and exact diagnostics disambiguate them', async t => {
    const { root, input } = await reportFixture(t);
    input.target.groups = [{ files: [{ path: 'src/one/init.c' }, { path: 'src/two/init.c' }] }];
    const banners = 'compiling init.c...\ncompiling init.c...';
    const ambiguous = await collectReportData({ ...input, log: banners }, undefined);
    assert.equal(ambiguous.units.length, 2);
    assert.deepEqual(ambiguous.units.map(unit => unit.displayFile), ['init.c', 'init.c']);
    const log = `${banners}\nsrc\\two\\init.c(7): error: undeclared function`;
    const result = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
    assert.deepEqual(result.units.map(unit => [unit.displayFile, unit.status, unit.diagnostics]), [
        ['src/one/init.c', 'ok', []],
        ['src/two/init.c', 'failed', [0]]
    ]);
});
