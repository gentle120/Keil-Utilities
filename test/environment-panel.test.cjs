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

test('Environment webview fix messages execute Python and debugger settings commands', async () => {
    const commands = [];
    let receiveMessage;
    const vscode = {
        ViewColumn: { Active: 1 },
        Uri: {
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
                        }
                    },
                    onDidDispose() {}
                };
            }
        },
        commands: {
            async executeCommand(command) {
                commands.push(command);
            }
        },
        workspace: {},
        env: { language: 'en' }
    };
    const html = loadTypeScript('src/webviewHtml.ts');
    const { EnvironmentPanel, environmentRows } = loadTypeScript('src/environmentPanel.ts', {
        vscode,
        './webviewHtml': html,
        './webviewText': { webviewMessages: () => ({}) }
    });
    const panel = new EnvironmentPanel(
        { fsPath: 'D:/extension' },
        () => undefined,
        async () => {}
    );

    panel.show();
    const [python, debuggerTools] = environmentRows([
        { id: 'python', label: 'Python', status: 'missing' },
        { id: 'cortex-debug', label: 'Cortex-Debug', status: 'missing' }
    ]);
    await receiveMessage({ type: 'command', command: python.action });
    await receiveMessage({ type: 'command', command: debuggerTools.action });

    assert.deepEqual(commands, [
        'keilUtility.pythonSettings',
        'keilUtility.debuggerDetails'
    ]);
});
