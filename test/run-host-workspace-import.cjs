const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { downloadAndUnzipVSCode } = require('@vscode/test-electron');

async function launch(executable, args, env) {
    const childEnv = { ...process.env, ...env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(executable, args, { env: childEnv, stdio: 'inherit', windowsHide: true });
    await new Promise((resolve, reject) => {
        let timedOut = false;
        const timeout = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, 60000);
        child.once('error', error => {
            clearTimeout(timeout);
            reject(error);
        });
        child.once('exit', (code, signal) => {
            clearTimeout(timeout);
            if (timedOut) reject(new Error('The isolated VS Code smoke test did not complete in 60 seconds.'));
            else if (code === 0) resolve();
            else reject(new Error(`Isolated VS Code exited with ${code ?? signal}.`));
        });
    });
}

async function main() {
    const parent = await fs.realpath(os.tmpdir());
    const temporary = await fs.mkdtemp(path.join(parent, 'keil-workspace-import-'));
    const workspace = path.join(temporary, 'Original.code-workspace');
    const write = async (relative, content) => {
        const file = path.join(temporary, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
    };
    try {
        const project = await fs.readFile(path.join(__dirname, 'fixtures', 'TwoTargets.uvprojx'), 'utf8');
        const originals = {
            'Original.code-workspace': JSON.stringify({
                folders: [{ path: 'Unrelated' }, { path: 'Notes' }, { path: 'Discovered' }],
                settings: { 'editor.tabSize': 7 }
            }, null, 2),
            'Unrelated/Auto.uvprojx': project,
            'Unrelated/.vscode/settings.json': '{ "editor.formatOnSave": true }\n',
            'Notes/keep.txt': 'Keep this file.\n',
            'Discovered/Board.uvprojx': project
        };
        for (const [relative, content] of Object.entries(originals)) await write(relative, content);
        await write('Product/Board/MDK-ARM/Imported.uvprojx', project.replace('<TargetArmAds/>', '<Target51/>'));
        await write('Product/Board/MDK-ARM/Imported.uvoptx',
            '<ProjectOpt><Target><TargetName>Release</TargetName><TargetOption><OPTFL>' +
            '<IsCurrentTarget>1</IsCurrentTarget></OPTFL></TargetOption></Target></ProjectOpt>');
        await write('Peer/Peer.uvprojx', project);
        await write('Native Added/New.uvprojx', project);
        await write('Product/Later.uvprojx', project);
        await write('Invalid.uvprojx', '<Project><Targets>');
        await write('Review.uvmpw', '<ProjectWorkspace>' +
            '<project><PathAndName>Product/Board/MDK-ARM/Imported.uvprojx</PathAndName></project>' +
            '<project><PathAndName>Invalid.uvprojx</PathAndName></project></ProjectWorkspace>');
        await write('ExternalMembers.uvmpw', '<ProjectWorkspace>' +
            '<project><PathAndName>Discovered/Board.uvprojx</PathAndName></project>' +
            '<project><PathAndName>Peer/Peer.uvprojx</PathAndName></project></ProjectWorkspace>');
        await write('profile/User/settings.json', JSON.stringify({ 'chat.disableAIFeatures': true }));
        await write('driver/package.json', JSON.stringify({
            publisher: 'keil-utility-tests', name: 'workspace-import-test-driver', version: '0.0.1',
            engines: { vscode: '^1.89.0' }, activationEvents: ['onStartupFinished'], main: './activate.cjs'
        }));
        const host = path.join(__dirname, 'host-workspace-import.cjs');
        await write('driver/activate.cjs', `module.exports = require(${JSON.stringify(host)});\n`);
        // --extensionTestsPath makes VS Code use in-memory storage and exit on the first host reload.
        // Load a temporary dev extension alongside Keil Utilities so the test can span real window reloads.
        const executable = process.env.VSCODE_EXECUTABLE || await downloadAndUnzipVSCode();
        await launch(executable, [workspace, `--extensionDevelopmentPath=${path.resolve(__dirname, '..')}`,
            `--extensionDevelopmentPath=${path.join(temporary, 'driver')}`, '--disable-extensions',
            '--disable-updates', '--disable-telemetry', '--disable-workspace-trust', '--use-inmemory-secretstorage',
            '--skip-welcome', '--skip-release-notes', '--no-proxy-server',
            '--user-data-dir', path.join(temporary, 'profile'), '--extensions-dir', path.join(temporary, 'extensions'),
            '--shared-data-dir', path.join(temporary, 'shared'), '--agents-user-data-dir', path.join(temporary, 'agents'),
            '--agent-plugins-dir', path.join(temporary, 'agent-plugins')
        ], { KEIL_WORKSPACE_IMPORT_FIXTURE: temporary });
        const failure = await fs.readFile(path.join(temporary, 'failure.txt'), 'utf8').catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (failure) throw new Error(failure);
        const phase = JSON.parse(await fs.readFile(path.join(temporary, 'phase.json'), 'utf8'));
        assert.equal(phase.step, 'done', 'the smoke test reached a fresh extension host after each switch');
        for (const [relative, content] of Object.entries(originals)) {
            if (relative === 'Original.code-workspace') continue;
            assert.deepEqual(await fs.readFile(path.join(temporary, relative)), Buffer.from(content),
                `the original workspace file stays intact: ${relative}`);
        }
        console.log('Extension Host: existing projects keep the current workspace and later imports append or replace managed roots.');
    } finally {
        const target = await fs.realpath(temporary);
        assert.equal(path.dirname(target), parent);
        assert(path.basename(target).startsWith('keil-workspace-import-'));
        await fs.rm(target, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
