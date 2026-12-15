const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { programExactProbe, runPyOcd } = require('../out/src/flashProbes');

// These tests run the real embedded pyOCD script against the scripted pyOCD
// modules in test/mock-pyocd. They need only a Python 3 interpreter.
const mockRoot = path.join(__dirname, 'mock-pyocd');

function python() {
    for (const candidate of [process.env.KEIL_TEST_PYTHON, 'python', 'python3'].filter(Boolean)) {
        const probe = childProcess.spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true });
        if (!probe.error && probe.status === 0) return candidate;
    }
    return undefined;
}
const pythonCommand = python();

function armElf(segments) {
    const headerSize = 52;
    const programHeaderSize = 32;
    const dataOffset = headerSize + programHeaderSize * segments.length;
    const bytes = Buffer.alloc(dataOffset + segments.reduce((total, segment) => total + segment.data.length, 0));
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    bytes.writeUInt16LE(2, 16); // ET_EXEC
    bytes.writeUInt16LE(40, 18); // EM_ARM
    bytes.writeUInt32LE(1, 20);
    bytes.writeUInt32LE(headerSize, 28);
    bytes.writeUInt16LE(headerSize, 40);
    bytes.writeUInt16LE(programHeaderSize, 42);
    bytes.writeUInt16LE(segments.length, 44);
    let offset = dataOffset;
    segments.forEach((segment, index) => {
        const base = headerSize + index * programHeaderSize;
        bytes.writeUInt32LE(1, base); // PT_LOAD
        bytes.writeUInt32LE(offset, base + 4);
        bytes.writeUInt32LE(segment.address, base + 8);
        bytes.writeUInt32LE(segment.paddr ?? segment.address, base + 12);
        bytes.writeUInt32LE(segment.data.length, base + 16);
        bytes.writeUInt32LE(segment.data.length, base + 20);
        bytes.writeUInt32LE(5, base + 24);
        bytes.writeUInt32LE(4, base + 28);
        segment.data.copy(bytes, offset);
        offset += segment.data.length;
    });
    return bytes;
}

async function fixture(t, segments) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-pyocd-program-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const firmware = path.join(dir, 'firmware.elf');
    const image = armElf(segments);
    await fs.writeFile(firmware, image);
    const probes = path.join(dir, 'probes.txt');
    await fs.writeFile(probes, 'probe-1\n');
    const map = path.join(dir, 'map.txt');
    await fs.writeFile(map, 'mapped\n');
    const record = path.join(dir, 'record.json');
    await fs.writeFile(record, '{}');
    return { dir, firmware, digest: createHash('sha256').update(image).digest('hex'), probes, map, record };
}

async function run(t, files, overrides = {}) {
    const values = {
        PYTHONPATH: [mockRoot, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
        PYTHONDONTWRITEBYTECODE: '1',
        KEIL_TEST_PROBES: files.probes,
        KEIL_TEST_FLASH_MAP: files.map,
        KEIL_TEST_FLASH_RECORD: files.record,
        KEIL_TEST_FLASH_CORRUPT: '',
        ...overrides
    };
    const previous = new Map(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    t.after(() => {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    return runPyOcd(pythonCommand, ['-c', programExactProbe, 'probe-1', 'stm32f103c8',
        files.firmware, files.digest], files.dir);
}

const skip = pythonCommand === undefined && 'Python 3 is required for the pyOCD script tests.';
const flashData = Buffer.from([0x00, 0x50, 0x00, 0x20, 1, 2, 3, 4]);

test('pyOCD script programs flash and skips RAM linker load segments', { skip }, async t => {
    const files = await fixture(t, [
        { address: 0x08000000, data: flashData },
        { address: 0x20000000, data: Buffer.from([0xaa, 0xbb]) }
    ]);
    const result = await run(t, files);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const record = JSON.parse(await fs.readFile(files.record, 'utf8'));
    assert.equal(record.reset, true);
    assert.equal(record.probe, 'probe-1');
    assert.equal(record.target, 'stm32f103c8');
    assert.deepEqual(record.memory, [[0x08000000, flashData.toString('hex')]]);
    assert.match(result.stderr, /Skipping 2 bytes at 0x20000000 outside flash \(SRAM\)\./);
    assert.match(result.stderr, /Programming and verification complete \(8 bytes verified\)\./);
});

test('pyOCD script fails when flash read-back differs from the image', { skip }, async t => {
    const files = await fixture(t, [{ address: 0x08000000, data: flashData }]);
    const result = await run(t, files, { KEIL_TEST_FLASH_CORRUPT: '1' });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /Flash verification failed at 0x08000000\./);
    const record = JSON.parse(await fs.readFile(files.record, 'utf8'));
    assert.notEqual(record.reset, true);
});

test('pyOCD script refuses an image without flash content', { skip }, async t => {
    const files = await fixture(t, [{ address: 0x20000000, data: flashData }]);
    const result = await run(t, files);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /The selected image contains no data in the selected target's flash\./);
    assert.equal(await fs.readFile(files.record, 'utf8'), '{}');
});

test('pyOCD script reports load segments outside the target memory map', { skip }, async t => {
    const files = await fixture(t, [{ address: 0x40000000, data: flashData }]);
    const result = await run(t, files);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /Image address 0x40000000 is not in the selected target's memory map\./);
});

test('pyOCD script falls back to p_vaddr when a load segment leaves p_paddr zero', { skip }, async t => {
    const files = await fixture(t, [{ address: 0x08000000, paddr: 0, data: flashData }]);
    const result = await run(t, files);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const record = JSON.parse(await fs.readFile(files.record, 'utf8'));
    assert.deepEqual(record.memory, [[0x08000000, flashData.toString('hex')]]);
});
