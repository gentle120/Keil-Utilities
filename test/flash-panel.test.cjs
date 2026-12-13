const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const test = require('node:test');

function loadFlashPanel(vscode) {
    const filename = path.resolve(__dirname, '../out/src/flashPanel.js');
    const localRequire = createRequire(filename);
    const module = { exports: {} };
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', 'exports'], { filename })(
        name => name === 'vscode' ? vscode : localRequire(name), module, module.exports
    );
    return module.exports.FlashPanel;
}

test('Flash ignores late messages after closing and switches language without resetting the active panel', async () => {
    const panels = [];
    const actions = [];
    const watching = [];
    const vscode = {
        env: { language: 'en' }, ViewColumn: { Active: 1 },
        Uri: { joinPath: (...parts) => path.join(...parts) },
        window: { createWebviewPanel: (_, title) => {
            const panel = {
                title, visible: true, posts: [],
                webview: { cspSource: 'vscode-webview:', asWebviewUri: uri => uri,
                    onDidReceiveMessage: handler => { panel.receive = handler; },
                    postMessage: message => panel.posts.push(message) },
                onDidDispose: handler => { panel.close = handler; }
            };
            panels.push(panel);
            return panel;
        } }
    };
    const state = { language: 'en', revision: 3, flash: { profile: {}, backends: [] } };
    const view = new (loadFlashPanel(vscode))('C:/extension', () => state, async message => actions.push(message),
        undefined, active => watching.push(active));
    view.show();
    const [old] = panels;
    await old.receive({ type: 'ready' });
    old.close();
    view.show();
    const current = panels[1];
    await old.receive({ type: 'ready' });
    assert.equal(current.posts.length, 0, 'a closed webview cannot initialize its replacement');
    await current.receive({ type: 'ready' });
    await current.receive({ type: 'page', id: 'debug' });
    await old.receive({ type: 'page', id: 'connection' });
    await old.receive({ type: 'action', action: 'flash', revision: 3 });
    assert.deepEqual(actions, []);
    assert.deepEqual(watching, [true, false, true, false]);
    state.language = 'zh-CN';
    view.update();
    assert.match(current.title, /烧录与调试/);
    assert.equal(current.posts.at(-1).messages.title, '烧录与调试');
    view.update();
    assert.equal(current.posts.at(-1).messages, undefined, 'regular probe updates omit the dictionary');
});

test('the Flash panel requests passive probe updates only on visible connection pages', async () => {
    let receive, changed, dispose;
    const panel = {
        visible: true,
        reveal() {},
        webview: { cspSource: 'vscode-webview:', asWebviewUri: uri => uri,
            onDidReceiveMessage: listener => { receive = listener; }, postMessage() {} },
        onDidChangeViewState: listener => { changed = listener; }, onDidDispose: listener => { dispose = listener; }
    };
    const vscode = { env: { language: 'en' }, ViewColumn: { Active: 1 },
        Uri: { joinPath: (...parts) => path.join(...parts) }, window: { createWebviewPanel: () => panel } };
    const FlashPanel = loadFlashPanel(vscode);
    const events = [];
    const state = { language: 'en', flash: { profile: {}, backends: [] } };
    new FlashPanel('C:/extension', () => state, async () => {}, undefined, active => events.push(active)).show();
    await receive({ type: 'ready' });
    await receive({ type: 'page', id: 'connection' });
    await receive({ type: 'page', id: 'build' });
    await receive({ type: 'page', id: 'connection' });
    panel.visible = false;
    changed();
    panel.visible = true;
    changed();
    dispose();
    assert.deepEqual(events, [true, false, true, false, true, false]);
});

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
    const panel = new (loadFlashPanel(vscode))('C:/extension', () => state, async () => undefined);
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

    const recovery = { action: 'configureInstallation', label: 'Select Keil installation folder' };
    state.build = { enabled: false, reason: 'µVision not detected', recovery };
    state.flash.recovery = recovery;
    state.flash.firmwareReason = state.build.reason;
    panel.update();
    assert.deepEqual(view.connection.recoveryAction, recovery);
    assert.deepEqual(view.build.recoveryAction, recovery);
    assert.equal(view.build.reason, state.build.reason);

    const hex = 'C:/board/out_file/SEEKFREE.hex';
    state.project = { ...state.project, device: 'AI32G12K128 Series', toolchain: 'C251' };
    state.flash = {
        ...state.flash, legacy: true, profile: { backend: 'uv4' }, backends: ['uv4'], targetFirmwarePath: hex,
        firmware: { name: 'SEEKFREE.hex', path: hex, provenance: 'unknown' },
        reason: 'The configured µVision downloader is unavailable: BIN\\STCMON251.DLL.',
        recovery: { action: 'openKeil', label: 'Open in µVision' }, canScanProbes: false
    };
    panel.update();
    assert.equal(view.legacy, true);
    assert.equal(view.firmware.path, hex);
    assert.equal(view.connection.backend, 'uv4');
    assert.equal(view.connection.recoveryAction?.action, 'openKeil');
    assert.equal(view.probe.canScan, false);
});

