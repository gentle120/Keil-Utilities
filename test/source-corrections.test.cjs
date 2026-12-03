const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const group = (name, files = [], options = '') => `<Group><GroupName>${name}</GroupName>${options}<Files>${
    files.map(file => `<File><FilePath>${file}</FilePath></File>`).join('')}</Files></Group>`;
const excluded = '<GroupOption><CommonProperty><IncludeInBuild>0</IncludeInBuild></CommonProperty></GroupOption>';

function fixture(t, groups, common = '', extra = '') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-source-corrections-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'board.uvprojx');
    fs.writeFileSync(project, `<Project><Targets><Target><TargetName>Debug</TargetName><TargetOption>
        <TargetCommonOption>${common}</TargetCommonOption><TargetArmAds/></TargetOption><Groups>${groups}
        </Groups></Target></Targets>${extra}</Project>`);
    return { root, project };
}

function physicalFolders(branch) {
    return [...branch.folders.values()].flatMap(folder => [folder, ...physicalFolders(folder)]);
}

test('renders the physical directory once and keeps all conflicting native memberships', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { createSourceGroupDirectory } = require('../out/src/sourceFileCreation');
    const { sourceTree } = require('../out/src/sourceTree');
    const { root, project } = fixture(t, group('Application', ['Core/Src/main.c', 'base.c'])
        + group('Alternate', ['Core/Src/main.c'], excluded));
    const parent = path.join(root, 'Core', 'Src');
    fs.mkdirSync(parent, { recursive: true });
    await createSourceGroupDirectory(await readProjectSnapshot(project), 'Debug', 'Child', { parent });

    const snapshot = await readProjectSnapshot(project);
    const target = snapshot.project.targets[0];
    const tree = await sourceTree(project, target.groups);
    const folders = physicalFolders(tree.root);
    assert.deepEqual(folders.map(entry => entry.directory), [
        path.join(root, 'Core'), parent, path.join(parent, 'Child')
    ]);
    assert.deepEqual(tree.root.files, [{ group: 0, file: 1, memberships: [{ group: 0, file: 1 }] }]);
    assert.deepEqual(folders.find(entry => entry.directory === parent).files, [
        { group: 0, file: 0, memberships: [{ group: 0, file: 0 }, { group: 1, file: 0 }] }
    ]);
    assert.deepEqual(tree.groups.map(entry => entry.group), [0, 1, 2]);
    assert.equal(target.groups[1].excluded, true);
    assert.equal(target.groups[2].directory, path.join(parent, 'Child'));
    const enabled = await editProject(snapshot, 'Debug', { kind: 'includeGroup', group: 1, included: true });
    assert.deepEqual(enabled.project.targets[0].groups[0], target.groups[0]);
    assert.equal(enabled.project.targets[0].groups[1].excluded, undefined);
    const removed = await editProject(enabled, 'Debug', { kind: 'removeGroup', group: 2 });
    assert.deepEqual(removed.project.targets[0].groups, enabled.project.targets[0].groups.slice(0, 2));
    assert(fs.statSync(path.join(parent, 'Child')).isDirectory());
});

test('resolves source group choices from actual destinations and does not reuse matching names', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { createSourceGroupDirectory, sourceGroupChoices, sourceFilesEdit } = require('../out/src/sourceFileCreation');
    const { root, project } = fixture(t, group('Core\\Src', ['Other/other.c'])
        + group('Application', ['Core/Src/main.c'])
        + group('Disabled', ['Core/Src/old.c'], excluded)
        + group('Preview'));
    const directory = path.join(root, 'Core', 'Src');
    const other = path.join(root, 'Other');
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(other);
    const snapshot = await readProjectSnapshot(project);
    const target = snapshot.project.targets[0];
    assert.deepEqual(sourceGroupChoices(project, target.groups, directory), {
        groups: [1, 2], name: 'Core/Src (2)', defaultGroup: undefined
    });
    assert.equal(sourceGroupChoices(project, target.groups, other).defaultGroup, 0);
    assert.deepEqual(sourceGroupChoices(project, target.groups, path.join(root, 'Preview')), {
        groups: [], name: 'Preview (2)', defaultGroup: undefined
    });
    await createSourceGroupDirectory(snapshot, 'Debug', 'Preview');
    const reopened = await readProjectSnapshot(project);
    assert.equal(reopened.project.targets[0].groups[3].directory, undefined);
    assert.equal(reopened.project.targets[0].groups[4].directory, path.join(root, 'Preview'));
    assert.equal(sourceGroupChoices(project, reopened.project.targets[0].groups, path.join(root, 'Preview')).defaultGroup, 4);
    await assert.rejects(editProject(reopened, 'Debug', sourceFilesEdit('Core/Src', [path.join(directory, 'new.c')])));
    const renamed = await editProject(reopened, 'Debug', { kind: 'renameGroup', group: 4, name: 'Folder Registration' });
    assert.equal(renamed.project.targets[0].groups[4].directory, path.join(root, 'Preview'));
});

