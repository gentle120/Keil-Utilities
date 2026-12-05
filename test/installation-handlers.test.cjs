const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createInstallationHandlers } = require('../out/src/handlers/installationHandlers');

function handlers(overrides = {}) {
    const calls = [];
    const host = {
        configure: async (fromView, revision) => { calls.push(['configure', fromView, revision]); },
        detect: async () => { calls.push(['detect']); },
        openSettings: async () => { calls.push(['settings']); },
        ...overrides,
    };
    return { calls, table: createInstallationHandlers(host) };
}

test('configureInstallation forwards the view origin and revision', async () => {
    const { calls, table } = handlers();
    assert.equal(await table.configureInstallation({ revision: 7 }, true), true);
    assert.deepEqual(calls, [['configure', true, 7]]);
});

test('detectInstallation propagates the host guidance error', async () => {
    const { table } = handlers({
        detect: async () => { throw new Error('keilMissing'); },
    });
    await assert.rejects(() => table.detectInstallation({}, false), /keilMissing/);
});

test('settings opens the extension settings through the host', async () => {
    const { calls, table } = handlers();
    assert.equal(await table.settings({}, false), true);
    assert.deepEqual(calls, [['settings']]);
});