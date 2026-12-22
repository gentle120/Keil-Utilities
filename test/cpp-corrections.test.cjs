const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { parseKeilProject } = require('../out/src/KeilProjectDocument');
const { browsePaths, sourceConfiguration, targetConfiguration } = require('../out/src/intellisense');
const { readKeilInstallation, toolchainEnvironment } = require('../out/src/keilInstallation');
const { inspectSourceOptions } = require('../out/src/sourceOptions');
const { createArmccMacroResolver } = require('../out/src/armccMacros');
const { planProjectFolders } = require('../out/src/projectRoots');

const sourceOptionsView = (() => {
    const load = Module._load;
    try {
        Module._load = function (request, ...args) {
            return request === 'vscode' ? {} : load.call(this, request, ...args);
        };
        return require('../out/src/sourceOptionsView');
    } finally {
        Module._load = load;
    }
})();

const root = path.resolve('Boards');
const armOptions = body => `<TargetArmAds><Cads><VariousControls>${body}</VariousControls></Cads></TargetArmAds>`;
const project = (file, name, options, groups = '', ac6 = true) => parseKeilProject(file,
    `<Project><Targets><Target><TargetName>${name}</TargetName><uAC6>${+ac6}</uAC6>
    <TargetOption>${options}</TargetOption><Groups>${groups}</Groups></Target></Targets></Project>`);
const group = (files, controls = '', assemblerControls = '') => `<Group><GroupName>Native</GroupName>
    <GroupOption><GroupArmAds><Cads><VariousControls>${controls}</VariousControls></Cads>
    ${assemblerControls ? `<Aads><VariousControls>${assemblerControls}</VariousControls></Aads>` : ''}</GroupArmAds></GroupOption>
    <Files>${files}</Files></Group>`;
const source = (file, controls = '') => `<File><FilePath>${file}</FilePath>
    <FileOption><FileArmAds><Cads><VariousControls>${controls}</VariousControls></Cads></FileArmAds></FileOption></File>`;
const board = name => path.join(root, name, 'board.uvprojx');
const uri = file => ({ fsPath: file, scheme: 'file', toString: () => file });

function projectConfigurations(provider, uris) {
    return uris.flatMap(uri => {
        const projection = provider.sourceProjection(uri);
        return projection ? [{ uri, ...projection }] : [];
    });
}

function providerClass() {
    const vscode = {
        Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
        workspace: {
            isTrusted: true,
            textDocuments: [],
            fs: {
                readFile: file => fs.readFile(file.fsPath).catch(error => {
                    if (error.code === 'ENOENT') error.code = 'FileNotFound';
                    throw error;
                }),
                createDirectory: folder => fs.mkdir(folder.fsPath, { recursive: true }),
                writeFile: (file, bytes) => fs.writeFile(file.fsPath, bytes),
                rename: async (file, destination, { overwrite }) => {
                    if (overwrite) return fs.rename(file.fsPath, destination.fsPath);
                    await fs.link(file.fsPath, destination.fsPath);
                    await fs.unlink(file.fsPath);
                },
                delete: file => fs.unlink(file.fsPath)
            },
            getWorkspaceFolder: file => ['A', 'B'].map(name => path.join(root, name))
                .filter(folder => file.fsPath.startsWith(folder + path.sep)).map(folder => ({ uri: uri(folder) }))[0]
        }
    };
    const load = Module._load;
    try {
        Module._load = function (request, ...args) {
            return request === 'vscode' ? vscode : load.call(this, request, ...args);
        };
        return require('../out/src/cppProvider').KeilCppProvider;
    } finally {
        Module._load = load;
    }
}

test('a folder plan superseded while staging its C/C++ profile does not publish that profile', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cpp-plan-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const settings = path.join(directory, '.vscode');
    await fs.mkdir(settings);
    const folder = uri(directory);
    const doc = await project(path.join(directory, 'board.uvprojx'), 'Native', armOptions('<Define>NATIVE_BOARD</Define>'));
    const targets = [{ project: doc, target: doc.targets[0], tools: {} }];
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => targets);
    let superseded = false;
    const isCurrent = () => {
        superseded ||= readdirSync(settings).length > 0;
        return !superseded;
    };

    await provider.prepareNewFolders([folder], [folder], targets, isCurrent);
    assert.deepEqual(await fs.readdir(settings), [], 'a superseded plan must not leave a profile or its temporary file');
    assert(superseded, 'the plan became stale after its profile was staged');
});

test('the ARM fallback profile and individual headers use the selected language dialect and MicroLIB', async () => {
    const file = board('A');
    const options = `<TargetArmAds><ArmAdsMisc><useUlib>1</useUlib></ArmAdsMisc>
        <Cads><v6Lang>4</v6Lang><uGnu>0</uGnu><v6LangP>6</v6LangP></Cads></TargetArmAds>`;
    const doc = await project(file, 'Native', options, group(source('board.hpp') + source('board.h')));
    const current = { project: doc, target: doc.targets[0], tools: {} };
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [current]);
    const profile = provider.profileData(current);
    assert.equal(profile.cStandard, 'gnu99');
    assert.equal(profile.cppStandard, 'c++14');
    assert(profile.defines.includes('__MICROLIB'));
    const configs = provider.provideConfigurations(['board.h', 'board.hpp'].map(name => uri(path.join(path.dirname(file), name))));
    assert.deepEqual(configs.map(item => item.configuration.standard), ['gnu99', 'c++14']);
});

