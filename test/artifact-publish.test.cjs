const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ensureElfArtifact, targetFirmware } = require('../out/src/artifacts');

test('publishes an ELF copy beside the uVision AXF image', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-elf-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const axf = path.join(root, 'demo.axf');
    await fs.writeFile(axf, 'elf-bytes');

    assert.equal(await ensureElfArtifact(axf), path.join(root, 'demo.elf'));
    assert.equal(await fs.readFile(path.join(root, 'demo.elf'), 'utf8'), 'elf-bytes');
    assert.equal(await fs.readFile(axf, 'utf8'), 'elf-bytes');
});

test('does not invent an ELF for non-AXF artifacts or missing files', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-elf-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const hex = path.join(root, 'demo.hex');
    await fs.writeFile(hex, 'hex');

    assert.equal(await ensureElfArtifact(hex), undefined);
    assert.equal(await ensureElfArtifact(path.join(root, 'missing.axf')), undefined);
    await assert.rejects(fs.stat(path.join(root, 'demo.elf')));
});

test('external probes prefer the published ELF while uVision keeps using AXF', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-elf-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const axf = path.join(root, 'demo.axf');
    const elf = path.join(root, 'demo.elf');
    await fs.writeFile(axf, 'elf-bytes');
    await fs.writeFile(elf, 'elf-bytes');

    const project = { path: path.join(root, 'demo.uvprojx') };
    const target = { name: 'Demo', product: 'ARM', executable: axf };
    assert.equal(targetFirmware(project, target, 'uv4'), axf);
    assert.equal(targetFirmware(project, target, 'pyocd'), elf);
});
