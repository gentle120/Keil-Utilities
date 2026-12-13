const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { prepareImport, pruneImportsForRemovedFolders, shouldOfferWorkspaceSwitch } = require('../out/src/importPreview');

const fileInput = fsPath => ({ scheme: 'file', fsPath });
const compilerElement = { ARM: 'TargetArmAds', C51: 'Target51', C251: 'Target251' };
const projectXml = (...targets) => `<Project><Targets>${targets.map(([name, product]) =>
    `<Target><TargetName>${name}</TargetName><TargetOption><${compilerElement[product]}/></TargetOption></Target>`
).join('')}</Targets></Project>`;
const workspaceXml = (...entries) => `<ProjectWorkspace>${entries.map(([name, active]) =>
    `<project><PathAndName>${name}</PathAndName>${active ? '<NodeIsActive>1</NodeIsActive>' : ''}</project>`
).join('')}</ProjectWorkspace>`;
const activeOptions = name => `<ProjectOpt><Target><TargetName>${name}</TargetName><TargetOption><OPTFL>` +
    '<IsCurrentTarget>1</IsCurrentTarget></OPTFL></TargetOption></Target></ProjectOpt>';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-import-preview-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const at = name => path.join(root, name);
    const write = (name, text) => {
        const file = at(name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        return file;
    };
    return { at, write };
}

const preparedPaths = ({ files }) => [...files.values()].map(({ project }) => project.path);
const memberFacts = ({ inputs: [source] }) => source.members.map(({ path, reason, products, eligibleTargets }) =>
    ({ path, reason, products, eligibleTargets }));

test('overlapping selections share a project snapshot but keep distinct workspace membership', async t => {
    const { write } = fixture(t);
    const board = write('Board.uvprojx', projectXml(['Debug', 'ARM']));
    const workspace = write('Board.uvmpw', workspaceXml(['Board.uvprojx']));
    const files = require('../out/src/projectFiles');
    const read = files.readProjectSnapshot;
    const reads = [];
    t.mock.method(files, 'readProjectSnapshot', (...args) => { reads.push(args[0]); return read(...args); });
    const selection = [board, workspace, board].map(fileInput);
    const first = await prepareImport(selection);
    assert.deepEqual(reads, [board]);
    assert.deepEqual(first.added, [board, workspace]);
    assert.equal(first.workspaces[0].members[0].path, board);
    write('Board.uvprojx', projectXml(['Release', 'ARM']));
    assert.notEqual((await prepareImport(selection)).signature, first.signature);
    assert.equal(reads.length, 2, 'a new review must re-read the project');
});

test('prepares only eligible members and reports distinct reasons in a mixed native workspace', async t => {
    const { at, write } = fixture(t);
    const board = write('firmware/Board.uvprojx', projectXml(['Legacy', 'C251'], ['Debug', 'ARM']));
    const other = write('Other.uvproj', projectXml(['Small', 'C51']));
    const broken = write('Broken.uvprojx', '<Project><Targets></Project>');
    const xml = workspaceXml(['firmware\\Board.uvprojx'], ['Other.uvproj', true], ['Missing.uvprojx'], ['Broken.uvprojx']);
    const workspace = write('Mixed.uvmpw', xml);

    const prepared = await prepareImport([fileInput(workspace)], 'ARM');

    assert.equal(prepared.inputs[0].path, workspace);
    assert.equal(prepared.inputs[0].kind, 'workspace');
    assert.equal(prepared.hasSkips, true);
    assert.equal(prepared.skippedArchitecture, true);
    assert.equal(prepared.preferred, board, 'an architecture-mismatched native active member is not preferred');
    assert.deepEqual(prepared.added, [{ path: workspace, products: ['ARM'] }]);
    assert.deepEqual(preparedPaths(prepared), [board]);
    assert.deepEqual(memberFacts(prepared), [
        { path: board, reason: undefined, products: ['C251', 'ARM'], eligibleTargets: [{ name: 'Debug', product: 'ARM' }] },
        { path: other, reason: 'architecture-mismatch', products: ['C51'], eligibleTargets: [] },
        { path: at('Missing.uvprojx'), reason: 'missing', products: [], eligibleTargets: [] },
        { path: broken, reason: 'invalid-project', products: [], eligibleTargets: [] }
    ]);
    assert.equal(fs.readFileSync(workspace, 'utf8'), xml);
    assert.equal(fs.existsSync(at('firmware/Board.uvoptx')), false);
});

test('keeps the native active member of the first successful source without prompting for clean imports', async t => {
    const { write } = fixture(t);
    const first = write('First.uvprojx', projectXml(['First', 'ARM']));
    const active = write('Active.uvprojx', projectXml(['Release', 'ARM']));
    const standalone = write('Third.UVPROJ', projectXml(['Separate', 'ARM']));
    const workspace = write('Clean.uvmpw', workspaceXml(
        ['First.uvprojx'], ['Active.uvprojx'], ['.\\Active.uvprojx', true]
    ));

    const prepared = await prepareImport([fileInput(workspace), fileInput(standalone)], 'ARM');

    assert.equal(prepared.hasSkips, false);
    assert.equal(prepared.skippedArchitecture, false);
    assert.equal(prepared.preferred, active);
    assert.deepEqual(prepared.added, [{ path: workspace, products: ['ARM'] }, standalone]);
    assert.deepEqual(preparedPaths(prepared), [first, active, standalone]);
    assert.deepEqual(prepared.inputs[0].members.map(member => member.path), [first, active]);
    assert.deepEqual(prepared.inputs[1].members[0].eligibleTargets, [{ name: 'Separate', product: 'ARM' }]);
});

