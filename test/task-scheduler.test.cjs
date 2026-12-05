const assert = require('node:assert/strict');
const { setTimeout: timer } = require('node:timers');
const { test } = require('node:test');

const { TaskScheduler } = require('../out/src/services/TaskScheduler');

const delay = milliseconds => new Promise(resolve => timer(resolve, milliseconds));

test('serializes tasks that share a key in input order while independent chains overlap', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 4 });
    const events = [];
    let active = 0;
    let peak = 0;
    const run = id => async () => {
        active += 1;
        peak = Math.max(peak, active);
        events.push(`start:${id}`);
        await delay(10);
        events.push(`end:${id}`);
        active -= 1;
        return id;
    };
    const results = await scheduler.schedule([
        { id: 'a1', keys: ['project:a'], run: run('a1') },
        { id: 'b1', keys: ['project:b'], run: run('b1') },
        { id: 'a2', keys: ['project:a'], run: run('a2') },
        { id: 'b2', keys: ['project:b'], run: run('b2') }
    ]);
    assert.deepEqual(results.map(result => result.status), ['success', 'success', 'success', 'success']);
    assert.deepEqual(results.map(result => result.value), ['a1', 'b1', 'a2', 'b2']);
    assert.ok(events.indexOf('end:a1') < events.indexOf('start:a2'));
    assert.ok(events.indexOf('end:b1') < events.indexOf('start:b2'));
    assert.equal(peak, 2);
});

test('orders multi-key chains without deadlock', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 3 });
    const order = [];
    const results = await scheduler.schedule([
        { id: 'a', keys: ['a'], run: async () => { order.push('a'); } },
        { id: 'ab', keys: ['a', 'b'], run: async () => { order.push('ab'); } },
        { id: 'b', keys: ['b'], run: async () => { order.push('b'); } }
    ]);
    assert.deepEqual(order, ['a', 'ab', 'b']);
    assert.deepEqual(results.map(result => result.status), ['success', 'success', 'success']);
});

test('never runs more than maxParallel tasks at once', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 2 });
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 6 }, (_, index) => ({
        id: `task-${index}`,
        keys: [],
        run: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await delay(5);
            active -= 1;
            return index;
        }
    }));
    const results = await scheduler.schedule(tasks);
    assert.equal(results.length, 6);
    assert.equal(peak, 2);
    assert.deepEqual(results.map(result => result.value), [0, 1, 2, 3, 4, 5]);
});

test('defaults to one in-flight task and follows input order', async () => {
    const scheduler = new TaskScheduler();
    const order = [];
    const results = await scheduler.schedule([
        { id: 'first', keys: ['a'], run: async () => { order.push('start:first'); await delay(5); order.push('end:first'); return 1; } },
        { id: 'second', keys: ['b'], run: async () => { order.push('start:second'); return 2; } }
    ]);
    assert.deepEqual(order, ['start:first', 'end:first', 'start:second']);
    assert.deepEqual(results.map(result => result.status), ['success', 'success']);
});

test('returns results in input order with resolved values', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 3 });
    const first = { name: 'first' };
    const second = { name: 'second' };
    const results = await scheduler.schedule([
        { id: 'slow', keys: ['a'], run: async () => { await delay(15); return first; } },
        { id: 'fast', keys: ['b'], run: async () => second },
        { id: 'plain', keys: [], run: async () => 3 }
    ]);
    assert.deepEqual(results.map(result => result.id), ['slow', 'fast', 'plain']);
    assert.equal(results[0].value, first);
    assert.equal(results[1].value, second);
    assert.equal(results[2].value, 3);
});

test('after a failure skips not-started dependents but keeps independent work going', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 1 });
    const calls = [];
    const results = await scheduler.schedule([
        { id: 'fail', keys: ['project:a'], run: async () => { calls.push('fail'); throw new Error('boom'); } },
        { id: 'independent', keys: ['project:b'], run: async () => { calls.push('independent'); return 2; } },
        { id: 'dependent', keys: ['project:a'], run: async () => { calls.push('dependent'); return 3; } }
    ]);
    assert.deepEqual(calls, ['fail', 'independent']);
    assert.deepEqual(results.map(result => result.id), ['fail', 'independent', 'dependent']);
    assert.deepEqual(results.map(result => result.status), ['failed', 'success', 'skipped']);
    assert.equal(results[0].error.message, 'boom');
    assert.equal(results[2].value, undefined);
});

test('does not cascade skipping through a task that was itself skipped', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 1 });
    const calls = [];
    const results = await scheduler.schedule([
        { id: 'fail', keys: ['project:a'], run: async () => { throw new Error('boom'); } },
        { id: 'dependent', keys: ['project:a', 'target:a'], run: async () => { calls.push('dependent'); } },
        { id: 'after-skipped', keys: ['target:a'], run: async () => { calls.push('after-skipped'); return 'ok'; } }
    ]);
    assert.deepEqual(calls, ['after-skipped']);
    assert.deepEqual(results.map(result => result.status), ['failed', 'skipped', 'success']);
});

