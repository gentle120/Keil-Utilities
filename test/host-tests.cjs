const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const diagnosticsChannels = [];
const diagnosticsText = [];
const originalCreateOutputChannel = vscode.window.createOutputChannel;
vscode.window.createOutputChannel = function (name, ...args) {
    const channel = originalCreateOutputChannel.call(this, name, ...args);
    if (/diagnostic|诊断/i.test(String(name))) {
        diagnosticsChannels.push(String(name));
        const appendLine = channel.appendLine.bind(channel);
        channel.appendLine = line => {
            diagnosticsText.push(String(line));
            appendLine(line);
        };
    }
    return channel;
};
const { buildArtifacts } = require('../out/src/artifacts');
const { writeCppProperties } = require('../out/src/cppProperties');
const { KeilCppProvider } = require('../out/src/cppProvider');
const { editProject, readProjectSnapshot } = require('../out/src/projectFiles');
const { verifyEnvironmentDiagnostics } = require('./host-environment-regression.cjs');
const { verifyPostCleanRefresh } = require('./host-refresh-regression.cjs');
const { verifySharedLegacyOutput } = require('./host-legacy-output-regression.cjs');

const providerId = require('./extension-id.cjs');
const managedCpp = configurations => configurations.find(entry =>
    /^Keil Utilities(?: \(\d+\))?$/.test(entry?.name ?? '') &&
    Array.isArray(entry?.includePath) && Array.isArray(entry?.defines) &&
    entry?.compilerPath === '' && entry?.intelliSenseMode === 'clang-arm' && Array.isArray(entry?.browse?.path) &&
    entry.browse.limitSymbolsToIncludedHeaders === true);
const minimalProject = (name, compiler = 'TargetArmAds') => `<Project><Targets><Target><TargetName>${name}</TargetName>` +
    `<TargetOption><${compiler}/></TargetOption></Target></Targets></Project>`;

function optionsXml(active, release = 'Release') {
    const target = name => `<Target><TargetName>${name}</TargetName><TargetOption><OPTFL><IsCurrentTarget>${name === active ? 1 : 0}</IsCurrentTarget></OPTFL></TargetOption></Target>`;
    return `<ProjectOpt>${target('Debug')}${release ? target(release) : ''}</ProjectOpt>`;
}

async function copyTwoTargets(project) {
    const fixtures = path.join(__dirname, 'fixtures');
    await Promise.all([
        fs.copyFile(path.join(fixtures, 'TwoTargets.uvprojx'), project),
        ...['debug.c', 'release.c'].map(file => fs.copyFile(path.join(fixtures, file), path.join(path.dirname(project), file)))
    ]);
}

async function activateForAppendImports(root) {
    const extension = vscode.extensions.getExtension(providerId);
    if (extension.isActive) return;
    const { StateStore } = require('../out/src/state/stateStore');
    const originalGet = StateStore.prototype.get;
    // A previously imported, since-deleted project leaves history without adding a discovery candidate.
    const previous = path.join(path.dirname(root), 'Previously Imported.uvprojx');
    StateStore.prototype.get = function (key) {
        const value = originalGet.call(this, key);
        return key === 'imports' && !value?.length ? [previous] : value;
    };
    try {
        await extension.activate();
    } finally {
        StateStore.prototype.get = originalGet;
    }
}

async function waitForState(predicate, description) {
    const deadline = Date.now() + 7000;
    do {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 80));
    } while (Date.now() < deadline);
    assert.fail(description);
}

async function changeWorkspaceFolders(index, count, ...folders) {
    let changed = false;
    const subscription = vscode.workspace.onDidChangeWorkspaceFolders(() => { changed = true; });
    try {
        assert.equal(vscode.workspace.updateWorkspaceFolders(index, count, ...folders), true);
        await waitForState(() => changed, 'VS Code confirms the workspace folder change');
    } finally {
        subscription.dispose();
    }
}

async function runConfiguredTask(label, timeoutMs = 15000) {
    const deadline = Date.now() + 5000;
    let task;
    do {
        const tasks = await vscode.tasks.fetchTasks({ type: 'keil-utility' });
        task = tasks.find(entry => entry.name === label);
        if (!task) await new Promise(resolve => setTimeout(resolve, 100));
    } while (!task && Date.now() < deadline);
    assert(task, `Could not resolve the configured task ${label}.`);
    assert.equal(task.presentationOptions.reveal, vscode.TaskRevealKind.Never, 'tasks.json can keep a configured task hidden');
    let timer;
    let subscription;
    const finished = new Promise((resolve, reject) => {
        subscription = vscode.tasks.onDidEndTask(event => {
            if (event.execution.task.name === label) resolve(event.exitCode);
        });
        timer = setTimeout(() => reject(new Error(`${label} did not finish within ${timeoutMs} ms.`)), timeoutMs);
    });
    let execution;
    try {
        execution = await vscode.tasks.executeTask(task);
        return await finished;
    } finally {
        clearTimeout(timer);
        subscription.dispose();
        if (execution && vscode.tasks.taskExecutions.includes(execution)) execution.terminate();
    }
}

