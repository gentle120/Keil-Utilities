const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const projectFiles = require('../out/src/projectFiles');
const uv4 = require('../out/src/uv4');
const commands = require('../out/src/projectCommands');
const debuggerModule = require('../out/src/cortexDebug');
const { FlashPanel } = require('../out/src/flashPanel');

async function waitForState(predicate, description) {
    const deadline = Date.now() + 7000;
    do {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.fail(description);
}

async function verifyPostCleanRefresh(project) {
    for (const scenario of [
        { action: 'clean', nativeAction: 'clean', label: 'Clean', result: true },
        { action: 'debug', nativeAction: 'build', label: 'Debug build recovery', result: false }
    ]) {
        await verifyMetadataRefresh(project, scenario);
    }
    console.log('Extension Host: Clean and Debug build recovery await metadata refresh and reject stale revisions.');
}

async function verifyMetadataRefresh(project, scenario) {
    const options = projectFiles.projectOptionsPath(project);
    const originalProject = await fs.readFile(project);
    const originalOptions = await fs.readFile(options);
    const originalRead = projectFiles.readProjectSnapshot;
    const originalRun = uv4.runUv4;
    const originalConfirm = commands.confirmOperation;
    const originalStartDebug = debuggerModule.startTargetDebug;
    const originalUpdate = FlashPanel.prototype.update;
    const comment = Buffer.from(`\n<!-- Host ${scenario.action} metadata refresh -->\n`);
    const attempts = [];
    let view;
    let operations;
    let dispatch;
    let armed = false;
    let refreshStarted = false;
    let refreshReleased = false;
    let prematurelyAvailable = false;
    let operationCompleted = false;
    let operation;
    let mutateNativeOptions = true;
    let releaseRefresh;
    const refreshReady = new Promise(resolve => { releaseRefresh = resolve; });
    try {
        FlashPanel.prototype.update = function () {
            view = this;
            operations = this.readState();
            dispatch = this.receive;
            if (armed && !refreshReleased && (operations.idle || operations.build.enabled
                || operations.flash.canProgram || operations.flash.canBuildAndProgram)) {
                prematurelyAvailable = true;
            }
            return originalUpdate.call(this);
        };
        projectFiles.readProjectSnapshot = async (file, ...args) => {
            if (armed && path.resolve(file) === path.resolve(project)) {
                refreshStarted = true;
                await refreshReady;
            }
            return originalRead(file, ...args);
        };
        commands.confirmOperation = async () => true;
        if (scenario.action === 'debug') debuggerModule.startTargetDebug = async () => 'build';
        uv4.runUv4 = async (_exe, action, file, target, _signal, beforeSpawn) => {
            assert.equal(file, project);
            assert.equal(target, 'Target 1');
            await beforeSpawn();
            assert.equal(action, mutateNativeOptions ? scenario.nativeAction : 'build');
            attempts.push(action);
            if (mutateNativeOptions) {
                await fs.appendFile(options, comment);
                mutateNativeOptions = false;
                armed = true;
            }
            return { code: 0, signal: null, output: action === 'clean' ? 'Clean completed.'
                : '"host.release" - 0 Error(s), 0 Warning(s).' };
        };
        await vscode.commands.executeCommand('keilUtility.refresh');
        await vscode.commands.executeCommand('keilUtility.buildFlash');
        await waitForState(() => operations?.idle && operations.build.enabled && operations.flash.canProgram,
            'the native fixture exposes ready Build and Flash actions');
        assert.equal(operations.project.path, project);

        operation = Promise.resolve(vscode.commands.executeCommand(`keilUtility.${scenario.action}`))
            .finally(() => { operationCompleted = true; });
        await waitForState(() => refreshStarted || operationCompleted,
            `${scenario.label} either starts its final metadata refresh or completes`);
        assert.equal(refreshStarted, true, `${scenario.label} refreshes metadata before completing`);
        assert.equal(operationCompleted, false, `${scenario.label} waits for its metadata refresh before returning`);
        assert.deepEqual(attempts, [scenario.nativeAction]);
        assert.deepEqual(await fs.readFile(project), originalProject,
            `${scenario.label} changes no project definition bytes`);
        assert.deepEqual(await fs.readFile(options), Buffer.concat([originalOptions, comment]),
            'the native metadata change is confined to the options file');
        operations = view.readState();
        assert.equal(prematurelyAvailable, false, 'no available operation state is published before refresh completes');
        assert.equal(operations.idle, false, 'refreshing metadata keeps the workbench busy');
        assert.equal(operations.build.enabled, false, 'Build stays disabled during metadata refresh');
        assert.equal(operations.flash.canProgram, false, 'Flash stays disabled during metadata refresh');
        assert.equal(operations.flash.canBuildAndProgram, false, 'Build and Program stays disabled during metadata refresh');
        const staleRevision = operations.revision;

        refreshReleased = true;
        releaseRefresh();
        assert.equal(await operation, scenario.result);
        await waitForState(() => operations.idle && operations.build.enabled && operations.flash.canProgram,
            'the refreshed native project returns to ready');
        const currentRevision = operations.revision;
        assert.notEqual(currentRevision, staleRevision);
        assert.equal(await dispatch({ action: 'build', revision: currentRevision }), true,
            'an immediate Build uses the refreshed options snapshot');
        assert.deepEqual(attempts, [scenario.nativeAction, 'build']);
        assert.equal(operations.build.kind, 'success');
        assert.equal(await dispatch({ action: 'build', revision: staleRevision }), false,
            'an older view revision cannot start another Build');
        assert.deepEqual(attempts, [scenario.nativeAction, 'build'], 'the stale request never reaches native execution');
    } finally {
        armed = false;
        refreshReleased = true;
        releaseRefresh();
        await operation?.catch(() => undefined);
        projectFiles.readProjectSnapshot = originalRead;
        uv4.runUv4 = originalRun;
        commands.confirmOperation = originalConfirm;
        debuggerModule.startTargetDebug = originalStartDebug;
        FlashPanel.prototype.update = originalUpdate;
        await fs.writeFile(options, originalOptions);
        await vscode.commands.executeCommand('keilUtility.refresh');
    }
}

module.exports = { verifyPostCleanRefresh };
