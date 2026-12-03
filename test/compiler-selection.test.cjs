const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseKeilProject } = require('../out/src/KeilProjectDocument');
const { compilerSelectionEdits, isSelectedCompiler } = require('../out/src/compilerSelection');
const { listKeilCompilers, readKeilInstallation, toolchainEnvironment } = require('../out/src/keilInstallation');
const { applyXmlEdits, decodeKeilXml, element, elements, parseXml, value } = require('../out/src/keilXml');
const { editProject, ProjectConflict, readProjectSnapshot } = require('../out/src/projectFiles');

const ac5 = { toolchain: 'AC5', compilerFolder: 'ARMCC', version: 'V5.06 update 6 (build 750)', versionCode: '5060750' };
const ac6 = { toolchain: 'AC6', compilerFolder: 'ARMCLANG', version: 'V6.24', versionCode: '6240000' };
const customAc6 = { toolchain: 'AC6', compilerFolder: 'Compiler 6.22', version: 'V6.22', versionCode: '6220000' };
const descriptor5 = '5060750::V5.06 update 6 (build 750)::ARMCC';
const descriptor6 = '6240000::V6.24::ARMCLANG';
const nativeOptions = `<TargetOption><TargetCommonOption><Device>STM32F407VG</Device>
  <OutputDirectory>.\\Objects\\</OutputDirectory><OutputName>Firmware</OutputName><CreateHexFile>1</CreateHexFile>
  <UserProg1Name>preserve &amp; do not run</UserProg1Name></TargetCommonOption>
  <TargetArmAds><Cads><Optim>4</Optim><v6Lang>5</v6Lang><UnknownSwitch keep="true">3</UnknownSwitch>
  <VariousControls><Define>BOARD=1</Define><MiscControls>--legacy-only</MiscControls>
  <IncludePath>..\\Headers</IncludePath></VariousControls></Cads></TargetArmAds></TargetOption>`;
const armTarget = (name = 'Debug', compiler = `<pCCUsed>${descriptor5}</pCCUsed><uAC6>0</uAC6>`) =>
    `<Target><TargetName>${name}</TargetName><ToolsetNumber>0x4</ToolsetNumber><ToolsetName>ARM-ADS</ToolsetName>
  ${compiler}
  ${nativeOptions}
  <Groups><Group><GroupName>App</GroupName><Files><File><FilePath>main.c</FilePath></File></Files></Group></Groups></Target>`;
const projectXml = body => `<?xml version="1.0" encoding="UTF-8"?>\r\n<Project><!--keep comment--><Targets>${body}</Targets></Project>`;
const selectXml = (xml, selection, index = 0) => applyXmlEdits(xml,
    compilerSelectionEdits(xml, elements(element(parseXml(xml), 'Targets'), 'Target')[index], selection));

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-compiler-selection-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return {
        directory,
        async file(name, contents = '') {
            const filename = path.join(directory, name);
            await fs.mkdir(path.dirname(filename), { recursive: true });
            await fs.writeFile(filename, contents);
            return filename;
        }
    };
}

test('AC5 and AC6 round trips only replace the selected target native compiler descriptor', async () => {
    const other = armTarget('Release');
    const xml = projectXml(armTarget() + other);
    const switched = selectXml(xml, ac6);
    const expected = xml.replace(`<pCCUsed>${descriptor5}</pCCUsed><uAC6>0</uAC6>`,
        `<pCCUsed>${descriptor6}</pCCUsed><uAC6>1</uAC6>`);
    assert.equal(switched, expected);
    assert(switched.includes(nativeOptions), 'switching must not translate or discard native compiler settings');
    const parsed = await parseKeilProject(path.resolve('Board.uvprojx'), switched);
    assert.deepEqual(parsed.targets.map(target => [target.toolchain, target.compilerFolder, target.compilerVersionCode]), [
        ['AC6', 'ARMCLANG', '6240000'], ['AC5', 'ARMCC', '5060750']
    ]);
    assert.equal(parsed.targets[0].compilerVersion, 'V6.24');
    assert.equal(isSelectedCompiler(parsed.targets[0], ac6), true);
    assert.equal(isSelectedCompiler(parsed.targets[1], ac6), false);
    assert.equal(selectXml(switched, ac5), xml, 'an explicit switch back restores the original native descriptor');
    assert.equal(selectXml(switched, ac6), switched, 'selecting the same compiler must not dirty native XML');
});

