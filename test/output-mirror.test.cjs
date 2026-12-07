const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const artifacts = require('../out/src/artifacts');
const { readFirmware } = artifacts;

const settings = {};
const vscode = {
    workspace: {
        getConfiguration: () => ({
            get: (key, fallback) => Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback
        })
    }
};

const originalLoad = Module._load;
let outputMirror;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    outputMirror = require('../out/src/outputMirror');
} finally {
    Module._load = originalLoad;
}

async function fixture(t, { owned = true } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-mirror-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const target = { name: 'Release Board' };
    const project = { path: path.join(root, 'demo.uvprojx'), targets: [target] };
    await fs.writeFile(project.path, '<Project/>');
    const directory = outputMirror.mirrorDirectory(project, target);
    if (owned) await fs.mkdir(directory, { recursive: true });
    return { root, project, target, directory };
}

async function legacyFixture(t) {
    const result = await fixture(t, { owned: false });
    const directory = path.join(result.root, 'out', 'Release_Board');
    const artifact = path.join(directory, 'demo.elf');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(artifact, 'previous build');
    return { ...result, artifact };
}

test('opens a legacy mirror artifact until a new build publishes an owned copy', async t => {
    const { root, project, target, directory, artifact } = await legacyFixture(t);
    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), true);

    const source = path.join(root, 'demo.elf');
    await fs.writeFile(source, 'new build');
    const result = await outputMirror.mirrorArtifacts(project, target, [source]);
    const current = path.join(directory, 'demo.elf');
    assert.deepEqual(result.copied, [current]);
    assert.equal(outputMirror.isOutputArtifact(project, target, current), true);
    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), false);
    assert.equal(await fs.readFile(artifact, 'utf8'), 'previous build');
});

test('keeps the legacy output available if the first owned mirror copy did not finish', async t => {
    const { project, target, directory, artifact } = await legacyFixture(t);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, '.pending.tmp'), 'incomplete copy');

    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), true);
});

test('does not assign a legacy mirror to one of multiple Keil projects in the same folder', async t => {
    const { root, project, target, artifact } = await legacyFixture(t);
    await fs.writeFile(path.join(root, 'unimported.uvproj'), '<Project/>');
    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), false);
});

test('does not assign a legacy mirror to one of multiple targets with the same legacy folder', async t => {
    const { project, target, artifact } = await legacyFixture(t);
    project.targets.push({ name: 'Release_Board' });
    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), false);
});

test('does not treat a linked folder as a legacy mirror', async t => {
    const { root, project, target, artifact } = await legacyFixture(t);
    const legacy = path.dirname(artifact);
    const native = path.join(root, 'Objects');
    await fs.rename(legacy, native);
    await fs.symlink(native, legacy, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), false);
});

test('accepts only regular files inside the active target output mirror', async t => {
    const { root, project, target, directory } = await fixture(t);
    const artifact = path.join(directory, 'demo.hex');
    const outside = path.join(root, 'demo.hex');
    await fs.writeFile(artifact, 'hex');
    await fs.writeFile(outside, 'hex');

    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), true);
    assert.equal(outputMirror.isOutputArtifact(project, target, outside), false);
    assert.equal(outputMirror.isOutputArtifact(project, target, path.join(directory, 'missing.hex')), false);
    assert.equal(outputMirror.isOutputArtifact(project, target, directory), false);
    assert.equal(outputMirror.isOutputArtifact(project, target, path.join(directory, '..', 'demo.hex')), false);
});

test('mirror failures are reported without failing the build', async t => {
    const { root, project, target } = await fixture(t);
    const known = path.join(root, 'known.hex');
    const missing = path.join(root, 'missing.hex');
    await fs.writeFile(known, 'hex');

    const result = await outputMirror.mirrorArtifacts(project, target, [known, missing]);
    assert.equal(result.copied.length, 1);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /missing\.hex/);
    await fs.stat(path.join(result.directory, 'known.hex'));
});

test('mirror can be disabled without touching the output directory', async t => {
    const { root, project, target, directory } = await fixture(t);
    const known = path.join(root, 'known.hex');
    await fs.writeFile(known, 'hex');
    settings.outputMirror = false;
    try {
        const result = await outputMirror.mirrorArtifacts(project, target, [known]);
        assert.deepEqual(result, { directory, copied: [], failures: [] });
        await assert.rejects(fs.stat(path.join(directory, 'known.hex')));
    } finally {
        delete settings.outputMirror;
    }
});

