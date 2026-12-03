const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const group = (name, files = [], extra = '') => `<Group><GroupName>${name}</GroupName>${extra}<Files>${
    files.map(file => `<File><FileName>${path.basename(file)}</FileName><FileType>1</FileType><FilePath>${file}</FilePath></File>`).join('')
}</Files></Group>`;
const target = (name, groups) => `<Target><TargetName>${name}</TargetName><TargetOption><TargetArmAds/></TargetOption><Groups>${groups}</Groups></Target>`;

function fixture(t, groups = '', other = '', extra = '') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-source-management-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'board.uvprojx');
    fs.writeFileSync(project, `<Project><Targets>${target('Debug', groups)}${other}</Targets>${extra}</Project>`);
    return { root, project };
}

function write(root, file, contents = '') {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, contents);
    return destination;
}

test('recursive import registers supported files by physical folder and preserves empty folders', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { scanSourceDirectory, planSourceDirectoryImport } = require('../out/src/sourceFileCreation');
    const { sourceTree } = require('../out/src/sourceTree');
    const { root, project } = fixture(t, group('Core/Src', ['elsewhere.c']));
    const directory = path.join(root, 'Core');
    write(root, 'Core/Src/main.c');
    write(root, 'Core/Inc/main.hpp');
    write(root, 'Core/Lib/startup.a51');
    write(root, 'Core/Lib/driver.lib');
    write(root, 'Core/Lib/driver.obj');
    write(root, 'Core/readme.txt');
    write(root, 'Core/Objects/generated.c');
    write(root, 'Core/.vscode/settings.json');
    fs.mkdirSync(path.join(directory, 'Empty', 'Nested'), { recursive: true });

    const scan = await scanSourceDirectory(directory);
    assert.deepEqual(scan.files.map(file => path.relative(directory, file)).sort(), [
        'Inc/main.hpp', 'Lib/driver.lib', 'Lib/driver.obj', 'Lib/startup.a51', 'Src/main.c'
    ].map(file => file.replaceAll('/', path.sep)).sort());
    assert(scan.directories.includes(path.join(directory, 'Empty', 'Nested')));
    assert(!scan.directories.includes(path.join(directory, 'Objects')));
    const snapshot = await readProjectSnapshot(project);
    const saved = await editProject(snapshot, 'Debug', planSourceDirectoryImport(project, snapshot.project.targets[0], scan));
    const imported = saved.project.targets[0].groups;
    assert.deepEqual(imported[0].files.map(file => file.path), [path.join(root, 'elsewhere.c')]);
    assert.equal(imported.find(entry => entry.files.some(file => file.name === 'main.c')).name, 'Core/Src (2)');
    assert(imported.some(entry => entry.directory === path.join(directory, 'Empty', 'Nested') && !entry.files.length));
    const branch = sourceTree(project, imported).root.folders.values().next().value;
    assert.equal(branch.directory, directory);
    assert.equal(await editProject(saved, 'Debug', planSourceDirectoryImport(project, saved.project.targets[0], scan)), saved,
        'importing a second time must not add groups, markers, or duplicate memberships');
    assert.equal(fs.readFileSync(path.join(directory, 'readme.txt'), 'utf8'), '');
});

test('recursive scans honor ignored ancestors and never follow directory links', async t => {
    const { scanSourceDirectory, scanSourceFolder } = require('../out/src/sourceFileCreation');
    const { root } = fixture(t);
    const directory = path.join(root, 'Sources');
    const retained = write(root, 'Sources/main.c');
    write(root, 'Sources/Generated/nested/generated.c');
    write(root, 'External/outside.c');
    const link = path.join(directory, 'Linked');
    try {
        fs.symlinkSync(path.join(root, 'External'), link, 'junction');
    } catch (error) {
        if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('Directory links require a privilege on this machine.');
        throw error;
    }
    const scan = await scanSourceDirectory(directory, [path.join(directory, 'Generated')]);
    assert.deepEqual(scan.files, [retained]);
    assert(scan.skipped.includes(link));
    await assert.rejects(scanSourceFolder(link), { key: 'invalidSourceFolder' });
    await assert.rejects(scanSourceFolder(path.join(link, 'nested')), { key: 'invalidSourceFolder' });
});

