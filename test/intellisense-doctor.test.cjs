const assert = require('node:assert/strict');
const { test } = require('node:test');

const { diagnoseIntellisense, formatDoctorFindings } = require('../out/src/features/intellisenseDoctor');

test('reports missing include and forced-include paths as errors', () => {
    const findings = diagnoseIntellisense([
        'file: C:\\project\\.vscode\\c_cpp_properties.json',
        'configurations: Keil Utility',
        'includePath: 2',
        '  ok   C:\\keil\\include',
        '  MISS C:\\project\\missing',
        '  MISS forced C:\\project\\config.h',
        'compilerPath: C:\\keil\\armclang.exe',
    ]);
    assert.deepEqual(findings.map(finding => [finding.code, finding.path]), [
        ['missing-path', 'C:\\project\\missing'],
        ['missing-path', 'forced C:\\project\\config.h'],
    ]);
    assert.equal(findings.every(finding => finding.severity === 'error'), true);
});

test('detects an unreadable or empty configuration', () => {
    assert.deepEqual(diagnoseIntellisense(['cannot read C:\\project\\.vscode\\c_cpp_properties.json: FileNotFound']).map(f => f.code),
        ['config-unreadable']);
    assert.deepEqual(diagnoseIntellisense(['configurations: (none)']).map(f => f.code), ['no-configurations']);
});

test('warns about missing compiler, includes and a cpptools provider override', () => {
    const findings = diagnoseIntellisense([
        'includePath: 0',
        'compilerPath: (none)',
        'C_Cpp.default.configurationProvider: "ms-vscode.cpptools"',
    ]);
    assert.deepEqual(findings.map(f => f.code), ['no-includes', 'no-compiler', 'provider-override']);
    assert.match(formatDoctorFindings(findings).join('\n'), /^WARN {2}no-includes/m);
});

test('deduplicates repeated findings and accepts a healthy report', () => {
    const repeated = diagnoseIntellisense(['  MISS C:\\missing', '  MISS C:\\missing']);
    assert.equal(repeated.length, 1);
    assert.deepEqual(diagnoseIntellisense([
        'configurations: Keil Utility',
        'includePath: 1',
        '  ok   C:\\keil\\include',
        'compilerPath: C:\\keil\\armclang.exe',
        'C_Cpp.default.configurationProvider: null',
    ]), []);
});