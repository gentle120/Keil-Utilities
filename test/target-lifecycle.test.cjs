const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

function fixture(t, targets, options) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-target-lifecycle-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'board.uvprojx');
    fs.writeFileSync(project, `<?xml version="1.0" encoding="UTF-8"?>\n<Project><Targets>${targets}</Targets><VendorData keep="yes"/></Project>`);
    if (options) fs.writeFileSync(path.join(root, 'board.uvoptx'), options);
    return { root, project };
}

function target(name, groups = '', extra = '') {
    return `<Target><TargetName>${name}</TargetName><TargetOption><TargetArmAds/></TargetOption><Groups>${groups}</Groups>${extra}</Target>`;
}

test('creating a target clones a complete native target and changes only its name', async t => {
    const { readProjectSnapshot, createProjectTarget } = require('../out/src/projectFiles');
    const source = target('Debug',
        '<Group><GroupName>Application</GroupName><Files><File><FileName>main.c</FileName><FileType>1</FileType><FilePath>Src/main.c</FilePath><FileOption><CommonProperty><IncludeInBuild>0</IncludeInBuild></CommonProperty><FileArmAds><Cads><VariousControls><Define>LOCAL=1</Define></VariousControls></Cads></FileArmAds></FileOption></File></Files></Group>',
        '<UserData source="keil">preserve me</UserData>');
    const { project } = fixture(t, source);
    const snapshot = await readProjectSnapshot(project);

    const result = await createProjectTarget(snapshot, 'Release Copy', 'Debug');

    assert.deepEqual(result.project.targets.map(entry => entry.name), ['Debug', 'Release Copy']);
    const originalXml = fs.readFileSync(project, 'utf8');
    const copiedTarget = result.project.targets[1];
    assert.equal(copiedTarget.groups[0].name, 'Application');
    assert.equal(copiedTarget.groups[0].files[0].controls.define, 'LOCAL=1');
    assert.match(originalXml, /<UserData source="keil">preserve me<\/UserData>/);
    assert.match(originalXml, /<TargetName>Release Copy<\/TargetName>/);
    assert.equal((originalXml.match(/<FileName>main\.c<\/FileName>/g) || []).length, 2);
});

test('target creation rejects ambiguous names and unknown source targets without writing', async t => {
    const { readProjectSnapshot, createProjectTarget } = require('../out/src/projectFiles');
    const { project } = fixture(t, `${target('Debug')}${target('Release')}`);
    const snapshot = await readProjectSnapshot(project);
    const before = fs.readFileSync(project);

    await assert.rejects(createProjectTarget(snapshot, 'debug', 'Debug'), /already exists/i);
    await assert.rejects(createProjectTarget(snapshot, 'Other', 'Missing'), /source target/i);
    await assert.rejects(createProjectTarget(snapshot, 'Bad\nName', 'Debug'), /invalid target name/i);
    await assert.rejects(createProjectTarget(snapshot, 'Bad"Name', 'Debug'), /invalid target name/i);
    assert.deepEqual(fs.readFileSync(project), before);
});

test('target copies retain target-specific RTE file, instance and component bindings', async t => {
    const { readProjectSnapshot, createProjectTarget } = require('../out/src/projectFiles');
    const { parseXml, element, elements } = require('../out/src/keilXml');
    const { project } = fixture(t, `${target('Debug')}${target('Release')}`);
    const rte = `<RTE><components><component Cclass="CMSIS"><targetInfos><targetInfo name="Debug" version="1"><extra keep="yes"/></targetInfo><targetInfo name="Release"/></targetInfos></component></components>
      <files><file><targetInfos><targetInfo name="Debug"/></targetInfos><instance><targetInfos><targetInfo name="Debug"/></targetInfos>RTE/config.h</instance></file>
      <file><instance>RTE/shared.h</instance></file>
      <file><targetInfos><targetInfo name="Release"/></targetInfos><instance>RTE/release.h</instance></file></files></RTE>`;
    fs.writeFileSync(project, fs.readFileSync(project, 'utf8').replace('</Project>', `${rte}</Project>`));
    const snapshot = await readProjectSnapshot(project);
    const result = await createProjectTarget(snapshot, "Copy & 'Test'", 'Debug');
    assert.deepEqual(result.project.targets[2].rte.map(file => path.basename(file.path)), ['config.h', 'shared.h']);
    assert.deepEqual(result.project.targets[1].rte.map(file => path.basename(file.path)), ['shared.h', 'release.h']);
    const document = parseXml(fs.readFileSync(project, 'utf8'));
    const info = elements(element(document, 'RTE', 'components', 'component', 'targetInfos'), 'targetInfo');
    assert.deepEqual(info.map(node => node.attributes.name), ['Debug', 'Release', "Copy & 'Test'"]);
    assert.equal(info[2].attributes.version, '1');
    assert.equal(element(info[2], 'extra').attributes.keep, 'yes');
});