test('source reference lookup includes all targets, duplicate memberships, and RTE ownership', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { sourcePathReferences } = require('../out/src/sourceDeletion');
    const { project, root } = fixture(t, group('A', ['src/main.c']) + group('B', ['src/main.c']),
        target('Release', group('C', ['src/main.c'])),
        '<RTE><files><file><instance>src/generated.c</instance></file></files></RTE>');
    const snapshot = await readProjectSnapshot(project);
    const references = sourcePathReferences([snapshot.project], path.join(root, 'src'), 'folder');
    assert.deepEqual(references.filter(entry => entry.kind === 'source').map(entry => [entry.target, entry.groupName]), [
        ['Debug', 'A'], ['Debug', 'B'], ['Release', 'C']
    ]);
    assert.deepEqual(references.filter(entry => entry.kind === 'rte').map(entry => entry.target), ['Debug', 'Release']);
    assert.deepEqual(sourcePathReferences([snapshot.project], path.join(root, 'src-other'), 'folder'), []);
});

test('deletion removes every native reference but preserves foreign XML and physical files', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { planSourceDeletion } = require('../out/src/sourceDeletion');
    const { xmlSourceDirectory } = require('../out/src/keilXml');
    const foreign = '<VendorSetting mode="leave-alone"><Value>unchanged &amp; exact</Value></VendorSetting>';
    const { root, project } = fixture(t,
        group('A', ['src/main.c', 'keep.c'], foreign) + group('B', ['src/main.c'])
            + group('Empty', [], xmlSourceDirectory('src/empty') + foreign),
        target('Release', group('C', ['src/main.c', 'keep.c'])), '<ExternalBlock>preserved</ExternalBlock>');
    const file = write(root, 'src/main.c', 'int main(void) { return 0; }');
    fs.mkdirSync(path.join(root, 'src', 'empty'));
    const snapshot = await readProjectSnapshot(project);
    const plan = await planSourceDeletion(snapshot.project, path.join(root, 'src'), 'folder');
    assert.equal(plan.allowed, true);
    assert.deepEqual(plan.affectedTargets, ['Debug', 'Release']);
    assert.equal(plan.fileCount, 1);
    assert.equal(plan.directoryCount, 2);
    const saved = await editProject(snapshot, 'Debug', plan.edit);
    assert.deepEqual(saved.project.targets.map(entry => entry.groups.flatMap(item => item.files).map(item => item.path)),
        [[path.join(root, 'keep.c')], [path.join(root, 'keep.c')]]);
    assert.equal(saved.project.targets[0].groups[2].directory, undefined);
    assert.equal(saved.project.targets[0].groups.length, 3, 'native options and foreign children keep their groups');
    const xml = saved.projectBytes.toString('utf8');
    assert.equal(xml.split(foreign).length - 1, 2);
    assert(xml.includes('<ExternalBlock>preserved</ExternalBlock>'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'int main(void) { return 0; }');
});

test('all-target removal handles repeated Files blocks without touching path-like foreign XML', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { root, project } = fixture(t,
        '<Group><GroupName>A</GroupName><Files><File><FilePath>main.c</FilePath></File></Files>' +
        '<Files><File><FilePath>main.c</FilePath></File></Files><Foreign><FilePath>main.c</FilePath></Foreign></Group>',
        target('Release', group('C', ['main.c'])));
    const saved = await editProject(await readProjectSnapshot(project), 'Debug', {
        kind: 'removeSourcePaths', paths: [path.join(root, 'main.c')], directories: []
    });
    assert(saved.project.targets.every(entry => entry.groups.every(item => item.files.length === 0)));
    assert(saved.projectBytes.toString('utf8').includes('<Foreign><FilePath>main.c</FilePath></Foreign>'));
});