test('mirrors same-named targets in neighboring projects without mixing their copies', async t => {
    const { root, project, target } = await fixture(t);
    const otherProject = { path: path.join(root, 'other.uvprojx'), targets: [target] };
    const first = path.join(root, 'first', 'board.elf');
    const second = path.join(root, 'second', 'board.elf');
    await fs.mkdir(path.dirname(first));
    await fs.mkdir(path.dirname(second));
    await fs.writeFile(first, 'first board');
    await fs.writeFile(second, 'second board');

    const left = await outputMirror.mirrorArtifacts(project, target, [first]);
    const right = await outputMirror.mirrorArtifacts(otherProject, target, [second]);
    assert.equal(await fs.readFile(left.copied[0], 'utf8'), 'first board');
    assert.equal(await fs.readFile(right.copied[0], 'utf8'), 'second board');
    assert.equal(outputMirror.isOutputArtifact(project, target, right.copied[0]), false);
});

test('does not mirror into a junction to another target output directory', async t => {
    const { root, project, target, directory } = await fixture(t);
    const native = path.join(root, 'Objects');
    const file = path.join(native, 'demo.elf');
    const generated = path.join(root, 'demo.elf');
    await fs.mkdir(native);
    await fs.writeFile(file, 'other target before build');
    await fs.writeFile(generated, 'new generated ELF');
    await fs.rmdir(directory);
    await fs.symlink(native, directory, process.platform === 'win32' ? 'junction' : 'dir');

    const result = await outputMirror.mirrorArtifacts(project, target, [generated]);
    assert.deepEqual(result.copied, []);
    assert.equal(result.failures.length, 1);
    assert.equal(await fs.readFile(file, 'utf8'), 'other target before build');
});

test('selects only the owned ELF that matches the AXF contents', async t => {
    const { root, project, target, directory } = await fixture(t);
    const axf = path.join(root, 'demo.axf');
    const elf = path.join(directory, 'demo.elf');
    const sibling = path.join(root, 'demo.elf');
    Object.assign(target, { product: 'ARM', executable: axf });
    await fs.writeFile(axf, 'current image');
    const source = await readFirmware(axf);
    await fs.writeFile(sibling, 'current image');
    assert.equal(await outputMirror.readMirroredElf(project, target, source), undefined, 'a native sibling is not owned');
    await fs.writeFile(elf, 'older firmware');
    assert.equal(await outputMirror.readMirroredElf(project, target, source), undefined, 'newer timestamp is not proof');
    await fs.copyFile(axf, elf);
    assert.equal((await outputMirror.readMirroredElf(project, target, source))?.path, elf);
    await fs.writeFile(axf, 'replaced firmware');
    assert.equal(await outputMirror.readMirroredElf(project, target, source), undefined, 'an observed AXF must be unchanged');
});

