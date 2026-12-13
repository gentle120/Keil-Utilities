const { strict: assert } = require('node:assert');
const { test } = require('node:test');
const { resolve } = require('node:path');
const { inspectSourceOptions } = require('../out/src/sourceOptions');
const { translate } = require('../out/src/strings');

function fixture() {
    const file = { name: 'main.c', path: resolve('app/main.c'), controls: {
        native: { Optim: '0', v6Lang: '5', wLevel: '0', v6WtE: '0' },
        define: 'FLAG=3', undefine: 'REMOVE', includePath: 'file path', misc: '-DLOCAL'
    } };
    const group = { name: 'App', files: [file], controls: {
        native: { Optim: '4', wLevel: '0', v6WtE: '2' }, define: 'FLAG=2', includePath: 'group'
    } };
    const target = {
        name: 'Debug', product: 'ARM', toolchain: 'AC6', armCpu: 'Cortex-M4', groups: [group],
        nativeArmOptions: { useUlib: '1' }, controls: {
            native: { Optim: '2', v6Lang: '1', wLevel: '2', v6WtE: '1' },
            define: 'REMOVE,FLAG=1', includePath: 'target'
        }
    };
    const tools = { armclang: resolve('bin/armclang.exe'), cmsis: { defines: ['CMSIS'] } };
    const project = { path: resolve('board.uvprojx'), targets: [target] };
    const inspection = () => inspectSourceOptions(project, target, { group: 0, file: 0 }, () => undefined, tools);
    const inspect = () => inspection().preview;
    return { target, group, file, tools, inspect, inspection };
}

test('preview tracks inherited enum and switch markers, including explicit disabled switches', () => {
    const preview = fixture().inspect();
    assert.ok(preview, 'file inspection should include the compiler preview');
    assert.deepEqual(preview.options.Optim, { origin: 'group', value: '4' });
    assert.deepEqual(preview.options.v6Lang, { origin: 'file', value: '5' });
    assert.deepEqual(preview.options.wLevel, { origin: 'target', value: '2' });
    assert.deepEqual(preview.options.v6WtE, { origin: 'file', value: '0' });
    assert.deepEqual(preview.options.useUlib, { origin: 'target', value: '1' });
    assert.equal(preview.hasMisc, true);
    assert.equal(preview.plan.supported, true);
    for (const arg of ['-O3', '-std=c11', '-Wall', '-Wno-error', '-D__MICROLIB', '-DFLAG=3', '-UREMOVE']) {
        assert.ok(preview.plan.args.includes(arg), arg);
    }
});

test('effective macros and include paths retain their actual source after overrides and undefines', () => {
    const preview = fixture().inspect();
    assert.ok(preview, 'file inspection should merge preprocessor values');
    assert.deepEqual(preview.defines, [
        { value: '__MICROLIB', origin: 'target' }, { value: 'FLAG=3', origin: 'file' },
        { value: 'LOCAL', origin: 'file' }, { value: 'CMSIS', origin: 'environment' }
    ]);
    assert.deepEqual(preview.undefines, [{ value: 'REMOVE', origin: 'file' }]);
    assert.deepEqual(preview.includes.slice(1), [
        { value: resolve('target'), origin: 'target' }, { value: resolve('group'), origin: 'group' },
        { value: resolve('file path'), origin: 'file' }
    ]);
});

test('preview never attributes a previous occurrence of the same file to the selected row', () => {
    const { target, group, file, tools } = fixture();
    target.groups.unshift({ name: 'Other', files: [{ ...file, controls: { define: 'OTHER' } }] });
    const inspection = inspectSourceOptions({ path: resolve('p.uvprojx') }, target, { group: 1, file: 0 },
        () => undefined, tools);
    assert.equal(inspection.group.name, group.name);
    assert.ok(inspection.preview, 'duplicate row should be inspectable');
    assert.equal(inspection.preview.unavailable, 'duplicate');
    assert.equal(inspection.preview.plan, undefined);
    assert.ok(inspection.preview.defines.some(row => row.value === 'FLAG=3'));
});

