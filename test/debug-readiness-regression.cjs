const assert = require('node:assert/strict');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { keilPathKey } = require('../out/src/KeilProjectDocument');

test('resolved Debug and Attach bindings only report readiness for an observed executable', () => {
    const directory = path.join(os.tmpdir(), 'keil-debug-readiness');
    const project = { path: path.join(directory, 'Board.uvprojx') };
    const target = { name: 'Debug', executable: path.join(directory, 'Objects', 'Board.axf') };
    const custom = path.join(directory, 'Objects', 'Board.elf');
    const launch = { type: 'cortex-debug', request: 'launch', name: 'Launch board', executable: custom };
    const attach = { type: 'cortex-debug', request: 'attach', name: 'Attach board',
        executable: '${workspaceFolder}/Objects/Board.axf' };
    const file = fsPath => ({ fsPath, scheme: 'file' });
    const vscode = {
        Uri: { file },
        extensions: { getExtension: id => id === 'marus25.cortex-debug' ? {} : undefined },
        workspace: {
            workspaceFile: file(path.join(directory, 'Test.code-workspace')),
            getWorkspaceFolder: () => ({ name: 'Board', index: 0, uri: file(directory) }),
            getConfiguration: () => ({ inspect: () => ({ workspaceFolderValue: [launch], workspaceValue: [attach] }) })
        }
    };
    let readTargetDebugStatus;
    const load = Module._load;
    try {
        Module._load = function (request, ...args) {
            return request === 'vscode' ? vscode : load.call(this, request, ...args);
        };
        ({ readTargetDebugStatus } = require('../out/src/cortexDebug'));
    } finally {
        Module._load = load;
    }

    const key = request => `keilUtility.debugBinding:${JSON.stringify([keilPathKey(project.path), target.name, request])}`;
    const saved = new Map([
        [key('launch'), { kind: 'launch', scope: 'folder', name: launch.name }],
        [key('attach'), { kind: 'launch', scope: 'workspace', name: attach.name }]
    ]);
    const status = (request, artifacts) => readTargetDebugStatus(project, target, request, {
        get: key => saved.get(key)
    }, artifacts, key => key);

    assert.deepEqual(status('launch', [target.executable]), {
        profile: 'Launch board', source: 'folder', reason: 'debugArtifactUnverified'
    }, 'the active-target file cannot verify a different configured executable or block its Launch action');
    assert.deepEqual(status('launch', [target.executable, custom]), {
        profile: 'Launch board', source: 'folder'
    }, 'the exact observed custom file verifies the binding');
    assert.deepEqual(status('attach', [target.executable, custom]), {
        profile: 'Attach board', source: 'workspace', reason: 'debugArtifactUnverified'
    }, 'VS Code still resolves the variable on Attach');
});
