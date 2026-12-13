const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { downloadAndUnzipVSCode, runTests } = require('@vscode/test-electron');
const manifest = require('../package.json');

const root = path.resolve(__dirname, '..');
const usage = 'Usage: node test/run-installed-vsix.cjs <keil-utility.vsix> [cpptools.vsix or cpptools installation directory]';

async function resolveExecutable() {
    if (process.env.VSCODE_EXECUTABLE) return fs.realpath(process.env.VSCODE_EXECUTABLE);
    const cachePath = path.join(root, '.vscode-test');
    const entries = await fs.readdir(cachePath, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const archive = new RegExp(`^vscode-win32-${process.arch}-archive-(\\d+\\.\\d+\\.\\d+)$`);
    const cached = entries.filter(entry => entry.isDirectory() && archive.test(entry.name))
        .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
    const version = process.env.VSCODE_VERSION ?? cached[0]?.name.match(archive)[1] ?? 'stable';
    return downloadAndUnzipVSCode({ version, cachePath });
}

async function resolveWindowsCli(executable) {
    const directory = path.dirname(executable);
    // VS Code 1.89 uses resources/app directly; recent Windows archives
    // place it under a directory named after the build commit.
    const subdirs = await fs.readdir(directory, { withFileTypes: true });
    for (const folder of [directory, ...subdirs.filter(entry => /^[\da-f]{10,40}$/i.test(entry.name) && entry.isDirectory())
        .map(entry => path.join(directory, entry.name))]) {
        const file = path.join(folder, 'resources', 'app', 'out', 'cli.js');
        if (await fs.stat(file).then(stat => stat.isFile(), () => false)) return file;
    }
    throw new Error(`Could not locate the Windows VS Code CLI next to ${executable}`);
}

async function main() {
    const [vsixArg, cppArg, ...extra] = process.argv.slice(2);
    assert(vsixArg && extra.length === 0 && /\.vsix$/i.test(vsixArg), usage);
    assert.equal(process.platform, 'win32', 'The Keil Utilities installed smoke requires Windows');
    const vsix = await fs.realpath(vsixArg);
    assert((await fs.stat(vsix)).isFile(), `${vsix} is not a VSIX file`);
    const cppTools = cppArg && await fs.realpath(cppArg);
    const executable = await resolveExecutable();
    const cli = await resolveWindowsCli(executable);
    // A parent VS Code terminal or Electron process may export these.
    for (const key of ['ELECTRON_RUN_AS_NODE', 'VSCODE_DEV', 'VSCODE_IPC_HOOK_CLI', 'VSCODE_PORTABLE']) {
        delete process.env[key];
    }
    const tempParent = await fs.realpath(os.tmpdir());
    const temporary = await fs.mkdtemp(path.join(tempParent, 'keil-vsix-smoke-'));
    const extensions = path.join(temporary, 'extensions');
    const profile = path.join(temporary, 'user-data');
    const isolated = [`--extensions-dir=${extensions}`, `--user-data-dir=${profile}`];
    function code(...args) {
        const result = spawnSync(executable, [cli, ...isolated, ...args], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 120_000
        });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, `VS Code CLI ${args[0]} failed:\n${result.stdout}\n${result.stderr}`);
        return result.stdout.trim();
    }

    try {
        await fs.mkdir(extensions);
        const id = `${manifest.publisher}.${manifest.name}`;
        const expectedExtensions = [`${id}@${manifest.version}`];
        if (cppTools) {
            if ((await fs.stat(cppTools)).isDirectory()) {
                const { publisher, name, version } = JSON.parse(await fs.readFile(path.join(cppTools, 'package.json'), 'utf8'));
                assert.equal(`${publisher}.${name}`, 'ms-vscode.cpptools');
                // Populate the directory before the CLI creates the default profile's extension index.
                await fs.cp(cppTools, path.join(extensions, `ms-vscode.cpptools-${version}`), { recursive: true });
                expectedExtensions.push(`ms-vscode.cpptools@${version}`);
            } else {
                assert(/\.vsix$/i.test(cppTools), 'The C/C++ argument must be a VSIX or an installed extension directory');
                console.log(code('--install-extension', cppTools));
                const cppVersion = /^ms-vscode\.cpptools@[\w.-]+$/im.exec(code('--list-extensions', '--show-versions'))?.[0];
                assert(cppVersion, 'the optional VSIX did not install Microsoft C/C++');
                expectedExtensions.push(cppVersion);
            }
        }
        console.log(code('--install-extension', vsix));
        const extensionList = code('--list-extensions', '--show-versions').toLowerCase().split(/\r?\n/).sort();
        assert.deepEqual(extensionList, expectedExtensions.map(extension => extension.toLowerCase()).sort(),
            'the clean profile must contain just the expected extensions');

        const workspace = path.join(temporary, 'Smoke.code-workspace');
        const seed = path.join(temporary, 'Existing');
        const imported = path.join(temporary, 'Imported Project');
        const harness = path.join(temporary, 'smoke-driver');
        const hostTest = path.join(harness, 'host-installed-vsix.cjs');
        await Promise.all([seed, imported, harness].map(folder => fs.mkdir(folder)));
        await Promise.all([
            fs.writeFile(workspace, JSON.stringify({ folders: [{ path: seed }] })),
            fs.writeFile(path.join(harness, 'package.json'), JSON.stringify({
                name: 'keil-vsix-smoke-driver', publisher: 'local-test', version: '0.0.0',
                engines: manifest.engines, main: './host-installed-vsix.cjs'
            })),
            fs.copyFile(path.join(__dirname, 'host-installed-vsix.cjs'), hostTest),
            ...[seed, imported].flatMap(folder => ['TwoTargets.uvprojx', 'debug.c', 'release.c'].map(file =>
                fs.copyFile(path.join(__dirname, 'fixtures', file), path.join(folder, file))))
        ]);
        const userSettings = path.join(profile, 'User');
        await fs.mkdir(userSettings, { recursive: true });
        await fs.writeFile(path.join(userSettings, 'settings.json'), JSON.stringify({
            'chat.disableAIFeatures': true,
            'extensions.autoCheckUpdates': false,
            'extensions.autoUpdate': false
        }));
        await runTests({
            vscodeExecutablePath: executable,
            extensionDevelopmentPath: harness,
            extensionTestsPath: hostTest,
            launchArgs: [...isolated, '--disable-telemetry', '--locale=en', workspace],
            extensionTestsEnv: {
                KEIL_SMOKE_EXTENSIONS: extensions,
                KEIL_SMOKE_PROJECT: path.join(imported, 'TwoTargets.uvprojx'),
                KEIL_SMOKE_WITH_CPPTOOLS: cppTools ? '1' : '0',
                KEIL_SMOKE_MANIFEST: JSON.stringify({
                    name: manifest.name, publisher: manifest.publisher, version: manifest.version,
                    engine: manifest.engines.vscode, main: manifest.main
                })
            }
        });
    } catch (error) {
        console.error(`Smoke logs and isolated profile: ${temporary}`);
        throw error;
    }
    const cleanup = await fs.realpath(temporary);
    assert.equal(cleanup, temporary);
    assert.equal(path.dirname(cleanup), tempParent);
    await fs.rm(cleanup, { recursive: true, force: true, maxRetries: 5 });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
