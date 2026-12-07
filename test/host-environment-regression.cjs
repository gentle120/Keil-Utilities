const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const installation = require('../out/src/keilInstallation');
const diagnostics = require('../out/src/environmentDiagnostics');
const { WorkbenchViews } = require('../out/src/workbenchViews');

async function waitForState(predicate, description) {
    const deadline = Date.now() + 7000;
    do {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.fail(description);
}

async function verifyEnvironmentDiagnostics(root) {
    if (process.platform !== 'win32') return;
    const configuration = vscode.workspace.getConfiguration('keilUtility');
    const previousInstallation = configuration.inspect('installDirectory')?.globalValue;
    const previousPython = configuration.inspect('pyocdPython')?.globalValue;
    const originalFind = installation.findKeilExecutable;
    const originalDiagnose = diagnostics.diagnoseEnvironment;
    const originalUpdate = WorkbenchViews.prototype.update;
    const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
    const previousTrusted = vscode.workspace.isTrusted;
    const tools = await fs.mkdtemp(path.join(path.dirname(root), 'host-environment-'));
    const checks = [];
    const probes = [];
    let trusted = previousTrusted;
    let workbench;
    let checking;
    let admitted = false;
    const environmentTab = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab =>
        tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('keilUtility.environment'));
    try {
        assert(!trustDescriptor || trustDescriptor.configurable,
            'the Extension Host supports a restored trust override');
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            configurable: true, enumerable: trustDescriptor?.enumerable ?? true, get: () => trusted
        });
        WorkbenchViews.prototype.update = function () {
            workbench = this;
            if (this.state().busy) admitted = true;
            return originalUpdate.call(this);
        };
        installation.findKeilExecutable = async (...args) => {
            const probe = probes.find(entry => entry.directory === args[0]);
            if (!probe) return originalFind(...args);
            probe.started = true;
            await probe.ready;
            const executable = await originalFind(...args);
            probe.completed = true;
            return executable;
        };
        diagnostics.diagnoseEnvironment = async input => {
            checks.push(input);
            return [
                { id: 'uv4', label: 'Keil uVision', status: 'ready', path: input.uv4 },
                { id: 'compiler', label: 'Compiler', status: 'ready', path: input.compiler }
            ];
        };
        trusted = true;
        await vscode.commands.executeCommand('keilUtility.refresh');
        assert.equal(workbench.state().target?.product, 'ARM', 'the host fixture has an active ARM target');

        for (const scenario of ['ready', 'replaced', 'revoked']) {
            const prepared = [];
            for (const name of scenario === 'replaced' ? ['superseded', 'replacement'] : [scenario]) {
                const directory = path.join(tools, name);
                const uv4 = path.join(directory, 'UV4', 'UV4.exe');
                const compilers = [
                    path.join(directory, 'ARM', 'ARMCC', 'bin', 'armcc.exe'),
                    path.join(directory, 'ARM', 'ARMCLANG', 'bin', 'armclang.exe')
                ];
                for (const file of [uv4, ...compilers]) {
                    await fs.mkdir(path.dirname(file), { recursive: true });
                    await fs.writeFile(file, '');
                }
                for (const compiler of compilers) {
                    await fs.mkdir(path.join(path.dirname(compiler), '..', 'include'));
                }
                let release;
                const probe = { directory, uv4, compilers, started: false, completed: false,
                    ready: new Promise(resolve => { release = resolve; }), release: () => release() };
                probes.push(probe);
                prepared.push(probe);
            }
            let selected = prepared[0];
            admitted = false;
            const before = checks.length;
            await configuration.update('installDirectory', selected.directory, vscode.ConfigurationTarget.Global);
            await waitForState(() => selected.started, 'the configuration change starts installation discovery');
            checking = vscode.commands.executeCommand('keilUtility.checkEnvironment');
            await waitForState(() => admitted, 'the environment command passes the central admission guard');
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(checks.length, before, 'diagnostics must not run against the previous installation');
            if (scenario === 'replaced') {
                const superseded = selected;
                selected = prepared[1];
                await configuration.update('installDirectory', selected.directory, vscode.ConfigurationTarget.Global);
                await waitForState(() => selected.started, 'the replacement installation starts its own discovery');
                superseded.release();
                await waitForState(() => superseded.completed, 'the obsolete installation discovery finishes first');
                await new Promise(resolve => setImmediate(resolve));
                assert.equal(checks.length, before,
                    'finishing obsolete discovery must not diagnose the old or intermediate installation');
            }
            if (scenario === 'revoked') trusted = false;
            selected.release();
            const result = await checking;
            checking = undefined;
            if (scenario === 'revoked') {
                assert.equal(result, false, 'trust revoked during discovery rejects the environment check');
                assert.equal(checks.length, before, 'untrusted diagnostics never reach the executable boundary');
            } else {
                assert.equal(checks.length, before + 1);
                const input = checks.at(-1);
                assert.equal(input.uv4, selected.uv4);
                const compiler = workbench.state().target.toolchain === 'AC6' ? selected.compilers[1] : selected.compilers[0];
                assert.equal(input.compiler, compiler, 'diagnostics await C/C++ toolchain synchronization too');
            }
            trusted = true;
        }

        const beforeOpen = checks.length;
        admitted = false;
        await vscode.commands.executeCommand('keilUtility.showEnvironment');
        await waitForState(() => checks.length > beforeOpen, 'opening the Environment tab starts diagnostics');
        assert.equal(checks.length, beforeOpen + 1);
        assert.equal(admitted, false, 'the automatic refresh leaves the foreground operation available');
        assert.deepEqual(checks.at(-1).flashTools.map(({ id, kind }) => [id, kind]), [
            ['flash-openocd-server', 'openocd'], ['flash-jlink-server', 'jlink']
        ], 'diagnostics cover both native flash tools regardless of the selected backend');

        const python = path.join(tools, 'python.exe');
        await configuration.update('pyocdPython', python, vscode.ConfigurationTarget.Global);
        await waitForState(() => checks.at(-1)?.python === python, 'the visible Environment tab checks changed tool settings');
        assert.equal(checks.length, beforeOpen + 2);
        assert.equal(admitted, false);
    } finally {
        const tab = environmentTab();
        if (tab) await vscode.window.tabGroups.close(tab);
        probes.forEach(probe => probe.release());
        if (checking) await checking;
        installation.findKeilExecutable = originalFind;
        diagnostics.diagnoseEnvironment = originalDiagnose;
        WorkbenchViews.prototype.update = originalUpdate;
        if (trustDescriptor) Object.defineProperty(vscode.workspace, 'isTrusted', trustDescriptor);
        else delete vscode.workspace.isTrusted;
        await configuration.update('pyocdPython', previousPython, vscode.ConfigurationTarget.Global);
        await configuration.update('installDirectory', previousInstallation, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('keilUtility.detectInstallation');
        assert.equal(path.dirname(tools), path.resolve(path.dirname(root)));
        await fs.rm(tools, { recursive: true, force: true });
    }
    console.log('Extension Host: environment diagnostics await installation and trust, and refresh on open and tool changes.');
}

module.exports = { verifyEnvironmentDiagnostics };
