const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { keilPathKey } = require('../out/src/KeilProjectDocument');
const { exclusiveProjectFolders, discoverFromWorkspaceRoots, planProjectFolders,
    forgetRemovedProjectFolders } = require('../out/src/projectRoots');
const { FirmwareHistory, readFirmware, sameFirmware, targetFirmware } = require('../out/src/artifacts');
const { parseBuildLog } = require('../out/src/buildLog');
require('./debug-readiness-regression.cjs');

const root = name => path.resolve(os.tmpdir(), 'keil-folder-plan', name);
const board = parent => path.join(root(parent), 'MDK-ARM', 'Board.uvprojx');

test('an existing user root covers projects without adding a child root', () => {
    assert.deepEqual(planProjectFolders([root('User')], new Set(), [board('User/Board')]),
        { add: [], remove: [] });
});

test('a native workspace membership replacement removes only its obsolete managed root', () => {
    const existing = [root('Original'), root('A'), root('B')];
    const owned = new Set([keilPathKey(root('A')), keilPathKey(root('B'))]);
    const projectB = board('B');
    assert.equal(discoverFromWorkspaceRoots(projectB, existing, owned), false,
        'a managed Explorer root cannot silently turn an old member into an independent project');
    assert.equal(discoverFromWorkspaceRoots(projectB, [...existing, root('.')], owned), true,
        'a wider user-owned root still discovers what it opened');
    assert.deepEqual(planProjectFolders(existing, owned, [board('A'), board('C')]),
        { add: [root('C')], remove: [root('B')] });
    assert.deepEqual(planProjectFolders(existing, owned, [board('A'), root('B/Independent.uvprojx')]),
        { add: [], remove: [] });
});

test('a replaced workspace root is not reclaimed after a manual removal and re-add', () => {
    const owned = new Set([keilPathKey(root('B'))]);
    const detached = new Set();
    forgetRemovedProjectFolders(owned, detached, [root('B')], [board('B')]);
    assert.deepEqual(planProjectFolders([root('Original')], owned, [board('B')], detached), { add: [], remove: [] });
    assert.deepEqual(planProjectFolders([root('Original'), root('B')], owned, []), { add: [], remove: [] });
});

test('an imported parent replaces a narrow managed root without removing any user roots', () => {
    const owned = new Set([keilPathKey(root('Board/MDK-ARM'))]);
    assert.deepEqual(planProjectFolders([root('Board/MDK-ARM'), root('Board/Other')], owned, [board('Board')]),
        { add: [root('Board')], remove: [root('Board/MDK-ARM')] });
});

test('explicit exit removes its own Explorer roots without removing a shared or unrelated folder', () => {
    const folders = [root('Parent'), root('Parent/Board'), root('Parent/Board/MDK-ARM'), root('Notes')];
    assert.deepEqual(exclusiveProjectFolders(folders, board('Parent/Board'), [board('Parent/Other')]),
        folders.slice(1, 3));
    assert.deepEqual(exclusiveProjectFolders(folders, board('Parent/Board'), [board('Parent/Board/Child')]),
        [folders[2]], 'keep the source root covering an open child project');
});

test('build provenance is scoped to file identity, target and project settings', async t => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-firmware-'));
    t.after(() => fs.rm(folder, { recursive: true, force: true }));
    const image = path.join(folder, 'demo.elf');
    const history = new FirmwareHistory();
    await fs.writeFile(image, 'external image');
    const residual = await readFirmware(image);
    assert.equal(history.provenance('A', residual), 'unknown');
    history.recordBuild('A', residual, residual, true);
    assert.equal(history.provenance('A', residual), 'unknown', 'an unchanged early artifact is not verified by an up-to-date build');

    await fs.writeFile(image, 'built by A');
    await fs.utimes(image, 1_700_000_000, 1_700_000_000);
    const first = await readFirmware(image);
    history.recordBuild('A', residual, first, true);
    assert.equal(history.provenance('A', first), 'recent');
    assert.equal(history.provenance('B', first), 'old');
    const restored = new FirmwareHistory();
    restored.restore(history.snapshot());
    assert.equal(restored.provenance('A', first), 'recent', 'confirmed provenance survives an extension restart');
    assert.equal(restored.provenance('B', first), 'old');

    await fs.writeFile(image, 'built by B');
    await fs.utimes(image, 1_700_000_005, 1_700_000_005);
    const second = await readFirmware(image);
    history.recordBuild('B', first, second, true);
    assert.equal(history.provenance('A', second), 'old');
    assert.equal(history.provenance('B', second), 'recent');
    history.recordBuild('B', second, second, false);
    assert.equal(history.provenance('B', second), 'old', 'failed builds cannot vouch for remaining output');
    history.recordBuild('B', second, second, true);
    assert.equal(history.provenance('B', second), 'old', 'an unchanged subsequent build cannot clear a failed build');

    await fs.writeFile(image, 'overwritten after confirmation');
    const replaced = await readFirmware(image);
    assert.equal(sameFirmware(second, replaced), false);
    assert.equal(history.provenance('B', replaced), 'old');
});

test('native programming uses the actual configured executable and not a listing or neighboring HEX', () => {
    const project = { path: board('Board') };
    const executable = path.join(path.dirname(project.path), 'Objects', 'custom.elf');
    assert.equal(targetFirmware(project, { product: 'ARM', executable }, 'uv4'), executable);
    assert.equal(targetFirmware(project, { product: 'ARM', executable }, 'pyocd'), executable);
    assert.equal(targetFirmware(project, { product: 'ARM', output: { directory: 'Objects\\', name: 'custom', hex: true } }, 'uv4'), undefined);
    assert.equal(targetFirmware(project, { product: 'C251', output: { directory: 'Objects\\', name: 'legacy', hex: true } }, 'uv4'),
        path.join(path.dirname(project.path), 'Objects', 'legacy'));
});