test('the source root gets a C/C++ profile when MDK-ARM is already a separate workspace folder', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cpp-roots-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const metadata = path.join(directory, 'MDK-ARM');
    await fs.mkdir(metadata);
    const sourceFolder = uri(directory);
    const doc = await project(path.join(metadata, 'board.uvprojx'), 'Native', armOptions('<Define>NATIVE_BOARD</Define>'));
    const targets = [{ project: doc, target: doc.targets[0], tools: {} }];
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => targets);

    await provider.prepareNewFolders([uri(metadata), sourceFolder], [sourceFolder], targets, () => true);
    const { configurations } = JSON.parse(await fs.readFile(path.join(directory, '.vscode', 'c_cpp_properties.json'), 'utf8'));
    assert.equal(configurations[0].configurationProvider, undefined);
    assert.deepEqual(configurations[0].defines, ['NATIVE_BOARD']);
    assert.equal(configurations[0].customConfigurationVariables?.keilUtilityWorkspaceFolder, sourceFolder.toString(),
        'the generated profile identifies the C/C++ workspace client that owns it');
    assert.deepEqual(await fs.readdir(metadata), [], 'preparation writes only the new source root, not existing roots');
});

test('C51 and C251 mdk imports configure the workspace folder that contains their sibling source', async t => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-legacy-cpp-roots-'));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    for (const [product, directoryName, version] of [['C51', 'MDK', 960], ['C251', 'mdk', 560]]) {
        const folder = path.join(temp, product);
        const metadata = path.join(folder, directoryName);
        const sourceFolder = uri(folder);
        const relativeInclude = path.join('..', 'user');
        const metadataSettings = path.join(metadata, '.vscode');
        const userProperties = JSON.stringify({ configurations: [{ name: 'Win32' }], version: 4 });
        await fs.mkdir(metadataSettings, { recursive: true });
        await fs.writeFile(path.join(metadataSettings, 'c_cpp_properties.json'), userProperties);
        const tag = `Target${product.slice(1)}`;
        const doc = await project(path.join(metadata, 'seekfree.uvproj'), product,
            `<${tag}><${product}><VariousControls><IncludePath>${relativeInclude}</IncludePath>` +
            `<Define>LEGACY_BOARD</Define></VariousControls></${product}></${tag}>`,
            `<Group><GroupName>user</GroupName><Files><File><FilePath>${relativeInclude}${path.sep}main.c` +
            '</FilePath></File></Files></Group>');
        const targets = [{ project: doc, target: doc.targets[0], tools: {} }];
        const KeilCppProvider = providerClass();
        const provider = new KeilCppProvider('test.keil', '', () => targets);

        const plan = planProjectFolders([metadata], new Set(), [doc.path]);
        assert.deepEqual(plan, { add: [folder], remove: [] },
            `${product} opens the board containing user/main.c without removing its user-owned mdk folder`);
        await provider.prepareNewFolders([uri(metadata), sourceFolder], plan.add.map(uri), targets, () => true);
        const { configurations: [profile] } = JSON.parse(await fs.readFile(path.join(folder, '.vscode', 'c_cpp_properties.json')));
        assert.equal(profile.name, 'Keil Utilities');
        assert(profile.includePath.includes(path.join(folder, 'user')));
        assert(profile.defines.includes(`__${product}__=${version}`));
        assert(profile.defines.includes('LEGACY_BOARD'));
        assert.equal(await fs.readFile(path.join(metadataSettings, 'c_cpp_properties.json'), 'utf8'), userProperties);
    }
});

test('a separate MDK-ARM folder does not apply its C/C++ profile to a wider workspace ancestor', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cpp-ancestor-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const metadata = path.join(directory, 'Firmware', 'MDK-ARM');
    await fs.mkdir(metadata, { recursive: true });
    const ancestor = uri(directory);
    const doc = await project(path.join(metadata, 'board.uvprojx'), 'Native', armOptions('<Define>NATIVE_BOARD</Define>'));
    const targets = [{ project: doc, target: doc.targets[0], tools: {} }];
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => targets);

    await provider.prepareNewFolders([uri(metadata), ancestor], [ancestor], targets, () => true);
    assert.deepEqual(await fs.readdir(directory), ['Firmware'], 'preparing the board must not configure an unrelated ancestor');
});

test('the active target owns a shared translation unit even inside another project workspace folder', async () => {
    const a = await project(board('A'), 'Active', armOptions('<Define>BOARD_A</Define>'),
        group(source('../B/shared.c') + source('../Outside/only-a.c')));
    const b = await project(board('B'), 'Other', armOptions('<Define>BOARD_B</Define>'), group(source('shared.c')));
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [a, b].map(project => ({
        project, target: project.targets[0], tools: {}
    })));
    const files = [uri(path.join(root, 'B', 'shared.c')), uri(path.join(root, 'Outside', 'only-a.c'))];
    assert.deepEqual(projectConfigurations(provider, files).map(row => row.configuration.defines),
        [['BOARD_A'], ['BOARD_A']]);
    const inspected = inspectSourceOptions(b, b.targets[0], { group: 0, file: 0 }, file => provider.sourceProjection(uri(file)));
    assert.equal(inspected.projectPath, b.path);
    assert.equal(inspected.target.controls.define, 'BOARD_B');
    assert.equal(inspected.editor.projectPath, a.path);
    assert.equal(inspected.editor.targetName, 'Active');
    assert.deepEqual(inspected.editor.configuration.defines, ['BOARD_A']);
});

test('an explicit header owner takes precedence over an active project directory match', async () => {
    const a = await project(board('A'), 'Active', armOptions('<Define>BOARD_A</Define>'));
    const b = await project(board('B'), 'Other', armOptions('<Define>BOARD_B</Define>'),
        group(source('../A/shared.h', '<Define>EXPLICIT_HEADER</Define>')));
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [a, b].map(project => ({
        project, target: project.targets[0], tools: {}
    })));
    const [result] = projectConfigurations(provider, [uri(path.join(root, 'A', 'shared.h'))]);
    assert.deepEqual(result.configuration.defines, ['BOARD_B', 'EXPLICIT_HEADER']);
});