test('deletion protects project roots, external files, nested metadata, and workspace roots', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { planSourceDeletion } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t);
    const snapshot = await readProjectSnapshot(project);
    const options = write(root, 'src/other.uvoptx', '<ProjectOpt/>');
    const workspace = write(root, 'src/team.code-workspace', '{}');
    const source = write(root, 'src/main.c');
    for (const [entry, kind, reason, settings] of [
        [root, 'folder', 'projectRoot'],
        [project, 'file', 'projectMetadata'],
        [path.dirname(root), 'folder', 'outsideProject'],
        [path.dirname(source), 'folder', 'projectMetadata'],
        [source, 'file', 'projectMetadata', { protectedPaths: [source] }],
        [path.dirname(source), 'folder', 'workspaceRoot', { workspaceRoots: [path.dirname(source)] }]
    ]) {
        const plan = await planSourceDeletion(snapshot.project, entry, kind, settings);
        assert.equal(plan.allowed, false);
        assert(plan.blockers.some(blocker => blocker.reason === reason), `${entry} should be protected as ${reason}`);
    }
    assert(fs.existsSync(options));
    assert(fs.existsSync(workspace));
});

test('deletion refuses RTE files and files referenced by another loaded project', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { planSourceDeletion } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t, group('A', ['src/main.c']), '',
        '<RTE><files><file><instance>RTE/generated.c</instance></file></files></RTE>');
    const file = write(root, 'src/main.c');
    const generated = write(root, 'RTE/generated.c');
    const snapshot = await readProjectSnapshot(project);
    const other = { ...snapshot.project, path: path.join(root, 'other.uvprojx') };
    const shared = await planSourceDeletion(snapshot.project, file, 'file', { projects: [other] });
    assert.equal(shared.allowed, false);
    assert(shared.blockers.some(entry => entry.reason === 'sharedReference' && entry.project === other.path));
    const rte = await planSourceDeletion(snapshot.project, generated, 'file');
    assert.equal(rte.allowed, false);
    assert(rte.blockers.some(entry => entry.reason === 'rte'));
    const directory = await planSourceDeletion(snapshot.project, path.join(root, 'RTE'), 'folder');
    assert.equal(directory.allowed, false);
    assert(directory.blockers.some(entry => entry.reason === 'rte'));
});

test('shared include-only and linker-file references protect another project from source deletion', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { sourcePathReferences, planSourceDeletion } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t);
    write(root, 'headers/only.h');
    const script = write(root, 'scripts/memory.sct');
    const other = await parseKeilProject(path.join(root, 'other.uvprojx'),
        '<Project><Targets><Target><TargetName>Other</TargetName><TargetOption><TargetArmAds>' +
        '<Cads><VariousControls><IncludePath>headers;$(PACK)\\generated</IncludePath></VariousControls></Cads>' +
        '<LDads><ScatterFile>scripts\\memory.sct</ScatterFile></LDads></TargetArmAds></TargetOption></Target></Targets></Project>');
    const snapshot = await readProjectSnapshot(project);
    const references = sourcePathReferences([other], path.join(root, 'headers'), 'folder');
    assert.equal(references.length, 1);
    assert.equal(references[0].kind, 'setting');
    assert.equal(references[0].field, 'includePath');
    for (const [source, kind] of [[path.join(root, 'headers'), 'folder'], [script, 'file']]) {
        const plan = await planSourceDeletion(snapshot.project, source, kind, { projects: [other] });
        assert.equal(plan.allowed, false);
        assert(plan.blockers.some(entry => entry.reason === 'sharedReference' && entry.project === other.path));
    }
});

