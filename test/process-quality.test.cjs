const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { setTimeout: timer } = require('node:timers');
const test = require('node:test');
const { parseBuildLog } = require('../out/src/buildLog');
const { runUv4, uv4Succeeded } = require('../out/src/uv4');
const { runPyOcd, PyOcdExecutionError } = require('../out/src/flashProbes');

const delay = milliseconds => new Promise(resolve => timer(resolve, milliseconds));

async function until(predicate, message) {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
        assert(Date.now() < deadline, message);
        await delay(15);
    }
}

// Only process creation is replaced. The runners, pipe decoding and log-file IO remain real.
function processDouble(t) {
    const child = new EventEmitter();
    child.pid = 24680;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let closed = false;
    let spawnCount = 0;
    let stopCount = 0;
    let invocation;
    let spawned;
    const started = new Promise(resolve => { spawned = resolve; });
    child.kill = () => { stopCount++; return true; };
    child.finish = (code = 0, signal = null) => {
        if (closed) return;
        closed = true;
        child.exitCode = code;
        child.signalCode = signal;
        child.stdout.end();
        child.stderr.end();
        child.emit('close', code, signal);
    };
    t.mock.method(childProcess, 'spawn', (executable, args, options) => {
        spawnCount++;
        invocation = { executable, args, options };
        spawned(invocation);
        return child;
    });
    t.mock.method(childProcess, 'execFile', (executable, args, options, callback) => {
        assert.equal(path.basename(executable).toLowerCase(), 'taskkill.exe');
        assert.deepEqual(args, ['/pid', '24680', '/t', '/f']);
        assert.equal(options.windowsHide, true);
        stopCount++;
        queueMicrotask(() => callback(null, '', ''));
        return new EventEmitter();
    });
    t.after(() => child.finish(null, 'SIGKILL'));
    return { child, started, get invocation() { return invocation; },
        get spawnCount() { return spawnCount; }, get stopCount() { return stopCount; } };
}

async function simulatedUv4(t, onOutput, signal, beforeSpawn) {
    const fake = processDouble(t);
    const pending = runUv4('C:\\Keil Tools\\UV4.exe', 'build', 'C:\\Project Space\\Board.uvprojx',
        'Debug Target', signal, beforeSpawn, onOutput);
    pending.catch(() => undefined);
    const { args, options } = await fake.started;
    assert.deepEqual(args.slice(0, 3), ['-b', '"C:\\Project Space\\Board.uvprojx"', '-t"Debug Target"']);
    assert.equal(options.windowsVerbatimArguments, true);
    assert.equal(options.argv0, '"C:\\Keil Tools\\UV4.exe"');
    const logPath = args.find(argument => argument.startsWith('-o')).slice(3, -1);
    t.after(async () => { fake.child.finish(); await pending.catch(() => undefined); });
    return { ...fake, child: fake.child, pending, logPath };
}

test('uVision streams split UTF-8, GB18030 and UTF-16 logs before the process exits', async t => {
    const examples = [
        { name: 'UTF-8', data: Buffer.from('build\r\n\u9519\u8bef\r\n'), split: 8 },
        { name: 'GB18030', data: Buffer.from('6275696c640d0ab4edcef30d0a', 'hex'), split: 8 },
        { name: 'UTF-16', data: Buffer.concat([Buffer.from([0xff, 0xfe]),
            Buffer.from('build\r\n\u9519\u8bef\r\n', 'utf16le')]), split: 17 }
    ];
    for (const example of examples) {
        await t.test(example.name, async subtest => {
            const chunks = [];
            const fake = await simulatedUv4(subtest, chunk => chunks.push(chunk));
            await fs.writeFile(fake.logPath, example.data.subarray(0, example.split));
            await until(() => chunks.join('').includes('build'), 'the running build must emit its available text');
            assert(!chunks.join('').includes('\ufffd'), 'a split multibyte character is not a decoding error');
            await fs.appendFile(fake.logPath, example.data.subarray(example.split));
            await until(() => chunks.join('').includes('\u9519\u8bef'), 'decoded output must arrive before close');
            fake.child.finish(0);
            const result = await fake.pending;
            assert.equal(chunks.join(''), 'build\r\n\u9519\u8bef\r\n');
            assert.equal(result.output, 'build\r\n\u9519\u8bef\r\n');
            assert.equal(result.outputTruncated, false);
        });
    }
});

