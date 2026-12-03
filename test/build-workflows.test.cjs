const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
    planWorkspaceBuild,
    runWorkspaceBuild,
    planSingleFileCompile,
    runSingleFileCompile,
    compileCommandsForTarget,
    writeCompilationDatabase,
    exportCompilationDatabase
} = require('../out/src/buildWorkflows');

const project = (name, targetName = 'Debug') => ({
    projectPath: path.join('C:\\workspace', `${name}.uvprojx`),
    targetName,
    order: 100
});

test('plans workspace builds with explicit targets and stable order', () => {
    const plan = planWorkspaceBuild([
        { ...project('z'), order: 20 },
        { ...project('a'), order: 10 },
        { ...project('a'), order: 10 }
    ], 'rebuild');
    assert.deepEqual(plan.map(entry => [entry.projectPath, entry.targetName]), [
        ['C:\\workspace\\a.uvprojx', 'Debug'],
        ['C:\\workspace\\z.uvprojx', 'Debug']
    ]);
    assert(plan.every(entry => entry.action === 'rebuild'));
});

test('runs workspace builds serially and stops before the next project on failure', async () => {
    const calls = [];
    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [
            { ...project('a'), order: 1 },
            { ...project('b'), order: 2 }
        ],
        action: 'build',
        run: async (_executable, action, projectPath, targetName) => {
            calls.push([action, projectPath, targetName]);
            return { code: projectPath.includes('a.') ? 2 : 0, signal: null, output: '' };
        }
    });
    assert.deepEqual(calls, [['build', 'C:\\workspace\\a.uvprojx', 'Debug']]);
    assert.equal(result.success, false);
    assert.equal(result.failed?.entry.projectPath, 'C:\\workspace\\a.uvprojx');
});

test('rejects an empty workspace build instead of reporting a no-op success', async () => {
    await assert.rejects(runWorkspaceBuild({ executable: 'UV4.exe', entries: [] }), /No Keil targets/);
});

test('plans an exact ARM single-file compiler invocation', () => {
    const root = path.join(os.tmpdir(), 'keil-workflow');
    const sourcePath = path.join(root, 'src', 'main.c');
    const target = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC6',
        cpu: 'CPUTYPE("Cortex-M4")',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: sourcePath }] }],
        controls: { includePath: '.\\Inc', define: 'DEBUG', undefine: '', misc: '-mthumb' },
        native: { paths: [], memory: [] }
    };
    const plan = planSingleFileCompile({
        projectPath: path.join(root, 'Board.uvprojx'),
        target,
        sourcePath,
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe', compilerExecutable: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe' }
    });
    assert.equal(plan.supported, true);
    assert.equal(plan.executable.toLowerCase(), 'c:\\keil\\arm\\armclang\\bin\\armclang.exe');
    assert(plan.args.includes('-c'));
    assert(plan.args.includes(sourcePath));
    assert(plan.args.some(arg => arg === '-DDEBUG'));
    assert(plan.args.some(arg => arg.endsWith(path.join('Inc'))));
});

test('rejects legacy single-file compile rather than silently changing project semantics', () => {
    const target = {
        name: 'Debug',
        product: 'C51',
        toolchain: 'C51',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: 'C:\\workspace\\main.c' }] }],
        native: { paths: [], memory: [] }
    };
    const plan = planSingleFileCompile({
        projectPath: 'C:\\workspace\\Board.uvproj',
        target,
        sourcePath: 'C:\\workspace\\main.c',
        environment: { compilerExecutable: 'C:\\Keil\\C51\\BIN\\C51.exe' }
    });
    assert.equal(plan.supported, false);
    assert.match(plan.reason, /ARM/i);
});

test('rejects AC5 and mismatched compiler binaries until their native flags are mapped', () => {
    const base = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC5',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: 'C:\\workspace\\main.c' }] }],
        native: { paths: [], memory: [] }
    };
    const ac5 = planSingleFileCompile({
        projectPath: 'C:\\workspace\\Board.uvprojx',
        target: base,
        sourcePath: 'C:\\workspace\\main.c',
        environment: { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' }
    });
    assert.equal(ac5.supported, false);
    assert.match(ac5.reason, /AC5/);
    const wrongCompiler = planSingleFileCompile({
        projectPath: 'C:\\workspace\\Board.uvprojx',
        target: { ...base, toolchain: 'AC6' },
        sourcePath: 'C:\\workspace\\main.c',
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armcc.exe' }
    });
    assert.equal(wrongCompiler.supported, false);
    assert.match(wrongCompiler.reason, /compiler executable/i);
});