test('legacy targets identify their own HEX output and require the configured native downloader', async t => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { legacyFlashDriverPath, readKeilInstallation } = require('../out/src/keilInstallation');
    const { legacyTargetHex } = require('../out/src/artifacts');
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'keil-legacy-hex-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const uv4 = path.join(root, 'Keil', 'UV4', 'UV4.exe');
    const c251 = path.join(root, 'Custom C251');
    const driver = path.join(c251, 'BIN', 'STCMON251.DLL');
    await fsp.mkdir(path.dirname(uv4), { recursive: true });
    await fsp.mkdir(path.dirname(driver), { recursive: true });
    await fsp.writeFile(path.join(root, 'Keil', 'TOOLS.INI'), `[C251]\nPATH="${c251}"\n`);
    const installation = await readKeilInstallation(uv4);
    const target = (name, product, output, utilities) => `<Target><TargetName>${name}</TargetName><TargetOption>` +
        `<TargetCommonOption><OutputDirectory>.\\out_file\\</OutputDirectory><OutputName>${output}</OutputName>` +
        '<CreateHexFile>1</CreateHexFile></TargetCommonOption>' + `<Target${product}/>${utilities}</TargetOption></Target>`;
    const configured = '<Utilities><Flash1><UseTargetDll>1</UseTargetDll><UseExternalTool>0</UseExternalTool>' +
        '</Flash1><Flash2>BIN\\STCMON251.DLL</Flash2></Utilities>';
    const external = configured.replace('<UseExternalTool>0', '<UseExternalTool>1');
    const project = await parseKeilProject(path.join(root, 'project with spaces', 'Seekfree.uvproj'), '<Project><Targets>' +
        target('STC32G', '251', 'SEEKFREE', configured) + target('Alternate', '51', 'C51 board.hex', '') +
        target('External', '251', 'external', external) + '</Targets></Project>');
    const [stc, alternate, thirdParty] = project.targets;
    assert.equal(legacyTargetHex(project, stc), path.join(root, 'project with spaces', 'out_file', 'SEEKFREE.hex'));
    assert.equal(legacyTargetHex(project, alternate), path.join(root, 'project with spaces', 'out_file', 'C51 board.hex'));
    assert.equal(legacyTargetHex(project, { ...stc, output: { ...stc.output, hex: false } }), undefined);
    assert.equal(legacyTargetHex(project, { ...stc, product: 'ARM' }), undefined);
    assert.equal(legacyFlashDriverPath(installation, stc), undefined, 'a selected but missing DLL cannot enable native flash');
    await fsp.writeFile(driver, 'fake DLL for existence checks only');
    assert.equal(legacyFlashDriverPath(installation, stc), driver, 'check the selected toolchain, including its TOOLS.INI location');
    assert.equal(legacyFlashDriverPath(installation, alternate), undefined, 'a project with no selected downloader cannot flash');
    assert.equal(legacyFlashDriverPath(installation, thirdParty), undefined, 'external launch commands are not assumed safe or compatible');
});
