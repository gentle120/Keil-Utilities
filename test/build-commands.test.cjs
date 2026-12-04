const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const vscode = {};
const originalLoad = Module._load;
let readNativeTargetOptions, nativeTargetChanges, parseXml, element;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    ({ readNativeTargetOptions, nativeTargetChanges } = require('../out/src/nativeTargetOptions'));
    ({ parseXml, element } = require('../out/src/keilXml'));
} finally {
    Module._load = originalLoad;
}

const template = fs.readFileSync(path.join(__dirname, '..', 'res', 'template', 'ARM.uvprojx'), 'utf8');
const settings = element(parseXml(template), 'Targets', 'Target', 'TargetOption');
const arch = { product: 'ARM', target: 'TargetArmAds', assembler: 'Aads' };

test('reads the first before and after build commands from a fresh template', () => {
    const { commands } = readNativeTargetOptions(settings, arch);
    const byId = new Map(commands.map(field => [field.id, field.value]));
    assert.equal(byId.get('beforeBuildEnabled'), false);
    assert.equal(byId.get('beforeBuildCommand'), '');
    assert.equal(byId.get('afterBuildEnabled'), false);
    assert.equal(byId.get('afterBuildCommand'), '');
});

test('a build command change only rewrites its own field', () => {
    const changes = nativeTargetChanges(settings, arch, { beforeBuildCommand: 'python pre.py' });
    const touched = [...changes.values()].flatMap(fields => Object.keys(fields));
    assert.deepEqual(touched, ['UserProg1Name']);
    assert.equal([...changes.values()][0].UserProg1Name, 'python pre.py');
});

test('rejects a build command containing control characters', () => {
    assert.throws(() => nativeTargetChanges(settings, arch, { beforeBuildCommand: 'bad\u0001cmd' }));
});
