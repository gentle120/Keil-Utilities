const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

function loadTypeScript(modulePath, overrides = {}) {
    const filename = path.resolve(__dirname, '..', modulePath);
    const localRequire = createRequire(filename);
    const load = name => Object.hasOwn(overrides, name) ? overrides[name] : localRequire(name);
    const module = { exports: {} };
    const source = fs.readFileSync(filename, 'utf8');
    const output = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText;
    compileFunction(output, ['require', 'module', 'exports'], { filename })(
        load, module, module.exports
    );
    return module.exports;
}

function showEnvironment(items, options = {}) {
    const commands = [];
    const posts = [];
    const errors = [];
    let receiveMessage;
    let changeViewState;
    let webviewPanel;
    const vscode = {
        ViewColumn: { Active: 1 },
        Uri: {
            file: fsPath => ({ fsPath }),
            joinPath(base, ...parts) {
                const fsPath = path.join(base.fsPath, ...parts);
                return { fsPath, toString: () => fsPath };
            }
        },
        window: {
            showErrorMessage(message) { errors.push(message); },
            createWebviewPanel(_, title) {
                return webviewPanel = {
                    title, visible: true,
                    reveal() {
                        this.setVisible(true);
                    },
                    setVisible(visible) {
                        if (visible === this.visible) return;
                        this.visible = visible;
                        changeViewState?.({ webviewPanel: this });
                    },
                    webview: {
                        cspSource: 'vscode-webview:',
                        asWebviewUri: uri => uri,
                        onDidReceiveMessage(handler) {
                            receiveMessage = handler;
                        },
                        postMessage(message) { posts.push(structuredClone(message)); }
                    },
                    onDidChangeViewState(handler) { changeViewState = handler; },
                    onDidDispose(handler) { this.close = handler; }
                };
            }
        },
        commands: {
            async executeCommand(...args) {
                commands.push(args);
            }
        },
        workspace: { getWorkspaceFolder: () => undefined, isTrusted: true },
        env: { language: 'en' }
    };
    const html = loadTypeScript('src/webviewHtml.ts');
    const { EnvironmentPanel, environmentRows } = loadTypeScript('src/environmentPanel.ts', {
        vscode,
        './webviewHtml': html,
        './webviewText': { webviewMessages: (_, language) => ({ title: language === 'en' ? 'Environment & tools' : '环境与工具' }) }
    });
    const data = { language: 'en', rows: environmentRows(items) };
    const state = { data, staleKey: options.staleKey };
    const setData = items => { data.rows = environmentRows(items); state.staleKey = undefined; };
    const panel = new EnvironmentPanel(
        { fsPath: 'D:/extension' },
        () => state,
        options.manualCheck ?? (async () => {}),
        async () => { await options.automaticCheck(state.staleKey, setData); },
        options.installTool
    );

    panel.show();
    return {
        commands, posts, errors, data, receiveMessage, webviewPanel,
        setItems: items => { setData(items); panel.refresh(); },
        stale: key => { data.rows = []; state.staleKey = key; panel.refresh(); },
        refresh: () => panel.refresh(),
        setVisible: value => webviewPanel.setVisible(value),
        show: () => panel.show()
    };
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('Environment updates its language when revealed and ignores closed panels', async () => {
    const view = showEnvironment([]);
    await view.receiveMessage({ type: 'ready' });
    view.setVisible(false);
    view.data.language = 'zh-cn';
    view.refresh();
    view.setVisible(true);
    assert.match(view.webviewPanel.title, /环境与工具/);
    assert.equal(view.posts.at(-1).messages.title, '环境与工具');
    view.webviewPanel.close();
    view.show();
    await view.receiveMessage({ type: 'command', command: 'keilUtility.settings' });
    assert.deepEqual(view.commands, []);
});

test('Environment only dispatches installation for an available visible row', async () => {
    const installs = [];
    const view = showEnvironment([{ id: 'flash-openocd-server', label: 'OpenOCD', status: 'missing' }], {
        installTool: async backend => { installs.push(backend); return true; }
    });
    view.data.rows[0].installBackend = 'openocd';
    await view.receiveMessage({ type: 'install', backend: 'openocd' });
    await view.receiveMessage({ type: 'ready' });
    await view.receiveMessage({ type: 'install', backend: 'jlink' });
    assert.deepEqual(installs, []);
    await view.receiveMessage({ type: 'install', backend: 'openocd' });
    assert.deepEqual(installs, ['openocd']);
    view.data.rows[0].installing = true;
    await view.receiveMessage({ type: 'install', backend: 'openocd' });
    view.data.rows[0].installing = false;
    view.setVisible(false);
    await view.receiveMessage({ type: 'install', backend: 'openocd' });
    assert.deepEqual(installs, ['openocd']);
});

test('Environment automatically checks on first display and on revealing stale results', async () => {
    const checks = [];
    let manualChecks = 0;
    const view = showEnvironment([], {
        staleKey: 'first',
        automaticCheck: async (key, setData) => {
            checks.push(key);
            setData([{ id: 'uv4', label: key, status: 'ready' }]);
        },
        manualCheck: async () => { manualChecks++; }
    });
    await view.receiveMessage({ type: 'ready' });
    await nextTurn();
    assert.deepEqual(checks, ['first']);
    assert.equal(view.posts[0].data.checking, true);
    assert.equal(view.posts.at(-1).data.rows[0].label, 'first');

    view.setVisible(false);
    view.show();
    await nextTurn();
    assert.deepEqual(checks, ['first'], 'revealing current results does not run another check');
    view.setVisible(false);
    view.stale('changed while hidden');
    await nextTurn();
    assert.deepEqual(checks, ['first'], 'a hidden panel does not start new work');
    view.setVisible(true);
    await nextTurn();
    assert.deepEqual(checks, ['first', 'changed while hidden']);
    assert.equal(view.posts.at(-1).data.rows[0].label, 'changed while hidden');
    assert.equal(manualChecks, 0, 'automatic checks use the background route');
    await view.receiveMessage({ type: 'refresh' });
    assert.equal(manualChecks, 1, 'Check again still forces a manual check with current results');
});

test('Environment coalesces refreshes and checks the newest state after a running check', async () => {
    const checks = [];
    const releases = [];
    const view = showEnvironment([], {
        staleKey: 'first',
        automaticCheck: (key, setData) => {
            checks.push(key);
            return new Promise(resolve => releases.push(() => {
                if (key === 'latest') setData([{ id: 'compiler', label: key, status: 'ready' }]);
                resolve();
            }));
        }
    });
    await view.receiveMessage({ type: 'ready' });
    await nextTurn();
    const initialPosts = view.posts.length;
    view.refresh();
    view.stale('superseded');
    view.stale('latest');
    await nextTurn();
    assert.deepEqual(checks, ['first']);
    assert.equal(view.posts.length, initialPosts, 'unrelated updates do not repaint the panel');

    releases[0]();
    await nextTurn();
    assert.deepEqual(checks, ['first', 'latest']);
    assert.equal(view.posts.at(-1).data.checking, true);
    releases[1]();
    await nextTurn();
    assert.equal(view.posts.at(-1).data.rows[0].label, 'latest');
});

test('Environment marks a manual recheck as running while keeping the previous rows visible', async () => {
    let resolveCheck;
    const view = showEnvironment([
        { id: 'uv4', label: 'Keil uVision', status: 'ready' },
        { id: 'compiler', label: 'Compiler', status: 'missing' }
    ], {
        manualCheck: () => new Promise(resolve => { resolveCheck = resolve; })
    });
    await view.receiveMessage({ type: 'ready' });
    const pending = view.receiveMessage({ type: 'refresh' });
    await nextTurn();
    assert.equal(view.posts.at(-1).data.checking, true);
    assert.equal(view.posts.at(-1).data.rows.length, 2);
    resolveCheck();
    await pending;
    assert.equal(view.posts.at(-1).data.checking, undefined);
    assert.equal(view.data.rows.length, 2);
});

test('Environment only offers the repair shortcut on unhealthy rows', async () => {
    const view = showEnvironment([
        { id: 'uv4', label: 'Keil uVision', status: 'ready' },
        { id: 'compiler', label: 'Compiler', status: 'missing' },
        { id: 'pyocd', label: 'pyOCD', status: 'unchecked' }
    ]);
    await view.receiveMessage({ type: 'ready' });
    assert.equal(view.data.rows[0].action, undefined);
    assert.equal(view.data.rows[1].action, 'keilUtility.configureInstallation');
    assert.equal(view.data.rows[2].action, 'keilUtility.pythonSettings');
});

test('Environment errors in automatic checks stay quiet until another change or manual check', async () => {
    let attempts = 0;
    const error = new Error('tool unavailable');
    const view = showEnvironment([], {
        staleKey: 'broken',
        automaticCheck: async () => { attempts++; throw error; },
        manualCheck: async () => { throw error; }
    });
    await view.receiveMessage({ type: 'ready' });
    await nextTurn();
    view.refresh();
    await nextTurn();
    assert.equal(attempts, 1);
    assert.deepEqual(view.errors, []);
    await view.receiveMessage({ type: 'refresh' });
    assert.match(view.errors[0], /Environment refresh failed: Error: tool unavailable/);
});

test('Environment Fix opens the settings that own each flash or debug tool', async () => {
    const { commands, data, receiveMessage, setItems } = showEnvironment([
        { id: 'python', label: 'Python', status: 'missing' },
        { id: 'cortex-debug', label: 'Cortex-Debug', status: 'missing' },
        { id: 'launch-openocd-server', label: 'OpenOCD (Debug)', status: 'missing', kind: 'openocd' },
        { id: 'flash-openocd-server', label: 'OpenOCD (Flash)', status: 'error', kind: 'openocd' }
    ]);
    await receiveMessage({ type: 'ready' });
    for (const row of data.rows) await receiveMessage({ type: 'command', command: row.action });
    const staleAction = data.rows[3].action;
    setItems([{ id: 'flash-jlink-server', label: 'J-Link Commander (Flash)', status: 'missing', kind: 'jlink' }]);
    await receiveMessage({ type: 'command', command: staleAction });
    await receiveMessage({ type: 'command', command: data.rows[0].action });

    assert.deepEqual(commands, [
        ['keilUtility.pythonSettings'],
        ['keilUtility.debuggerDetails'],
        ['keilUtility.debuggerSettings'],
        ['workbench.action.openSettings', 'keilUtility.openocdPath'],
        ['workbench.action.openSettings', 'keilUtility.jlinkPath']
    ]);
});

test('Environment Locate reveals only a local path from the current diagnostics', async () => {
    const installed = path.join(path.parse(__dirname).root, 'Keil_v5', 'UV4', 'UV4.exe');
    const unrelated = path.join(path.dirname(installed), 'unrelated.exe');
    const remote = '//server/keil/armcc.exe';
    const { commands, receiveMessage, setItems } = showEnvironment([
        { id: 'uv4', label: 'Keil uVision', status: 'ready', path: installed },
        { id: 'python', label: 'Python', status: 'missing', path: 'python' },
        { id: 'compiler', label: 'Compiler', status: 'unchecked', path: remote }
    ]);
    await receiveMessage({ type: 'ready' });
    for (const candidate of [installed, unrelated, 'python', remote]) {
        await receiveMessage({ type: 'open', path: candidate });
    }
    setItems([]);
    await receiveMessage({ type: 'open', path: installed });

    assert.deepEqual(commands, [['revealFileInOS', { fsPath: installed }]]);
});
