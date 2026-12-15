const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const extension = require('../package.json');

test('pyOCD selects an exact, unambiguous probe from its JSON inventory', () => {
    const { parsePyOcdProbes, matchingProbe } = require('../out/src/flashProbes');
    const inventory = boards => JSON.stringify({ version: { major: 1, minor: 1 }, status: 0, boards });
    const probe = unique_id => ({ unique_id, vendor_name: 'Arm', product_name: 'CMSIS-DAP' });
    const probes = parsePyOcdProbes(inventory([probe('ABC'), probe('ABCD'), probe('XYZ')]));
    assert.deepEqual(matchingProbe(probes, 'ABC'), { id: 'ABC', name: 'Arm CMSIS-DAP' });
    assert.equal(matchingProbe(probes, 'AB'), undefined);
    assert.equal(matchingProbe(probes), undefined);
    assert.equal(matchingProbe(probes.slice(0, 1)), probes[0]);
    assert.equal(matchingProbe(parsePyOcdProbes(inventory([probe('ABC'), probe('ABC')])), 'ABC'), undefined);
    assert.throws(() => parsePyOcdProbes('{"status":1,"error":"USB unavailable"}'), /USB unavailable/);
});

test('contributes native project and build trees with localized menus and task types', () => {
    assert.equal(extension.displayName, 'Keil Utilities');
    assert.equal(extension.name, 'keilutility');
    const { viewsContainers, views, viewsWelcome, commands, menus, taskDefinitions } = extension.contributes;
    assert.equal(menus['explorer/context'][0].command, 'keilUtility.import');
    assert(menus['explorer/context'].some(item => item.submenu === 'keilUtility.importArchitecture' &&
        item.when === menus['explorer/context'][0].when));
    assert.deepEqual(menus['keilUtility.importArchitecture'].map(entry => entry.command),
        ['keilUtility.importC251', 'keilUtility.importC51', 'keilUtility.importARM']);
    for (const suffix of ['Board.uvprojx', 'Board.UVPROJ', 'Workspace.uvmpw']) {
        const condition = menus['explorer/context'][0].when;
        assert(new RegExp(condition.split('/')[1], 'i').test(path.extname(suffix)));
    }
    const [container] = viewsContainers.activitybar;
    assert.equal(viewsContainers.activitybar.length, 1);
    const workbench = views[container.id];
    assert.deepEqual(workbench.map(view => [view.id, view.type ?? 'tree']), [
        ['keilUtility.projects', 'tree'], ['keilUtility.activeProject', 'tree'], ['keilUtility.tools', 'tree']
    ]);
    assert.deepEqual(workbench.map(view => view.when), [undefined, 'keilUtility.hasProject', 'keilUtility.hasProject']);
    assert(workbench[1].initialSize >= 6, 'the action rows get the main sidebar allocation');
    assert.equal(workbench[2].initialSize, 5, 'utilities stay visible with quick actions');
    const registered = new Set(commands.map(command => command.command));
    for (const [placement, entries] of Object.entries(menus)) {
        for (const entry of entries) {
            if (entry.submenu) assert(extension.contributes.submenus.some(menu => menu.id === entry.submenu));
            else assert(registered.has(entry.command), `unregistered command in ${placement}: ${entry.command}`);
        }
    }
    for (const locale of ['../package.nls.json', '../package.nls.zh-CN.json']) {
        const messages = require(locale);
        assert([...commands.map(command => command.title), ...workbench.map(view => view.name)]
            .every(key => !!messages[key.slice(1, -1)]));
        const welcome = messages[viewsWelcome.find(view => view.view === 'keilUtility.projects').contents.slice(1, -1)];
        assert.match(welcome, /\]\(command:keilUtility\.import\)/);
        for (const product of ['C251', 'C51', 'ARM']) {
            assert(welcome.includes(`command:keilUtility.import${product}`));
        }
        assert.match(welcome, /\]\(command:keilUtility\.discover\)/);
    }
    const targetEntries = Object.entries(menus).flatMap(([placement, entries]) =>
        entries.filter(entry => entry.command === 'keilUtility.targetSettings').map(entry => ({ placement, ...entry })));
    const settingsWhen = 'keilUtility.hasProject && isWorkspaceTrusted';
    assert.equal(commands.find(entry => entry.command === 'keilUtility.targetSettings').enablement, settingsWhen,
        'opening Target Options remains available during builds and after failed reads without enabling project edits');
    assert.equal(targetEntries.find(entry => entry.placement === 'commandPalette')?.when, settingsWhen);
    const visibleTargets = targetEntries.filter(entry => entry.placement !== 'commandPalette');
    assert.deepEqual(visibleTargets.map(entry => [entry.placement, entry.group]), [['view/title', 'navigation@2']],
        'Target Options keeps exactly one title bar shortcut');
    assert(menus['view/item/context'].every(entry => entry.command !== 'keilUtility.targetSettings'),
        'the utilities row does not add a context menu duplicate');
    for (const action of ['createTarget', 'deleteTarget', 'workspaceBuild', 'workspaceRebuild', 'exportCompilationDatabase', 'compileFile', 'moveFile']) {
        const command = `keilUtility.${action}`;
        assert(registered.has(command), `${command} is registered`);
        for (const locale of ['../package.nls.json', '../package.nls.zh-CN.json']) {
            const messages = require(locale);
            assert(messages[`command.${action}`], `${action} has a ${locale} command label`);
        }
    }
    for (const action of ['workspaceBuild', 'workspaceRebuild']) {
        const command = commands.find(entry => entry.command === `keilUtility.${action}`);
        assert.equal(command.enablement, 'keilUtility.canWorkspaceBuild');
        assert(menus.commandPalette.some(entry => entry.command === command.command &&
            entry.when === 'keilUtility.hasProjects && keilUtility.canWorkspaceBuild'));
    }
    assert.equal(visibleTargets.length, 1, 'Target Options keeps its title bar shortcut');
    assert.equal(visibleTargets[0].placement, 'view/title');
    const inspector = Object.entries(menus).flatMap(([placement, entries]) =>
        entries.filter(entry => entry.command === 'keilUtility.inspectSourceOptions').map(entry => ({ placement, ...entry })));
    assert.deepEqual(inspector.map(entry => entry.placement), ['view/item/context', 'commandPalette']);
    const scope = new RegExp(inspector[0].when.split('/')[1]);
    for (const context of ['sourceGroup', 'sourceGroupExcluded', 'sourceFile', 'sourceFileExcluded',
        'sourceFileProtected', 'sourceFileExcludedProtected']) assert(scope.test(context));
    for (const context of ['sourceDirectory', 'sourceFileAmbiguous', 'sourceFileAmbiguousProtected', 'rteFile', 'activeTarget']) {
        assert(!scope.test(context));
    }
    assert.equal(inspector[1].when, 'false');
    const operations = ['createFolder', 'createFile', 'addFolder', 'addFiles'];
    const sourceMenus = menus['view/item/context'].filter(entry =>
        operations.some(action => entry.command === `keilUtility.${action}`) && !entry.group.startsWith('inline'));
    const menusForSourceContext = context => sourceMenus.filter(entry =>
        entry.when.startsWith('view == keilUtility.activeProject && viewItem =~ /') &&
        new RegExp(entry.when.split('/')[1]).test(context));
    const directoryMenus = menusForSourceContext('sourceDirectory');
    assert.deepEqual(directoryMenus.map(entry => entry.command), operations.map(action => `keilUtility.${action}`));
    assert.deepEqual(menusForSourceContext('activeTarget').map(entry => entry.command),
        operations.map(action => `keilUtility.${action}`), 'the target row offers all root source operations');
    const groupMenus = sourceMenus.filter(entry => !directoryMenus.includes(entry));
    assert.deepEqual(groupMenus.map(entry => entry.command), ['keilUtility.createFile', 'keilUtility.addFiles', 'keilUtility.addFolder']);
    for (const entry of groupMenus) {
        assert.match(entry.when, /^view == keilUtility\.activeProject && viewItem =~ \//);
        const context = new RegExp(entry.when.split('/')[1]);
        assert(context.test('sourceGroup') && context.test('sourceGroupExcluded'));
        assert(!context.test('sourceGroups') && !context.test('sourceDirectory') && !context.test('sourceFile'));
    }
    for (const action of operations.slice(1)) {
        assert(menus.commandPalette.some(entry => entry.command === `keilUtility.${action}` && entry.when === 'false'));
    }
    assert.deepEqual(taskDefinitions.find(task => task.type === 'keil-utility')?.required, ['operation']);
});

test('physical source operations are contextual and compiler/flash configuration commands have explicit gates', () => {
    const { commands, menus, configuration } = extension.contributes;
    for (const action of ['deleteFile', 'deleteFolder', 'renameFile', 'renameFolder']) {
        const id = `keilUtility.${action}`;
        assert.equal(commands.find(command => command.command === id).enablement, 'keilUtility.canEdit');
        const entries = menus['view/item/context'].filter(entry => entry.command === id);
        assert.equal(entries.length, 1, `${action} has one contextual entry, not a hidden duplicate`);
        assert.match(entries[0].when, /view == keilUtility\.activeProject/);
        if (action.endsWith('Folder')) {
            assert.match(entries[0].when, /viewItem =~ \/\^sourceDirectory\(Protected\)\?\$\//);
        } else {
            const scope = new RegExp(entries[0].when.split('/')[1]);
            assert(scope.test('sourceFile') && scope.test('sourceFileExcluded') && scope.test('sourceFileAmbiguous'));
            assert(scope.test('sourceFileProtected') && scope.test('sourceFileExcludedProtected'));
            assert(!scope.test('rteFile') && !scope.test('sourceDirectory'));
        }
        assert(menus.commandPalette.some(entry => entry.command === id && entry.when === 'false'));
    }
    assert.equal(commands.find(command => command.command === 'keilUtility.selectCompiler').enablement,
        'keilUtility.canSelectCompiler');
    assert.equal(commands.find(command => command.command === 'keilUtility.configureFlash').enablement,
        'keilUtility.canConfigureFlash');
    for (const setting of ['openocdPath', 'jlinkPath']) {
        assert.equal(configuration.properties[`keilUtility.${setting}`].scope, 'machine');
    }
    for (const [action, context] of [['removeFile', 'sourceFileProtected'], ['includeSource', 'sourceFileExcludedProtected'],
        ['excludeSource', 'sourceFileProtected'], ['revealSource', 'sourceFileProtected']]) {
        const entry = menus['view/item/context'].find(entry => entry.command === `keilUtility.${action}`);
        assert(new RegExp(entry.when.split('/')[1]).test(context), `${action} remains available for external sources`);
    }
});

test('keeps one Build and Flash shortcut in the project toolbar without duplicating run actions', () => {
    const { commands, menus } = extension.contributes;
    const installSetting = extension.contributes.configuration.properties['keilUtility.installDirectory'];
    assert.equal(installSetting.scope, 'machine');
    for (const locale of ['../package.nls.json', '../package.nls.zh-CN.json']) {
        const copy = require(locale);
        assert(copy[installSetting.description.slice(1, -1)]);
    }
    const duplicated = menus['view/title'].filter(entry =>
        entry.command === 'keilUtility.settings' || entry.command === 'keilUtility.configureInstallation');
    assert.deepEqual(duplicated, [], 'installation and settings live in the Utilities view, not in a title toolbar');
    assert(!menus['view/title'].some(entry => entry.command === 'keilUtility.setupCpp' &&
        entry.when.includes('view == keilUtility.activeProject')));
    const restore = menus['view/title'].filter(entry => entry.command === 'keilUtility.restoreProject');
    assert.deepEqual(restore.map(entry => [entry.group, entry.when]), [
        ['navigation@3', 'view == keilUtility.projects && keilUtility.hasClosedProjects'],
        ['1_project@2', 'view == keilUtility.projects && keilUtility.hasClosedProjects']
    ]);
    assert(!commands.some(entry => /keilUtility\.(?:configureProbe|liveWatch|rtt)$/.test(entry.command)));
    for (const [command, icon, enablement] of [
        ['build', 'tools', 'hasProject'], ['flash', 'cloud-download', 'canFlash'], ['debug', 'debug-alt', 'canDebug'],
        ['attach', 'plug', 'canDebug'], ['clean', 'clear-all', 'canBuild']
    ]) {
        const contribution = commands.find(entry => entry.command === `keilUtility.${command}`);
        assert.equal(contribution.icon, `$(${icon})`);
        assert.equal(contribution.enablement, `keilUtility.${enablement}`);
    }
    const names = entries => entries.map(entry => entry.command.slice('keilUtility.'.length));
    const toolbar = view => {
        return menus['view/title'].filter(entry => entry.when.split(' && ')[0] === `view == keilUtility.${view}` &&
            entry.group.startsWith('navigation'))
            .sort((a, b) => a.group.localeCompare(b.group));
    };
    assert.deepEqual(names(toolbar('projects')), ['import', 'discover', 'restoreProject']);
    assert.deepEqual(names(toolbar('activeProject')), ['stop', 'buildFlash', 'targetSettings']);
    const stop = toolbar('activeProject').find(entry => entry.command === 'keilUtility.stop');
    assert.equal(stop.when, 'view == keilUtility.activeProject && keilUtility.canStop');
    assert.equal(commands.find(entry => entry.command === 'keilUtility.stop').enablement, 'keilUtility.canStop');
    const open = commands.find(entry => entry.command === 'keilUtility.buildFlash');
    const combined = commands.find(entry => entry.command === 'keilUtility.buildAndProgram');
    assert.equal(open.enablement, undefined, 'opening the view does not require a build environment');
    assert.equal(combined.enablement, 'keilUtility.canBuildAndProgram');
    for (const locale of ['../package.nls.json', '../package.nls.zh-CN.json']) {
        const messages = require(locale);
        assert.notEqual(messages[open.title.slice(1, -1)], messages[combined.title.slice(1, -1)]);
    }
    const items = menus['view/item/context'];
    assert(items.some(entry => entry.command === 'keilUtility.useProject' &&
        entry.when === 'view == keilUtility.projects && viewItem == project' && entry.group === 'inline@1'));
    assert(items.some(entry => entry.command === 'keilUtility.exitProject' &&
        entry.when === 'view == keilUtility.projects && viewItem =~ /^(activeProject|project)$/' && entry.group === 'inline@2'));
    assert(!items.some(entry => entry.command === 'keilUtility.targetSettings'),
        'Target Options is not duplicated on the target row');
    const rows = (type, inline) => items.filter(entry => entry.when.includes(`viewItem == ${type}`) &&
        entry.group.startsWith('inline') === inline);
    assert.deepEqual(names(rows('activeTarget', true)), ['build', 'flash', 'debug', 'selectTarget']);
    assert.deepEqual(names(rows('buildAction', true)), []);
    assert.deepEqual(names(rows('buildAction', false)), []);
    assert.deepEqual(names(rows('flashAction', true)), []);
    assert.deepEqual(names(rows('debugAction', true)), []);
    assert.deepEqual(names(rows('debugAction', false)), []);
});

test('formats Keil definitions without splitting commas inside expressions or quoted strings', () => {
    const ts = require('typescript');
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'webview', 'settings', 'settings-controller.ts'), 'utf8');
    const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const module = { exports: {} };
    new Function('module', 'exports', 'require', output)(module, module.exports, require);
    const { splitDefines, joinDefines, serializeDefines, definesForPaste } = module.exports;
    const original = ' BASE=1  DEBUG=2 , PAIR(1, FN(2, 3)), LABEL="a,\\"b", CHARS=\'x,y\', , END=0 ';
    assert.deepEqual(splitDefines(original), ['BASE=1  DEBUG=2', 'PAIR(1, FN(2, 3))', 'LABEL="a,\\"b"', "CHARS='x,y'", 'END=0']);
    assert.deepEqual(splitDefines('A(1,2) B="x,y"'), ['A(1,2) B="x,y"']);
    assert.equal(joinDefines([' A=1 ', '', ' PAIR(1,2) ']), 'A=1,PAIR(1,2)');
    assert.equal(serializeDefines(splitDefines(original).join('\n'), original), original);
    assert.equal(serializeDefines(' A=1\n\n B="x,y" ', original), 'A=1,B="x,y"');
    assert.equal(serializeDefines('', original), '');
    assert.equal(definesForPaste('ONE,'), 'ONE');
    assert.equal(definesForPaste('PAIR(1,2) B="x,y"'), undefined);
    assert.equal(definesForPaste('ONE,\nTWO'), undefined);
});

