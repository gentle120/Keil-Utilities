const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

async function main() {
    if (process.platform !== 'win32') {
        console.log('The incremental Build extension host test requires Windows.');
        return;
    }
    const parent = await fs.realpath(os.tmpdir());
    const temporary = await fs.mkdtemp(path.join(parent, 'keil-incremental-build-'));
    const workspace = path.join(temporary, 'Workspace');
    const profile = path.join(temporary, 'profile');
    try {
        await fs.mkdir(workspace);
        await fs.mkdir(path.join(profile, 'User'), { recursive: true });
        await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
            'chat.disableAIFeatures': true,
            'keilUtility.openReportAfterBuild': true
        }));
        await runTests({
            vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
            extensionDevelopmentPath: path.resolve(__dirname, '..'),
            extensionTestsPath: path.join(__dirname, 'host-incremental-build-regression.cjs'),
            launchArgs: [workspace, '--locale=en', '--disable-extensions', '--disable-workspace-trust',
                '--disable-telemetry', '--no-proxy-server', '--user-data-dir', profile,
                '--extensions-dir', path.join(temporary, 'extensions'),
                '--shared-data-dir', path.join(temporary, 'shared'),
                '--agents-user-data-dir', path.join(temporary, 'agents'),
                '--agent-plugins-dir', path.join(temporary, 'agent-plugins')]
        });
    } finally {
        const target = await fs.realpath(temporary);
        assert.equal(path.dirname(target), parent);
        assert(path.basename(target).startsWith('keil-incremental-build-'));
        await fs.rm(target, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