test('the AC5 project claims an unlisted standalone header beside MDK-ARM', async () => {
    const folder = path.join(root, 'A');
    const file = path.join(folder, 'MDK-ARM', 'board.uvprojx');
    const doc = await project(file, 'STM32F1', armOptions('<Define>STM32F103xB</Define>'), '', false);
    const armccHeader = path.join(root, 'extension', 'keil-armcc-intellisense.h');
    const toolchainInclude = path.join(root, 'Keil', 'ARMCC', 'include');
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [{
        project: doc, target: doc.targets[0], tools: { armccHeader, toolchainInclude }
    }]);
    const header = uri(path.join(folder, 'Drivers', 'HAL', 'Inc', 'board_hal.h'));
    const unrelated = uri(path.join(root, 'B', 'other.h'));
    const [result, ...others] = projectConfigurations(provider, [header, unrelated]);
    assert.equal(result?.uri, header);
    assert.deepEqual(others, []);
    assert.deepEqual(result.configuration, {
        includePath: [path.dirname(file), toolchainInclude],
        defines: ['STM32F103xB'],
        compilerPath: '',
        intelliSenseMode: 'clang-arm',
        forcedInclude: [armccHeader]
    });
});

test('the C/C++ provider returns file-scoped configurations and workspace browse paths', async () => {
    const folder = path.join(root, 'A');
    const projectFile = path.join(folder, 'MDK-ARM', 'board.uvprojx');
    const sourceFile = path.join(folder, 'Src', 'debug.c');
    const target = await project(projectFile, 'Debug',
        armOptions('<Define>TARGET_FLAG=1</Define>'),
        group(source('../Src/debug.c', '<Define>FILE_FLAG=1</Define><IncludePath>File Headers</IncludePath>'),
            '<Define>GROUP_FLAG=1</Define><IncludePath>Debug Headers</IncludePath>'));
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [{ project: target, target: target.targets[0], tools: {} }]);
    const sourceUri = uri(sourceFile);

    assert.equal(provider.canProvideConfiguration(sourceUri), true);
    const [item] = provider.provideConfigurations([sourceUri]);
    assert.equal(item.uri, sourceUri);
    assert.deepEqual(item.configuration.defines, ['TARGET_FLAG=1', 'GROUP_FLAG=1', 'FILE_FLAG=1']);
    assert(item.configuration.includePath.includes(path.join(path.dirname(projectFile), 'Debug Headers')));
    assert(item.configuration.includePath.includes(path.join(path.dirname(projectFile), 'File Headers')));
    assert.equal(item.configuration.standard, 'c11');

    const browse = await provider.provideFolderBrowseConfiguration(uri(folder));
    assert(browse.browsePath.includes(path.join(path.dirname(projectFile), 'Debug Headers')));
    assert(browse.browsePath.includes(path.join(path.dirname(projectFile), 'File Headers')));
});

test('a nested project match wins over the parent of MDK-ARM', async () => {
    const folder = path.join(root, 'A');
    const outer = await project(path.join(folder, 'MDK-ARM', 'board.uvprojx'), 'Active',
        armOptions('<Define>OUTER_BOARD</Define>'));
    const inner = await project(path.join(folder, 'SubBoard', 'board.uvprojx'), 'Nested',
        armOptions('<Define>INNER_BOARD</Define>'));
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [outer, inner].map(project => ({
        project, target: project.targets[0], tools: {}
    })));
    const [header] = projectConfigurations(provider, [uri(path.join(folder, 'SubBoard', 'Inc', 'board.h'))]);
    assert.deepEqual(header.configuration.defines, ['INNER_BOARD']);
});

test('source options keeps both native row identities when IntelliSense uses an earlier duplicate', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const compiler = armOptions(`<IncludePath>Target INC</IncludePath><Define>LEVEL=0,TARGET</Define>
        <Undefine>SUPPRESS</Undefine><MiscControls>--not-projected -mthumb</MiscControls>`);
    const common = '<TargetCommonOption><IncludePath>Common INC</IncludePath><Cpu>CPUTYPE("Cortex-M4")</Cpu></TargetCommonOption>';
    const first = group(source('src/shared.c', `<Define>FIRST_FILE</Define><Undefine>FIRST_GROUP</Undefine>
        <MiscControls>-I"First File" -DFLAG=1</MiscControls>`), '<IncludePath>First Group</IncludePath><Define>LEVEL=1 FIRST_GROUP</Define>');
    const second = group(source('other.c') + source('src/shared.c', `<IncludePath>Local File</IncludePath><Define>LEVEL=3,LOCAL_FILE</Define>
        <Undefine>TARGET</Undefine><MiscControls>-mcpu=cortex-m33</MiscControls>`), `<IncludePath>Second Group</IncludePath>
        <Define>LEVEL=2,SECOND_GROUP</Define><Undefine>IGNORED</Undefine><MiscControls>-DSECOND_MISC</MiscControls>`);
    const doc = await project(file, 'Duplicate', common + compiler, first + second);
    const [target] = doc.targets;
    const armclang = path.join(root, 'Keil', 'armclang.exe');
    const toolchainInclude = path.join(root, 'Keil', 'include');
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [{ project: doc, target, tools: { armclang, toolchainInclude } }]);
    const resolveEditor = file => provider.sourceProjection(uri(file));
    const inspected = inspectSourceOptions(doc, target, { group: 1, file: 1 }, resolveEditor);
    const sourcePath = path.join(folder, 'src', 'shared.c');

    assert.deepEqual(inspected, {
        projectPath: file,
        target: {
            name: 'Duplicate', product: 'ARM', toolchain: 'AC6', projectIncludePath: 'Common INC',
            controls: { includePath: 'Target INC', define: 'LEVEL=0,TARGET', undefine: 'SUPPRESS', misc: '--not-projected -mthumb' }
        },
        group: {
            index: 1, name: 'Native',
            controls: { includePath: 'Second Group', define: 'LEVEL=2,SECOND_GROUP', undefine: 'IGNORED', misc: '-DSECOND_MISC' }
        },
        file: {
            index: 1, name: 'shared.c', path: sourcePath,
            controls: { includePath: 'Local File', define: 'LEVEL=3,LOCAL_FILE', undefine: 'TARGET', misc: '-mcpu=cortex-m33' }
        },
        editor: {
            projectPath: file,
            targetName: 'Duplicate',
            group: { index: 0, name: 'Native', fileIndex: 0 },
            configuration: {
                includePath: [folder, path.join(folder, 'Target INC'), path.join(folder, 'First Group'), path.join(folder, 'First File'),
                    path.join(folder, 'Common INC'), toolchainInclude],
                defines: ['LEVEL=1', 'TARGET', 'FIRST_FILE', 'FLAG=1'],
                compilerPath: armclang,
                compilerArgs: ['--target=arm-arm-none-eabi', '-mcpu=cortex-m4', '-mthumb', '-USUPPRESS', '-UFIRST_GROUP'],
                intelliSenseMode: 'clang-arm'
            }
        }
    });
    const supplied = provider.sourceProjection(uri(sourcePath));
    assert.deepEqual(inspected.editor.configuration, supplied?.configuration);
});

