const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { BuildHistoryStore, buildHistoryEntry, buildHistoryItems, compareBuilds, formatBuildComparison } =
    require('../out/src/features/buildHistory');
const { parseBuildLog } = require('../out/src/buildLog');
const { baselineOwner } = require('../out/src/buildReportData');
const { parseMapText } = require('../out/src/mapFile');
const protocol = require('../out/src/report/protocol');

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

const attempt = (started, overrides = {}) => ({
    projectPath: path.resolve('board/a.uvprojx'), target: 'Debug', action: 'build', scope: 'target',
    status: { kind: 'success' }, started, elapsed: 1200, exit: '0', confirmed: true, unchanged: false, ...overrides
});
const arm = 'Program Size: Code=100 RO-data=8 RW-data=4 ZI-data=12';
const report = (size = arm) => parseBuildLog('.', `${size}\n"board.axf" - 0 Error(s), 0 Warning(s).`);

test('report history compares only matching, verified module and function measurements without persisting their names', async t => {
    const file = await historyPath(t);
    const store = new BuildHistoryStore(file);
    const { projectPath, target } = attempt(1);
    const owner = baselineOwner({ path: projectPath }, { name: target });
    const capture = n => ({ owner, map: parseMapText('details.map', [
        'Image Symbol Table', `handler 0x00000001 Thumb Code ${n} secret.o(.text)`,
        'counter 0x00000003 Data 12 secret.o(.bss)', 'handler 0x00000005 ARM Code 9 aux.o(.text)',
        'Image component sizes', `${n} 0 8 4 0 0 secret.o`
    ].join('\n')) });
    const current = capture(120);
    for (const row of [attempt(1, { capturedMemory: capture(90) }), attempt(2, { capturedMemory: current }),
        attempt(3, { status: { kind: 'failed' }, capturedMemory: current }),
        attempt(4, { target: 'debug', capturedMemory: current }), attempt(5, { projectPath: 'other.uvprojx' })]) {
        await store.record(buildHistoryEntry(row, report('')));
    }
    assert.doesNotMatch(await fs.readFile(file, 'utf8'), /secret\.o|details\.map|handler/);
    const rows = await store.forReport(projectPath, target, 'en', current);
    assert.deepEqual(rows.map(row => row.started), [3, 2, 1]);
    assert.deepEqual(rows[0].metrics, {});
    assert.deepEqual(rows[1].metrics, { Flash: 132, RAM: 4 });
    const changes = protocol.reportGrowth(rows[2], rows[1]);
    assert.deepEqual(changes.modules, [{ name: 'secret.o', before: 102, after: 132, delta: 30 }]);
    assert.deepEqual(changes.functions, [{ name: 'handler · secret.o(.text)', before: 90, after: 120, delta: 30 }]);
    assert.equal(protocol.reportGrowth(rows[1], rows[0]).modules, undefined);
    const invalid = await store.forReport(projectPath, target, 'en', { ...current, owner: 'different' });
    assert.equal(protocol.reportGrowth(invalid[2], invalid[1]).functions, undefined);
    assert.equal(protocol.reportGrowth(rows[1], rows[2]).modules, undefined);
});

test('keeps legacy rows readable without interpreting flat code fields as bytes', async t => {
    const store = new BuildHistoryStore(await historyPath(t));
    const legacy = { ...entry(1), projectPath: attempt(1).projectPath, code: 1 };
    const now = buildHistoryEntry(attempt(2, { exit: '1', status: { kind: 'warnings' } }), report());
    await Promise.all([store.record(legacy), store.record(now)]);
    const rows = await store.recent();
    assert.deepEqual(rows[0], legacy);
    assert.doesNotMatch(buildHistoryItems(rows)[0].detail, /Flash|RAM|CODE|Exit code/);
    assert.equal(rows[1].exitCode, 1);
    assert.equal(rows[1].code, undefined);
    assert.equal(rows[1].size.code, 100);
    assert.equal(rows[1].sizeSource, 'log');
    assert.deepEqual((await store.comparisonChoices(legacy.projectPath, legacy.target)).newer, []);
});

test('only confirmed full links with trusted log or capture can supply size data', () => {
    const before = buildHistoryEntry(attempt(1), report());
    for (const overrides of [
        { scope: 'file' }, { scope: undefined }, { status: { kind: 'cancelled' } }, { status: { kind: 'failed' } },
        { exit: '2' }, { confirmed: false }, { confirmed: undefined }, { unchanged: true },
        { capturedMemory: { reused: true } }
    ]) {
        const after = buildHistoryEntry(attempt(2, overrides), report());
        assert.equal(after.size, undefined);
        assert.equal(after.sizeSource, undefined);
        assert.deepEqual(compareBuilds(before, { ...after, size: before.size, sizeSource: 'log' }), []);
    }
    assert.equal(buildHistoryEntry(attempt(2), parseBuildLog('.', arm)).size, undefined);
    const noSource = { ...before, started: 2, sizeSource: 'disk' };
    assert.deepEqual(compareBuilds(before, noSource), []);
    assert.deepEqual(compareBuilds(before, { ...noSource, sizeSource: undefined }), []);
    assert.match(buildHistoryItems([buildHistoryEntry(attempt(1, { scope: 'file' }), report())], 'zh-CN')[0].description, /单独编译/);
    assert.match(buildHistoryItems([buildHistoryEntry(attempt(2, { unchanged: true }), report())])[0].detail, /No relink/);
});

