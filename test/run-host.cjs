const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

async function main() {
    // DSH launches commands with ELECTRON_RUN_AS_NODE=1; VS Code must start as Electron.
    delete process.env.ELECTRON_RUN_AS_NODE;
    const root = path.resolve(__dirname, '..');
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-utility-host-'));
    const profile = path.join(temporary, 'profile');
    try {
        const workspace = path.join(temporary, 'Workspace');
        await fs.mkdir(workspace);
        await fs.mkdir(path.join(temporary, 'Other'));
        await fs.mkdir(path.join(profile, 'User'), { recursive: true });
        await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({ 'chat.disableAIFeatures': true }));
        const multiRoot = path.join(temporary, 'Boards.code-workspace');
        await fs.writeFile(multiRoot, JSON.stringify({ folders: [{ path: 'Workspace' }, { path: 'Other' }] }));
        const extensions = path.join(temporary, 'extensions');
        if (process.env.KEIL_CPPTOOLS_EXTENSION) {
            await fs.cp(process.env.KEIL_CPPTOOLS_EXTENSION, path.join(extensions, 'ms-vscode.cpptools'), { recursive: true });
        }
        await runTests({
            vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
            extensionDevelopmentPath: root,
            extensionTestsPath: path.join(__dirname, 'host-tests.cjs'),
            extensionTestsEnv: process.env.KEIL_TEST_ROOT ? { Keil_Root: process.env.KEIL_TEST_ROOT } : undefined,
            launchArgs: [multiRoot, ...(!process.env.KEIL_CPPTOOLS_EXTENSION ? ['--disable-extensions'] : []),
                '--disable-workspace-trust', '--disable-telemetry', '--no-proxy-server', '--user-data-dir', profile,
                '--extensions-dir', extensions, '--shared-data-dir', path.join(temporary, 'shared'),
                '--agents-user-data-dir', path.join(temporary, 'agents'), '--agent-plugins-dir', path.join(temporary, 'agent-plugins')]
        });
    } catch (error) {
        const logs = await fs.readdir(path.join(profile, 'logs'), { recursive: true, withFileTypes: true }).catch(() => []);
        for (const entry of logs.filter(entry => entry.isFile() && /(?:^|-)Keil Utilities\.log$/i.test(entry.name))) {
            const log = await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8').catch(() => '');
            if (log.trim()) console.error(`Keil Utilities Output:\n${log.trim()}`);
        }
        throw error;
    } finally {
        await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
