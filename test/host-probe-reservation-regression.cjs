const extensionId = require('./extension-id.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const artifacts = require('../out/src/artifacts');
const chipDetection = require('../out/src/chipDetect');
const flashCommands = require('../out/src/flashCommands');
const flashConfiguration = require('../out/src/flashConfiguration');
const installation = require('../out/src/keilInstallation');
const usbPresence = require('../out/src/features/usbProbePresence');
const openOcdInstaller = require('../out/src/features/openOcdInstaller');
const debuggerModule = require('../out/src/cortexDebug');
const buildWorkflows = require('../out/src/buildWorkflows');
const uv4 = require('../out/src/uv4');
const projectFiles = require('../out/src/projectFiles');
const { editProject, readProjectSnapshot } = projectFiles;
const { FlashPanel } = require('../out/src/flashPanel');
const outputMirror = require('../out/src/outputMirror');
const { mirrorDirectory } = outputMirror;
const { BuildReportPanel } = require('../out/src/reportPanel');

async function waitForState(predicate, description) {
    const deadline = Date.now() + 7000;
    do {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.fail(description);
}

function armElfFixture() {
    const bytes = Buffer.alloc(88);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    bytes.writeUInt16LE(2, 16);
    bytes.writeUInt16LE(40, 18);
    bytes.writeUInt32LE(52, 28);
    bytes.writeUInt16LE(32, 42);
    bytes.writeUInt16LE(1, 44);
    bytes.writeUInt32LE(1, 52);
    bytes.writeUInt32LE(84, 56);
    bytes.writeUInt32LE(4, 68);
    return bytes;
}

async function run() {
    assert.equal(process.platform, 'win32', 'probe reservation host regression requires Windows');
    const root = vscode.workspace.workspaceFolders.find(folder => folder.name === 'Workspace').uri.fsPath;
    const project = path.join(root, 'TwoTargets.uvprojx');
    const firmware = path.join(root, 'probe-reservation.axf');
    const optionsPath = projectFiles.projectOptionsPath(project);
    const manualElf = path.join(path.dirname(root), 'manual firmware.elf');
    const nativeElf = path.join(path.dirname(root), 'explicit native.elf');
    const tools = await fs.mkdtemp(path.join(root, 'probe-reservation-keil-'));
    const executable = path.join(tools, 'UV4', 'UV4.exe');
    await fs.mkdir(path.dirname(executable), { recursive: true });
    await fs.writeFile(executable, '');
    const configuration = vscode.workspace.getConfiguration('keilUtility');
    const previousInstallation = configuration.inspect('installDirectory')?.globalValue;
    const previousOpenOcdPath = configuration.inspect('openocdPath')?.globalValue;
    const previousOutputMirror = configuration.inspect('outputMirror')?.globalValue;
    const previousMirrorDirectory = configuration.inspect('outputMirrorDirectory')?.globalValue;
    const originalProject = await fs.readFile(path.join(__dirname, 'fixtures', 'TwoTargets.uvprojx'));
    const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
    const previousTrusted = vscode.workspace.isTrusted;
    const originalDetectChip = chipDetection.detectChip;
    const originalScanProbes = flashCommands.scanFlashProbes;
    const originalScanInventory = flashCommands.scanProbeInventory;
    const originalUsbScan = usbPresence.scanUsbProbePresence;
    const originalPrepareFlash = flashCommands.prepareNativeFlash;
    const originalToolReason = flashConfiguration.nativeFlashToolReason;
    const originalSelectFlash = flashConfiguration.selectNativeFlashProfile;
    const originalPlanCompile = buildWorkflows.planSingleFileCompile;
    const originalRunCompile = buildWorkflows.runSingleFileCompile;
    const originalDebugStatus = debuggerModule.readTargetDebugStatus;
    const originalStartDebug = debuggerModule.startTargetDebug;
    const originalConfigureEditorDebug = debuggerModule.configureFlashEditorDebug;
    const originalGetExtension = vscode.extensions.getExtension;
    const originalStartDebugging = vscode.debug.startDebugging;
    const originalOpenDialog = vscode.window.showOpenDialog;
    const createOutputChannel = vscode.window.createOutputChannel;
    const logEvents = [];
    const originalQuickPick = vscode.window.showQuickPick;
    const originalRunUv4 = uv4.runUv4;
    const originalAssertProjectSnapshot = projectFiles.assertProjectSnapshot;
    const originalPanelUpdate = FlashPanel.prototype.update;
    const originalReportShow = BuildReportPanel.prototype.show;
    let trusted = previousTrusted;
    let operations;
    let flashPanel;
    let usbReads = 0;
    let attachedUsb = [];
    let dispatch;
    let detectStarted = false;
    let detectOptions;
    let holdDetection = false;
    let releaseDetection;
    let detection;
    let scanAttempts = 0;
    let singleCompiles = 0;
    let debugStarts = 0;
    let writeBuildImage = true;
    let afterBuild;
    let generatedElf;
    let changeProjectAfterPreflight = false;
    let hasCortexDebug = true;
    let nativeFlashResult;
    let programmingLabel;
    let pyOcdScanError;
    let browseDirectory;
    let programmed = 0;
    const livePyOcdProbes = [
        { id: 'HOST-DAP', name: 'Host CMSIS-DAP', target: 'stm32f103c8' },
        { id: 'OTHER-DAP', name: 'Other CMSIS-DAP' }
    ];
    let configuredDevice;
    const flashPreparations = [];
    const editorConfigurations = [];
    const nativeActions = [];
    const detectionReady = new Promise(resolve => { releaseDetection = resolve; });

    try {
        vscode.window.createOutputChannel = function (name, ...options) {
            const channel = createOutputChannel.call(this, name, ...options);
            if (name === 'Keil Utilities') {
                const show = channel.show.bind(channel);
                const appendLine = channel.appendLine.bind(channel);
                channel.show = preserveFocus => { logEvents.push({ preserveFocus }); show(preserveFocus); };
                channel.appendLine = line => { logEvents.push(line); appendLine(line); };
            }
            return channel;
        };
        assert(!trustDescriptor || trustDescriptor.configurable,
            'the Extension Host supports a restored workspace-trust override');
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            configurable: true, enumerable: trustDescriptor?.enumerable ?? true, get: () => trusted
        });
        trusted = true;
        await configuration.update('installDirectory', tools, vscode.ConfigurationTarget.Global);
        await fs.writeFile(project, originalProject.toString('utf8').replace('<TargetCommonOption/>',
            '<TargetCommonOption><Device>STM32F103C8</Device></TargetCommonOption>'));

        chipDetection.detectChip = async options => {
            detectStarted = true;
            detectOptions = options;
            if (holdDetection) await detectionReady;
            return { core: 'Cortex-M3', cpuid: '0x412FC231', attempts: [] };
        };
        flashCommands.scanFlashProbes = async () => {
            scanAttempts++;
            if (pyOcdScanError) throw pyOcdScanError;
            return livePyOcdProbes;
        };
        flashCommands.scanProbeInventory = async () => {
            scanAttempts++;
            return [
                { backend: 'pyocd', id: 'HOST-DAP', name: 'Host CMSIS-DAP', target: 'stm32f103c8' },
                { backend: 'pyocd', id: 'OTHER-DAP', name: 'Other CMSIS-DAP' },
                { backend: 'jlink', id: '123456789', name: 'Host J-Link' },
                { backend: 'pyocd', id: 'HOST-STLINK', name: 'Host ST-Link' }
            ];
        };
        usbPresence.scanUsbProbePresence = async () => { usbReads++; return attachedUsb; };
        flashCommands.prepareNativeFlash = async (profile, image) => {
            flashPreparations.push({ probe: profile.probe, image: image.path });
            return {
                connection: 'Host reservation test',
                run: async write => {
                    programmed++;
                    programmingLabel = operations.operation?.label;
                    if (nativeFlashResult) {
                        const { code, stderr } = nativeFlashResult;
                        if (stderr) write(stderr);
                        return { code, stdout: '', stderr };
                    }
                    write('Flash Load finished.');
                    return { code: 0, stdout: 'Flash Load finished.\nKEIL_UTILITY_FLASH_COMPLETE\n', stderr: '' };
                }
            };
        };
        flashConfiguration.nativeFlashToolReason = async () => undefined;
        flashConfiguration.selectNativeFlashProfile = async (profile, target) => {
            configuredDevice = target.device;
            return {
                ...profile,
                adapter: 'cmsis-dap',
                probe: profile.probe ?? 'HOST-DAP',
                targetConfig: 'target/stm32f1x.cfg',
                transport: 'swd',
                speed: 4000
            };
        };
        vscode.window.showQuickPick = async (items, options, token) => {
            const picks = await items;
            return token?.isCancellationRequested ? undefined : picks[1];
        };
        debuggerModule.readTargetDebugStatus = () => ({ profile: 'Host test', source: 'workspace' });
        debuggerModule.startTargetDebug = async (_project, _target, _request, _state, _text, beforeStart) => {
            debugStarts++;
            await beforeStart();
            return 'started';
        };
        debuggerModule.configureFlashEditorDebug = async (project, target, backend, _text, beforeWrite) => {
            await beforeWrite();
            editorConfigurations.push({ project: project.path, executable: target.executable, backend });
            return true;
        };
        vscode.debug.startDebugging = async (...args) => {
            debugStarts++;
            assert.fail(`configuring from the editor must not start VS Code debugging: ${args[1]?.name}`);
        };
        vscode.extensions.getExtension = id => id === 'marus25.cortex-debug'
            ? hasCortexDebug ? { id, packageJSON: { version: '1.0.0' } } : undefined : originalGetExtension(id);
        vscode.window.showOpenDialog = async options => {
            browseDirectory = options?.defaultUri?.fsPath;
            return [vscode.Uri.file(manualElf)];
        };
        projectFiles.assertProjectSnapshot = async selected => {
            await originalAssertProjectSnapshot(selected);
            if (changeProjectAfterPreflight) {
                changeProjectAfterPreflight = false;
                await fs.appendFile(project, '\n');
            }
        };
        uv4.runUv4 = async (_uv4, action, _project, _target, _signal, beforeSpawn) => {
            nativeActions.push(action);
            await beforeSpawn?.();
            if ((action === 'build' || action === 'rebuild') && writeBuildImage) await fs.writeFile(firmware, armElfFixture());
            if (action === 'build') await afterBuild?.();
            return { code: 0, signal: null, output: action === 'flash'
                ? 'Flash Load finished.' : '"Debug" - 0 Error(s), 0 Warning(s).' };
        };
        buildWorkflows.planSingleFileCompile = ({ sourcePath }) => ({
            supported: true, executable, sourcePath, args: [], cwd: root
        });
        buildWorkflows.runSingleFileCompile = async (_plan, _signal, _write, _timeout, beforeSpawn) => {
            await beforeSpawn?.();
            singleCompiles++;
            return { code: 0, signal: null, output: 'compiling debug.c...', cancelled: false, timedOut: false };
        };
        FlashPanel.prototype.update = function () {
            flashPanel = this;
            operations = this.readState();
            dispatch = this.receive;
            return originalPanelUpdate.call(this);
        };

        const extension = vscode.extensions.getExtension(extensionId);
        assert(extension, 'Keil Utilities is available in the Extension Host');
        await extension.activate();
        await vscode.commands.executeCommand('keilUtility.detectInstallation');
        await vscode.commands.executeCommand('keilUtility.exitProject', project);
        await vscode.commands.executeCommand('keilUtility.buildFlash');
        await waitForState(() => dispatch && !operations?.project && operations.idle,
            'the Flash panel can open without a selected Keil project');
        const act = (action, value, revision = operations.revision) => dispatch({ action, value, revision });
        const browseElf = vscode.window.showOpenDialog;
        try {
            let imports = 0;
            vscode.window.showOpenDialog = async options => {
                assert(Object.values(options.filters).flat().includes('uvmpw'));
                imports++;
            };
            await act('import', undefined, operations.revision - 1);
            assert.equal(imports, 0);
            await act('import');
            assert.equal(imports, 1, 'the empty Flash page opens the Keil project picker');
            assert.equal(operations.project, undefined, 'cancelling import leaves the detector available');
        } finally {
            vscode.window.showOpenDialog = browseElf;
        }
        assert.equal(scanAttempts, 0, 'opening the detector does not touch hardware');
        assert.equal(await act('configureEditorDebug', 'pyocd'), false, 'debug configuration needs a project target');
        const probeScanGuidance = 'pyOCD is required to list CMSIS-DAP and ST-Link probes.';
        pyOcdScanError = new flashCommands.FlashGuidance(probeScanGuidance);
        assert.equal(await act('scanDetectionProbes'), false, 'J-Link inventory does not hide a failed detector scan');
        assert.equal(operations.detector.error, probeScanGuidance);
        pyOcdScanError = undefined;
        assert.equal(await act('scanDetectionProbes'), true, 'standalone inventory needs neither project nor ELF');
        assert.equal(await act('setDetectionProbe', 'MISSING-DAP'), false, 'forged serials are not accepted from the UI');
        assert.equal(await act('setDetectionProbe', 'OTHER-DAP'), true);
        assert.equal(await act('detectAnyChip', undefined, operations.revision - 1), false, 'stale detector actions are rejected');
        assert.equal(await act('detectAnyChip'), true, 'chip detection works with no selected project or flash profile');
        assert.equal(detectOptions.device, undefined);
        assert.deepEqual(detectOptions.profile, {
            backend: 'openocd', adapter: 'cmsis-dap', probe: 'OTHER-DAP', transport: 'swd'
        });
        assert.equal(operations.detector.detection.cpuid, '0x412FC231');
        assert.equal(operations.detector.detectionError, undefined, 'partial identity is still a successful read');
        assert.equal(operations.flash.selectedProbe, undefined);
        scanAttempts = 0;
        await vscode.commands.executeCommand('keilUtility.restoreProject', project);
        assert.ok(!operations.project && operations.multipleProjects, 'restoring a project leaves the selection empty');
        try {
            vscode.window.showOpenDialog = async () => [vscode.Uri.file(project)];
            await act('import');
            assert.equal(operations.project?.path, project, 'importing from Flash activates the chosen project after exit');
        } finally {
            vscode.window.showOpenDialog = browseElf;
        }

        const snapshot = await readProjectSnapshot(project);
        const configured = await editProject(snapshot, 'Debug', {
            kind: 'output', directory: root, name: path.basename(firmware), hex: false
        });
        const expectedMirror = mirrorDirectory(configured.project, configured.project.targets.find(target => target.name === 'Debug'));
        hasCortexDebug = false;
        await vscode.commands.executeCommand('keilUtility.refresh');
        await vscode.commands.executeCommand('keilUtility.buildFlash');
        await waitForState(() => operations?.project?.path === project && dispatch,
            'the Flash panel exposes the active project and receiver');
        assert.equal(operations.flash.firmwareSource, 'target', 'the editor defaults to the active target image');
        assert.equal(operations.flash.backends.includes('uv4'), false, 'the editor only offers external probes');
        assert.equal(operations.flash.profile.backend, 'pyocd', 'the editor defaults to the external probe workflow');
        assert.equal(scanAttempts, 0, 'showing the editor does not initialize probes');
        assert.equal(operations.flash.selectedProbe, undefined);
        assert.equal(operations.flash.firmware, undefined);
        assert.equal(operations.flash.canBuildFirmware, true, 'the missing target ELF can be built before selecting a probe');
        generatedElf = operations.flash.targetFirmwarePath;
        assert.equal(path.basename(generatedElf), 'probe-reservation.elf');
        assert.equal(path.dirname(generatedElf), expectedMirror, 'the target ELF is in the active project output mirror');
        assert.equal(operations.editorDebug?.canConfigure, true,
            'debug configuration is ready before any build, probe scan or Cortex-Debug installation');
        assert.equal(operations.editorDebug.executable, firmware, 'debug symbols use the Keil output path');
        assert.equal(operations.editorDebug.launchFile, path.join(root, '.vscode', 'launch.json'));
        attachedUsb = [{ adapter: 'cmsis-dap', name: 'OS CMSIS-DAP', serial: 'OTHER-DAP' }];
        flashPanel.onProbeVisibility(true);
        try {
            await waitForState(() => operations.flash.usbProbes?.some(probe => probe.value === 'usb:cmsis-dap:OTHER-DAP'),
                'the connected probe arrives without a vendor scan');
            assert(usbReads > 0);
            assert.equal(scanAttempts, 0);
            assert.equal(operations.flash.selectedProbe, undefined, 'passive inventory does not select a probe');
        } finally {
            flashPanel.onProbeVisibility(false);
        }
        assert.equal(await act('configureEditorDebug', 'invalid-backend'), false);
        assert.equal(await act('configureEditorDebug', 'pyocd', operations.revision - 1), false);
        assert.deepEqual(editorConfigurations, [], 'invalid or stale messages never reach the exporter');
        assert.equal(await act('configureEditorDebug', 'pyocd'), true);
        assert.deepEqual(editorConfigurations, [{ project, executable: firmware, backend: 'pyocd' }]);
        assert.equal(scanAttempts, 0, 'configuration does not enumerate probes');
        assert.equal(debugStarts, 0, 'configuration does not start a debugger');
        assert.deepEqual(nativeActions, [], 'configuration does not build or program');
        hasCortexDebug = true;
        assert.equal(await act('setFlashProbe', 'usb:cmsis-dap:OTHER-DAP'), true);
        assert.equal(operations.flash.selectedProbe, 'OTHER-DAP');
        assert.equal(scanAttempts, 1, 'selecting a USB candidate verifies it once with the existing scanner');

        const publishPrivateElf = artifacts.ensureElfArtifact;
        try {
            artifacts.ensureElfArtifact = async () => { throw new Error('Private report artifact storage is unavailable.'); };
            assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        } finally {
            artifacts.ensureElfArtifact = publishPrivateElf;
        }
        assert.deepEqual(nativeActions.splice(0), ['build'], 'normal build does not require a Flash session');
        assert.deepEqual(await fs.readFile(generatedElf), armElfFixture());
        await assert.rejects(fs.stat(path.join(root, 'probe-reservation.elf')), { code: 'ENOENT' });
        await waitForState(() => operations.flash.firmware?.path === generatedElf &&
            operations.flash.firmware.provenance === 'recent', 'the standalone build publishes its verified project ELF');
        await fs.writeFile(manualElf, armElfFixture());
        await act('refreshArtifacts');
        await act('setFlashBackend', 'openocd');
        if (process.arch === 'x64') {
            const realInstaller = openOcdInstaller.installManagedOpenOcd;
            const toolReason = flashConfiguration.nativeFlashToolReason;
            const progress = vscode.window.withProgress;
            const installed = path.join(tools, 'managed', 'bin', 'openocd.exe');
            let installs = 0;
            let progressRequests = 0;
            const showError = vscode.window.showErrorMessage;
            const installErrors = [];
            try {
                await fs.mkdir(path.dirname(installed), { recursive: true });
                await fs.writeFile(installed, '');
                flashConfiguration.nativeFlashToolReason = async (profile, _t, configured) =>
                    profile.backend === 'openocd' && configured !== installed ? 'not installed' : undefined;
                openOcdInstaller.installManagedOpenOcd = async (_root, signal) => {
                    signal.throwIfAborted();
                    installs++;
                    return installed;
                };
                vscode.window.withProgress = async (options, task) => {
                    if (!/OpenOCD/.test(options.title ?? '')) return progress(options, task);
                    progressRequests++;
                    const cancellation = new vscode.CancellationTokenSource();
                    try { return await task({ report() {} }, cancellation.token); }
                    finally { cancellation.dispose(); }
                };
                vscode.window.showErrorMessage = async message => { installErrors.push(message); };
                await configuration.update('openocdPath', path.join(tools, 'missing', 'openocd.exe'), vscode.ConfigurationTarget.Global);
                await vscode.commands.executeCommand('keilUtility.refresh');
                const toolTab = vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab =>
                    tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('keilUtility.flashDebug'));
                assert(toolTab);
                await vscode.commands.executeCommand('keilUtility.flashDebug');
                await waitForState(() => operations.flash.toolInstall?.backend === 'openocd',
                    'the missing OpenOCD executable offers online installation');
                assert.equal(await act('installFlashTool', undefined, operations.revision - 1), false);
                assert.equal(installs, 0, 'stale UI does not start a download');
                const result = await act('installFlashTool');
                assert.equal(result, true, JSON.stringify({ installs, progressRequests, installErrors, revision: operations.revision }));
                assert.equal(vscode.workspace.getConfiguration('keilUtility').get('openocdPath'), installed);
                assert.equal(installs, 1);
                assert.equal(programmed, 0, 'installing a backend does not program the device');
                await waitForState(() => !operations.flash.toolInstall, 'the install entry clears after readiness is checked again');
            } finally {
                openOcdInstaller.installManagedOpenOcd = realInstaller;
                flashConfiguration.nativeFlashToolReason = toolReason;
                vscode.window.withProgress = progress;
                vscode.window.showErrorMessage = showError;
                await configuration.update('openocdPath', previousOpenOcdPath, vscode.ConfigurationTarget.Global);
            }
        }
        await act('scanProbes');
        assert.equal(await act('setFlashProbe', 'HOST-DAP'), true);
        await waitForState(() => operations.flash.canProgram, 'known project ELF can use the suggested OpenOCD cfg');
        assert.equal(operations.flash.profile.targetConfig, 'target/stm32f1x.cfg');
        assert.equal(operations.flash.targetConfigSuggested, true);

        {
            const origToolReason = flashConfiguration.nativeFlashToolReason;
            const origShowWarning = vscode.window.showWarningMessage;
            const origShowError = vscode.window.showErrorMessage;
            const warnings = [];
            let resolveToolCheck;
            let toolCheckCalls = 0;
            try {
                flashConfiguration.nativeFlashToolReason = () => {
                    toolCheckCalls++;
                    return new Promise(resolve => { resolveToolCheck = resolve; });
                };
                vscode.window.showWarningMessage = async message => { warnings.push(message); };
                vscode.window.showErrorMessage = async () => undefined;
                await configuration.update('openocdPath', path.join(tools, 'delayed', 'openocd.exe'), vscode.ConfigurationTarget.Global);
                const delayedCount = flashPreparations.length;
                const pendingFlash = vscode.commands.executeCommand('keilUtility.flashOrBuild');
                await waitForState(() => toolCheckCalls >= 1 && !!resolveToolCheck, 'flashOrBuild waits for the in-flight tool path check');
                resolveToolCheck(undefined);
                assert.equal(await pendingFlash, true, 'flashOrBuild continues programming once the tool path check succeeds');
                assert.equal(flashPreparations.length, delayedCount + 1, 'flashOrBuild did not drop the flash request');
                assert.equal(warnings.some(message => /Checking the Flash tool path|正在检查烧录工具路径/.test(message)), false,
                    'flashOrBuild must not reject with the transient checking warning');
            } finally {
                resolveToolCheck?.(undefined);
                flashConfiguration.nativeFlashToolReason = origToolReason;
                vscode.window.showWarningMessage = origShowWarning;
                vscode.window.showErrorMessage = origShowError;
                await configuration.update('openocdPath', previousOpenOcdPath, vscode.ConfigurationTarget.Global);
            }
            await waitForState(() => operations.flash.canProgram, 'restored OpenOCD path stays ready');
        }
        await fs.unlink(firmware);
        await act('refreshArtifacts');
        assert.equal(operations.flash.firmware?.path, generatedElf, 'the validated owned ELF remains available if the native AXF is missing');
        assert.equal(operations.flash.firmware.provenance, 'old', 'the fallback never claims to be the current build');
        const beforeDirectFlash = programmed;
        const pickBeforeDirectFlash = vscode.window.showQuickPick;
        try {
            vscode.window.showQuickPick = () => assert.fail('an explicit Flash command must not request another confirmation');
            logEvents.length = 0;
            assert.equal(await act('flash'), true);
            assert.ok(logEvents.includes('Flash Load finished.'), 'programming progress reaches the output channel');
            assert.deepEqual(logEvents[0], { preserveFocus: true }, 'Flash in the editor reveals Keil Utilities before logging progress');
        } finally {
            vscode.window.showQuickPick = pickBeforeDirectFlash;
        }
        assert.equal(programmed, beforeDirectFlash + 1);
        flashPreparations.length = 0;
        await fs.writeFile(firmware, armElfFixture());
        assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        assert.deepEqual(nativeActions.splice(0), ['build']);
        await waitForState(() => operations.flash.canProgram, 'rebuild restores the normal AXF and mirror pair');
        const differentFirmware = armElfFixture();
        differentFirmware[84] = 1;
        await fs.writeFile(firmware, differentFirmware);
        assert.equal(await act('flash'), false, 'changing the native output invalidates the mirrored ELF at flash time');
        assert.equal(flashPreparations.length, 0, 'a stale mirror must not reach the programmer');
        await act('refreshArtifacts');
        assert.equal(operations.flash.firmware, undefined, 'a stale mirror is not selected even though its file still exists');
        assert.equal(operations.flash.canProgram, false);
        assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        assert.deepEqual(nativeActions.splice(0), ['build']);
        await waitForState(() => operations.flash.canProgram, 'a confirmed build restores the project ELF');
        const prepareProjectElf = flashCommands.prepareNativeFlash;
        const beforeReplacement = programmed;
        try {
            flashCommands.prepareNativeFlash = async (...args) => {
                const prepared = await prepareProjectElf(...args);
                await fs.writeFile(firmware, differentFirmware);
                return prepared;
            };
            assert.equal(await act('flash'), false, 'a native image replaced during probe preparation invalidates the mirror');
            assert.equal(programmed, beforeReplacement);
        } finally {
            flashCommands.prepareNativeFlash = prepareProjectElf;
        }
        flashPreparations.length = 0;
        assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        assert.deepEqual(nativeActions.splice(0), ['build']);
        await waitForState(() => operations.flash.canProgram, 'rebuilding after invalidation restores the project ELF');
        await configuration.update('outputMirror', false, vscode.ConfigurationTarget.Global);
        await waitForState(() => !operations.flash.canBuildAndProgram, 'mirror opt-out disables building an AXF target for editor programming');
        assert.equal(operations.flash.canProgram, true, 'a matching existing project ELF can still be programmed');
        assert.match(operations.flash.buildAndProgramReason, /mirror|镜像/i);
        try {
            await configuration.update('outputMirrorDirectory', 'missing-output', vscode.ConfigurationTarget.Global);
            await waitForState(() => !operations.flash.firmware, 'the new mirror directory contains no ELF');
            assert.equal(operations.build.enabled, true, 'normal µVision builds remain available');
            assert.match(operations.flash.firmwareReason, /mirror|镜像/i,
                'a build alone cannot create the missing ELF while output mirroring is off');
            assert.equal(operations.flash.canBuildFirmware, false);
        } finally {
            await configuration.update('outputMirrorDirectory', previousMirrorDirectory, vscode.ConfigurationTarget.Global);
        }
        await configuration.update('outputMirror', previousOutputMirror, vscode.ConfigurationTarget.Global);
        await waitForState(() => operations.flash.canBuildAndProgram && operations.flash.canProgram,
            're-enabling the mirror restores Build and Program');
        await act('browseFirmware');
        assert.equal(browseDirectory, expectedMirror, 'Browse starts at the currently selected project ELF');
        assert.equal(operations.flash.firmware.path, manualElf);
        assert.equal(operations.flash.profile.targetConfig, undefined, 'choosing a serial does not save an inferred target');
        assert.equal(operations.flash.canProgram, false, 'a manual ELF needs an explicitly configured OpenOCD target');
        assert.equal(operations.flash.connectionRecovery, 'configuration');
        await act('configureFlash');
        assert.equal(configuredDevice, undefined, 'the manual ELF configuration picker does not suggest the project chip');
        await act('useTargetFirmware');
        assert.equal(operations.flash.targetConfigSuggested, false, 'restoring the project ELF respects the explicit connection');
        const configureProbe = flashConfiguration.selectNativeFlashProfile;
        try {
            flashConfiguration.selectNativeFlashProfile = async profile => ({ ...profile, adapter: 'stlink', probe: undefined });
            assert.equal(await act('configureFlash'), true);
            assert.equal(operations.flash.canProgram, true);
            assert.equal(await act('flash'), true, 'an automatic ST-Link accepted by readiness reaches the programmer');
            assert.deepEqual(flashPreparations.pop(), { image: generatedElf, probe: undefined });
        } finally {
            flashConfiguration.selectNativeFlashProfile = configureProbe;
        }
        await act('configureFlash');
        scanAttempts = 0;
        await vscode.commands.executeCommand('keilUtility.refresh');
        await waitForState(() => operations?.build.enabled && operations.flash.canProgram &&
            operations.editorDebug?.canConfigure,
        'Build, Flash and debug configuration are ready before chip detection starts');

        detectStarted = false;
        holdDetection = true;
        detection = dispatch({ action: 'detectAnyChip', revision: operations.revision });
        await waitForState(() => detectStarted, 'chip detection reaches its held hardware boundary');
        await waitForState(() => operations?.detector?.detecting, 'the host publishes active chip detection');
        assert.equal(detectOptions.profile.probe, 'OTHER-DAP');
        assert.equal(operations.flash.selectedProbe, 'HOST-DAP', 'diagnosis does not change the selected programming probe');

        assert.equal(operations.build.enabled, false, 'Build is disabled while chip detection reserves the probe');
        assert.equal(operations.flash.canProgram, false, 'Flash is disabled while chip detection reserves the probe');
        assert.equal(operations.flash.canBuildAndProgram, false, 'Build and Program is disabled while detection runs');

        assert.equal(await vscode.commands.executeCommand('keilUtility.build'), false,
            'a direct Build command is rejected while chip detection reserves the probe');
        assert.deepEqual(nativeActions, [], 'direct Build never reaches UV4 during chip detection');
        assert.equal(await vscode.commands.executeCommand('keilUtility.flash'), false,
            'a direct Flash command is rejected while chip detection reserves the probe');
        assert.equal(await vscode.commands.executeCommand('keilUtility.flashOrBuild'), false,
            'the editor toolbar cannot program while chip detection reserves the probe');
        assert.equal(flashPreparations.length, 0, 'direct Flash never prepares a probe session during detection');
        assert.equal(await vscode.commands.executeCommand('keilUtility.debug'), false,
            'a direct Debug command is rejected while chip detection reserves the probe');
        assert.equal(debugStarts, 0, 'direct Debug never reaches the debugger during chip detection');
        assert.equal(await dispatch({ action: 'scanProbes', revision: operations.revision }), false,
            'a probe scan command is rejected while chip detection reserves the probe');
        assert.equal(scanAttempts, 0, 'a conflicting probe scan never reaches the scanner');

        releaseDetection();
        assert.equal(await detection, true, 'chip detection finishes after the hardware boundary is released');
        await waitForState(() => !operations.detector.detecting && operations.idle &&
            operations.build.enabled && operations.flash.canProgram && operations.editorDebug?.canConfigure,
        'reservation release republishes operation readiness');

        assert.equal(await act('scanProbes'), true);
        assert.equal(scanAttempts, 1, 'refresh explicitly queries the combined inventory');
        assert.equal(await act('setFlashProbe', 'MISSING-DAP'), false, 'an unobserved serial cannot be selected');
        assert.equal(await act('setFlashProbe', 'OTHER-DAP'), true);
        assert.equal(operations.flash.selectedProbe, 'OTHER-DAP');
        await act('setFlashBackend', 'jlink');
        assert.deepEqual(operations.flash.probes.map(probe => probe.id), ['123456789'], 'J-Link only lists compatible serials');
        assert.equal(await act('setFlashProbe', 'OTHER-DAP'), false);
        await act('setFlashBackend', 'openocd');
        assert.equal(operations.flash.selectedProbe, 'OTHER-DAP', 'switching back restores the backend-specific probe');
        const previousRevision = operations.revision;
        await act('browseFirmware');
        assert.equal(operations.flash.firmwareSource, 'manual');
        assert.equal(operations.flash.firmware.path, manualElf);
        assert.equal(operations.flash.targetFirmwarePath, generatedElf);
        assert.equal(operations.flash.canProgram, true);
        assert.equal(operations.flash.canBuildAndProgram, false, 'a build cannot verify an unrelated image');
        assert.equal(await act('flash', undefined, previousRevision), false, 'the old image selection is stale');
        assert.equal(await act('buildAndProgram'), false, 'the manual image cannot enter the combined build');
        assert.equal(await act('flash'), true);
        assert.deepEqual(flashPreparations, [{ image: manualElf, probe: 'OTHER-DAP' }]);
        assert.match(operations.flash.log, /Flash Load finished\./);
        const directFlashLabel = programmingLabel;
        assert.match(directFlashLabel, /Flash|烧录/i);
        assert.equal(await vscode.commands.executeCommand('keilUtility.flashOrBuild'), true,
            'the editor toolbar programs with the same configuration as the Flash page');
        assert.deepEqual(nativeActions, [], 'the editor toolbar neither builds nor calls the uVision downloader');
        assert.deepEqual(flashPreparations.pop(), { image: manualElf, probe: 'OTHER-DAP' },
            'the editor toolbar honors the selected ELF and exact probe');
        assert.equal(await act('debugQuick'), false, 'the editor cannot directly launch a debug session');
        assert.equal(await act('attach'), false, 'the editor cannot directly attach a debug session');
        assert.equal(await act('configureEditorDebug', 'jlink'), true);
        assert.deepEqual(editorConfigurations, [
            { project, executable: firmware, backend: 'pyocd' },
            { project, executable: firmware, backend: 'jlink' }
        ], 'configuration uses its own backend and the project output, not the manual flash file');
        assert.equal(scanAttempts, 1, 'debug configuration does not rescan the selected flash probe');
        assert.equal(operations.flash.selectedProbe, 'OTHER-DAP', 'configuration leaves the flash selection intact');
        assert.equal(debugStarts, 0, 'old editor actions and offline configuration do not start debug');
        assert.equal(await vscode.commands.executeCommand('keilUtility.debug'), true);
        assert.equal(debugStarts, 1, 'the separate command palette debug action still starts debugging');
        assert.equal(await vscode.commands.executeCommand('keilUtility.flash'), true,
            'the command palette shares the editor flash configuration');
        assert.deepEqual(nativeActions, [], 'the command palette does not call the uVision downloader');
        assert.deepEqual(flashPreparations.pop(), { image: manualElf, probe: 'OTHER-DAP' },
            'the command palette honors the selected ELF and exact probe');

        await fs.rm(manualElf);
        await act('refreshArtifacts');
        assert.equal(operations.flash.firmwareSource, 'manual');
        assert.equal(operations.flash.firmware.path, manualElf, 'a missing manual image remains selected');
        assert.equal(operations.flash.canProgram, false, 'missing manual firmware cannot fall back to the target');
        assert.equal(operations.flash.kind, 'ready', 'a missing ELF cannot still show a successful download');
        assert.equal(await act('flash'), false);
        assert.equal(await vscode.commands.executeCommand('keilUtility.flashOrBuild'), false,
            'the editor toolbar does not substitute a target image for a missing manual ELF');
        assert.deepEqual(nativeActions, [], 'missing firmware does not trigger an implicit build');
        assert.equal(flashPreparations.length, 1);
        await act('useTargetFirmware');
        assert.equal(operations.flash.firmwareSource, 'target');
        assert.equal(operations.flash.firmware.path, generatedElf);
        assert.equal(operations.flash.log, undefined, 'the target ELF cannot inherit the manual ELF log');
        await fs.rm(generatedElf);
        await act('refreshArtifacts');
        assert.equal(operations.flash.targetFirmwarePath, generatedElf);
        assert.equal(operations.flash.canProgram, false, 'the editor never programs an AXF fallback');
        assert.equal(operations.flash.canBuildAndProgram, true);
        const locateKeil = installation.findKeilExecutable;
        try {
            installation.findKeilExecutable = async () => undefined;
            await vscode.commands.executeCommand('keilUtility.detectInstallation');
            assert.equal(operations.build.enabled, false);
            assert.equal(operations.flash.canBuildFirmware, false);
            assert.equal(operations.flash.firmwareReason, operations.build.reason);
            assert.equal(operations.flash.recovery?.action, 'configureInstallation',
                'a missing ARM ELF should offer the µVision picker when the probe is ready but the compiler is unavailable');
        } finally {
            installation.findKeilExecutable = locateKeil;
            await vscode.commands.executeCommand('keilUtility.detectInstallation');
        }
        assert.equal(operations.flash.canBuildAndProgram, true);
        assert.equal(await vscode.commands.executeCommand('keilUtility.flashOrBuild'), false,
            'the editor toolbar requires the same usable target ELF as the Flash page');
        assert.deepEqual(nativeActions, [], 'missing project ELF does not start a build');
        changeProjectAfterPreflight = true;
        assert.equal(await act('buildAndProgram'), false, 'an editor request cannot silently build changed project metadata');
        assert.deepEqual(nativeActions, [], 'the project conflict is caught before UV4 starts');
        writeBuildImage = false;
        await configuration.update('buildOutput', 'onError', vscode.ConfigurationTarget.Global);
        logEvents.length = 0;
        assert.equal(await act('buildAndProgram'), false, 'copying an unproven AXF after a no-op build does not make the ELF recent');
        assert.equal(operations.build.kind, 'success', 'a skipped download does not change the compiler result');
        assert.equal(operations.flash.kind, 'failed');
        assert.match(operations.flash.detail, /did not verify|无法确认/);
        assert.ok(logEvents.includes(operations.flash.detail), 'the output includes the reason for skipping flash');
        assert.deepEqual(logEvents.filter(event => typeof event !== 'string'), [{ preserveFocus: true }]);
        await configuration.update('buildOutput', undefined, vscode.ConfigurationTarget.Global);
        assert.notEqual(operations.flash.firmware?.provenance, 'recent');
        assert.equal(flashPreparations.length, 1, 'the unproven copy never reaches the probe');
        await fs.rm(generatedElf, { force: true });
        await act('refreshArtifacts');
        const writeOptions = target => fs.writeFile(optionsPath, '<ProjectOpt>\n<!-- edited by UV4 -->\n' +
            ['Debug', 'Release'].map(name => `<Target><TargetName>${name}</TargetName>` +
                `<TargetOption><OPTFL><IsCurrentTarget>${Number(name === target)}</IsCurrentTarget></OPTFL></TargetOption></Target>`)
                .join('') + '\n</ProjectOpt>');
        await writeOptions('Debug');
        await vscode.commands.executeCommand('keilUtility.refresh');
        const listingName = 'probe-reservation.map';
        const listing = path.join(root, listingName);
        const mirrorListing = path.join(expectedMirror, listingName);
        const listingText = 'Memory Map of the image\nLoad Region LR_IROM1 (Base: 0x08000000, Size: 0x20, Max: 0x1000, ABSOLUTE)\n';
        afterBuild = () => Promise.all([
            fs.appendFile(optionsPath, '\n<!-- saved build window state -->\n'),
            fs.writeFile(listing, listingText)
        ]);
        writeBuildImage = true;
        logEvents.length = 0;
        assert.equal(await act('buildAndProgram'), true, 'rewriting non-target options during a build does not prevent programming its new ELF');
        assert.deepEqual(logEvents.filter(event => typeof event !== 'string'), [{ preserveFocus: true }],
            'Build and Flash opens the same channel once across both phases');
        assert.match(logEvents.join('\n'), /0 Error\(s\), 0 Warning\(s\)[\s\S]*Flash Load finished\./);
        assert.equal(programmingLabel, directFlashLabel, 'the combined operation labels its second phase as Flash');
        assert.deepEqual(flashPreparations.at(-1), { image: generatedElf, probe: 'OTHER-DAP' });
        let reportArtifacts;
        try {
            BuildReportPanel.prototype.show = async function () { reportArtifacts = (await this.provider()).data.artifacts; };
            await vscode.commands.executeCommand('keilUtility.buildReport');
        } finally {
            BuildReportPanel.prototype.show = originalReportShow;
        }
        const privateElf = reportArtifacts?.find(file => file.name === path.basename(generatedElf))?.path;
        assert(privateElf && privateElf !== generatedElf, 'the report has its own ELF copy');
        const copied = [path.join(expectedMirror, path.basename(firmware)), generatedElf, mirrorListing, privateElf];
        const stamp = file => fs.stat(file, { bigint: true }).then(({ ino, mtimeNs, ctimeNs }) => [ino, mtimeNs, ctimeNs]);
        const initialCopies = await Promise.all(copied.map(stamp));
        let previousLogDuringBuild;
        afterBuild = () => { previousLogDuringBuild = operations.flash.log; };
        writeBuildImage = false;
        assert.equal(await act('buildAndProgram'), true, 'a no-op can reuse previously proven compiler output for the same target');
        assert.equal(previousLogDuringBuild, undefined, 'the new build clears the previous download log');
        afterBuild = undefined;
        assert.deepEqual(await Promise.all(copied.map(stamp)), initialCopies,
            'an up-to-date build does not replace intact compiler artifact copies');

        await fs.rm(generatedElf);
        await fs.writeFile(mirrorListing, 'modified listing');
        await fs.writeFile(privateElf, 'modified report ELF');
        assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        assert.deepEqual(await fs.readFile(generatedElf), armElfFixture(), 'a no-op build repopulates a missing mirror ELF');
        assert.equal(await fs.readFile(mirrorListing, 'utf8'), listingText, 'a no-op build repairs a modified listing copy');
        assert.deepEqual(await fs.readFile(privateElf), armElfFixture(), 'a no-op build repairs a modified private ELF');

        const publishMirror = outputMirror.mirrorArtifacts;
        await fs.rm(mirrorListing);
        try {
            outputMirror.mirrorArtifacts = async (...args) => {
                const published = await publishMirror(...args);
                assert(published.copied.includes(mirrorListing), 'the real publisher copied the listing');
                await fs.writeFile(mirrorListing, 'listing replaced during publication');
                return published;
            };
            assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        } finally {
            outputMirror.mirrorArtifacts = publishMirror;
        }
        assert.equal(await fs.readFile(mirrorListing, 'utf8'), 'listing replaced during publication');
        assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        assert.equal(await fs.readFile(mirrorListing, 'utf8'), listingText,
            'a listing replaced before cache registration is repaired by the next no-op build');

        const recordBuild = artifacts.FirmwareHistory.prototype.recordBuild;
        const publishedImage = await artifacts.readFirmware(generatedElf);
        assert(publishedImage);
        let invalidated = false;
        try {
            artifacts.FirmwareHistory.prototype.recordBuild = function (owner, before, after, confirmed) {
                if (!invalidated && confirmed && after?.path === firmware) {
                    invalidated = true;
                    recordBuild.call(this, 'another target', publishedImage, undefined, false);
                }
                recordBuild.call(this, owner, before, after, confirmed);
            };
            assert.equal(await act('buildAndProgram'), true,
                'a cached ELF no longer marked recent is republished before Build and Program');
        } finally {
            artifacts.FirmwareHistory.prototype.recordBuild = recordBuild;
        }
        assert(invalidated, 'the other target invalidated provenance without writing to the mirror');

        try {
            await configuration.update('outputMirrorDirectory', 'another-output', vscode.ConfigurationTarget.Global);
            const nextMirror = mirrorDirectory(configured.project, configured.project.targets.find(target => target.name === 'Debug'));
            const nextElf = path.join(nextMirror, path.basename(generatedElf));
            assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
            assert.deepEqual(await fs.readFile(nextElf), armElfFixture(), 'a no-op build honors a changed mirror destination');
        } finally {
            await configuration.update('outputMirrorDirectory', previousMirrorDirectory, vscode.ConfigurationTarget.Global);
        }
        afterBuild = () => writeOptions('Release');
        writeBuildImage = true;
        const beforeChangedTarget = flashPreparations.length;
        assert.equal(await act('buildAndProgram'), false, 'a real target change must block programming after the build');
        assert.equal(flashPreparations.length, beforeChangedTarget, 'a target change never prepares the probe');
        afterBuild = undefined;
        await writeOptions('Debug');
        await vscode.commands.executeCommand('keilUtility.refresh');
        const historyStart = Date.now();
        assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
        const defaultPick = vscode.window.showQuickPick;
        try {
            vscode.window.showQuickPick = async items => {
                const history = await items;
                assert(history.some(({ entry }) => entry?.projectPath === project && entry.target === 'Debug'
                    && entry.started >= historyStart && entry.status === 'success' && entry.elapsedMs >= 0),
                'standalone Build stores a wall-clock history entry and elapsed time');
            };
            await vscode.commands.executeCommand('keilUtility.buildHistory');
        } finally {
            vscode.window.showQuickPick = defaultPick;
        }
        const beforeCheck = nativeActions.length;
        writeBuildImage = false;
        assert.equal(await vscode.commands.executeCommand('keilUtility.flashOrBuild'), true);
        assert.equal(nativeActions.length, beforeCheck, 'the editor toolbar programs an existing target ELF without a build');
        assert.deepEqual(flashPreparations.at(-1), { image: generatedElf, probe: 'OTHER-DAP' });
        assert.equal(await vscode.commands.executeCommand('keilUtility.buildAndProgram'), true);
        assert.deepEqual(nativeActions.slice(beforeCheck), ['build'],
            'the explicit Build and Program shares the configured external probe backend');
        assert.deepEqual(flashPreparations.at(-1), { image: generatedElf, probe: 'OTHER-DAP' },
            'the command uses unchanged, proven output with the configured probe');
        await fs.appendFile(path.join(root, 'debug.c'), '\n/* changed after link */\n');
        const compileRevision = operations.revision;
        assert.equal(await vscode.commands.executeCommand('keilUtility.compileFile', {
            revision: compileRevision, ref: `${compileRevision}:0:0`, contextValue: 'sourceFile'
        }), true);
        assert.equal(singleCompiles, 1);
        const beforeFullBuild = nativeActions.length;
        writeBuildImage = true;
        assert.equal(await vscode.commands.executeCommand('keilUtility.buildAndProgram'), true);
        assert.deepEqual(nativeActions.slice(beforeFullBuild), ['build'],
            'single-file success cannot authorize a stale image');

        let releasePreparation;
        let flashing;
        const prepareBeforeStop = flashCommands.prepareNativeFlash;
        const preparedCount = flashPreparations.length;
        try {
            flashCommands.prepareNativeFlash = async (...args) => {
                const prepared = await prepareBeforeStop(...args);
                const signal = args[4];
                await new Promise(resolve => {
                    releasePreparation = resolve;
                    signal.addEventListener('abort', resolve, { once: true });
                    if (signal.aborted) resolve();
                });
                return prepared;
            };
            flashing = act('flash');
            await waitForState(() => releasePreparation && operations.flash.kind === 'preparing', 'the flash preparation is in progress');
            assert.equal(await vscode.commands.executeCommand('keilUtility.stop'), true);
            await waitForState(() => operations.idle, 'Stop aborts preparation and releases the operation');
            assert.equal(await flashing, false);
            assert.equal(flashPreparations.length, preparedCount + 1);
            assert.equal(operations.flash.kind, 'cancelled');
        } finally {
            releasePreparation?.();
            await flashing;
            flashCommands.prepareNativeFlash = prepareBeforeStop;
        }

        nativeFlashResult = { code: 1, stderr: 'Error: init mode failed (unable to connect to the target)' };
        await configuration.update('buildOutput', 'onError', vscode.ConfigurationTarget.Global);
        logEvents.length = 0;
        assert.equal(await act('flash'), false);
        assert.ok(logEvents.indexOf(nativeFlashResult.stderr) >= 0);
        assert.ok(logEvents.findIndex(event => event.preserveFocus) > logEvents.indexOf(nativeFlashResult.stderr),
            'onError reveals the failed programming log after the error');
        await configuration.update('buildOutput', 'never', vscode.ConfigurationTarget.Global);
        logEvents.length = 0;
        assert.match(operations.flash.detail, /OpenOCD.*(?:chip|芯片)/i);
        assert.match(operations.flash.log, /unable to connect to the target/);
        nativeFlashResult = { code: 0, stderr: 'shutdown command invoked' };
        assert.equal(await act('flash'), false, 'an early successful process exit cannot stand in for programming');
        assert.ok(logEvents.includes(nativeFlashResult.stderr) && logEvents.every(event => typeof event === 'string'),
            'manual mode still records flash output without opening it');
        await configuration.update('buildOutput', undefined, vscode.ConfigurationTarget.Global);
        assert.equal(operations.flash.kind, 'failed');
        assert.match(operations.flash.detail, /OpenOCD.*(?:confirm|确认)/i);

        assert.equal(await act('setFlashBackend', 'jlink'), true);
        assert.equal(operations.flash.log, undefined, 'J-Link does not inherit a failed OpenOCD log');
        await act('scanProbes');
        assert.equal(await act('setFlashProbe', '123456789'), true);
        await waitForState(() => operations.flash.canProgram, 'the J-Link profile is ready');
        nativeFlashResult = { code: 1, stderr: '' };
        const showErrorMessage = vscode.window.showErrorMessage;
        const notifications = [];
        try {
            vscode.window.showErrorMessage = async (...message) => { notifications.push(message); };
            const beforeProgram = programmed;
            assert.equal(await vscode.commands.executeCommand('keilUtility.flashOrBuild'), false);
            assert.equal(programmed, beforeProgram + 1, 'the selected backend attempted to program');
            assert.equal(notifications.length, 1, 'a silent exit must still notify the editor toolbar user');
            assert.match(notifications[0][0], /Flash failed|烧录失败/i);
            assert.match(notifications[0][1], /View output|查看输出/i);
            nativeFlashResult = { code: 1, stderr: 'Cannot connect to target.\nSession closed' };
            assert.equal(await vscode.commands.executeCommand('keilUtility.flashOrBuild'), false);
            assert.match(operations.flash.detail, /target power|板卡供电/);
            assert.match(operations.flash.detail, /Cannot connect to target\./);
            assert.equal(programmed, beforeProgram + 2, 'diagnosis does not retry programming');
        } finally {
            vscode.window.showErrorMessage = showErrorMessage;
            nativeFlashResult = undefined;
        }

        await act('setFlashBackend', 'pyocd');
        await act('scanProbes');
        assert.equal(await act('setFlashProbe', 'HOST-DAP'), true);
        assert.equal(operations.flash.profile.target, 'stm32f103c8');
        await fs.writeFile(manualElf, armElfFixture());
        await act('browseFirmware');
        assert.equal(operations.flash.firmwareSource, 'manual');
        try {
            vscode.window.showQuickPick = async items => (await items).find(choice => choice.backend === 'openocd');
            await vscode.commands.executeCommand('keilUtility.selectFlashBackend');
        } finally {
            vscode.window.showQuickPick = defaultPick;
        }
        await vscode.commands.executeCommand('keilUtility.configureFlash');
        assert.equal(configuredDevice, 'STM32F103C8');
        const updatedProject = (await fs.readFile(project, 'utf8'))
            .replace('<Device>STM32F103C8</Device>', '<Device>RP2040</Device>');
        await fs.writeFile(project, updatedProject);
        await vscode.commands.executeCommand('keilUtility.refresh');
        assert.equal(operations.project.device, 'RP2040');
        assert.equal(operations.flash.profile.backend, 'openocd', 'the downloader choice survives a changed device');
        assert.equal(operations.flash.selectedProbe, 'HOST-DAP', 'the physical probe survives a changed device');
        assert.equal(operations.flash.targetConfigSuggested, true,
            'the new chip receives its own suggested script instead of the old one');
        assert.notEqual(operations.flash.profile.targetConfig, 'target/stm32f1x.cfg',
            'an old chip script is not applied to the new chip');
        assert.equal(operations.flash.firmwareSource, 'target', 'the old manual firmware is not carried to a changed device');
        await fs.stat(generatedElf);
        assert.equal(operations.flash.firmware, undefined, 'the existing old chip ELF is not selected for the changed target');
        assert.equal(await vscode.commands.executeCommand('keilUtility.flash'), false,
            'the shared command palette requires a target image for the changed device');
        const reconfigureProbe = flashConfiguration.selectNativeFlashProfile;
        try {
            flashConfiguration.selectNativeFlashProfile = async profile => ({ ...profile, adapter: 'stlink', probe: undefined });
            assert.equal(await act('configureFlash'), true);
        } finally {
            flashConfiguration.selectNativeFlashProfile = reconfigureProbe;
        }
        await act('scanProbes');
        assert.equal(await act('setFlashProbe', 'HOST-STLINK'), true);
        assert.equal(operations.flash.targetConfigSuggested, false, 'RP2040 is not recommended to ST-Link HLA');
        assert.equal(operations.flash.canBuildAndProgram, false);

        let reportProvider;
        BuildReportPanel.prototype.show = async function () { reportProvider = this.provider; };
        await vscode.commands.executeCommand('keilUtility.buildReport');
        const oldReport = await reportProvider();
        assert.equal(oldReport.data.project.target, 'Debug');
        await writeOptions('Release');
        await vscode.commands.executeCommand('keilUtility.refresh');
        const beforeRebuild = nativeActions.length;
        await oldReport.rebuild();
        assert.deepEqual(nativeActions.slice(beforeRebuild), [], 'a stale report cannot rebuild the new active target');
        await writeOptions('Debug');
        await vscode.commands.executeCommand('keilUtility.refresh');
        await oldReport.rebuild();
        assert.deepEqual(nativeActions.slice(beforeRebuild), [], 'the old revision remains stale even back on the same target');
        const currentReport = await reportProvider();
        await currentReport.rebuild();
        assert.deepEqual(nativeActions.slice(beforeRebuild), ['rebuild'], 'the current report can rebuild its own target');

        await fs.writeFile(nativeElf, armElfFixture());
        await editProject(await readProjectSnapshot(project), 'Debug', {
            kind: 'output', directory: path.dirname(nativeElf), name: path.basename(nativeElf), hex: false
        });
        await vscode.commands.executeCommand('keilUtility.refresh');
        await waitForState(() => operations.flash.firmware?.path === nativeElf,
            'a target configured for ELF directly selects its native output');

        const outputAlias = path.join(root, 'output-alias');
        const archivedMirror = path.join(root, 'archived-mirror');
        const aliasImage = path.join(outputAlias, 'aliased-native.elf');
        const mirrorAliasImage = path.join(expectedMirror, path.basename(aliasImage));
        await fs.symlink(expectedMirror, outputAlias, 'junction');
        try {
            await editProject(await readProjectSnapshot(project), 'Debug', {
                kind: 'output', directory: outputAlias, name: path.basename(aliasImage), hex: false
            });
            await vscode.commands.executeCommand('keilUtility.refresh');
            writeBuildImage = false;
            afterBuild = () => fs.writeFile(aliasImage, armElfFixture());
            assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
            afterBuild = undefined;
            const nativeStamp = await stamp(aliasImage);

            await fs.rename(expectedMirror, archivedMirror);
            await fs.mkdir(expectedMirror);
            await fs.unlink(outputAlias);
            await fs.symlink(archivedMirror, outputAlias, 'junction');
            assert.deepEqual(await stamp(aliasImage), nativeStamp, 'the native file is unchanged after retargeting the junction');
            await assert.rejects(fs.stat(mirrorAliasImage), { code: 'ENOENT' });
            assert.equal(await vscode.commands.executeCommand('keilUtility.build'), true);
            assert.deepEqual(await fs.readFile(mirrorAliasImage), armElfFixture(),
                'a no-op build publishes the missing mirror after the native directory alias changes');
        } finally {
            afterBuild = undefined;
            await fs.rm(outputAlias, { force: true });
        }

        console.log('Extension Host: chip detection reserves the probe from Build, Flash, Debug and probe scans.');
        console.log('Extension Host: Cortex-Debug configuration is independent of the flash image and probe.');
        console.log('Extension Host: full-build history, strict report rebuild and artifact handoff passed.');
    } finally {
        releaseDetection();
        await detection?.catch(() => undefined);
        chipDetection.detectChip = originalDetectChip;
        flashCommands.scanFlashProbes = originalScanProbes;
        flashCommands.scanProbeInventory = originalScanInventory;
        usbPresence.scanUsbProbePresence = originalUsbScan;
        flashCommands.prepareNativeFlash = originalPrepareFlash;
        flashConfiguration.nativeFlashToolReason = originalToolReason;
        flashConfiguration.selectNativeFlashProfile = originalSelectFlash;
        buildWorkflows.planSingleFileCompile = originalPlanCompile;
        buildWorkflows.runSingleFileCompile = originalRunCompile;
        debuggerModule.readTargetDebugStatus = originalDebugStatus;
        debuggerModule.startTargetDebug = originalStartDebug;
        debuggerModule.configureFlashEditorDebug = originalConfigureEditorDebug;
        vscode.extensions.getExtension = originalGetExtension;
        vscode.debug.startDebugging = originalStartDebugging;
        vscode.window.showOpenDialog = originalOpenDialog;
        vscode.window.createOutputChannel = createOutputChannel;
        vscode.window.showQuickPick = originalQuickPick;
        uv4.runUv4 = originalRunUv4;
        projectFiles.assertProjectSnapshot = originalAssertProjectSnapshot;
        FlashPanel.prototype.update = originalPanelUpdate;
        BuildReportPanel.prototype.show = originalReportShow;
        if (trustDescriptor) Object.defineProperty(vscode.workspace, 'isTrusted', trustDescriptor);
        else delete vscode.workspace.isTrusted;
        await fs.writeFile(project, originalProject);
        await fs.rm(optionsPath, { force: true });
        await fs.rm(firmware, { force: true });
        if (generatedElf) await fs.rm(generatedElf, { force: true });
        await fs.rm(manualElf, { force: true });
        await fs.rm(nativeElf, { force: true });
        await configuration.update('installDirectory', previousInstallation, vscode.ConfigurationTarget.Global);
        await configuration.update('openocdPath', previousOpenOcdPath, vscode.ConfigurationTarget.Global);
        await configuration.update('outputMirror', previousOutputMirror, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('keilUtility.detectInstallation');
        await vscode.commands.executeCommand('keilUtility.refresh');
        await fs.rm(tools, { recursive: true, force: true });
    }
}

module.exports = {
    async run() {
        try {
            await run();
        } catch (error) {
            console.error(error);
            throw error;
        }
    }
};