test('exports target-specific ARM compilation commands and writes JSON', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-compile-db-'));
    const source = path.join(root, 'main.c');
    await fs.writeFile(source, 'int main(void) { return 0; }\n');
    const target = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC6',
        armCpu: 'Cortex-M3',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: source }] }],
        controls: { includePath: '', define: 'DEBUG', undefine: '', misc: '' },
        native: { paths: [], memory: [] }
    };
    const records = compileCommandsForTarget({
        projectPath: path.join(root, 'Board.uvprojx'),
        target,
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe', compilerExecutable: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe' }
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].file, source);
    assert(records[0].arguments.includes('-c'));
    const destination = path.join(root, 'compile_commands.json');
    await writeCompilationDatabase(destination, records);
    assert.deepEqual(JSON.parse(await fs.readFile(destination, 'utf8')), records);
});

function armInput(misc = '') {
    const root = path.join(os.tmpdir(), 'keil-native-args');
    const sourcePath = path.join(root, 'main.c');
    return {
        projectPath: path.join(root, 'Board.uvprojx'), sourcePath,
        target: {
            name: 'Debug', product: 'ARM', toolchain: 'AC6', armCpu: 'Cortex-M4',
            controls: { includePath: '', define: '', undefine: '', misc },
            groups: [{ name: 'App', files: [{ name: 'main.c', path: sourcePath }] }],
            native: { paths: [], memory: [] }
        },
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe' }
    };
}

async function nativeArmInput(options = {}) {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { parseXml, element, insertXml, setText, applyXmlEdits } = require('../out/src/keilXml');
    const input = armInput();
    const xml = await fs.readFile(path.join(__dirname, '../res/template/ARM.uvprojx'), 'utf8');
    const target = element(parseXml(xml), 'Targets', 'Target');
    const arm = element(target, 'TargetOption', 'TargetArmAds', 'ArmAdsMisc');
    const edits = [
        setText(xml, element(target, 'uAC6'), '1'),
        insertXml(xml, element(target, 'Groups', 'Group'),
            '<Files><File><FileName>main.c</FileName><FileType>1</FileType><FilePath>main.c</FilePath></File></Files>')
    ];
    for (const [name, value] of Object.entries(options)) {
        edits.push(setText(xml, element(arm, name), value));
    }
    input.target = (await parseKeilProject(input.projectPath, applyXmlEdits(xml, edits))).targets[0];
    return input;
}

test('preserves complete non-projected compiler argument pairs and isolates output', () => {
    const input = armInput('-include "Config Files/board.h" -isystem Vendor -imacros macros.h -std c11 -O2 -o old.o');
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true);
    assert.deepEqual(plan.args.slice(-13), [
        '-include', 'Config Files/board.h', '-isystem', 'Vendor', '-imacros', 'macros.h',
        '-std', 'c11', '-O2', '-c', input.sourcePath, '-o', plan.outputPath
    ]);
    assert(!plan.args.includes('old.o'));
});

test('rejects input injection, response files, additional outputs, and unmapped native flags', () => {
    for (const misc of [
        '@options.rsp', 'other.c', '-include @headers.rsp', '-MF dependencies.d', '-MJ compile.json',
        '-save-temps', '-fprofile-generate=outside', '-Xclang -load', '--unknown-option value',
        '-include', '-isystem', '-std', '-E', '-S'
    ]) {
        const plan = planSingleFileCompile(armInput(misc));
        assert.equal(plan.supported, false, misc);
        assert.match(plan.reason, /argument|option|response|output/i, misc);
    }
});

test('requires a precise ARM architecture projection before compiling', () => {
    const input = armInput();
    delete input.target.armCpu;
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, false);
    assert.match(plan.reason, /architecture|CPU/i);
});

test('rejects explicit CPU and architecture arguments that cannot be projected', () => {
    for (const misc of ['-mcpu=not-a-real-cpu', '-mcpu not-a-real-cpu', '--target=host-linux', '-march=invalid',
        '-mfpu=unknown', '-mfloat-abi=maybe']) {
        const plan = planSingleFileCompile(armInput(misc));
        assert.equal(plan.supported, false, misc);
        assert.match(plan.reason, /architecture|CPU|argument|projection/i);
    }
});