test('group source options shows declarations without projecting an arbitrary member file', async () => {
    const doc = await project(board('A'), 'Group scope', armOptions('<Define>BOARD</Define>'),
        group(source('main.c', '<Define>FILE</Define>'), '<Define>GROUP</Define>'));
    const inspected = inspectSourceOptions(doc, doc.targets[0], { group: 0 }, () => assert.fail('A group is not a URI'));
    assert.equal(inspected.target.controls.define, 'BOARD');
    assert.deepEqual(inspected.group, {
        index: 0,
        name: 'Native',
        controls: { includePath: '', define: 'GROUP', undefine: '', misc: '' }
    });
    assert.equal(inspected.file, undefined);
    assert.equal(inspected.editor, undefined);
});

test('source options rejects invalid native row indices without falling back to group scope', async () => {
    const doc = await project(board('A'), 'Rows', armOptions(''), group(source('main.c')));
    for (const reference of [{ group: -1 }, { group: 0.5 }, { group: 1 }, { group: 0, file: -1 }, { group: 0, file: 1 }]) {
        assert.equal(inspectSourceOptions(doc, doc.targets[0], reference, () => assert.fail('Invalid row')), undefined);
    }
});

test('source options preserves native declarations for a file with no editor projection', async () => {
    const doc = await project(board('A'), 'Assembly', armOptions('<Define>BOARD</Define>'),
        group(source('startup.s', '<MiscControls>native only</MiscControls>')));
    const [target] = doc.targets;
    const KeilCppProvider = providerClass();
    const provider = new KeilCppProvider('test.keil', '', () => [{ project: doc, target, tools: {} }]);
    const inspected = inspectSourceOptions(doc, target, { group: 0, file: 0 }, file => provider.sourceProjection(uri(file)));
    assert.equal(inspected.file.name, 'startup.s');
    assert.equal(inspected.file.controls.misc, 'native only');
    assert.equal(inspected.editor, undefined);
});

test('source options reports parsed assembler controls at target, group, and file scope', async () => {
    const targetOptions = `<TargetArmAds><Cads><VariousControls><Define>C_TARGET</Define></VariousControls></Cads>
        <Aads><VariousControls><IncludePath>Target Asm</IncludePath><Define>ASM_TARGET</Define>
        <Undefine>REMOVE_TARGET</Undefine><MiscControls>--target-asm</MiscControls></VariousControls></Aads></TargetArmAds>`;
    const fileOptions = `<File><FilePath>startup.s</FilePath><FileOption><FileArmAds>
        <Cads><VariousControls><Define>C_FILE</Define></VariousControls></Cads>
        <Aads><VariousControls><IncludePath>File Asm</IncludePath><Define>ASM_FILE</Define>
        <MiscControls>--file-asm</MiscControls></VariousControls></Aads>
        </FileArmAds></FileOption></File>`;
    const doc = await project(board('A'), 'Assembly', targetOptions,
        group(fileOptions, '<Define>C_GROUP</Define>',
            '<IncludePath>Group Asm</IncludePath><Undefine>REMOVE_ASM</Undefine>'));
    const inspected = inspectSourceOptions(doc, doc.targets[0], { group: 0, file: 0 }, () => undefined);

    assert.deepEqual(inspected.target.assemblerControls, {
        includePath: 'Target Asm', define: 'ASM_TARGET', undefine: 'REMOVE_TARGET', misc: '--target-asm'
    });
    assert.deepEqual(inspected.group.assemblerControls, {
        includePath: 'Group Asm', define: '', undefine: 'REMOVE_ASM', misc: ''
    });
    assert.deepEqual(inspected.file.assemblerControls, {
        includePath: 'File Asm', define: 'ASM_FILE', undefine: '', misc: '--file-asm'
    });

    const rendered = sourceOptionsView.formatSourceOptionsInspection(inspected, key => key);
    assert.match(rendered, /assemblerIncludePath: Target Asm/);
    const sections = rendered.split('\nsourceOptionsAssembler\n');
    assert.equal(sections.length, 4, 'target, group and file assembly options have separate labeled sections');
    assert.match(sections[1], /assemblerIncludePath: Target Asm/);
    assert.match(sections[1], /defines: ASM_TARGET/);
    assert.match(sections[1], /undefines: REMOVE_TARGET/);
    assert.match(sections[1], /compilerArguments: --target-asm/);
    assert.match(sections[2], /assemblerIncludePath: Group Asm/);
    assert.match(sections[2], /undefines: REMOVE_ASM/);
    assert.match(sections[3], /assemblerIncludePath: File Asm/);
    assert.match(sections[3], /defines: ASM_FILE/);
    assert.match(sections[3], /compilerArguments: --file-asm/);
});

