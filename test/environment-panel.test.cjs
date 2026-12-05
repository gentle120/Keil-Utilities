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

function showEnvironment(items) {
    const commands = [];
    let receiveMessage;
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
            createWebviewPanel() {
                return {
                    webview: {
                        cspSource: 'vscode-webview:',
                        asWebviewUri: uri => uri,
                        onDidReceiveMessage(handler) {
                            receiveMessage = handler;
                        },
                        postMessage() {}
                    },
                    onDidDispose() {}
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
        './webviewText': { webviewMessages: () => ({}) }
    });
    const data = { language: 'en', rows: environmentRows(items) };
    const panel = new EnvironmentPanel(
        { fsPath: 'D:/extension' },
        () => data,
        async () => {}
    );

    panel.show();
    return { commands, data, receiveMessage, setItems: items => { data.rows = environmentRows(items); panel.refresh(); } };
}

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