test('a file explicitly included in an excluded group remains compilable and exportable', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const input = armInput();
    input.target = (await parseKeilProject(input.projectPath, `<Project><Targets><Target><TargetName>Debug</TargetName><uAC6>1</uAC6>
      <TargetOption><TargetArmAds><ArmAdsMisc><AdsCpuType>Cortex-M4</AdsCpuType></ArmAdsMisc></TargetArmAds></TargetOption><Groups>
      <Group><GroupName>App</GroupName><GroupOption><CommonProperty><IncludeInBuild>0</IncludeInBuild></CommonProperty></GroupOption>
      <Files><File><FilePath>main.c</FilePath><FileOption><CommonProperty><IncludeInBuild>1</IncludeInBuild></CommonProperty></FileOption></File>
      <File><FilePath>excluded.c</FilePath></File></Files></Group></Groups></Target></Targets></Project>`)).targets[0];
    assert.equal(input.target.groups[0].excluded, true);
    assert.equal(input.target.groups[0].files[0].excluded, undefined);
    assert.equal(planSingleFileCompile(input).supported, true);
    assert.deepEqual(compileCommandsForTarget(input).map(record => record.file), [input.sourcePath]);
});

test('maps native AC6 compiler switches with group and file inheritance', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const input = armInput();
    input.target = (await parseKeilProject(input.projectPath, `<Project><Targets><Target><TargetName>Debug</TargetName><uAC6>1</uAC6>
      <TargetOption><TargetArmAds><ArmAdsMisc><AdsCpuType>Cortex-M4</AdsCpuType></ArmAdsMisc><Cads>
      <Optim>3</Optim><oTime>0</oTime><OneElfS>1</OneElfS><v6Lang>3</v6Lang><uC99>1</uC99><v6LangP>3</v6LangP>
      <vShortEn>1</vShortEn><vShortWch>1</vShortWch><v6Lto>1</v6Lto><v6Rtti>0</v6Rtti><v6WtE>0</v6WtE>
      </Cads></TargetArmAds></TargetOption><Groups><Group><GroupName>App</GroupName><GroupOption><GroupArmAds><Cads>
      <Optim>0</Optim><vShortEn>0</vShortEn><vShortWch>2</vShortWch><v6Lto>2</v6Lto>
      </Cads></GroupArmAds></GroupOption><Files><File><FilePath>main.c</FilePath><FileOption><FileArmAds><Cads>
      <Optim>2</Optim><vShortEn>2</vShortEn><v6WtE>1</v6WtE>
      </Cads></FileArmAds></FileOption></File><File><FilePath>main.cpp</FilePath></File></Files></Group></Groups></Target></Targets></Project>`)).targets[0];
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    for (const flag of ['-O1', '-std=c99', '-fno-short-enums', '-fshort-wchar', '-flto', '-Werror',
        '-ffunction-sections', '-fdata-sections']) assert(plan.args.includes(flag), flag);
    assert(!plan.args.includes('-O2'));
    const cpp = planSingleFileCompile({ ...input, sourcePath: path.join(path.dirname(input.sourcePath), 'main.cpp') });
    assert.equal(cpp.supported, true, cpp.reason);
    assert(cpp.args.includes('-std=c++11'));
    assert(cpp.args.includes('-fno-rtti'));
});

test('native all-warnings mode retains the documented Keil diagnostics and suppressions', () => {
    const input = armInput();
    input.target.controls.native = { wLevel: '2' };
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    assert.deepEqual(plan.args.filter(arg => arg.startsWith('-W')), [
        '-Weverything', '-Wno-reserved-id-macro', '-Wno-unused-macros',
        '-Wno-documentation-unknown-command', '-Wno-documentation'
    ]);
    assert(!plan.args.includes('-Wall'));
});

test('native target options with zero values do not disable an already projected CPU', async () => {
    const input = await nativeArmInput({ EndSel: '1' });
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    assert(plan.args.includes('-mcpu=cortex-m3'));
});

test('real native target fields cannot silently change FPU, ABI, library or security semantics', async () => {
    for (const [name, value] of [
        ['RvdsVP', '2'], ['RvdsMve', '2'], ['RvdsCdeCp', '1'], ['nBranchProt', '1'],
        ['useUlib', '1'], ['BigEnd', '1'], ['uLtcg', '1'], ['nSecure', '1'], ['mOS', '1'], ['OptFeed', '1']
    ]) {
        const input = await nativeArmInput({ [name]: value });
        const plan = planSingleFileCompile(input);
        assert.equal(plan.supported, false, name);
        assert.match(plan.reason, new RegExp(name));
        assert.throws(() => compileCommandsForTarget(input), new RegExp(name));
    }
});

test('rejects unsupported or malformed structured compiler settings', () => {
    for (const native of [{ Ropi: '1' }, { FutureCompilerSwitch: '0' }, { Optim: '999' }, { v6Lang: '999' }]) {
        const input = armInput();
        input.target.controls.native = native;
        const plan = planSingleFileCompile(input);
        assert.equal(plan.supported, false, JSON.stringify(native));
        assert.match(plan.reason, /native|compiler|option/i);
    }
});

