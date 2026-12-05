const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { readMapReport } = require('../out/src/mapFile');

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function view(target) {
    return {
        language: 'en', revision: 1, project: { name: target, target, path: `${target}.uvprojx`, toolchain: 'AC5' },
        outputDirectory: 'Objects', listingDirectory: 'Objects', build: { result: 'success', errors: 0, warnings: 0, hasTotals: true },
        diagnostics: [], units: [], phases: [], artifacts: [], notes: [], generatedAt: 1,
        memory: {
            format: 'armlink', source: `${target}.map`, regions: [], nodes: { ram: [], rom: [] },
            modules: [], sections: [], warnings: []
        }
    };
}

function reportHarness() {
    const panels = [];
    const opened = [];
    const saved = [];
    const commands = [];
    const builds = [];
    let save = async () => vscode.Uri.file('export.md');
    let next;
    let reads = 0;
    const vscode = {
        env: { language: 'en' },
        ViewColumn: { Active: 1 },
        Uri: {
            file: fsPath => ({ fsPath, toString: () => fsPath, with: parts => ({ fsPath, ...parts }) }),
            joinPath: (base, ...parts) => vscode.Uri.file(path.join(base.fsPath, ...parts))
        },
        Position: class { },
        Range: class { },
        window: {
            createWebviewPanel(_type, title) {
                const posts = [];
                let receive, dispose, changeViewState;
                const panel = {
                    title, posts, visible: true, reveal() {},
                    receive: message => receive(message),
                    dispose: () => dispose(),
                    setVisible(visible) {
                        panel.visible = visible;
                        changeViewState?.({ webviewPanel: panel });
                    },
                    webview: {
                        cspSource: 'vscode-webview:', asWebviewUri: uri => uri,
                        postMessage: async message => { if (!panel.visible) return false; posts.push(message); return true; },
                        onDidReceiveMessage: handler => { receive = handler; }
                    },
                    onDidChangeViewState: handler => { changeViewState = handler; },
                    onDidDispose: handler => { dispose = handler; }
                };
                panels.push(panel);
                return panel;
            },
            async showTextDocument(document) { opened.push(document); },
            showSaveDialog(options) { return save(options); }
        },
        workspace: {
            async openTextDocument(uri) { return uri; },
            registerTextDocumentContentProvider() { return { dispose() {} }; },
            fs: { async writeFile(uri, contents) { saved.push([uri.fsPath, contents.toString('utf8')]); } }
        },
        commands: { async executeCommand(...args) { commands.push(args); } }
    };
    const filename = require.resolve('../out/src/reportPanel');
    const originalLoad = Module._load;
    let panel, maps;
    try {
        Module._load = function (request, parent, isMain) {
            return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
        };
        delete require.cache[filename];
        delete require.cache[require.resolve('../out/src/mapProvider')];
        const { BuildReportPanel } = require(filename);
        const { MapDocumentProvider } = require('../out/src/mapProvider');
        panel = new BuildReportPanel(vscode.Uri.file('extension'), () => { reads++; return next(); });
        maps = new MapDocumentProvider();
    } finally {
        Module._load = originalLoad;
    }
    return {
        panel, panels, opened, saved, commands, builds, maps,
        get reads() { return reads; },
        set save(handler) { save = handler; },
        set next(provider) { next = provider; },
        snapshot(target) { return { data: view(target), rebuild: async () => { builds.push(target); } }; }
    };
}

const delivered = panel => panel.posts.filter(entry => entry.type === 'data').at(-1);

test('a report collected before ready can open its own raw linker map', async () => {
    const h = reportHarness();
    h.next = async () => h.snapshot('A');
    await h.panel.show('memory');
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    await turn();
    const shown = delivered(editor);
    editor.receive({ type: 'openMap', reportId: shown?.reportId });
    await turn();
    assert.deepEqual(h.opened.map(uri => uri.fsPath), ['A.map']);
    assert.equal(h.reads, 1);
    assert.ok(editor.posts.some(entry => entry.type === 'tab' && entry.tab === 'memory'));
});

test('late report data and no-data responses cannot replace a newer title, view or map action', async () => {
    const h = reportHarness();
    const older = deferred();
    h.next = () => older.promise;
    const shown = h.panel.show();
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    const noData = deferred();
    h.next = () => noData.promise;
    const empty = h.panel.refresh();
    h.next = async () => h.snapshot('B');
    await h.panel.refresh();
    older.resolve(h.snapshot('A'));
    noData.resolve(undefined);
    await Promise.all([shown, empty]);
    assert.match(editor.title, /\bB\b/);
    assert.equal(delivered(editor)?.data.project.name, 'B');
    assert.equal(editor.posts.filter(entry => entry.type === 'notice').length, 0);
    editor.receive({ type: 'openMap', reportId: delivered(editor)?.reportId });
    await turn();
    assert.deepEqual(h.opened.map(uri => uri.fsPath), ['B.map']);
});

