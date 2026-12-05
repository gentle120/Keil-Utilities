const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { BuildHistoryStore, buildHistoryItems } = require('../out/src/features/buildHistory');

async function historyPath(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-history-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return path.join(dir, 'build-history.jsonl');
}

const entry = (started, status = 'success') => ({
    projectPath: 'C:\\work\\a.uvprojx',
    target: 'Debug',
    action: 'build',
    started,
    status,
    errors: 0,
    warnings: 1,
    code: 10,
    ro: 20,
    rw: 5,
    zi: 2
});

test('records and reads recent entries', async t => {
    const store = new BuildHistoryStore(await historyPath(t));
    await store.record(entry(1));
    await store.record(entry(2, 'failed'));
    const recent = await store.recent(1);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].started, 2);
    assert.equal(recent[0].status, 'failed');
    await store.clear();
    assert.deepEqual(await store.recent(), []);
});

test('ignores corrupt lines and retains valid ones', async t => {
    const file = await historyPath(t);
    await fs.writeFile(file, `${JSON.stringify(entry(1))}\nnot-json\n{"projectPath":1}\n`, 'utf8');
    const store = new BuildHistoryStore(file);
    const recent = await store.recent();
    assert.equal(recent.length, 1);
    assert.equal(recent[0].started, 1);
});

test('formats recent entries for the history picker', () => {
    const items = buildHistoryItems([entry(1, 'failed')]);
    assert.equal(items.length, 1);
    assert.equal(items[0].label, 'a.uvprojx · Debug');
    assert.match(items[0].description, /failed/);
    assert.match(items[0].detail, /0 error\(s\), 1 warning\(s\)/);
    assert.equal(items[0].entry.status, 'failed');
});

test('bounds the file to the newest 500 entries', async t => {
    const store = new BuildHistoryStore(await historyPath(t));
    for (let index = 0; index < 505; index++) await store.record(entry(index));
    const recent = await store.recent(1000);
    assert.equal(recent.length, 500);
    assert.equal(recent[0].started, 5);
    assert.equal(recent[499].started, 504);
});

test('does not lose concurrent finishes when trimming build history', async t => {
    const file = await historyPath(t);
    await fs.writeFile(file, Array.from({ length: 500 }, (_, index) => `${JSON.stringify(entry(index))}\n`).join(''));
    const store = new BuildHistoryStore(file);

    // Pause the first trim after its read. Without serialization, the next
    // build can finish writing before the first trim writes its stale snapshot.
    const firstTrim = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const writeFile = fs.writeFile;
    let paused = false;
    t.mock.method(fs, 'writeFile', async (...args) => {
        if (!paused && args[0] === file) {
            paused = true;
            firstTrim.resolve();
            await resume.promise;
        }
        return writeFile(...args);
    });
    const first = store.record(entry(500));
    await firstTrim.promise;
    const second = store.record(entry(501));
    let timer;
    try {
        await Promise.race([second, new Promise(resolve => { timer = setTimeout(resolve, 100); })]);
    } finally {
        clearTimeout(timer);
        resume.resolve();
    }
    await Promise.all([first, second]);
    const recent = await store.recent(1000);
    assert.equal(recent.length, 500);
    assert.deepEqual(recent.slice(-2).map(item => item.started), [500, 501]);
});
