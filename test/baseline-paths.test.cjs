const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const Module = require('node:module');

const vscode = {};
const originalLoad = Module._load;
let baselineFiles;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    ({ baselineFiles } = require('../out/src/buildReportData'));
} finally {
    Module._load = originalLoad;
}

const target = { name: 'Release' };

test('same-named projects in different folders get separate delta baselines', () => {
    const dir = path.join('storage', 'builds');
    const first = baselineFiles(dir, { path: path.join('a', 'demo.uvprojx') }, target);
    const second = baselineFiles(dir, { path: path.join('b', 'demo.uvprojx') }, target);
    assert.notEqual(first.file, second.file);
    assert.equal(first.legacy, second.legacy);
});

test('the same project path maps to one stable baseline', () => {
    const dir = path.join('storage', 'builds');
    const project = { path: path.join('a', 'demo.uvprojx') };
    assert.deepEqual(baselineFiles(dir, project, target), baselineFiles(dir, project, target));
});

test('baseline file names stay inside the builds directory', () => {
    const dir = path.join('storage', 'builds');
    const { file } = baselineFiles(dir, { path: path.join('a', 'demo.uvprojx') }, { name: '../evil name' });
    assert.equal(path.dirname(file), dir);
});
