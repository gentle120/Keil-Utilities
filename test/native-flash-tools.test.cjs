const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const { resolveNativeFlashExecutable } = require('../out/src/nativeFlash');

test('finds OpenOCD in its common Windows installation folder', { skip: process.platform !== 'win32' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'keil-openocd-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const executable = join(root, 'OpenOCD-0.12.0', 'bin', 'openocd.exe');
    mkdirSync(join(root, 'OpenOCD-0.12.0', 'bin'), { recursive: true });
    writeFileSync(executable, '');
    return resolveNativeFlashExecutable('openocd', '', {
        ProgramFiles: root,
        'ProgramFiles(x86)': join(root, 'missing-x86'),
        LOCALAPPDATA: join(root, 'missing-local'),
        PATH: ''
    }).then(found => assert.equal(found, executable));
});

test('finds J-Link in its common Windows installation folder', { skip: process.platform !== 'win32' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'keil-jlink-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const executable = join(root, 'SEGGER', 'JLink_V794', 'JLink.exe');
    mkdirSync(join(root, 'SEGGER', 'JLink_V794'), { recursive: true });
    writeFileSync(executable, '');
    return resolveNativeFlashExecutable('jlink', '', {
        ProgramFiles: root,
        'ProgramFiles(x86)': join(root, 'missing-x86'),
        PATH: ''
    }).then(found => assert.equal(found, executable));
});