test('continueOnError executes dependents after a failure', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 1 });
    const calls = [];
    const results = await scheduler.schedule([
        { id: 'fail', keys: ['k'], run: async () => { calls.push('fail'); throw new Error('boom'); } },
        { id: 'dependent', keys: ['k'], run: async () => { calls.push('dependent'); return 2; } }
    ], { continueOnError: true });
    assert.deepEqual(calls, ['fail', 'dependent']);
    assert.deepEqual(results.map(result => result.status), ['failed', 'success']);
});

test('treats a synchronous throw as a failed task', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 1 });
    const results = await scheduler.schedule([
        { id: 'sync', keys: ['k'], run: () => { throw new Error('sync boom'); } },
        { id: 'next', keys: [], run: async () => 'next' }
    ]);
    assert.deepEqual(results.map(result => result.status), ['failed', 'success']);
    assert.equal(results[0].error.message, 'sync boom');
    assert.equal(results[1].value, 'next');
});

test('cancels queued tasks and waits for in-flight tasks to settle', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 2 });
    const controller = new AbortController();
    const started = [];
    const aborted = [];
    const signals = [];
    const rejecters = new Map();
    let scheduleSettled = false;

    const hang = id => signal => {
        started.push(id);
        signals.push([id, signal]);
        return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
                aborted.push(id);
                rejecters.set(id, reject);
            }, { once: true });
        });
    };

    const pending = scheduler.schedule([
        { id: 'one', keys: ['a'], run: hang('one') },
        { id: 'two', keys: ['b'], run: hang('two') },
        { id: 'three', keys: ['a'], run: hang('three') }
    ], { signal: controller.signal });
    pending.then(() => { scheduleSettled = true; }, () => { scheduleSettled = true; });

    await delay(5);
    assert.deepEqual(started, ['one', 'two']);

    controller.abort();
    await delay(0);

    assert.equal(scheduleSettled, false);
    assert.deepEqual(aborted, ['one', 'two']);
    assert.deepEqual(started, ['one', 'two']);
    assert.ok(signals.every(([, signal]) => signal.aborted));

    rejecters.get('one')(new Error('aborted'));
    rejecters.get('two')(new Error('aborted'));

    const results = await pending;
    assert.equal(scheduleSettled, true);
    assert.deepEqual(results.map(result => result.id), ['one', 'two', 'three']);
    assert.deepEqual(results.map(result => result.status), ['cancelled', 'cancelled', 'cancelled']);
    assert.equal(results[2].value, undefined);
});

test('keeps a resolved in-flight task successful when cancellation arrives during its finalization', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 1 });
    const controller = new AbortController();
    let resolveTask;
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const pending = scheduler.schedule([
        { id: 'completed', keys: ['a'], run: () => new Promise(resolve => {
            resolveTask = resolve;
            markStarted();
        }) },
        { id: 'queued', keys: ['b'], run: async () => 'must not start' }
    ], { signal: controller.signal });

    await started;
    controller.abort();
    resolveTask('finished');
    const results = await pending;

    assert.deepEqual(results.map(result => result.status), ['success', 'cancelled']);
    assert.equal(results[0].value, 'finished');
    assert.equal(results[1].value, undefined);
});

test('cancels every task without starting any when the signal is already aborted', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 2 });
    const controller = new AbortController();
    controller.abort();
    let started = 0;
    const results = await scheduler.schedule([
        { id: 'a', keys: [], run: async () => { started += 1; return 1; } },
        { id: 'b', keys: [], run: async () => { started += 1; return 2; } }
    ], { signal: controller.signal });
    assert.equal(started, 0);
    assert.deepEqual(results.map(result => result.status), ['cancelled', 'cancelled']);
});

test('resolves an empty task list without scheduling anything', async () => {
    const scheduler = new TaskScheduler({ maxParallel: 2 });
    assert.deepEqual(await scheduler.schedule([]), []);
});

test('rejects invalid maxParallel values', () => {
    assert.throws(() => new TaskScheduler({ maxParallel: 0 }), RangeError);
    assert.throws(() => new TaskScheduler({ maxParallel: -2 }), RangeError);
    assert.throws(() => new TaskScheduler({ maxParallel: 1.5 }), RangeError);
    assert.throws(() => new TaskScheduler({ maxParallel: Number.NaN }), RangeError);
    assert.throws(() => new TaskScheduler({ maxParallel: Number.POSITIVE_INFINITY }), RangeError);
    assert.equal(new TaskScheduler({ maxParallel: 3 }).maxParallel, 3);
    assert.equal(new TaskScheduler().maxParallel, 1);
});