test('native paths and arguments project through target, group and file without losing order or overrides', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const common = '<TargetCommonOption><IncludePath>../Custom INC</IncludePath></TargetCommonOption>';
    const compiler = armOptions(`<Define>OLD=0, EXISTING=1</Define><IncludePath>Board</IncludePath>
        <MiscControls>-D TARGET=1 -DOLD=1 -I"Target Headers" --preinclude bogus.h</MiscControls>`);
    const files = group(source('main.c', `<Define>FILE=1</Define>
        <MiscControls>-U OLD -D OLD=3 -U GROUP -I"File Headers"</MiscControls>`),
    `<Define>GROUP=0</Define><MiscControls>-DGROUP=1 -U EXISTING -DQUOTED="\\&quot;a b\\&quot;" -I ".\\Group Headers" -D OLD=2</MiscControls>`);
    const [target] = (await project(file, 'Active', common + compiler, files)).targets;
    const effective = sourceConfiguration(folder, target, path.join(folder, 'main.c'));
    assert.deepEqual(effective.defines, ['TARGET=1', 'QUOTED="a b"', 'FILE=1', 'OLD=3']);
    const includes = [folder, path.join(folder, 'Board'), path.join(folder, 'Target Headers'),
        path.join(folder, 'Group Headers'), path.join(folder, 'File Headers'), path.join(root, 'Custom INC')];
    assert.deepEqual(effective.includePath, includes);
    assert.deepEqual(new Set(browsePaths(folder, target, {})), new Set(includes));
    assert.deepEqual(sourceConfiguration(folder, target, path.join(root, 'Custom INC', 'custom.h')).defines,
        ['OLD=1', 'EXISTING=1', 'TARGET=1']);
});

test('AC6 probing uses the concrete CPU, including an explicit source override', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const armclang = path.join(root, 'Keil', 'ARMCLANG', 'bin', 'armclang.exe');
    const env = { armclang, toolchainInclude: path.resolve(armclang, '../../include') };
    const options = `<TargetCommonOption><Cpu>IRAM(0x20000000,0x10000) CPUTYPE("Cortex-M4")</Cpu></TargetCommonOption>
        <TargetArmAds><ArmAdsMisc><AdsCpuType>"Cortex-M3"</AdsCpuType></ArmAdsMisc><Cads><VariousControls>
        <MiscControls>-mfpu=fpv4-sp-d16 -mfloat-abi=hard</MiscControls></VariousControls></Cads></TargetArmAds>`;
    const [target] = (await project(file, 'Known CPU', options,
        group(source('secure.c', '<MiscControls>-mcpu cortex-m33</MiscControls>')))).targets;
    const config = targetConfiguration(folder, target, env);
    assert.equal(config.compilerPath, armclang);
    assert.deepEqual(config.compilerArgs,
        ['--target=arm-arm-none-eabi', '-mcpu=cortex-m4', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard']);
    assert(sourceConfiguration(folder, target, path.join(folder, 'secure.c'), env).compilerArgs.includes('-mcpu=cortex-m33'));
});

test('only AC5 with local runtime headers uses ARMCC header compatibility', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const armccHeader = path.join(root, 'extension', 'keil-armcc-intellisense.h');
    const toolchainInclude = path.join(root, 'Keil', 'ARMCC', 'include');
    const options = armOptions('<Define>BOARD=1</Define>');
    const [ac5] = (await project(file, 'AC5', options, '', false)).targets;
    const [ac6] = (await project(file, 'AC6', options)).targets;
    assert.deepEqual(targetConfiguration(folder, ac5, { armccHeader, toolchainInclude }), {
        includePath: [folder, toolchainInclude],
        defines: ['BOARD=1'],
        compilerPath: '',
        intelliSenseMode: 'clang-arm',
        forcedInclude: [armccHeader]
    });
    assert.equal(targetConfiguration(folder, ac5, { armccHeader }).forcedInclude, undefined);
    assert.equal(targetConfiguration(folder, ac6, { armccHeader, toolchainInclude }).forcedInclude, undefined);
});

test('ARMCC macro queries use effective CPU and FPU, filter unrelated macros, and cache by compiler and target', async () => {
    const calls = [];
    const resolveDefines = createArmccMacroResolver(async (executable, args) => {
        calls.push({ executable, args });
        return [
            '#define __ARMCC_VERSION 5060750',
            '#define __TARGET_CPU_CORTEX_M4 1',
            '#define __TARGET_ARCH_7E_M 1',
            '#define __ARM_FEATURE_DSP 1',
            '#define __APCS_INTERWORK 1',
            '#define __thumb__ 1',
            '#define __STDC__ 1',
            '#define __EDG__ 1',
            '#define __GNUC__ 4'
        ].join('\n');
    });
    const executable = path.join(root, 'Keil', 'ARMCC', 'bin', 'armcc.exe');
    const target = {
        cpu: 'IRAM(0x20000000,0x10000) CPUTYPE("Cortex-M3")',
        controls: { misc: '--cpu="Cortex-M4" --fpu FPv4-SP' }
    };

    const defines = await resolveDefines(executable, target);
    assert.deepEqual(calls[0], {
        executable,
        args: ['--list_macros', '--cpu', 'Cortex-M4', '--fpu=FPv4-SP']
    });
    assert(defines.includes('__ARMCC_VERSION=5060750'));
    assert(defines.includes('__TARGET_CPU_CORTEX_M4=1'));
    assert(defines.includes('__ARM_FEATURE_DSP=1'));
    assert(defines.includes('__APCS_INTERWORK=1'));
    assert(defines.includes('__thumb__=1'));
    assert.equal(defines.some(value => /__STDC__|__EDG__|__GNUC__/.test(value)), false);

    await resolveDefines(executable, target);
    await resolveDefines(executable, { ...target, controls: { misc: '--cpu Cortex-M4 --fpu=VFPv3' } });
    await resolveDefines(path.join(root, 'Other', 'ARMCC', 'bin', 'armcc.exe'), target);
    assert.equal(calls.length, 3, 'the cached result is scoped to one compiler, CPU, and FPU combination');
});

test('ARMCC macro query failures and unsafe or missing CPU values produce no queried macros', async () => {
    let calls = 0;
    const resolveDefines = createArmccMacroResolver(async () => {
        calls++;
        throw new Error('compiler query failed');
    });
    const executable = path.join(root, 'Keil', 'ARMCC', 'bin', 'armcc.exe');
    const target = { cpu: 'CPUTYPE("Cortex-M3")' };

    assert.deepEqual(await resolveDefines(executable, target), []);
    assert.deepEqual(await resolveDefines(executable, target), []);
    assert.deepEqual(await resolveDefines(executable, { cpu: 'invalid CPU name' }), []);
    assert.equal(calls, 2, 'failed compiler queries can be retried after an installation is repaired');
});