test('writes folder picks using Keil paths and detects equivalent include directories', () => {
    const { settingsDirectory, hasIncludeDirectory } = require('../out/src/settingsPaths');
    const root = 'C:\\Firmware\\Board';
    assert.equal(settingsDirectory(root, 'C:\\Firmware\\Board\\sub\\dir', 'includePath'), '.\\sub\\dir');
    assert.equal(settingsDirectory(root, 'C:\\Firmware\\Board', 'includePath'), '.\\');
    assert.equal(settingsDirectory(root, 'C:\\Firmware\\Board', 'directory'), '.\\');
    assert.equal(settingsDirectory(root, 'C:\\Firmware\\Shared', 'includePath'), '..\\Shared');
    assert.equal(settingsDirectory(root, 'D:\\SDK\\Headers', 'includePath'), 'D:\\SDK\\Headers');
    assert.equal(settingsDirectory(root, 'C:\\Firmware\\Board\\Objects\\', 'directory'), '.\\Objects\\');
    assert.equal(settingsDirectory(root, 'D:\\', 'directory'), 'D:\\');
    if (process.platform === 'win32') {
        assert(hasIncludeDirectory(root, '../Shared\nC:/Firmware/Board/Drivers/;./Generated', 'c:\\firmware\\board\\DRIVERS'));
        assert.equal(hasIncludeDirectory(root, './Generated', 'C:\\Firmware\\Board\\Drivers'), false);
    }
});

const target = (name, options, groups = '') =>
    `<Target><TargetName>${name}</TargetName><TargetOption>${options}</TargetOption><Groups>${groups}</Groups></Target>`;
const group = (name, file) =>
    `<Group><GroupName>${name}</GroupName><Files><File><FilePath>${file}</FilePath></File></Files></Group>`;
const project = (...targets) => `<Project><Targets>${targets.join('')}</Targets></Project>`;

test('detects architecture from the Keil templates, independent of file extension', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    for (const [fixture, file, product, targetName] of [
        ['ARM.uvprojx', 'arm.uvproj', 'ARM', 'Target 1'],
        ['C51.uvproj', 'c51.uvprojx', 'C51', 'Demo']
    ]) {
        const text = fs.readFileSync(path.join(__dirname, '../res/template', fixture), 'utf8');
        const result = await parseKeilProject(file, text);
        assert.equal(result.targets[0].product, product);
        assert.equal(result.targets[0].name, targetName);
    }
});

test('edits ARM memory and linker paths in the selected native target only', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const source = fs.readFileSync(path.join(__dirname, '../res/template/ARM.uvprojx'), 'utf8');
    const first = /<Target>[\s\S]*?<\/Target>/.exec(source)[0];
    const second = first.replace('<TargetName>Target 1</TargetName>', '<TargetName>Release</TargetName>');
    fs.writeFileSync(file, source.replace('</Targets>', `${second}</Targets>`));
    const initial = await readProjectSnapshot(file);
    const rom = initial.project.targets[0].native.memory.find(region => region.name === 'IROM1');
    assert.equal(rom.fields.find(field => field.id === 'IROM1-start').value, '0x8000000');
    const saved = await editProject(initial, 'Target 1', { kind: 'settings', native: {
        assemblerIncludePath: '.\\Asm', libraryPath: '.\\Lib', listingDirectory: 'Reports',
        linkerFile: '.\\link\\app.sct', useTargetMemory: false, 'ROM1-enabled': true,
        'ROM1-start': '0x90000000', 'ROM1-size': '16384', 'IRAM1-noInit': true, memoryStartup: '1'
    }, output: { directory: 'Binaries', name: 'newname', hex: false } });
    const xml = saved.projectBytes.toString('utf8');
    assert.match(xml, /<Aads>[\s\S]*?<IncludePath>\.\\Asm<\/IncludePath>/);
    assert.match(xml, /<IncludeLibsPath>\.\\Lib<\/IncludeLibsPath>/);
    assert.match(xml, /<ListingPath>Reports\\<\/ListingPath>/);
    assert.match(xml, /<ScatterFile>\.\\link\\app\.sct<\/ScatterFile>/);
    assert.match(xml, /<umfTarg>0<\/umfTarg>/);
    assert.match(xml, /<Ro1Chk>1<\/Ro1Chk>/);
    assert.match(xml, /<NoZi4>1<\/NoZi4>/);
    assert.match(xml, /<StupSel>1<\/StupSel>/);
    assert.match(xml, /<OCR_RVCT1>[\s\S]*?<StartAddress>0x90000000<\/StartAddress>\s*<Size>0x4000<\/Size>/);
    assert(xml.includes(second), 'other targets retain their original XML');
    assert.equal(saved.project.targets[0].output.name, 'newname');
    await assert.rejects(editProject(saved, 'Target 1', { kind: 'settings', native: { 'ROM1-start': '0x100000000' } }),
        /memory/i);
    assert.equal(fs.readFileSync(file, 'utf8'), xml);
});

test('ARM compiler options round trip with the active compiler, without touching the other target or user flags', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const xml = fs.readFileSync(path.join(__dirname, '../res/template/ARM.uvprojx'), 'utf8');
    const ac5 = /<Target>[\s\S]*?<\/Target>/.exec(xml)[0].replace('Target 1', 'AC5');
    const original = xml.replace('<uAC6>0', '<uAC6>1').replace('</Targets>', `${ac5}</Targets>`);
    fs.writeFileSync(file, original);
    const initial = await readProjectSnapshot(file);
    const keys = target => target.native.compiler.map(field => field.id);
    assert(keys(initial.project.targets[0]).includes('AC6-v6Lang'));
    assert(!keys(initial.project.targets[0]).includes('AC5-uC99'));
    assert(keys(initial.project.targets[1]).includes('AC5-uC99'));
    const saved = await editProject(initial, 'Target 1', {
        kind: 'settings', compiler: { includePath: 'inc', define: 'APP', undefine: '', misc: '-DKEEP=1' },
        native: { 'AC6-Optim': '7', 'AC6-v6Lang': '5', 'AC6-v6LangP': '8', 'AC6-wLevel': '3',
            'AC6-v6WtE': true, 'AC6-useUlib': true }
    });
    const [target] = saved.project.targets;
    assert.equal(target.controls.native.Optim, '7');
    assert.equal(target.controls.native.v6Lang, '5');
    assert.equal(target.controls.native.v6LangP, '8');
    assert.equal(target.controls.native.wLevel, '3');
    assert.equal(target.controls.native.v6WtE, '1');
    assert.equal(target.nativeArmOptions.useUlib, '1');
    assert.equal(target.controls.misc, '-DKEEP=1');
    assert(saved.projectBytes.toString().includes(ac5));
    await assert.rejects(editProject(saved, 'AC5', { kind: 'settings', native: { 'AC6-Optim': '3' } }));
    await assert.rejects(editProject(saved, 'Target 1', { kind: 'settings', native: { 'AC6-v6Lang': '33' } }));
    assert.deepEqual(fs.readFileSync(file), saved.projectBytes);
    const second = await editProject(saved, 'AC5', { kind: 'settings', native: {
        'AC5-uC99': '0', 'AC5-uGnu': true, 'AC5-Optim': '4', 'AC5-oTime': '1', 'AC5-wLevel': '1'
    } });
    const controls = second.project.targets[1].controls.native;
    assert.deepEqual([controls.uC99, controls.uGnu, controls.Optim, controls.oTime, controls.wLevel], ['0', '1', '4', '1', '1']);
    assert.equal(controls.v6Lang, '3');
});

test('older targets receive missing compiler fields in schema order without normalizing other XML', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const xml = `<Project><Targets><Target><TargetName>Board</TargetName><uAC6>1</uAC6>
        <TargetOption><TargetArmAds><ArmAdsMisc><StupSel>8</StupSel><EndSel>0</EndSel></ArmAdsMisc>
        <Cads><interw>1</interw><wLevel>9</wLevel><!-- vendor --><vShortEn>1</vShortEn><VariousControls/></Cads>
        </TargetArmAds></TargetOption></Target></Targets></Project>`;
    fs.writeFileSync(file, xml);
    const snapshot = await readProjectSnapshot(file);
    const saved = await editProject(snapshot, 'Board', { kind: 'settings', native: {
        'AC6-v6LangP': '8', 'AC6-useUlib': true, 'AC6-v6Lang': '5', 'AC6-Optim': '2', 'AC6-v6WtE': true
    } });
    assert.equal(saved.projectBytes.toString(), xml.replace('<EndSel>', '<useUlib>1</useUlib><EndSel>')
        .replace('<wLevel>', '<Optim>2</Optim><wLevel>')
        .replace('<vShortEn>', '<v6Lang>5</v6Lang><v6LangP>8</v6LangP><vShortEn>')
        .replace('<VariousControls/>', '<v6WtE>1</v6WtE><VariousControls/>'));
});