test('target deletion rejects active and sole targets and removes only the selected target', async t => {
    const { readProjectSnapshot, deleteProjectTarget } = require('../out/src/projectFiles');
    const options = '<ProjectOpt><Target><TargetName>Debug</TargetName><TargetOption><OPTFL><IsCurrentTarget>1</IsCurrentTarget></OPTFL></TargetOption></Target></ProjectOpt>';
    const { project } = fixture(t, `${target('Debug')}${target('Release')}<Unrelated keep="yes"/>`, options);
    const snapshot = await readProjectSnapshot(project);
    const optionsPath = path.join(path.dirname(project), 'board.uvoptx');
    const optionsBefore = fs.readFileSync(optionsPath);

    await assert.rejects(deleteProjectTarget(snapshot, 'Debug'), /active target/i);
    const result = await deleteProjectTarget(snapshot, 'Release');

    assert.deepEqual(result.project.targets.map(entry => entry.name), ['Debug']);
    assert.equal(result.activeTarget, 'Debug');
    assert.deepEqual(fs.readFileSync(optionsPath), optionsBefore);
    await assert.rejects(deleteProjectTarget(result, 'Debug'), /last target/i);
});

test('deleting a target removes its matching uvoptx block so recreating the name starts clean', async t => {
    const { readProjectSnapshot, createProjectTarget, deleteProjectTarget } = require('../out/src/projectFiles');
    const options = `<ProjectOpt>
        <Target><TargetName>Debug</TargetName><TargetOption><OPTFL><IsCurrentTarget>1</IsCurrentTarget></OPTFL>
            <DebugOpt><Simulator>0</Simulator></DebugOpt></TargetOption></Target>
        <Target><TargetName>Release</TargetName><TargetOption><OPTFL><IsCurrentTarget>0</IsCurrentTarget></OPTFL>
            <DebugOpt><Simulator>1</Simulator><Flash1><UseExternalTool>1</UseExternalTool></Flash1></DebugOpt></TargetOption></Target>
    </ProjectOpt>`;
    const { project } = fixture(t, `${target('Debug')}${target('Release')}`, options);
    const optionsPath = path.join(path.dirname(project), 'board.uvoptx');
    const before = await readProjectSnapshot(project);

    const deleted = await deleteProjectTarget(before, 'Release');
    const optionsAfterDelete = fs.readFileSync(optionsPath, 'utf8');
    assert(!optionsAfterDelete.includes('<TargetName>Release</TargetName>'));
    assert(!optionsAfterDelete.includes('<Simulator>1</Simulator>'));
    assert.match(optionsAfterDelete, /<TargetName>Debug<\/TargetName>/);
    assert.equal(deleted.optionsBytes.toString(), optionsAfterDelete);

    const recreated = await createProjectTarget(deleted, 'Release', 'Debug');
    const optionsAfterRecreate = fs.readFileSync(optionsPath, 'utf8');
    assert.equal((optionsAfterRecreate.match(/<TargetName>Release<\/TargetName>/g) || []).length, 0);
    assert(!optionsAfterRecreate.includes('<Simulator>1</Simulator>'));
    assert.equal(recreated.project.targets.at(-1).name, 'Release');
});

test('deleting and recreating a target does not resurrect its exclusive RTE members', async t => {
    const { readProjectSnapshot, createProjectTarget, deleteProjectTarget } = require('../out/src/projectFiles');
    const { parseXml, element, elements } = require('../out/src/keilXml');
    const { project } = fixture(t, `${target('Debug')}${target('Release')}`);
    const rte = `<RTE><components>
      <component Cclass="DebugOnly"><targetInfos><targetInfo name="Debug"/></targetInfos></component>
      <component Cclass="ReleaseOnly"><targetInfos><targetInfo name="Release"/></targetInfos><VendorData keep="old"/></component>
      <component Cclass="Both"><targetInfos><targetInfo name="Debug" version="1"/><targetInfo name="Release" version="2"/></targetInfos><VendorData keep="both"/></component>
      <component Cclass="Shared"><VendorData keep="shared"/></component>
      </components><files>
      <file name="debug"><targetInfos><targetInfo name="Debug"/></targetInfos><instance>RTE/debug.h</instance></file>
      <file name="release"><targetInfos><targetInfo name="Release"/></targetInfos><instance>RTE/release.h</instance></file>
      <file name="both"><targetInfos><targetInfo name="Debug"/><targetInfo name="Release"/></targetInfos><instance>RTE/both.h</instance><VendorData keep="file"/></file>
      <file name="shared"><instance>RTE/shared.h</instance></file>
      <file name="instance"><instance><targetInfos><targetInfo name="Release"/></targetInfos>RTE/old-instance.h</instance></file>
      </files><VendorData keep="rte"/></RTE>`;
    fs.writeFileSync(project, fs.readFileSync(project, 'utf8').replace('</Project>', `${rte}</Project>`));
    const deleted = await deleteProjectTarget(await readProjectSnapshot(project), 'Release');
    const afterDelete = fs.readFileSync(project, 'utf8');
    assert(!afterDelete.includes('name="Release"'));
    assert(!afterDelete.includes('RTE/release.h'));
    assert(!afterDelete.includes('RTE/old-instance.h'));
    assert.match(afterDelete, /<VendorData keep="both"\/>/);
    assert.match(afterDelete, /<VendorData keep="shared"\/>/);
    assert.match(afterDelete, /<VendorData keep="file"\/>/);
    assert.match(afterDelete, /<VendorData keep="rte"\/>/);
    const copied = await createProjectTarget(deleted, 'Release', 'Debug');
    assert.deepEqual(copied.project.targets[1].rte.map(file => path.basename(file.path)),
        ['debug.h', 'both.h', 'shared.h']);
    const components = elements(element(parseXml(fs.readFileSync(project, 'utf8')), 'RTE', 'components'), 'component');
    assert.deepEqual(components.map(component => component.attributes.Cclass), ['DebugOnly', 'Both', 'Shared']);
    assert.deepEqual(elements(element(components[1], 'targetInfos'), 'targetInfo').map(info =>
        [info.attributes.name, info.attributes.version]), [['Debug', '1'], ['Release', '1']]);
});