test('shared group and file assembler include paths protect ARM and legacy projects', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { planSourceDeletion, sourcePathReferences } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t);
    write(root, 'groupHeaders/only.inc');
    write(root, 'fileHeaders/only.inc');
    const snapshot = await readProjectSnapshot(project);
    for (const [architecture, wrapper, assembler] of [
        ['TargetArmAds', 'ArmAds', 'Aads'], ['Target51', '51', 'Ax51'], ['Target251', '51', 'Ax51']
    ]) {
        const other = await parseKeilProject(path.join(root, `${architecture}.uvprojx`),
            `<Project><Targets><Target><TargetName>Other</TargetName><TargetOption><${architecture}/></TargetOption><Groups>` +
            `<Group><GroupName>Assembly</GroupName><GroupOption><Group${wrapper}><${assembler}>` +
            '<VariousControls><IncludePath>groupHeaders</IncludePath></VariousControls>' +
            `</${assembler}></Group${wrapper}></GroupOption><Files><File><FilePath>unrelated.s</FilePath><FileOption>` +
            `<File${wrapper}><${assembler}><VariousControls><IncludePath>fileHeaders</IncludePath></VariousControls>` +
            `</${assembler}></File${wrapper}></FileOption></File></Files></Group></Groups></Target></Targets></Project>`);
        for (const directory of ['groupHeaders', 'fileHeaders']) {
            const source = path.join(root, directory);
            const references = sourcePathReferences([other], source, 'folder');
            assert.equal(references.length, 1);
            assert.equal(references[0].field, 'assemblerIncludePath');
            const plan = await planSourceDeletion(snapshot.project, source, 'folder', { projects: [other] });
            assert.equal(plan.allowed, false);
            assert(plan.blockers.some(entry => entry.reason === 'sharedReference'));
        }
    }
});

test('shared sources and include paths reached through a junction block deletion of their real directory', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { planSourceDeletion } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t);
    write(root, 'shared/main.c');
    const alias = path.join(root, 'alias');
    try {
        fs.symlinkSync(path.join(root, 'shared'), alias, 'junction');
    } catch (error) {
        if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('Directory links require a privilege on this machine.');
        throw error;
    }
    const other = await parseKeilProject(path.join(root, 'other.uvprojx'),
        '<Project><Targets><Target><TargetName>Other</TargetName><TargetOption><TargetArmAds>' +
        '<Cads><VariousControls><IncludePath>alias</IncludePath></VariousControls></Cads></TargetArmAds></TargetOption>' +
        `<Groups>${group('Source', ['alias/main.c'])}</Groups></Target></Targets></Project>`);
    const snapshot = await readProjectSnapshot(project);
    const plan = await planSourceDeletion(snapshot.project, path.join(root, 'shared'), 'folder', { projects: [other] });
    assert.equal(plan.allowed, false);
    assert(plan.blockers.some(entry => entry.reason === 'sharedReference' && entry.project === other.path));
    assert.deepEqual(plan.references.filter(entry => entry.project === other.path).map(entry => entry.kind).sort(), ['setting', 'source']);
});

test('folder scanning and deletion planning stop at their entry limit without modifying files', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { scanSourceDirectory, SourceScanLimitError } = require('../out/src/sourceFileCreation');
    const { planSourceDeletion } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t);
    const source = write(root, 'src/main.c', 'retained');
    write(root, 'src/other.c');
    const directory = path.dirname(source);
    await assert.rejects(scanSourceDirectory(directory, [], [], { maxEntries: 2 }), SourceScanLimitError);
    const snapshot = await readProjectSnapshot(project);
    const plan = await planSourceDeletion(snapshot.project, directory, 'folder', { maxEntries: 2 });
    assert.equal(plan.allowed, false);
    assert(plan.blockers.some(entry => entry.reason === 'scanLimit'));
    assert.equal(fs.readFileSync(source, 'utf8'), 'retained');
});

test('deletion fingerprints are stable and detect a same-size source change', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { planSourceDeletion } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t);
    const source = write(root, 'src/main.c', 'old');
    const directory = path.dirname(source);
    const snapshot = await readProjectSnapshot(project);
    const original = await planSourceDeletion(snapshot.project, directory, 'folder');
    const unchanged = await planSourceDeletion(snapshot.project, directory, 'folder');
    assert.equal(original.allowed, true);
    assert.equal(original.stamp, unchanged.stamp);
    assert.match(original.stamp, /^[a-f0-9]{64}$/);
    fs.writeFileSync(source, 'new');
    fs.utimesSync(source, new Date(), new Date(Date.now() + 2000));
    const changed = await planSourceDeletion(snapshot.project, directory, 'folder');
    assert.equal(changed.allowed, true);
    assert.equal(original.fileCount, changed.fileCount);
    assert.notEqual(original.stamp, changed.stamp);
});