test('matches captures to the exact owner and stores only the numeric summary for ARM comparisons', () => {
    const before = buildHistoryEntry(attempt(1), report());
    const map = parseMapText('details.map', 'Image component sizes\n128 0 8 4 0 0 secret.o');
    const owner = baselineOwner({ path: before.projectPath }, { name: before.target });
    const capturedMemory = { owner, map };
    const current = attempt(2, { capturedMemory, elapsed: 900.1 });
    const after = buildHistoryEntry(current, report(''));
    assert.equal(after.sizeSource, 'captured');
    assert.doesNotMatch(JSON.stringify(after), /secret\.o|details\.map/);
    assert.deepEqual(compareBuilds(before, after), [
        { label: 'Flash (B)', before: 112, after: 140, delta: 28 },
        { label: 'RAM (B)', before: 16, after: 4, delta: -12 },
        { label: 'Elapsed (ms)', before: 1200, after: 900, delta: -300 }
    ]);
    const [first, last] = buildHistoryItems([before, after], 'zh-CN');
    const rendered = formatBuildComparison(first, last, 'zh-CN');
    assert.match(rendered, /基准.*构建日志/);
    assert.match(rendered, /较新构建.*捕获的 Map/);
    assert.match(rendered, /Flash \(B\)\s+112\s+140\s+\+28/);
    assert.match(rendered, /耗时 \(ms\)\s+1200\s+900\s+-300/);
    assert.equal(buildHistoryEntry({ ...current, target: 'debug' }, report('')).size, undefined);
    assert.equal(buildHistoryEntry({ ...current, projectPath: path.resolve('other/a.uvprojx') }, report('')).size, undefined);
    assert.equal(buildHistoryEntry(current, report()).sizeSource, 'log');
});

test('compares shared C51/C251 fields in bytes and preserves zero and bit-level changes', () => {
    const first = report('Program Size: data=12.3 edata+hdata=8 xdata=12 const=20 code=800');
    const last = report('Program Size: data=12.1 edata+hdata=9 xdata=0 const=20 code=816');
    const before = buildHistoryEntry(attempt(1), first);
    const after = buildHistoryEntry(attempt(2, { elapsed: undefined }), last);
    assert.deepEqual(compareBuilds(before, after), [
        { label: 'CODE (B)', before: 800, after: 816, delta: 16 },
        { label: 'DATA (B)', before: 12.375, after: 12.125, delta: -0.25 },
        { label: 'XDATA (B)', before: 12, after: 0, delta: -12 },
        { label: 'EDATA + HDATA (B)', before: 8, after: 9, delta: 1 },
        { label: 'CONST (B)', before: 20, after: 20, delta: 0 }
    ]);
    const partial = { ...after, size: { kind: '8051', code: 860, data: null, xdata: -1 } };
    assert.deepEqual(compareBuilds(before, partial), [{ label: 'CODE (B)', before: 800, after: 860, delta: 60 }]);
    assert.deepEqual(compareBuilds(before, buildHistoryEntry(attempt(2), report())), []);
});

test('finds earlier matches before the recent list cutoff and isolates same-named projects and raw targets', async t => {
    const file = await historyPath(t);
    const store = new BuildHistoryStore(file);
    const valid = started => buildHistoryEntry(attempt(started), report());
    const current = valid(90);
    const other = valid(91);
    const rows = [
        valid(2), { ...valid(1), projectPath: `${path.dirname(current.projectPath)}/src/../a.uvprojx` },
        ...Array.from({ length: 24 }, (_, index) => ({ ...other, started: index + 3, projectPath: path.resolve('other/a.uvprojx') })),
        current, { ...other, target: 'debug' }, { ...other, target: 'Debug ' }, { ...other, scope: 'file' },
        { ...other, confirmed: false }, { ...other, unchanged: true }, { ...other, status: 'failed' },
        { ...other, size: { kind: '8051', code: 100 } }, { ...other, size: { kind: 'arm' } },
        { ...other, sizeSource: 'disk' }, { ...other, errors: 1 }, { ...other, started: 1e20 }
    ];
    await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n'));
    const choices = await store.comparisonChoices(current.projectPath, current.target);
    assert.deepEqual(choices.newer.map(row => row.started), [90, 2]);
    assert.deepEqual(choices.baselines(current).map(row => row.started), [2, 1]);
    assert.deepEqual(choices.baselines(valid(2)).map(row => row.started), [1]);
    assert.deepEqual(choices.baselines(valid(1)), []);
    assert.deepEqual(compareBuilds(current, { ...other, target: 'debug' }), []);
    assert.deepEqual(compareBuilds(current, { ...other, projectPath: path.resolve('other/a.uvprojx') }), []);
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