test('normal uVision logs preserve diagnostics beyond the initial live-output window', async t => {
    const fake = await simulatedUv4(t);
    const content = 'compiling sources...\r\n' + 'progress\r\n'.repeat(40000)
        + 'src/main.c:5:4: error: missing semicolon\r\n'
        + '"Objects\\Board.axf" - 1 Error(s), 0 Warning(s).\r\n';
    await fs.writeFile(fake.logPath, content);
    fake.child.finish(2);
    const result = await fake.pending;
    assert.equal(result.output, content);
    const report = parseBuildLog('C:\\Project Space', result.output);
    assert.equal(report.errors, 1);
    assert.equal(report.diagnostics.length, 1);
    assert.equal(report.diagnostics[0].line, 4);
    assert.match(report.diagnostics[0].message, /missing semicolon/);
});

test('oversized uVision logs retain bounded context and never claim successful programming', async t => {
    let largestChunk = 0;
    let streamed = 0;
    const fake = await simulatedUv4(t, chunk => {
        largestChunk = Math.max(largestChunk, chunk.length);
        streamed += chunk.length;
    });
    await fs.writeFile(fake.logPath, 'first line\r\n' + 'x'.repeat(6 * 1024 * 1024) + '\r\nFlash Load Finished\r\n');
    fake.child.finish(0);
    const result = await fake.pending;
    assert(result.output.length <= 4 * 1024 * 1024 + 256);
    assert.equal(result.outputTruncated, true);
    assert.match(result.output, /truncated/i);
    assert.match(result.output, /^first line/);
    assert.match(result.output, /Flash Load Finished/);
    assert(streamed > 6 * 1024 * 1024, 'live text is not silently dropped when retained history fills');
    assert(largestChunk <= 128 * 1024, 'one live callback cannot grow with the entire file');
    assert.equal(uv4Succeeded('flash', result), false);
});

test('uVision retries transient Windows log-sharing failures without losing the log', async t => {
    const chunks = [];
    const fake = await simulatedUv4(t, chunk => chunks.push(chunk));
    const open = fs.open;
    let attempts = 0;
    t.mock.method(fs, 'open', async (...args) => {
        if (args[0] === fake.logPath && attempts++ < 2) {
            throw Object.assign(new Error('log writer temporarily owns the file'), { code: 'EACCES' });
        }
        return open(...args);
    });
    await fs.writeFile(fake.logPath, 'build still running\r\n');
    await until(() => chunks.join('').includes('still running'), 'a sharing violation must be retried');
    fake.child.finish(0);
    assert.equal((await fake.pending).output, 'build still running\r\n');
});

test('uVision cannot report success when its final log remains unreadable', async t => {
    const fake = await simulatedUv4(t);
    const open = fs.open;
    t.mock.method(fs, 'open', async (...args) => {
        if (args[0] === fake.logPath) {
            throw Object.assign(new Error('log is still locked'), { code: 'EACCES' });
        }
        return open(...args);
    });
    fake.child.finish(0);
    await assert.rejects(fake.pending, /log is still locked/);
});

test('uVision cancellation holds the operation until child close', async t => {
    const controller = new AbortController();
    const fake = processDouble(t);
    const pending = runUv4('UV4.exe', 'build', 'Board.uvprojx', 'Debug', controller.signal);
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await fake.started;
    controller.abort();
    await delay(25);
    assert.equal(fake.stopCount, 1);
    assert.equal(settled, false, 'requesting a stop does not release the operation lock');
    fake.child.finish(null, 'SIGKILL');
    const result = await pending;
    assert.equal(result.cancelled, true);
    assert.equal(uv4Succeeded('build', result), false);
    assert.equal(fake.spawnCount, 1);
});

