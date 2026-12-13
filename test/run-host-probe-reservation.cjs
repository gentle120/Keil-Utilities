const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

async function main() {
    const root = path.resolve(__dirname, '..');
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-probe-reservation-'));
    const workspace = path.join(temporary, 'Workspace');
    const workspaceFile = path.join(temporary, 'Boards.code-workspace');
    const anchor = path.join(temporary, 'Notes');
    const profile = path.join(temporary, 'profile');
    const extensions = path.join(temporary, 'extensions');
    try {
        await Promise.all([fs.mkdir(workspace), fs.mkdir(anchor)]);
        // Keep a separate first root: this suite exits and restores the test project
        // and needs to keep running in the same extension host.
        await fs.writeFile(workspaceFile, JSON.stringify({ folders: [{ path: anchor }, { path: workspace }] }));
        await fs.mkdir(path.join(profile, 'User'), { recursive: true });
        await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({ 'chat.disableAIFeatures': true }));
        // The driver creates the project once it can observe the extension's output channel.
        for (const file of ['debug.c', 'release.c']) {
            await fs.copyFile(path.join(__dirname, 'fixtures', file), path.join(workspace, file));
        }
        await runTests({
            vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
            extensionDevelopmentPath: root,
            extensionTestsPath: path.join(__dirname, 'host-probe-reservation-regression.cjs'),
            launchArgs: [workspaceFile, '--disable-extensions', '--disable-workspace-trust', '--disable-telemetry',
                '--no-proxy-server', '--user-data-dir', profile, '--extensions-dir', extensions,
                '--shared-data-dir', path.join(temporary, 'shared'), '--agents-user-data-dir', path.join(temporary, 'agents'),
                '--agent-plugins-dir', path.join(temporary, 'agent-plugins')]
        });
    } finally {
        await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