test('AC5 clang IntelliSense omits ARMCC identity macros and keeps target macros', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const [target] = (await project(file, 'AC5', armOptions('<Define>BOARD=1,__CC_ARM=0</Define>'), '', false)).targets;
    target.compilerVersionCode = '5060750';
    const config = targetConfiguration(folder, target, {
        compilerDefines: ['__CC_ARM=1', '__ARMCC_VERSION=5060750', '__TARGET_CPU_CORTEX_M3=1']
    });
    assert.deepEqual(config.defines, ['__TARGET_CPU_CORTEX_M3=1', 'BOARD=1']);
});

test('AC5 clang IntelliSense does not invent ARMCC identity macros when compiler query fails', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const [target] = (await project(file, 'AC5', armOptions('<Define>BOARD=1</Define>'), '', false)).targets;
    target.compilerVersionCode = '5060750';
    const config = targetConfiguration(folder, target, {});
    assert.deepEqual(config.defines, ['BOARD=1']);
});

test('AC5 can query an installed ArmClang for editor defaults without changing its runtime headers', async () => {
    const file = board('AC5');
    const folder = path.dirname(file);
    const armclang = path.join(root, 'Keil', 'ARMCLANG', 'bin', 'armclang.exe');
    const toolchainInclude = path.join(root, 'Keil', 'ARMCC', 'include');
    const armccHeader = path.join(root, 'Extension', 'keil-armcc-intellisense.h');
    const [target] = (await project(file, 'STM32L496',
        '<TargetCommonOption><Cpu>CPUTYPE("Cortex-M4")</Cpu></TargetCommonOption>' +
        armOptions('<Define>USE_HAL_DRIVER,STM32L496xx</Define>'), '', false)).targets;
    const header = path.join(folder, 'stm32l4xx_hal.h');
    const config = sourceConfiguration(folder, target, header, {
        ac5EditorProbe: armclang, armccHeader, toolchainInclude,
        compilerExecutable: path.join(root, 'Keil', 'ARMCC', 'bin', 'armcc.exe')
    });
    assert.equal(config.compilerPath, armclang);
    assert.deepEqual(config.compilerArgs, [
        '--target=arm-arm-none-eabi', '-mcpu=cortex-m4', '-mthumb', '-U__CC_ARM', '-U__ARMCC_VERSION'
    ]);
    assert.deepEqual(config.includePath, [folder, toolchainInclude]);
    assert.deepEqual(config.forcedInclude, [armccHeader]);
    assert.deepEqual(config.defines, ['USE_HAL_DRIVER', 'STM32L496xx']);
    assert.equal(sourceConfiguration(folder, { ...target, cpu: undefined, armCpu: undefined }, header, {
        ac5EditorProbe: armclang, armccHeader, toolchainInclude
    }).compilerPath, '', 'do not query using a guessed CPU');
});

test('AC5 falls back to core-matched compatibility macros without ArmClang and supports --cpu and extraDefines', async () => {
    const file = board('AC5Fallback');
    const folder = path.dirname(file);
    const toolchainInclude = path.join(root, 'Keil', 'ARMCC', 'include');
    const armccHeader = path.join(root, 'Extension', 'keil-armcc-intellisense.h');
    const [m3] = (await project(file, 'STM32F103VE',
        '<TargetCommonOption><Cpu>IRAM(0x20000000,0x10000) CPUTYPE("Cortex-M3")</Cpu></TargetCommonOption>' +
        armOptions('<Define>USE_HAL_DRIVER,STM32F103xE</Define>'), '', false)).targets;
    const m3Config = targetConfiguration(folder, m3, { armccHeader, toolchainInclude });
    assert.equal(m3Config.compilerPath, '');
    assert.deepEqual(m3Config.forcedInclude, [armccHeader]);
    assert.deepEqual(m3Config.defines, [
        'USE_HAL_DRIVER', 'STM32F103xE', '__GNUC__=4', '__GNUC_MINOR__=2', '__ARM_ARCH_7M__=1'
    ]);

    const [m4Misc] = (await project(file, 'AC5MiscCpu',
        armOptions('<MiscControls>--cpu Cortex-M4</MiscControls>'), '', false)).targets;
    assert.deepEqual(targetConfiguration(folder, m4Misc, { armccHeader, toolchainInclude }).defines, [
        '__GNUC__=4', '__GNUC_MINOR__=2', '__ARM_ARCH_7EM__=1'
    ]);

    const [m0plus] = (await project(file, 'AC5M0Plus',
        '<TargetCommonOption><Cpu>CPUTYPE("Cortex-M0+")</Cpu></TargetCommonOption>' +
        armOptions('<Undefine>__GNUC__</Undefine>'), '', false)).targets;
    assert.deepEqual(targetConfiguration(folder, m0plus, { armccHeader, toolchainInclude }).defines, [
        '__ARM_ARCH_6M__=1'
    ]);

    const [explicitGnu] = (await project(file, 'AC5Gnu',
        '<TargetCommonOption><Cpu>CPUTYPE("Cortex-M3")</Cpu></TargetCommonOption>' +
        armOptions('<Define>__GNUC__=7</Define>'), '', false)).targets;
    assert.deepEqual(targetConfiguration(folder, explicitGnu, { armccHeader, toolchainInclude }).defines, [
        '__GNUC__=7', '__ARM_ARCH_7M__=1'
    ]);

    const withExtra = targetConfiguration(folder, m3, {
        armccHeader, toolchainInclude,
        extraDefines: ['__GNUC__=9', '__declspec(x)=', 'BAD(1+2)=1', 'CTRL=1\u0000', '   ', '1INVALID=1']
    });
    assert.deepEqual(withExtra.defines, [
        'USE_HAL_DRIVER', 'STM32F103xE', '__GNUC__=9', '__GNUC_MINOR__=2', '__ARM_ARCH_7M__=1', '__declspec(x)='
    ]);
});