test('deletion rejects symlink ancestors and descendants without traversing them', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { planSourceDeletion } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t);
    write(root, 'real/main.c');
    const link = path.join(root, 'src', 'linked');
    fs.mkdirSync(path.dirname(link));
    try {
        fs.symlinkSync(path.join(root, 'real'), link, 'junction');
    } catch (error) {
        if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('Directory links require a privilege on this machine.');
        throw error;
    }
    const snapshot = await readProjectSnapshot(project);
    for (const [entry, kind] of [[link, 'folder'], [path.join(link, 'main.c'), 'file'], [path.dirname(link), 'folder']]) {
        const plan = await planSourceDeletion(snapshot.project, entry, kind);
        assert.equal(plan.allowed, false);
        assert(plan.blockers.some(blocker => blocker.reason === 'symbolicLink'));
    }
});

test('physical rename planning preserves all source memberships and folder markers', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { planSourceRename } = require('../out/src/sourceDeletion');
    const { xmlSourceDirectory } = require('../out/src/keilXml');
    const options = '<FileOption><Unknown>preserved</Unknown></FileOption>';
    const { root, project } = fixture(t,
        group('A', ['src/main.c'], '<Unknown>group-preserved</Unknown>') + group('Empty', [], xmlSourceDirectory('src/empty')),
        target('Release', group('B', ['src/main.c'])));
    const file = write(root, 'src/main.c');
    fs.mkdirSync(path.join(root, 'src', 'empty'));
    fs.writeFileSync(project, fs.readFileSync(project, 'utf8').replaceAll('</File>', `${options}</File>`));
    const snapshot = await readProjectSnapshot(project);
    const destination = path.join(root, 'renamed');
    const plan = await planSourceRename(snapshot.project, path.join(root, 'src'), destination, 'folder');
    assert.equal(plan.allowed, true);
    const saved = await editProject(snapshot, 'Debug', plan.edit);
    assert.deepEqual(saved.project.targets.map(entry => entry.groups[0].files[0].path), [
        path.join(destination, 'main.c'), path.join(destination, 'main.c')
    ]);
    assert.equal(saved.project.targets[0].groups[1].directory, path.join(destination, 'empty'));
    assert.equal(saved.projectBytes.toString('utf8').split(options).length - 1, 2);
    assert(fs.existsSync(file), 'metadata edits do not perform filesystem renames');
    assert.equal(fs.existsSync(destination), false);
});

test('rename refuses existing destinations, unsafe names, and RTE destinations', async t => {
    const { readProjectSnapshot } = require('../out/src/projectFiles');
    const { planSourceRename } = require('../out/src/sourceDeletion');
    const { root, project } = fixture(t, group('A', ['src/main.c']));
    const source = write(root, 'src/main.c');
    const collision = write(root, 'src/exists.c');
    fs.mkdirSync(path.join(root, 'RTE'));
    const snapshot = await readProjectSnapshot(project);
    for (const [destination, reason] of [
        [collision, 'destinationExists'],
        [path.join(root, 'src', 'CON.c'), 'invalidPath'],
        [path.join(root, 'RTE', 'renamed.c'), 'rte'],
        [path.join(root, 'src', 'renamed.uvprojx'), 'projectMetadata']
    ]) {
        const plan = await planSourceRename(snapshot.project, source, destination, 'file');
        assert.equal(plan.allowed, false);
        assert(plan.blockers.some(entry => entry.reason === reason), `${destination} should be refused as ${reason}`);
    }
});