test('moving a source file between groups retains its complete FileOption and source reference', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const file = '<File><FileName>main.c</FileName><FileType>1</FileType><FilePath>Src/main.c</FilePath><FileOption><CommonProperty><IncludeInBuild>0</IncludeInBuild></CommonProperty><FileArmAds><Cads><VariousControls><Define>LOCAL=1</Define><IncludePath>Local/Inc</IncludePath><MiscControls>--c99</MiscControls></VariousControls></Cads></FileArmAds><UnknownOption value="keep"/></FileOption></File>';
    const groups = `<Group><GroupName>Core</GroupName><Files>${file}</Files></Group><Group><GroupName>Drivers</GroupName><Files></Files></Group>`;
    const { project } = fixture(t, target('Debug', groups));
    const snapshot = await readProjectSnapshot(project);

    const result = await editProject(snapshot, 'Debug', { kind: 'moveFile', group: 0, file: 0, targetGroup: 1 });

    assert.equal(result.project.targets[0].groups[0].files.length, 0);
    const moved = result.project.targets[0].groups[1].files[0];
    assert.equal(moved.path, path.join(path.dirname(project), 'Src', 'main.c'));
    assert.equal(moved.excluded, true);
    assert.equal(moved.controls.define, 'LOCAL=1');
    assert.equal(moved.controls.includePath, 'Local/Inc');
    const updated = fs.readFileSync(project, 'utf8');
    assert.match(updated, /<UnknownOption value="keep"\/>/);
    assert.match(updated, /<MiscControls>--c99<\/MiscControls>/);
    assert.equal((updated.match(/<FileName>main\.c<\/FileName>/g) || []).length, 1);
});

test('moving a file rejects invalid groups, files, and duplicate destination membership', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const file = '<File><FileName>main.c</FileName><FileType>1</FileType><FilePath>Src/main.c</FilePath></File>';
    const groups = `<Group><GroupName>Core</GroupName><Files>${file}</Files></Group><Group><GroupName>Drivers</GroupName><Files>${file}</Files></Group>`;
    const { project } = fixture(t, target('Debug', groups));
    const snapshot = await readProjectSnapshot(project);
    const before = fs.readFileSync(project);

    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'moveFile', group: 0, file: 0, targetGroup: 1 }));
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'moveFile', group: 0, file: 4, targetGroup: 1 }));
    await assert.rejects(editProject(snapshot, 'Debug', { kind: 'moveFile', group: 0, file: 0, targetGroup: 8 }));
    assert.deepEqual(fs.readFileSync(project), before);
});

test('target and group operations retain snapshot conflict protection', async t => {
    const { readProjectSnapshot, createProjectTarget, deleteProjectTarget, editProject, ProjectConflict } =
        require('../out/src/projectFiles');
    const file = '<File><FileName>main.c</FileName><FileType>1</FileType><FilePath>Src/main.c</FilePath></File>';
    const groups = `<Group><GroupName>Core</GroupName><Files>${file}</Files></Group><Group><GroupName>Drivers</GroupName><Files></Files></Group>`;
    const { project } = fixture(t, `${target('Debug', groups)}${target('Release')}`);
    const snapshot = await readProjectSnapshot(project);
    fs.appendFileSync(project, '<ExternalChange/>');

    for (const operation of [
        () => createProjectTarget(snapshot, 'Copy', 'Debug'),
        () => deleteProjectTarget(snapshot, 'Release'),
        () => editProject(snapshot, 'Debug', { kind: 'moveFile', group: 0, file: 0, targetGroup: 1 })
    ]) {
        await assert.rejects(operation(), ProjectConflict);
    }
});
