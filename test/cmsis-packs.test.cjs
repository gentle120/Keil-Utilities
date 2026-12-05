const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { PackService } = require('../out/src/cmsisPacks');

function pdsc({ vendor = 'Acme', name = 'Acme_DFP', version = '1.0.0' } = {}) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE package PUBLIC "-//ARM//DTD CMSIS Pack//EN" "PACK.xsd">
<package schemaVersion="1.7.6" vendor="${vendor}" name="${name}" version="${version}">
    <devices>
        <family Dfamily="Acme Family" Dvendor="${vendor}:42">
            <device Dname="Acme123" Dvendor="${vendor}:42" svd="SVD/Acme123.svd">
                <memory name="flash" access="read" start="0x08000000" size="0x10000"/>
            </device>
            <device Dname="Acme456" Dvendor="${vendor}:42"/>
        </family>
    </devices>
    <components>
        <component Cclass="Device" Cgroup="Startup" Csub="Startup" Cvendor="${vendor}" Cversion="1.0.0">
            <files><file category="source" name="Device/Source/startup.c"/></files>
        </component>
    </components>
</package>`;
}

async function directoryPack(root, options = {}) {
    const vendor = options.vendor ?? 'Acme';
    const name = options.name ?? 'Acme_DFP';
    const version = options.version ?? '1.0.0';
    const directory = path.join(root, vendor, name, version);
    const svd = path.join(directory, 'SVD', 'Acme123.svd');
    await fs.mkdir(path.dirname(svd), { recursive: true });
    await fs.writeFile(svd, '<device/>');
    const pdscPath = path.join(directory, `${name}.pdsc`);
    await fs.writeFile(pdscPath, pdsc({ vendor, name, version }));
    return { directory, pdscPath, svd };
}

function crc32(buffer) {
    let crc = ~0;
    for (const byte of buffer) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (~crc) >>> 0;
}

/** Minimal store-only ZIP writer so the test does not depend on zip tools being installed. */
function storedZip(entries) {
    const names = Object.keys(entries);
    const localChunks = [];
    const centralChunks = [];
    let offset = 0;
    for (const name of names) {
        const nameBytes = Buffer.from(name, 'utf8');
        const data = Buffer.from(entries[name], 'utf8');
        const checksum = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(checksum, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        local.writeUInt16LE(0, 28);
        localChunks.push(local, nameBytes, data);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(checksum, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        centralChunks.push(central, nameBytes);
        offset += local.length + nameBytes.length + data.length;
    }
    const centralStart = offset;
    const centralSize = centralChunks.reduce((total, chunk) => total + chunk.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(names.length, 8);
    end.writeUInt16LE(names.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralStart, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([...localChunks, ...centralChunks, end]);
}

test('discoverRoots merges configured and standard roots, deduplicates and filters missing directories', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-roots-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const configuredA = path.join(root, 'Pack Roots', 'Acme Packs');
    const configuredB = path.join(root, 'more packs');
    const cmsis = path.join(root, 'cmsis');
    const local = path.join(root, 'local');
    const roaming = path.join(root, 'roaming');
    const keil = path.join(root, 'Keil v5');
    for (const directory of [configuredA, configuredB, cmsis, local, roaming,
        path.join(local, 'Arm', 'Packs'), path.join(roaming, 'Arm', 'Packs'), path.join(keil, 'ARM', 'PACK')]) {
        await fs.mkdir(directory, { recursive: true });
    }
    const service = new PackService({
        environment: { CMSIS_PACK_ROOT: cmsis, LOCALAPPDATA: local, APPDATA: roaming }
    });
    const roots = service.discoverRoots([configuredA, cmsis, path.join(root, 'missing'), configuredB], keil);
    assert.deepEqual(roots, [
        configuredA,
        cmsis,
        configuredB,
        path.join(local, 'Arm', 'Packs'),
        path.join(roaming, 'Arm', 'Packs'),
        path.join(keil, 'ARM', 'PACK')
    ]);
});

test('discoverRoots deduplicates case variants on Windows', { skip: process.platform !== 'win32' }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-case-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const service = new PackService({ environment: {} });
    assert.deepEqual(service.discoverRoots([root, root.toUpperCase()]), [root]);
});

test('listPacks parses directory packs and resolves SVD files by device', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-dir-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const fixture = await directoryPack(root);
    const service = new PackService({ configured: [root], environment: {}, svdCacheDirectory: path.join(root, 'svd-cache') });
    t.after(() => service.invalidate());
    const first = service.listPacks();
    assert.equal(service.listPacks(), first);
    const packs = await first;
    assert.equal(packs.length, 1);
    const pack = packs[0];
    assert.equal(pack.vendor, 'Acme');
    assert.equal(pack.name, 'Acme_DFP');
    assert.equal(pack.version, '1.0.0');
    assert.equal(pack.path, fixture.pdscPath);
    assert.equal(pack.root, fixture.directory);
    assert.equal(pack.error, undefined);
    assert.deepEqual(pack.components, [{
        className: 'Device', group: 'Startup', sub: 'Startup', vendor: 'Acme', version: '1.0.0'
    }]);
    assert.deepEqual(pack.devices, [
        { name: 'Acme123', vendor: 'Acme:42', family: 'Acme Family', svd: fixture.svd },
        { name: 'Acme456', vendor: 'Acme:42', family: 'Acme Family' }
    ]);
    assert.equal(await service.findSvd('Acme123'), fixture.svd);
    assert.equal(await service.findSvd('ACME123'), fixture.svd);
    assert.equal(await service.findSvd('acme:42::acme123'), fixture.svd);
    assert.equal(await service.findSvd('Other::Acme123'), undefined);
    assert.equal(await service.findSvd('Acme456'), undefined);
    service.invalidate();
    const second = await service.listPacks();
    assert.notEqual(second, packs);
    assert.equal(second.length, 1);
    assert.equal(await service.findSvd('Acme123'), fixture.svd);
});

test('listPacks reports unreadable archives without throwing', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-broken-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, 'Broken.My_DFP.1.0.0.pack'), 'this is not a zip archive');
    const service = new PackService({ configured: [root], environment: {} });
    const packs = await service.listPacks();
    assert.equal(packs.length, 1);
    assert.equal(packs[0].vendor, 'Broken');
    assert.equal(packs[0].name, 'My_DFP');
    assert.equal(packs[0].version, '1.0.0');
    assert.deepEqual(packs[0].devices, []);
    assert.deepEqual(packs[0].components, []);
    assert.equal(typeof packs[0].error, 'string');
    assert.ok(packs[0].error.length > 0);
});

test('a failed archive does not mask a valid pack with the same identity in another root', async t => {
    const brokenRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-broken-'));
    const validRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-valid-'));
    t.after(() => Promise.all([
        fs.rm(brokenRoot, { recursive: true, force: true }),
        fs.rm(validRoot, { recursive: true, force: true })
    ]));
    await fs.writeFile(path.join(brokenRoot, 'Acme.Acme_DFP.1.0.0.pack'), 'not an archive');
    const fixture = await directoryPack(validRoot);
    const service = new PackService({ configured: [brokenRoot, validRoot], environment: {} });
    const packs = await service.listPacks();
    assert.equal(packs.length, 1);
    assert.equal(packs[0].error, undefined);
    assert.equal(packs[0].path, fixture.pdscPath);
    assert.equal(await service.findSvd('Acme123'), fixture.svd);
});

function modernPdsc({ vendor = 'Acme', name = 'Modern_DFP', version, device = 'Modern123', svd = 'SVD/Modern123.svd' } = {}) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE package PUBLIC "-//ARM//DTD CMSIS Pack//EN" "PACK.xsd">
<package schemaVersion="1.7.6">
    <vendor>${vendor}</vendor>
    <name>${name}</name>
    ${version ? `<releases><release version="${version}" date="2026-01-01">initial</release></releases>` : ''}
    <devices>
        <family Dfamily="Modern Family" Dvendor="${vendor}:42">
            <device Dname="${device}">
                <debug svd="${svd}"/>
            </device>
        </family>
    </devices>
</package>`;
}