test('AC6 keeps its local includes without probing an unknown CPU as ARM7TDMI', async () => {
    const folder = path.dirname(board('A'));
    const env = { armclang: path.join(root, 'armclang.exe'), toolchainInclude: path.join(root, 'include') };
    const [target] = (await project(board('A'), 'Unknown CPU',
        armOptions('<MiscControls>--target=arm-arm-none-eabi</MiscControls>'))).targets;
    const config = targetConfiguration(folder, target, env);
    assert.equal(config.compilerPath, '');
    assert.equal(config.compilerArgs, undefined);
    assert(config.includePath.includes(env.toolchainInclude));
});

test('an explicit AC6 architecture permits probing when device CPU metadata is unavailable', async () => {
    const folder = path.dirname(board('A'));
    const armclang = path.join(root, 'armclang.exe');
    const [target] = (await project(board('A'), 'Architecture',
        armOptions('<MiscControls>-march armv8-m.main -U __EXAMPLE__</MiscControls>'))).targets;
    const config = targetConfiguration(folder, target, { armclang });
    assert.equal(config.compilerPath, armclang);
    assert.deepEqual(config.compilerArgs, ['--target=arm-arm-none-eabi', '-march=armv8-m.main', '-U__EXAMPLE__']);
});

test('C51 and C251 keep their legacy configuration and configured local includes', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const legacyHeader = path.join(root, 'keil-8051-intellisense.h');
    const toolchainInclude = path.join(root, 'Keil', 'INC');
    for (const [tag, product, version] of [['51', 'C51', 960], ['251', 'C251', 560]]) {
        const [target] = (await project(file, product,
            `<TargetCommonOption><IncludePath>Custom INC</IncludePath></TargetCommonOption><Target${tag}/>`,
            group(source('main.c')), false)).targets;
        const config = sourceConfiguration(folder, target, path.join(folder, 'main.c'), { toolchainInclude, legacyHeader });
        assert.deepEqual(config, {
            includePath: [folder, path.join(folder, 'Custom INC'), toolchainInclude],
            defines: [`__${product}__=${version}`, `__VSCODE_${product}__`],
            compilerPath: '',
            forcedInclude: [legacyHeader],
            intelliSenseMode: 'gcc-x86',
            standard: 'c89'
        });
    }
});

test('C51 and C251 add existing vendor headers after project includes without accepting path fragments', async t => {
    const installation = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-vendor-headers-'));
    t.after(() => fs.rm(installation, { recursive: true, force: true }));
    const binary = path.join(installation, 'UV4');
    await fs.mkdir(binary);
    const executable = path.join(binary, 'UV4.exe');
    await fs.writeFile(executable, '');
    const tools = await readKeilInstallation(executable);
    const file = board('A');
    const folder = path.dirname(file);
    for (const product of ['C51', 'C251']) {
        const include = path.join(installation, product, 'INC');
        const vendorInclude = path.join(include, 'Silicon Labs');
        await fs.mkdir(path.join(vendorInclude, 'Nested'), { recursive: true });
        await fs.mkdir(path.join(installation, product, 'Outside'));
        for (const [vendor, installedInclude] of [['Silicon Labs', vendorInclude], ['Not installed', undefined],
            ['Silicon Labs/Nested', undefined], ['../Outside', undefined], ['..\\Outside', undefined], ['..', undefined]]) {
            const [target] = (await project(file, product, `<TargetCommonOption><Vendor>${vendor}</Vendor>
                <IncludePath>Project Headers</IncludePath></TargetCommonOption><Target${product.slice(1)}/>`,
                group(source('main.c')), false)).targets;
            const expected = [folder, path.join(folder, 'Project Headers'), include];
            if (installedInclude) expected.push(installedInclude);
            const env = toolchainEnvironment(tools, target);
            assert.deepEqual(sourceConfiguration(folder, target, path.join(folder, 'main.c'), env).includePath, expected, vendor);
            assert.deepEqual(browsePaths(folder, target, env), expected, vendor);
        }
    }
});

test('C51 and C251 find device headers through the native register-file directory', async t => {
    const installation = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-register-headers-'));
    t.after(() => fs.rm(installation, { recursive: true, force: true }));
    const tools = await readKeilInstallation(path.join(installation, 'UV4', 'UV4.exe'));
    const file = path.join(path.dirname(board('A')), 'board.uvproj');
    const folder = path.dirname(file);
    for (const [product, vendor, registerPath, header, parts, vendorFallback] of [
        ['C51', 'Silicon Laboratories, Inc.', 'Cygnal\\', 'C8051F000.H', ['Cygnal']],
        ['C251', 'Atmel', 'ÿATMELWM\\', 'REG251G1.H', ['ATMELWM']],
        ['C51', 'SiLABS', '.\\SiLABS\\EFM8BB1\\inc\\', 'SI_EFM8BB1_Register_Enums.h', ['SiLABS', 'EFM8BB1', 'inc'], 'SiLABS']
    ]) {
        const include = path.join(installation, product, 'INC');
        const deviceInclude = path.join(include, ...parts);
        await fs.mkdir(deviceInclude, { recursive: true });
        await fs.writeFile(path.join(deviceInclude, header), '');
        const [target] = (await project(file, product, `<TargetCommonOption><Vendor>${vendor}</Vendor>
            <RegisterFile>${header}</RegisterFile><RegisterFilePath>${registerPath}</RegisterFilePath>
            <IncludePath>Project Headers</IncludePath></TargetCommonOption><Target${product.slice(1)}/>`,
            group(source('main.c')), false)).targets;
        const env = toolchainEnvironment(tools, target);
        const expected = [folder, path.join(folder, 'Project Headers'), include, deviceInclude,
            ...(vendorFallback ? [path.join(include, vendorFallback)] : [])];
        assert.deepEqual(sourceConfiguration(folder, target, path.join(folder, 'main.c'), env).includePath, expected, header);
        assert.deepEqual(browsePaths(folder, target, env), expected, header);
    }
});