test('C51 and C251 compiler edits preserve linker warnings and source overrides', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    for (const [product, group, opt, warning, speed] of [
        ['C51', 'Target51', 'Optimize', 'WarningLevel', 'SizeSpeed'],
        ['C251', 'Target251', 'Optim', 'wLevel', 'SizSpd']
    ]) {
        const { file } = temporaryProject(t);
        const declaration = `<${product}><${opt}>8</${opt}><${warning}>2</${warning}><${speed}>1</${speed}></${product}>`;
        const groupOverride = `<GroupOption><Group${product.slice(1)}>${declaration}</Group${product.slice(1)}></GroupOption>`;
        fs.writeFileSync(file, `<Project><Targets><Target><TargetName>Board</TargetName><TargetOption><${group}>
            ${declaration}<Lx51><WarningLevel>2</WarningLevel></Lx51></${group}></TargetOption>
            <Groups><Group><GroupName>App</GroupName>${groupOverride}</Group></Groups></Target></Targets></Project>`);
        const before = await readProjectSnapshot(file);
        const next = await editProject(before, 'Board', { kind: 'settings', native: {
            [`${product}-${opt}`]: '4', [`${product}-${warning}`]: '1', [`${product}-${speed}`]: '0'
        } });
        const raw = next.projectBytes.toString();
        assert(raw.includes(`<${opt}>4</${opt}><${warning}>1</${warning}><${speed}>0</${speed}>`));
        assert(raw.includes('<Lx51><WarningLevel>2</WarningLevel></Lx51>'));
        assert(raw.includes(groupOverride));
    }
});

test('enabling MAP output enables the native listing and detail options for only the selected ARM target', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const template = fs.readFileSync(path.join(__dirname, '../res/template/ARM.uvprojx'), 'utf8')
        .replace('<AdsLLst>1</AdsLLst>', '<AdsLLst>0</AdsLLst>')
        .replace('<AdsLszi>1</AdsLszi>', '<AdsLszi>0</AdsLszi>');
    const release = /<Target>[\s\S]*?<\/Target>/.exec(template)[0].replace('Target 1', 'Release');
    fs.writeFileSync(file, template.replace('</Targets>', `${release}</Targets>`));
    const initial = await readProjectSnapshot(file);
    const mapOption = snapshot => snapshot.project.targets[0].native.paths.find(field => field.id === 'generateMap')?.value;
    assert.equal(mapOption(initial), false);
    const saved = await editProject(initial, 'Target 1', { kind: 'settings', native: { generateMap: true } });
    assert.equal(mapOption(saved), true);
    const xml = saved.projectBytes.toString('utf8');
    const debug = /<Target>[\s\S]*?<\/Target>/.exec(xml)[0];
    for (const tag of ['AdsLLst', 'AdsLmap', 'AdsLszi']) assert(debug.includes(`<${tag}>1</${tag}>`), tag);
    assert(xml.includes(release), 'other targets retain their original XML');
    const disabled = await editProject(saved, 'Target 1', { kind: 'settings', native: { generateMap: false } });
    assert.equal(mapOption(disabled), false);
    assert.match(disabled.projectBytes.toString('utf8'), /<AdsLLst>0<\/AdsLLst>\s*<AdsLmap>1<\/AdsLmap>/);
});

const implicitArmMemory = () => fs.readFileSync(path.join(__dirname, 'fixtures', 'ARM-implicit-memory.uvprojx'), 'utf8');

function armMemoryRegions(project) {
    return Object.fromEntries(project.targets[0].native.memory.filter(group => group.name).map(group => [
        group.name, ['start', 'size', 'enabled'].map(field => group.fields.find(entry => entry.id === `${group.name}-${field}`).value)
    ]));
}

test('shows Keil device defaults for enabled ARM slots with implicit geometry', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const parsed = await parseKeilProject('stm32l496.uvprojx', implicitArmMemory());
    assert.deepEqual(armMemoryRegions(parsed), {
        ROM1: ['0x0', '0x0', false],
        IROM1: ['0x8000000', '0x80000', true],
        IROM2: ['0x0', '0x0', true],
        IRAM1: ['0x20000000', '0x40000', true],
        IRAM2: ['0x10000000', '0x10000', true]
    });
});

test('prefers explicit ARM geometry and does not inherit disabled region defaults', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const xml = implicitArmMemory()
        .replace(/<Cpu>.*<\/Cpu>/, '<Cpu>IRAM1(0x20000000,0x40000) IRAM2(0x10000000,0x10000) IROM(0x8000000,0x80000) IROM2(0x8100000,0x20000)</Cpu>')
        .replace('<OCR_RVCT4><Type>1</Type><StartAddress /><Size />',
            '<OCR_RVCT4><Type>1</Type><StartAddress>0x0</StartAddress><Size>0x20000</Size>')
        .replace('<OCR_RVCT5><Type>1</Type><StartAddress>0x0</StartAddress><Size>0x0</Size>',
            '<OCR_RVCT5><Type>1</Type><StartAddress>0x8200000</StartAddress><Size>0x8000</Size>')
        .replace('<Ir2Chk>1</Ir2Chk>', '<Ir2Chk>0</Ir2Chk>')
        .replace('<Im2Chk>1</Im2Chk>', '<Im2Chk>0</Im2Chk>');
    const { IROM1, IROM2, IRAM1, IRAM2 } = armMemoryRegions(await parseKeilProject('stm32l496.uvprojx', xml));
    assert.deepEqual({ IROM1, IROM2, IRAM1, IRAM2 }, {
        IROM1: ['0x0', '0x20000', true],
        IROM2: ['0x8200000', '0x8000', false],
        IRAM1: ['0x20000000', '0x40000', true],
        IRAM2: ['0x0', '0x0', false]
    });
});

test('does not write ARM memory defaults while saving another setting', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const xml = implicitArmMemory();
    fs.writeFileSync(file, xml);
    const snapshot = await readProjectSnapshot(file);
    assert.equal(fs.readFileSync(file, 'utf8'), xml);
    const saved = await editProject(snapshot, 'stm32l496', { kind: 'settings', native: {
        listingDirectory: 'Reports', 'IROM1-start': '0x8000000', 'IRAM2-size': '65536'
    } });
    assert.equal(saved.projectBytes.toString('utf8'), xml.replace('<ListingPath />', '<ListingPath>Reports\\</ListingPath>'));
});

test('keeps the inherited start address when the user changes an ARM bank size', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const xml = implicitArmMemory();
    fs.writeFileSync(file, xml);
    const snapshot = await readProjectSnapshot(file);
    const saved = await editProject(snapshot, 'stm32l496', { kind: 'settings', native: { 'IRAM2-size': '0x8000' } });
    assert.deepEqual(armMemoryRegions(saved.project).IRAM2, ['0x10000000', '0x8000', true]);
    assert.equal(saved.projectBytes.toString('utf8'), xml.replace(
        '<OCR_RVCT10><Type>0</Type><StartAddress>0x0</StartAddress><Size>0x0</Size>',
        '<OCR_RVCT10><Type>0</Type><StartAddress>0x10000000</StartAddress><Size>0x8000</Size>'
    ));
});

test('round-trips C51 and C251 external memory through their native target tags', async t => {
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    for (const [product, number, region] of [['C51', 51, 'Ocr1'], ['C251', 251, 'Ocm1']]) {
        const isC51 = number === 51;
        const useRomTag = isC51 ? 'UseOnchipRom' : 'uocRom';
        const useXramTag = isC51 ? 'UseOnchipXram' : 'uocXRAM';
        const memoryArea = isC51 ? '<XRA513><StartAddress>0x10000</StartAddress><Size>0x800</Size></XRA513>' : '';
        fs.writeFileSync(file, project(target(product,
            `<Target${number}><Target${number}Misc><MemoryModel>0</MemoryModel><RomSize>2</RomSize>` +
            `<${useRomTag}>0</${useRomTag}><${useXramTag}>0</${useXramTag}>` +
            `<OnChipMemories>${memoryArea}<${region}><Type>1</Type>` +
            `<StartAddress>0x8000</StartAddress><Size>0x4000</Size></${region}></OnChipMemories>` +
            `</Target${number}Misc><Lx51><UseMemoryFromTarget>1</UseMemoryFromTarget><LinkerCmdFile/></Lx51></Target${number}>`)));
        const original = await readProjectSnapshot(file);
        const fields = original.project.targets[0].native.memory.flatMap(group => group.fields);
        assert.deepEqual(fields.find(field => field.id === 'memoryModel').choices.map(choice => choice.label),
            isC51 ? ['SMALL', 'COMPACT', 'LARGE'] : ['TINY', 'XTINY', 'SMALL', 'XSMALL', 'LARGE']);
        assert.deepEqual(fields.find(field => field.id === 'romMode').choices.map(choice => choice.label),
            isC51 ? ['SMALL', 'COMPACT', 'LARGE', 'D512K', 'D16M'] : ['SMALL', 'MEDIUM', 'COMPACT', 'LARGE', 'HUGE']);
        const saved = await editProject(original, product, { kind: 'settings', native: {
            [`${region}-start`]: '0x6000', [`${region}-size`]: '0x2000', linkerFile: '.\\link.lnp', useLinkerFile: true,
            memoryModel: isC51 ? '2' : '3', romMode: '4', useOnChipRom: true, useOnChipXram: true,
            ...(isC51 ? { 'XRA513-size': '0x1800' } : { 'Ocm1-type': '0' })
        } });
        const xml = saved.projectBytes.toString('utf8');
        assert.match(xml, /<StartAddress>0x6000<\/StartAddress><Size>0x2000<\/Size>/);
        assert.match(xml, /<LinkerCmdFile>\.\\link\.lnp<\/LinkerCmdFile>/);
        assert.match(xml, /<useFile>1<\/useFile>/);
        assert.match(xml, /<RomSize>4<\/RomSize>/);
        assert(xml.includes(`<${useRomTag}>1</${useRomTag}><${useXramTag}>1</${useXramTag}>`));
        assert.match(xml, isC51 ? /<XRA513>.*?<Size>0x1800<\/Size>/ : /<Ocm1><Type>0<\/Type>/);
    }
});

test('uses explicit, environment, registered and conventional Keil locations in that order', async t => {
    const { findKeilExecutable } = require('../out/src/keilInstallation');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-detect-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const executable = name => {
        const location = path.join(root, name, 'UV4', 'UV4.exe');
        fs.mkdirSync(path.dirname(location), { recursive: true });
        fs.writeFileSync(location, '');
        return location;
    };
    const explicit = executable('Selected');
    const env = executable('Environment');
    const registered = executable('Nonstandard Install');
    const fallback = executable('Conventional');
    const installation = location => path.dirname(path.dirname(location));
    const defaults = [installation(fallback)];
    let probes = 0;
    const registration = async () => { probes++; return registered; };
    assert.equal(await findKeilExecutable(installation(explicit), installation(env), defaults, registration), explicit);
    assert.equal(await findKeilExecutable(path.dirname(explicit), installation(env), defaults, registration), explicit);
    assert.equal(await findKeilExecutable(path.join(root, 'Missing'), installation(env), defaults, registration), undefined);
    assert.equal(await findKeilExecutable('relative/path', installation(env), defaults, registration), undefined);
    assert.equal(await findKeilExecutable('', installation(env), defaults, registration), env);
    assert.equal(probes, 0, 'explicit and environment paths do not need the registry');
    assert.equal(await findKeilExecutable('', path.join(root, 'Missing'), defaults, registration), registered);
    assert.equal(await findKeilExecutable('', undefined, defaults, async () => 'UV4.exe'), fallback);
    fs.unlinkSync(registered);
    assert.equal(await findKeilExecutable('', undefined, defaults, registration), fallback);
    assert.equal(await findKeilExecutable('', undefined, defaults, async () => { throw new Error('not accessible'); }), fallback);
});

test('accepts only an absolute UV4 executable from a Windows project-open command', () => {
    const { keilOpenCommandExecutable } = require('../out/src/keilInstallation');
    assert.equal(keilOpenCommandExecutable('"E:\\Embedded Tools\\Keil\\UV4\\UV4.EXE" "%1"'),
        'E:\\Embedded Tools\\Keil\\UV4\\UV4.EXE');
    assert.equal(keilOpenCommandExecutable('E:\\Keil\\UV4\\UV4.exe %1'), 'E:\\Keil\\UV4\\UV4.exe');
    for (const command of ['UV4.exe "%1"', '"\\Keil\\UV4\\UV4.exe" "%1"', '"D:\\Other\\uvision.exe" "%1"',
        '"D:\\System\\cmd.exe" /c D:\\Keil\\UV4\\UV4.exe', 'D:\\An Unquoted Directory\\UV4.exe "%1"']) {
        assert.equal(keilOpenCommandExecutable(command), undefined, command);
    }
});