test('identifies malformed project companion files, not their valid projects, as the source of failure', async t => {
    const { write } = fixture(t);
    const modern = write('Modern.uvprojx', projectXml(['Debug', 'ARM']));
    const classic = write('Classic.uvproj', projectXml(['Small', 'C51']));
    const modernOptions = write('Modern.uvoptx', '<ProjectOpt><Target></ProjectOpt>');
    const classicOptions = write('Classic.uvopt', '<WrongRoot/>');

    const prepared = await prepareImport([fileInput(modern), fileInput(classic)]);

    assert.equal(prepared.preferred, undefined);
    assert.equal(prepared.hasSkips, true);
    assert.equal(prepared.skippedArchitecture, false);
    assert.deepEqual(prepared.added, []);
    assert.deepEqual(prepared.inputs.flatMap(input => input.members.map(({ path, reason, errorPath }) =>
        [path, reason, errorPath])), [
        [modern, 'invalid-options', modernOptions],
        [classic, 'invalid-options', classicOptions]
    ]);
});

test('accounts for unhandled inputs and invalid native workspace entries', async t => {
    const { at, write } = fixture(t);
    const malformed = write('Malformed.uvmpw', '<ProjectWorkspace>');
    const empty = write('Empty.uvmpw', '<ProjectWorkspace/>');
    const unsupported = write('Unsupported.uvmpw', workspaceXml(['notes.txt'], ['']));
    const prepared = await prepareImport([
        { scheme: 'untitled', fsPath: at('NeverRead.uvprojx') }, fileInput(at('notes.txt')),
        fileInput(malformed), fileInput(empty), fileInput(unsupported)
    ]);

    assert.equal(prepared.hasSkips, true);
    assert.deepEqual(preparedPaths(prepared), []);
    assert.deepEqual(prepared.inputs.map(({ reason }) => reason), [
        'non-file', 'unsupported-extension', 'invalid-workspace', 'empty-workspace', undefined
    ]);
    assert.deepEqual(prepared.inputs[4].members.map(({ path, reason }) => [path, reason]), [
        [at('notes.txt'), 'unsupported-extension'],
        [unsupported, 'missing-member-path']
    ]);
});

test('keeps approval stable across unchanged reads and invalidates it when a member becomes eligible', async t => {
    const { write } = fixture(t);
    write('Board.uvprojx', projectXml(['Debug', 'ARM']));
    const workspace = write('Mixed.uvmpw', workspaceXml(['Board.uvprojx'], ['Appearing.uvprojx', true]));
    const prepare = () => prepareImport([fileInput(workspace)], 'ARM');

    const before = await prepare();
    assert.equal((await prepare()).signature, before.signature);
    assert.equal(before.hasSkips, true);
    const appearing = write('Appearing.uvprojx', projectXml(['Release', 'ARM']));
    const updated = await prepare();

    assert.notEqual(updated.signature, before.signature);
    assert.equal(updated.hasSkips, false);
    assert.equal(updated.preferred, appearing);
});

test('invalidates approval when an eligible snapshot changes even when the same targets are displayed', async t => {
    const { write } = fixture(t);
    write('Board.uvprojx', projectXml(['Debug', 'ARM'], ['Release', 'ARM']));
    write('Board.uvoptx', activeOptions('Debug'));
    const workspace = write('Mixed.uvmpw', workspaceXml(['Board.uvprojx'], ['Missing.uvprojx']));
    const prepare = () => prepareImport([fileInput(workspace)]);

    const before = await prepare();
    assert.deepEqual(before.added, [workspace], 'an unfiltered workspace keeps the original source import');
    assert.equal([...before.files.values()][0].activeTarget, 'Debug');
    write('Board.uvoptx', activeOptions('Release'));
    const optionsChanged = await prepare();
    assert.deepEqual(memberFacts(optionsChanged), memberFacts(before));
    assert.equal([...optionsChanged.files.values()][0].activeTarget, 'Release');
    assert.notEqual(optionsChanged.signature, before.signature);

    write('Board.uvprojx', projectXml(['Debug', 'ARM'], ['Release', 'ARM']).replace(
        '<TargetArmAds/>', '<TargetCommonOption><Device>Other Device</Device></TargetCommonOption><TargetArmAds/>'
    ));
    const projectChanged = await prepare();
    assert.deepEqual(memberFacts(projectChanged), memberFacts(optionsChanged));
    assert.notEqual(projectChanged.signature, optionsChanged.signature);
});

test('only offers a workspace switch when no project is already available', () => {
    assert.equal(shouldOfferWorkspaceSwitch(false), true);
    assert.equal(shouldOfferWorkspaceSwitch(true), false);
});

test('pruning removed workspace folders drops imports below them', () => {
    const root = path.resolve('workspace');
    const app = path.join(root, 'app', 'App.uvprojx');
    const bundle = { path: path.join(root, 'bundle', 'Bundle.uvmpw'), products: ['ARM'] };
    const outside = path.resolve('outside', 'Keep.uvprojx');

    assert.deepEqual(pruneImportsForRemovedFolders([app, bundle, outside], [path.join(root, 'app')]),
        [bundle, outside]);
    assert.deepEqual(pruneImportsForRemovedFolders([app, bundle, outside], [root]), [outside]);
});

test('returns a stable empty result with no preferred project when no inputs are supplied', async () => {
    const empty = await prepareImport([], 'C251');
    assert.deepEqual(empty.inputs, []);
    assert.deepEqual(empty.added, []);
    assert.deepEqual(preparedPaths(empty), []);
    assert.equal(empty.preferred, undefined);
    assert.equal(empty.hasSkips, false);
    assert(empty.signature);
    assert.equal((await prepareImport([], 'C251')).signature, empty.signature);
});