test('C251 shows projected file includes without group includes or invented ARM arguments', () => {
    const { target, inspect } = fixture();
    target.product = target.toolchain = 'C251';
    const preview = inspect();
    assert.ok(preview, 'legacy tools should retain an inspection');
    assert.deepEqual(preview.includes.map(row => row.value), [resolve('.'), resolve('file path'), resolve('target')]);
    assert.deepEqual(preview.options, {});
    assert.equal(preview.unavailable, 'toolchain');
    assert.equal(preview.plan, undefined);
});

test('AC5 defaults use the native compiler and unsupported options retain an explanation', () => {
    const { target, tools, file, group, inspect } = fixture();
    target.toolchain = 'AC5';
    tools.compilerExecutable = resolve('bin/armcc.exe');
    group.controls.native = { uC99: '0' };
    file.controls.native = { uC99: '2' };
    const preview = inspect();
    assert.ok(preview, 'AC5 should use the single-file planner');
    assert.ok(preview.plan.args.includes('--c90'));
    assert.equal(preview.plan.executable, tools.compilerExecutable);
    file.controls.native = { UnknownOption: '1' };
    assert.match(inspect().plan.reason, /UnknownOption/);
    file.excluded = true;
    assert.equal(inspect().unavailable, 'excluded');
});

test('panel displays scope names, active dialect and planner limitations in the selected language', () => {
    const { sourcePanelData } = require('../out/src/sourceOptions');
    assert.equal(typeof sourcePanelData, 'function', 'a source panel should be available');
    const { inspection, file } = fixture();
    const data = () => sourcePanelData(inspection(), key => translate('zh-CN', key), 'zh-CN');
    const rows = data().pages[0].sections.flatMap(section => section.rows);
    assert.ok(rows.some(row => row.value === '-O3' && row.origin.includes('App')));
    assert.ok(rows.some(row => row.value === 'c11' && row.origin.includes('main.c')));
    assert.ok(rows.some(row => row.value.includes('-DFLAG=3')));
    assert.ok(rows.some(row => row.label === '优化等级'));
    assert.ok(data().pages[0].notes.some(note => note.includes('附加参数')));
    file.path = resolve('app/main.cpp');
    assert.ok(data().pages[0].notes.some(note => note.includes('MicroLIB')));
});

test('panel copies and reveals only current values and paths, including after a selection change', async () => {
    const Module = require('node:module');
    let receive;
    const copied = [], revealed = [];
    const panel = {
        visible: true, reveal() {}, dispose() {}, onDidDispose() {},
        webview: {
            cspSource: 'test', asWebviewUri: uri => uri, postMessage() {},
            onDidReceiveMessage(callback) { receive = callback; }
        }
    };
    const vscode = {
        EventEmitter: class { dispose() {} },
        env: { clipboard: { writeText: value => copied.push(value) } },
        window: { createWebviewPanel: () => panel },
        workspace: { isTrusted: true, registerTextDocumentContentProvider: () => ({ dispose() {} }) },
        commands: { executeCommand: (command, path) => revealed.push([command, path]) },
        ViewColumn: { Active: 1 }, Uri: { file: value => value, joinPath: (...parts) => parts.join('/') }
    };
    const original = Module._load;
    let view;
    try {
        Module._load = function (id, ...args) {
            return id === 'vscode' ? vscode : original.call(this, id, ...args);
        };
        const { SourceOptionsView } = require('../out/src/sourceOptionsView');
        view = new SourceOptionsView('test');
    } finally {
        Module._load = original;
    }
    const { inspection, file } = fixture();
    assert.equal(typeof view.preview, 'function', 'the extension should expose the preview panel');
    const open = () => view.preview(inspection(), key => translate('en', key), 'en');
    await open();
    await receive({ type: 'ready' });
    const path = file.path;
    await receive({ type: 'copy', value: path });
    await receive({ type: 'reveal', value: path });
    await receive({ type: 'reveal', value: 'FLAG=3' });
    file.path = resolve('another.c');
    await open();
    await receive({ type: 'copy', value: path });
    await receive({ type: 'reveal', value: path });
    panel.visible = false;
    await receive({ type: 'reveal', value: file.path });
    assert.deepEqual(copied, [path]);
    assert.deepEqual(revealed, [['revealFileInOS', path]]);
    view.dispose();
});