test('listPacks reads modern child metadata, release versions and debug svd elements', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-modern-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const directory = path.join(root, 'Acme', 'Modern_DFP');
    const svd = path.join(directory, 'SVD', 'Modern123.svd');
    await fs.mkdir(path.dirname(svd), { recursive: true });
    await fs.writeFile(svd, '<device/>');
    const pdscPath = path.join(directory, 'Modern_DFP.pdsc');
    await fs.writeFile(pdscPath, modernPdsc({ version: '2.4.1' }));
    // A downloaded pack may keep the version only in its file name.
    await fs.writeFile(path.join(root, 'Flat.Flat_DFP.3.0.0.pdsc'),
        modernPdsc({ vendor: 'Flat', name: 'Flat_DFP', device: 'Flat123', svd: 'SVD/Flat123.svd' }));
    const service = new PackService({ configured: [root], environment: {} });
    t.after(() => service.invalidate());
    const packs = await service.listPacks();
    assert.equal(packs.length, 2);
    const modern = packs.find(pack => pack.name === 'Modern_DFP');
    assert.equal(modern.vendor, 'Acme');
    assert.equal(modern.version, '2.4.1');
    assert.equal(modern.path, pdscPath);
    assert.equal(modern.error, undefined);
    assert.deepEqual(modern.devices, [{
        name: 'Modern123', vendor: 'Acme:42', family: 'Modern Family', svd
    }]);
    assert.equal(await service.findSvd('Modern123'), svd);
    assert.equal(await service.findSvd('acme:42::modern123'), svd);
    const flat = packs.find(pack => pack.name === 'Flat_DFP');
    assert.equal(flat.vendor, 'Flat');
    assert.equal(flat.version, '3.0.0');
    assert.equal(flat.error, undefined);
});

