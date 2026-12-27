const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');

const { resolveNativeFlashExecutable } = require('../out/src/nativeFlash');

async function installerFixture(t) {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'keil-managed-openocd-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const bytes = Buffer.from('downloaded archive');
    const release = { directory: 'openocd-fixture', url: 'https://github.com/example/archive.zip',
        sha256: createHash('sha256').update(bytes).digest('hex') };
    let extractions = 0;
    const operations = {
        download: async () => bytes,
        async extract(archive, directory) {
            assert.deepEqual(await fs.readFile(archive), bytes);
            extractions++;
            const pack = join(directory, release.directory);
            for (const file of ['bin/openocd.exe', 'openocd/scripts/interface/cmsis-dap.cfg', 'openocd/scripts/target/stm32f1x.cfg']) {
                const path = join(pack, file);
                await fs.mkdir(require('node:path').dirname(path), { recursive: true });
                await fs.writeFile(path, 'fixture');
            }
        },
        async version() {}
    };
    return { root, release, operations, extractions: () => extractions };
}

test('installs the complete managed OpenOCD distribution once and reuses it', async t => {
    const { installManagedOpenOcd } = require('../out/src/features/openOcdInstaller');
    const f = await installerFixture(t);
    const path = await installManagedOpenOcd(f.root, undefined, f.operations, f.release);
    assert.equal(path, join(f.root, f.release.directory, 'bin', 'openocd.exe'));
    await fs.access(join(f.root, f.release.directory, 'openocd', 'scripts', 'interface', 'cmsis-dap.cfg'));
    assert.deepEqual(await fs.readdir(f.root), [f.release.directory]);
    assert.equal(await installManagedOpenOcd(f.root, undefined, f.operations, f.release), path);
    assert.equal(f.extractions(), 1);
});

test('replaces a broken partial OpenOCD install directory and falls back on HTTP 403', async t => {
    const { installManagedOpenOcd } = require('../out/src/features/openOcdInstaller');
    const f = await installerFixture(t);
    const broken = join(f.root, f.release.directory);
    await fs.mkdir(broken, { recursive: true });
    await fs.writeFile(join(broken, 'stale.txt'), 'broken');
    const urls = [];
    const release = { ...f.release, fallbackUrl: 'https://github.com/example/fallback.zip' };
    const path = await installManagedOpenOcd(f.root, undefined, {
        ...f.operations,
        async download(url) {
            urls.push(url);
            if (urls.length === 1) throw new Error('OpenOCD download failed (HTTP 403).');
            return f.operations.download(url);
        }
    }, release);
    assert.deepEqual(urls, [release.url, release.fallbackUrl]);
    assert.equal(path, join(broken, 'bin', 'openocd.exe'));
    await assert.rejects(fs.access(join(broken, 'stale.txt')));
});

test('rejects a bad OpenOCD checksum before extraction and leaves no partial tool', async t => {
    const { installManagedOpenOcd } = require('../out/src/features/openOcdInstaller');
    const f = await installerFixture(t);
    await assert.rejects(installManagedOpenOcd(f.root, undefined, {
        ...f.operations, download: async () => Buffer.from('different content')
    }, f.release), /SHA-256/);
    assert.equal(f.extractions(), 0);
    assert.deepEqual(await fs.readdir(f.root), []);
});

test('cancelling OpenOCD installation before publication leaves no partial tool', async t => {
    const { installManagedOpenOcd } = require('../out/src/features/openOcdInstaller');
    const f = await installerFixture(t);
    const controller = new AbortController();
    await assert.rejects(installManagedOpenOcd(f.root, controller.signal, {
        ...f.operations, version: async () => { controller.abort(); }
    }, f.release), { name: 'AbortError' });
    assert.deepEqual(await fs.readdir(f.root), []);
});
test('finds OpenOCD in its common Windows installation folder', { skip: process.platform !== 'win32' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'keil-openocd-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const executable = join(root, 'OpenOCD-0.12.0', 'bin', 'openocd.exe');
    mkdirSync(join(root, 'OpenOCD-0.12.0', 'bin'), { recursive: true });
    writeFileSync(executable, '');
    return resolveNativeFlashExecutable('openocd', '', {
        ProgramFiles: root,
        'ProgramFiles(x86)': join(root, 'missing-x86'),
        LOCALAPPDATA: join(root, 'missing-local'),
        PATH: ''
    }).then(found => assert.equal(found, executable));
});

