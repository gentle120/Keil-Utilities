const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { downloadAndUnzipVSCode } = require('@vscode/test-electron');

async function check(executable, root, scenario, project) {
    const at = relative => path.join(root, relative);
    const write = async (relative, content) => {
        await fs.mkdir(path.dirname(at(relative)), { recursive: true });
        await fs.writeFile(at(relative), content);
    };
    const settings = { 'editor.tabSize': 7 };
    const folders = scenario === 'last-root' ? ['stm32l496'] : ['stm32l496', 'car'];
    const workspace = 'Projects.code-workspace';
    const nativeMembers = 'External Membership.uvmpw';
    const nativeXml = '<ProjectWorkspace><project><PathAndName>stm32l496/MDK-ARM/Board.uvprojx</PathAndName></project>' +
        '<project><PathAndName>car/Car.uvprojx</PathAndName></project></ProjectWorkspace>';
    await Promise.all([
        write(workspace, JSON.stringify({ folders: folders.map(folder => ({ path: folder })), settings })),
        write('stm32l496/MDK-ARM/Board.uvprojx', project),
        ...(folders.includes('car') ? [write('car/Car.uvprojx', project), write(nativeMembers, nativeXml)] : []),
        write('profile/User/settings.json', JSON.stringify({ 'chat.disableAIFeatures': true })),
        write('driver/package.json', JSON.stringify({
            publisher: 'keil-utility-local', name: 'workspace-sync-test-driver', version: '0.0.1',
            engines: { vscode: '^1.89.0' }, activationEvents: ['onStartupFinished'], main: './activate.cjs'
        })),
        write('driver/activate.cjs', `module.exports = require(${JSON.stringify(path.join(__dirname, 'host-workspace-sync-restart.cjs'))});\n`)
    ]);
    const env = { ...process.env, KEIL_WORKSPACE_SYNC_ROOT: root, KEIL_WORKSPACE_SYNC_SCENARIO: scenario };
    delete env.ELECTRON_RUN_AS_NODE;
    // The driver is a dev extension so state persists across real host restarts.
    const child = spawn(executable, [at(workspace), `--extensionDevelopmentPath=${path.resolve(__dirname, '..')}`,
        `--extensionDevelopmentPath=${at('driver')}`, '--disable-extensions', '--disable-updates',
        '--disable-telemetry', '--disable-workspace-trust', '--use-inmemory-secretstorage',
        '--skip-welcome', '--skip-release-notes', '--no-proxy-server',
        ...['--user-data-dir', 'profile', '--extensions-dir', 'extensions', '--shared-data-dir', 'shared',
            '--agents-user-data-dir', 'agents', '--agent-plugins-dir', 'agent-plugins'].map((value, index) =>
            index % 2 ? at(value) : value)], { env, stdio: 'inherit', windowsHide: true });
    await new Promise((resolve, reject) => {
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill(); }, 45000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', (code, signal) => {
            clearTimeout(timer);
            if (timedOut) reject(new Error(`${scenario}: VS Code did not finish within 45 seconds.`));
            else if (code !== 0) reject(new Error(`${scenario}: VS Code exited with ${code ?? signal}.`));
            else resolve();
        });
    });
    const failure = await fs.readFile(at('failure.txt'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (failure) throw new Error(`${scenario}:\n${failure}`);
    assert.equal(JSON.parse(await fs.readFile(at('phase.json'), 'utf8')).step, 'done');
    const { parse } = require('jsonc-parser');
    assert.deepEqual(parse(await fs.readFile(at(workspace), 'utf8')).settings, settings);
    assert.deepEqual(await fs.readFile(at('stm32l496/MDK-ARM/Board.uvprojx')), project);
    if (folders.includes('car')) assert.equal(await fs.readFile(at(nativeMembers), 'utf8'), nativeXml);
    console.log(`Extension Host: ${scenario} passed.`);
}

async function main() {
    const parent = await fs.realpath(os.tmpdir());
    const temp = await fs.mkdtemp(path.join(parent, 'keil-workspace-sync-'));
    try {
        const executable = process.env.VSCODE_EXECUTABLE || await downloadAndUnzipVSCode();
        const project = await fs.readFile(path.join(__dirname, 'fixtures', 'TwoTargets.uvprojx'));
        const failures = [];
        for (const scenario of ['last-root', 'first-root']) {
            await check(executable, path.join(temp, scenario), scenario, project).catch(error => failures.push(error));
        }
        if (failures.length) throw new AggregateError(failures, 'Workspace synchronization regressions');
    } finally {
        const resolved = await fs.realpath(temp);
        assert.equal(path.dirname(resolved), parent);
        assert(path.basename(resolved).startsWith('keil-workspace-sync-'));
        await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