test('resolves all Keil toolchains from the configured installation and its registrations', async t => {
    const { readKeilInstallation, toolchainEnvironment } = require('../out/src/keilInstallation');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-installation-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const install = path.join(root, 'Keil Install');
    const arm = path.join(root, 'External ARM');
    const c251 = path.join(root, 'External C251');
    const uv4 = path.join(install, 'UV4', 'UV4.exe');
    const file = (location, contents = '') => {
        fs.mkdirSync(path.dirname(location), { recursive: true });
        fs.writeFileSync(location, contents);
    };
    file(uv4);
    const armclang = path.join(arm, 'Compiler 6', 'bin', 'armclang.exe');
    file(armclang);
    file(path.join(arm, 'Compiler 6', 'include', 'stddef.h'));
    file(path.join(arm, 'ARMCC', 'bin', 'armcc.exe'));
    file(path.join(arm, 'ARMCC', 'include', 'stddef.h'));
    file(path.join(install, 'C51', 'INC', 'reg51.h'));
    file(path.join(c251, 'INC', 'reg251.h'));
    file(path.join(install, 'C51', 'BIN', 'C51.exe'));
    file(path.join(install, 'TOOLS.INI'), '\ufeff[ARMADS]\r\n' +
        `PATH="${arm}"\r\nARMCCPATH0="ARMCC" ("V5.06")\r\nARMCCPATH1=".\\Compiler 6" ("V6.24")\r\n` +
        '[C51]\r\nPATH="C51"\r\n[C251]\r\nPATH="..\\External C251"\r\n');
    const tools = await readKeilInstallation(uv4);
    assert.deepEqual(toolchainEnvironment(tools, { product: 'ARM', toolchain: 'AC6' }), {
        toolchainInclude: path.join(arm, 'Compiler 6', 'include'), armclang, compilerExecutable: armclang
    });
    assert.deepEqual(toolchainEnvironment(tools, { product: 'ARM', toolchain: 'AC5' }), {
        toolchainInclude: path.join(arm, 'ARMCC', 'include'), compilerExecutable: path.join(arm, 'ARMCC', 'bin', 'armcc.exe')
    });
    assert.deepEqual(toolchainEnvironment(tools, { product: 'C51', toolchain: 'C51' }), {
        toolchainInclude: path.join(install, 'C51', 'INC'), compilerExecutable: path.join(install, 'C51', 'BIN', 'C51.exe')
    });
    assert.deepEqual(toolchainEnvironment(tools, { product: 'C251', toolchain: 'C251' }), {
        toolchainInclude: path.join(c251, 'INC')
    });
    fs.rmSync(path.join(c251, 'INC'), { recursive: true });
    assert.deepEqual(toolchainEnvironment(tools, { product: 'C251', toolchain: 'C251' }), {});
});

test('an INI beside UV4 keeps relative paths and still detects standard sibling toolchains', async t => {
    const { readKeilInstallation, toolchainEnvironment } = require('../out/src/keilInstallation');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-sibling-tools-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const binary = path.join(root, 'UV4');
    const executable = path.join(binary, 'UV4.exe');
    const custom = path.join(binary, 'Configured C251');
    const armclang = path.join(root, 'ARM', 'ARMCLANG', 'bin', 'armclang.exe');
    const armInclude = path.join(root, 'ARM', 'ARMCLANG', 'include');
    const c251Compiler = path.join(custom, 'BIN', 'C251.exe');
    const c251Include = path.join(custom, 'INC');
    const c51Include = path.join(root, 'C51', 'INC');
    fs.mkdirSync(binary);
    fs.writeFileSync(executable, '');
    fs.writeFileSync(path.join(binary, 'TOOLS.INI'), '[C251]\nPATH="Configured C251"\n');
    for (const file of [armclang, c251Compiler]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
    }
    for (const include of [armInclude, c51Include, c251Include, path.join(root, 'C251', 'INC')]) {
        fs.mkdirSync(include, { recursive: true });
    }
    const tools = await readKeilInstallation(executable);
    assert.deepEqual(toolchainEnvironment(tools, { product: 'ARM', toolchain: 'AC6' }), {
        toolchainInclude: armInclude, compilerExecutable: armclang, armclang
    });
    assert.deepEqual(toolchainEnvironment(tools, { product: 'C51', toolchain: 'C51' }), { toolchainInclude: c51Include });
    assert.deepEqual(toolchainEnvironment(tools, { product: 'C251', toolchain: 'C251' }), {
        toolchainInclude: c251Include, compilerExecutable: c251Compiler
    });
    fs.unlinkSync(armclang);
    assert.deepEqual(toolchainEnvironment(tools, { product: 'ARM', toolchain: 'AC6' }), { toolchainInclude: armInclude },
        'an existing family-specific include directory is detected even without its compiler');
    assert.deepEqual(toolchainEnvironment(tools, { product: 'ARM', toolchain: 'AC5' }), {},
        'an incomplete AC6 installation is not reported as AC5 headers');
});

test('detects a flat Keil installation and ignores unrelated executables', async t => {
    const { findKeilExecutable, readKeilInstallation, toolchainEnvironment } = require('../out/src/keilInstallation');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-flat-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'uninstall.exe'), '');
    assert.equal(await findKeilExecutable(root, undefined, []), undefined);
    const executable = path.join(root, 'UV4.exe');
    fs.writeFileSync(executable, '');
    fs.writeFileSync(path.join(root, 'TOOLS.INI'), '[C51]\nPATH="Compiler"\n');
    const headers = path.join(root, 'Compiler', 'INC');
    fs.mkdirSync(headers, { recursive: true });
    assert.equal(await findKeilExecutable(root, undefined, []), executable);
    assert.deepEqual(toolchainEnvironment(await readKeilInstallation(executable), { product: 'C51', toolchain: 'C51' }), {
        toolchainInclude: headers
    });
});

test('keeps independent source groups and paths for each target', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const root = path.resolve('Board Projects', 'App');
    const location = path.join(root, 'demo.uvprojx');
    const text = project(
        target('Debug', '<TargetArmAds/>', group('Source &amp; Test', '..\\Debug\\main.c')),
        target('Release', '<TargetArmAds/>', group('Production', '.\\Release\\start.s'))
    );
    const { name, targets } = await parseKeilProject(location, text);
    assert.equal(name, 'demo');
    assert.deepEqual(targets.map(({ name, product, groups }) => [
        name, product, groups.map(({ name, files }) => [name, files.map(file => file.path)])
    ]), [
        ['Debug', 'ARM', [['Source & Test', [path.resolve(root, '..', 'Debug', 'main.c')]]]],
        ['Release', 'ARM', [['Production', [path.join(root, 'Release', 'start.s')]]]]
    ]);
});

test('rejects malformed XML and unknown or missing Keil targets', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    for (const text of [
        '<Project/>',
        '<Targets/>',
        project(target('Unsupported', '<TargetOther/>')),
        project(target('Debug', '<TargetArmAds/>')).replace('</Target>', '</Wrong>')
    ]) {
        await assert.rejects(parseKeilProject('broken.uvprojx', text), text);
    }
});

function temporaryProject(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-utility-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const file = path.join(root, 'demo.uvprojx');
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'TwoTargets.uvprojx'), file);
    return { file, options: path.join(root, 'demo.uvoptx') };
}

const targetOptions = (debug, release) =>
    `<?xml version="1.0" encoding="UTF-16"?>\r\n<ProjectOpt><!-- probe settings stay intact -->\r\n` +
    `<Target><TargetName>Debug</TargetName><TargetOption><OPTFL><IsCurrentTarget>${debug}</IsCurrentTarget></OPTFL><Driver>保留</Driver></TargetOption></Target>\r\n` +
    `<Target><TargetName>Release</TargetName><TargetOption><OPTFL><IsCurrentTarget>${release}</IsCurrentTarget></OPTFL></TargetOption></Target>\r\n</ProjectOpt>\r\n`;
const utf16 = text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

test('reads native multi-project workspaces without changing them or duplicating references', async t => {
    const { readKeilWorkspace } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const workspace = path.join(root, 'Board.uvmpw');
    const second = path.join(root, 'Board Support', 'firmware.UVPROJ');
    const xml = utf16(`<?xml version="1.0" encoding="UTF-16"?><ProjectWorkspace>
        <project><PathAndName>.\\demo.uvprojx</PathAndName><NodeIsActive>0</NodeIsActive></project>
        <project><PathAndName>Board Support\\firmware.UVPROJ</PathAndName><NodeIsActive>1</NodeIsActive></project>
        <project><PathAndName>demo.uvprojx</PathAndName></project></ProjectWorkspace>`);
    fs.writeFileSync(workspace, xml);
    assert.deepEqual(await readKeilWorkspace(workspace), { projects: [file, second], active: second });
    assert.deepEqual(fs.readFileSync(workspace), xml);
    fs.writeFileSync(workspace, '<ProjectWorkspace><project><PathAndName>demo.uvprojx</PathAndName></project></ProjectWorkspace>');
    assert.deepEqual(await readKeilWorkspace(workspace), { projects: [file], active: undefined });
});

test('reads saved target changes made by µVision and switches only flags in the original options file', async t => {
    const { readProjectSnapshot, selectProjectTarget } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    fs.writeFileSync(options, utf16(targetOptions(0, 1)));
    const release = await readProjectSnapshot(file);
    assert.equal(release.activeTarget, 'Release');
    fs.writeFileSync(options, utf16(targetOptions(1, 0)));
    const debug = await readProjectSnapshot(file);
    assert.equal(debug.activeTarget, 'Debug');
    assert.equal(await selectProjectTarget(debug, 'Release'), true);
    assert.deepEqual(fs.readFileSync(options), utf16(targetOptions(0, 1)));
});

test('does not synthesize options or overwrite an external selection made after reading', async t => {
    const { readProjectSnapshot, selectProjectTarget, ProjectConflict } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    assert.equal(await selectProjectTarget(await readProjectSnapshot(file), 'Release'), false);
    assert.equal(fs.existsSync(options), false);
    fs.writeFileSync(options, utf16(targetOptions(1, 0)));
    const snapshot = await readProjectSnapshot(file);
    const external = utf16(targetOptions(0, 1).replace('<Driver>保留', '<Driver>已更改'));
    fs.writeFileSync(options, external);
    await assert.rejects(selectProjectTarget(snapshot, 'Release'), ProjectConflict);
    assert.deepEqual(fs.readFileSync(options), external);
});

test('writes group and source edits to the chosen target without changing other targets or deleting disk files', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const before = fs.readFileSync(file, 'utf8');
    const source = path.join(path.dirname(file), 'shared & test.c');
    fs.writeFileSync(source, 'int shared;\n');
    await editProject(await readProjectSnapshot(file), 'Release', { kind: 'addGroup', name: 'Board & Drivers' });
    await editProject(await readProjectSnapshot(file), 'Release', { kind: 'addFiles', group: 1, paths: [source, source] });
    const updated = await readProjectSnapshot(file);
    assert.deepEqual(updated.project.targets[1].groups[1], {
        name: 'Board & Drivers', files: [{ name: 'shared & test.c', path: source }]
    });
    assert.equal(fs.readFileSync(file, 'utf8').split('<Target>')[1], before.split('<Target>')[1]);
    await editProject(updated, 'Release', { kind: 'removeFile', group: 1, file: 0 });
    assert.equal((await readProjectSnapshot(file)).project.targets[1].groups[1].files.length, 0);
    assert.equal(fs.readFileSync(source, 'utf8'), 'int shared;\n');
});

test('finds Keil membership from registered files in the destination directory', async t => {
    const { sourceGroupChoices } = require('../out/src/sourceFileCreation');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const driver = path.join(root, 'Drivers');
    const elsewhere = path.join(root, 'Elsewhere');
    fs.mkdirSync(driver);
    fs.mkdirSync(elsewhere);
    const group = {
        name: 'Logical group label',
        files: [
            { path: path.join(elsewhere, 'startup.s') },
            { path: path.join(driver, 'board.c') },
            { path: path.join(driver, 'board.h') },
            { path: path.join(root, 'Missing', 'old.c') },
            { path: path.join(root, 'Missing', 'old.h') },
            { path: path.join(root, 'Missing', 'more.c') }
        ]
    };
    assert.deepEqual(sourceGroupChoices(file, [group], driver).groups, [0]);
    assert.deepEqual(sourceGroupChoices(file, [group], elsewhere).groups, [0]);
    assert.deepEqual(sourceGroupChoices(file, [{ name: 'Drivers', files: [] }], driver).groups, []);
    assert.deepEqual(sourceGroupChoices(file, [group], root).groups, []);
});