function withDeadline(promise, label, timeoutMs) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms.`)), timeoutMs);
        })
    ]).finally(() => clearTimeout(timer));
}

async function verifyPreLaunchBuild(root) {
    const debuggerModule = require('../out/src/cortexDebug');
    const uv4 = require('../out/src/uv4');
    const originalStart = debuggerModule.startTargetDebug;
    const originalRun = uv4.runUv4;
    const project = path.join(root, 'PreLaunch Board.uvprojx');
    const installation = path.join(root, 'Keil');
    const events = [];
    const debugName = 'Keil Utilities pre-launch task regression';
    const debugProgram = path.join(root, 'prelaunch-debug-target.js');
    let taskExecution;
    let taskRunning = false;
    let taskExitCode;
    let debugStartResult;
    let debugSession;
    let cleaningUp = false;
    const taskStarted = vscode.tasks.onDidStartTask(event => {
        if (event.execution.task.name === 'Pre-launch build') {
            taskExecution = event.execution;
            taskRunning = true;
            events.push('task started');
        }
    });
    const taskEnded = vscode.tasks.onDidEndTask(event => {
        if (event.execution === taskExecution) {
            taskRunning = false;
            events.push('task ended');
        }
    });
    const taskProcessEnded = vscode.tasks.onDidEndTaskProcess(event => {
        if (event.execution === taskExecution) taskExitCode = event.exitCode;
    });
    const debugStarted = vscode.debug.onDidStartDebugSession(session => {
        if (session.name !== debugName) return;
        debugSession = session;
        events.push('adapter launch');
        if (cleaningUp) void vscode.debug.stopDebugging(session);
    });
    const debugEnded = vscode.debug.onDidTerminateDebugSession(session => {
        if (session.name === debugName) events.push('adapter terminated');
    });
    try {
        await copyTwoTargets(project);
        await fs.writeFile(debugProgram, 'setInterval(() => {}, 1000);\n');
        const executable = path.join(installation, 'UV4', 'UV4.exe');
        await fs.mkdir(path.dirname(executable), { recursive: true });
        await fs.writeFile(executable, '');
        await fs.mkdir(path.join(root, '.vscode'), { recursive: true });
        await fs.writeFile(path.join(root, '.vscode', 'tasks.json'), JSON.stringify({
            version: '2.0.0',
            tasks: [{
                label: 'Pre-launch build',
                type: 'keil-utility',
                operation: 'build',
                group: { kind: 'build', isDefault: true },
                problemMatcher: [],
                presentation: { reveal: 'never' }
            }]
        }));

        await vscode.extensions.getExtension(providerId).activate();
        await vscode.workspace.getConfiguration('keilUtility')
            .update('installDirectory', installation, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('keilUtility.discover');
        await vscode.commands.executeCommand('keilUtility.useProject', project);
        await vscode.commands.executeCommand('keilUtility.detectInstallation');

        uv4.runUv4 = async (_tool, action, _path, _target, _signal, beforeSpawn) => {
            assert.equal(action, 'build');
            events.push('build');
            await beforeSpawn?.();
            events.push('build complete');
            return { code: 0, signal: null, output: '"Debug" - 0 Error(s), 0 Warning(s).' };
        };
        debuggerModule.startTargetDebug = async (debugProject, _target, _request, _state, _text, beforeStart) => {
            await beforeStart();
            const nodeDebugger = vscode.extensions.getExtension('ms-vscode.js-debug');
            assert(nodeDebugger, 'VS Code test host includes the built-in Node debugger');
            await nodeDebugger.activate();
            const started = await withDeadline(vscode.debug.startDebugging(
                vscode.workspace.getWorkspaceFolder(vscode.Uri.file(debugProject.path)), {
                    type: 'node',
                    name: debugName,
                    request: 'launch',
                    program: debugProgram,
                    preLaunchTask: 'Pre-launch build'
                }), 'VS Code Debug preLaunchTask', 5000);
            debugStartResult = started;
            events.push(`debug start result: ${started}`);
            assert.equal(started, true,
                `VS Code starts the debug adapter after the build task (events: ${events.join(', ')})`);
            const session = await withDeadline(new Promise(resolve => {
                if (debugSession) resolve(debugSession);
                else {
                    const subscription = vscode.debug.onDidStartDebugSession(startedSession => {
                        if (startedSession.name !== debugName) return;
                        subscription.dispose();
                        resolve(startedSession);
                    });
                }
            }), 'Node debug adapter startup', 5000);
            assert.equal(session.type, 'pwa-node');
            await vscode.debug.stopDebugging(session);
            return 'started';
        };

        const result = await withDeadline(vscode.commands.executeCommand('keilUtility.debug'),
            'Keil Utilities Debug command', 7000);
        assert.equal(result, true,
            `the Debug command completes (events: ${events.join(', ')}; task exit code: ${taskExitCode}; ` +
            `startDebugging result: ${debugStartResult})`);
        assert.deepEqual(events, ['task started', 'build', 'build complete', 'task ended',
            'adapter launch', 'debug start result: true', 'adapter terminated'],
            'the same-project pre-launch build runs once and finishes before adapter startup');

        const completedRun = uv4.runUv4;
        const successfulLog = '"Debug" - 0 Error(s), 0 Warning(s).';
        let completedSignal;
        let finishLogRead;
        uv4.runUv4 = async (_tool, action, _path, _target, signal, beforeSpawn, onOutput) => {
            assert.equal(action, 'build');
            completedSignal = signal;
            await beforeSpawn?.();
            onOutput?.(`${successfulLog}\n`);
            await new Promise(resolve => { finishLogRead = resolve; });
            return { code: 0, signal: null, output: successfulLog, cancelled: false };
        };
        try {
            const build = vscode.commands.executeCommand('keilUtility.build');
            await waitForState(() => completedSignal && finishLogRead,
                'the successful UV4 result remains pending during final log reading');
            assert.equal(await vscode.commands.executeCommand('keilUtility.stop'), true);
            assert.equal(completedSignal.aborted, true, 'Stop aborts the operation signal during final log reading');
            finishLogRead();
            assert.equal(await build, true,
                'the host preserves a successful UV4 result after the later operation abort');
            console.log('Extension Host: stopping during final log reading preserves a completed build.');
        } finally {
            finishLogRead?.();
            uv4.runUv4 = completedRun;
        }
        console.log('Extension Host: same-project preLaunchTask build completes before Debug adapter startup.');
    } finally {
        cleaningUp = true;
        if (debugSession) await vscode.debug.stopDebugging(debugSession);
        if (taskRunning) taskExecution?.terminate();
        taskStarted.dispose();
        taskEnded.dispose();
        taskProcessEnded.dispose();
        debugStarted.dispose();
        debugEnded.dispose();
        debuggerModule.startTargetDebug = originalStart;
        uv4.runUv4 = originalRun;
    }
}

async function verifyWorkspaceBuild(root) {
    if (process.platform !== 'win32') return;
    const uv4 = require('../out/src/uv4');
    const { mirrorDirectory } = require('../out/src/outputMirror');
    const { WorkbenchViews } = require('../out/src/workbenchViews');
    const { FlashPanel } = require('../out/src/flashPanel');
    const originalFlashUpdate = FlashPanel.prototype.update;
    const originalRun = uv4.runUv4;
    const originalUpdate = WorkbenchViews.prototype.update;
    const healthy = path.join(root, 'Healthy.uvprojx');
    const broken = path.join(root, 'Broken.uvprojx');
    const options = path.join(root, 'Broken.uvoptx');
    const source = path.join(root, 'workspace.c');
    const native = path.join(root, 'Objects', 'workspace.axf');
    const listing = path.join(root, 'Objects', 'workspace.map');
    const installation = path.join(root, 'Mock Keil');
    const tool = path.join(installation, 'UV4', 'UV4.exe');
    const config = vscode.workspace.getConfiguration('keilUtility');
    const command = (name, ...args) => vscode.commands.executeCommand(`keilUtility.${name}`, ...args);
    const validOptions = optionsXml('Debug', null);
    let workbench;
    let state;
    try {
        FlashPanel.prototype.update = function () {
            state = this.readState();
            return originalFlashUpdate.call(this);
        };
        WorkbenchViews.prototype.update = function (...args) {
            workbench = this;
            return originalUpdate.apply(this, args);
        };
        await fs.mkdir(path.dirname(tool), { recursive: true });
        await fs.mkdir(path.dirname(native), { recursive: true });
        const healthyXml = minimalProject('Debug').replace('<TargetArmAds/>', '<TargetArmAds/><TargetCommonOption>' +
            '<OutputDirectory>Objects\\</OutputDirectory><OutputName>workspace</OutputName>' +
            '<CreateExecutable>1</CreateExecutable></TargetCommonOption>');
        await Promise.all([
            fs.writeFile(healthy, healthyXml), fs.writeFile(broken, minimalProject('Debug')),
            fs.writeFile(options, validOptions), fs.writeFile(tool, ''),
            fs.writeFile(source, 'int workspace_value;\n'),
            fs.writeFile(listing, 'older listing not created by this build')
        ]);
        await vscode.extensions.getExtension(providerId).activate();
        await config.update('installDirectory', installation, vscode.ConfigurationTarget.Global);
        await config.update('workspaceBuild.continueOnError', true, vscode.ConfigurationTarget.Global);
        await command('detectInstallation');
        await command('discover');
        await command('useProject', broken);
        const row = workbench.projectItems().find(item => item.path === broken);
        assert(row, 'the active project has a path-based row');
        await fs.writeFile(options, validOptions.replace('</ProjectOpt>', '<!-- saved by Keil --></ProjectOpt>'));
        await command('refresh');
        assert(workbench.state().revision > row.revision, 'external metadata was refreshed without changing the target');
        assert.equal(workbench.state().target.name, 'Debug');
        await command('exitProject', row);
        assert(!workbench.projectItems().some(item => item.path === broken), 'the stale row still closes its specified project');
        assert(workbench.projectItems().some(item => item.path === healthy), 'closing a stale row does not close another project');
        await command('restoreProject', broken);
        await command('useProject', broken);
        await fs.writeFile(options, '<ProjectOpt>');
        assert.equal(await command('refresh'), false);
        assert.equal(workbench.state().broken, true, 'the unreadable project is the active one');

        const built = [];
        uv4.runUv4 = async (executable, action, file, target, _signal, beforeSpawn) => {
            built.push([file, target]);
            assert.equal(executable, tool);
            assert.equal(action, 'rebuild');
            assert.equal(file, healthy);
            await beforeSpawn();
            await fs.writeFile(native, 'new image from the healthy project');
            return { code: 1, signal: null, output: 'workspace.c(1): warning W123: Workspace warning\n' +
                '"Debug" - 0 Error(s), 1 Warning(s).' };
        };
        assert.equal(await command('workspaceRebuild'), false, 'one malformed project still makes the aggregate result fail');
        assert.deepEqual(built, [[healthy, 'Debug']], 'continueOnError builds the healthy project even when the active member is broken');
        assert.equal(workbench.state().buildKind, 'failed');
        assert(vscode.languages.getDiagnostics(vscode.Uri.file(source)).some(diagnostic =>
            diagnostic.source === 'Keil' && diagnostic.code === 'W123' && diagnostic.severity === vscode.DiagnosticSeverity.Warning));
        const { project } = await readProjectSnapshot(healthy);
        const mirror = mirrorDirectory(project, project.targets[0]);
        assert.equal(await fs.readFile(path.join(mirror, 'workspace.elf'), 'utf8'), 'new image from the healthy project');
        assert.equal(existsSync(path.join(mirror, 'workspace.map')), false, 'the stale listing is not attributed to the healthy build');
        assert.equal(existsSync(path.join(path.dirname(native), 'workspace.elf')), false, 'generated ELF stays out of native outputs');
        await command('useProject', healthy);
        await command('buildFlash');
        assert.equal(await command('workspaceRebuild'), false);
        assert.equal(state.build.kind, 'failed', 'the whole workspace still reports the broken member');
        assert.equal(state.flash.firmware?.provenance, 'recent', 'the active project produced a verified image');
        assert.equal(state.flash.firmwareReason, undefined, 'a failed peer cannot invalidate a verified active target');
        console.log('Extension Host: stale project rows close by path, and healthy workspace builds publish diagnostics and owned artifacts.');
    } finally {
        uv4.runUv4 = originalRun;
        WorkbenchViews.prototype.update = originalUpdate;
        FlashPanel.prototype.update = originalFlashUpdate;
        await fs.writeFile(options, validOptions);
    }
}

async function verifyCombinedOperation(project, executable) {
    const uv4 = require('../out/src/uv4');
    const commands = require('../out/src/projectCommands');
    const debuggerModule = require('../out/src/cortexDebug');
    const { FlashPanel } = require('../out/src/flashPanel');
    const { WorkbenchViews } = require('../out/src/workbenchViews');
    const originalRun = uv4.runUv4;
    const originalConfirm = commands.confirmOperation;
    const originalUpdate = FlashPanel.prototype.update;
    const originalWorkbenchUpdate = WorkbenchViews.prototype.update;
    const originalDebugStatus = debuggerModule.readTargetDebugStatus;
    const originalConfigureDebug = debuggerModule.configureTargetDebug;
    const originalStartDebug = debuggerModule.startTargetDebug;
    const attempts = [];
    const confirmations = [];
    const totals = '"host.release" - 0 Error(s), 0 Warning(s).';
    const linkerMessage = 'Error: L6218E: Undefined symbol test_missing (referred from host-main.o).';
    let next;
    let operations;
    let workbenchTooltip;
    let buildButton;
    let dispatch;
    let updateFirmware = false;
    let replaceBeforeSpawn = false;
    let passedFlashPreflight;
    try {
        FlashPanel.prototype.update = function () {
            operations = this.readState();
            dispatch = this.receive;
            return originalUpdate.call(this);
        };
        WorkbenchViews.prototype.update = function () {
            originalWorkbenchUpdate.call(this);
            workbenchTooltip = this.buildStatus.tooltip;
            buildButton = this.buildStatus.command;
        };
        uv4.runUv4 = async (_exe, action, _file, _target, _signal, beforeSpawn) => {
            attempts.push(action);
            if (action === 'flash' && replaceBeforeSpawn) await fs.appendFile(executable, 'replacement image');
            await beforeSpawn();
            if (action === 'flash') {
                assert.equal(buildButton, undefined, 'the status bar must not stop programming as if it were a build');
                passedFlashPreflight = true;
                return { code: 0, signal: null, output: 'Flash Load finished.' };
            }
            assert.equal(action, 'build');
            if (updateFirmware) await fs.appendFile(executable, 'new image');
            return { signal: null, ...next };
        };
        commands.confirmOperation = async (...args) => {
            confirmations.push(args);
            return false;
        };
        await vscode.commands.executeCommand('keilUtility.refresh');
        await vscode.commands.executeCommand('keilUtility.buildFlash');
        assert.deepEqual(attempts, [], 'opening Build and Flash runs no native action');
        assert(operations.build.metrics.some(metric => metric.value.endsWith(' B')), 'baseline includes native program size');
        for (next of [
            { code: 0, output: 'Intermediate check: 0 errors, 0 warnings\nNo final target result.', changed: true },
            { code: 0, output: `Program Size: Code=99 RO-data=2 RW-data=3 ZI-data=4\n${totals}`, cancelled: true },
            { code: 2, output: `${linkerMessage}\n"host.release" - 1 Error(s), 0 Warning(s).` },
            { code: 2, output: `release.c:2:4: warning: unused variable\n${linkerMessage}`, noTotals: true },
            { code: 0, output: totals }
        ]) {
            updateFirmware = !!next.changed;
            assert.equal(await vscode.commands.executeCommand('keilUtility.buildAndProgram'), false);
            assert.equal(confirmations.length, 0, 'failed, cancelled, unconfirmed or unchanged old output never opens confirmation');
            if (next.changed || next.cancelled) {
                assert.deepEqual(operations.build.metrics, [], 'an unfinished build must not show old or cancelled size');
            }
            if (next.cancelled) {
                assert.equal(operations.build.kind, 'cancelled');
                const values = operations.build.attempt.map(row => row.value);
                assert(values.includes(project) && values.includes('Target 1'));
                assert(values.includes('0'), 'the process exit status does not override cancellation');
            }
            if (next.code === 2) {
                assert.deepEqual(operations.build.messages, [linkerMessage]);
                assert.equal(operations.build.report, !!next.noTotals, 'the Problems link depends on an actual source diagnostic');
                assert(!vscode.languages.getDiagnostics().some(([, items]) => items.some(item =>
                    item.message.includes('test_missing'))), 'the native linker message must not become a fake file diagnostic');
            }
            if (next.noTotals) {
                assert.equal(operations.build.kind, 'failed');
                assert.equal(operations.build.summary, undefined, 'a partial log cannot claim zero errors');
                assert.deepEqual(operations.build.metrics, []);
                assert.doesNotMatch(workbenchTooltip, /\d+\s+(?:Errors?|Warnings?)/i);
            }
        }
        assert.deepEqual(attempts, Array(5).fill('build'));
        assert.equal(await vscode.commands.executeCommand('keilUtility.flash'), true);
        assert.deepEqual(attempts.slice(-1), ['flash']);
        assert.equal(passedFlashPreflight, true);
        assert.equal(confirmations.length, 0, 'explicit Flash does not ask again');
        updateFirmware = true;
        assert.equal(await vscode.commands.executeCommand('keilUtility.buildAndProgram'), true);
        assert.deepEqual(attempts.slice(-2), ['build', 'flash']);
        assert.equal(confirmations.length, 0, 'Build and Program also does not ask again');
        passedFlashPreflight = false;
        replaceBeforeSpawn = true;
        assert.equal(await vscode.commands.executeCommand('keilUtility.flash'), false);
        assert.equal(attempts.at(-1), 'flash', 'the operation reached the native pre-spawn boundary');
        assert.equal(passedFlashPreflight, false, 'native programming rejects an image replaced during preparation');
        replaceBeforeSpawn = false;

        const configureRequests = [];
        debuggerModule.readTargetDebugStatus = (_project, _target, request) => request === 'launch'
            ? { profile: 'Launch board', source: 'folder', reason: 'Debug executable not verified.' }
            : { issue: 'configuration', reason: 'The saved Attach binding is unavailable.' };
        debuggerModule.configureTargetDebug = async (_project, _target, request, _state, _text, preflight) => {
            await preflight();
            configureRequests.push(request);
        };
        await vscode.commands.executeCommand('keilUtility.refresh');
        const launchFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project));
        assert.deepEqual(operations.editorDebug, {
            launchFile: path.join(launchFolder.uri.fsPath, '.vscode', 'launch.json'),
            executable,
            canConfigure: true,
            reason: undefined
        }, 'the editor offers offline configuration without adopting a saved debug binding');
        assert.equal(operations.debug, undefined, 'the editor does not expose legacy launch or attach readiness');
        assert.equal(await dispatch({ action: 'recoverAttach', revision: operations.revision, value: 'configureAttach' }), false);
        assert.deepEqual(configureRequests, [], 'the editor does not change a legacy binding');
        await vscode.commands.executeCommand('keilUtility.configureAttach');
        assert.deepEqual(configureRequests, ['attach']);
        debuggerModule.readTargetDebugStatus = originalDebugStatus;
        debuggerModule.configureTargetDebug = originalConfigureDebug;

        const immediateRun = uv4.runUv4;
        let runningSignal;
        let releaseProcess;
        uv4.runUv4 = async (_exe, action, _file, _target, signal, beforeSpawn, onOutput) => {
            assert.equal(action, 'build');
            runningSignal = signal;
            await beforeSpawn();
            onOutput?.('compiling host-main.c...\n');
            await new Promise(resolve => { releaseProcess = resolve; });
            return { code: 1, signal: null, output: 'compiling host-main.c...\n', cancelled: signal.aborted };
        };
        try {
            const build = vscode.commands.executeCommand('keilUtility.build');
            await waitForState(() => runningSignal && releaseProcess && operations.operation, 'toolbar build owns a cancellable operation');
            const operationRevision = operations.revision;
            assert.equal(await dispatch({ action: 'stop', revision: operationRevision - 1 }), false,
                'a stale stop request cannot cancel a different operation');
            assert.equal(runningSignal.aborted, false);
            assert.equal(buildButton?.command, 'keilUtility.stop');
            assert.equal(buildButton.arguments[0].revision, operationRevision);
            await vscode.commands.executeCommand(buildButton.command, ...buildButton.arguments);
            assert.equal(runningSignal.aborted, true, 'the toolbar operation receives cancellation');
            assert.equal(buildButton, undefined, 'a second click cannot queue a second stop');
            assert.equal(operations.operation.cancelling, true);
            assert.equal(await dispatch({ action: 'stop', revision: operationRevision }), false,
                'a delayed duplicate stop does not claim the already cancelled operation');
            assert.equal(operations.idle, false, 'stop does not release the process before exit');
            assert.equal(await vscode.commands.executeCommand('keilUtility.build'), false,
                'another operation cannot start before the cancelled process exits');
            releaseProcess();
            assert.equal(await build, false);
            assert.equal(operations.build.kind, 'cancelled');
            assert.equal(operations.operation, undefined);
            assert.equal(operations.idle, true);
            assert.equal(buildButton, 'keilUtility.build');
        } finally {
            releaseProcess?.();
            uv4.runUv4 = immediateRun;
        }

        let finishDebugStart;
        debuggerModule.startTargetDebug = async (_project, _target, _request, _state, _text, beforeStart) => {
            await beforeStart();
            await new Promise(resolve => { finishDebugStart = resolve; });
            return 'started';
        };
        try {
            const launch = vscode.commands.executeCommand('keilUtility.debug');
            await waitForState(() => !!finishDebugStart, 'debug startup hands off to the debug adapter');
            assert.equal(operations.operation, undefined, 'the process Stop control is not offered for adapter-owned startup');
            assert.equal(await vscode.commands.executeCommand('keilUtility.stop'), false,
                'Keil Stop does not claim it can cancel a pending adapter startup');
            finishDebugStart();
            assert.equal(await launch, true);
        } finally {
            finishDebugStart?.();
            debuggerModule.startTargetDebug = originalStartDebug;
        }

        const peer = path.join(path.dirname(project), 'Host Same Target.uvprojx');
        await fs.copyFile(project, peer);
        try {
            await vscode.commands.executeCommand('keilUtility.discover');
            assert(operations.build.attempt?.length, 'the attempted build is visible on the original project');
            await vscode.commands.executeCommand('keilUtility.useProject', peer);
            assert.equal(operations.project.target, 'Target 1');
            assert.equal(operations.project.path, peer);
            assert.equal(operations.build.attempt, undefined, 'another project with the same target cannot inherit an attempt');
        } finally {
            await vscode.commands.executeCommand('keilUtility.useProject', project);
            await vscode.commands.executeCommand('keilUtility.exitProject', peer);
            await fs.unlink(peer);
        }
        const native = await fs.readFile(project, 'utf8');
        const external = native.replace('<UseExternalTool>0</UseExternalTool>', '<UseExternalTool>1</UseExternalTool>');
        assert.notEqual(external, native);
        await fs.writeFile(project, external);
        try {
            await vscode.commands.executeCommand('keilUtility.refresh');
            const attemptCount = attempts.length;
            const confirmationCount = confirmations.length;
            for (const command of ['flash', 'buildAndProgram']) {
                assert.equal(await vscode.commands.executeCommand(`keilUtility.${command}`), false);
            }
            assert.equal(attempts.length, attemptCount, 'an external downloader blocks native tool execution');
            assert.equal(confirmations.length, confirmationCount, 'an external downloader has no verifiable path to confirm');
        } finally {
            await fs.writeFile(project, native);
            await vscode.commands.executeCommand('keilUtility.refresh');
        }
    } finally {
        uv4.runUv4 = originalRun;
        commands.confirmOperation = originalConfirm;
        FlashPanel.prototype.update = originalUpdate;
        WorkbenchViews.prototype.update = originalWorkbenchUpdate;
        debuggerModule.readTargetDebugStatus = originalDebugStatus;
        debuggerModule.configureTargetDebug = originalConfigureDebug;
        debuggerModule.startTargetDebug = originalStartDebug;
    }
    console.log('Extension Host: open-only, blocked builds, direct flash and verified firmware preflight passed.');
}

async function verifyNativeFlashReadiness(project, executable) {
    const flashConfiguration = require('../out/src/flashConfiguration');
    const { FlashPanel } = require('../out/src/flashPanel');
    const originalCheck = flashConfiguration.nativeFlashToolReason;
    const originalSelect = flashConfiguration.selectNativeFlashProfile;
    const originalUpdate = FlashPanel.prototype.update;
    const originalProject = await readProjectSnapshot(project);
    const originalFirmware = await fs.readFile(executable);
    const configuration = vscode.workspace.getConfiguration('keilUtility');
    const previousPath = configuration.inspect('openocdPath')?.globalValue;
    const checks = [];
    let operations;
    let dispatch;
    let originalProfile;
    let temporaryDirectory;
    let expectedElf;
    try {
        FlashPanel.prototype.update = function () {
            operations = this.readState();
            dispatch = this.receive;
            return originalUpdate.call(this);
        };
        flashConfiguration.nativeFlashToolReason = async (_profile, _text, configuredPath) =>
            new Promise(resolve => checks.push({ configuredPath, resolve }));
        flashConfiguration.selectNativeFlashProfile = async profile => ({
            ...profile, adapter: 'cmsis-dap', probe: 'HOST-DAP', targetConfig: 'target/stm32f1x.cfg',
            transport: 'swd', speed: 4000
        });
        await vscode.commands.executeCommand('keilUtility.refresh');
        await vscode.commands.executeCommand('keilUtility.buildFlash');
        await waitForState(() => operations?.idle && operations.project.path === project,
            'Flash readiness starts from the current idle project');
        originalProfile = { ...operations.flash.profile };
        await dispatch({ action: 'setFlashBackend', value: 'openocd', revision: operations.revision });
        await dispatch({ action: 'configureFlash', revision: operations.revision });
        assert.equal(checks.length, 1, 'repeated view updates share one pending tool check');
        assert.equal(operations.flash.canProgram, false);
        assert.equal(operations.flash.canBuildAndProgram, false);
        assert.match(operations.flash.reason, /Checking|检查/);
        checks[0].resolve('Host test: OpenOCD is unavailable');
        await waitForState(() => operations.flash.reason === 'Host test: OpenOCD is unavailable',
            'an unavailable tool is reflected in Flash readiness');
        assert.equal(operations.flash.canProgram, false);
        assert.equal(operations.flash.canConfigure, true, 'a missing tool does not block connection setup');
        await configuration.update('openocdPath', 'C:\\host-test\\openocd.exe', vscode.ConfigurationTarget.Global);
        await waitForState(() => checks.length === 2, 'changing the Flash tool path invalidates cached readiness');
        assert.equal(checks[1].configuredPath, 'C:\\host-test\\openocd.exe');
        assert.equal(operations.flash.canProgram, false);
        checks[1].resolve(undefined);
        await waitForState(() => operations.flash.reason === undefined, 'the configured native tool finishes its readiness check');
        assert.equal(operations.flash.firmware, undefined, 'the editor does not substitute the existing non-ELF output');
        assert.equal(operations.flash.canProgram, false, 'a ready tool cannot program an unsupported native output format');
        assert.equal(operations.flash.canBuildAndProgram, false,
            'building cannot make the configured unsupported output format programmable');
        assert(operations.flash.firmwareReason, 'the unsupported output retains its firmware-specific reason');

        temporaryDirectory = await fs.mkdtemp(path.join(path.dirname(executable), 'flash-readiness-'));
        const temporaryFirmware = path.join(temporaryDirectory, 'host-readiness.axf');
        const targetName = operations.project.target;
        const updated = await editProject(originalProject, targetName, {
            kind: 'output', directory: temporaryDirectory, name: 'host-readiness.axf', hex: false
        });
        assert.equal(updated.project.targets.find(target => target.name === targetName).executable, temporaryFirmware);
        await fs.copyFile(executable, temporaryFirmware);
        await vscode.commands.executeCommand('keilUtility.refresh');
        assert.equal(operations.flash.selectedProbe, undefined, 'changing output identity clears the prior flash session');
        await dispatch({ action: 'setFlashBackend', value: 'openocd', revision: operations.revision });
        await dispatch({ action: 'configureFlash', revision: operations.revision });
        await waitForState(() => operations.flash.canBuildAndProgram && !operations.flash.firmware,
            'a target can build and publish its tracked ELF even when only the native AXF exists');
        assert.equal(operations.flash.canProgram, false, 'direct programming still requires an existing firmware file');
        expectedElf = operations.flash.targetFirmwarePath;
        assert.equal(path.basename(expectedElf), 'host-readiness.elf');
        assert.notEqual(path.dirname(expectedElf), temporaryDirectory, 'the ELF is not published beside the AXF');
        await fs.mkdir(path.dirname(expectedElf), { recursive: true });
        await fs.copyFile(executable, expectedElf);
        await vscode.commands.executeCommand('keilUtility.refresh');
        await waitForState(() => operations.flash.canProgram, 'a configured tool and supported firmware enable programming');
        assert.equal(operations.flash.firmware.path, expectedElf);
        assert.equal(operations.flash.canBuildAndProgram, true);
        assert.equal(checks.length, 2, 'ready tool paths remain cached across view updates and output changes');
    } finally {
        try {
            await fs.writeFile(project, originalProject.projectBytes);
            await vscode.commands.executeCommand('keilUtility.refresh');
            if (operations && dispatch && originalProfile) {
                await dispatch({ action: 'setFlashBackend', value: originalProfile.backend, revision: operations.revision });
                assert.deepEqual(operations.flash.profile, originalProfile, 'the original Flash profile is restored');
            }
            assert.deepEqual(await fs.readFile(executable), originalFirmware, 'the original firmware bytes are untouched');
        } finally {
            flashConfiguration.nativeFlashToolReason = originalCheck;
            flashConfiguration.selectNativeFlashProfile = originalSelect;
            FlashPanel.prototype.update = originalUpdate;
            try {
                await configuration.update('openocdPath', previousPath, vscode.ConfigurationTarget.Global);
            } finally {
                if (expectedElf) await fs.rm(expectedElf, { force: true });
                if (temporaryDirectory) {
                    assert.equal(path.dirname(temporaryDirectory), path.dirname(executable));
                    await fs.rm(temporaryDirectory, { recursive: true, force: true });
                }
            }
        }
    }
    console.log('Extension Host: native Flash readiness separates tool, supported-output and existing-firmware requirements.');
}

async function verifySourceOptionsEditing(project) {
    const commands = require('../out/src/projectCommands');
    const { FlashPanel } = require('../out/src/flashPanel');
    const originalPrompt = commands.promptSourceControls;
    const originalUpdate = FlashPanel.prototype.update;
    const originalSyncProperties = KeilCppProvider.prototype.syncProperties;
    const originalBytes = await fs.readFile(project);
    let operations;
    let provider;
    let requested;
    try {
        FlashPanel.prototype.update = function () {
            operations = this.readState();
            return originalUpdate.call(this);
        };
        KeilCppProvider.prototype.syncProperties = function () {
            provider = this;
            return originalSyncProperties.call(this);
        };
        commands.promptSourceControls = async () => requested;
        await vscode.commands.executeCommand('keilUtility.refresh');
        await vscode.commands.executeCommand('keilUtility.buildFlash');
        await waitForState(() => operations?.idle && operations.project.path === project,
            'source options start from the current idle project');
        const edit = () => vscode.commands.executeCommand('keilUtility.editSourceOptions', {
            revision: operations.revision, ref: `${operations.revision}:0:0`, contextValue: 'sourceFile'
        });
        assert.equal(await edit(), false, 'cancelling the source options prompt stops the command');
        assert.deepEqual(await fs.readFile(project), originalBytes, 'cancelling does not rewrite native XML');
        requested = { kind: 'sourceControls', group: 0, file: 0, language: 'compiler',
            controls: { define: 'HOST_SOURCE_OPTION=1' } };
        await edit();
        const updated = await readProjectSnapshot(project);
        const target = updated.project.targets.find(target => target.name === operations.project.target);
        assert.equal(target.groups[0].files[0].controls.define, 'HOST_SOURCE_OPTION=1');
        assert(provider, 'source option save refreshes the C/C++ provider');
        const projected = provider.sourceProjection(vscode.Uri.file(target.groups[0].files[0].path));
        assert(projected?.configuration.defines.includes('HOST_SOURCE_OPTION=1'),
            'saved per-file controls reach the live IntelliSense configuration');
    } finally {
        commands.promptSourceControls = originalPrompt;
        FlashPanel.prototype.update = originalUpdate;
        KeilCppProvider.prototype.syncProperties = originalSyncProperties;
        await fs.writeFile(project, originalBytes);
        await vscode.commands.executeCommand('keilUtility.refresh');
    }
    console.log('Extension Host: source options cancellation preserves XML and saving refreshes IntelliSense.');
}

async function verifyCmsisWithoutRteFiles(root, previous) {
    const directory = await fs.mkdtemp(path.join(root, 'host-cmsis-'));
    const projects = ['PackID only', 'Components only'].map(name => [name, path.join(directory, `${name}.uvprojx`)]);
    const packRoot = path.join(directory, 'Packs');
    const pack = path.join(packRoot, 'Host', 'Host_DFP', '1.0.0');
    const deviceInclude = path.join(pack, 'Device Include');
    const componentInclude = path.join(pack, 'Component Include');
    const header = path.join(deviceInclude, 'host_device.h');
    const configuration = vscode.workspace.getConfiguration('keilUtility');
    const previousRoots = configuration.inspect('cmsisPackRoots')?.globalValue;
    const originalSyncProperties = KeilCppProvider.prototype.syncProperties;
    let provider;
    try {
        await fs.mkdir(deviceInclude, { recursive: true });
        await fs.mkdir(componentInclude);
        await fs.writeFile(header, '#pragma once\n');
        await fs.writeFile(path.join(pack, 'Host_DFP.pdsc'), `<package>
            <devices><family Dfamily="Host"><device Dname="HostDevice">
                <compile include="Device Include" define="FOO=1 foo=1 MODE=&quot;Fast&quot; MODE=&quot;fast&quot;"/>
            </device></family></devices>
            <components><component Cclass="CMSIS" Cgroup="Core">
                <compile include="Component Include" define="HOST_COMPONENT=1 host_component=1"/>
            </component></components>
        </package>`);
        for (const [name, project] of projects) {
            const packOnly = name === 'PackID only';
            await fs.writeFile(project, `<Project><Targets><Target><TargetName>${name}</TargetName><TargetOption>
                <TargetCommonOption><Device>HostDevice</Device>${packOnly
                    ? '<PackID>Host.Host_DFP.1.0.0</PackID>' : ''}</TargetCommonOption>
                <TargetArmAds/></TargetOption><Groups/></Target></Targets>${packOnly ? '' : `<RTE><components>
                <component Cclass="CMSIS" Cgroup="Core"><package vendor="Host" name="Host_DFP" version="1.0.0"/>
                    <targetInfos><targetInfo name="${name}"/></targetInfos>
                </component></components></RTE>`}</Project>`);
            const parsed = await readProjectSnapshot(project);
            assert(!parsed.project.targets[0].rte?.length, `${name} has no RTE file entries`);
        }
        KeilCppProvider.prototype.syncProperties = function () {
            provider = this;
            return originalSyncProperties.call(this);
        };
        await configuration.update('cmsisPackRoots', [packRoot], vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('keilUtility.discover');
        for (const [name, project] of projects) {
            await vscode.commands.executeCommand('keilUtility.useProject', project);
            await vscode.commands.executeCommand('keilUtility.refresh');
            assert(provider, 'the controller refreshes the live C/C++ provider');
            const projected = provider.sourceProjection(vscode.Uri.file(header));
            assert(projected, `${name} supplies a configuration for its pack header`);
            const config = projected.configuration;
            assert(config.includePath.includes(deviceInclude), `${name} resolves its PDSC device includes`);
            for (const define of ['FOO=1', 'foo=1', 'MODE="Fast"', 'MODE="fast"']) {
                assert(config.defines.includes(define), `${name} preserves the exact CMSIS definition ${define}`);
            }
            if (name === 'Components only') {
                assert(config.includePath.includes(componentInclude));
                assert(config.defines.includes('HOST_COMPONENT=1'));
                assert(config.defines.includes('host_component=1'));
            } else {
                assert(!config.includePath.includes(componentInclude), 'another target cannot leak its component includes');
                assert(!config.defines.includes('HOST_COMPONENT=1'), 'another target cannot leak its component definitions');
            }
        }
    } finally {
        KeilCppProvider.prototype.syncProperties = originalSyncProperties;
        await configuration.update('cmsisPackRoots', previousRoots, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('keilUtility.useProject', previous);
        for (const [, project] of projects) await vscode.commands.executeCommand('keilUtility.exitProject', project);
        assert.equal(path.dirname(directory), path.resolve(root));
        await fs.rm(directory, { recursive: true, force: true });
    }
    console.log('Extension Host: PackID-only and component-only targets project local CMSIS headers and case-sensitive definitions.');
}

async function verifyNativeCommandGuards(root, project, source) {
    if (process.platform !== 'win32') return;
    const workflows = require('../out/src/buildWorkflows');
    const projectFiles = require('../out/src/projectFiles');
    const { FlashPanel } = require('../out/src/flashPanel');
    const originalRun = workflows.runSingleFileCompile;
    const originalExport = workflows.exportCompilationDatabase;
    const originalReadFile = fs.readFile;
    const originalAssert = projectFiles.assertProjectSnapshot;
    const originalUpdate = FlashPanel.prototype.update;
    const originalSyncProperties = KeilCppProvider.prototype.syncProperties;
    const originalSaveDialog = vscode.window.showSaveDialog;
    const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
    const previousTrusted = vscode.workspace.isTrusted;
    const previousEditor = vscode.window.activeTextEditor;
    const configuration = vscode.workspace.getConfiguration('keilUtility');
    const previousInstallation = configuration.inspect('installDirectory')?.globalValue;
    const tools = await fs.mkdtemp(path.join(root, 'host-compile-tools-'));
    const compiler = path.join(tools, 'ARM', 'ARMCLANG', 'bin', 'armclang.exe');
    const destination = path.join(tools, 'compile_commands.json');
    const destinationUri = vscode.Uri.file(destination);
    const spawned = path.join(tools, 'compile-spawned.txt');
    const originalDatabase = '[{"directory":"preserve this database"}]\n';
    let operations;
    let provider;
    let trusted = previousTrusted;
    let revokeAfterSnapshot = false;
    let beforeCompile;
    let document;
    const sourceNode = () => ({
        revision: operations.revision, ref: `${operations.revision}:0:0`, contextValue: 'sourceFile'
    });
    const compile = () => vscode.commands.executeCommand('keilUtility.compileFile', sourceNode());
    const exportDatabase = () => vscode.commands.executeCommand('keilUtility.exportCompilationDatabase');
    const replaceDocument = async text => {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(destinationUri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
        assert.equal(await vscode.workspace.applyEdit(edit), true);
    };
    try {
        assert(!trustDescriptor || trustDescriptor.configurable,
            'the Extension Host must allow a restored isTrusted override for runtime trust-boundary tests');
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            configurable: true, enumerable: trustDescriptor?.enumerable ?? true, get: () => trusted
        });
        FlashPanel.prototype.update = function () {
            operations = this.readState();
            return originalUpdate.call(this);
        };
        KeilCppProvider.prototype.syncProperties = function () {
            provider = this;
            return originalSyncProperties.call(this);
        };
        projectFiles.assertProjectSnapshot = async (...args) => {
            await originalAssert(...args);
            if (revokeAfterSnapshot) trusted = false;
        };
        workflows.runSingleFileCompile = async (_plan, _signal, _output, _timeout, beforeSpawn) => {
            await beforeCompile?.();
            await beforeSpawn?.();
            await fs.writeFile(spawned, source);
            return { code: 0, signal: null, output: '', cancelled: false, timedOut: false, outputTruncated: false };
        };
        vscode.window.showSaveDialog = async () => destinationUri;
        await fs.mkdir(path.dirname(compiler), { recursive: true });
        await fs.mkdir(path.join(tools, 'UV4'));
        await fs.writeFile(compiler, '');
        await fs.writeFile(path.join(tools, 'UV4', 'UV4.exe'), '');
        await fs.writeFile(destination, originalDatabase);
        trusted = true;
        await configuration.update('installDirectory', tools, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('keilUtility.detectInstallation');
        await vscode.commands.executeCommand('keilUtility.buildFlash');
        assert(provider, 'the local compiler fixture refreshes the real C/C++ provider');
        assert.equal(provider.sourceProjection(vscode.Uri.file(source))?.configuration.compilerPath, compiler);
        assert.equal(await compile(), true, 'a trusted source reaches the single-file execution boundary');
        assert.equal(await fs.readFile(spawned, 'utf8'), source);
        await fs.unlink(spawned);
        await exportDatabase();
        const records = JSON.parse(await fs.readFile(destination, 'utf8'));
        assert.equal(records.length, 1);
        assert.equal(records[0].directory, path.dirname(project));
        assert.equal(records[0].file, source);
        assert.equal(records[0].arguments[0], compiler);
        await fs.writeFile(destination, originalDatabase);

        trusted = false;
        assert.equal(await compile(), false, 'direct compilation rejects an untrusted workspace');
        assert.equal(existsSync(spawned), false);
        assert.equal(await exportDatabase(), false, 'direct export rejects an untrusted workspace');
        assert.equal(await fs.readFile(destination, 'utf8'), originalDatabase);
        await vscode.commands.executeCommand('keilUtility.inspectSourceOptions', sourceNode());
        assert.equal(vscode.window.activeTextEditor?.document.uri.scheme, 'keil-source-options',
            'read-only source inspection remains available without workspace trust');
        assert(vscode.window.activeTextEditor.document.getText().includes(source));

        for (const action of [compile, exportDatabase]) {
            trusted = true;
            revokeAfterSnapshot = true;
            assert.equal(await action(), false, 'revoking trust during snapshot validation stops the command');
            revokeAfterSnapshot = false;
            assert.equal(existsSync(spawned), false);
            assert.equal(await fs.readFile(destination, 'utf8'), originalDatabase);
        }
        trusted = true;
        beforeCompile = () => { trusted = false; };
        assert.equal(await compile(), false, 'revoking trust at the process boundary prevents compilation');
        assert.equal(existsSync(spawned), false);
        beforeCompile = undefined;
        trusted = true;

        document = await vscode.workspace.openTextDocument(destinationUri);
        await replaceDocument(`${originalDatabase} \n`);
        assert.equal(document.isDirty, true);
        assert.equal(await exportDatabase(), false, 'an already dirty compilation database is never overwritten');
        assert.equal(await fs.readFile(destination, 'utf8'), originalDatabase);
        assert.equal(document.getText(), `${originalDatabase} \n`);
        await replaceDocument(originalDatabase);
        assert.equal(await document.save(), true);

        for (const change of ['dirty editor', 'revoked trust']) {
            let writes = 0;
            workflows.exportCompilationDatabase = (file, input, beforeWrite, beforeCommit) =>
                originalExport(file, input, async () => {
                    if (++writes === 2) {
                        if (change === 'dirty editor') await replaceDocument(`${originalDatabase}  \n`);
                        else trusted = false;
                    }
                    await beforeWrite?.();
                }, beforeCommit);
            assert.equal(await exportDatabase(), false, `${change} at the pre-rename boundary aborts export`);
            assert.equal(writes, 2, 'the real writer reached its temporary-file and pre-rename checks');
            assert.equal(await fs.readFile(destination, 'utf8'), originalDatabase);
            if (change === 'dirty editor') {
                assert.equal(document.isDirty, true);
                assert.equal(document.getText(), `${originalDatabase}  \n`);
                await replaceDocument(originalDatabase);
                assert.equal(await document.save(), true);
            }
            trusted = true;
        }
        workflows.exportCompilationDatabase = originalExport;
        for (const change of ['dirty editor', 'revoked trust']) {
            let reads = 0;
            fs.readFile = async (file, ...args) => {
                const content = await originalReadFile(file, ...args);
                if (typeof file === 'string' && path.resolve(file) === destination && ++reads === 2) {
                    if (change === 'dirty editor') await replaceDocument(`${originalDatabase}   \n`);
                    else trusted = false;
                }
                return content;
            };
            try {
                assert.equal(await exportDatabase(), false,
                    `${change} during the final destination read aborts export before replacement`);
            } finally {
                fs.readFile = originalReadFile;
            }
            assert.equal(reads, 2, 'the destination changed state while the real writer awaited its final read');
            assert.equal(await fs.readFile(destination, 'utf8'), originalDatabase);
            assert.deepEqual((await fs.readdir(tools)).filter(name => /^\.compile_commands\.json\..*\.tmp$/.test(name)), [],
                'a final-read guard failure removes its temporary compilation database');
            if (change === 'dirty editor') {
                assert.equal(document.isDirty, true);
                assert.equal(document.getText(), `${originalDatabase}   \n`);
                await replaceDocument(originalDatabase);
                assert.equal(await document.save(), true);
            }
            trusted = true;
        }
    } finally {
        workflows.runSingleFileCompile = originalRun;
        workflows.exportCompilationDatabase = originalExport;
        fs.readFile = originalReadFile;
        projectFiles.assertProjectSnapshot = originalAssert;
        FlashPanel.prototype.update = originalUpdate;
        KeilCppProvider.prototype.syncProperties = originalSyncProperties;
        vscode.window.showSaveDialog = originalSaveDialog;
        if (trustDescriptor) Object.defineProperty(vscode.workspace, 'isTrusted', trustDescriptor);
        else delete vscode.workspace.isTrusted;
        if (document && !document.isClosed) {
            await replaceDocument(originalDatabase);
            await document.save();
            await vscode.window.showTextDocument(document);
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        }
        await configuration.update('installDirectory', previousInstallation, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('keilUtility.detectInstallation');
        if (previousEditor && !previousEditor.document.isClosed) await vscode.window.showTextDocument(previousEditor.document);
        assert.equal(path.dirname(tools), path.resolve(root));
        await fs.rm(tools, { recursive: true, force: true });
    }
    console.log('Extension Host: direct compile/export commands recheck trust and preserve dirty compilation databases.');
}

async function verifyTargetOptionsAndBuildTask(root, previous, settingsOnly = false) {
    const project = path.join(root, 'Host Board.uvprojx');
    const source = path.join(root, 'host-main.c');
    const template = await fs.readFile(path.join(__dirname, '../res/template/ARM.uvprojx'), 'utf8');
    await fs.writeFile(project, template.replace('<uAC6>0</uAC6>', '<uAC6>1</uAC6>'));
    await fs.writeFile(source, '__attribute__((used, section("RESET"))) const unsigned int vectors[] = { 0x20005000 };\n' +
        'int main(void) { for (;;) {} }\n');
    const initial = await editProject(await readProjectSnapshot(project), 'Target 1', { kind: 'addFiles', group: 0, paths: [source] });
    await editProject(initial, 'Target 1', { kind: 'output', directory: 'Build Results', name: 'host.release', hex: true });
    await verifySettingsTab(project, 'Target 1');
    if (settingsOnly) return;
    await verifyNativeCommandGuards(root, project, source);
    await verifySourceOptionsEditing(project);
    await verifyEnvironmentDiagnostics(root);
    if (process.platform !== 'win32' || !process.env.KEIL_TEST_ROOT) {
        await vscode.commands.executeCommand('keilUtility.useProject', previous);
        return;
    }

    const options = path.join(root, 'Host Board.uvoptx');
    await fs.writeFile(options, '<ProjectOpt><Target><TargetName>Target 1</TargetName><TargetOption>' +
        '<OPTTT><BeepAtEnd>1</BeepAtEnd></OPTTT><OPTFL><IsCurrentTarget>1</IsCurrentTarget></OPTFL>' +
        '</TargetOption></Target></ProjectOpt>');
    await fs.mkdir(path.join(root, '.vscode'), { recursive: true });
    await fs.writeFile(path.join(root, '.vscode/tasks.json'), JSON.stringify({
        version: '2.0.0',
        tasks: ['build', 'rebuild'].map(operation => ({
            label: `Native ${operation} task`, type: 'keil-utility', operation,
            group: { kind: 'build', isDefault: operation === 'build' }, problemMatcher: [],
            presentation: { reveal: 'never' }
        }))
    }));
    await runConfiguredTask('Native build task');
    assert.match(await fs.readFile(options, 'utf8'), /<BeepAtEnd>0<\/BeepAtEnd>/);
    const { project: parsed } = await readProjectSnapshot(project);
    const target = parsed.targets[0];
    const executable = path.join(root, 'Build Results', 'host.release');
    assert((await fs.stat(executable)).size > 0);
    assert.equal(target.executable, executable);
    assert((await buildArtifacts(parsed, target)).includes(executable));
    await verifyCombinedOperation(project, executable);
    await verifyNativeFlashReadiness(project, executable);
    await verifyPostCleanRefresh(project);
    await fs.appendFile(source, 'int invalid = ;\n');
    await runConfiguredTask('Native rebuild task');
    const uri = vscode.Uri.file(source);
    const errors = () => vscode.languages.getDiagnostics(uri)
        .filter(diagnostic => diagnostic.source === 'Keil' && diagnostic.severity === vscode.DiagnosticSeverity.Error);
    assert(errors().some(diagnostic => diagnostic.range.start.line === 2), 'the failing task publishes a diagnostic at the invalid source');
    await vscode.commands.executeCommand('keilUtility.useProject', previous);
    assert.equal(errors().length, 0, 'switching projects clears the previous build diagnostics');
    console.log('Extension Host: configured VS Code tasks build through UV4, publish source diagnostics and clear them on project switch.');
}

async function verifySettingsTab(project, target) {
    const projectFiles = require('../out/src/projectFiles');
    const targetSettings = require('../out/src/targetSettings');
    const { WorkbenchViews } = require('../out/src/workbenchViews');
    const watchProject = projectFiles.watchProject;
    const showTargetSettings = targetSettings.showTargetSettings;
    const update = WorkbenchViews.prototype.update;
    const originalXml = await fs.readFile(project, 'utf8');
    const withOutput = name => originalXml.replace('<OutputName>host.release</OutputName>', `<OutputName>${name}</OutputName>`);
    const tabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs);
    const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;
    const isPanel = (tab, id) => tab?.input instanceof vscode.TabInputWebview &&
        [id, `mainThreadWebview-${id}`].includes(tab.input.viewType);
    const settingsTabs = () => tabs().filter(tab => isPanel(tab, 'keilUtility.settings'));
    const execute = command => vscode.commands.executeCommand(command.command, ...(command.arguments ?? []));
    const open = async (command, description) => {
        assert.notEqual(await withDeadline(execute(command), description, 7000), false, description);
        await waitForState(() => isPanel(activeTab(), 'keilUtility.settings'), description);
        return activeTab();
    };
    let workbench;
    let source;
    let language;
    let allowWatcher = false;
    try {
        projectFiles.watchProject = (file, changed, failed) => watchProject(file, () => {
            if (file !== project || allowWatcher) changed();
        }, failed);
        WorkbenchViews.prototype.update = function (...args) {
            workbench = this;
            return update.apply(this, args);
        };
        targetSettings.showTargetSettings = (...args) => {
            language = args[1];
            source = args[2];
            return showTargetSettings(...args);
        };
        await vscode.commands.executeCommand('keilUtility.discover');
        await vscode.commands.executeCommand('keilUtility.useProject', project);
        const row = workbench.toolTree.getChildren().find(item => item.id === 'tool:targetSettings');
        const sidebarCommand = row.command;

        if (process.platform === 'win32') {
            const uv4 = require('../out/src/uv4');
            const { translate } = require('../out/src/strings');
            const runUv4 = uv4.runUv4;
            const config = vscode.workspace.getConfiguration('keilUtility');
            const previousInstallation = config.inspect('installDirectory')?.globalValue;
            const installation = await fs.mkdtemp(path.join(path.dirname(project), 'host-settings-keil-'));
            const tool = path.join(installation, 'UV4', 'UV4.exe');
            const companions = ['keilUtility.flashDebug', 'keilUtility.buildReport'];
            const existingTabs = new Set(tabs());
            let release;
            const held = new Promise(resolve => { release = resolve; });
            let started = false;
            let build;
            try {
                await fs.mkdir(path.dirname(tool));
                await fs.writeFile(tool, '');
                await config.update('installDirectory', installation, vscode.ConfigurationTarget.Global);
                await vscode.commands.executeCommand('keilUtility.detectInstallation');
                await waitForState(() => workbench.state().installation === tool && !workbench.state().busy,
                    'the extension discovers the mock UV4 installation');
                uv4.runUv4 = async (executable, action, file, name, _signal, beforeSpawn) => {
                    assert.deepEqual([executable, action, file, name], [tool, 'build', project, target]);
                    await beforeSpawn();
                    started = true;
                    await held;
                    return { code: 1, signal: null, output: `"${target}" - 1 Error(s), 0 Warning(s).` };
                };
                build = vscode.commands.executeCommand('keilUtility.build');
                await waitForState(() => started && workbench.state().buildKind === 'running',
                    'UV4 build is running and held at the native process boundary');
                assert.equal(settingsTabs().length, 0, 'the target settings tab has not been created');
                await fs.writeFile(project, '<Project>');
                const tab = await open(sidebarCommand, 'the sidebar opens target settings while a build is running');
                const panelSource = source;
                assert.equal(panelSource.loaded().target.output.name, 'host.release');
                assert.equal(workbench.state().broken, false, 'opening during a build uses the last valid snapshot');
                const buildGroup = workbench.toolTree.getChildren().find(item => item.id === 'toolGroup:build');
                const buildRows = workbench.toolTree.getChildren(buildGroup);
                for (const id of companions) {
                    const companion = buildRows.find(item => item.command?.command === id).command;
                    await withDeadline(execute(companion), `opening ${id}`, 7000);
                    await waitForState(() => isPanel(activeTab(), id), `${id} becomes the active tab`);
                    assert.equal(await open(sidebarCommand, `the sidebar reveals target settings after ${id}`), tab);
                    assert.deepEqual(settingsTabs(), [tab], 'revealing target settings does not duplicate the tab');
                }
                assert.equal(await panelSource.reload(), 'busy', 'a deferred disk read is not reported as a successful reload');
                await assert.rejects(panelSource.save({
                    kind: 'settings', output: { directory: 'Build Results', name: 'blocked-save', hex: true }
                }), { message: translate(language, 'settingsBusy') });
                assert.equal(await fs.readFile(project, 'utf8'), '<Project>', 'settings cannot write the project during the build');
                assert.equal(workbench.state().buildKind, 'running', 'panel navigation leaves the build running');
            } finally {
                await fs.writeFile(project, originalXml);
                release();
                try {
                    if (build) await withDeadline(build, 'releasing the held UV4 build', 7000);
                } finally {
                    uv4.runUv4 = runUv4;
                    await vscode.window.tabGroups.close(tabs().filter(tab => !existingTabs.has(tab) &&
                        ['keilUtility.settings', ...companions].some(id => isPanel(tab, id))));
                    await config.update('installDirectory', previousInstallation, vscode.ConfigurationTarget.Global);
                    await vscode.commands.executeCommand('keilUtility.detectInstallation');
                    assert.equal(path.dirname(installation), path.resolve(path.dirname(project)));
                    await fs.rm(installation, { recursive: true, force: true });
                }
            }
        }

        const beforeWatch = withOutput('keil.before-watch');
        await fs.writeFile(project, beforeWatch);
        assert.equal(workbench.state().target.output.name, 'host.release', 'the watcher has not applied the external save yet');
        const tab = await open(sidebarCommand, 'target options open before the watcher reports a valid Keil save');
        const openedSource = source;
        assert.equal(openedSource.loaded().target.output.name, 'keil.before-watch');
        assert.equal(await fs.readFile(project, 'utf8'), beforeWatch, 'opening settings does not write the Keil file');
        await open({ command: 'keilUtility.targetSettings' }, 'target options can be reopened');
        assert.deepEqual(settingsTabs(), [tab], 'opening the same target twice reuses its options tab');

        const duringEdit = withOutput('keil.during-edit');
        await fs.writeFile(project, duringEdit);
        await assert.rejects(openedSource.save({
            kind: 'settings', output: { directory: 'Build Results', name: 'stale-edit', hex: true }
        }), targetSettings.TargetSettingsConflict);
        assert.equal(await fs.readFile(project, 'utf8'), duringEdit, 'saving an older panel preserves the external edit');
        await vscode.window.tabGroups.close(settingsTabs());
        await waitForState(() => !settingsTabs().length, 'the old options tab closes');

        allowWatcher = true;
        const afterWatch = withOutput('keil.after-watch');
        await fs.writeFile(project, afterWatch);
        await waitForState(() => workbench.state().target.output.name === 'keil.after-watch' && !workbench.state().busy,
            'the watcher applies a same-target Keil save');
        await open(sidebarCommand, 'the cached sidebar command still opens target options after a same-target refresh');
        assert.equal(source.loaded().target.output.name, 'keil.after-watch');
        assert.equal(await fs.readFile(project, 'utf8'), afterWatch);

        await vscode.window.tabGroups.close(settingsTabs());
        await waitForState(() => !settingsTabs().length, 'the refreshed options tab closes');
        allowWatcher = false;
        await fs.writeFile(project, '<Project>');
        assert.equal(await vscode.commands.executeCommand(sidebarCommand.command, ...(sidebarCommand.arguments ?? [])), false,
            'incomplete metadata cannot open an editor for a stale snapshot');
        assert.equal(workbench.state().broken, true);
        await fs.writeFile(project, withOutput('keil.recovered'));
        assert.equal(workbench.state().broken, true, 'the previous read failure is still recorded');
        await open(sidebarCommand, 'a new click recovers after an incomplete Keil save');
        assert.equal(workbench.state().broken, false);
        assert.equal(source.loaded().target.output.name, 'keil.recovered');
        console.log('Extension Host: target options recover before and after external metadata refresh and reject stale saves.');
    } finally {
        allowWatcher = true;
        projectFiles.watchProject = watchProject;
        WorkbenchViews.prototype.update = update;
        targetSettings.showTargetSettings = showTargetSettings;
        await vscode.window.tabGroups.close(settingsTabs());
        await fs.writeFile(project, originalXml);
        await vscode.commands.executeCommand('keilUtility.refresh');
    }
}

async function verifyCppPropertiesRetry(root, profile) {
    if (process.platform !== 'win32') return;
    const folder = vscode.Uri.file(path.join(root, '..', 'Cpp write retry'));
    const directory = path.join(folder.fsPath, '.vscode');
    const file = path.join(directory, 'c_cpp_properties.json');
    const original = '{"configurations":[{"name":"Local","defines":["USER=1"]}],"version":4}\n';
    const userEdit = original.replace('"version"', '/* An external edit */ "version"');
    const rename = fs.rename;
    const busy = () => Object.assign(new Error('Simulated Windows sharing violation'), { code: 'EPERM' });
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(file, original);
    try {
        let blocked = false;
        fs.rename = async (source, destination) => {
            if (destination === file && !blocked) {
                blocked = true;
                throw busy();
            }
            return rename(source, destination);
        };
        await writeCppProperties(folder, providerId, profile);
        assert(blocked, 'the first attempt to replace the existing file was blocked');
        assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).configurations, [
            { name: 'Local', defines: ['USER=1'] },
            { name: 'Keil Utilities', configurationProvider: providerId, ...profile }
        ]);

        await fs.writeFile(file, original);
        fs.rename = async (source, destination) => {
            if (destination !== file) return rename(source, destination);
            await fs.writeFile(file, userEdit);
            throw busy();
        };
        await assert.rejects(writeCppProperties(folder, providerId, profile), /C\/C\+\+ configuration changed/);
        assert.equal(await fs.readFile(file, 'utf8'), userEdit, 'a retry must not replace a newer user edit');
        assert.deepEqual(await fs.readdir(directory), ['c_cpp_properties.json']);
    } finally {
        fs.rename = rename;
    }
    console.log('Extension Host: C/C++ property writes retry temporary Windows locks without overwriting newer edits.');
}

async function verifyDiscoveryLimit(root, otherRoot) {
    const { discoverKeilProjects } = require('../out/src/workspaceProjects');
    const files = Array.from({ length: 201 }, (_, index) => path.join(root, `Limit-${index}.uvprojx`));
    const other = path.join(otherRoot, 'Other.uvprojx');
    const external = path.join(path.dirname(root), 'Explicit.uvprojx');
    const cache = { workspaces: new Map(), products: new Map() };
    const scan = (imports = []) => discoverKeilProjects(imports, assert.fail, new Set(), cache);
    try {
        await Promise.all([...files.slice(0, 199), other, external].map(file => fs.writeFile(file, '')));
        const belowLimit = await scan();
        assert.deepEqual(belowLimit.truncatedRoots, [], '199 matches do not truncate a user root');
        assert.equal(belowLimit.projects.length, 200);
        await fs.writeFile(files[199], '');
        const atLimit = await scan();
        assert.deepEqual(atLimit.truncatedRoots, [], 'exactly 200 matches do not truncate a user root');
        assert.equal(atLimit.projects.length, 201);
        await fs.writeFile(files[200], '');
        const limited = await scan();
        assert.deepEqual(limited.truncatedRoots, [root], 'only the user root with a 201st match is truncated');
        assert.equal(limited.projects.length, 201, 'the limit applies per root');
        assert(limited.projects.includes(other));
        const omitted = files.find(file => !limited.projects.includes(file));
        assert(omitted, 'a candidate above the scan budget is omitted');
        const imported = await scan([omitted, external]);
        assert(imported.projects.includes(omitted), 'explicit import still lists a file omitted by the scan budget');
        assert(imported.projects.includes(external), 'explicit imports outside user roots remain visible');
    } finally {
        await Promise.all([...files, other, external].map(file => fs.rm(file, { force: true })));
    }
}

async function verifyWorkspaceReadFailures(root) {
    const { discoverKeilProjects } = require('../out/src/workspaceProjects');
    const parent = path.dirname(root);
    const workspace = path.join(parent, 'Unreadable.uvmpw');
    const member = path.join(parent, 'Member.uvprojx');
    const valid = '<ProjectWorkspace><project><PathAndName>Member.uvprojx</PathAndName></project></ProjectWorkspace>';
    const newCache = () => ({ workspaces: new Map(), products: new Map() });
    const cache = newCache();
    const scan = (current = cache) => discoverKeilProjects([workspace], () => {}, new Set(), current);
    const failures = result => result.workspaceReadFailures.map(({ path, cached }) => ({ path, cached }));
    try {
        await fs.writeFile(member, minimalProject('Debug'));
        await fs.writeFile(workspace, valid);
        assert.deepEqual((await scan()).projects, [member]);

        await fs.writeFile(workspace, '<ProjectWorkspace>');
        const cached = await scan();
        assert.deepEqual(cached.projects, [member], 'a temporary parse failure preserves cached members');
        assert.deepEqual(failures(cached), [{ path: workspace, cached: true }]);
        const unreadable = await scan(newCache());
        assert.deepEqual(unreadable.projects, []);
        assert.deepEqual(failures(unreadable), [{ path: workspace, cached: false }]);

        await fs.writeFile(workspace, '<ProjectWorkspace/>');
        const empty = await scan();
        assert.deepEqual(empty.projects, [], 'a valid empty workspace replaces cached membership');
        assert.deepEqual(failures(empty), []);
        await fs.writeFile(workspace, valid);
        assert.deepEqual((await scan()).projects, [member]);
        await fs.unlink(workspace);
        const missing = await scan();
        assert.deepEqual(missing.projects, [], 'a missing workspace does not use cached members');
        assert.deepEqual(failures(missing), []);
    } finally {
        await Promise.all([workspace, member].map(file => fs.rm(file, { force: true })));
    }
}

async function pickableProjects() {
    const original = vscode.window.showQuickPick;
    let choices;
    const inspectChoices = async items => {
        choices = await items;
        return undefined;
    };
    try {
        vscode.window.showQuickPick = inspectChoices;
        assert.equal(vscode.window.showQuickPick, inspectChoices, 'the test must intercept the picker without opening it');
        await vscode.commands.executeCommand('keilUtility.useProject');
    } finally {
        vscode.window.showQuickPick = original;
    }
    assert(choices, 'the activation picker exposes discovered projects');
    return choices.map(option => option.path);
}

async function verifyImportPreview(root) {
    const commands = require('../out/src/projectCommands');
    const preview = require('../out/src/importPreview');
    const directory = path.join(path.dirname(root), 'Import Review');
    const project = path.join(directory, 'Preview.uvprojx');
    const bad = path.join(directory, 'Malformed.uvprojx');
    const legacy = path.join(directory, 'Legacy.uvproj');
    const cachedLegacy = path.join(directory, 'Cached Legacy.uvproj');
    const later = path.join(directory, 'Added After Review.uvprojx');
    const workspace = path.join(directory, 'Preview.uvmpw');
    const nativeWorkspace = (...files) => `<ProjectWorkspace>${files.map(file =>
        `<project><PathAndName>${path.basename(file)}</PathAndName></project>`).join('')}</ProjectWorkspace>`;
    await fs.mkdir(directory);
    await fs.writeFile(project, minimalProject('Original target'));
    await fs.writeFile(bad, '<Project><Targets>');
    await fs.writeFile(workspace, nativeWorkspace(project, bad));
    const uri = vscode.Uri.file(workspace);
    const originalPick = commands.chooseProjects;
    const originalReview = commands.confirmImportPreview;
    const originalPrepare = preview.prepareImport;
    const before = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
    const targetNames = [];
    try {
        commands.chooseProjects = async () => ({ uris: [uri], product: 'ARM' });
        commands.confirmImportPreview = async (prepared, _text, changed) => {
            assert.equal(changed, targetNames.length > 0);
            const name = prepared.inputs[0].members[0].eligibleTargets[0].name;
            targetNames.push(name);
            if (name !== 'Original target') return false;
            await fs.writeFile(project, minimalProject('Changed target'));
            return true;
        };
        await vscode.commands.executeCommand('keilUtility.import');
        assert.deepEqual(targetNames, ['Original target', 'Changed target'], 'disk changes invalidate the original approval');
        assert.deepEqual(vscode.workspace.workspaceFolders.map(folder => folder.uri.fsPath), before);
        assert(!(await pickableProjects()).includes(project), 'cancelling the updated review must not persist the import');

        await fs.writeFile(legacy, minimalProject('Legacy', 'Target51'));
        await fs.writeFile(cachedLegacy, minimalProject('Cached Legacy', 'Target51'));
        await fs.writeFile(later, '<Project><Targets>');
        const mixed = [project, legacy, cachedLegacy, bad, later];
        await fs.writeFile(workspace, nativeWorkspace(...mixed));
        await vscode.commands.executeCommand('keilUtility.importC51', uri);
        const legacyMembers = await pickableProjects();
        assert(legacyMembers.includes(legacy) && legacyMembers.includes(cachedLegacy), 'the earlier import tracks C51 members');
        await fs.writeFile(cachedLegacy, '<Project><Targets>');
        let approvals = 0;
        let changedAfterReview = false;
        commands.confirmImportPreview = async prepared => {
            approvals++;
            assert.deepEqual(prepared.inputs[0].members.map(member => member.path), mixed);
            assert.equal(prepared.inputs[0].members.at(-1).reason, 'invalid-project');
            return true;
        };
        preview.prepareImport = async (...args) => {
            const prepared = await originalPrepare(...args);
            if (approvals && !changedAfterReview) {
                changedAfterReview = true;
                // A member edit changes eligibility without a workspace-membership watcher event.
                await fs.writeFile(later, minimalProject('Later target'));
            }
            return prepared;
        };
        await vscode.commands.executeCommand('keilUtility.import');
        assert(changedAfterReview, 'the native workspace changed after the final approved read');
        const first = await pickableProjects();
        assert(first.includes(project));
        assert(first.includes(legacy), 'adding ARM keeps the earlier C51 import for the same workspace');
        assert(first.includes(cachedLegacy), 'a temporary read failure does not drop a previously imported member');
        assert(!first.includes(later), 'the initial discovery cannot add a member skipped by the approved read');

        await fs.writeFile(cachedLegacy, minimalProject('Cached Legacy', 'Target51'));
        await vscode.commands.executeCommand('keilUtility.import', uri);
        assert.equal(approvals, 1, 'explicit URI import never opens a review');
        const projects = await pickableProjects();
        assert(projects.includes(project));
        assert(projects.includes(later), 'reading the new membership on a later import is supported');
        assert(!projects.includes(bad), 'explicit Workspace import must not re-discover a rejected member');
        await vscode.commands.executeCommand('keilUtility.exitProject', project);
    } finally {
        commands.chooseProjects = originalPick;
        commands.confirmImportPreview = originalReview;
        preview.prepareImport = originalPrepare;
    }
    console.log('Extension Host: import review rechecks changed files, applies the approved membership, and keeps explicit URI import noninteractive.');
}

async function verifyAc5StandaloneHeader(root, installation, { separateMetadata = false } = {}) {
    const cpptools = vscode.extensions.getExtension('ms-vscode.cpptools');
    assert(cpptools, 'the AC5 header test requires Microsoft C/C++');
    const parent = path.dirname(root);
    assert(path.basename(parent).startsWith('keil-utility-host-'), 'use test/run-host.cjs for the isolated AC5 workspace');
    const stdint = path.resolve(installation, 'ARM', 'ARMCC', 'include', 'stdint.h');
    assert((await fs.stat(stdint)).isFile(), `expected an installed ARMCC header at ${stdint}`);
    const stdintText = await fs.readFile(stdint, 'utf8');
    const armClibVersion = /^#define\s+__ARMCLIB_VERSION\s+(\d+)/m.exec(stdintText)?.[1];
    assert(armClibVersion, `expected the installed ARMCC stdint header to declare __ARMCLIB_VERSION: ${stdint}`);
    const directory = await fs.mkdtemp(path.join(parent, 'AC5 Header '));
    const metadata = path.join(directory, 'MDK-ARM');
    const project = path.join(metadata, 'STM32F103C8.uvprojx');
    const sources = path.join(directory, 'Core', 'Src');
    const source = path.join(sources, 'main.c');
    const hal = path.join(directory, 'Drivers', 'STM32F1xx_HAL_Driver', 'Inc');
    const device = path.join(directory, 'Drivers', 'CMSIS', 'Device', 'ST', 'STM32F1xx', 'Include');
    const settings = path.join(directory, '.vscode');
    const propertiesFile = path.join(settings, 'c_cpp_properties.json');
    await Promise.all([metadata, sources, hal, device, settings].map(folder => fs.mkdir(folder, { recursive: true })));
    const sentinel = 'keil_ac5_intentional_unknown';
    const headerLines = [
        '#pragma once',
        '#include "stm32f1xx.h"',
        `#if !defined(__ARMCLIB_VERSION) || __ARMCLIB_VERSION != ${armClibVersion}`,
        '#error "Keil ARMCLIB stdint header was not selected"',
        '#endif',
        '#if defined(__CC_ARM) || defined(__ARMCC_VERSION)',
        '#error "clang-arm IntelliSense must not select the ARMCC5 CMSIS branch"',
        '#endif',
        'typedef struct { __IO uint32_t Pin; } HAL_GPIO_Config;',
        'typedef char KeilAc5Uint32Width[(sizeof(uint32_t) == 4) ? 1 : -1];',
        'static const uint64_t keil_ac5_mask = UINT64_C(1);',
        `static inline int keil_ac5_check_diagnostics(void) { return ${sentinel}; }`,
        ''
    ];
    const header = vscode.Uri.file(path.join(hal, 'stm32f1xx_hal_def.h'));
    await Promise.all([
        fs.writeFile(project, `<Project><Targets><Target><TargetName>AC5 Header</TargetName>
            <ToolsetNumber>0x4</ToolsetNumber><ToolsetName>ARM-ADS</ToolsetName>
            <pCCUsed>5060750::V5.06 update 6 (build 750)::ARMCC</pCCUsed><uAC6>0</uAC6>
            <TargetOption><TargetCommonOption><Device>STM32F103C8</Device>
                <Vendor>STMicroelectronics</Vendor><Cpu>CPUTYPE("Cortex-M3")</Cpu>
            </TargetCommonOption><TargetArmAds><Cads><VariousControls>
                <Define>STM32F103xB,USE_HAL_DRIVER,__STDC_CONSTANT_MACROS</Define>
                <IncludePath>${path.relative(metadata, device)}</IncludePath>
            </VariousControls></Cads></TargetArmAds></TargetOption>
            <Groups><Group><GroupName>Sources</GroupName><Files>
                <File><FileName>main.c</FileName><FileType>1</FileType><FilePath>${path.relative(metadata, source)}</FilePath></File>
            </Files></Group></Groups>
            </Target></Targets></Project>`),
        fs.writeFile(source, 'int main(void) { return 0; }\n'),
        fs.writeFile(path.join(device, 'stm32f1xx.h'), '#pragma once\n#if defined(STM32F103xB)\n' +
            '#include "stm32f103xb.h"\n#else\n#error "Missing native STM32F103xB target macro"\n#endif\n'),
        fs.writeFile(path.join(device, 'stm32f103xb.h'), '#pragma once\n#include <stdint.h>\n' +
            '#if defined(__CC_ARM) || defined(__ARMCC_VERSION)\n' +
            '#error "clang-arm IntelliSense received ARMCC5 identity macros"\n' +
            '#elif defined(__TARGET_CPU_CORTEX_M3)\n#define __IO volatile\n' +
            '#else\n#error "Missing selected ARM target macros"\n#endif\n'),
        fs.writeFile(header.fsPath, headerLines.join('\n')),
        fs.writeFile(path.join(settings, 'settings.json'), JSON.stringify({
            'C_Cpp.errorSquiggles': 'enabled', 'C_Cpp.intelliSenseCacheSize': 0
        }))
    ]);
    await vscode.workspace.getConfiguration('keilUtility').update('installDirectory', installation, vscode.ConfigurationTarget.Global);
    await activateForAppendImports(root);
    await cpptools.activate();
    let propertiesWhenAdded;
    const roots = vscode.workspace.onDidChangeWorkspaceFolders(({ added }) => {
        if (added.some(folder => folder.uri.fsPath === directory) && existsSync(propertiesFile)) {
            propertiesWhenAdded = readFileSync(propertiesFile, 'utf8');
        }
    });
    try {
        if (separateMetadata) {
            await changeWorkspaceFolders(vscode.workspace.workspaceFolders.length, 0, { uri: vscode.Uri.file(metadata) });
        }
        await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(project));
    } finally {
        roots.dispose();
    }
    assert(propertiesWhenAdded, 'C/C++ can read the managed configuration as soon as the AC5 root is added');
    const initialProfiles = JSON.parse(propertiesWhenAdded).configurations;
    assert.deepEqual(initialProfiles.map(profile => profile.name), ['Keil Utilities'], 'a fresh root starts with only the managed profile');
    const initialProfile = managedCpp(initialProfiles);
    assert(initialProfile?.includePath.includes(path.dirname(stdint)), 'the initial profile already includes ARMCC headers');
    assert(!initialProfile?.defines.some(macro => /^__(?:CC_ARM|ARMCC_VERSION)(?:=|$)/.test(macro)),
        'the clang profile does not impersonate ARMCC5');
    assert(initialProfile?.defines.includes('__TARGET_CPU_CORTEX_M3=1'),
        'the profile preserves the selected ARMCC target CPU built-in');
    await vscode.commands.executeCommand('keilUtility.useProject', project);
    assert.equal(vscode.workspace.getWorkspaceFolder(header)?.uri.fsPath, directory,
        'the standalone header belongs to the imported source root, not its MDK-ARM subfolder');
    if (separateMetadata) {
        assert.equal(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project))?.uri.fsPath, metadata,
            'the user-owned MDK-ARM root still owns the project file');
        const metadataProfile = await fs.readFile(path.join(metadata, '.vscode', 'c_cpp_properties.json'), 'utf8');
        assert(managedCpp(JSON.parse(metadataProfile).configurations)?.includePath.includes(path.dirname(stdint)),
            'after import both C/C++ clients retain the native target configuration');
    }
    const { document } = await vscode.window.showTextDocument(header);
    const isSentinel = diagnostic => diagnostic.message.includes(sentinel);
    const deadline = Date.now() + 20000;
    let activeConfig;
    let diagnostics;
    do {
        activeConfig = await vscode.commands.executeCommand('cpptools.activeConfigName');
        diagnostics = vscode.languages.getDiagnostics(header).filter(item => item.source === 'C/C++' &&
            item.severity === vscode.DiagnosticSeverity.Error);
        // A known semantic error proves the parser ran; initially empty diagnostics do not count.
        if (activeConfig === 'Keil Utilities' && diagnostics.some(isSentinel)) break;
        await new Promise(resolve => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    const properties = await fs.readFile(propertiesFile, 'utf8');
    const profile = managedCpp(require('jsonc-parser').parse(properties).configurations);
    assert(profile?.includePath.includes(path.dirname(stdint)), 'the managed profile uses the installed ARMCC runtime');
    const issues = diagnostics.map(item => `${item.range.start.line + 1}: ${item.message}`).join('\n') || '(none)';
    const editor = vscode.window.activeTextEditor?.document;
    assert.equal(editor?.uri.fsPath, header.fsPath, 'the standalone header stays active during verification');
    assert.equal(activeConfig, 'Keil Utilities',
        `C/C++ selects the Keil profile for the standalone ${document.languageId} header:\n${issues}`);
    assert(diagnostics.some(isSentinel), `C/C++ did not parse the standalone ${document.languageId} header:\n${issues}`);
    assert(diagnostics.every(isSentinel), `C/C++ rejected the installed ARMCC stdint header or AC5 types/constants:\n${issues}`);
    console.log(`Extension Host: C/C++ parses the installed ARMCC stdint types and constants in an unlisted STM32F1 header${
        separateMetadata ? ' alongside a separate user-owned MDK-ARM root' : ''}.`);
}

async function warmCppWorkspace(root) {
    const directory = path.join(root, '.vscode');
    const source = vscode.Uri.file(path.join(root, 'existing.c'));
    const name = 'Existing C workspace';
    await fs.mkdir(directory);
    await Promise.all([
        fs.writeFile(source.fsPath, 'int existing(void) { return 1; }\n'),
        fs.writeFile(path.join(directory, 'c_cpp_properties.json'), JSON.stringify({
            configurations: [{ name, compilerPath: '', intelliSenseMode: 'windows-msvc-x64' }], version: 4
        }))
    ]);
    await vscode.extensions.getExtension('ms-vscode.cpptools').activate();
    await vscode.window.showTextDocument(source);
    const deadline = Date.now() + 10000;
    let activeConfig;
    do {
        activeConfig = await vscode.commands.executeCommand('cpptools.activeConfigName');
        if (activeConfig === name) return;
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.equal(activeConfig, name, 'the existing workspace client is initialized before importing an AC5 project');
}

async function verifyCppProfilePreservedOnImport(root) {
    const directory = await fs.mkdtemp(path.join(path.dirname(root), 'Existing C++ Settings '));
    const project = path.join(directory, 'Board.uvprojx');
    const settings = path.join(directory, '.vscode');
    const properties = path.join(settings, 'c_cpp_properties.json');
    const local = { name: 'Local editor settings', defines: ['KEEP_LOCAL=1'], compilerPath: '' };
    const original = `{\n  // Keep my settings\n  "configurations": [${JSON.stringify(local)}],\n  "version": 4\n}\n`;
    await fs.mkdir(settings);
    await Promise.all([fs.writeFile(project, minimalProject('Use native project')), fs.writeFile(properties, original)]);
    let beforeOpen;
    const roots = vscode.workspace.onDidChangeWorkspaceFolders(({ added }) => {
        if (added.some(folder => folder.uri.fsPath === directory)) beforeOpen = readFileSync(properties, 'utf8');
    });
    try {
        await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(project));
    } finally {
        roots.dispose();
    }
    assert.equal(beforeOpen, original, 'a new root with a user profile is not rewritten before it opens');
    await vscode.commands.executeCommand('keilUtility.useProject', project);
    const merged = await fs.readFile(properties, 'utf8');
    const profiles = require('jsonc-parser').parse(merged).configurations;
    assert.deepEqual(profiles.filter(profile => profile.configurationProvider !== providerId), [local]);
    assert(managedCpp(profiles), 'normal synchronization adds a managed profile beside the user profile');
    assert.match(merged, /Keep my settings/);
    console.log('Extension Host: importing a root preserves its existing C/C++ profile and JSONC comments.');
}

async function verifyWorkspaceIntelliSense(root) {
    const project = process.env.KEIL_INTELLISENSE_PROJECT;
    const source = process.env.KEIL_INTELLISENSE_SOURCE;
    assert(project && source, 'workspace IntelliSense mode needs KEIL_INTELLISENSE_PROJECT and KEIL_INTELLISENSE_SOURCE');
    const cpptools = vscode.extensions.getExtension('ms-vscode.cpptools');
    assert(cpptools, 'workspace IntelliSense mode requires Microsoft C/C++');
    const projectUri = vscode.Uri.file(project);
    const sourceUri = vscode.Uri.file(source);
    const restartCommand = 'C_Cpp.RestartIntelliSenseForFile';
    const observedRestarts = [];
    const originalExecuteCommand = vscode.commands.executeCommand;
    console.log(`Extension Host: cpptools active before IntelliSense test: ${cpptools.isActive}.`);
    vscode.commands.executeCommand = function (command, ...args) {
        if (command === restartCommand) observedRestarts.push({ file: args[0]?.fsPath, at: Date.now() });
        return originalExecuteCommand.call(this, command, ...args);
    };
    await cpptools.activate();
    const cpptoolsExports = cpptools.exports;
    assert(cpptoolsExports?.getApi, 'Microsoft C/C++ exposes its configuration provider API');
    const providerCalls = [];
    const getApi = cpptoolsExports.getApi.bind(cpptoolsExports);
    cpptoolsExports.getApi = version => {
        const api = getApi(version);
        if (!api?.registerCustomConfigurationProvider) return api;
        const registerProvider = api.registerCustomConfigurationProvider.bind(api);
        api.registerCustomConfigurationProvider = provider => {
        const methods = new Set([
            'canProvideConfiguration', 'provideConfigurations', 'canProvideBrowseConfiguration',
            'provideBrowseConfiguration', 'provideFolderBrowseConfiguration'
        ]);
        const watched = new Proxy(provider, {
            get(target, key, receiver) {
                const method = Reflect.get(target, key, receiver);
                if (!methods.has(key) || typeof method !== 'function') return method;
                return (...args) => {
                    const started = Date.now();
                    const record = (value, error) => {
                        const items = Array.isArray(value) ? value : [];
                        const configurations = items.map(item => item?.configuration).filter(Boolean);
                        providerCalls.push({
                            method: key,
                            elapsedMs: Date.now() - started,
                            argumentCount: args[0]?.length,
                            sourceRequested: Array.isArray(args[0]) &&
                                args[0].some(uri => uri?.fsPath?.toLowerCase() === sourceUri.fsPath.toLowerCase()),
                            providedCount: items.length,
                            includePathCount: configurations[0]?.includePath?.length,
                            hasHalInclude: configurations[0]?.includePath?.some(entry =>
                                /STM32F1xx_HAL_Driver[\\/]Inc/i.test(entry)),
                            hasHalDefine: configurations[0]?.defines?.includes('USE_HAL_DRIVER'),
                            hasDeviceDefine: configurations[0]?.defines?.includes('STM32F103xB'),
                            forcedInclude: configurations[0]?.forcedInclude,
                            error: error && String(error)
                        });
                    };
                    try {
                        const result = method.apply(target, args);
                        if (result && typeof result.then === 'function') {
                            return result.then(value => {
                                record(value);
                                return value;
                            }, error => {
                                record(undefined, error);
                                throw error;
                            });
                        }
                        record(result);
                        return result;
                    } catch (error) {
                        record(undefined, error);
                        throw error;
                    }
                };
            }
        });
            return registerProvider(watched);
        };
        return api;
    };
    await activateForAppendImports(root);
    await vscode.commands.executeCommand('keilUtility.import', projectUri);
    await vscode.commands.executeCommand('keilUtility.useProject', project);
    const { document } = await vscode.window.showTextDocument(sourceUri, { preview: false });
    const expectedFolder = vscode.workspace.getWorkspaceFolder(sourceUri)?.uri.toString();
    assert(expectedFolder, 'the real source file belongs to a workspace folder');
    const issueNames = ['RCC_OscInitTypeDef', 'RCC_ClkInitTypeDef', 'HAL_OK'];
    const deadline = Date.now() + 30000;
    let activeConfig;
    let activeConfigFolder;
    let matchingDiagnostics;
    let previous = '';
    let stable = 0;
    do {
        activeConfig = await vscode.commands.executeCommand('cpptools.activeConfigName');
        activeConfigFolder = await vscode.commands.executeCommand(
            'cpptools.activeConfigCustomVariable', 'keilUtilityWorkspaceFolder');
        matchingDiagnostics = vscode.languages.getDiagnostics(sourceUri).filter(item =>
            item.source === 'C/C++' && item.severity === vscode.DiagnosticSeverity.Error &&
            issueNames.some(name => item.message.includes(name)));
        const current = matchingDiagnostics.map(item => `${item.range.start.line}:${item.message}`).join('\n');
        stable = current === previous ? stable + 1 : 0;
        previous = current;
        const sourceConfigurationProvided = providerCalls.some(call =>
            call.method === 'provideConfigurations' && call.sourceRequested && call.providedCount > 0);
        if (activeConfig === 'Keil Utilities' && activeConfigFolder === expectedFolder &&
            sourceConfigurationProvided && stable >= 10) break;
        await new Promise(resolve => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    const hadInitialMatchingErrors = matchingDiagnostics.length > 0;
    assert.equal(activeConfig, 'Keil Utilities', 'cpptools selects the managed Keil configuration for the real source file');
    assert.equal(activeConfigFolder, expectedFolder,
        'cpptools selects the managed configuration belonging to the source file workspace folder');
    const definitions = [];
    for (const name of issueNames) {
        const offset = document.getText().indexOf(name);
        assert(offset >= 0, `the real source file contains ${name}`);
        const position = document.positionAt(offset);
        const locations = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', sourceUri, position);
        definitions.push({ name, count: Array.isArray(locations) ? locations.length : 0 });
    }
    console.log(`Extension Host: real source configuration and initial diagnostics: ${JSON.stringify({
        providerCalls, definitions,
        diagnostics: matchingDiagnostics.map(item => `${item.range.start.line + 1}: ${item.message}`)
    })}`);
    await vscode.commands.executeCommand('C_Cpp.LogDiagnostics');
    await new Promise(resolve => setTimeout(resolve, 250));
    let copiedDiagnostics;
    try {
        await vscode.commands.executeCommand('workbench.action.focusPanel');
        await vscode.commands.executeCommand('editor.action.selectAll');
        await vscode.commands.executeCommand('editor.action.clipboardCopyAction');
        copiedDiagnostics = await vscode.env.clipboard.readText();
    } catch (error) {
        copiedDiagnostics = `clipboard capture failed: ${String(error)}`;
    }
    console.log(`Extension Host: cpptools diagnostic snapshot: ${JSON.stringify({
        diagnosticsChannels, diagnosticsText, copiedDiagnostics: copiedDiagnostics.slice(-12000)
    })}`);
    const originalSourceText = document.getText();
    const probeSource = async (label, include) => {
        const contents = `${include}\nRCC_OscInitTypeDef osc;\nRCC_ClkInitTypeDef clk;\n` +
            'HAL_StatusTypeDef status = HAL_OK;\n';
        const changed = new Promise(resolve => {
            let subscription;
            const timer = setTimeout(() => {
                subscription?.dispose();
                resolve(false);
            }, 12000);
            subscription = vscode.languages.onDidChangeDiagnostics(event => {
                if (!event.uris.some(uri => uri.toString() === sourceUri.toString())) return;
                clearTimeout(timer);
                subscription.dispose();
                resolve(true);
            });
        });
        const edit = new vscode.WorkspaceEdit();
        edit.replace(sourceUri, new vscode.Range(new vscode.Position(0, 0), document.positionAt(document.getText().length)),
            contents);
        assert(await vscode.workspace.applyEdit(edit), `could not apply ${label} HAL probe`);
        assert(await document.save(), `could not save ${label} HAL probe`);
        await originalExecuteCommand.call(vscode.commands, restartCommand, sourceUri);
        const observed = await changed;
        await new Promise(resolve => setTimeout(resolve, 1000));
        const diagnostics = vscode.languages.getDiagnostics(sourceUri).filter(item =>
            item.source === 'C/C++' && item.severity === vscode.DiagnosticSeverity.Error);
        console.log(`Extension Host: ${label} HAL probe: ${JSON.stringify({
            diagnosticsChanged: observed,
            diagnostics: diagnostics.map(item => `${item.range.start.line + 1}: ${item.message}`)
        })}`);
    };
    try {
        await probeSource('direct HAL header', '#include "stm32f1xx_hal.h"');
        await probeSource('main.h include chain', '#include "main.h"');
    } finally {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(sourceUri, new vscode.Range(new vscode.Position(0, 0), document.positionAt(document.getText().length)),
            originalSourceText);
        await vscode.workspace.applyEdit(edit);
        await document.save();
        await originalExecuteCommand.call(vscode.commands, restartCommand, sourceUri);
    }
    const refreshDeadline = Date.now() + 45000;
    let clearSince;
    let sourceRestarts;
    do {
        await new Promise(resolve => setTimeout(resolve, 250));
        matchingDiagnostics = vscode.languages.getDiagnostics(sourceUri).filter(item =>
            item.source === 'C/C++' && item.severity === vscode.DiagnosticSeverity.Error &&
            issueNames.some(name => item.message.includes(name)));
        clearSince = matchingDiagnostics.length ? undefined : (clearSince ?? Date.now());
        sourceRestarts = observedRestarts.filter(restart =>
            restart.file?.toLowerCase() === sourceUri.fsPath.toLowerCase());
        const firstRestartAt = sourceRestarts[0]?.at;
        const latestRestartAt = sourceRestarts.at(-1)?.at;
        const retryWindowElapsed = firstRestartAt !== undefined && Date.now() >= firstRestartAt + 21000;
        const latestRestartSettled = latestRestartAt !== undefined && Date.now() >= latestRestartAt + 3000;
        if (!hadInitialMatchingErrors && !matchingDiagnostics.length && clearSince &&
            Date.now() - clearSince >= 3000) break;
        if (sourceRestarts.length && !matchingDiagnostics.length && clearSince &&
            Date.now() - clearSince >= 3000 && retryWindowElapsed && latestRestartSettled) break;
    } while (Date.now() < refreshDeadline);
    vscode.commands.executeCommand = originalExecuteCommand;
    assert(sourceRestarts.length <= 2 && (!hadInitialMatchingErrors || sourceRestarts.length >= 1),
        `Keil Utilities did not clear initial HAL diagnostics or exceeded the bounded retry: ${JSON.stringify(observedRestarts)}`);
    const automaticDiagnostics = matchingDiagnostics;
    if (automaticDiagnostics.length) {
        await originalExecuteCommand.call(vscode.commands, restartCommand, sourceUri);
        const manualDeadline = Date.now() + 15000;
        let manualClearSince;
        do {
            await new Promise(resolve => setTimeout(resolve, 250));
            const manualDiagnostics = vscode.languages.getDiagnostics(sourceUri).filter(item =>
                item.source === 'C/C++' && item.severity === vscode.DiagnosticSeverity.Error &&
                issueNames.some(name => item.message.includes(name)));
            manualClearSince = manualDiagnostics.length ? undefined : (manualClearSince ?? Date.now());
            if (manualClearSince && Date.now() - manualClearSince >= 3000) break;
        } while (Date.now() < manualDeadline);
        console.log(`Extension Host: manual restart control cleared HAL diagnostics: ${!!manualClearSince}.`);
    }
    vscode.window.createOutputChannel = originalCreateOutputChannel;
    assert.deepEqual(automaticDiagnostics, [], `HAL identifiers remain underlined after automatic IntelliSense refresh: ${
        automaticDiagnostics.map(item => `${item.range.start.line + 1}: ${item.message}`).join('\n')}\n` +
        `automatic restarts: ${sourceRestarts.length}; provider calls: ${JSON.stringify(providerCalls)}`);
    assert(definitions.every(item => item.count > 0), `HAL definitions are not navigable: ${JSON.stringify(definitions)}`);
    console.log(`Extension Host: real project HAL diagnostics cleared and definitions resolve: ${JSON.stringify(definitions)}.`);
}

async function run() {
    const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const ac5Installation = process.env.KEIL_AC5_TEST_ROOT;
    const checkAc5 = process.platform === 'win32' && process.env.KEIL_CPPTOOLS_EXTENSION && ac5Installation;
    if (process.env.KEIL_HOST_ONLY === 'workspace-intellisense') {
        await verifyWorkspaceIntelliSense(root);
        return;
    }
    if (process.env.KEIL_HOST_ONLY === 'prelaunch') {
        await verifyPreLaunchBuild(root);
        return;
    }
    if (process.env.KEIL_HOST_ONLY === 'workspace-build') {
        await verifyWorkspaceBuild(root);
        return;
    }
    if (process.env.KEIL_HOST_ONLY === 'legacy-output') {
        await verifySharedLegacyOutput(root);
        return;
    }
    if (process.env.KEIL_HOST_ONLY === 'target-settings') {
        await vscode.extensions.getExtension(providerId).activate();
        await verifyTargetOptionsAndBuildTask(root, undefined, true);
        return;
    }
    if (process.env.KEIL_HOST_ONLY === 'ac5-intellisense') {
        assert(checkAc5, 'AC5 IntelliSense mode needs Windows, KEIL_CPPTOOLS_EXTENSION, and KEIL_AC5_TEST_ROOT');
        await warmCppWorkspace(root);
        await verifyAc5StandaloneHeader(root, ac5Installation, { separateMetadata: true });
        return;
    }
    if (process.env.KEIL_HOST_ONLY === 'ac5') {
        assert(checkAc5, 'AC5-only mode needs Windows, KEIL_CPPTOOLS_EXTENSION, and KEIL_AC5_TEST_ROOT');
        await warmCppWorkspace(root);
        await verifyAc5StandaloneHeader(root, ac5Installation, { separateMetadata: true });
        await verifyCppProfilePreservedOnImport(root);
        return;
    }
    const project = path.join(root, 'TwoTargets.uvprojx');
    const options = path.join(root, 'TwoTargets.uvoptx');
    const externalDirectory = path.join(root, '..', 'External');
    const external = path.join(externalDirectory, 'Board Support.uvprojx');
    const nativeWorkspace = path.join(root, '..', 'Hardware.uvmpw');
    const nativeXml = `<ProjectWorkspace><project><PathAndName>Workspace/TwoTargets.uvprojx</PathAndName></project>
        <project><PathAndName>External/Board Support.uvprojx</PathAndName><NodeIsActive>1</NodeIsActive></project></ProjectWorkspace>`;
    await verifyDiscoveryLimit(root, vscode.workspace.workspaceFolders[1].uri.fsPath);
    await verifyWorkspaceReadFailures(root);
    await activateForAppendImports(root);
    await copyTwoTargets(project);
    const original = (await fs.readFile(project, 'utf8')).replace('<GroupName>Debug Sources</GroupName>',
        '<GroupName>Debug Sources</GroupName><GroupOption><GroupArmAds><Cads><VariousControls>' +
        '<Define>KEIL_GROUP</Define><IncludePath>Debug Headers</IncludePath>' +
        '</VariousControls></Cads></GroupArmAds></GroupOption>');
    await fs.writeFile(project, original);
    await fs.mkdir(path.join(root, 'Debug Headers'));
    await fs.writeFile(path.join(root, 'Debug Headers', 'check.h'),
        '#if defined(KEIL_GROUP)\nstruct DebugBoard { int keil_member; };\n' +
        '#else\nstruct DebugBoard { int unrelated_member; };\n#endif\n');
    await fs.writeFile(path.join(root, 'debug.c'), '#include "check.h"\n' +
        'int value(struct DebugBoard board) { return board.keil_member; }\n');
    const cppFile = path.join(root, '.vscode', 'c_cpp_properties.json');
    const cppConfig = async () => require('jsonc-parser').parse(await fs.readFile(cppFile, 'utf8'));
    await fs.mkdir(path.dirname(cppFile));
    const existingKeilCpp = {
        name: 'Keil Utilities', configurationProvider: providerId,
        includePath: [root], defines: ['USE_HAL_DRIVER', 'STM32F103xB'],
        compilerPath: '', intelliSenseMode: 'clang-arm', cStandard: 'c11', cppStandard: 'c++17',
        browse: { path: [root, path.join(root, 'Debug Headers')], limitSymbolsToIncludedHeaders: true }
    };
    const runnerCpp = {
        name: 'windows-gcc-x64', includePath: ['${workspaceFolder}/**'],
        compilerPath: path.join(root, 'MinGW', 'bin', 'gcc.exe'), cStandard: '${default}', cppStandard: '${default}',
        intelliSenseMode: 'windows-gcc-x64', compilerArgs: ['']
    };
    const { compilerArgs: _runnerArguments, ...runnerChanges } = runnerCpp;
    const rewrittenCpp = { ...existingKeilCpp, ...runnerChanges };
    const customRunner = {
        ...runnerCpp,
        compilerPath: path.join(root, 'MinGW', 'bin', 'mingw32-gcc.exe'),
        includePath: ['${workspaceFolder}/**', '${workspaceFolder}/Shared'],
        cStandard: 'gnu11', cppStandard: 'gnu++20'
    };
    const { compilerArgs: _customArguments, ...customRunnerChanges } = customRunner;
    const localCpp = { name: 'Local', defines: ['USER=1'] };
    const otherCpp = [
        { name: 'windows-gcc-x64', configurationProvider: 'example.other-provider', defines: ['OTHER=1'] },
        { ...rewrittenCpp, defines: ['USER_GCC=1'] }
    ];
    const preservedCpp = [runnerCpp, localCpp, ...otherCpp];
    const runnerJsonc = JSON.stringify(runnerCpp).replace('"compilerArgs"', '/* Keep the Runner argument comment */ "compilerArgs"');
    const duplicates = [...Array(4).fill(rewrittenCpp), localCpp, ...otherCpp].map(entry => JSON.stringify(entry));
    const oldProfile = { ...existingKeilCpp, name: 'Keil Utility' };
    await fs.writeFile(cppFile, `{\n  // Keep my own settings\n  "configurations": [${JSON.stringify(oldProfile)},\n` +
        `  /* Keep the profile comment */ ${duplicates.join(',\n')},\n${runnerJsonc},\n  ], "version":4,\n}\n`);
    await fs.writeFile(options, optionsXml('Debug', null));
    await fs.mkdir(externalDirectory);
    await fs.writeFile(external, original);
    await fs.writeFile(nativeWorkspace, nativeXml);
    await vscode.commands.executeCommand('keilUtility.discover', undefined);
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, project, 'empty view discovery accepts undefined focus');
    const migratedCpp = (await cppConfig()).configurations;
    const migratedKeil = managedCpp(migratedCpp);
    assert.equal(migratedKeil?.name, 'Keil Utilities', 'rename the old generated profile in place');
    const cppToolsAvailable = !!process.env.KEIL_CPPTOOLS_EXTENSION;
    if (cppToolsAvailable) {
        assert.deepEqual(migratedCpp.slice(1), preservedCpp, 'only the four overwritten Keil profiles are removed');
        assert.equal(migratedCpp[0], migratedKeil, 'the registered Keil profile is selected before foreign and user profiles');
        assert.equal(migratedKeil.configurationProvider, providerId,
            'the managed Keil profile selects the registered source configuration provider');
    } else {
        assert.deepEqual(migratedCpp.slice(0, -1), preservedCpp, 'only the four overwritten Keil profiles are removed');
        assert.equal(migratedCpp.at(-1), migratedKeil, 'without cpptools, Keil follows foreign and user profiles');
        assert.equal(migratedKeil.configurationProvider, undefined, 'no provider is embedded when cpptools is unavailable');
    }
    const { name: _name, configurationProvider: _provider, ...profile } = migratedKeil;
    assert(profile.browse.path.includes(path.join(root, 'Debug Headers')));
    const migratedText = await fs.readFile(cppFile, 'utf8');
    assert.match(migratedText, /Keep my own settings/);
    assert.match(migratedText, /Keep the profile comment/);
    assert(migratedText.includes(runnerJsonc), 'moving the independent Runner profile preserves its object and internal comments');
    await writeCppProperties(vscode.Uri.file(root), providerId, profile, [], {
        embedProvider: cppToolsAvailable, promoteManagedToFirst: cppToolsAvailable
    });
    assert.equal(await fs.readFile(cppFile, 'utf8'), migratedText, 'reapplying an unchanged profile leaves the JSONC intact');
    await verifyCppPropertiesRetry(root, profile);

    const alternateFolder = vscode.workspace.workspaceFolders[1].uri;
    const alternateRoot = alternateFolder.fsPath;
    const alternateFile = path.join(alternateRoot, '.vscode', 'c_cpp_properties.json');
    const ac5 = { name: 'Primary', product: 'ARM', toolchain: 'AC5', groups: [], native: { paths: [], memory: [] } };
    const ac6 = { ...ac5, name: 'Alternate', toolchain: 'AC6', controls: { define: 'ALTERNATE_BOARD' } };
    const alternateInclude = path.join(alternateRoot, 'ARMCLANG', 'include');
    const primaryProfile = {
        name: 'Keil Utilities', configurationProvider: providerId,
        includePath: [alternateRoot], defines: ['__CC_ARM=1'], compilerPath: '', intelliSenseMode: 'clang-arm',
        cStandard: 'c11', cppStandard: 'c++17', browse: { path: [alternateRoot], limitSymbolsToIncludedHeaders: true }
    };
    const inactiveAlias = {
        ...primaryProfile, ...customRunnerChanges, defines: ['ALTERNATE_BOARD'],
        compilerArgs: ['--target=arm-arm-none-eabi'],
        browse: { ...primaryProfile.browse, path: [alternateRoot, alternateInclude] }
    };
    const primaryJsonc = JSON.stringify(primaryProfile).replace('"defines"', '/* Keep the Keil profile comment */ "defines"');
    const originalAlternate = `{"configurations":[${primaryJsonc},${JSON.stringify(inactiveAlias)},${runnerJsonc}],"version":4}`;
    await fs.mkdir(path.dirname(alternateFile));
    await fs.writeFile(alternateFile, originalAlternate);
    let configure = false;
    const provider = new KeilCppProvider(providerId, '', () => [{
        project: { name: 'Fingerprint board', path: path.join(alternateRoot, 'Fingerprint.uvprojx'), targets: [ac5, ac6] },
        target: ac5, configure, tools: {}, toolsForTarget: target => target === ac6 ?
            { armclang: path.join(alternateRoot, 'ARMCLANG', 'bin', 'armclang.exe'), toolchainInclude: alternateInclude } : {}
    }]);
    try {
        await provider.syncProperties();
        assert.equal(await fs.readFile(alternateFile, 'utf8'), originalAlternate,
            'an ownership-only project cannot modify user C/C++ settings');
        configure = true;
        await provider.syncProperties();
        const updated = await fs.readFile(alternateFile, 'utf8');
        const filePrimaryProfile = { ...primaryProfile, defines: [], cppStandard: 'c++03' };
        delete filePrimaryProfile.configurationProvider;
        filePrimaryProfile.customConfigurationVariables = {
            keilUtilityWorkspaceFolder: vscode.Uri.file(alternateRoot).toString()
        };
        assert.deepEqual(require('jsonc-parser').parse(updated).configurations, [runnerCpp, filePrimaryProfile],
            'the selected profile stays active while an inactive target with a different toolchain is identified');
        assert(updated.includes('/* Keep the Keil profile comment */'),
            'moving a Keil object preserves its internal comments when provider settings are removed');
    } finally {
        provider.dispose();
    }

    const discovered = path.join(alternateRoot, 'Discovered.uvprojx');
    const discoveredHeader = path.join(root, 'discovered.h');
    await fs.writeFile(discoveredHeader, '/* Shared workspace header. */\n');
    const discoveredFiles = [discoveredHeader, path.join(root, 'debug.c')];
    await fs.writeFile(discovered, '<Project><Targets><Target><TargetName>Discovered</TargetName>' +
        '<TargetOption><TargetArmAds><Cads><VariousControls><Define>DISCOVERED_OWNER</Define>' +
        '</VariousControls></Cads></TargetArmAds></TargetOption><Groups><Group><GroupName>Sources</GroupName><Files>' +
        discoveredFiles.map(file => `<File><FilePath>${path.relative(alternateRoot, file)}</FilePath></File>`).join('') +
        '</Files></Group></Groups></Target></Targets></Project>');
    const alternateBeforeDiscovery = await fs.readFile(alternateFile, 'utf8');
    const originalSyncProperties = KeilCppProvider.prototype.syncProperties;
    let controllerProvider;
    KeilCppProvider.prototype.syncProperties = function () {
        controllerProvider = this;
        return originalSyncProperties.call(this);
    };
    try {
        await vscode.commands.executeCommand('keilUtility.discover');
        assert(controllerProvider, 'discovery updates the active IntelliSense provider');
        const [header, shared] = discoveredFiles.map(file => controllerProvider.sourceProjection(vscode.Uri.file(file)));
        assert(header?.configuration.defines.includes('DISCOVERED_OWNER'), 'discovery supplies explicit header ownership');
        assert(shared?.configuration.defines.includes('KEIL_GROUP'), 'the active target owns the shared source');
        assert.equal(await fs.readFile(alternateFile, 'utf8'), alternateBeforeDiscovery,
            'a discovered inactive project preserves the existing C/C++ properties');
    } finally {
        KeilCppProvider.prototype.syncProperties = originalSyncProperties;
    }

    const collisionFolder = path.join(root, '..', 'Existing profile name');
    const collisionFile = path.join(collisionFolder, '.vscode', 'c_cpp_properties.json');
    const sameName = { name: 'Keil Utilities', configurationProvider: 'example.other-provider', defines: ['USER=1'] };
    const userKeil = {
        ...existingKeilCpp, name: 'Keil Utilities (2)', defines: ['USER_KEIL=1'], mergeConfigurations: true
    };
    await fs.mkdir(path.dirname(collisionFile), { recursive: true });
    await fs.writeFile(collisionFile, JSON.stringify({ configurations: [existingKeilCpp, sameName, userKeil], version: 4 }));
    assert.equal(await writeCppProperties(vscode.Uri.file(collisionFolder), providerId, profile), 'Keil Utilities (3)',
        'native selection must distinguish managed profiles from both user-owned profiles');
    assert.deepEqual(JSON.parse(await fs.readFile(collisionFile, 'utf8')).configurations,
        [sameName, userKeil, { name: 'Keil Utilities (3)', configurationProvider: providerId, ...profile }]);
    await writeCppProperties(vscode.Uri.file(collisionFolder), providerId, undefined, [profile]);
    assert.deepEqual(JSON.parse(await fs.readFile(collisionFile, 'utf8')).configurations, [sameName, userKeil],
        'closing the Keil project removes only its generated profile');

    const source = vscode.Uri.file(path.join(root, 'debug.c'));
    await vscode.window.showTextDocument(source);
    if (process.env.KEIL_CPPTOOLS_EXTENSION) {
        const extension = vscode.extensions.getExtension('ms-vscode.cpptools');
        assert(extension, 'Microsoft C/C++ extension is available to the extension host');
        await extension.activate();
        const selectionDeadline = Date.now() + 5000;
        let activeConfig;
        do {
            activeConfig = await vscode.commands.executeCommand('cpptools.activeConfigName');
            if (activeConfig === 'Keil Utilities') break;
            await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() < selectionDeadline);
        assert.equal(activeConfig, 'Keil Utilities',
            'opening a Keil source selects the managed C/C++ configuration');
        const position = new vscode.Position(1, 'int value(struct DebugBoard board) { return board.'.length);
        const until = Date.now() + 18000;
        let labels;
        do {
            activeConfig = await vscode.commands.executeCommand('cpptools.activeConfigName');
            const completions = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', source, position, '.');
            labels = completions?.items.map(item => typeof item.label === 'string' ? item.label : item.label.label) ?? [];
            if (!labels.includes('keil_member')) await new Promise(resolve => setTimeout(resolve, 250));
        } while (!labels.includes('keil_member') && Date.now() < until);
        assert(labels.includes('keil_member') && !labels.includes('unrelated_member'),
            `Microsoft C/C++ uses the active source group's macros and headers (configuration ${activeConfig}): ${labels.join(', ')}`);
        console.log(`Extension Host: Microsoft C/C++ completes a member based on the active source group (${activeConfig}).`);
    }
    await vscode.commands.executeCommand('keilUtility.openProject', { revision: 1, path: external });
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, source.fsPath, 'an old project node must not open the active project');

    const targetSyncs = [];
    const originalTargetSync = KeilCppProvider.prototype.syncProperties;
    KeilCppProvider.prototype.syncProperties = function () {
        const target = this.targets().find(entry => entry.configure !== false);
        const sync = target && {
            name: target.target.name,
            projectPath: target.project.path,
            browsePath: this.profileData(target).browse.path
        };
        targetSyncs.push(sync);
        return originalTargetSync.call(this).then(async result => {
            try {
                const configurations = require('jsonc-parser').parse(await fs.readFile(cppFile, 'utf8')).configurations;
                sync.writtenBrowsePath = managedCpp(configurations)?.browse.path;
                sync.writtenProfiles = configurations.map(profile => ({
                    name: profile.name, provider: profile.configurationProvider, browsePath: profile.browse?.path
                }));
                sync.providerState = [...this.configured].map(([key, profile]) => ({
                    key, name: profile.name, browsePath: profile.data.browse?.path
                }));
            } catch (error) {
                sync.writeError = String(error);
            }
            return result;
        });
    };
    try {
        await vscode.commands.executeCommand('keilUtility.selectTarget', 'Release');
    } finally {
        KeilCppProvider.prototype.syncProperties = originalTargetSync;
    }
    assert.equal(await fs.readFile(options, 'utf8'), optionsXml('Debug', null));
    assert(targetSyncs.some(sync => sync?.name === 'Release' &&
        !sync.browsePath.includes(path.join(root, 'Debug Headers'))),
    `target synchronization projects Release configuration: ${JSON.stringify(targetSyncs)}`);
    const releaseDeadline = Date.now() + 5000;
    let releaseCpp;
    let releaseProfile;
    let debugHeadersPresent;
    do {
        releaseCpp = (await cppConfig()).configurations;
        releaseProfile = managedCpp(releaseCpp);
        debugHeadersPresent = !!releaseProfile?.browse?.path.includes(path.join(root, 'Debug Headers'));
        if (debugHeadersPresent) await new Promise(resolve => setTimeout(resolve, 100));
    } while (debugHeadersPresent && Date.now() < releaseDeadline);
    assert(releaseProfile, 'target switching keeps the managed Keil profile');
    if (cppToolsAvailable) {
        assert.equal(releaseCpp[0], releaseProfile, 'the active Keil configuration remains selected after switching targets');
        assert.deepEqual(releaseCpp.slice(1), preservedCpp, 'switching targets cannot recreate the aliases');
    } else {
        assert.equal(releaseCpp.at(-1), releaseProfile, 'without cpptools, Keil follows foreign and user profiles');
        assert.deepEqual(releaseCpp.slice(0, -1), preservedCpp, 'switching targets cannot recreate the aliases');
    }
    assert.equal(debugHeadersPresent, false,
        `Release uses its own browse paths: ${JSON.stringify({
            profile: releaseProfile,
            profiles: releaseCpp.map(profile => ({ name: profile.name, provider: profile.configurationProvider, browsePath: profile.browse?.path })),
            targetSyncs
        })}`);
    const workspace = vscode.workspace.workspaceFile?.toString();
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(nativeWorkspace));
    assert.equal(vscode.workspace.workspaceFile?.toString(), workspace, 'appending an import keeps the VS Code workspace');
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, project, 'importing a workspace keeps an active project');
    await vscode.commands.executeCommand('keilUtility.useProject', { revision: -1, path: external, contextValue: 'project' });
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, external,
        'an older project row can activate a project still listed after a refresh');
    assert.equal(await fs.readFile(nativeWorkspace, 'utf8'), nativeXml);
    await vscode.commands.executeCommand('keilUtility.useProject', project);
    assert.equal(await fs.readFile(project, 'utf8'), original);
    const openTargetSource = async revision => {
        await vscode.commands.executeCommand('keilUtility.openSource', { revision, ref: `${revision}:0:0` });
        return path.basename(vscode.window.activeTextEditor.document.uri.fsPath);
    };
    assert.equal(await openTargetSource(4), 'release.c', 'the local target survives switching projects with unchanged options');
    await vscode.commands.executeCommand('keilUtility.useProject', external);
    await fs.writeFile(options, optionsXml('Debug'));
    await vscode.commands.executeCommand('keilUtility.useProject', project);
    assert.equal(await openTargetSource(6), 'debug.c', 'a later Keil options save wins over the remembered local target');

    await vscode.commands.executeCommand('keilUtility.selectTarget', 'Release');
    assert.equal((await readProjectSnapshot(project)).activeTarget, 'Release');

    const tasks = await vscode.tasks.fetchTasks({ type: 'keil-utility' });
    if (process.platform === 'win32') {
        assert.deepEqual(tasks.map(task => task.definition.operation).sort(), ['build', 'rebuild']);
        assert(tasks.every(task => task.group?.id === vscode.TaskGroup.Build.id && task.execution instanceof vscode.CustomExecution));
        assert(tasks.every(task => task.presentationOptions.reveal === vscode.TaskRevealKind.Always && !task.presentationOptions.focus),
            'generated tasks show their terminal without taking focus');
    }

    await fs.writeFile(project, original.replace('<TargetName>Release</TargetName>', '<TargetName>From Keil</TargetName>'));
    await fs.writeFile(options, optionsXml('Debug', 'From Keil'));
    const deadline = Date.now() + 4000;
    let active;
    do {
        await vscode.commands.executeCommand('keilUtility.selectTarget', 'From Keil');
        active = (await readProjectSnapshot(project)).activeTarget;
        if (active !== 'From Keil') await new Promise(resolve => setTimeout(resolve, 50));
    } while (active !== 'From Keil' && Date.now() < deadline);
    assert.equal(active, 'From Keil', 'Keil-written targets should appear without manual import');

    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(project));
    const edit = new vscode.WorkspaceEdit();
    edit.insert(document.uri, document.positionAt(document.getText().length), '<!-- unsaved edit -->');
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    assert.equal(document.isDirty, true);
    const savedOptions = await fs.readFile(options, 'utf8');
    await vscode.commands.executeCommand('keilUtility.selectTarget', 'Debug');
    assert.equal(await fs.readFile(options, 'utf8'), savedOptions);
    assert.equal(document.isDirty, true);
    const undo = new vscode.WorkspaceEdit();
    const end = document.getText().length;
    undo.delete(document.uri, new vscode.Range(document.positionAt(end - '<!-- unsaved edit -->'.length), document.positionAt(end)));
    await vscode.workspace.applyEdit(undo);

    const added = path.join(externalDirectory, 'Added by Keil.uvprojx');
    await fs.writeFile(added, original);
    await fs.writeFile(nativeWorkspace, nativeXml.replace('</ProjectWorkspace>',
        '<project><PathAndName>External/Added by Keil.uvprojx</PathAndName></project></ProjectWorkspace>'));
    const workspaceDeadline = Date.now() + 5000;
    let opened;
    do {
        await vscode.commands.executeCommand('keilUtility.useProject', added);
        await vscode.commands.executeCommand('keilUtility.openProject');
        opened = vscode.window.activeTextEditor.document.uri.fsPath;
        if (opened !== added) await new Promise(resolve => setTimeout(resolve, 100));
    } while (opened !== added && Date.now() < workspaceDeadline);
    assert.equal(opened, added, 'changes to an imported workspace outside the opened folder should refresh the project list');
    console.log('Extension Host: empty-view discovery, project-node safety, native workspace import and refresh, project switch, task registration, target selection, external reload and dirty-buffer protection passed.');
    await verifyCmsisWithoutRteFiles(root, added);
    await verifyTargetOptionsAndBuildTask(root, added);
    await verifySharedLegacyOutput(root, added);

    const nativeBoards = await Promise.all(['Removed Board', 'New Board'].map(async name => {
        const directory = path.join(root, '..', name);
        await fs.mkdir(directory);
        const file = path.join(directory, 'Mapped.uvprojx');
        await fs.writeFile(file, original);
        return { directory, file };
    }));
    const [removedBoard, newBoard] = nativeBoards;
    const membership = path.join(root, '..', 'Membership.uvmpw');
    const memberInUserRoot = path.join(root, 'Original Member.uvprojx');
    await fs.writeFile(memberInUserRoot, original);
    const workspaceXml = (workspace, ...files) => `<ProjectWorkspace>${files.map(file => `<project><PathAndName>${
        path.relative(path.dirname(workspace), file)
    }</PathAndName></project>`).join('')}</ProjectWorkspace>`;
    const membershipXml = (...files) => workspaceXml(membership, ...files);
    const boardFolder = board => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(board.file));
    await fs.writeFile(membership, membershipXml(removedBoard.file, memberInUserRoot));
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(membership));
    assert.equal(boardFolder(removedBoard)?.uri.fsPath, removedBoard.directory);
    await vscode.commands.executeCommand('keilUtility.exitProject', removedBoard.file);
    assert.equal(boardFolder(removedBoard), undefined, 'closing the sole native member releases its Explorer root');
    await vscode.commands.executeCommand('keilUtility.restoreProject', removedBoard.file);
    assert.equal(boardFolder(removedBoard)?.uri.fsPath, removedBoard.directory);
    await fs.writeFile(membership, membershipXml(newBoard.file));
    await waitForState(() => !boardFolder(removedBoard) && boardFolder(newBoard)?.uri.fsPath === newBoard.directory,
        'restoring a native member must leave it subject to membership replacement');
    await vscode.commands.executeCommand('keilUtility.useProject', { revision: -1, path: removedBoard.file, contextValue: 'project' });
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, added, 'an old row cannot activate a replaced workspace member');
    assert.equal(boardFolder(removedBoard), undefined, 'an old row cannot reattach a replaced member to Explorer');
    await vscode.commands.executeCommand('keilUtility.discover');
    await vscode.commands.executeCommand('keilUtility.useProject', memberInUserRoot);
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, added, 'a user root cannot rediscover a replaced native member');
    assert.equal(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(memberInUserRoot))?.uri.fsPath, root,
        'hiding a replaced native member preserves the user root');
    await fs.writeFile(membership, membershipXml(newBoard.file, memberInUserRoot));
    await vscode.commands.executeCommand('keilUtility.discover');
    await vscode.commands.executeCommand('keilUtility.useProject', memberInUserRoot);
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, memberInUserRoot,
        'a replaced member is available again when the workspace lists it');
    await vscode.commands.executeCommand('keilUtility.useProject', added);
    await fs.writeFile(membership, membershipXml(newBoard.file));
    await vscode.commands.executeCommand('keilUtility.discover');
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(memberInUserRoot));
    await vscode.commands.executeCommand('keilUtility.useProject', memberInUserRoot);
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, memberInUserRoot,
        'an explicit project import overrides the previous membership removal');
    await vscode.commands.executeCommand('keilUtility.useProject', added);
    const manualRoot = boardFolder(newBoard);
    await changeWorkspaceFolders(manualRoot.index, 1);
    assert.equal(boardFolder(newBoard), undefined, 'the user can manually remove an imported root');
    // A manual re-add remains user-owned until an explicit Exit of its sole project.
    await changeWorkspaceFolders(vscode.workspace.workspaceFolders.length, 0, { uri: vscode.Uri.file(newBoard.directory) });
    assert.equal(boardFolder(newBoard)?.uri.fsPath, newBoard.directory);
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(membership));
    await changeWorkspaceFolders(boardFolder(newBoard).index, 1);
    await vscode.commands.executeCommand('keilUtility.discover');
    assert.equal(boardFolder(newBoard), undefined, 'removing a user-owned root keeps its explicit import from reopening it');
    await changeWorkspaceFolders(vscode.workspace.workspaceFolders.length, 0, { uri: vscode.Uri.file(newBoard.directory) });
    await vscode.commands.executeCommand('keilUtility.exitProject', newBoard.file);
    assert.equal(boardFolder(newBoard), undefined, 'an explicit exit also removes the only project in a manually re-added root');

    const standaloneRoot = path.join(root, '..', 'Detached Standalone');
    const standalone = path.join(standaloneRoot, 'Board [Standalone].UVPROJX');
    const standaloneUri = vscode.Uri.file(standalone);
    const listed = async () => (await pickableProjects()).includes(standalone);
    await fs.mkdir(standaloneRoot);
    await fs.writeFile(standalone, original);
    await changeWorkspaceFolders(vscode.workspace.workspaceFolders.length, 0, { uri: vscode.Uri.file(standaloneRoot) });
    await vscode.commands.executeCommand('keilUtility.import', standaloneUri);
    assert(await listed(), 'the standalone import appears in the activation picker');

    await fs.unlink(standalone);
    await waitForState(async () => !await listed(), 'deleting a standalone import refreshes discovery without a manual scan');
    const standaloneUserFolder = vscode.workspace.getWorkspaceFolder(standaloneUri);
    assert.equal(standaloneUserFolder?.uri.fsPath, standaloneRoot, 'a missing project does not remove the user-owned root');
    assert(standaloneUserFolder.index > 0, 'removing the secondary root does not restart the extension host');
    await changeWorkspaceFolders(standaloneUserFolder.index, 1);
    assert.equal(vscode.workspace.getWorkspaceFolder(standaloneUri), undefined);
    await waitForState(async () => !await listed(), 'removing the root drops its import');

    await fs.writeFile(standalone, original);
    await new Promise(resolve => setTimeout(resolve, 400));
    assert(!await listed(), 'recreating the file alone does not rediscover a removed root');
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, added, 'recreation leaves the active project unchanged');

    await vscode.commands.executeCommand('keilUtility.import', standaloneUri);
    await waitForState(listed, 'an explicit import after root removal lists the project again');
    assert.equal(vscode.workspace.getWorkspaceFolder(standaloneUri)?.uri.fsPath, standaloneRoot);

    await fs.unlink(standalone);
    await waitForState(async () => !await listed(), 'deleting an imported standalone file refreshes discovery outside Explorer');
    await fs.writeFile(standalone, original);
    await waitForState(listed, 'recreating an imported standalone file refreshes discovery');

    await vscode.commands.executeCommand('keilUtility.exitProject', standalone);
    assert(!await listed());
    await fs.unlink(standalone);
    await fs.writeFile(standalone, original);
    await new Promise(resolve => setTimeout(resolve, 400));
    assert(!await listed(), 'recreating a closed standalone import keeps it closed');
    assert.equal(vscode.workspace.getWorkspaceFolder(standaloneUri), undefined, 'a closed import does not reopen its root');
    await vscode.commands.executeCommand('keilUtility.restoreProject', standalone);
    assert(await listed(), 'a recreated closed import is still restorable');
    await vscode.commands.executeCommand('keilUtility.exitProject', standalone);

    const detachedWorkspace = path.join(standaloneRoot, 'Detached Native Workspace.uvmpw');
    const previousMember = path.join(standaloneRoot, 'Initial Native Member.uvprojx');
    const replacementMember = path.join(standaloneRoot, 'Replacement Native Member.uvprojx');
    await Promise.all([previousMember, replacementMember].map(file => fs.writeFile(file, original)));
    await fs.writeFile(detachedWorkspace, workspaceXml(detachedWorkspace, previousMember));
    await changeWorkspaceFolders(vscode.workspace.workspaceFolders.length, 0, { uri: vscode.Uri.file(standaloneRoot) });
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(detachedWorkspace));
    const nativeUserFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(detachedWorkspace));
    assert(nativeUserFolder && nativeUserFolder.index > 0);
    await changeWorkspaceFolders(nativeUserFolder.index, 1);
    const hasNativeMember = async (present, absent) => {
        const files = await pickableProjects();
        return files.includes(present) && !files.includes(absent);
    };
    await waitForState(async () => {
        const files = await pickableProjects();
        return !files.includes(previousMember) && !files.includes(replacementMember);
    }, 'removing a native workspace root drops its imported members');
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(detachedWorkspace));
    await waitForState(() => hasNativeMember(previousMember, replacementMember),
        'reimporting a native workspace restores its explicit members');
    await fs.writeFile(detachedWorkspace, workspaceXml(detachedWorkspace, replacementMember));
    await waitForState(() => hasNativeMember(replacementMember, previousMember), 'a native workspace still watches membership changes');
    assert.equal(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(replacementMember))?.uri.fsPath, standaloneRoot);

    const nested = path.join(root, 'Nested Board', 'Board.uvprojx');
    await fs.mkdir(path.dirname(nested));
    await fs.writeFile(nested, original);
    const folderCount = vscode.workspace.workspaceFolders.length;
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(nested));
    assert.equal(vscode.workspace.workspaceFolders.length, folderCount, 'importing within a user root must not add a nested root');
    await vscode.commands.executeCommand('keilUtility.exitProject', nested);
    assert.equal(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(nested))?.uri.fsPath, root,
        'closing a nested project leaves the parent root open');

    const managedParent = path.join(root, '..', 'Grouped Boards');
    const managedChild = path.join(managedParent, 'Child Board');
    await fs.mkdir(managedChild, { recursive: true });
    const parentBoard = { directory: managedParent, file: path.join(managedParent, 'Parent.uvprojx') };
    const childBoard = { directory: managedChild, file: path.join(managedChild, 'Child.uvprojx') };
    await Promise.all([parentBoard, childBoard].map(board => fs.writeFile(board.file, original)));
    await vscode.commands.executeCommand('keilUtility.import', [parentBoard, childBoard].map(board => vscode.Uri.file(board.file)));
    assert.equal(boardFolder(childBoard)?.uri.fsPath, managedParent, 'the imported parent covers a second import');
    await changeWorkspaceFolders(boardFolder(parentBoard).index, 1);
    assert.equal(boardFolder(parentBoard), undefined, 'manually removing the covering root closes it');
    await vscode.commands.executeCommand('keilUtility.discover');
    assert.equal(boardFolder(childBoard), undefined, 'background reconciliation also respects the removal for covered imports');
    await vscode.commands.executeCommand('keilUtility.import', vscode.Uri.file(childBoard.file));
    assert.equal(boardFolder(childBoard)?.uri.fsPath, managedChild, 'explicitly importing a covered project restores just its own root');
    assert.equal(boardFolder(parentBoard), undefined);
    await vscode.commands.executeCommand('keilUtility.useProject', added);

    const batch = await Promise.all(['First', 'Second'].map(async name => {
        const directory = path.join(root, '..', name);
        await fs.mkdir(directory);
        const file = path.join(directory, `${name}.uvprojx`);
        const headers = path.join(directory, 'Inc');
        await fs.mkdir(headers);
        await fs.writeFile(path.join(headers, 'batch.h'),
            `#ifdef ${name.toUpperCase()}_TARGET\nstruct Board { int ${name.toLowerCase()}_member; };\n#endif\n`);
        await fs.writeFile(path.join(directory, 'debug.c'),
            '#include "batch.h"\nint read(struct Board board) { return board.value; }\n');
        const configured = original
            .replaceAll('<TargetArmAds/>', `<TargetArmAds><Cads><VariousControls><Define>${name.toUpperCase()}_TARGET</Define>` +
                `<IncludePath>Inc</IncludePath></VariousControls></Cads></TargetArmAds>`);
        await fs.writeFile(file, configured);
        return vscode.Uri.file(file);
    }));
    await vscode.commands.executeCommand('keilUtility.import', batch);
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, added, 'batch import keeps the current active project');
    for (const uri of batch) {
        assert.equal(vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath, path.dirname(uri.fsPath));
    }
    const firstDirectory = path.dirname(batch[0].fsPath);
    const firstCppFile = path.join(firstDirectory, '.vscode', 'c_cpp_properties.json');
    const readCpp = async file => require('jsonc-parser').parse(await fs.readFile(file, 'utf8')).configurations;
    const firstCpp = managedCpp(await readCpp(firstCppFile));
    assert(firstCpp.defines.includes('FIRST_TARGET'), 'an imported board gets a configuration before activation');
    assert(firstCpp.includePath.includes(path.join(firstDirectory, 'Inc')));
    assert.equal(firstCpp.customConfigurationVariables?.keilUtilityWorkspaceFolder,
        vscode.Uri.file(firstDirectory).toString(), 'each imported profile identifies its own C/C++ client');
    if (cppToolsAvailable) {
        await fs.writeFile(firstCppFile, JSON.stringify({
            configurations: [{ ...firstCpp, ...customRunnerChanges }, localCpp], version: 4
        }));
        const repairDeadline = Date.now() + 6000;
        let repairedCpp;
        do {
            repairedCpp = await readCpp(firstCppFile);
            if (!managedCpp(repairedCpp)) await new Promise(resolve => setTimeout(resolve, 100));
        } while (!managedCpp(repairedCpp) && Date.now() < repairDeadline);
        assert.deepEqual(repairedCpp, [customRunner, localCpp, firstCpp],
            'direct external overwrite restores Keil and protects a local profile with a clean Runner guard');
        await vscode.window.showTextDocument(source);
        for (const [index, member] of ['first_member', 'second_member'].entries()) {
            const boardSource = vscode.Uri.file(path.join(path.dirname(batch[index].fsPath), 'debug.c'));
            await vscode.window.showTextDocument(boardSource);
            const expectedFolder = vscode.workspace.getWorkspaceFolder(boardSource).uri.toString();
            const position = new vscode.Position(1, 'int read(struct Board board) { return board.'.length);
            const deadline = Date.now() + 15000;
            let labels;
            let activeConfig;
            let activeFolder;
            do {
                activeConfig = await vscode.commands.executeCommand('cpptools.activeConfigName');
                activeFolder = await vscode.commands.executeCommand('cpptools.activeConfigCustomVariable',
                    'keilUtilityWorkspaceFolder');
                const completion = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', boardSource, position, '.');
                labels = completion?.items.map(item => typeof item.label === 'string' ? item.label : item.label.label) ?? [];
                if (activeConfig === 'Keil Utilities' && activeFolder === expectedFolder && labels.includes(member)) break;
                await new Promise(resolve => setTimeout(resolve, 250));
            } while (Date.now() < deadline);
            assert.equal(activeConfig, 'Keil Utilities', `C/C++ selects the Keil profile for ${boardSource.fsPath}`);
            assert.equal(activeFolder, expectedFolder,
                `C/C++ selects the profile belonging to ${expectedFolder}, not another workspace client`);
            assert(labels.includes(member), `completion in ${boardSource.fsPath}: ${labels.join(', ')}`);
        }
        console.log('Extension Host: Microsoft C/C++ completes distinct members in two imported, inactive projects.');
    }
    const relativeInclude = path.join(firstDirectory, '..', 'Common Includes');
    await fs.mkdir(relativeInclude);
    const keilEdited = (await fs.readFile(batch[0].fsPath, 'utf8')).replace('<IncludePath>Inc</IncludePath>',
        '<IncludePath>Inc;..\\Common Includes</IncludePath>');
    await fs.writeFile(batch[0].fsPath, keilEdited);
    const refreshDeadline = Date.now() + 5000;
    let includes;
    do {
        includes = managedCpp(await readCpp(firstCppFile)).includePath;
        if (!includes.includes(relativeInclude)) await new Promise(resolve => setTimeout(resolve, 100));
    } while (!includes.includes(relativeInclude) && Date.now() < refreshDeadline);
    assert(includes.includes(relativeInclude), 'an external Keil edit refreshes the relative path of an inactive project');
    await vscode.commands.executeCommand('keilUtility.useProject', batch[1].fsPath);
    const batchCpp = path.join(path.dirname(batch[1].fsPath), '.vscode', 'c_cpp_properties.json');
    const activeCpp = managedCpp(await readCpp(batchCpp));
    assert(activeCpp.defines.includes('SECOND_TARGET'));
    assert(activeCpp.includePath.includes(path.join(path.dirname(batch[1].fsPath), 'Inc')));
    await fs.writeFile(batchCpp, `{"configurations":[{"name":"User config"} /* keep this comment */,${JSON.stringify(activeCpp)}],"version":4}`);
    await vscode.commands.executeCommand('keilUtility.exitProject');
    assert.equal((await vscode.tasks.fetchTasks({ type: 'keil-utility' })).filter(task => task.execution).length, 0);
    const exitedCpp = await fs.readFile(batchCpp, 'utf8');
    const errors = [];
    assert.deepEqual(require('jsonc-parser').parse(exitedCpp, errors).configurations, [{ name: 'User config' }]);
    assert.deepEqual(errors, []);
    assert.match(exitedCpp, /keep this comment/);
    assert((await fs.stat(batch[1].fsPath)).isFile(), 'exiting the project preserves its original files');
    await vscode.commands.executeCommand('keilUtility.discover');
    await vscode.commands.executeCommand('keilUtility.useProject', { revision: -1, path: batch[1].fsPath, contextValue: 'project' });
    assert.equal((await vscode.tasks.fetchTasks({ type: 'keil-utility' })).filter(task => task.execution).length, 0,
        'rescanning and clicking an old row keep the closed project inactive');
    assert.equal(vscode.workspace.getWorkspaceFolder(batch[1]), undefined, 'an old row cannot restore a closed project folder');
    await vscode.commands.executeCommand('keilUtility.restoreProject', batch[1].fsPath);
    assert(vscode.workspace.getWorkspaceFolder(batch[1]), 'restore adds the project directory back to Explorer');
    assert.equal((await vscode.tasks.fetchTasks({ type: 'keil-utility' })).filter(task => task.execution).length, 0,
        'restore does not activate a project');
    const restored = require('jsonc-parser').parse(await fs.readFile(batchCpp, 'utf8')).configurations;
    assert.deepEqual(restored.filter(profile => profile.name === 'User config'), [{ name: 'User config' }]);
    assert(restored.some(profile => profile.defines?.includes('SECOND_TARGET')), 'restore synchronizes the inactive project profile');
    await vscode.commands.executeCommand('keilUtility.useProject', batch[0].fsPath);
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, batch[0].fsPath);
    await vscode.commands.executeCommand('keilUtility.useProject', batch[1].fsPath);
    await vscode.commands.executeCommand('keilUtility.openProject');
    assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, batch[1].fsPath, 'restored projects can be activated explicitly');
    console.log('Extension Host: batch import, exit and restore synchronize Explorer and C/C++ profiles without changing activation.');

    const parent = path.dirname(root);
    const legacy = await Promise.all(['C51', 'C251'].map(async product => {
        const directory = path.join(parent, `${product} Firmware`);
        await fs.mkdir(directory);
        const file = path.join(directory, 'Legacy.uvprojx');
        await fs.writeFile(file, `<Project><Targets><Target><TargetName>${product} target</TargetName><TargetOption>` +
            `<Target${product.slice(1)}><${product}/></Target${product.slice(1)}>` +
            '</TargetOption></Target></Targets></Project>');
        return vscode.Uri.file(file);
    }));
    await vscode.commands.executeCommand('keilUtility.import', legacy);
    const installation = path.join(parent, 'Configured Keil');
    const uv4 = path.join(installation, 'UV4', 'UV4.exe');
    const toolchains = [
        [batch[0], path.join(installation, 'ARM', 'ARMCC', 'include')],
        [legacy[0], path.join(installation, 'C51', 'INC')],
        [legacy[1], path.join(parent, 'External C251', 'INC')]
    ];
    await fs.mkdir(path.dirname(uv4), { recursive: true });
    await fs.writeFile(uv4, '');
    await fs.writeFile(path.join(installation, 'TOOLS.INI'), '[C251]\nPATH="..\\External C251"\n');
    const armcc = path.join(installation, 'ARM', 'ARMCC', 'bin', 'armcc.exe');
    await fs.mkdir(path.dirname(armcc), { recursive: true });
    await fs.writeFile(armcc, '');
    await Promise.all(toolchains.map(([, include]) => fs.mkdir(include, { recursive: true })));
    const installKey = 'keilUtility.installDirectory';
    const readInstallationSetting = () => vscode.workspace.getConfiguration().get(installKey);
    let observedSetting;
    let rows;
    const settingChange = vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration(installKey)) observedSetting = readInstallationSetting();
    });
    try {
        await vscode.workspace.getConfiguration().update(installKey, installation, vscode.ConfigurationTarget.Global);
        rows = toolchains.map(([uri, include]) => ({
            file: path.join(path.dirname(uri.fsPath), '.vscode', 'c_cpp_properties.json'), include
        }));
        const until = Date.now() + 5000;
        let configurations;
        do {
            configurations = await Promise.all(rows.map(async ({ file }) =>
                (await readCpp(file)).find(profile => /^Keil Utilities(?: \(\d+\))?$/.test(profile?.name ?? ''))));
            if (rows.every(({ include }, index) => configurations[index]?.includePath.includes(include))) break;
            await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() < until);
        assert.equal(readInstallationSetting(), installation, 'the user setting contains the selected Keil directory');
        const stale = rows.flatMap(({ file, include }, index) => configurations[index]?.includePath.includes(include) ? []
            : [`${file}: expected ${include}; got ${JSON.stringify(configurations[index]?.includePath)}`]);
        assert.deepEqual(stale, [], `Keil toolchain paths did not update; setting change reported ${JSON.stringify(observedSetting)}`);
        for (const [index, configuration] of configurations.entries()) {
            assert.equal(configuration.intelliSenseMode, index === 0 ? 'clang-arm' : 'gcc-x86',
                'ARM and legacy Keil targets use their product-specific IntelliSense modes');
            assert.equal(configuration.compilerPath, '', 'AC5, C51 and C251 executables are not queried by Microsoft C/C++');
        }
    } finally {
        settingChange.dispose();
    }
    const otherFamilyInstallation = path.join(parent, 'Other Family Keil');
    const otherFamilyInclude = path.join(otherFamilyInstallation, 'ARM', 'ARMCLANG', 'include');
    const otherFamilyUv4 = path.join(otherFamilyInstallation, 'UV4', 'UV4.exe');
    await fs.mkdir(path.dirname(otherFamilyUv4), { recursive: true });
    await fs.mkdir(otherFamilyInclude, { recursive: true });
    await fs.writeFile(otherFamilyUv4, '');
    await fs.writeFile(path.join(otherFamilyInclude, 'stdint.h'), '#pragma once\n');
    await vscode.workspace.getConfiguration().update(installKey, otherFamilyInstallation, vscode.ConfigurationTarget.Global);
    let armProfile;
    const familyDeadline = Date.now() + 5000;
    do {
        armProfile = (await readCpp(rows[0].file)).find(profile => /^Keil Utilities(?: \(\d+\))?$/.test(profile?.name ?? ''));
        if (armProfile?.includePath.includes(rows[0].include)) await new Promise(resolve => setTimeout(resolve, 100));
    } while (armProfile?.includePath.includes(rows[0].include) && Date.now() < familyDeadline);
    assert(armProfile, 'the managed ARM profile remains available when its matching headers are absent');
    assert(!armProfile.includePath.includes(rows[0].include), 'the profile no longer uses the previous installation headers');
    assert(!armProfile.includePath.includes(otherFamilyInclude),
        'an AC5 target must not fall back to ARMCLANG headers when its matching headers are absent');
    console.log('Extension Host: changing the Keil installation refreshes ARM, C51 and C251 project JSON.');
    await verifyImportPreview(root);
    if (checkAc5) await verifyAc5StandaloneHeader(root, ac5Installation);
}

module.exports = { run };