test('uVision releases the operation after the termination grace even without child close', async t => {
    const controller = new AbortController();
    const fake = processDouble(t);
    const pending = runUv4('UV4.exe', 'build', 'Board.uvprojx', 'Debug', controller.signal, undefined, undefined, 40);
    await fake.started;
    controller.abort();
    const result = await pending;
    assert.equal(result.cancelled, true);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(fake.stopCount, 1);
});

test('uVision does not report cancellation after the child exits while final log polling continues', async t => {
    const controller = new AbortController();
    const fake = await simulatedUv4(t, undefined, controller.signal);
    const open = fs.open;
    let childClosed = false;
    let readStarted;
    let releaseRead;
    let readBlocked = false;
    const finalReadStarted = new Promise(resolve => { readStarted = resolve; });
    const finalReadGate = new Promise(resolve => { releaseRead = resolve; });
    t.after(() => releaseRead());
    t.mock.method(fs, 'open', async (...args) => {
        if (args[0] === fake.logPath && childClosed && !readBlocked) {
            readBlocked = true;
            readStarted();
            await finalReadGate;
        }
        return open(...args);
    });
    await fs.writeFile(fake.logPath, 'build complete\r\n');

    childClosed = true;
    fake.child.finish(0);
    await finalReadStarted;
    controller.abort();
    releaseRead();

    const result = await fake.pending;
    assert.equal(result.cancelled, false, 'a stop after child close cannot turn a completed build into a cancellation');
    assert.equal(result.output, 'build complete\r\n');
    assert.equal(uv4Succeeded('build', result), true);
    assert.equal(fake.stopCount, 0, 'a closed child does not receive a stop request');
});

test('pyOCD keeps its ordinary inventory stdout and stderr contract', async t => {
    const fake = processDouble(t);
    const pending = runPyOcd('python.exe', ['-m', 'pyocd', 'json', '--probes'], '.');
    await fake.started;
    fake.child.stdout.write('{"status":0,"boards":[]}');
    fake.child.stderr.write('diagnostic\n');
    fake.child.finish(0);
    assert.deepEqual(await pending, { code: 0, stdout: '{"status":0,"boards":[]}', stderr: 'diagnostic\n' });
    assert.deepEqual(fake.invocation.args, ['-X', 'utf8', '-u', '-m', 'pyocd', 'json', '--probes']);
});

test('pyOCD bounds unterminated streaming lines and decodes split UTF-8 pipe data', async t => {
    const fake = processDouble(t);
    const lines = [];
    const pending = runPyOcd('python.exe', ['-c', 'fake program'], '.', undefined, line => lines.push(line));
    await fake.started;
    const message = Buffer.from('\u9519\u8bef\r\n');
    fake.child.stdout.write(message.subarray(0, 1));
    fake.child.stdout.write(message.subarray(1));
    fake.child.stdout.write('x'.repeat(256 * 1024));
    fake.child.stderr.write('e'.repeat(100000));
    await delay(10);
    assert.equal(lines[0], '\u9519\u8bef');
    assert(lines.length > 5, 'long partial lines must be delivered while the child is still running');
    assert(lines.every(line => line.length <= 16 * 1024 + 64));
    assert(!lines.join('').includes('\ufffd'));
    fake.child.finish(0);
    const result = await pending;
    assert.equal(result.stdout, '');
    assert(result.stderr.length <= 16000 + 128);
    assert.match(result.stderr, /truncated/i);
    assert.equal(fake.stopCount, 0, 'streaming program output is not mistaken for a JSON inventory');
});

test('pyOCD long-line boundaries do not split a Unicode code point', async t => {
    const fake = processDouble(t);
    const lines = [];
    const pending = runPyOcd('python.exe', [], '.', undefined, line => lines.push(line));
    await fake.started;
    fake.child.stdout.write('a'.repeat(16383) + '\u{1f680}' + 'b'.repeat(20) + '\n');
    fake.child.finish(0);
    await pending;
    assert(lines.some(line => line.includes('\u{1f680}')));
    for (const line of lines) {
        assert(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(line),
            'a streamed fragment cannot contain half a surrogate pair');
    }
});