test('findSvd falls back to a sibling .pack when the PDSC has no extracted SVD files', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-sibling-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const directory = path.join(root, 'NXP', 'Sibling_DFP');
    await fs.mkdir(directory, { recursive: true });
    const document = modernPdsc({ vendor: 'NXP', name: 'Sibling_DFP', device: 'Sibling123', svd: 'devices/Sibling123.xml' });
    await fs.writeFile(path.join(directory, 'Sibling_DFP.pdsc'), document);
    await fs.writeFile(path.join(directory, 'Sibling_DFP.pack'), storedZip({
        'Sibling_DFP.pdsc': document,
        'devices/Sibling123.xml': '<device/>'
    }));
    const service = new PackService({ configured: [root], environment: {} });
    t.after(() => service.invalidate());
    const packs = await service.listPacks();
    assert.equal(packs.length, 1);
    assert.equal(packs[0].name, 'Sibling_DFP');
    const svd = await service.findSvd('Sibling123');
    assert.ok(svd);
    assert.equal(path.basename(svd), 'Sibling123.xml');
    assert.equal(await fs.readFile(svd, 'utf8'), '<device/>');
    service.invalidate();
    await assert.rejects(fs.access(svd));
});

test('findSvd reuses one retained extraction for concurrent devices in the same archive', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-shared-archive-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const archive = path.join(root, 'Acme.Acme_DFP.1.0.0.pack');
    const document = pdsc().replace(
        'Dname="Acme456" Dvendor="Acme:42"/>',
        'Dname="Acme456" Dvendor="Acme:42" svd="SVD/Acme456.svd"/>' +
            '<device Dname="Acme789" Dvendor="Acme:42" svd="SVD/Acme789.svd"/>'
    );
    await fs.writeFile(archive, storedZip({
        'Acme_DFP.pdsc': document,
        'SVD/Acme123.svd': '<device name="Acme123"/>',
        'SVD/Acme456.svd': '<device name="Acme456"/>',
        'SVD/Acme789.svd': '<device name="Acme789"/>'
    }));
    const service = new PackService({ configured: [root], environment: {} });
    t.after(() => service.invalidate());
    const [firstSvd, secondSvd] = await Promise.all([
        service.findSvd('Acme123'),
        service.findSvd('Acme456')
    ]);
    const thirdSvd = await service.findSvd('Acme789');

    assert.ok(firstSvd);
    assert.ok(secondSvd);
    assert.ok(thirdSvd);
    assert.equal(path.dirname(firstSvd), path.dirname(secondSvd));
    assert.equal(path.dirname(firstSvd), path.dirname(thirdSvd));
    assert.equal(await fs.readFile(firstSvd, 'utf8'), '<device name="Acme123"/>');
    assert.equal(await fs.readFile(secondSvd, 'utf8'), '<device name="Acme456"/>');
    assert.equal(await fs.readFile(thirdSvd, 'utf8'), '<device name="Acme789"/>');

    service.invalidate();
    await assert.rejects(fs.access(firstSvd));
    await assert.rejects(fs.access(secondSvd));
    await assert.rejects(fs.access(thirdSvd));
});