test('rebuild rejects stale and unversioned clicks and calls only the displayed binding', async () => {
    const h = reportHarness();
    h.next = async () => h.snapshot('A');
    await h.panel.show();
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    await turn();
    const a = delivered(editor)?.reportId;
    const next = deferred();
    h.next = () => next.promise;
    const refresh = h.panel.refresh();
    editor.receive({ type: 'rebuild', reportId: a });
    editor.receive({ type: 'openMap', reportId: a });
    editor.receive({ type: 'export', reportId: a, tab: 'overview' });
    next.resolve(h.snapshot('B'));
    await refresh;
    const b = delivered(editor)?.reportId;
    h.next = async () => h.snapshot('C');
    editor.receive({ type: 'rebuild' });
    editor.receive({ type: 'rebuild', reportId: a });
    editor.receive({ type: 'rebuild', reportId: b });
    await turn();
    assert.deepEqual(h.builds, ['B']);
    assert.deepEqual(h.commands, []);
    assert.deepEqual(h.opened, []);
    assert.deepEqual(h.saved, []);
});

test('export uses the delivered data even if another target renders while saving', async () => {
    const h = reportHarness();
    const a = h.snapshot('A');
    a.data.build.errors = 1;
    h.next = async () => a;
    await h.panel.show();
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    await turn();
    const save = deferred();
    h.save = () => save.promise;
    h.next = async () => h.snapshot('B');
    editor.receive({ type: 'export', reportId: delivered(editor)?.reportId, tab: 'overview' });
    await h.panel.refresh();
    save.resolve({ fsPath: 'export.md' });
    await turn();
    assert.equal(h.reads, 2);
    assert.equal(h.saved[0]?.[0], 'export.md');
    assert.match(h.saved[0]?.[1] ?? '', /Build report .* A \/ A/);
    assert.match(h.saved[0]?.[1] ?? '', /result: failed/);
    assert.doesNotMatch(h.saved[0]?.[1] ?? '', /B \/ B/);
});

test('disposing a panel cannot let an older report publish into its replacement', async () => {
    const h = reportHarness();
    const previous = deferred();
    h.next = () => previous.promise;
    const shown = h.panel.show('compile');
    h.panels[0].dispose();
    h.next = async () => h.snapshot('B');
    await h.panel.show();
    const editor = h.panels[1];
    editor.receive({ type: 'ready' });
    previous.resolve(h.snapshot('A'));
    await shown;
    await turn();
    assert.equal(delivered(editor)?.data.project.name, 'B');
    assert.ok(editor.posts.every(entry => entry.type !== 'tab'));
});

test('bringing a hidden report into view replays a delivery its webview missed', async () => {
    const h = reportHarness();
    h.next = async () => h.snapshot('A');
    await h.panel.show();
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    editor.setVisible(false);
    h.next = async () => h.snapshot('B');
    await h.panel.refresh();
    assert.equal(delivered(editor)?.data.project.name, 'A');
    editor.setVisible(true);
    assert.equal(delivered(editor)?.data.project.name, 'B');
});

test('a compiled source can be opened without diagnostics only from its delivered report', async () => {
    const h = reportHarness();
    const a = h.snapshot('A');
    a.data.units.push({ name: 'a.c', file: 'src/a.c', displayFile: 'src/a.c', kind: 'c', status: 'ok', errors: 0, warnings: 0, diagnostics: [] });
    h.next = async () => a;
    await h.panel.show('compile');
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    const reportId = delivered(editor)?.reportId;
    editor.receive({ type: 'open', reportId, path: 'src/unrelated.c' });
    editor.receive({ type: 'open', reportId });
    editor.receive({ type: 'open', reportId, path: 'src/a.c' });
    await turn();
    assert.deepEqual(h.opened.map(uri => uri.fsPath), ['src/a.c']);
});

test('raw map documents reject altered bytes and refresh their identity when a listing changes', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-raw-map-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'shared.map');
    const h = reportHarness();
    const original = 'Image Symbol Table\nBuild A';
    const replacement = 'Image Symbol Table\nBuild B';
    await fs.writeFile(file, original);
    h.next = async () => {
        const snapshot = h.snapshot('A');
        snapshot.data.memory = await readMapReport(file);
        return snapshot;
    };
    await h.panel.show();
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    editor.receive({ type: 'openMap', reportId: delivered(editor)?.reportId });
    await turn();
    const [oldUri] = h.opened;
    assert.equal(await h.maps.provideTextDocumentContent(oldUri), original);
    await fs.writeFile(file, replacement);
    assert.match(await h.maps.provideTextDocumentContent(oldUri), /changed since this report/i);
    await h.panel.refresh();
    editor.receive({ type: 'openMap', reportId: delivered(editor)?.reportId });
    await turn();
    const newUri = h.opened[1];
    assert.notEqual(newUri.query, oldUri.query);
    assert.equal(await h.maps.provideTextDocumentContent(newUri), replacement);
});