test('compiler selection inserts missing fields in native order and supports registered folder names with spaces', async () => {
    for (const compiler of ['', '<uAC6>0</uAC6>', `<pCCUsed>${descriptor5}</pCCUsed>`]) {
        const switched = selectXml(projectXml(armTarget('Debug', compiler)), customAc6);
        const target = elements(element(parseXml(switched), 'Targets'), 'Target')[0];
        const names = target.children.map(child => child.name);
        assert.equal(value(target, 'pCCUsed'), '6220000::V6.22::Compiler 6.22');
        assert.equal(value(target, 'uAC6'), '1');
        assert(names.indexOf('pCCUsed') < names.indexOf('uAC6'));
        assert(names.indexOf('uAC6') < names.indexOf('TargetOption'));
        const parsed = await parseKeilProject(path.resolve('Board.uvprojx'), switched);
        assert.equal(parsed.targets[0].compilerFolder, 'Compiler 6.22');
        assert.equal(isSelectedCompiler(parsed.targets[0], customAc6), true);
    }
});

test('invalid compiler selections cannot inject paths, native XML, a mismatched family, or false version codes', () => {
    const xml = projectXml(armTarget());
    const invalid = [
        { ...ac6, toolchain: 'GCC' }, { ...ac6, toolchain: 'AC5' },
        { ...ac6, compilerFolder: '../ARMCLANG' }, { ...ac6, compilerFolder: 'C:\\ARMCLANG' },
        { ...ac6, compilerFolder: '.' }, { ...ac6, compilerFolder: '..' },
        { ...ac6, compilerFolder: 'ARMCLANG ' }, { ...ac6, compilerFolder: 'folder::other' },
        { ...ac6, compilerFolder: 'bad<folder' }, { ...ac6, compilerFolder: 'bad\0folder' },
        { ...ac6, version: 'V6.24::ARMCC' }, { ...ac6, version: 'V5.06' },
        { ...ac6, versionCode: '6240001' }, { ...ac6, versionCode: '-1' },
        { ...ac6, version: '' }, null
    ];
    for (const selection of invalid) assert.throws(() => selectXml(xml, selection), /compiler|version|folder/i);
    const legacy = projectXml('<Target><TargetName>C51</TargetName><TargetOption><Target51/></TargetOption></Target>');
    assert.throws(() => selectXml(legacy, ac6), /ARM/i);
    const gcc = xml.replace('ARM-ADS', 'ARM-GCC');
    assert.throws(() => selectXml(gcc, ac6), /ARM-ADS/i);
    const duplicated = projectXml(armTarget('Debug', `<pCCUsed>${descriptor5}</pCCUsed><uAC6>0</uAC6><uAC6>1</uAC6>`));
    assert.throws(() => selectXml(duplicated, ac6), /duplicat|ambig/i);
});

