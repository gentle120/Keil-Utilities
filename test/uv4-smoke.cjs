const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseBuildLog } = require('../out/src/buildLog');
const { exportCompilationDatabase, planSingleFileCompile, runSingleFileCompile } = require('../out/src/buildWorkflows');
const { readKeilInstallation, toolchainEnvironment } = require('../out/src/keilInstallation');
const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
const { runUv4, uv4Succeeded } = require('../out/src/uv4');

async function build(executable, file, expected, failedSource) {
    const snapshot = await readProjectSnapshot(file);
    const target = snapshot.project.targets.find(entry => entry.name === snapshot.activeTarget) ?? snapshot.project.targets[0];
    assert.equal(target.product, expected);
    const result = await runUv4(executable, 'rebuild', file, target.name);
    const report = parseBuildLog(path.dirname(file), result.output);
    if (failedSource) {
        assert(!uv4Succeeded('rebuild', result) && report.diagnostics.some(entry =>
            entry.severity === 'error' && entry.file.toLowerCase() === failedSource.toLowerCase()),
        `${expected} did not report the expected source error (${result.code}):\n${result.output}`);
        return;
    }
    const succeeded = uv4Succeeded('rebuild', result) && report.errors === 0 && report.size;
    let listings = '';
    if (!succeeded) {
        const directory = target.listing ?? path.dirname(file);
        const files = await fs.readdir(directory).catch(() => []);
        for (const name of files.filter(name => /\.lst$/i.test(name))) {
            const text = await fs.readFile(path.join(directory, name), 'utf8').catch(() => '');
            if (text) listings += `\n${name}:\n${text.slice(0, 2400)}`;
        }
    }
    assert(succeeded, `${expected} build failed (${result.code}):\n${result.output}${listings}`);
    console.log(`${expected} / ${target.name}: exit ${result.code}, ${report.errors} errors, ${report.warnings} warnings`, report.size);
}

async function checkExclusion(executable, file, product) {
    const read = () => readProjectSnapshot(file);
    const { project, activeTarget } = await read();
    const selected = project.targets.find(target => target.name === activeTarget) ?? project.targets[0];
    const group = selected.groups.length;
    const name = selected.name;
    const bad = path.join(path.dirname(file), 'broken.c');
    await fs.writeFile(bad, 'int broken = ;\n');
    await editProject(await read(), name, { kind: 'addGroup', name: 'Exclusion Smoke' });
    await editProject(await read(), name, { kind: 'addFiles', group, paths: [bad] });
    await build(executable, file, product, bad);
    await editProject(await read(), name, { kind: 'includeGroup', group, included: false });
    await build(executable, file, product);
    await editProject(await read(), name, { kind: 'includeFile', group, file: 0, included: true });
    await build(executable, file, product, bad);
    await editProject(await read(), name, { kind: 'includeGroup', group, included: true });
    await build(executable, file, product, bad);
    await editProject(await read(), name, { kind: 'includeFile', group, file: 0, included: false });
    await build(executable, file, product);
    await editProject(await read(), name, { kind: 'includeFile', group, file: 0, included: true });
    await editProject(await read(), name, { kind: 'includeGroup', group, included: false });
    await build(executable, file, product);
    await editProject(await read(), name, { kind: 'includeGroup', group, included: true });
    await build(executable, file, product, bad);
    console.log(`${product}: native compiler honors both file and group exclusion and re-inclusion.`);
}

async function checkSourceControls(executable, file, product) {
    const directory = path.dirname(file);
    const source = path.join(directory, 'scope-check.c');
    const include = path.join(directory, 'ScopeIncludes');
    await fs.mkdir(include);
    await fs.writeFile(path.join(include, 'keil_scope_probe.h'), '#define KU_HEADER_VALUE 7\n');
    await fs.writeFile(source, '#include "keil_scope_probe.h"\n' +
        '#ifndef KU_GROUP_DEFINED\n#error KU_GROUP_DEFINED is missing\n#endif\n' +
        '#ifndef KU_FILE_DEFINED\n#error KU_FILE_DEFINED is missing\n#endif\n' +
        'int keil_scope_probe(void) { return KU_HEADER_VALUE; }\n');
    const snapshot = await readProjectSnapshot(file);
    const selected = snapshot.project.targets.find(target => target.name === snapshot.activeTarget) ?? snapshot.project.targets[0];
    const group = selected.groups.length;
    const name = selected.name;
    await editProject(snapshot, name, { kind: 'addGroup', name: 'Compiler Scope Smoke' });
    await editProject(await readProjectSnapshot(file), name, { kind: 'addFiles', group, paths: [source] });
    const edit = async (controls, fileIndex) => editProject(await readProjectSnapshot(file), name, {
        kind: 'sourceControls', group, ...(fileIndex === undefined ? {} : { file: fileIndex }),
        language: 'compiler', controls
    });
    await edit({ define: 'KU_GROUP_DEFINED', includePath: '.\\ScopeIncludes' });
    const fileControls = { define: 'KU_FILE_DEFINED', ...(product === 'C251' ? { includePath: '.\\ScopeIncludes' } : {}) };
    await edit(fileControls, 0);
    await build(executable, file, product);
    await edit({ define: '' });
    await build(executable, file, product, source);
    await edit({ define: 'KU_GROUP_DEFINED' });
    await edit({ define: '' }, 0);
    await build(executable, file, product, source);
    await edit(fileControls, 0);
    await build(executable, file, product);
    if (product === 'C251') {
        await edit({ includePath: '' }, 0);
        await build(executable, file, product, source);
        await edit({ includePath: '.\\ScopeIncludes' }, 0);
        await build(executable, file, product);
    }
    console.log(`${product}: native compiler applies group/file includes and defines and honors clearing each scope.`);
}