test('persists a new workspace directory and Keil group, then registers a new file in it after reopening', async t => {
    const { createSourceGroupDirectory, createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    const root = path.dirname(file);
    const name = 'Drivers & IO';
    const directory = path.join(root, name);
    const source = path.join(directory, 'board.c');
    const optionsBytes = utf16(targetOptions(0, 1));
    fs.writeFileSync(options, optionsBytes);
    const initial = await readProjectSnapshot(file);
    await createSourceGroupDirectory(initial, 'Release', name);
    assert(fs.statSync(directory).isDirectory());
    const reopened = await readProjectSnapshot(file);
    assert.deepEqual(reopened.project.targets[1].groups[1], { name, directory, files: [] });

    await createGroupSourceFile(reopened, 'Release', 1, source);
    const saved = await readProjectSnapshot(file);
    assert.equal(fs.readFileSync(source, 'utf8'), '');
    assert.deepEqual(saved.project.targets[1].groups[1], { name, directory, files: [{ name: 'board.c', path: source }] });
    assert.deepEqual(saved.project.targets[0], initial.project.targets[0]);
    assert.deepEqual(fs.readFileSync(options), optionsBytes);
});

test('chooses the source root from the Keil project path alone', () => {
    const { projectSourceRoot } = require('../out/src/projectRoots');
    const workspace = path.resolve('firmware');
    const metadata = path.join(workspace, 'mdk-arm');
    assert.equal(projectSourceRoot(path.join(metadata, 'board.UVPROJX')), workspace);
    assert.equal(projectSourceRoot(path.join(metadata, 'board.uvproj')), workspace);
    assert.equal(projectSourceRoot(path.join(metadata, 'boards.uvmpw')), metadata);
    const ordinary = path.join(workspace, 'Projects');
    assert.equal(projectSourceRoot(path.join(ordinary, 'board.uvprojx')), ordinary);
});

test('creates a folder beside MDK-ARM and recovers it from the original Keil project', async t => {
    const { createSourceGroupDirectory } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const workspace = path.dirname(file);
    const metadata = path.join(workspace, 'MDK-ARM');
    const project = path.join(metadata, 'board.uvprojx');
    fs.mkdirSync(metadata);
    fs.copyFileSync(file, project);

    const updated = await createSourceGroupDirectory(await readProjectSnapshot(project), 'Release', 'bsp');
    const folder = path.join(workspace, 'bsp');
    assert(fs.statSync(folder).isDirectory());
    assert(!fs.existsSync(path.join(metadata, 'bsp')));
    const [original, group] = updated.project.targets[1].groups;
    assert.equal(original.name, 'Release Sources');
    assert.deepEqual(group, { name: '../bsp', directory: folder, files: [] });
    const reopened = (await readProjectSnapshot(project)).project.targets[1].groups[1];
    assert.equal(reopened.directory, folder);
});

test('persists a child folder beside the project and resolves its empty Keil group after reopening', async t => {
    const { createSourceGroupDirectory, sourceGroupChoices } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const workspace = path.dirname(file);
    const root = path.join(workspace, 'MDK-ARM');
    const project = path.join(root, 'demo.uvprojx');
    const parent = path.join(workspace, 'Core', 'Src');
    const directory = path.join(parent, 'bus & io');
    fs.mkdirSync(root);
    fs.mkdirSync(parent, { recursive: true });
    fs.copyFileSync(file, project);
    const existing = path.join(parent, 'board.c');
    fs.writeFileSync(existing, 'int board;\n');
    const empty = await editProject(await readProjectSnapshot(project), 'Release', { kind: 'removeFile', group: 0, file: 0 });
    const snapshot = await editProject(empty, 'Release', { kind: 'addFiles', group: 0, paths: [existing] });
    assert.deepEqual(sourceGroupChoices(project, snapshot.project.targets[1].groups, parent).groups, [0]);
    await createSourceGroupDirectory(snapshot, 'Release', 'bus & io', { parent });
    assert(fs.statSync(directory).isDirectory());
    assert.equal(fs.existsSync(path.join(root, 'bus & io')), false);

    const reopened = await readProjectSnapshot(project);
    const child = reopened.project.targets[1].groups[1];
    assert.deepEqual(child, { name: '../Core/Src/bus & io', directory, files: [] });
    assert.deepEqual(reopened.project.targets[0], snapshot.project.targets[0]);
});

test('nests project folders and sources while retaining original Keil group and file indexes', async t => {
    const { sourceTree } = require('../out/src/sourceTree');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const project = path.join(root, 'MDK-ARM', 'board.uvprojx');
    const bsp = path.join(root, 'bsp');
    const inc = path.join(bsp, 'inc');
    const headers = path.join(inc, 'headers');
    fs.mkdirSync(headers, { recursive: true });
    fs.mkdirSync(path.dirname(project));
    const tree = await sourceTree(project, [
        { name: '../bsp/inc', files: [{ name: 'pins.h', path: path.join(headers, 'pins.h') }] },
        { name: 'Application/Startup', files: [{ name: 'reset.s', path: path.join(root, 'Core', 'Startup', 'reset.s') }] },
        { name: '../bsp', files: [{ name: 'board.c', path: path.join(bsp, 'board.c') }] },
        { name: 'bsp', files: [] }
    ]);
    assert.deepEqual([...tree.root.folders.values()].map(folder => folder.label), ['bsp', 'Core']);
    const [parent, core] = tree.root.folders.values();
    const [child] = parent.folders.values();
    const [headerFolder] = child.folders.values();
    assert.equal(parent.directory, bsp);
    assert.deepEqual(parent.files, [{ group: 2, file: 0, memberships: [{ group: 2, file: 0 }] }]);
    assert.equal(child.label, 'inc');
    assert.equal(headerFolder.label, 'headers');
    assert.deepEqual(headerFolder.files, [{ group: 0, file: 0, memberships: [{ group: 0, file: 0 }] }]);
    const [startup] = core.folders.values();
    assert.equal(core.label, 'Core');
    assert.equal(startup.label, 'Startup');
    assert.deepEqual(startup.files, [{ group: 1, file: 0, memberships: [{ group: 1, file: 0 }] }]);
    assert.deepEqual(tree.groups.map(entry => entry.group), [0, 1, 2, 3]);
});

test('creates source files in the active root and directories that have no Keil group', async t => {
    const { createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { sourceTree } = require('../out/src/sourceTree');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const folder = path.join(root, 'Drivers');
    fs.mkdirSync(folder);
    const rootSource = path.join(root, 'board.c');
    const nestedSource = path.join(folder, 'bus.c');
    const initial = await readProjectSnapshot(file);
    let saved = await createGroupSourceFile(initial, 'Release', 0, rootSource);
    saved = await createGroupSourceFile(saved, 'Release', 'Drivers', nestedSource);
    assert.deepEqual(saved.project.targets[0], initial.project.targets[0]);
    assert.equal(fs.readFileSync(rootSource, 'utf8'), '');
    assert.equal(fs.readFileSync(nestedSource, 'utf8'), '');
    const reopened = await readProjectSnapshot(file);
    const target = reopened.project.targets[1];
    const tree = await sourceTree(file, target.groups);
    assert(tree.root.files.some(({ group, file }) => target.groups[group].files[file].path === rootSource));
    const drivers = [...tree.root.folders.values()].find(node => node.directory === folder);
    assert.deepEqual(drivers.files.map(({ group, file }) => target.groups[group].files[file].path), [nestedSource]);
});

test('selects existing source files without copying them or enrolling unselected sources', async t => {
    const { scanSourceFolder, sourceFilesEdit } = require('../out/src/sourceFileCreation');
    const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
    const { sourceTree } = require('../out/src/sourceTree');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const linked = path.join(root, 'linked-driver');
    const projectDir = path.join(root, 'Firmware');
    fs.mkdirSync(projectDir);
    const project = path.join(projectDir, 'board.uvprojx');
    fs.copyFileSync(file, project);
    const main = path.join(linked, 'driver.c');
    const header = path.join(linked, 'inc', 'driver.h');
    const tests = path.join(linked, 'tests', 'test_driver.c');
    fs.mkdirSync(path.dirname(header), { recursive: true });
    fs.mkdirSync(path.dirname(tests), { recursive: true });
    fs.mkdirSync(path.join(linked, 'Objects'));
    fs.writeFileSync(main, 'int linked_driver;\n');
    fs.writeFileSync(header, '#define DRIVER 1\n');
    fs.writeFileSync(tests, 'int main(void) { return 0; }\n');
    fs.writeFileSync(path.join(linked, 'Objects', 'generated.c'), 'int generated;\n');
    fs.writeFileSync(path.join(linked, 'README.md'), 'driver');
    fs.symlinkSync(linked, path.join(linked, 'loop'), process.platform === 'win32' ? 'junction' : 'dir');
    const candidates = await scanSourceFolder(linked);
    assert.deepEqual(candidates, [main, header, tests]);

    const initial = await readProjectSnapshot(project);
    const unchanged = await editProject(initial, 'Release', sourceFilesEdit('../linked-driver', []));
    assert.equal(unchanged, initial);
    const saved = await editProject(initial, 'Release', sourceFilesEdit('../linked-driver', [main, header, main]));
    const duplicate = await editProject(saved, 'Release', sourceFilesEdit(0, [header]));
    assert.equal(duplicate, saved);
    const reopened = await readProjectSnapshot(project);
    assert.deepEqual(reopened.project.targets[0], initial.project.targets[0]);
    const target = reopened.project.targets[1];
    assert.deepEqual(target.groups[0], initial.project.targets[1].groups[0]);
    assert.deepEqual(target.groups[1], {
        name: '../linked-driver', files: [{ name: 'driver.c', path: main }, { name: 'driver.h', path: header }]
    });
    assert.equal(fs.existsSync(path.join(projectDir, 'linked-driver')), false);
    assert.equal(fs.readFileSync(main, 'utf8'), 'int linked_driver;\n');
    const tree = await sourceTree(project, target.groups);
    const folder = [...tree.external.values()].find(node => node.label === 'linked-driver');
    const [inc] = folder.folders.values();
    assert.equal(folder.directory, linked);
    assert.equal(inc.directory, path.dirname(header));
    assert.deepEqual(inc.files, [{ group: 1, file: 1, memberships: [{ group: 1, file: 1 }] }]);
});

test('leaves disk and Keil metadata unchanged for a duplicate or invalid new folder', async t => {
    const { createSourceGroupDirectory } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const occupied = path.join(root, 'Occupied');
    fs.mkdirSync(occupied);
    fs.writeFileSync(path.join(occupied, 'keep.txt'), 'keep');
    fs.writeFileSync(path.join(root, 'Existing File'), 'keep');
    const snapshot = await readProjectSnapshot(file);
    for (const name of ['../Other', '..', 'a/../b', 'a//b', '/abs', 'CON', 'name.']) {
        await assert.rejects(createSourceGroupDirectory(snapshot, 'Release', name), { key: 'invalidSourceFolder' });
    }
    for (const name of ['Occupied', 'Existing File']) {
        await assert.rejects(createSourceGroupDirectory(snapshot, 'Release', name), { key: 'sourceFolderExists' });
    }
    assert.equal(fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(root, 'Existing File'), 'utf8'), 'keep');
    assert.deepEqual(fs.readFileSync(file), snapshot.projectBytes);
});

test('creates a nested source folder from a relative path with one action', async t => {
    const { createSourceGroupDirectory } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const snapshot = await readProjectSnapshot(file);
    const nested = path.join(root, 'Nested', 'Inner');
    const next = await createSourceGroupDirectory(snapshot, 'Release', 'Nested/Inner');
    assert(fs.statSync(nested).isDirectory());
    const release = next.project.targets.find(target => target.name === 'Release');
    assert(release.groups.some(group => group.directory && path.resolve(group.directory) === path.resolve(nested)));
});

test('preserves an external Keil save before or during folder creation', async t => {
    const { createSourceGroupDirectory } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const snapshot = await readProjectSnapshot(file);
    const external = snapshot.projectBytes.toString('utf8').replace('Release Sources', 'External save');
    fs.writeFileSync(file, external);
    await assert.rejects(createSourceGroupDirectory(snapshot, 'Release', 'Stale'), ProjectConflict);
    assert.equal(fs.existsSync(path.join(root, 'Stale')), false);

    const fresh = await readProjectSnapshot(file);
    const retained = path.join(root, 'Retained');
    const newer = external.replace('External save', 'Newer save');
    await assert.rejects(createSourceGroupDirectory(fresh, 'Release', 'Retained', { checkEdit: () => {
        if (fs.existsSync(retained)) {
            fs.writeFileSync(path.join(retained, 'keep.c'), 'int keep;\n');
            fs.writeFileSync(file, newer);
        }
    } }), error => error.key === 'sourceFolderRetained' && error.path === retained && error.cause instanceof ProjectConflict);
    assert.equal(fs.readFileSync(path.join(retained, 'keep.c'), 'utf8'), 'int keep;\n');
    assert.equal(fs.readFileSync(file, 'utf8'), newer);
});

test('creates an empty source on disk and registers it only in the selected group of the original Keil project', async t => {
    const { createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    const root = path.dirname(file);
    const folder = path.join(root, 'Drivers');
    fs.mkdirSync(folder);
    const source = path.join(folder, 'io & board.c');
    const optionsBytes = utf16(targetOptions(0, 1));
    fs.writeFileSync(options, optionsBytes);
    const snapshot = await readProjectSnapshot(file);
    const updated = await createGroupSourceFile(snapshot, 'Release', 0, source);
    assert.equal(fs.readFileSync(source, 'utf8'), '');
    const reread = await readProjectSnapshot(file);
    assert.deepEqual(updated.project, reread.project);
    assert.deepEqual(reread.project.targets[0], snapshot.project.targets[0]);
    assert.deepEqual(reread.project.targets[1].groups[0].files.map(entry => entry.path),
        [path.join(root, 'release.c'), source]);
    assert.match(fs.readFileSync(file, 'utf8'),
        /<FileName>io &amp; board\.c<\/FileName><FileType>1<\/FileType><FilePath>Drivers\\io &amp; board\.c<\/FilePath>/);
    assert.deepEqual(fs.readFileSync(options), optionsBytes);
});

test('refuses to overwrite an existing source or create Keil metadata as a source', async t => {
    const { createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    const root = path.dirname(file);
    const source = path.join(root, 'existing.c');
    fs.writeFileSync(source, 'int existing;\n');
    const original = fs.readFileSync(file);
    const snapshot = await readProjectSnapshot(file);
    await assert.rejects(createGroupSourceFile(snapshot, 'Release', 0, source), { key: 'sourceFileExists' });
    await assert.rejects(createGroupSourceFile(snapshot, 'Release', 0, options), { key: 'invalidSourceFile' });
    assert.equal(fs.readFileSync(source, 'utf8'), 'int existing;\n');
    assert.equal(fs.existsSync(options), false);
    assert.deepEqual(fs.readFileSync(file), original);
});

test('rejects Windows devices and alternate data streams as new Keil sources', { skip: process.platform !== 'win32' }, async t => {
    const { createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const source = path.join(path.dirname(file), 'base.c');
    fs.writeFileSync(source, 'int base;\n');
    for (const name of ['NUL.c', 'COM1.h', 'base.c:hidden', 'trailing.c.']) {
        const candidate = path.join(path.dirname(file), name);
        await assert.rejects(createGroupSourceFile(snapshot, 'Release', 0, candidate), { key: 'invalidSourceFile' });
    }
    assert.equal(fs.readFileSync(source, 'utf8'), 'int base;\n');
    assert.deepEqual(fs.readFileSync(file), snapshot.projectBytes);
});

test('does not create a source from a stale project snapshot', async t => {
    const { createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const source = path.join(path.dirname(file), 'stale.c');
    const snapshot = await readProjectSnapshot(file);
    const external = snapshot.projectBytes.toString('utf8').replace('Release Sources', 'Concurrent change');
    fs.writeFileSync(file, external);
    await assert.rejects(createGroupSourceFile(snapshot, 'Release', 0, source), ProjectConflict);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(file, 'utf8'), external);
});

test('keeps the new source and an external XML save when the project changes after file creation', async t => {
    const { createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { readProjectSnapshot, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const source = path.join(path.dirname(file), 'retained.c');
    const snapshot = await readProjectSnapshot(file);
    const external = snapshot.projectBytes.toString('utf8').replace('Release Sources', 'Concurrent change');
    await assert.rejects(createGroupSourceFile(snapshot, 'Release', 0, source, () => {
        if (fs.existsSync(source)) {
            fs.writeFileSync(source, 'int retained;\n');
            fs.writeFileSync(file, external);
        }
    }), error => error.key === 'sourceFileRetained' && error.path === source && error.cause instanceof ProjectConflict);
    assert.equal(fs.readFileSync(source, 'utf8'), 'int retained;\n');
    assert.equal(fs.readFileSync(file, 'utf8'), external);
});

test('rejects stale project edits and leaves the newer XML untouched', async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const newer = fs.readFileSync(file, 'utf8').replace('Debug Sources', 'External edit');
    fs.writeFileSync(file, newer);
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    assert.equal(fs.readFileSync(file, 'utf8'), newer);
});

test('does not replace a project saved by another writer during the final edit check', async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const newer = fs.readFileSync(file, 'utf8').replace('Release Sources', 'Concurrent save');
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 },
        () => fs.writeFileSync(file, newer)), ProjectConflict);
    assert.equal(fs.readFileSync(file, 'utf8'), newer);
});

test('checks for an external save immediately before Windows writes the project', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const newer = fs.readFileSync(file, 'utf8').replace('Release Sources', 'Concurrent save');
    const readFile = fs.readFileSync;
    let saved = false;
    t.mock.method(fs, 'readFileSync', (path, ...args) => {
        const bytes = readFile(path, ...args);
        if (path === file && !saved) {
            saved = true;
            fs.writeFileSync(file, newer);
        }
        return bytes;
    });
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    assert.equal(fs.readFileSync(file, 'utf8'), newer);
});

