const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildArtifacts, ensureElfArtifact, readFirmware, targetFirmware } = require('../out/src/artifacts');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-elf-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const storage = path.join(root, 'extension-storage');
    const project = { path: path.join(root, 'demo.uvprojx') };
    const axf = path.join(root, 'demo.axf');
    const target = { name: 'Demo', product: 'ARM', executable: axf, output: { name: 'demo', directory: '' } };
    return { root, storage, project, target, axf };
}

test('publishing an AXF copy cannot overwrite a different target native ELF', async t => {
    const { root, storage, project, target, axf } = await fixture(t);
    const nativeElf = path.join(root, 'demo.elf');
    await fs.writeFile(axf, 'elf-bytes');
    await fs.writeFile(nativeElf, 'other-target-image');

    const published = await ensureElfArtifact(project, target, storage);
    assert.equal(path.basename(published), 'demo.elf');
    assert(!path.relative(storage, published).startsWith('..'));
    assert.equal(await fs.readFile(published, 'utf8'), 'elf-bytes');
    assert.equal(await fs.readFile(nativeElf, 'utf8'), 'other-target-image');
    assert.equal(await fs.readFile(axf, 'utf8'), 'elf-bytes');
    assert.deepEqual(new Set(await buildArtifacts(project, target, storage)), new Set([axf, published]));
    assert.equal(targetFirmware(project, { ...target, executable: nativeElf }, 'pyocd', storage), nativeElf);
});

test('only reports the configured native executable, with companions from their output or listing directory', async t => {
    const { root, project, target, axf } = await fixture(t);
    const listing = path.join(root, 'Listings');
    const nativeElf = path.join(root, 'demo.elf');
    const hex = path.join(root, 'demo.hex');
    const map = path.join(listing, 'demo.map');
    await fs.mkdir(listing);
    await Promise.all([axf, nativeElf, hex, map, path.join(listing, 'demo.elf'), path.join(listing, 'demo.hex')]
        .map(file => fs.writeFile(file, `content of ${file}`)));

    const files = await buildArtifacts(project, { ...target, executable: nativeElf, listing });
    assert.deepEqual(new Set(files), new Set([nativeElf, hex, map]));
});

test('does not invent an ELF for non-AXF artifacts or missing files', async t => {
    const { root, storage, project, target } = await fixture(t);
    const hex = path.join(root, 'demo.hex');
    await fs.writeFile(hex, 'hex');

    assert.equal(await ensureElfArtifact(project, { ...target, executable: hex }, storage), undefined);
    assert.equal(await ensureElfArtifact(project, target, storage), undefined);
    await assert.rejects(fs.stat(storage));
});

test('external probes prefer their own published ELF, never another target sibling', async t => {
    const { root, storage, project, target, axf } = await fixture(t);
    await fs.writeFile(axf, 'debug');
    await fs.writeFile(path.join(root, 'demo.elf'), 'other-project');
    assert.equal(targetFirmware(project, target, 'pyocd', storage), axf);

    const debug = await ensureElfArtifact(project, target, storage);
    const release = { ...target, name: 'Release' };
    await fs.writeFile(axf, 'new release image');
    const publishedRelease = await ensureElfArtifact(project, release, storage);
    assert.notEqual(debug, publishedRelease);
    assert.equal(await fs.readFile(debug, 'utf8'), 'debug');
    assert.equal(targetFirmware(project, target, 'uv4', storage), axf);
    assert.equal(targetFirmware(project, release, 'pyocd', storage), publishedRelease);
    const other = { path: path.join(root, 'other.uvprojx') };
    assert.equal(targetFirmware(other, target, 'pyocd', storage), axf);
    assert.equal(targetFirmware(project, { ...release, device: 'Different Part' }, 'pyocd', storage), axf);
});

test('does not replace a generated ELF after its confirmed compiler input changes', async t => {
    const { storage, project, target, axf } = await fixture(t);
    await fs.writeFile(axf, 'verified image');
    const verified = await readFirmware(axf);
    const published = await ensureElfArtifact(project, target, storage, verified);
    await fs.writeFile(axf, 'other writer changed the native output');

    assert.equal(await ensureElfArtifact(project, target, storage, verified), undefined);
    assert.equal(await fs.readFile(published, 'utf8'), 'verified image');
});
