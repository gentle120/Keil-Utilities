const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

async function main() {
    const root = path.resolve(__dirname, '..');
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-probe-reservation-'));
    const workspace = path.join(temporary, 'Workspace');
    const profile = path.join(temporary, 'profile');
    const extensions = path.join(temporary, 'extensions');
    try {
        await fs.mkdir(workspace);
        for (const file of ['TwoTargets.uvprojx', 'debug.c', 'release.c']) {
            await fs.copyFile(path.join(__dirname, 'fixtures', file), path.join(workspace, file));
        }
        await runTests({
            vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
            extensionDevelopmentPath: root,
            extensionTestsPath: path.join(__dirname, 'host-probe-reservation-regression.cjs'),
            launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust',
                '--no-proxy-server', '--user-data-dir', profile, '--extensions-dir', extensions]
        });
    } finally {
        await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