test('links a directory without supported files once and leaves its contents in place', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { sourceDirectoryEdit, scanSourceFolder, sourceFilesEdit } = require('../out/src/sourceFileCreation');
    const { sourceTree } = require('../out/src/sourceTree');
    const { root, project } = fixture(t, group('Notes'));
    const directory = path.join(root, 'Notes');
    const tracked = path.join(root, 'Already shown', 'Nested');
    fs.mkdirSync(directory);
    fs.mkdirSync(tracked, { recursive: true });
    const file = path.join(directory, 'readme.txt');
    const registered = path.join(tracked, 'notes.txt');
    fs.writeFileSync(file, 'notes\n');
    fs.writeFileSync(registered, 'registered\n');
    assert.deepEqual(await scanSourceFolder(directory), []);

    const initial = await editProject(await readProjectSnapshot(project), 'Debug', sourceFilesEdit(0, [registered]));
    const target = initial.project.targets[0];
    assert.equal(sourceDirectoryEdit(project, target, path.dirname(tracked)), undefined,
        'a directory already represented by a registered descendant does not need a new group');
    const saved = await editProject(initial, 'Debug', sourceDirectoryEdit(project, target, directory));
    const reopened = (await readProjectSnapshot(project)).project.targets[0];
    assert.deepEqual(reopened.groups[1], { name: 'Notes (2)', directory, files: [] });
    assert.equal(sourceDirectoryEdit(project, reopened, directory), undefined, 'the saved directory marker prevents a duplicate group');
    const projected = physicalFolders(sourceTree(project, reopened.groups).root).find(folder => folder.directory === directory);
    assert.deepEqual(projected?.files, [], 'the physical tree displays the empty linked folder');
    assert.deepEqual(fs.readdirSync(directory), ['readme.txt']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'notes\n');
    assert.deepEqual(saved.project.targets[0], reopened);
});

test('folder imports resolve group ownership from the checked files rather than unrelated descendants', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { sourceGroupChoices } = require('../out/src/sourceFileCreation');
    const { root, project } = fixture(t, group('Application', ['Core/Src/main.c'])
        + group('Tests', ['Core/Tests/old.c'], excluded));
    const { project: document } = await readProjectSnapshot(project);
    const directory = path.join(root, 'Core');
    const selected = [path.join(directory, 'Src', 'new.c')];
    assert.deepEqual(sourceGroupChoices(project, document.targets[0].groups, directory, selected), {
        groups: [0], name: 'Core', defaultGroup: 0
    });
    assert.deepEqual(sourceGroupChoices(project, document.targets[0].groups, directory, [
        path.join(directory, 'Tests', 'new.c')
    ]), { groups: [1], name: 'Core', defaultGroup: undefined });
});

test('does not register directly picked RTE files again in native groups', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const rte = '<RTE><files><file><instance>RTE/generated.c</instance></file></files></RTE>';
    const { root, project } = fixture(t, group('Application'), '', rte);
    const snapshot = await readProjectSnapshot(project);
    const generated = path.join(root, 'RTE', 'generated.c');
    const normal = path.join(root, 'normal.c');
    assert.equal(await editProject(snapshot, 'Debug', { kind: 'addFiles', group: 0, paths: [generated] }), snapshot);
    const saved = await editProject(snapshot, 'Debug', { kind: 'addFiles', group: 0, paths: [generated, normal, normal] });
    assert.deepEqual(saved.project.targets[0].groups[0].files.map(file => file.path), [normal]);
});

test('a missing registered file can be recreated only in its owning group', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { createGroupSourceFile } = require('../out/src/sourceFileCreation');
    const { root, project } = fixture(t, group('Owner', ['missing.c']) + group('Empty'));
    const snapshot = await readProjectSnapshot(project);
    const file = path.join(root, 'missing.c');
    await assert.rejects(createGroupSourceFile(snapshot, 'Debug', 1, file), { key: 'sourceFileAlreadyRegistered' });
    assert.equal(fs.existsSync(file), false, 'a different group cannot create the registered path');
    assert.equal(await createGroupSourceFile(snapshot, 'Debug', 0, file), snapshot);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
});

test('ignores real generated roots but scans through project and source ancestors', async t => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { scanSourceFolder, sourceScanExclusions } = require('../out/src/sourceFileCreation');
    const { root, project } = fixture(t, group('Application'), '<ListingPath> </ListingPath><OutputDirectory>..</OutputDirectory>');
    const generated = path.join(root, 'Generated');
    fs.mkdirSync(generated);
    fs.writeFileSync(path.join(generated, 'generated.c'), '');
    fs.writeFileSync(path.join(root, 'main.c'), '');
    const { project: document } = await readProjectSnapshot(project);
    const target = document.targets[0];
    assert.equal(target.listing, undefined);
    const missing = await parseKeilProject(project, fs.readFileSync(project, 'utf8').replace('<ListingPath> </ListingPath>', ''));
    assert.equal(missing.targets[0].listing, undefined);
    assert.deepEqual(sourceScanExclusions(project, target, path.dirname(root)), []);
    assert.deepEqual(await scanSourceFolder(root, [root, path.dirname(root), generated]), [path.join(root, 'main.c')]);
});
