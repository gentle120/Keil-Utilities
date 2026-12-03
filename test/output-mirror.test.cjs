const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');

const settings = {};
const vscode = {
    workspace: {
        getConfiguration: () => ({
            get: (key, fallback) => Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback
        })
    }
};

const originalLoad = Module._load;
let outputMirror;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    outputMirror = require('../out/src/outputMirror');
} finally {
    Module._load = originalLoad;
}

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-mirror-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const project = { path: path.join(root, 'demo.uvprojx') };
    const target = { name: 'Release Board' };
    const directory = outputMirror.mirrorDirectory(project, target);
    await fs.mkdir(directory, { recursive: true });
    return { root, project, target, directory };
}

test('accepts only regular files inside the active target output mirror', async t => {
    const { root, project, target, directory } = await fixture(t);
    const artifact = path.join(directory, 'demo.hex');
    const outside = path.join(root, 'demo.hex');
    await fs.writeFile(artifact, 'hex');
    await fs.writeFile(outside, 'hex');

    assert.equal(outputMirror.isOutputArtifact(project, target, artifact), true);
    assert.equal(outputMirror.isOutputArtifact(project, target, outside), false);
    assert.equal(outputMirror.isOutputArtifact(project, target, path.join(directory, 'missing.hex')), false);
    assert.equal(outputMirror.isOutputArtifact(project, target, directory), false);
    assert.equal(outputMirror.isOutputArtifact(project, target, path.join(directory, '..', 'demo.hex')), false);
});

test('mirror failures are reported without failing the build', async t => {
    const { root, project, target } = await fixture(t);
    const known = path.join(root, 'known.hex');
    const missing = path.join(root, 'missing.hex');
    await fs.writeFile(known, 'hex');

    const result = await outputMirror.mirrorArtifacts(project, target, [known, missing]);
    assert.equal(result.copied.length, 1);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], /missing\.hex/);
    await fs.stat(path.join(result.directory, 'known.hex'));
});

test('mirror can be disabled without touching the output directory', async t => {
    const { root, project, target, directory } = await fixture(t);
    const known = path.join(root, 'known.hex');
    await fs.writeFile(known, 'hex');
    settings.outputMirror = false;
    try {
        const result = await outputMirror.mirrorArtifacts(project, target, [known]);
        assert.deepEqual(result, { directory, copied: [], failures: [] });
        await assert.rejects(fs.stat(path.join(directory, 'known.hex')));
    } finally {
        delete settings.outputMirror;
    }
});