test('an external native downloader cannot claim the project executable as its input', () => {
    const project = { path: board('Board') };
    const executable = path.join(path.dirname(project.path), 'Objects', 'custom.elf');
    const target = { product: 'ARM', executable, externalFlash: true };
    assert.equal(targetFirmware(project, target, 'uv4'), undefined);
    assert.equal(targetFirmware(project, target, 'pyocd'), executable);
});

test('keeps native ARM linker errors and compiler facts without inventing source locations', () => {
    const compilerPath = 'C:\\Keil v5\\ARM\\ARMCLANG\\Bin';
    const linker = '.\\Objects\\Board.axf: Error: L6218E: Undefined symbol entry (referred from startup.o).';
    const builtin = '<built-in>:1:1: error: invalid target feature';
    const report = parseBuildLog(path.dirname(board('ARM')), [
        `*** Using Compiler 'V6.22', folder: '${compilerPath}'`,
        'Build target \'Debug\'',
        'src/main.c:5:4: warning: unused variable [-Wunused-variable]',
        linker,
        builtin,
        'Finished: 0 information, 0 warning and 1 error messages.',
        '".\\Objects\\Board.axf" - 2 Error(s), 1 Warning(s).'
    ].join('\r\n'));
    assert.deepEqual(report.compiler, { version: 'V6.22', path: compilerPath });
    assert.deepEqual(report.messages, [linker, builtin]);
    assert.deepEqual(report.diagnostics.map(entry => [entry.severity, entry.line, entry.column]), [['warning', 4, 3]]);
    assert.equal(report.errors, 2);
    assert.equal(report.warnings, 1);
});

test('retains 8051 linker messages and their native continuation lines', () => {
    const error = '*** ERROR L127: UNRESOLVED EXTERNAL SYMBOL';
    const symbol = '    SYMBOL:  ?C_START';
    const module = '    MODULE:  .\\Objects\\STARTUP.obj (STARTUP)';
    const warning = 'BL51: *** WARNING L16: UNCALLED SEGMENT, IGNORED FOR OVERLAY PROCESS';
    const report = parseBuildLog(path.dirname(board('8051')), [
        'C51 COMPILER V9.60.0.0, COMPILATION OF MODULE MAIN',
        '*** ERROR C141 IN LINE 4 OF .\\src\\main.c: syntax error',
        error, symbol, module, 'compiling serial.c...', warning,
        '"Objects\\Board" - 2 Error(s), 1 Warning(s).'
    ].join('\r\n'));
    assert.deepEqual(report.compiler, { version: 'V9.60.0.0' });
    assert.deepEqual(report.messages, [[error, symbol, module].join('\n'), warning]);
    assert.equal(report.diagnostics.length, 1);
    assert.equal(report.errors, 2);
    assert.equal(report.warnings, 1);
});

test('retains the native missing ARM compiler explanation without producing source diagnostics', () => {
    const missing = "*** Target 'Debug' uses ARM-Compiler 'V5.06 update 7' which is not available.";
    const aborted = '*** Build aborted.';
    const report = parseBuildLog(path.dirname(board('No compiler')), [
        missing, '*** Please review the installed ARM Compiler Versions:', aborted
    ].join('\r\n'));
    assert.deepEqual(report.messages, [missing, aborted]);
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.hasTotals, false);
    assert.equal(report.errors, 0, 'native messages alone do not change build admission counters');
});

test('bounds unlocated message volume without inventing build totals or a compiler version', () => {
    const report = parseBuildLog(path.dirname(board('Bounded')),
        Array.from({ length: 80 }, (_, index) => `Error: L6218E: symbol ${index} ${'a'.repeat(3000)}`).join('\n'));
    assert.match(report.messages[0], /^Error: L6218E: symbol 0 /);
    assert(report.messages.length > 1 && report.messages.length <= 12);
    assert(report.messages.every(message => message.length <= 512));
    assert.equal(report.compiler, undefined);
    assert.equal(report.hasTotals, false);
    assert.equal(report.errors, 0, 'presentation-only messages do not alter the existing build admission counts');
});

test('persisted firmware history keeps the newest records only', () => {
    const history = new FirmwareHistory();
    for (let index = 0; index < 300; index += 1) {
        const path = `C:/images/demo-${index}.axf`;
        history.recordBuild('A', { path, stamp: 'before' }, { path, stamp: 'after' }, true);
    }
    const snapshot = history.snapshot();
    assert.equal(snapshot.length, 256, 'workspace state stays bounded across removed projects');
    const restored = new FirmwareHistory();
    restored.restore(snapshot);
    assert.equal(restored.provenance('A', { path: 'C:/images/demo-299.axf', stamp: 'after' }), 'recent');
    assert.equal(restored.provenance('A', { path: 'C:/images/demo-0.axf', stamp: 'after' }), 'unknown',
        'the oldest record was pruned');
});

test('persisted firmware history retains null tombstones across restore', () => {
    const history = new FirmwareHistory();
    const file = { path: 'C:/images/cleaned.axf', stamp: 'before' };
    history.recordBuild('A', file, undefined, false);
    assert.equal(history.provenance('A', file), 'old');
    const restored = new FirmwareHistory();
    restored.restore(history.snapshot());
    assert.equal(restored.provenance('A', file), 'old');
});