function saveDuringWindowsWrite(t, file, newer, latest) {
    const execFile = childProcess.execFile;
    t.mock.method(childProcess, 'execFile', (executable, args, options, callback) => {
        fs.writeFileSync(file, newer);
        // With File.Replace, make the final native hash check pass as if the save occurred just after it.
        const hash = createHash('sha256').update(newer).digest('hex');
        return execFile(executable, args, {
            ...options, env: { ...options.env, KEIL_UTILITY_EXPECTED_HASH: hash }
        }, (...result) => {
            if (latest) fs.writeFileSync(file, latest);
            callback(...result);
        });
    });
}

test('keeps a late Windows save at the original project path', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const newer = fs.readFileSync(file, 'utf8').replace('Release Sources', 'Concurrent save');
    saveDuringWindowsWrite(t, file, newer);
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    assert.equal(fs.readFileSync(file, 'utf8'), newer);
});

test('leaves a subsequent Windows save intact while reporting an earlier conflict', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const newer = fs.readFileSync(file, 'utf8').replace('Release Sources', 'Concurrent save');
    const latest = newer.replace('Debug Sources', 'Subsequent save');
    saveDuringWindowsWrite(t, file, newer, latest);
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    assert.equal(fs.readFileSync(file, 'utf8'), latest);
});

test('rejects a Windows project edit if native target options changed during the save', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    const original = fs.readFileSync(file);
    const snapshot = await readProjectSnapshot(file);
    const external = utf16(targetOptions(0, 1));
    const execFile = childProcess.execFile;
    t.mock.method(childProcess, 'execFile', (...args) => {
        fs.writeFileSync(options, external);
        return execFile(...args);
    });
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.deepEqual(fs.readFileSync(options), external);
});

function interruptWindowsWrite(t, code) {
    const execFile = childProcess.execFile;
    t.mock.method(childProcess, 'execFile', (executable, args, options, callback) => {
        const command = args.at(-1);
        const write = 'Write-ProjectBytes $file $updated';
        assert(command.includes(write), 'Windows write call for fault injection');
        return execFile(executable, [...args.slice(0, -1), command.replace(write, `${code}\n        ${write}`)], options, callback);
    });
}

test('rolls back a Windows edit if Keil creates its options after the first check', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const external = utf16(targetOptions(0, 1));
    interruptWindowsWrite(t, `[IO.File]::WriteAllBytes($env:KEIL_UTILITY_COMPANION, [Convert]::FromBase64String('${external.toString('base64')}'))`);
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    assert.deepEqual(fs.readFileSync(file), snapshot.projectBytes);
    assert.deepEqual(fs.readFileSync(options), external);
});

test('reports a Windows project file held open by another reader as a conflict', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    const active = fs.openSync(file, 'r');
    try {
        await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    } finally {
        fs.closeSync(active);
    }
    const updated = await editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 });
    assert.equal(updated.project.targets[0].groups.length, 0);
});

