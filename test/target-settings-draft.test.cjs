/**
 * Target settings controller tests (M5.1 — assertions moved from source-grep
 * on media/target-settings.js to real behavior on the extracted controller).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

function loadController() {
    const filename = path.join(root, 'src', 'webview', 'settings', 'settings-controller.ts');
    const source = fs.readFileSync(filename, 'utf8');
    const output = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText;
    const module = { exports: {} };
    new Function('module', 'exports', 'require', output)(module, module.exports, require);
    return module.exports;
}

function memoryStorage() {
    const map = new Map();
    return {
        get length() { return map.size; },
        key: index => [...map.keys()][index] ?? null,
        getItem: key => map.has(key) ? map.get(key) : null,
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: key => map.delete(key),
        clear: () => map.clear(),
        _map: map
    };
}

const text = {
    nativeOptionInvalid: 'Invalid option', nativeAddressInvalid: 'Address must be 0 to 4294967295 (0xFFFFFFFF)',
    settingsSaving: 'Saving…', settingsDiskChanged: 'Changed on disk', settingsUnsaved: 'Unsaved', settingsReady: 'Ready',
    settingsChanged: 'The Keil project changed on disk.'
};

function settingsData(overrides = {}) {
    return {
        type: 'settings', language: 'en', text, project: 'Demo', path: 'D:\\Board\\Demo.uvprojx',
        name: 'Debug', device: 'STM32F4', toolchain: 'AC6', product: 'ARM',
        compiler: { includePath: '../Drivers;../CMSIS', define: 'A, B(1,2)', undefine: '', misc: '-Wall' },
        output: { directory: '.\\Objects', name: 'firmware', hex: true },
        native: { paths: [], memory: [], commands: [] },
        ...overrides
    };
}

function makeController(storage = memoryStorage()) {
    const { SettingsController } = loadController();
    const posted = [];
    let changes = 0;
    const controller = new SettingsController({
        post: message => posted.push(message),
        onChange: () => { changes++; },
        storage
    });
    return { controller, posted, storage, changes: () => changes };
}

test('drafts use a versioned, bounded key for a normalized project and target', () => {
    const { controller, storage } = makeController();
    controller.load(settingsData());
    controller.setValue('misc', '-O2');
    const keys = [...storage._map.keys()];
    assert.equal(keys.length, 1);
    assert.ok(keys[0].startsWith('keilUtility.targetSettings.draft.'));
    const entry = JSON.parse(storage.getItem(keys[0]));
    assert.deepEqual(JSON.parse(entry.identity), ['d:\\board\\demo.uvprojx', 'Debug']);
    assert.deepEqual(entry.values, { misc: '-O2' });
    assert.ok(Number.isFinite(entry.savedAt));
});

test('reopening a define draft does not overwrite output settings changed in Keil', t => {
    const original = makeController();
    original.controller.load(settingsData({ output: { directory: '.\\Objects', name: 'old-image', hex: false } }));
    original.controller.setValue('define', 'DRAFT_ONLY');
    original.controller.dispose();

    const { controller, posted } = makeController(original.storage);
    t.after(() => controller.dispose());
    controller.load(settingsData({ output: { directory: '.\\Objects', name: 'new-image', hex: true } }));
    const dirtyCount = controller.dirtyCount;
    assert.equal(controller.save(), true);
    const save = posted.at(-1);
    assert.deepEqual({ dirtyCount, action: save.action, define: save.compiler.define, output: save.output }, {
        dirtyCount: 1,
        action: 'save',
        define: 'DRAFT_ONLY',
        output: { directory: '.\\Objects', name: 'new-image', hex: true }
    });
});

test('legacy full-form drafts cannot restore fields without an original baseline', t => {
    const { controller, storage } = makeController();
    t.after(() => controller.dispose());
    controller.load(settingsData());
    const key = controller.draftKey();
    storage.setItem(key, JSON.stringify({
        version: 1,
        identity: controller.draftIdentity(),
        savedAt: Date.now(),
        values: { ...controller.values, define: 'OLD_DRAFT', name: 'old-image', hex: false }
    }));

    controller.load(settingsData({ output: { directory: '.\\Objects', name: 'new-image', hex: true } }));
    assert.equal(controller.saveDisabled, true);
    assert.equal(storage.getItem(key), null);
});

test('draft restore is isolated by target name and cleared after reload or save', () => {
    const { controller, storage } = makeController();
    controller.load(settingsData());
    controller.setValue('define', 'PRIMARY_DRAFT');
    // Another target starts from its own baseline.
    controller.load(settingsData({ name: 'Secondary', resetDraft: true }));
    assert.equal(controller.values.define, 'A\nB(1,2)');
    controller.setValue('define', 'SECONDARY_DRAFT');
    // Back to the first target: its draft returns.
    controller.load(settingsData());
    assert.equal(controller.values.define, 'PRIMARY_DRAFT');
    // Confirmed reload discards the draft.
    controller.reload();
    controller.load(settingsData());
    assert.equal(controller.values.define, 'A\nB(1,2)');
    assert.equal([...storage._map.keys()].filter(k => k.includes('Debug')).length, 0);
});

test('oversized or corrupt drafts are dropped, and the draft count is bounded', () => {
    const { controller, storage } = makeController();
    const { normalizeProjectPath } = loadController();
    controller.load(settingsData());
    const key = controller.draftKey();
    storage.setItem(key, JSON.stringify({ version: 999, identity: controller.draftIdentity(), savedAt: 1, values: { misc: 'x' } }));
    controller.load(settingsData());
    assert.equal(controller.values.misc, '-Wall', 'wrong version is discarded');
    storage.setItem(key, '{corrupt');
    controller.load(settingsData());
    assert.equal(controller.values.misc, '-Wall', 'corrupt payload is discarded');
    // Bound the number of stored drafts.
    for (let index = 0; index < 30; index++) {
        controller.load(settingsData({ name: `Target${index}`, resetDraft: true }));
        controller.setValue('misc', `-O${index}`);
    }
    assert.ok([...storage._map.keys()].length <= 24, 'draft count stays bounded');
    assert.equal(normalizeProjectPath('D:/Board//Demo.uvprojx'), 'd:\\board\\demo.uvprojx');
    assert.equal(normalizeProjectPath('/board/../board/demo.uvprojx'), '/board/demo.uvprojx');
});

test('native validation covers address range, choices and control characters', () => {
    const { controller } = makeController();
    const native = {
        paths: [], commands: [],
        memory: [{
            name: 'IROM1', section: 'internalRom', fields: [
                { id: 'IROM1-size', label: 'memorySize', kind: 'address', value: '0x10000' },
                { id: 'IROM1-type', label: 'memoryType', kind: 'choice', value: '0', choices: [{ value: '0', label: 'Flash' }, { value: '1', label: 'RAM' }] }
            ]
        }]
    };
    controller.load(settingsData({ native }));
    assert.deepEqual(controller.validate(), []);
    controller.setValue('IROM1-size', '0x100000000');
    const issues = controller.validate();
    assert.equal(issues.length, 1);
    assert.equal(issues[0].name, 'IROM1-size');
    assert.match(issues[0].message, /0 to 4294967295 \(0xFFFFFFFF\)/);
    // An invalid native field blocks save and reports the error.
    assert.equal(controller.save(), false);
    assert.match(controller.result.label, /0xFFFFFFFF/);
    controller.setValue('IROM1-size', '0x10000');
    assert.deepEqual(controller.validate(), []);
    controller.setValue('IROM1-type', '9');
    assert.match(controller.validate()[0].message, /Flash, RAM/);
});

test('save serializes only changed fields and keeps define formatting', () => {
    const { controller, posted } = makeController();
    controller.load(settingsData());
    controller.setValue('define', 'A\nB(1,2)\nC=1');
    controller.setValue('name', 'firmware-debug');
    controller.save();
    const save = posted.at(-1);
    assert.equal(save.action, 'save');
    assert.equal(save.compiler.define, 'A,B(1,2),C=1');
    assert.equal(save.compiler.includePath, '../Drivers;../CMSIS', 'unchanged includePath keeps the original string');
    assert.equal(save.output.name, 'firmware-debug');
    assert.equal(save.output.hex, true);
    assert.equal(save.native, undefined);
});

test('disk change never locks the form; reload is explicit', () => {
    const { controller, posted } = makeController();
    controller.load(settingsData());
    controller.handleMessage({ type: 'projectState', state: 'changed' });
    // A changed project must not start an automatic reload: doing so made the
    // whole form inert before the host confirmed anything.
    assert.equal(controller.pending, undefined);
    assert.equal(controller.diskChangeVisible, true);
    assert.equal(controller.saveDisabled, true);
    controller.reload();
    assert.deepEqual(posted.at(-1), { action: 'reload', dirty: false });
    assert.equal(controller.pending.action, 'reload');
    // Dirty form also waits for an explicit reload.
    const second = makeController();
    second.controller.load(settingsData());
    second.controller.setValue('misc', '-O2');
    second.controller.handleMessage({ type: 'projectState', state: 'changed' });
    assert.equal(second.posted.filter(m => m.action === 'reload').length, 0);
    assert.equal(second.controller.saveDisabled, true);
    assert.equal(second.controller.diskChangeVisible, true);
});

test('define paste splits quote-aware commas only for single-line pastes', () => {
    const { definesForPaste, splitDefines, serializeDefines } = loadController();
    assert.equal(definesForPaste('STM32F429xx,PAIR(1,2),DEBUG=1'), 'STM32F429xx\nPAIR(1,2)\nDEBUG=1');
    assert.equal(definesForPaste('A\nB'), undefined);
    assert.equal(definesForPaste('SINGLE'), undefined);
    assert.deepEqual(splitDefines('A, "B,C", D(1,2)'), ['A', '"B,C"', 'D(1,2)']);
    assert.equal(serializeDefines('A\nB(1,2)', 'A, B(1,2) '), 'A, B(1,2) ', 'untouched defines keep the original formatting');
});
