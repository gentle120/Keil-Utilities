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

test('flash tool auto-detect tolerates a null path setting', async () => {
    const Module = require('node:module');
    const updates = [];
    const vscodeMock = {
        workspace: {
            getConfiguration: () => ({
                get: (key, fallback) => key === 'openocdPath' ? null : fallback,
                update: async (key, value) => { updates.push([key, value]); }
            })
        },
        ConfigurationTarget: { Global: 1 }
    };
    const modulePath = require.resolve('../out/src/features/installation');
    delete require.cache[modulePath];
    const original = Module._load;
    let feature;
    try {
        Module._load = function (request, parent, isMain) {
            if (request === 'vscode') return vscodeMock;
            if (request === '../nativeFlash' || request.endsWith('/nativeFlash')) {
                return { resolveNativeFlashExecutable: async () => undefined };
            }
            return original.call(this, request, parent, isMain);
        };
        feature = require(modulePath);
    } finally {
        Module._load = original;
    }
    const host = {
        windows: true, output: { appendLine() {} }, extensionId: 'keil-utility', installSetting: 'installDirectory',
        isDisposed: () => false, uv4: () => undefined, setUv4() {}, syncCpp: async () => {}, t: key => key
    };
    await new feature.Installation(host).autoDetectFlashTools();
    assert.deepEqual(updates, []);
});