test('does not read an identical ELF through a redirected mirror directory', async t => {
    const { root, project, target, directory } = await fixture(t);
    const axf = path.join(root, 'demo.axf');
    const native = path.join(root, 'Objects');
    Object.assign(target, { product: 'ARM', executable: axf });
    await fs.writeFile(axf, 'current image');
    await fs.mkdir(native);
    await fs.copyFile(axf, path.join(native, 'demo.elf'));
    await fs.rmdir(directory);
    await fs.symlink(native, directory, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(await outputMirror.readMirroredElf(project, target, await readFirmware(axf)), undefined);
});

test('retains only a matching owned ELF and AXF pair when the original output was removed', async t => {
    const { root, project, target, directory } = await fixture(t);
    const native = path.join(root, 'Objects', 'demo.axf');
    const axf = path.join(directory, 'demo.axf');
    const elf = path.join(directory, 'demo.elf');
    Object.assign(target, { product: 'ARM', executable: native });
    await fs.writeFile(elf, 'last build');
    assert.equal(await outputMirror.readRetainedMirrorElf(project, target), undefined, 'an unpaired ELF is not selected');
    await fs.writeFile(axf, 'other build');
    assert.equal(await outputMirror.readRetainedMirrorElf(project, target), undefined, 'different mirrored content is rejected');
    await fs.copyFile(elf, axf);
    assert.equal((await outputMirror.readRetainedMirrorElf(project, target))?.path, elf);
    await fs.mkdir(path.dirname(native));
    await fs.writeFile(native, '');
    assert.equal(await outputMirror.readRetainedMirrorElf(project, target), undefined, 'an existing incomplete native output is not missing');
    await fs.unlink(native);
    project.targets.push({ name: 'Other', executable: axf });
    assert.equal(await outputMirror.readRetainedMirrorElf(project, target), undefined, 'another target owns the candidate AXF');
});

test('publishes the verified AXF to the owned mirror without touching the native ELF', async t => {
    const { root, project, target, directory } = await fixture(t);
    const axf = path.join(root, 'demo.axf');
    const nativeElf = path.join(root, 'demo.elf');
    const elf = path.join(directory, 'demo.elf');
    Object.assign(target, { product: 'ARM', executable: axf });
    await fs.writeFile(axf, 'verified bytes');
    await fs.writeFile(nativeElf, 'another target');
    const source = await readFirmware(axf);

    const published = await outputMirror.mirrorArtifacts(project, target, [axf], source);
    assert.deepEqual(published.failures, []);
    assert(published.copied.includes(elf));
    assert.equal(await fs.readFile(elf, 'utf8'), 'verified bytes');
    assert.equal(await fs.readFile(nativeElf, 'utf8'), 'another target');

    await fs.writeFile(axf, 'changed since confirmation');
    const rejected = await outputMirror.mirrorArtifacts(project, target, [], source);
    assert(!rejected.copied.includes(elf));
    assert.equal(await fs.readFile(elf, 'utf8'), 'verified bytes');
});

test('does not publish an ELF over another target configured inside the mirror', async t => {
    const { root, project, target, directory } = await fixture(t);
    const axf = path.join(root, 'demo.axf');
    const elf = path.join(directory, 'demo.elf');
    Object.assign(target, { product: 'ARM', executable: axf });
    project.targets.push({ name: 'Native target', executable: elf });
    await fs.writeFile(axf, 'verified bytes');
    await fs.writeFile(elf, 'another target');
    const published = await outputMirror.mirrorArtifacts(project, target, [axf], await readFirmware(axf));
    assert(!published.copied.includes(elf));
    assert.equal(await fs.readFile(elf, 'utf8'), 'another target');
});

test('does not adopt another target configured executable even when it matches the AXF', async t => {
    const { root, project, target, directory } = await fixture(t);
    const axf = path.join(root, 'demo.axf');
    const elf = path.join(directory, 'demo.elf');
    Object.assign(target, { product: 'ARM', executable: axf });
    project.targets.push({ name: 'Native target', executable: elf });
    await fs.writeFile(axf, 'identical firmware');
    await fs.copyFile(axf, elf);

    assert.equal(await outputMirror.readMirroredElf(project, target, await readFirmware(axf)), undefined);
});

test('does not replace another target executable through a directory alias', async t => {
    const { root, project, target, directory } = await fixture(t);
    const alias = path.join(root, 'aliased-output');
    const source = path.join(root, 'demo.axf');
    const destination = path.join(directory, 'demo.axf');
    await fs.symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
    Object.assign(target, { product: 'ARM', executable: source });
    project.targets.push({ name: 'Other target', executable: path.join(alias, 'demo.axf') });
    await fs.writeFile(source, 'active target output');
    await fs.writeFile(destination, 'other target output');

    const result = await outputMirror.mirrorArtifacts(project, target, [source]);
    assert.deepEqual(result.copied, []);
    assert.match(result.failures[0], /configured target executable/);
    assert.equal(await fs.readFile(destination, 'utf8'), 'other target output');
});

test('publishes an ELF without replacing the confirmed AXF already inside its own mirror', async t => {
    const { project, target, directory } = await fixture(t);
    const axf = path.join(directory, 'demo.axf');
    const elf = path.join(directory, 'demo.elf');
    Object.assign(target, { product: 'ARM', executable: axf });
    await fs.writeFile(axf, 'confirmed linker output');
    const confirmed = await readFirmware(axf);

    const result = await outputMirror.mirrorArtifacts(project, target, [axf], confirmed);
    assert.deepEqual(result.copied, [elf]);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(await readFirmware(axf), confirmed);
    assert.equal(await fs.readFile(elf, 'utf8'), 'confirmed linker output');
});

test('rejects an AXF changed after its hash while waiting for mirror validation', async t => {
    const { root, project, target, directory } = await fixture(t);
    const axf = path.join(root, 'demo.axf');
    const elf = path.join(directory, 'demo.elf');
    Object.assign(target, { product: 'ARM', executable: axf });
    await fs.writeFile(axf, 'original bytes');
    await fs.copyFile(axf, elf);
    const fingerprintFirmware = artifacts.fingerprintFirmware;
    const { promise: sourceHashed, resolve: sourceFinished } = Promise.withResolvers();
    t.mock.method(artifacts, 'fingerprintFirmware', async file => {
        const digest = await fingerprintFirmware(file);
        if (file.path === axf) sourceFinished();
        else {
            await sourceHashed;
            await fs.writeFile(axf, 'changed during mirror validation');
        }
        return digest;
    });

    assert.equal(await outputMirror.readMirroredElf(project, target, await readFirmware(axf)), undefined);
});

test('colliding artifact names keep one deterministic copy and report the duplicate', async t => {
    const { root, project, target, directory } = await fixture(t);
    const executable = path.join(root, 'Objects', 'demo.axf');
    const listing = path.join(root, 'Listings', 'demo.map');
    const objects = path.join(root, 'Objects', 'demo.map');
    Object.assign(target, { product: 'ARM', executable });
    await fs.mkdir(path.dirname(listing), { recursive: true });
    await fs.mkdir(path.dirname(objects), { recursive: true });
    await fs.writeFile(listing, 'listing map');
    await fs.writeFile(objects, 'objects map');

    const result = await outputMirror.mirrorArtifacts(project, target, [listing, objects]);
    assert.deepEqual(result.copied, [path.join(directory, 'demo.map')]);
    assert.deepEqual(result.failures, []);
    assert.match(result.warnings?.join('\n') ?? '', /duplicate artifact/);
    assert.equal(await fs.readFile(path.join(directory, 'demo.map'), 'utf8'), 'objects map');
});

test('successful mirroring removes artifacts from a previous output name', async t => {
    const { root, project, target, directory } = await fixture(t);
    const oldArtifact = path.join(root, 'app.hex');
    const newArtifact = path.join(root, 'newapp.hex');
    await fs.writeFile(oldArtifact, 'old output');
    await fs.writeFile(newArtifact, 'new output');

    await outputMirror.mirrorArtifacts(project, target, [oldArtifact]);
    assert.equal(await fs.readFile(path.join(directory, 'app.hex'), 'utf8'), 'old output');
    await outputMirror.mirrorArtifacts(project, target, [newArtifact]);
    assert.equal(await fs.readFile(path.join(directory, 'newapp.hex'), 'utf8'), 'new output');
    await assert.rejects(fs.stat(path.join(directory, 'app.hex')));
});

test('keeps the new artifact and removes the old one when the project is opened through a directory alias', async t => {
    const { root, target } = await fixture(t);
    const realDirectory = path.join(root, 'project');
    const alias = path.join(root, 'alias');
    await fs.mkdir(realDirectory);
    await fs.symlink(realDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const project = { path: path.join(alias, 'demo.uvprojx'), targets: [target] };
    await fs.writeFile(project.path, '<Project/>');
    const directory = outputMirror.mirrorDirectory(project, target);
    const old = path.join(directory, 'previous.hex');
    const source = path.join(alias, 'current.hex');
    const current = path.join(directory, 'current.hex');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(old, 'old firmware');
    await fs.writeFile(source, 'new firmware');

    const result = await outputMirror.mirrorArtifacts(project, target, [source]);

    assert.deepEqual(result.copied, [current]);
    assert.equal(await fs.readFile(current, 'utf8'), 'new firmware');
    await assert.rejects(fs.stat(old), { code: 'ENOENT' });
});

test('replacing a previously linked mirror file leaves its hard link target untouched', async t => {
    const { root, project, target, directory } = await fixture(t);
    const native = path.join(root, 'native.elf');
    const generated = path.join(root, 'demo.elf');
    const destination = path.join(directory, 'demo.elf');
    await fs.writeFile(native, 'other target before build');
    await fs.writeFile(generated, 'new generated ELF');
    await fs.link(native, destination);

    const result = await outputMirror.mirrorArtifacts(project, target, [generated]);
    assert.deepEqual(result.copied, [destination]);
    assert.equal(await fs.readFile(destination, 'utf8'), 'new generated ELF');
    assert.equal(await fs.readFile(native, 'utf8'), 'other target before build');
});