test('pyOCD abort waits for close and retains an explicitly typed interrupted result', async t => {
    const controller = new AbortController();
    const fake = processDouble(t);
    const pending = runPyOcd('python.exe', ['-c', 'fake program'], '.', controller.signal);
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await fake.started;
    fake.child.stdout.write('partial');
    controller.abort();
    await delay(25);
    assert.equal(fake.stopCount, 1);
    assert.equal(settled, false);
    fake.child.stderr.write('last diagnostic');
    fake.child.finish(null, 'SIGKILL');
    await assert.rejects(pending, error => {
        assert(error instanceof PyOcdExecutionError);
        assert.equal(error.reason, 'aborted');
        assert.equal(error.name, 'AbortError');
        assert.equal(error.stdout, 'partial');
        assert.equal(error.stderr, 'last diagnostic');
        return true;
    });
    assert.equal(fake.spawnCount, 1, 'interrupted programming is never retried');
});

test('pyOCD uses a finite default deadline and still waits for process close', async t => {
    const fake = processDouble(t);
    const nativeTimeout = global.setTimeout;
    let requestedTimeout;
    t.mock.method(global, 'setTimeout', (callback, milliseconds, ...args) => {
        requestedTimeout = milliseconds;
        return nativeTimeout(callback, 10, ...args);
    });
    const pending = runPyOcd('python.exe', ['-c', 'fake program'], '.');
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await fake.started;
    await until(() => fake.stopCount === 1, 'a stalled default invocation must be terminated');
    assert(Number.isFinite(requestedTimeout) && requestedTimeout > 0);
    assert.equal(settled, false);
    fake.child.finish(null, 'SIGKILL');
    await assert.rejects(pending, error => error instanceof PyOcdExecutionError
        && error.reason === 'timeout' && error.name === 'TimeoutError');
});

test('pyOCD honors an explicit timeout without retrying', async t => {
    const fake = processDouble(t);
    const pending = runPyOcd('python.exe', ['-c', 'fake program'], '.', undefined, undefined, 10);
    pending.catch(() => undefined);
    await fake.started;
    await until(() => fake.stopCount === 1, 'the caller deadline must terminate the stalled invocation');
    fake.child.finish(null, 'SIGKILL');
    await assert.rejects(pending, error => error instanceof PyOcdExecutionError && error.reason === 'timeout');
    assert.equal(fake.spawnCount, 1);
});

test('oversized pyOCD inventory fails closed only after the child closes', async t => {
    const fake = processDouble(t);
    const pending = runPyOcd('python.exe', ['-m', 'pyocd', 'json', '--probes'], '.');
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await fake.started;
    fake.child.stdout.write('{"status":0,"boards":[],"padding":"' + 'x'.repeat(2 * 1024 * 1024) + '"}');
    await until(() => fake.stopCount === 1, 'an unbounded inventory must be stopped');
    assert.equal(settled, false);
    fake.child.finish(0);
    await assert.rejects(pending, error => {
        assert(error instanceof PyOcdExecutionError);
        assert.equal(error.reason, 'output-limit');
        assert(error.stdout.length <= 1024 * 1024 + 128);
        return true;
    });
    assert.equal(fake.spawnCount, 1);
});

test('an already aborted pyOCD invocation never launches a child', async t => {
    const fake = processDouble(t);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runPyOcd('python.exe', ['-c', 'fake program'], '.', controller.signal),
        error => error instanceof PyOcdExecutionError && error.reason === 'aborted');
    assert.equal(fake.spawnCount, 0);
});

test('pyOCD spawn failure can reject without waiting for a close event', async t => {
    const fake = processDouble(t);
    fake.child.pid = undefined;
    const pending = runPyOcd('missing-python.exe', [], '.');
    await fake.started;
    const missing = Object.assign(new Error('python not found'), { code: 'ENOENT' });
    fake.child.emit('error', missing);
    await assert.rejects(pending, error => error === missing);
});

test('pyOCD runtime errors cannot release a still-running child', async t => {
    const fake = processDouble(t);
    const pending = runPyOcd('python.exe', [], '.');
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await fake.started;
    const failure = new Error('runtime process error');
    fake.child.emit('error', failure);
    await delay(20);
    assert.equal(settled, false);
    fake.child.finish(1);
    await assert.rejects(pending, error => error === failure);
});