test('a legacy native register-file path cannot add an include directory outside the compiler include root', async t => {
    const installation = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-register-root-'));
    t.after(() => fs.rm(installation, { recursive: true, force: true }));
    const include = path.join(installation, 'C251', 'INC');
    const outside = path.join(installation, 'C251', 'Outside');
    await fs.mkdir(include, { recursive: true });
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(include, 'Linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const tools = await readKeilInstallation(path.join(installation, 'UV4', 'UV4.exe'));
    const file = board('A');
    const folder = path.dirname(file);
    for (const registerPath of [outside, '../Outside', 'ÿ..\\Outside', '\\Outside', '.. \\Outside', 'Linked', 'Missing']) {
        const [target] = (await project(file, 'C251', `<TargetCommonOption>
            <RegisterFilePath>${registerPath}</RegisterFilePath></TargetCommonOption><Target251/>`,
            group(source('main.c')), false)).targets;
        const env = toolchainEnvironment(tools, target);
        assert.deepEqual(sourceConfiguration(folder, target, path.join(folder, 'main.c'), env).includePath,
            [folder, include], registerPath);
    }
});

test('C51 and C251 project native DEFINE and INCDIR directives through target, group and file options', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const compiler = (tag, controls) => `<${tag}><VariousControls>${controls}</VariousControls></${tag}>`;
    for (const [tag, product, groupFileTag, version] of [['51', 'C51', '51', 960], ['251', 'C251', '251', 560], ['251', 'C251', '51', 560]]) {
        const options = `<Target${tag}>${compiler(product, `
            <MiscControls>DEFINE (BOARD=1, BASE) INCDIR(".\\Board Headers";.\\Headers)</MiscControls>
        `)}</Target${tag}>`;
        const groups = `<Group><GroupName>Legacy sources</GroupName>
            <GroupOption><Group${groupFileTag}>${compiler(product, `
                <MiscControls>df(BOARD=2, GROUP) INCDIR(../Group)</MiscControls>
            `)}</Group${groupFileTag}></GroupOption>
            <Files><File><FilePath>main.c</FilePath><FileOption><File${groupFileTag}>${compiler(product, `
                <Undefine>GROUP</Undefine><MiscControls>DEFINE(LOCAL=3) incdir(./Local)</MiscControls>
            `)}</File${groupFileTag}></FileOption></File></Files>
        </Group>`;
        const [target] = (await project(file, product, options, groups, false)).targets;
        const config = sourceConfiguration(folder, target, path.join(folder, 'main.c'));
        assert.deepEqual(config.defines, [`__${product}__=${version}`, `__VSCODE_${product}__`, 'BOARD=2', 'BASE', 'LOCAL=3']);
        assert.deepEqual(config.includePath, [folder, path.join(folder, 'Board Headers'), path.join(folder, 'Headers'),
            path.join(root, 'Group'), path.join(folder, 'Local')]);
    }
});

test('C251 file includes replace group includes while target and inherited INCDIR arguments remain', async () => {
    const file = board('A');
    const folder = path.dirname(file);
    const compiler = controls => `<C251><VariousControls>${controls}</VariousControls></C251>`;
    for (const scope of ['251', '51']) {
        for (const [fileControls, includeFolders] of [
            [undefined, ['Group', 'Target', 'TargetArgs', 'GroupArgs']],
            ['', ['Target', 'TargetArgs', 'GroupArgs']],
            ['<IncludePath>File</IncludePath><MiscControls>INCDIR(FileArgs)</MiscControls>',
                ['File', 'Target', 'TargetArgs', 'GroupArgs', 'FileArgs']]
        ]) {
            const options = `<Target251>${compiler('<IncludePath>Target</IncludePath><Define>BOARD</Define>' +
                '<MiscControls>INCDIR(TargetArgs)</MiscControls>')}</Target251>`;
            const groups = `<Group><GroupName>Sources</GroupName><GroupOption><Group${scope}>` +
                compiler('<IncludePath>Group</IncludePath><Define>GROUP</Define><MiscControls>INCDIR(GroupArgs)</MiscControls>') +
                `</Group${scope}></GroupOption><Files><File><FilePath>main.c</FilePath>` +
                (fileControls === undefined ? '' : `<FileOption><File${scope}>${compiler(fileControls)}</File${scope}></FileOption>`) +
                '</File></Files></Group>';
            const [target] = (await project(file, 'C251', options, groups, false)).targets;
            const config = sourceConfiguration(folder, target, path.join(folder, 'main.c'));
            assert.deepEqual(config.includePath, [folder, ...includeFolders.map(name => path.join(folder, name))]);
            assert.deepEqual(config.defines, ['__C251__=560', '__VSCODE_C251__', 'BOARD', 'GROUP']);
        }
    }
});

test('project parsing leaves unset listing directories blank and honors library-only output', async () => {
    for (const options of [
        '<ListingPath> </ListingPath><CreateLib>1</CreateLib>',
        '<CreateExecutable>0</CreateExecutable>'
    ]) {
        const [target] = (await project(board('A'), 'Library',
            '<TargetCommonOption><OutputName>board</OutputName>' + options + '</TargetCommonOption><TargetArmAds/>')).targets;
        assert.equal(target.listing, undefined);
        assert.equal(target.executableDisabled, true);
        assert.equal(target.executable, undefined);
    }
});

test('project parsing identifies targets that delegate native programming to an external tool', async () => {
    for (const enabled of [true, false]) {
        const [target] = (await project(board('A'), 'Board',
            `<TargetArmAds/><Utilities><Flash1><UseExternalTool>${+enabled}</UseExternalTool></Flash1></Utilities>`)).targets;
        assert.equal(target.externalFlash, enabled ? true : undefined);
    }
});