test('compiler project edits preserve UTF-16 BOM and enforce snapshot conflicts', async t => {
    const files = await fixture(t);
    const xml = projectXml(armTarget());
    const filename = await files.file('Board.uvprojx', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
    const original = await readProjectSnapshot(filename);
    const switched = await editProject(original, 'Debug', { kind: 'selectCompiler', compiler: ac6 });
    const actual = await fs.readFile(filename);
    assert.deepEqual([...actual.subarray(0, 2)], [0xff, 0xfe]);
    assert.equal(decodeKeilXml(actual).text, xml.replace(descriptor5, descriptor6).replace('<uAC6>0</uAC6>', '<uAC6>1</uAC6>'));
    assert.equal(switched.project.targets[0].toolchain, 'AC6');
    await assert.rejects(editProject(original, 'Debug', { kind: 'selectCompiler', compiler: ac5 }), ProjectConflict);
    assert.deepEqual(await fs.readFile(filename), actual, 'an obsolete snapshot cannot reset a newer compiler selection');
});

test('installed native ARM compiler registrations expose versions and resolve the exact selected compiler', async t => {
    const files = await fixture(t);
    const executable = await files.file('Keil/UV4/UV4.exe');
    const armcc = await files.file('Compilers/ARMCC/bin/armcc.exe');
    const armclang = await files.file('Compilers/ARMCLANG/bin/armclang.exe');
    const custom = await files.file('Compilers/Compiler 6.22/bin/armclang.exe');
    for (const directory of ['ARMCC', 'ARMCLANG', 'Compiler 6.22']) {
        await files.file(`Compilers/${directory}/include/stdint.h`);
    }
    await files.file('Compilers/GNU/bin/arm-none-eabi-gcc.exe');
    await files.file('Keil/TOOLS.INI', '\ufeff[ARMADS]\r\nPATH="..\\Compilers"\r\n' +
        'ARMCCPATH0=".\\ARMCC" ("V5.06 update 6 (build 750)")\r\n' +
        'ARMCCPATH1="ARMCLANG" ("V6.24")\r\n' +
        'ARMCCPATH2="Compiler 6.22" ("V6.22")\r\n' +
        'ARMCCPATH3="Missing" ("V6.99")\r\nARMCCPATH4="GNU" ("V14.3")\r\n');
    const installation = await readKeilInstallation(executable);
    const candidates = listKeilCompilers(installation);
    assert.deepEqual(candidates.map(candidate => [
        candidate.toolchain, candidate.compilerFolder, candidate.version, candidate.versionCode, candidate.executable, candidate.source
    ]), [
        ['AC5', 'ARMCC', 'V5.06 update 6 (build 750)', '5060750', armcc, 'TOOLS.INI'],
        ['AC6', 'ARMCLANG', 'V6.24', '6240000', armclang, 'TOOLS.INI'],
        ['AC6', 'Compiler 6.22', 'V6.22', '6220000', custom, 'TOOLS.INI']
    ]);
    const xml = selectXml(projectXml(armTarget()), candidates[2]);
    const target = (await parseKeilProject(path.resolve('Board.uvprojx'), xml)).targets[0];
    assert.deepEqual(toolchainEnvironment(installation, target), {
        compilerExecutable: custom, armclang: custom, toolchainInclude: path.join(files.directory, 'Compilers', 'Compiler 6.22', 'include')
    });
    assert.deepEqual(listKeilCompilers(installation, 'C51'), []);
    assert.deepEqual(listKeilCompilers(installation, 'C251'), []);
});

test('an unavailable selected folder or compiler version never falls through to a different installed compiler', async t => {
    const files = await fixture(t);
    const executable = await files.file('Keil/UV4/UV4.exe');
    const armclang = await files.file('Keil/ARM/ARMCLANG/bin/armclang.exe');
    await files.file('Keil/ARM/ARMCLANG/include/stddef.h');
    await files.file('Keil/TOOLS.INI', '[ARMADS]\nPATH="ARM"\nARMCCPATH0="ARMCLANG" ("V6.24")\n');
    const installation = await readKeilInstallation(executable);
    assert.equal(toolchainEnvironment(installation, { product: 'ARM', toolchain: 'AC6' }).compilerExecutable, armclang);
    assert.deepEqual(toolchainEnvironment(installation, { product: 'ARM', ...customAc6, compilerVersionCode: '6220000' }), {});
    assert.deepEqual(toolchainEnvironment(installation, {
        product: 'ARM', toolchain: 'AC6', compilerFolder: 'ARMCLANG', compilerVersionCode: '6220000'
    }), {}, 'a stale native descriptor cannot claim a different installed version');
    assert.deepEqual(toolchainEnvironment(installation, {
        product: 'ARM', toolchain: 'AC5', compilerFolder: 'ARMCLANG', compilerVersionCode: '6240000'
    }), {}, 'a folder cannot substitute a different compiler family');
});

test('standard compilers without registrations use local metadata, not executable version probes', async t => {
    const files = await fixture(t);
    const executable = await files.file('Keil/UV4/UV4.exe');
    const armcc = await files.file('Keil/ARM/ARMCC/bin/armcc.exe', 'must not be executed');
    const armclang = await files.file('Keil/ARM/ARMCLANG/bin/armclang.exe', 'must not be executed');
    await files.file('Keil/ARM/ARMCC/sw/info/releasenotes.html',
        '<html><title>Release notes</title><h1>Release notes for Arm Compiler 5.06 update 6 (build 750)</h1></html>');
    await files.file('Keil/ARM/ARMCLANG/sw/manifest.txt', 'Component: Arm Compiler for Embedded 6.24\nTool: armclang [abcd]\n');
    const candidates = listKeilCompilers(await readKeilInstallation(executable));
    assert.deepEqual(candidates.map(candidate => [candidate.toolchain, candidate.versionCode, candidate.executable, candidate.source]), [
        ['AC5', '5060750', armcc, 'standard'], ['AC6', '6240000', armclang, 'standard']
    ]);
});

test('registration discovery de-duplicates native descriptors and excludes invalid or mismatched compiler metadata', async t => {
    const files = await fixture(t);
    const executable = await files.file('Keil/UV4/UV4.exe');
    const compiler = await files.file('Keil/ARM/ARMCLANG/bin/armclang.exe');
    await files.file('Keil/ARM/WrongFamily/bin/armclang.exe');
    await files.file('Keil/ARM/UnknownVersion/bin/armclang.exe');
    await files.file('Keil/TOOLS.INI', '[ARMADS]\nPATH="ARM"\nARMCCPATH0="ARMCLANG" ("V6.24")\n' +
        'ARMCCPATH1=".\\ARMCLANG" ("V6.24")\nARMCCPATH2="WrongFamily" ("V5.06")\n' +
        'ARMCCPATH3="UnknownVersion" ("not a native version")\n');
    const candidates = listKeilCompilers(await readKeilInstallation(executable));
    assert.deepEqual(candidates.map(candidate => candidate.executable), [compiler]);
});

test('compiler registrations beside UV4 retain their own base and accept an external installed compiler', async t => {
    const files = await fixture(t);
    const executable = await files.file('Keil/UV4/UV4.exe');
    const compiler = await files.file('External Compiler/Compiler 6.22/bin/armclang.exe');
    await files.file('Keil/UV4/TOOLS.INI', `[ARMADS]\nPATH="..\\..\\External Compiler"\n` +
        'ARMCCPATH0=".\\Compiler 6.22" ("V6.22")\n');
    const installation = await readKeilInstallation(executable);
    const [candidate] = listKeilCompilers(installation);
    assert.equal(candidate?.executable, compiler);
    assert.equal(candidate?.compilerFolder, 'Compiler 6.22');
    assert.equal(toolchainEnvironment(installation, {
        product: 'ARM', toolchain: 'AC6', compilerFolder: 'Compiler 6.22', compilerVersionCode: '6220000'
    }).compilerExecutable, compiler);
});

test('a missing configured compiler root cannot relabel a different standard installation with its version', async t => {
    const files = await fixture(t);
    const executable = await files.file('Keil/UV4/UV4.exe');
    await files.file('Keil/ARM/ARMCLANG/bin/armclang.exe');
    await files.file('Keil/ARM/ARMCLANG/sw/manifest.txt', 'Component: Arm Compiler for Embedded 6.24\n');
    await files.file('Keil/TOOLS.INI', '[ARMADS]\nPATH="Missing ARM"\nARMCCPATH0="ARMCLANG" ("V6.22")\n');
    const installation = await readKeilInstallation(executable);
    assert.equal(listKeilCompilers(installation).some(candidate => candidate.versionCode === '6220000'), false);
    assert.deepEqual(toolchainEnvironment(installation, {
        product: 'ARM', toolchain: 'AC6', compilerFolder: 'ARMCLANG', compilerVersionCode: '6220000'
    }), {});
});

test('an overwritten or disabled registration does not retain an earlier compiler location', async t => {
    const files = await fixture(t);
    const executable = await files.file('Keil/UV4/UV4.exe');
    await files.file('Keil/ARM/Obsolete/bin/armclang.exe');
    const current = await files.file('Keil/ARM/Current/bin/armclang.exe');
    await files.file('Keil/TOOLS.INI', '[ARMADS]\nPATH="ARM"\n' +
        'ARMCCPATH0="Obsolete" ("V6.22")\nARMCCPATH0="Current" ("V6.24")\n' +
        'ARMCCPATH1="Obsolete" ("V6.22")\nARMCCPATH1=""\n');
    assert.deepEqual(listKeilCompilers(await readKeilInstallation(executable)).map(candidate => candidate.executable), [current]);
});
