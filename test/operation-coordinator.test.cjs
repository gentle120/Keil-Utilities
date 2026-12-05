const assert = require('node:assert/strict');
const { test } = require('node:test');

const { OperationCoordinator, OperationBusyError, OperationCancelledError } =
    require('../out/src/services/OperationCoordinator');

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

test('rejects a duplicate key unless queueing is requested', async () => {
    const coordinator = new OperationCoordinator();
    const gate = deferred();
    const first = coordinator.run('project:a', 'build', () => gate.promise);
    await assert.rejects(
        coordinator.run('project:a', 'flash', async () => undefined),
        error => error instanceof OperationBusyError && error.action === 'build');
    gate.resolve();
    await first;
});

test('queues duplicate keys in order and drains the queue', async () => {
    const coordinator = new OperationCoordinator();
    const gate = deferred();
    const calls = [];
    const first = coordinator.run('project:a', 'build', async () => {
        calls.push('first:start');
        await gate.promise;
        calls.push('first:end');
    });
    const second = coordinator.run('project:a', 'flash', async () => {
        calls.push('second');
    }, { queue: true });
    await Promise.resolve();
    assert.deepEqual(calls, ['first:start']);
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(calls, ['first:start', 'first:end', 'second']);
    assert.equal(coordinator.isBusy(), false);
});

test('runs a pre-launch build nested inside the active debug operation', async () => {
    const coordinator = new OperationCoordinator();
    let debugHandle;
    let nestedAction;
    const debug = coordinator.run('project:a', 'debug', async () => {
        const result = await coordinator.runNested('project:a', 'build', debugHandle, async signal => {
            nestedAction = 'build';
            assert.equal(signal.aborted, false);
            return 'built';
        });
        assert.equal(result, 'built');
        assert.equal(coordinator.get('project:a').action, 'debug',
            'the debug operation keeps the project slot while its pre-launch task builds');
        return 'started';
    }, { onStart: handle => { debugHandle = handle; } });

    assert.equal(await debug, 'started');
    assert.equal(nestedAction, 'build');
    assert.equal(coordinator.isBusy(), false);
});

test('aborts a nested pre-launch build when its debug parent or task is cancelled', async () => {
    for (const source of ['debug', 'task']) {
        const coordinator = new OperationCoordinator();
        const task = new AbortController();
        let debugHandle;
        const debug = coordinator.run('project:a', 'debug', async () => {
            const nested = coordinator.runNested('project:a', 'build', debugHandle, childSignal =>
                new Promise(resolve => {
                    if (childSignal.aborted) resolve('cancelled');
                    else childSignal.addEventListener('abort', () => resolve('cancelled'), { once: true });
                }), { parents: source === 'task' ? [task.signal] : [] });
            queueMicrotask(() => {
                if (source === 'task') task.abort();
                else debugHandle.controller.abort();
            });
            return nested;
        }, { onStart: handle => { debugHandle = handle; } });

        assert.equal(await debug, 'cancelled', `cancelling ${source} aborts nested build work`);
        assert.equal(coordinator.isBusy(), false);
    }
});

test('allows independent keys to run together', async () => {
    const coordinator = new OperationCoordinator();
    const gate = deferred();
    let started = 0;
    const first = coordinator.run('project:a', 'build', async () => {
        started++;
        await gate.promise;
    });
    const second = coordinator.run('project:b', 'build', async () => {
        started++;
    });
    await second;
    assert.equal(started, 2);
    gate.resolve();
    await first;
});

test('cleans up a rejected start hook without launching or stranding the operation', async () => {
    const coordinator = new OperationCoordinator();
    const failure = new Error('UI update failed');
    let executed = false;

    await assert.rejects(coordinator.run('project:a', 'build', async () => {
        executed = true;
    }, { onStart: () => { throw failure; } }), error => error === failure);

    assert.equal(executed, false);
    assert.equal(coordinator.isBusy(), false);
    assert.equal(coordinator.get('project:a'), undefined);
});

test('cancels a queued operation when its parent aborts', async () => {
    const coordinator = new OperationCoordinator();
    const gate = deferred();
    const abort = new AbortController();
    const first = coordinator.run('project:a', 'build', () => gate.promise);
    const queued = coordinator.run('project:a', 'flash', async () => undefined, {
        queue: true,
        parent: abort.signal
    });
    abort.abort();
    await assert.rejects(queued, error => error instanceof OperationCancelledError);
    gate.resolve();
    await first;
});
