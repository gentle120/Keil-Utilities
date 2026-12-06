const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');

const calls = [];
let clipboard = '';
let info = [];
const vscode = {
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    commands: {
        executeCommand: async (...args) => { calls.push(args); },
    },
    env: {
        clipboard: { writeText: async text => { clipboard = text; } },
    },
    window: {
        showErrorMessage: message => { calls.push(['error', message]); },
        showInformationMessage: message => { info.push(message); },
    },
    workspace: {
        getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    },
};

const navigation = (() => {
    const originalLoad = Module._load;
    try {
        Module._load = function (request, parent, isMain) {
            return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
        };
        return require('../out/src/handlers/navigationHandlers');
    } finally {
        Module._load = originalLoad;
    }
})();

function handlers(overrides = {}) {
    const source = { path: 'C:\\project\\src\\main.c', name: 'main.c' };
    const target = { name: 'Debug', groups: [{ files: [source] }] };
    return navigation.createNavigationHandlers({
        current: () => ({ project: { path: 'C:\\project\\demo.uvprojx' }, target }),
        sourceRef: () => ({ group: 0, file: 0 }),
        t: key => key,
        ...overrides,
    });
}

test('open and revealSource project through the active snapshot', async () => {
    calls.length = 0;
    const table = handlers();
    await table.open({ value: '1:0:0' }, true);
    await table.revealSource({ value: '1:0:0' }, true);
    assert.deepEqual(calls[0], ['vscode.open', { scheme: 'file', fsPath: 'C:\\project\\src\\main.c' },
        { preserveFocus: true, preview: false }]);
    assert.deepEqual(calls[1], ['revealFileInOS', { scheme: 'file', fsPath: 'C:\\project\\src\\main.c' }, undefined]);
});

test('a stale or unknown source ref ends without opening anything', async () => {
    calls.length = 0;
    const table = handlers({ sourceRef: () => undefined });
    const result = await table.open({ value: 'stale' }, true);
    assert.equal(result, false);
    assert.deepEqual(calls, []);
});

test('copyArtifactPath writes the exact artifact path', async () => {
    clipboard = '';
    info = [];
    const table = handlers();
    const result = await table.copyArtifactPath({ value: 'C:\\project\\out\\demo.hex' }, true);
    assert.equal(result, true);
    assert.equal(clipboard, 'C:\\project\\out\\demo.hex');
    assert.deepEqual(info, ['artifactPathCopied']);
});

test('artifact navigation refuses a path outside the active output mirror', async () => {
    calls.length = 0;
    const table = handlers();
    const result = await table.openArtifact({ value: 'C:\\outside\\demo.hex' }, true);
    assert.equal(result, false);
    assert.deepEqual(calls, []);
});

test('source navigation reports failure instead of claiming the file opened', async () => {
    calls.length = 0;
    const original = vscode.commands.executeCommand;
    vscode.commands.executeCommand = async (...args) => {
        calls.push(args);
        throw new Error('editor unavailable');
    };
    try {
        const table = handlers();
        const result = await table.open({ value: '1:0:0' }, true);
        assert.equal(result, false);
        assert(calls.some(call => call[0] === 'error'));
    } finally {
        vscode.commands.executeCommand = original;
    }
});