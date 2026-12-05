const assert = require('node:assert/strict');
const test = require('node:test');

const { cppcheckArguments, parseCppcheckXml, runCppcheck } = require('../out/src/features/cppcheck.js');

test('parses cppcheck errors with their first location', () => {
    const findings = parseCppcheckXml(`<?xml version="1.0"?>
<results version="2">
  <errors>
    <error id="uninitvar" severity="error" msg="Uninitialized variable: &quot;x&quot;">
      <location file="src/main.c" line="12" column="9"/>
    </error>
    <error id="unusedFunction" severity="style" msg="Unused function: helper">
      <location file="src/util.c" line="4"/>
    </error>
  </errors>
</results>`);
    assert.deepEqual(findings, [
        { file: 'src/main.c', line: 12, severity: 'error', id: 'uninitvar', message: 'Uninitialized variable: "x"' },
        { file: 'src/util.c', line: 4, severity: 'style', id: 'unusedFunction', message: 'Unused function: helper' }
    ]);
});

test('builds xml arguments with include paths, defines and files', () => {
    const args = cppcheckArguments({
        files: ['src/main.c'],
        includePaths: ['inc', ''],
        defines: ['DEBUG=1', ' ']
    });
    assert.ok(args.includes('--xml'));
    assert.ok(args.includes('--xml-version=2'));
    assert.ok(args.includes('--enable=warning,style,performance,portability'));
    assert.ok(args.includes('-Iinc'));
    assert.ok(args.includes('-DDEBUG=1'));
    assert.equal(args.at(-1), 'src/main.c');
    assert.equal(args.filter(arg => arg === '-I').length, 0);
});

test('returns no findings for an empty report', () => {
    assert.deepEqual(parseCppcheckXml('<results><errors/></results>'), []);
});

test('parses findings when cppcheck writes its XML report only to stderr', async () => {
    const xml = '<results version="2"><errors><error id="unusedFunction" severity="style" msg="Unused function">' +
        '<location file="src/main.c" line="12"/></error></errors></results>';
    const result = await runCppcheck(process.execPath,
        ['-e', `process.stderr.write(${JSON.stringify(xml)})`], process.cwd());

    assert.equal(result.stdout, '');
    assert.equal(result.stderr, xml);
    assert.deepEqual(parseCppcheckXml(result), [
        { file: 'src/main.c', line: 12, severity: 'style', id: 'unusedFunction', message: 'Unused function' }
    ]);
});

test('rejects a failed Cppcheck invocation instead of producing a clean report', async () => {
    await assert.rejects(runCppcheck(process.execPath, [
        '-e', 'process.stderr.write("could not find any input files"); process.exitCode = 1'
    ], process.cwd()), /could not find any input files/);
});

test('missing or incomplete XML cannot be reported as a clean analysis', () => {
    for (const stderr of ['cppcheck: no report', '<results version="2"><errors>', '<results><errors></results>']) {
        assert.throws(() => parseCppcheckXml({ stdout: '', stderr }), /Cppcheck.*XML/);
    }
    assert.deepEqual(parseCppcheckXml({
        stdout: 'Checking main.c...\n', stderr: 'note\n<results version="2"><errors/></results>\n'
    }), []);
});