test('file renames update the native filename and type without changing unrelated sources', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const { root, project } = fixture(t, group('A', ['main.c', 'other.c']), target('Release', group('B', ['main.c'])));
    const saved = await editProject(await readProjectSnapshot(project), 'Debug', {
        kind: 'renameSourcePath', from: path.join(root, 'main.c'), to: path.join(root, 'renamed.cpp'), directory: false
    });
    assert.deepEqual(saved.project.targets.map(entry => entry.groups[0].files[0].name), ['renamed.cpp', 'renamed.cpp']);
    assert.equal(saved.project.targets[0].groups[0].files[1].name, 'other.c');
    assert.equal((saved.projectBytes.toString('utf8').match(/<FileType>8<\/FileType>/g) || []).length, 2);
});

test('folder renames update structured include and linker paths while retaining opaque options', async t => {
    const { readProjectSnapshot, editProject } = require('../out/src/projectFiles');
    const controls = '<VariousControls><IncludePath>.\\src\\include;other; &quot;.\\src\\space dir&quot; ;$(PACK)\\src</IncludePath>' +
        '<MiscControls>-DKEEP=src -I src/opaque</MiscControls></VariousControls>';
    const { root, project } = fixture(t, group('A', ['src/main.c'],
        `<GroupOption><GroupArmAds><Cads>${controls}</Cads></GroupArmAds></GroupOption>`));
    const xml = fs.readFileSync(project, 'utf8').replace('<TargetArmAds/>',
        `<TargetCommonOption><IncludePath>src\\include;src-other</IncludePath></TargetCommonOption>` +
        `<TargetArmAds><Cads>${controls}</Cads><Aads>${controls}</Aads>` +
        '<LDads><ScatterFile>.\\src\\board.sct</ScatterFile><IncludeLibsPath>src\\lib;vendor\\lib</IncludeLibsPath>' +
        '<Misc>src/opaque-linker-option</Misc></LDads></TargetArmAds>');
    fs.writeFileSync(project, xml);
    const saved = await editProject(await readProjectSnapshot(project), 'Debug', {
        kind: 'renameSourcePath', from: path.join(root, 'src'), to: path.join(root, 'renamed'), directory: true
    });
    const result = saved.projectBytes.toString('utf8');
    assert(result.includes('<IncludePath>renamed\\include;src-other</IncludePath>'));
    const expected = '.\\renamed\\include;other; ".\\renamed\\space dir" ;$(PACK)\\src';
    assert.equal(saved.project.targets[0].controls.includePath, expected);
    assert.equal(saved.project.targets[0].groups[0].controls.includePath, expected);
    assert.equal(saved.project.targets[0].native.paths.find(entry => entry.id === 'assemblerIncludePath').value, expected);
    assert(result.includes('<ScatterFile>.\\renamed\\board.sct</ScatterFile>'));
    assert(result.includes('<IncludeLibsPath>renamed\\lib;vendor\\lib</IncludeLibsPath>'));
    assert(result.includes('<Misc>src/opaque-linker-option</Misc>'));
    assert.equal((result.match(/<MiscControls>-DKEEP=src -I src\/opaque<\/MiscControls>/g) || []).length, 3);
});

test('guarded metadata restoration restores only the operation that still owns the current snapshot', async t => {
    const { readProjectSnapshot, editProject, restoreProjectSnapshot, ProjectConflict } = require('../out/src/projectFiles');
    const { root, project } = fixture(t, group('A', ['main.c']));
    const original = await readProjectSnapshot(project);
    const current = await editProject(original, 'Debug', {
        kind: 'removeSourcePaths', paths: [path.join(root, 'main.c')], directories: []
    });
    const restored = await restoreProjectSnapshot(current, original);
    assert(restored.projectBytes.equals(original.projectBytes));
    assert(fs.readFileSync(project).equals(original.projectBytes));
    const changed = await editProject(restored, 'Debug', { kind: 'renameGroup', group: 0, name: 'External change' });
    await assert.rejects(restoreProjectSnapshot(restored, current), ProjectConflict);
    assert(fs.readFileSync(project).equals(changed.projectBytes));
});