test('rejects output overrides outside the isolated object directory', () => {
    const input = armInput();
    for (const outputPath of ['main.c', 'other/main.o', '../main.o', '.keil-utility/objects/main.c']) {
        const plan = planSingleFileCompile({ ...input, outputPath });
        assert.equal(plan.supported, false, outputPath);
        assert.match(plan.reason, /output/i);
    }
    assert.equal(planSingleFileCompile({ ...input, outputPath: '.keil-utility/objects/custom.o' }).supported, true);
});

test('retains quoted Windows include paths without collapsing UNC prefixes', () => {
    const plan = planSingleFileCompile(armInput('-include "\\\\server\\headers\\board.h"'));
    assert.equal(plan.supported, true);
    const index = plan.args.indexOf('-include');
    assert.equal(plan.args[index + 1], '\\\\server\\headers\\board.h');
});

test('single-file runner preserves executable argument boundaries', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-argv-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const args = ['-include', 'Config Files/board.h', '-isystem', 'Vendor headers', '-std', 'c11'];
    const script = path.join(root, 'compiler.cjs');
    await fs.writeFile(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const result = await runSingleFileCompile({
        executable: process.execPath, args: [script, ...args], cwd: root,
        projectPath: path.join(root, 'Board.uvprojx'),
        outputPath: path.join(root, '.keil-utility', 'objects', 'main.o')
    });
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.output), args);
});

for (const partial of [false, true]) {
    test(`single-file runner reaps the process when the ${partial ? 'final' : 'streaming'} output callback throws`, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-callback-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const script = path.join(root, 'compiler.cjs');
        await fs.writeFile(script, partial
            ? 'process.stdout.write(String(process.pid));'
            : 'process.stdout.write(String(process.pid) + "\\n"); setInterval(() => {}, 1000);');
        const failure = new Error('consumer failed');
        let pid;
        await assert.rejects(runSingleFileCompile({
            executable: process.execPath, args: [script], cwd: root,
            projectPath: path.join(root, 'Board.uvprojx'),
            outputPath: path.join(root, '.keil-utility', 'objects', 'main.o')
        }, undefined, line => { pid = Number(line.trim()); throw failure; }, 5000), error => error === failure);
        assert(Number.isInteger(pid) && pid > 0);
        assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
    });
}

test('single-file runner honors the final admission hook without spawning on rejection', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-admission-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const marker = path.join(root, 'spawned.txt');
    const failure = new Error('snapshot changed');
    await assert.rejects(runSingleFileCompile({
        executable: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
        cwd: root, projectPath: path.join(root, 'Board.uvprojx'),
        outputPath: path.join(root, '.keil-utility', 'objects', 'main.o')
    }, undefined, undefined, 5000, async () => { throw failure; }), error => error === failure);
    await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
});

test('compilation database final admission and concurrent edits preserve the destination', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, 'original');
    let calls = 0;
    await assert.rejects(writeCompilationDatabase(destination, [], async () => {
        if (++calls === 2) throw new Error('trust changed');
    }), /trust changed/);
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
    calls = 0;
    await assert.rejects(writeCompilationDatabase(destination, [], async () => {
        if (++calls === 2) await fs.writeFile(destination, 'external edit');
    }), /changed/i);
    assert.equal(await fs.readFile(destination, 'utf8'), 'external edit');
    await assert.rejects(writeCompilationDatabase(root, []), /regular file|directory/i);
});

test('compilation database checks synchronous admission after its final asynchronous read', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-commit-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, 'original');
    const originalRead = fs.readFile;
    const failure = new Error('trust changed during final read');
    let admitted = true;
    let reads = 0;
    fs.readFile = async (...args) => {
        const bytes = await originalRead(...args);
        if (args[0] === destination && ++reads === 2) admitted = false;
        return bytes;
    };
    try {
        await assert.rejects(writeCompilationDatabase(destination, [], async () => {
            admitted = true;
        }, () => {
            if (!admitted) throw failure;
        }), error => error === failure);
    } finally {
        fs.readFile = originalRead;
    }
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
    assert.deepEqual(await fs.readdir(root), ['compile_commands.json']);
});

test('compilation database export forwards final synchronous admission', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-export-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, 'original');
    const failure = new Error('export admission revoked');
    await assert.rejects(exportCompilationDatabase(destination, armInput(), undefined, () => {
        throw failure;
    }), error => error === failure);
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
});
