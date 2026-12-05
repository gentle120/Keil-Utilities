const assert = require('node:assert/strict');
const { test } = require('node:test');

const { CommandRouter } = require('../out/src/controllers/commandRouter');

const message = action => ({ action });
const fromView = true;

test('routes a known action and returns its boolean result', async () => {
    const router = new CommandRouter({ output: () => true });
    assert.deepEqual(await router.dispatch(message('output'), fromView), { value: true });
});

test('a handled action with no boolean result still ends dispatch', async () => {
    const router = new CommandRouter({ output: () => undefined });
    assert.deepEqual(await router.dispatch(message('output'), fromView), { value: undefined });
});

test('returns undefined for an unhandled action', async () => {
    const router = new CommandRouter({ output: () => true });
    assert.equal(await router.dispatch(message('build'), fromView), undefined);
    assert.equal(router.has('output'), true);
    assert.equal(router.has('build'), false);
});

test('later tables do not override earlier handlers', async () => {
    const router = new CommandRouter({ output: () => true }, { output: () => false });
    assert.deepEqual(await router.dispatch(message('output'), fromView), { value: true });
});