test('finds J-Link in its common Windows installation folder', { skip: process.platform !== 'win32' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'keil-jlink-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const executable = join(root, 'SEGGER', 'JLink_V794', 'JLink.exe');
    mkdirSync(join(root, 'SEGGER', 'JLink_V794'), { recursive: true });
    writeFileSync(executable, '');
    return resolveNativeFlashExecutable('jlink', '', {
        ProgramFiles: root,
        'ProgramFiles(x86)': join(root, 'missing-x86'),
        PATH: ''
    }).then(found => assert.equal(found, executable));
});

test('finds a per-user SEGGER J-Link installation without requiring PATH', { skip: process.platform !== 'win32' }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'keil-jlink-user-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, 'User', 'SEGGER', 'JLink_V800');
    const executable = join(folder, 'JLink.exe');
    mkdirSync(folder, { recursive: true });
    writeFileSync(executable, '');
    assert.equal(await resolveNativeFlashExecutable('jlink', '', {
        ProgramFiles: join(root, 'Program Files'), 'ProgramFiles(x86)': join(root, 'Program Files (x86)'),
        USERPROFILE: join(root, 'User'), PATH: ''
    }), executable);
});

async function pyOcdInstallerFixture(t) {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'keil-managed-pyocd-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const pythonName = process.platform === 'win32' ? 'python.exe' : 'python3';
    const pythonPath = join(root, pythonName);
    await fs.writeFile(pythonPath, 'fixture');
    const storageDirectory = join(root, 'storage');
    const calls = [];
    const run = async (executable, args, options) => {
        calls.push({ executable, args, options });
        if (args.includes('venv')) {
            const directory = args.at(-1);
            const bin = join(directory, process.platform === 'win32' ? 'Scripts' : 'bin');
            await fs.mkdir(bin, { recursive: true });
            await fs.writeFile(join(bin, process.platform === 'win32' ? 'python.exe' : 'python'), directory);
            await fs.writeFile(join(directory, 'pyvenv.cfg'), 'include-system-site-packages = false\n');
        }
        return { stdout: args.includes('pyocd') ? '0.46.1\n' : 'Python 3.12.0\nwin-amd64\n', stderr: '' };
    };
    return { root, pythonPath, storageDirectory, calls, run };
}

test('creates pyOCD in an isolated venv and reuses only a verified install without moving it', async t => {
    const { installPyOcd } = require('../out/src/features/pyOcdInstaller');
    const { calls, pythonPath, storageDirectory, run } = await pyOcdInstallerFixture(t);
    const request = { storageDirectory, pythonPath };
    const installed = await installPyOcd(request, { run });
    assert.equal(installed.version, '0.46.1');
    assert.equal(await fs.readFile(installed.pythonPath, 'utf8'), calls[1].args.at(-1));
    assert.deepEqual(calls.slice(0, 4).map(call => [call.executable, call.args.slice(0, 2)]), [
        [pythonPath, ['-I', '-S']], [pythonPath, ['-I', '-S']],
        [installed.pythonPath, ['-I', '-m']], [installed.pythonPath, ['-I', '-m']]
    ]);
    assert.ok(calls[2].args.includes('pyocd==0.46.1'));
    assert.ok(calls[2].args.includes('https://pypi.org/simple'));
    assert.ok(calls[2].args.includes('--require-virtualenv'));
    assert.equal(calls[2].options.env.PIP_CONFIG_FILE, process.platform === 'win32' ? 'nul' : '/dev/null');
    assert.deepEqual(await installPyOcd(request, { run }), installed);
    assert.equal(calls.filter(call => call.args.includes('venv')).length, 1);
});

