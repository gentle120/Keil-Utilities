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

test('choosing a valid installation resumes the pending operation, cancelling does not', async t => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const root = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'ku-install-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const executable = path.join(root, 'UV4.exe');
    await fs.writeFile(executable, '');
    let configured = path.join(root, 'missing');
    let accept = false;
    const vscode = {
        workspace: { getConfiguration: () => ({ get: () => configured, update: async (_, value) => { configured = value; } }) },
        Uri: { file: fsPath => ({ scheme: 'file', fsPath }) }, ConfigurationTarget: { Global: 1 },
        window: { showWarningMessage: async (_, action) => action, showOpenDialog: async () => accept ? [vscode.Uri.file(root)] : undefined }
    };
    const Module = require('node:module');
    const load = Module._load;
    const id = require.resolve('../out/src/features/installation');
    delete require.cache[id];
    let Installation;
    try {
        Module._load = function (name, ...args) {
            if (name === 'vscode') return vscode;
            if (name === '../nativeFlash') return {};
            return load.call(this, name, ...args);
        };
        ({ Installation } = require(id));
    } finally { Module._load = load; }
    const feature = new Installation({ windows: true, isDisposed: () => false, output: { appendLine() {} },
        t: key => key, uv4: () => undefined, setUv4() {}, syncCpp: async () => {} });
    assert.equal(await feature.find(), undefined);
    accept = true;
    assert.equal(await feature.find(), executable);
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