test('treats an active Windows options writer as a conflict before editing', { skip: process.platform !== 'win32' }, async t => {
    const { assertProjectSnapshot, readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    fs.writeFileSync(options, utf16(targetOptions(1, 0)));
    const snapshot = await readProjectSnapshot(file);
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const writer = childProcess.spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:KEIL_UTILITY_LOCK_TEST, 'Open', 'ReadWrite', 'None')
try {
    [Console]::WriteLine('locked')
    $null = [Console]::ReadLine()
} finally {
    $file.Dispose()
}
`], { windowsHide: true, env: { ...process.env, KEIL_UTILITY_LOCK_TEST: options } });
    const closed = once(writer, 'close');
    try {
        await Promise.race([
            once(writer.stdout, 'data'),
            closed.then(([code]) => assert.fail(`Options writer exited before acquiring its lock (${code}).`))
        ]);
        await assert.rejects(assertProjectSnapshot(snapshot), ProjectConflict);
        await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), ProjectConflict);
    } finally {
        writer.stdin.end();
        await closed;
    }
    assert.deepEqual(fs.readFileSync(file), snapshot.projectBytes);
    assert.deepEqual(fs.readFileSync(options), snapshot.optionsBytes);
});

test('restores the original bytes after a Windows write fails partway', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    interruptWindowsWrite(t, '$file.SetLength(12); $file.Flush($true); throw "Interrupted write"');
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }));
    assert.deepEqual(fs.readFileSync(file), snapshot.projectBytes);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('keeps a flushed backup if the Windows writer terminates before restoring an interrupted write', { skip: process.platform !== 'win32' }, async t => {
    const { readProjectSnapshot, editProject, ProjectConflict } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    interruptWindowsWrite(t, '$file.SetLength(12); $file.Flush($true); [Environment]::Exit(5)');
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'removeGroup', group: 0 }), error => {
        assert(error instanceof ProjectConflict && error.backupPath);
        assert.equal(path.dirname(error.backupPath), path.dirname(file));
        assert.deepEqual(fs.readFileSync(error.backupPath), snapshot.projectBytes);
        assert.equal(fs.statSync(file).size, 12);
        return true;
    });
});

test('reloads project and options when µVision saves by replacing a file', { timeout: 5000 }, async t => {
    const { readProjectSnapshot, watchProject } = require('../out/src/projectFiles');
    const { file, options } = temporaryProject(t);
    const original = await readProjectSnapshot(file);
    let updated;
    await new Promise((resolve, reject) => {
        const watcher = watchProject(file, async () => {
            try {
                updated = await readProjectSnapshot(file, original);
                if (updated.activeTarget === 'Release' && updated.project.targets[1].groups[0].name === 'External group') {
                    resolve();
                }
            } catch (error) {
                reject(error);
            }
        }, reject);
        t.after(() => watcher.close());
        const pending = `${file}.tmp`;
        fs.writeFileSync(pending, fs.readFileSync(file, 'utf8').replace('Release Sources', 'External group'));
        fs.renameSync(pending, file);
        fs.writeFileSync(options, utf16(targetOptions(0, 1)));
    });
    assert.notEqual(updated, original);
    assert.equal(await readProjectSnapshot(file, updated), updated);
});

test('reads C251 targets and filters RTE source instances to the selected ARM target', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const location = path.resolve('Board', 'multi.uvprojx');
    const rte = `<RTE><files>
        <file category="source"><instance>RTE\\Device\\startup.c</instance><component Cclass="Device"/>
            <targetInfos><targetInfo name="Debug"/></targetInfos></file>
        <file category="header"><instance>RTE\\common.h</instance><component Cclass="CMSIS"/></file>
    </files></RTE>`;
    const { targets } = await parseKeilProject(location, project(
        target('Debug', '<TargetArmAds/>'), target('Release', '<TargetArmAds/>'),
        target('8051+', '<Target251><C251/></Target251>')
    ).replace('</Project>', `${rte}</Project>`));
    assert.equal(targets[2].product, 'C251');
    assert.deepEqual(targets[0].rte.map(file => file.path), [
        path.resolve('Board', 'RTE', 'Device', 'startup.c'), path.resolve('Board', 'RTE', 'common.h')
    ]);
    assert.deepEqual(targets[1].rte.map(file => file.path), [path.resolve('Board', 'RTE', 'common.h')]);
    assert.equal(targets[2].rte, undefined);
});

test('updates native compiler options and derives inherited include paths and definitions for an individual file', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { sourceConfiguration } = require('../out/src/intellisense');
    const { file } = temporaryProject(t);
    const root = path.dirname(file);
    const source = path.join(root, 'debug.c');
    const sourceGroup = `<Group><GroupName>Sources</GroupName><GroupOption><GroupArmAds><Cads><VariousControls>
        <Define>GROUP=2</Define><IncludePath>group</IncludePath>
    </VariousControls></Cads></GroupArmAds></GroupOption>
    <Files><File><FilePath>debug.c</FilePath><FileOption><FileArmAds><Cads><VariousControls>
        <Define>GROUP=3,LOG="a, b",F(x,y)=(x + y)</Define><Undefine>OLD</Undefine><IncludePath>detail</IncludePath>
    </VariousControls></Cads></FileArmAds></FileOption></File></Files></Group>`;
    fs.writeFileSync(file, project(target('Debug', '<TargetArmAds><Cads><VariousControls/></Cads></TargetArmAds>', sourceGroup)));
    const { project: { targets: [debug] } } = await editProject(await readProjectSnapshot(file), 'Debug', {
        kind: 'compiler', includePath: '..\\Shared; ".\\Board Includes"', define: 'VALUE = 1, OLD=1', undefine: ''
    });
    const cfg = sourceConfiguration(root, debug, source);
    assert.deepEqual(cfg.includePath, [
        root, path.resolve(root, '..', 'Shared'), path.join(root, 'Board Includes'), path.join(root, 'group'), path.join(root, 'detail')
    ]);
    assert.deepEqual(cfg.defines, ['VALUE=1', 'GROUP=3', 'LOG="a, b"', 'F(x,y)=(x + y)']);
    assert.equal(sourceConfiguration(root, debug, path.resolve(root, 'unrelated.c')), undefined);
});

test('projects include-in-build flags per target without affecting the original source', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const snapshot = await readProjectSnapshot(file);
    await editProject(snapshot, 'Debug', { kind: 'includeFile', group: 0, file: 0, included: false });
    const updated = await readProjectSnapshot(file);
    assert.equal(updated.project.targets[0].groups[0].files[0].excluded, true);
    assert.notEqual(updated.project.targets[1].groups[0].files[0].excluded, true);
    await editProject(updated, 'Debug', { kind: 'includeFile', group: 0, file: 0, included: true });
    assert.notEqual((await readProjectSnapshot(file)).project.targets[0].groups[0].files[0].excluded, true);
});

test('inherits group exclusion and honors an explicit source override', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const toggle = async edit => {
        await editProject(await readProjectSnapshot(file), 'Debug', { group: 0, ...edit });
        return (await readProjectSnapshot(file)).project.targets[0].groups[0];
    };
    await toggle({ kind: 'includeFile', file: 0, included: false });
    await toggle({ kind: 'includeFile', file: 0, included: true });
    assert.equal((await toggle({ kind: 'includeGroup', included: false })).files[0].excluded, true);
    assert.notEqual((await toggle({ kind: 'includeFile', file: 0, included: true })).files[0].excluded, true);
    assert.equal((await toggle({ kind: 'includeFile', file: 0, included: false })).files[0].excluded, true);
    assert.equal((await toggle({ kind: 'includeGroup', included: true })).files[0].excluded, true);
});

test('saves compiler and output settings together and preserves the other target', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { file } = temporaryProject(t);
    const firstTarget = target('Debug', '<TargetCommonOption><OutputDirectory>Objects</OutputDirectory><OutputName>debug</OutputName>' +
        '<CreateHexFile>0</CreateHexFile></TargetCommonOption><TargetArmAds><Cads><VariousControls>' +
        '<MiscControls>-O1</MiscControls><Define>A</Define><Undefine>  OLD,  UNUSED  </Undefine><IncludePath></IncludePath>' +
        '</VariousControls></Cads></TargetArmAds>');
    const untouched = target('Release', '<TargetArmAds/><!-- retained -->');
    fs.writeFileSync(file, project(firstTarget, untouched));
    const snapshot = await readProjectSnapshot(file);
    await assert.rejects(editProject(snapshot, 'Debug', {
        kind: 'settings', compiler: { includePath: 'includes', define: 'A=2', undefine: 'OLD', misc: '-O2' },
        output: { directory: 'Build', name: 'bad?name', hex: true }
    }), /output name/);
    assert.equal(fs.readFileSync(file, 'utf8'), project(firstTarget, untouched));
    const saved = await editProject(snapshot, 'Debug', {
        kind: 'settings', compiler: { includePath: 'includes', define: 'A=2', undefine: 'OLD,  UNUSED', misc: '-O2' },
        output: { directory: 'Build/Release', name: 'firmware', hex: true }
    });
    const { project: { targets: [debug] } } = await readProjectSnapshot(file);
    assert.deepEqual(debug.controls, { includePath: 'includes', define: 'A=2', undefine: 'OLD,  UNUSED', misc: '-O2' });
    assert.match(fs.readFileSync(file, 'utf8'), /<Undefine>  OLD,  UNUSED  <\/Undefine>/);
    assert.deepEqual(debug.output, { directory: 'Build\\Release\\', name: 'firmware', hex: true });
    assert(fs.readFileSync(file, 'utf8').includes(untouched));
    assert.deepEqual(saved.projectBytes, fs.readFileSync(file));
    fs.appendFileSync(file, '<!-- external save after the settings write -->');
    await assert.rejects(editProject(saved, 'Debug', {
        kind: 'output', directory: 'Objects', name: 'firmware', hex: true
    }), { name: 'Error', message: 'Keil project files changed after they were loaded.' });
});

test('accepts forward-slash output directories without dropping the executable name', () => {
    const { keilOutputName } = require('../out/src/KeilProjectDocument');
    assert.equal(keilOutputName({ directory: 'Objects/', name: 'Demo' }), 'Demo');
    assert.equal(keilOutputName({ directory: 'Objects\\', name: 'Demo' }), 'Demo');
    assert.equal(keilOutputName({ directory: 'Objects', name: 'Demo' }), '');
    assert.equal(keilOutputName({ directory: '', name: 'Demo' }), 'Demo');
});

test('reads the chosen ARM target device and debug artifact from its output settings', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const location = path.resolve('Demo Folder', 'board.uvprojx');
    const text = project(
        target('Debug', '<TargetArmAds/><TargetCommonOption><Device>STM32F103C8</Device><OutputDirectory>.\\Objects\\</OutputDirectory><OutputName>board-debug</OutputName><CreateExecutable>1</CreateExecutable></TargetCommonOption>'),
        target('Library', '<TargetArmAds/><TargetCommonOption><OutputDirectory>.\\Lib\\</OutputDirectory><OutputName>board</OutputName><CreateExecutable>0</CreateExecutable></TargetCommonOption>'),
        target('Legacy', '<TargetArmAds/><TargetCommonOption><OutputDirectory>Old Objects</OutputDirectory><OutputName>board</OutputName><CreateExecutable>1</CreateExecutable></TargetCommonOption>')
    );
    const { targets } = await parseKeilProject(location, text);
    assert.equal(targets[0].device, 'STM32F103C8');
    assert.equal(targets[0].executable, path.resolve('Demo Folder', 'Objects', 'board-debug.axf'));
    assert.equal(targets[1].executable, undefined);
    assert.equal(targets[2].executable, path.resolve('Demo Folder', 'Old Objects', '.axf'));
});

test('discovers the configured compiler artifact with a custom extension', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { buildArtifacts } = require('../out/src/artifacts');
    const { file } = temporaryProject(t);
    fs.writeFileSync(file, project(target('Debug',
        '<TargetArmAds/><TargetCommonOption><OutputDirectory>.\\Objects\\</OutputDirectory><OutputName>board.release</OutputName></TargetCommonOption>')));
    const directory = path.join(path.dirname(file), 'Objects');
    fs.mkdirSync(directory);
    const executable = path.join(directory, 'board.release');
    fs.writeFileSync(executable, 'target artifact');
    fs.writeFileSync(path.join(directory, 'other.release'), 'other target artifact');
    const { project: parsed } = await readProjectSnapshot(file);
    assert.equal(parsed.targets[0].executable, executable);
    assert.deepEqual(await buildArtifacts(parsed, parsed.targets[0]), [executable]);
});

test('passes the original project and selected Target to each µVision action', () => {
    const { uv4Arguments } = require('../out/src/uv4');
    for (const [action, flag] of [['build', '-b'], ['rebuild', '-r'], ['flash', '-f'], ['clean', '-c']]) {
        assert.deepEqual(uv4Arguments(action, 'D:\\Board Projects\\app.uvprojx', 'Release ARM', 'D:\\Log Space\\uv4.log'), [
            flag, '"D:\\Board Projects\\app.uvprojx"', '-t"Release ARM"', '-o"D:\\Log Space\\uv4.log"', '-j0'
        ]);
    }
    assert.throws(() => uv4Arguments('flash', 'board.uvprojx', 'invalid" -b', 'uv4.log'));
});

test('mutes all existing Keil target flags without changing the saved target or debug settings', async t => {
    const { disableBuildSound, readProjectSnapshot } = require('../out/src/projectFiles');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-build-sound-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const projectFile = path.join(root, 'TwoTargets.uvprojx');
    const optionsFile = path.join(root, 'TwoTargets.uvoptx');
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'TwoTargets.uvprojx'), projectFile);
    const options = '<ProjectOpt><Target><TargetName>Debug</TargetName><TargetOption>' +
        '<OPTTT><BeepAtEnd>1</BeepAtEnd><RunSim>1</RunSim></OPTTT></TargetOption></Target>' +
        '<Target><TargetName>Release</TargetName><TargetOption><OPTTT><BeepAtEnd>1</BeepAtEnd><RunTarget>1</RunTarget></OPTTT>' +
        '<OPTFL><IsCurrentTarget>1</IsCurrentTarget></OPTFL>' +
        '</TargetOption></Target></ProjectOpt>';
    fs.writeFileSync(optionsFile, options);
    const original = await readProjectSnapshot(projectFile);
    const silent = await disableBuildSound(original);
    assert.equal(fs.readFileSync(optionsFile, 'utf8'), options.replaceAll('<BeepAtEnd>1</BeepAtEnd>', '<BeepAtEnd>0</BeepAtEnd>'));
    assert.equal(silent.activeTarget, 'Release');
    assert.strictEqual(await disableBuildSound(silent), silent);
});

test('strips audible bells from UTF-8 and UTF-16 µVision logs while retaining diagnostics', () => {
    const { decodeUv4Log } = require('../out/src/uv4');
    for (const bytes of [
        Buffer.from('build\x07\r\n错误\x07', 'utf8'),
        Buffer.from('\uFEFFbuild\x07\r\n错误\x07', 'utf16le')
    ]) {
        assert.equal(decodeUv4Log(bytes), 'build\r\n错误');
    }
});

test('links ARMCC, ArmClang and C51 diagnostics to the right source positions', () => {
    const { parseBuildLog } = require('../out/src/buildLog');
    const root = path.resolve('Board & Test');
    const message = [
        '".\\src\\main.c", line 68: Error:  #67: expected a "}"',
        'src/main.c:82:20: warning: implicit declaration [-Wimplicit-function-declaration]',
        '*** ERROR C141 IN LINE 4 OF .\\src\\mcu.c: syntax error',
        `${path.join(root, 'src', 'mcu.c')}(12): warning C206: missing function-prototype`,
        '"Objects\\app.axf" - 2 Error(s), 2 Warning(s).'
    ].join('\r\n');
    const log = parseBuildLog(root, message);
    assert.deepEqual(log.diagnostics.map(({ file, line, column, severity, code }) => [file, line, column, severity, code]), [
        [path.join(root, 'src', 'main.c'), 67, 0, 'error', '67'],
        [path.join(root, 'src', 'main.c'), 81, 19, 'warning', '-Wimplicit-function-declaration'],
        [path.join(root, 'src', 'mcu.c'), 3, 0, 'error', 'C141'],
        [path.join(root, 'src', 'mcu.c'), 11, 0, 'warning', 'C206']
    ]);
    assert.equal(log.errors, 2);
    assert.equal(log.warnings, 2);
    assert.equal(log.hasTotals, true);
});

test('reports Flash and RAM sizes for ARM without interpreting C51 bit addresses as decimals', () => {
    const { parseBuildLog } = require('../out/src/buildLog');
    assert.deepEqual(parseBuildLog('.', 'Program Size: Code=232 RO-data=18 RW-data=6 ZI-data=512\r\n').size,
        { kind: 'arm', code: 232, ro: 18, rw: 6, zi: 512, flash: 256, ram: 518 });
    assert.deepEqual(parseBuildLog('.', 'Program Size: data=12.3 xdata=256 code=384').size,
        { kind: '8051', data: '12.3', xdata: 256, code: 384 });
    assert.deepEqual(parseBuildLog('.', 'Program Size: data=8.0 edata+hdata=414 xdata=0 const=377 code=7093').size,
        { kind: '8051', data: '8.0', extendedData: 414, xdata: 0, constant: 377, code: 7093 });
    const incomplete = parseBuildLog('.', 'Intermediate check: 0 errors, 0 warnings\nNo image was built');
    assert.equal(incomplete.size, undefined);
    assert.equal(incomplete.hasTotals, false);
});

test('identifies repeated native compilation without counting copies or link steps', () => {
    const { nativeCompilationSignature } = require('../out/src/buildLog');
    const compiler = "*** Using Compiler 'V6.24', folder: 'D:\\Keil ARM\\ARMCLANG\\Bin'";
    const target = "Build target 'Debug profile'";
    const first = [compiler, target, 'assembling device.s...', 'copying support.o...',
        'compiling "src\\main.c"...', 'linking...'].join('\r\n');
    const reordered = [compiler, target, 'compiling src/main.c...', 'assembling device.s...'].join('\n');
    const signature = nativeCompilationSignature(first, 'Debug profile');
    assert.ok(signature, 'compiler work in a native Build must be observable');
    assert.equal(signature, nativeCompilationSignature(reordered, 'Debug profile'));
    assert.notEqual(signature, nativeCompilationSignature(`${reordered}\ncompiling init.c...`, 'Debug profile'));
    assert.notEqual(signature, nativeCompilationSignature(`${reordered}\nassembling device.s...`, 'Debug profile'));
    for (const log of [
        [compiler, target, 'copying support.o...', 'linking...'].join('\n'),
        reordered.replace(target, "Build target 'Other'"),
        reordered.replace(target, "Rebuild target 'Debug profile'"),
        `${reordered}\n${target}`,
        `${reordered}\n${compiler}`,
        reordered.replace(compiler, "*** Using Compiler 'V6.24'")
    ]) {
        assert.equal(nativeCompilationSignature(log, 'Debug profile'), undefined);
    }
});

test('treats µVision warnings as a completed build, not errors or interrupted runs', () => {
    const { uv4Succeeded } = require('../out/src/uv4');
    for (const [code, signal, expected] of [[0, null, true], [1, null, true], [2, null, false], [11, null, false], [null, 'SIGTERM', false]]) {
        assert.equal(uv4Succeeded('build', { code, signal, output: '' }), expected);
    }
    assert.equal(uv4Succeeded('flash', { code: 0, signal: null, output: 'No ULINK Device found.\nError: Flash Download failed' }), false);
    assert.equal(uv4Succeeded('flash', { code: 0, signal: null, output: 'Programming Done.\nVerify OK.\nFlash Load finished' }), true);
    assert.equal(uv4Succeeded('flash', { code: 0, signal: null, output: 'Programming Done.\nError: Cannot access memory' }), false);
    assert.equal(uv4Succeeded('flash', { code: 0, signal: null, output: 'Verify Error at 0x08000000\nFlash Load finished' }), false);
    assert.equal(uv4Succeeded('flash', { code: 0, signal: null, output: 'Programming Done.' }), false);
    assert.equal(uv4Succeeded('flash', { code: 0, signal: null, output: '' }), false);
});

test('keeps existing Cortex-Debug launch and attach entries and ignores other adapters', () => {
    const { cortexConfigurations } = require('../out/src/debugConfig');
    const attach = { name: 'Board attach', type: 'cortex-debug', request: 'attach', servertype: 'jlink', executable: 'board.axf' };
    assert.deepEqual(cortexConfigurations([
        { name: 'Native Debug', type: 'cppdbg', request: 'launch' },
        attach,
        { type: 'cortex-debug', request: 'launch' }
    ]), [attach]);
});

test('creates an OpenOCD Cortex-Debug launch for the selected executable and config files', () => {
    const { createDebugConfiguration } = require('../out/src/debugConfig');
    assert.deepEqual(createDebugConfiguration({
        targetName: 'Release', cwd: 'D:/Keil Project', executable: 'D:/Keil Project/Objects/board.axf',
        server: 'openocd', configFiles: ['D:/OpenOCD/board.cfg']
    }), {
        name: 'Keil Utilities: Release', type: 'cortex-debug', request: 'launch',
        cwd: 'D:/Keil Project', executable: 'D:/Keil Project/Objects/board.axf',
        servertype: 'openocd', configFiles: ['D:/OpenOCD/board.cfg'], breakAfterReset: true
    });
});

test('offers only request-specific Cortex-Debug profiles without mutating launch.json entries', () => {
    const { supportedDebugConfigurations, useTargetArtifact } = require('../out/src/debugConfig');
    const external = { name: 'External attach', type: 'another-debugger', request: 'attach' };
    const attach = { name: 'Cortex attach', type: 'cortex-debug', request: 'attach', executable: 'other.axf' };
    const launch = { name: 'Cortex launch', type: 'cortex-debug', request: 'launch' };
    assert.deepEqual(supportedDebugConfigurations([launch, external, attach], 'attach'), [attach]);
    assert.deepEqual(useTargetArtifact(launch, 'new.axf', 'D:/Board'), {
        ...launch, executable: 'new.axf', cwd: 'D:/Board'
    });
    assert.equal(useTargetArtifact(attach, 'new.axf', 'D:/Board').executable, 'other.axf');
    assert.equal(launch.executable, undefined);
});

test('looks up the latest saved launch.json choice in the same scope and request', () => {
    const { resolveDebugSelection } = require('../out/src/debugConfig');
    const selection = { kind: 'launch', scope: 'folder', name: 'Board' };
    const configuration = { name: 'Board', request: 'launch', type: 'cortex-debug', servertype: 'jlink' };
    const folder = { scope: 'folder', configuration };
    const workspace = { scope: 'workspace', configuration: { ...configuration, servertype: 'openocd' } };
    const changed = { scope: 'folder', configuration: { ...configuration, executable: 'updated.axf', servertype: 'pyocd' } };
    assert.deepEqual(resolveDebugSelection(selection, [workspace, folder], 'launch', 'target.axf', 'D:/Board'), {
        artifact: 'target', configuration: { ...configuration, executable: 'target.axf', cwd: 'D:/Board' }
    });
    assert.deepEqual(resolveDebugSelection(selection, [changed], 'launch', 'target.axf', 'D:/Board'), {
        artifact: 'custom', configuration: { ...changed.configuration, cwd: 'D:/Board' }
    });
    assert.equal(resolveDebugSelection(selection, [workspace], 'launch', 'target.axf', 'D:/Board'), undefined);
    assert.equal(resolveDebugSelection(selection, [folder], 'attach', 'target.axf', 'D:/Board'), undefined);
    assert.equal(resolveDebugSelection(selection, [folder, changed], 'launch', 'target.axf', 'D:/Board'), undefined);
    assert.equal(resolveDebugSelection(selection, [{ ...folder, configuration: { ...configuration, executable: 42 } }],
        'launch', 'target.axf', 'D:/Board'), undefined);
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
    assert.equal(resolveDebugSelection(selection, [{ ...folder, configuration: { ...configuration, [platform]: { request: 'attach' } } }],
        'launch', 'target.axf', 'D:/Board'), undefined);
    assert.equal(configuration.executable, undefined);
});

test('validates literal debug executables while leaving tasks and variable resolution to VS Code', () => {
    const { debugArtifactToCheck } = require('../out/src/debugConfig');
    const cwd = path.join(os.tmpdir(), 'Board');
    const exe = path.join(cwd, 'Objects', 'board.axf');
    const launch = { name: 'Board', type: 'cortex-debug', request: 'launch', cwd };
    assert.deepEqual(debugArtifactToCheck(launch), { kind: 'missing' });
    assert.deepEqual(debugArtifactToCheck({ ...launch, executable: path.join('Objects', 'board.axf') }),
        { kind: 'file', path: exe });
    assert.deepEqual(debugArtifactToCheck({ ...launch, executable: exe, cwd: '${workspaceFolder}' }),
        { kind: 'file', path: exe });
    assert.deepEqual(debugArtifactToCheck({ ...launch, executable: exe, preLaunchTask: 'Build' }), { kind: 'deferred' });
    assert.deepEqual(debugArtifactToCheck({ ...launch, executable: '${workspaceFolder}/board.axf' }), { kind: 'deferred' });
    assert.deepEqual(debugArtifactToCheck({ ...launch, executable: 'board.axf', cwd: '${workspaceFolder}' }), { kind: 'deferred' });
});

test('migrates only compatible saved Cortex-Debug configurations for the requested operation', () => {
    const { savedDebugSelection } = require('../out/src/debugConfig');
    const configuration = { name: 'Board', type: 'cortex-debug', request: 'launch', executable: 'old.axf' };
    assert.deepEqual(savedDebugSelection(configuration, 'launch'), {
        kind: 'probe', profile: { configuration, artifact: 'custom' }
    });
    assert.deepEqual(savedDebugSelection({ configuration, artifact: 'target' }, 'launch'), {
        kind: 'probe', profile: { configuration, artifact: 'target' }
    });
    assert.equal(savedDebugSelection(configuration, 'attach'), undefined);
    assert.equal(savedDebugSelection({ ...configuration, type: 'another-debugger' }, 'launch'), undefined);
});

function debugHost() {
    const { createRequire } = require('node:module');
    const { compileFunction } = require('node:vm');
    const state = new Map();
    const available = new Set();
    const starts = [];
    const picks = [];
    const directory = path.join(os.tmpdir(), 'Board');
    const file = fsPath => ({ scheme: 'file', fsPath });
    const folder = { name: 'Board', index: 0, uri: file(directory) };
    const project = { path: path.join(directory, 'app.uvprojx') };
    const target = { name: 'Debug', executable: path.join(directory, 'app.axf') };
    const launch = { name: 'Board', type: 'cortex-debug', request: 'launch', servertype: 'jlink' };
    const config = { entries: [launch] };
    const vscode = {
        Uri: { file, joinPath: (root, ...parts) => file(path.join(root.fsPath, ...parts)) },
        FileType: { File: 1 },
        extensions: { getExtension: id => id === 'marus25.cortex-debug' ? {} : undefined },
        workspace: {
            getWorkspaceFolder: () => folder,
            getConfiguration: () => ({ inspect: () => ({ workspaceValue: config.entries }) }),
            fs: { stat: async uri => {
                if (!available.has(uri.fsPath)) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
                return { type: 1 };
            } }
        },
        debug: { startDebugging: async (folder, settings) => { starts.push([folder, settings]); return true; } },
        window: {
            showQuickPick: async (items, { title }) => {
                picks.push(title);
                return items.find(item => item.action === 'select' || item.label === 'debug');
            },
            showWarningMessage: async (_, ...actions) => actions.find(action => action === 'debugBuildNow')
        }
    };
    // Only the VS Code boundary is replaced; profile resolution and confirmation still use production code.
    const hostModules = new Set(['./projectCommands', './debugExport', './flashCommands', './flashConfiguration']);
    const load = modulePath => {
        const filename = require.resolve(modulePath);
        const localRequire = createRequire(filename);
        const requireHost = name => name === 'vscode' ? vscode
            : hostModules.has(name) ? load(localRequire.resolve(name)) : localRequire(name);
        const module = { exports: {} };
        compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', 'exports'], { filename })(
            requireHost, module, module.exports
        );
        return module.exports;
    };
    const debug = load('../out/src/cortexDebug');
    const args = [project, target, 'launch', { get: key => state.get(key), update: async (key, value) => state.set(key, value) },
        key => key];
    return { debug, args, folder, target, available, launch, config, starts, picks };
}

test('a missing debug executable offers only an explicitly requested build and retains the chosen profile', async () => {
    const { debug, args, target, available, folder, starts, picks } = debugHost();
    assert.equal(debug.readTargetDebugStatus(...args.slice(0, -1), [], args.at(-1)).reason, 'debugProfileRequired');
    assert.equal(await debug.startTargetDebug(...args, async () => assert.fail('debug preflight ran'), true), 'build');
    assert.deepEqual(starts, []);
    assert.equal(debug.readTargetDebugStatus(...args.slice(0, -1), [], args.at(-1)).issue, 'artifact');
    available.add(target.executable);
    picks.length = 0;
    assert.equal(await debug.startTargetDebug(...args, async () => {}, true), 'started');
    assert.deepEqual(picks, ['debugConfirm'], 'the saved choice skips the profile picker, not the confirmation');
    assert.equal(starts[0][0], folder);
    assert.equal(starts[0][1].executable, target.executable);
});

test('refuses to launch a configuration that changed during debug confirmation', async () => {
    const { debug, args, target, available, config, launch, starts } = debugHost();
    available.add(target.executable);
    await debug.configureTargetDebug(...args, async () => {});
    assert.equal(await debug.startTargetDebug(...args, async () => {
        config.entries = [{ ...launch, servertype: 'openocd' }];
    }), 'cancelled');
    assert.deepEqual(starts, []);
    assert.equal(await debug.startTargetDebug(...args, async () => {}), 'started');
    assert.equal(starts[0][1].servertype, 'openocd');
});

test('generated attach profiles do not load firmware and use the selected target artifact', () => {
    const { createDebugConfiguration } = require('../out/src/debugConfig');
    for (const server of ['jlink', 'openocd', 'pyocd']) {
        const config = createDebugConfiguration({
            targetName: 'Release', cwd: 'D:/Board', executable: 'D:/Board/Objects/release.axf',
            server, device: 'STM32F103C8', configFiles: ['probe.cfg'], targetId: 'stm32f103c8', request: 'attach'
        });
        assert.equal(config.type, 'cortex-debug');
        assert.equal(config.servertype, server);
        assert.equal(config.executable, 'D:/Board/Objects/release.axf');
        assert.equal(config.request, 'attach');
        assert.deepEqual(config.loadFiles, []);
    }
});

test('reuses custom debug artifacts and refreshes only target-derived artifacts', () => {
    const { restoreDebugProfile } = require('../out/src/debugConfig');
    const configuration = { name: 'Board', type: 'cortex-debug', request: 'launch', executable: 'old.axf' };
    assert.equal(restoreDebugProfile({ configuration, artifact: 'custom' }, 'new.axf', '.').executable, 'old.axf');
    assert.equal(restoreDebugProfile({ configuration, artifact: 'target' }, 'new.axf', '.').executable, 'new.axf');
    assert.equal(restoreDebugProfile({ configuration, artifact: 'target' }, undefined, '.'), undefined);
});

test('uses Chinese by default and translates workflow status without a reload', () => {
    const { languageFromState, translate, uiStrings } = require('../out/src/strings');
    assert.equal(languageFromState(undefined), 'zh-CN');
    assert.equal(uiStrings('zh-CN').flash, '\u70e7\u5f55');
    assert.equal(uiStrings('en').flash, 'Flash');
    assert.equal(translate('en', 'debugConfirm', 'Board ARM'), 'Start a debug session for target Board ARM?');
    assert.match(translate('zh-CN', 'debugConfirm', 'Board ARM'), /Board ARM/);
});