test('disposing a pack service removes its retained archive SVD directory', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-dispose-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const archive = path.join(root, 'Acme.Acme_DFP.1.0.0.pack');
    await fs.writeFile(archive, storedZip({
        'Acme_DFP.pdsc': pdsc(),
        'SVD/Acme123.svd': '<device/>'
    }));
    const service = new PackService({ configured: [root], environment: {} });
    t.after(() => service.invalidate());
    const svd = await service.findSvd('Acme123');
    assert.ok(svd);

    service.dispose();

    await assert.rejects(fs.access(svd));
    assert.equal(await service.findSvd('Acme123'), undefined);
});

test('persistent archive SVD references outlive the pack service and keep their original bytes', async t => {
    const temp = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(temp, 'keil-cmsis-persistent-'));
    assert.equal(path.dirname(root), temp);
    const packs = path.join(root, 'packs');
    const svdCacheDirectory = path.join(root, 'svd-cache');
    const services = [];
    t.after(async () => {
        for (const service of services) service.dispose();
        await fs.rm(root, { recursive: true, force: true });
    });
    await fs.mkdir(packs);
    const archive = path.join(packs, 'Acme.Acme_DFP.1.0.0.pack');
    const writeArchive = svd => fs.writeFile(archive, storedZip({
        'Acme_DFP.pdsc': pdsc(),
        'SVD/Acme123.svd': svd
    }));
    const newService = () => {
        const service = new PackService({ configured: [packs], environment: {}, svdCacheDirectory });
        services.push(service);
        return service;
    };

    const original = '<device name="original"/>';
    await writeArchive(original);
    const first = newService();
    const second = newService();
    const [savedPath, concurrentPath] = await Promise.all([first.findSvd('Acme123'), second.findSvd('Acme123')]);
    assert.ok(savedPath);
    assert.equal(await fs.readFile(savedPath, 'utf8'), original);

    first.dispose();
    second.dispose();
    assert.equal(await fs.readFile(savedPath, 'utf8'), original);
    assert.equal(concurrentPath, savedPath);
    assert.equal(path.dirname(savedPath), svdCacheDirectory);
    assert.deepEqual(await fs.readdir(svdCacheDirectory), [path.basename(savedPath)]);

    await fs.utimes(savedPath, 1_000_000_000, 1_000_000_000);
    const stamp = (await fs.stat(savedPath)).mtimeMs;
    const reopened = newService();
    assert.equal(await reopened.findSvd('Acme123'), savedPath);
    assert.equal((await fs.stat(savedPath)).mtimeMs, stamp, 'unchanged SVDs are reused without rewriting them');

    const updated = '<device name="updated"/>';
    await writeArchive(updated);
    reopened.invalidate();
    const newPath = await reopened.findSvd('Acme123');
    assert.ok(newPath);
    assert.notEqual(newPath, savedPath);
    assert.equal(await fs.readFile(newPath, 'utf8'), updated);
    assert.equal(await fs.readFile(savedPath, 'utf8'), original);
});

test('listPacks extracts .pack archives and findSvd returns an existing extracted file', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-archive-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const archive = path.join(root, 'Acme.Acme_DFP.1.0.0.pack');
    await fs.writeFile(archive, storedZip({
        'Acme_DFP.pdsc': pdsc(),
        'SVD/Acme123.svd': '<device/>'
    }));
    const service = new PackService({ configured: [root], environment: {} });
    t.after(() => service.invalidate());
    const packs = await service.listPacks();
    assert.equal(packs.length, 1);
    const pack = packs[0];
    assert.equal(pack.vendor, 'Acme');
    assert.equal(pack.name, 'Acme_DFP');
    assert.equal(pack.version, '1.0.0');
    assert.equal(pack.path, archive);
    assert.equal(pack.root, root);
    assert.equal(pack.error, undefined);
    assert.equal(pack.devices.length, 2);
    assert.equal(pack.devices[0].name, 'Acme123');
    assert.equal(pack.devices[0].svd, undefined);
    assert.equal(await service.findSvd('Other::Acme123'), undefined);
    const svd = await service.findSvd('Acme123');
    assert.ok(svd);
    assert.ok(path.isAbsolute(svd));
    assert.equal(path.basename(svd), 'Acme123.svd');
    assert.equal(await fs.readFile(svd, 'utf8'), '<device/>');
    service.invalidate();
    await assert.rejects(fs.access(svd));
    const again = await service.findSvd('Acme123');
    assert.ok(again);
    assert.equal(await fs.readFile(again, 'utf8'), '<device/>');
});