async function checkSingleFile(executable, file, source) {
    const snapshot = await readProjectSnapshot(file);
    const target = snapshot.project.targets[0];
    const environment = toolchainEnvironment(await readKeilInstallation(executable), target);
    const input = { projectPath: file, target, sourcePath: source, environment };
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    const result = await runSingleFileCompile(plan);
    assert.equal(result.code, 0, result.output);
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
    assert((await fs.stat(plan.outputPath)).size > 0, 'the selected AC6 compiler creates a real object file');
    const destination = path.join(path.dirname(file), 'compile_commands.json');
    await exportCompilationDatabase(destination, input);
    const records = JSON.parse(await fs.readFile(destination, 'utf8'));
    assert.equal(records.length, 1);
    assert.equal(records[0].file, source);
    assert.deepEqual(records[0].arguments, [plan.executable, ...plan.args]);
    console.log('ARM: the selected AC6 compiler produces a single-file object and matching compilation database.');
}

async function checkCancellation(executable, file, target) {
    const root = path.dirname(file);
    const original = await fs.readFile(file, 'utf8');
    const probe = path.join(root, 'cancel-probe.cjs');
    const marker = path.join(root, 'cancel-probe.pid');
    await fs.writeFile(probe, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));\nsetTimeout(() => {}, 15000);\n`);
    await fs.writeFile(file, original.replace(/<BeforeMake>[\s\S]*?<\/BeforeMake>/, block =>
        block.replace('<RunUserProg1>0', '<RunUserProg1>1')
            .replace('<UserProg1Name></UserProg1Name>', `<UserProg1Name>"${process.execPath}" "${probe}"</UserProg1Name>`)));
    const controller = new AbortController();
    const invocation = runUv4(executable, 'rebuild', file, target, controller.signal);
    let pid;
    try {
        const deadline = Date.now() + 7000;
        while (!pid && Date.now() < deadline) {
            pid = Number(await fs.readFile(marker, 'utf8').catch(() => '0'));
            if (!pid) await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert(pid > 0, 'µVision did not start the cancellation probe.');
        controller.abort();
        const result = await invocation;
        assert(!uv4Succeeded('rebuild', result), 'A cancelled build must not report success.');
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'The child of µVision also has to stop.');
    } finally {
        controller.abort();
        await invocation.catch(() => undefined);
        if (pid) {
            try { process.kill(pid); } catch { /* Already exited. */ }
        }
        await fs.writeFile(file, original);
    }
    await build(executable, file, 'ARM', path.join(root, 'broken.c'));
    console.log('ARM: cancelled the UV4 process tree and ran the same target again.');
}

async function main() {
    assert.equal(process.platform, 'win32', 'µVision requires Windows.');
    const keilRoot = process.env.KEIL_TEST_ROOT || 'D:\\Keil_v5';
    const executable = path.join(keilRoot, 'UV4', 'UV4.exe');
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'Keil Utilities Build '));
    try {
        const examples = [
            ['C51', 'HELLO', 'Hello.uvproj', ['HELLO.C']],
            ['C251', 'Whets', 'WHETS.uvproj', ['WHETS.C', 'TIME.C']]
        ];
        for (const [product, example, project, sources] of examples) {
            const directory = path.join(scratch, product);
            await fs.mkdir(directory);
            const installed = path.join(keilRoot, product, 'Examples', example);
            for (const file of [project, ...sources]) await fs.copyFile(path.join(installed, file), path.join(directory, file));
            const file = path.join(directory, project);
            if (product === 'C251') {
                const snapshot = await readProjectSnapshot(file);
                const target = snapshot.activeTarget ?? snapshot.project.targets[0].name;
                await editProject(snapshot, target, { kind: 'settings', native: { memoryModel: '4', romMode: '4' } });
                await build(executable, file, 'C251');
                const listing = await fs.readFile(path.join(directory, 'WHETS.LST'), 'utf8');
                assert.match(listing, /COMPILER INVOKED BY:.*\bLARGE\b.*\bROM\(HUGE\)/i);
                console.log('C251: µVision passes the saved memory and ROM models to the compiler.');
            }
            await checkSourceControls(executable, file, product);
            await checkExclusion(executable, file, product);
        }
        const directory = path.join(scratch, 'ARM');
        await fs.mkdir(directory);
        const file = path.join(directory, 'ArmSmoke.uvprojx');
        const source = path.join(directory, 'main.c');
        const template = await fs.readFile(path.join(__dirname, '..', 'res', 'template', 'ARM.uvprojx'), 'utf8');
        await fs.writeFile(file, template.replace('<uAC6>0</uAC6>', '<uAC6>1</uAC6>'));
        await fs.writeFile(source, '__attribute__((used, section("RESET"))) const unsigned int vectors[] = { 0x20005000 };\n' +
            'int main(void) { for (;;) {} }\n');
        const name = 'Target 1';
        const initial = await readProjectSnapshot(file);
        await editProject(initial, name, { kind: 'addGroup', name: 'Smoke Sources' });
        const grouped = await readProjectSnapshot(file);
        const group = grouped.project.targets[0].groups.findIndex(entry => entry.name === 'Smoke Sources');
        await editProject(grouped, name, { kind: 'addFiles', group, paths: [source] });
        await checkSingleFile(executable, file, source);
        await checkSourceControls(executable, file, 'ARM');
        await checkExclusion(executable, file, 'ARM');

        await checkCancellation(executable, file, name);
    } finally {
        await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
