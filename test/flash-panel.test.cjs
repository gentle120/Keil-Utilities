const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const test = require('node:test');

test('flash workbench shows the configured backend target rather than the Keil device', async () => {
    let receiveMessage;
    let view;
    const vscode = {
        env: { language: 'en' },
        ViewColumn: { Active: 1 },
        Uri: { joinPath: (base, ...parts) => path.join(base, ...parts) },
        window: {
            createWebviewPanel: () => ({
                webview: {
                    cspSource: 'vscode-webview:',
                    asWebviewUri: uri => uri,
                    onDidReceiveMessage: handler => { receiveMessage = handler; },
                    postMessage: ({ data }) => { view = data; }
                },
                onDidDispose() {}
            })
        }
    };
    const filename = path.resolve(__dirname, '../out/src/flashPanel.js');
    const localRequire = createRequire(filename);
    const module = { exports: {} };
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', 'exports'], { filename })(
        name => name === 'vscode' ? vscode : localRequire(name), module, module.exports
    );
    const configPath = 'C:\\OpenOCD\\scripts\\target\\stm32f4x.cfg';
    const state = {
        language: 'en', revision: 7, idle: true,
        project: { name: 'board', path: 'C:/board/board.uvprojx', target: 'Debug', device: 'STM32F407VGTx', toolchain: 'ARMCC', multipleTargets: false },
        flash: {
            profile: { backend: 'openocd', targetConfig: configPath },
            backends: ['openocd', 'pyocd', 'jlink'], kind: 'idle',
            canConfigure: true, canProgram: false, canBuildAndProgram: false, probeScanning: false
        }
    };
    const panel = new module.exports.FlashPanel('C:/extension', () => state, async () => undefined);
    panel.show();
    await receiveMessage({ type: 'ready' });

    assert.equal(view.connection.chip, 'stm32f4x.cfg');
    assert.ok(view.connection.profileRows.some(row => row.value === configPath));

    state.flash.profile = { backend: 'openocd' };
    panel.update();
    assert.equal(view.connection.chip, undefined, 'no Keil-device fallback when a target config is missing');

    for (const [backend, target] of [['pyocd', 'stm32f407vg'], ['jlink', 'STM32F407VG']]) {
        state.flash.profile = { backend, target };
        panel.update();
        assert.equal(view.connection.chip, target);
    }
});
