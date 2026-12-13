/**
 * Target settings controller tests (M5.1 — assertions moved from source-grep
 * on media/target-settings.js to real behavior on the extracted controller).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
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

test('undo uses acknowledged values, keeps later unrelated changes and refuses conflicts or another target', t => {
    const { controller, posted, storage } = makeController();
    t.after(() => controller.dispose());
    const original = settingsData();
    controller.load(original);
    controller.setValue('define', 'FLAG');
    controller.setValue('hex', false);
    controller.save();
    controller.handleMessage({ type: 'result', label: 'failed' });
    assert.deepEqual(controller.history, []);
    controller.save();
    controller.setValue('define', 'NEWER');
    const saved = { ...original, compiler: { ...original.compiler, define: 'FLAG' }, output: { ...original.output, hex: false } };
    controller.handleMessage({ type: 'result', success: true, settings: saved });
    const change = controller.history[0];
    assert.deepEqual(change.fields, [
        { id: 'define', before: 'A, B(1,2)', after: 'FLAG' },
        { id: 'hex', before: true, after: false }
    ]);
    assert.equal(controller.undo(change), false, 'an unsaved draft takes precedence');
    controller.revertAll();
    controller.handleMessage({ type: 'projectState', state: 'changed' });
    assert.equal(controller.undo(change), false);
    controller.load({ ...saved, name: 'Other' });
    assert.deepEqual(controller.history, []);
    assert.equal(controller.undo(change), false);
    controller.load({ ...saved, compiler: { ...saved.compiler, define: 'EXTERNAL' } });
    assert.equal(controller.undo(controller.history[0]), false);
    assert.equal(posted.filter(message => message.action === 'save').length, 2);
    const reopened = makeController(storage);
    t.after(() => reopened.controller.dispose());
    reopened.controller.load({ ...saved, output: { ...saved.output, name: 'external-output' } });
    assert.equal(reopened.controller.undo(reopened.controller.history[0]), true);
    assert.deepEqual(reopened.posted.at(-1), {
        action: 'save', compiler: original.compiler, output: { ...original.output, name: 'external-output' }
    });
    reopened.controller.handleMessage({ type: 'result', conflict: true });
    assert.equal(reopened.controller.values.define, 'FLAG');
    assert.equal(reopened.controller.dirtyCount, 0);
});

test('favorites, tab position and filters reopen only on the same target and toolchain', t => {
    const { controller, storage, posted } = makeController();
    t.after(() => controller.dispose());
    controller.load(settingsData());
    controller.toggleFavorite('define');
    controller.toggleFavorite('unknown');
    controller.selectTab('compiler');
    controller.rememberScroll('compiler', 157);
    controller.setRegionFilter(true);
    controller.setMacroFilter('flag');
    const reopened = makeController(storage);
    t.after(() => reopened.controller.dispose());
    reopened.controller.load(settingsData());
    assert.deepEqual(reopened.controller.favorites, ['define']);
    assert.equal(reopened.controller.activeTab, 'compiler');
    assert.equal(reopened.controller.scrollFor('compiler'), 157);
    assert.equal(reopened.controller.enabledRegionsOnly, true);
    assert.equal(reopened.controller.macroFilter, 'flag');
    reopened.controller.load(settingsData({ toolchain: 'AC5' }));
    assert.deepEqual(reopened.controller.favorites, []);
    assert.equal(reopened.controller.enabledRegionsOnly, false);
    assert.equal(reopened.controller.scrollFor('compiler'), 0);
    assert.equal(reopened.controller.macroFilter, '');
    assert.deepEqual(posted, []);
});

test('optimization presets use only supported compiler fields and preserve unrelated switches', t => {
    const { controller } = makeController();
    t.after(() => controller.dispose());
    const data = toolchain => settingsData({ toolchain, native: {
        paths: [], memory: [], commands: [], compiler: [
            { id: `${toolchain}-Optim`, label: 'compilerOptimization', kind: 'choice', value: '2',
                choices: ['1', '2', '4', ...(toolchain === 'AC6' ? ['7'] : [])].map(value => ({ value, label: value })) },
            { id: `${toolchain}-wLevel`, label: 'compilerWarnings', kind: 'choice', value: '2', choices: [] },
            ...(toolchain === 'AC5' ? [{ id: 'AC5-oTime', label: 'compilerPriority', kind: 'choice', value: '0',
                choices: [{ value: '0', label: '-Ospace' }, { value: '1', label: '-Otime' }] }] : [])
        ]
    } });
    controller.load(data('AC6'));
    for (const [preset, level] of [['debug', '1'], ['speed', '4'], ['size', '7']]) {
        controller.applyPreset(preset);
        assert.deepEqual(controller.valuesForSave().native, { 'AC6-Optim': level });
    }
    controller.load(data('AC5'));
    controller.applyPreset('speed');
    assert.deepEqual(controller.valuesForSave().native, { 'AC5-Optim': '4', 'AC5-oTime': '1' });
    controller.applyPreset('size');
    assert.deepEqual(controller.valuesForSave().native, { 'AC5-Optim': '4' });
    controller.load(settingsData({ resetDraft: true }));
    controller.applyPreset('size');
    assert.equal(controller.dirtyCount, 0);
});

test('path operations preserve search order and detect equivalent paths without silently dropping raw lines', t => {
    const { controller } = makeController();
    t.after(() => controller.dispose());
    controller.load(settingsData());
    controller.setValue('includePath', '../Drivers\n../CMSIS\n"..\\DRIVERS\\"');
    assert.deepEqual(controller.pathRows('includePath').map(row => row.duplicate), [false, false, true]);
    controller.movePath('includePath', 1, 0);
    controller.removePath('includePath', 2);
    controller.handleMessage({ type: 'picked', field: 'includePath', values: ['../drivers', './A', '.\\B', '.\\a'] });
    assert.equal(controller.valuesForSave().compiler.includePath, '../CMSIS;../Drivers;./A;.\\B');
});

test('macro table edits filtered definitions and adds pasted groups without splitting expressions', t => {
    const { controller } = makeController();
    t.after(() => controller.dispose());
    controller.load(settingsData());
    controller.addMacros('TOKEN="a,b",DEBUG=1\nFN(x,y)=(x==y)\nEMPTY=');
    controller.setMacroFilter('fn(');
    assert.deepEqual(controller.macroRows(), [{ index: 4, name: 'FN(x,y)', value: '(x==y)' }]);
    controller.updateMacro(4, 'EQ(x,y)', '((x)==(y))');
    controller.removeMacro(0);
    assert.equal(controller.valuesForSave().compiler.define, 'B(1,2),TOKEN="a,b",DEBUG=1,EQ(x,y)=((x)==(y)),EMPTY=');
});

async function settingsHost(t) {
    const { SettingsController } = loadController();
    const panels = [];
    const commands = [];
    const copied = [];
    const dialogs = [];
    const edits = [];
    const uri = fsPath => ({ fsPath, toString: () => fsPath });
    const vscode = {
        Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
        workspace: { isTrusted: true, getWorkspaceFolder: () => undefined },
        commands: { executeCommand: async (...args) => commands.push(args) },
        env: { clipboard: { writeText: async value => copied.push(value) } },
        ViewColumn: { Active: 1 },
        window: {
            showOpenDialog: async options => {
                dialogs.push(options);
                return ['A', 'B', 'A'].map(name => ({ scheme: 'file', fsPath: `D:\\Board\\${name}` }));
            },
            createWebviewPanel() {
                const callbacks = {};
                const controller = new SettingsController({
                    post: message => callbacks.receive(message),
                    onChange: () => undefined,
                    storage: memoryStorage()
                });
                const disposable = { dispose() {} };
                panels.push({ callbacks, controller });
                t.after(() => controller.dispose());
                return {
                    visible: true,
                    webview: {
                        cspSource: 'vscode-webview:',
                        asWebviewUri: value => value,
                        onDidReceiveMessage: listener => { callbacks.receive = listener; return disposable; },
                        postMessage: async message => { controller.handleMessage(message); return true; }
                    },
                    onDidChangeViewState: () => disposable,
                    onDidDispose: listener => { callbacks.dispose = listener; return disposable; }
                };
            }
        }
    };
    const filename = require.resolve('../out/src/targetSettings');
    const load = Module._load;
    let host;
    try {
        Module._load = function (request, ...args) {
            return request === 'vscode' ? vscode : load.call(this, request, ...args);
        };
        delete require.cache[filename];
        host = require(filename);
    } finally {
        delete require.cache[filename];
        Module._load = load;
    }
    const data = settingsData();
    const snapshot = { project: { path: data.path, name: data.project }, projectBytes: Buffer.from('fixture') };
    const target = { name: data.name, product: 'ARM', native: data.native, controls: data.compiler, output: data.output };
    host.showTargetSettings(uri('extension'), 'en', {
        loaded: () => ({ snapshot, target }),
        save: async edit => {
            edits.push(edit);
            if (edit.compiler) target.controls = { ...target.controls, ...edit.compiler };
            if (edit.output) target.output = { ...target.output, ...edit.output };
        }
    });
    const [{ callbacks, controller }] = panels;
    await callbacks.receive({ action: 'ready' });
    return { callbacks, controller, host, data, commands, copied, dialogs, snapshot, edits };
}

test('saving an output setting does not normalize untouched compiler text', async t => {
    const { callbacks, data, edits } = await settingsHost(t);
    data.compiler.define = 'A, B(1,2) ';
    await callbacks.receive({ action: 'save', compiler: data.compiler, output: { ...data.output, hex: false } });
    assert.deepEqual(edits, [{ kind: 'settings', output: { ...data.output, hex: false } }]);
    callbacks.dispose();
});

test('panel actions are tied to the active target and only reveal paths issued by the host', async t => {
    const { callbacks, host, commands, copied, snapshot, controller, dialogs } = await settingsHost(t);
    await callbacks.receive({ action: 'compareTargets' });
    await callbacks.receive({ action: 'previewFileOptions' });
    await callbacks.receive({ action: 'copyPath', field: 'project' });
    await callbacks.receive({ action: 'revealPath', field: 'project', path: 'D:\\fake' });
    await callbacks.receive({ action: 'revealPath', field: 'includePath', index: 99, path: 'D:\\fake' });
    assert.deepEqual(copied, [snapshot.project.path]);
    assert.equal(commands[2]?.[1]?.fsPath, snapshot.project.path);
    assert.deepEqual(commands.map(([command]) => command), ['keilUtility.compareTargets', 'keilUtility.previewFileOptions', 'revealFileInOS']);
    await callbacks.receive({ action: 'previewPaths', revision: 7, paths: { directory: 'Objects' } });
    await callbacks.receive({ action: 'copyPath', revision: 6, field: 'directory', index: 0 });
    await callbacks.receive({ action: 'copyPath', revision: 7, field: 'directory', index: 0 });
    assert.deepEqual(copied, [snapshot.project.path, 'D:\\Board\\Objects']);
    await callbacks.receive({ action: 'browse', field: 'includePath' });
    assert.equal(dialogs[0].canSelectMany, true);
    assert.equal(controller.values.includePath, '../Drivers\n../CMSIS\n.\\A\n.\\B');
    host.notifyTargetSettings(snapshot, 'Other');
    await callbacks.receive({ action: 'compareTargets' });
    await callbacks.receive({ action: 'previewFileOptions' });
    assert.equal(commands.length, 3);
    callbacks.dispose();
});

test('an unsaved compiler path guards only its loaded target and stops guarding after reverting or closing the panel', async t => {
    const { callbacks, controller, host, data } = await settingsHost(t);
    const draft = (project, target) => host.hasUnsavedBuildSettings?.(project, target) ?? false;
    assert.equal(draft(data.path, data.name), false);
    controller.setValue('includePath', '../Drivers\n../CMSIS\n../bsp/inc');
    assert.equal(draft(data.path, data.name), true, 'the host sees the unsaved search path before building');
    assert.equal(draft(data.path, 'Release'), false);
    assert.equal(draft('Other.uvprojx', data.name), false);
    controller.revert('includePath');
    assert.equal(draft(data.path, data.name), false);
    controller.setValue('includePath', '../bsp/inc');
    callbacks.dispose();
    assert.equal(draft(data.path, data.name), false);
});

test('compiler drafts reject invalid choices and cannot cross from AC6 to AC5 on the same target', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { controller, posted } = makeController();
    t.after(() => controller.dispose());
    const data = toolchain => settingsData({ toolchain, compiler: undefined, native: {
        paths: [], memory: [], commands: [],
        compiler: [{ id: `${toolchain}-Optim`, label: 'Optimization', value: '1', kind: 'choice',
            choices: [{ value: '1', label: '-O0' }, { value: '3', label: '-O2' }] }]
    } });
    controller.load(data('AC6'));
    assert(controller.visibleTabs().includes('compiler'));
    controller.setValue('AC6-Optim', '99');
    t.mock.timers.tick(250);
    assert.equal(controller.save(), false);
    assert.equal(controller.activeTab, 'compiler');
    assert.match(controller.issueFor('AC6-Optim'), /Invalid option/);
    controller.revert('AC6-Optim');
    assert.equal(controller.dirtyCount, 0);
    controller.setValue('AC6-Optim', '3');
    controller.load(data('AC5'));
    t.mock.timers.tick(250);
    assert.equal(controller.values['AC5-Optim'], '1');
    assert(!Object.hasOwn(controller.values, 'AC6-Optim'));
    assert(!posted.some(message => message.action === 'save'));
});

test('setting search resolves displayed names, Keil tags, compiler flags and target values', t => {
    const { controller } = makeController();
    t.after(() => controller.dispose());
    controller.load(settingsData({
        native: {
            paths: [{ id: 'listingDirectory', label: 'listingDirectory', kind: 'directory', value: '.\\Listings\\' }],
            commands: [],
            compiler: [
                { id: 'AC6-Optim', label: 'compilerOptimization', kind: 'choice', value: '7',
                    choices: [{ value: '7', label: '-Oz' }] },
                { id: 'AC6-v6Lang', label: 'compilerLanguageC', kind: 'choice', value: '3',
                    choices: [{ value: '3', label: 'C99' }] },
                { id: 'AC6-wLevel', label: 'compilerWarnings', kind: 'choice', value: '2',
                    choices: [{ value: '2', label: 'compilerAllWarnings' }] },
                { id: 'AC6-useUlib', label: 'compilerMicroLib', kind: 'boolean', value: false }
            ],
            memory: [
                { name: 'ROM1', section: 'externalRom', fields: [
                    { id: 'ROM1-start', label: 'memoryStart', kind: 'address', value: '0x0' },
                    { id: 'ROM1-enabled', label: 'memoryEnabled', kind: 'boolean', value: false },
                    { id: 'ROM1-size', label: 'memorySize', kind: 'address', value: '0x10000' }
                ] },
                { name: 'IROM1', section: 'internalRom', fields: [
                    { id: 'IROM1-enabled', label: 'memoryEnabled', kind: 'boolean', value: true },
                    { id: 'IROM1-size', label: 'memorySize', kind: 'address', value: '0x80000' }
                ] }
            ]
        }
    }));
    assert.equal(controller.findSettings('-Oz')[0].id, 'AC6-Optim');
    assert.equal(controller.findSettings('C99')[0].id, 'AC6-v6Lang');
    assert.equal(controller.findSettings('all warnings')[0].id, 'AC6-wLevel');
    assert.equal(controller.findSettings('__MICROLIB')[0].id, 'AC6-useUlib');
    assert.equal(controller.findSettings('ROM1-start')[0].tab, 'memory');
    assert.equal(controller.findSettings('Listings')[0].id, 'listingDirectory');
    const regions = () => controller.memorySections().flatMap(section => section.regions);
    assert.equal(regions().length, 2);
    controller.setRegionFilter(true);
    assert.deepEqual(regions().map(region => region.name), ['IROM1']);
    controller.revealField('ROM1-start');
    assert.equal(controller.enabledRegionsOnly, false, 'revealing a hidden region clears its filter');
    assert.equal(controller.focusRequest.field, 'ROM1-start');
    assert.equal(controller.activeTab, 'memory');
    controller.setRegionFilter(true);
    controller.load({ ...controller.settings, toolchain: 'AC5' });
    assert.equal(controller.enabledRegionsOnly, false, 'a newly loaded target does not keep the prior filter');
    assert.equal(controller.dirtyCount, 0, 'search, navigation and filtering do not create a project edit');
});

test('field error lookups validate once per edit while preserving validate result isolation', t => {
    const { controller } = makeController();
    t.after(() => controller.dispose());
    const nativeFields = Array.from({ length: 160 }, (_, index) => ({
        id: `AC6-field-${index}`, label: 'memorySize', kind: 'address', value: '0x1000'
    }));
    controller.load(settingsData({
        compiler: undefined,
        native: { compiler: nativeFields, paths: [], memory: [], commands: [] }
    }));
    const compute = controller.computeValidationIssues.bind(controller);
    let computations = 0;
    controller.computeValidationIssues = () => {
        computations++;
        return compute();
    };
    for (let pass = 0; pass < 3; pass++) {
        for (const field of nativeFields) assert.equal(controller.issueFor(field.id), undefined);
    }
    assert.equal(computations, 1, 'the 480 per-control checks share one form validation pass');
    const copied = controller.validate();
    copied.push({ name: 'injected', message: 'external mutation' });
    assert.equal(controller.issueFor('injected'), undefined);

    controller.setValue('AC6-field-0', 'invalid-address');
    assert.match(controller.issueFor('AC6-field-0'), /Address must/);
    assert.equal(computations, 2, 'editing invalidates the prior validation pass');
});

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

test('automatically saves after editing and does not lose values entered while a save is in flight', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { controller, posted } = makeController();
    t.after(() => controller.dispose());
    const base = settingsData();
    const saves = () => posted.filter(message => message.action === 'save');
    controller.load(base);
    controller.setValue('misc', '-O');
    t.mock.timers.tick(150);
    controller.setValue('misc', '-O2');
    assert.equal(saves().length, 0);
    t.mock.timers.tick(199);
    assert.equal(saves().length, 0, 'continuous typing restarts the shorter delay');
    t.mock.timers.tick(1);
    assert.equal(saves().length, 1);
    assert.equal(saves()[0].compiler.misc, '-O2');
    controller.setValue('misc', '-O3');
    controller.setValue('name', 'fresh');
    t.mock.timers.tick(1000);
    assert.equal(saves().length, 1, 'only one write is in flight');
    controller.handleMessage({
        type: 'result', success: true, settings: { ...base, compiler: { ...base.compiler, misc: '-O2' } }
    });
    assert.equal(controller.values.misc, '-O3');
    assert.equal(controller.values.name, 'fresh');
    t.mock.timers.tick(1000);
    assert.equal(saves().length, 2);
    assert.equal(saves()[1].compiler.misc, '-O3');
    assert.equal(saves()[1].output.name, 'fresh');
});

test('choosing a folder submits the finished edit immediately', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { controller, posted } = makeController();
    t.after(() => controller.dispose());
    controller.load(settingsData());
    controller.handleMessage({ type: 'picked', field: 'includePath', value: '../apps/inc' });
    const saves = () => posted.filter(message => message.action === 'save');
    assert.equal(saves().length, 1);
    assert.equal(saves()[0].compiler.includePath, '../Drivers;../CMSIS;../apps/inc');
    t.mock.timers.tick(1000);
    assert.equal(saves().length, 1);
});

test('reopening resumes a matching draft but does not overwrite an externally changed field', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = makeController();
    const settings = settingsData();
    first.controller.load(settings);
    first.controller.setValue('includePath', '../apps/inc');
    first.controller.dispose();

    const matching = makeController(first.storage);
    matching.controller.load(settings);
    t.mock.timers.tick(200);
    assert.equal(matching.posted.find(message => message.action === 'save')?.compiler.includePath, '../apps/inc');
    matching.controller.dispose();

    const changed = makeController(first.storage);
    const onDisk = { ...settings, compiler: { ...settings.compiler, includePath: '../FromKeil' } };
    t.after(() => changed.controller.dispose());
    changed.controller.load(onDisk);
    t.mock.timers.tick(1000);
    assert.equal(changed.controller.values.includePath, '../apps/inc', 'the user can still see the recovered edit');
    assert(!changed.posted.some(message => message.action === 'save'));
    changed.controller.load(onDisk);
    t.mock.timers.tick(1000);
    assert(!changed.posted.some(message => message.action === 'save'), 'reopening again still does not approve the old draft');
});

test('automatic save leaves invalid inputs and external conflicts editable without posting a write', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { controller, posted } = makeController();
    t.after(() => controller.dispose());
    controller.load(settingsData());
    controller.selectTab('compiler');
    controller.setValue('misc', 'a\u0000b');
    t.mock.timers.tick(1000);
    assert.equal(controller.result?.state, 'error');
    assert.equal(controller.focusRequest, undefined, 'automatic validation does not steal focus');
    controller.setValue('misc', '-O2');
    controller.handleMessage({ type: 'projectState', state: 'changed' });
    t.mock.timers.tick(2000);
    assert.equal(posted.some(message => message.action === 'save'), false);
    assert.equal(controller.values.misc, '-O2');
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