test('does not keep an unverified pyOCD environment or delete existing installs after cancellation', async t => {
    const { installPyOcd } = require('../out/src/features/pyOcdInstaller');
    const { pythonPath, storageDirectory, run } = await pyOcdInstallerFixture(t);
    await fs.mkdir(storageDirectory);
    await fs.writeFile(join(storageDirectory, 'another-tool'), 'keep');
    const controller = new AbortController();
    let environment;
    await assert.rejects(installPyOcd({ storageDirectory, pythonPath, signal: controller.signal }, {
        async run(executable, args, options) {
            if (args.includes('venv')) environment = args.at(-1);
            if (args.includes('pyocd')) controller.abort();
            return run(executable, args, options);
        }
    }), { name: 'AbortError' });
    assert.ok(environment);
    await assert.rejects(fs.access(environment), { code: 'ENOENT' });
    assert.equal(await fs.readFile(join(storageDirectory, 'another-tool'), 'utf8'), 'keep');
});

test('rejects an unsafe workspace Python before invoking any installer process', async t => {
    const { installPyOcd } = require('../out/src/features/pyOcdInstaller');
    const { root, pythonPath, storageDirectory, calls, run } = await pyOcdInstallerFixture(t);
    await assert.rejects(installPyOcd({ storageDirectory, pythonPath, workspaceRoots: [root] }, { run }),
        /local Python executable/i);
    assert.deepEqual(calls, []);
});

test('finds either official per-user Windows Python layout without launching a PATH alias', {
    skip: process.platform !== 'win32'
}, async t => {
    const { findPyOcdInstallPython } = require('../out/src/features/pyOcdInstaller');
    const { root } = await pyOcdInstallerFixture(t);
    const oldPath = process.env.PATH;
    const oldLocal = process.env.LOCALAPPDATA;
    t.after(() => {
        if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
        if (oldLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal;
    });
    process.env.PATH = '';
    process.env.LOCALAPPDATA = root;
    const knownPython = join(root, 'Programs', 'Python', 'Python312', 'python.exe');
    await fs.mkdir(require('node:path').dirname(knownPython), { recursive: true });
    await fs.writeFile(knownPython, 'a fixture that cannot be launched');
    assert.equal(await findPyOcdInstallPython(join(root, 'missing', 'python.exe')), knownPython);
    const managedPython = join(root, 'Python', 'pythoncore-3.14-64', 'python.exe');
    await fs.mkdir(require('node:path').dirname(managedPython), { recursive: true });
    await fs.writeFile(managedPython, 'a fixture that cannot be launched');
    assert.equal(await findPyOcdInstallPython(), managedPython);
});

test('requires Python 3.9 or later before creating a pyOCD venv', async t => {
    const { installPyOcd } = require('../out/src/features/pyOcdInstaller');
    const { pythonPath, storageDirectory } = await pyOcdInstallerFixture(t);
    await assert.rejects(installPyOcd({ storageDirectory, pythonPath }, {
        async run(executable, args) {
            assert.deepEqual(args.slice(0, 3), ['-I', '-S', '-c']);
            return { stdout: 'Python 3.8.20\nwin-amd64\n', stderr: '' };
        }
    }), /Python 3\.9 or newer/);
    await assert.rejects(fs.access(storageDirectory), { code: 'ENOENT' });
});

test('rejects native Windows ARM64 Python before creating an unusable managed environment', {
    skip: process.platform !== 'win32'
}, async t => {
    const { installPyOcd } = require('../out/src/features/pyOcdInstaller');
    const { pythonPath, storageDirectory } = await pyOcdInstallerFixture(t);
    await assert.rejects(installPyOcd({ storageDirectory, pythonPath }, {
        async run() { return { stdout: 'Python 3.14.0\nwin-arm64\n', stderr: '' }; }
    }), /x64 Python/);
    await assert.rejects(fs.access(storageDirectory), { code: 'ENOENT' });
});

test('a successful process with a different pyOCD version does not publish an install', async t => {
    const { installPyOcd } = require('../out/src/features/pyOcdInstaller');
    const { calls, pythonPath, storageDirectory, run } = await pyOcdInstallerFixture(t);
    await assert.rejects(installPyOcd({ storageDirectory, pythonPath }, {
        async run(executable, args, options) {
            const output = await run(executable, args, options);
            return args.includes('pyocd') ? { ...output, stdout: '0.46.2\n' } : output;
        }
    }), /version check/i);
    await assert.rejects(fs.access(calls[1].args.at(-1)), { code: 'ENOENT' });
});
