import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { resolveEnvironmentPythonPath } from '../environmentDiagnostics';
import { BoundedText, terminateProcessTree } from '../processControl';

export const PY_OCD_VERSION = '0.46.1';

const pythonMinors = [14, 13, 12, 11, 10, 9];
const networkPath = /^[\\/]{2}/;
const readyFile = '.keil-pyocd-verified';
const directoryPrefix = 'venv-';
const windows = process.platform === 'win32';

export async function findPyOcdInstallPythons(configuredPythonPath?: string, workspaceRoots?: readonly string[]): Promise<string[]> {
    const local = process.env.LOCALAPPDATA;
    const programFiles = process.env.ProgramFiles;
    const architectures = process.arch === 'ia32' ? ['32'] : ['64', '32'];
    const knownPaths = windows
        ? pythonMinors.flatMap(minor => [
            ...(local && isLocalAbsolute(local) ? [
                ...architectures.map(arch => join(local, 'Python', `pythoncore-3.${minor}-${arch}`, 'python.exe')),
                join(local, 'Programs', 'Python', `Python3${minor}`, 'python.exe')
            ] : []),
            ...(programFiles && isLocalAbsolute(programFiles) ? [join(programFiles, `Python3${minor}`, 'python.exe')] : [])
        ])
        : ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3'];
    const candidates = [
        ...(configuredPythonPath?.trim() ? [configuredPythonPath] : []), ...knownPaths, windows ? 'python' : 'python3'
    ];
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
        const found = await resolveEnvironmentPythonPath([candidate], workspaceRoots);
        if (!found) continue;
        const key = windows ? found.toLowerCase() : found;
        if (seen.has(key)) continue;
        seen.add(key);
        resolved.push(found);
    }
    return resolved;
}

export async function findPyOcdInstallPython(configuredPythonPath?: string, workspaceRoots?: readonly string[]): Promise<string | undefined> {
    return (await findPyOcdInstallPythons(configuredPythonPath, workspaceRoots))[0];
}

export interface PyOcdInstallRequest {
    storageDirectory: string;
    pythonPath: string;
    workspaceRoots?: readonly string[];
    signal?: AbortSignal;
}

interface InstallProcessOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
}

type InstallProcess = (executable: string, args: string[], options: InstallProcessOptions) =>
    Promise<{ stdout: string; stderr: string }>;

function runInstallProcess(executable: string, args: string[], options: InstallProcessOptions): ReturnType<InstallProcess> {
    const { signal, cwd, env, timeoutMs } = options;
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const child = spawn(executable, args, { cwd, env, windowsHide: true, detached: !windows,
            stdio: ['ignore', 'pipe', 'pipe'] });
        const stdout = new BoundedText(8192);
        const stderr = new BoundedText(8192);
        let processError: Error | undefined;
        let stopping: Promise<void> | undefined;
        let timedOut = false;
        const stop = () => { stopping ??= terminateProcessTree(child, !windows); };
        const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
        signal?.addEventListener('abort', stop, { once: true });
        if (signal?.aborted) stop();
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => stdout.append(chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.append(chunk));
        child.once('error', error => { processError = error; stop(); });
        child.once('close', async (code, exitSignal) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
            await stopping;
            if (signal?.aborted) reject(signal.reason);
            else if (timedOut) reject(new Error('The pyOCD installation process timed out.'));
            else if (processError) reject(processError);
            else if (code !== 0) {
                const detail = (stderr.toString().trim() || stdout.toString().trim()).slice(-700);
                reject(new Error(`Python exited with ${code === null ? exitSignal : `code ${code}`}.${detail ? ` ${detail}` : ''}`));
            } else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
        });
    });
}

function installerEnvironment(): NodeJS.ProcessEnv {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:PIP_|PYTHON)/i.test(name)));
    // With os.devnull pip skips all config files, including system and venv files.
    return { ...env, PIP_CONFIG_FILE: windows ? 'nul' : '/dev/null' };
}

function isLocalAbsolute(path: string): boolean {
    return isAbsolute(path) && !networkPath.test(path) && (!windows || /^[a-z]:[\\/]/i.test(path));
}

function venvPython(directory: string): string {
    return windows ? join(directory, 'Scripts', 'python.exe') : join(directory, 'bin', 'python');
}

async function hasVenv(directory: string): Promise<boolean> {
    const python = venvPython(directory);
    const configuration = join(directory, 'pyvenv.cfg');
    const entries = await Promise.all([directory, dirname(python), python, configuration]
        .map(path => lstat(path).catch(() => undefined)));
    if (!entries[0]?.isDirectory() || !entries[1]?.isDirectory() || !entries[2]?.isFile() ||
        !entries[3]?.isFile() || entries[3].size > 8192) return false;
    return /^include-system-site-packages\s*=\s*false\s*$/im.test(await readFile(configuration, 'utf8').catch(() => ''));
}

async function verifyPyOcd(python: string, directory: string, run: InstallProcess, options: InstallProcessOptions): Promise<void> {
    const { stdout } = await run(python, ['-I', '-m', 'pyocd', '--version'], { ...options, cwd: directory, timeoutMs: 10000 });
    if (stdout.trim() !== PY_OCD_VERSION) throw new Error('The installed pyOCD version check failed.');
}

export async function installPyOcd(request: PyOcdInstallRequest, { run = runInstallProcess }: { run?: InstallProcess } = {}):
Promise<{ pythonPath: string; version: string }> {
    const { signal, storageDirectory, workspaceRoots } = request;
    signal?.throwIfAborted();
    const basePython = isLocalAbsolute(request.pythonPath)
        ? await resolveEnvironmentPythonPath([request.pythonPath], workspaceRoots) : undefined;
    if (!basePython) throw new Error('Select a trusted local Python executable first.');
    if (!isLocalAbsolute(storageDirectory)) throw new Error('A local storage directory is required for managed pyOCD.');
    const options: InstallProcessOptions = { cwd: tmpdir(), env: installerEnvironment(), signal, timeoutMs: 5000 };
    signal?.throwIfAborted();
    const { stdout } = await run(basePython, ['-I', '-S', '-c',
        'import sys, sysconfig; print("Python " + ".".join(map(str, sys.version_info[:3]))); print(sysconfig.get_platform())'], options);
    const [pythonVersion, pythonPlatform] = stdout.trim().split(/\r?\n/);
    const pythonMinor = /^Python 3\.(\d+)\.\d+$/.exec(pythonVersion)?.[1];
    if (!pythonMinor || Number(pythonMinor) < 9) throw new Error('pyOCD requires Python 3.9 or newer.');
    if (windows && /^win-arm/.test(pythonPlatform)) {
        throw new Error('Managed pyOCD requires x64 Python on Windows on Arm.');
    }
    signal?.throwIfAborted();
    await mkdir(storageDirectory, { recursive: true });
    const storageRoot = await realpath(storageDirectory);
    if (!isLocalAbsolute(storageRoot)) throw new Error('A local storage directory is required for managed pyOCD.');
    const versionRoot = join(storageRoot, `pyocd-${PY_OCD_VERSION}`);
    await mkdir(versionRoot, { recursive: true });
    if (!(await lstat(versionRoot)).isDirectory()) throw new Error('The managed pyOCD directory is not a local directory.');

    for (const entry of (await readdir(versionRoot, { withFileTypes: true })).slice(0, 64)) {
        signal?.throwIfAborted();
        if (!entry.isDirectory() || !/^venv-[a-z0-9]{6}$/i.test(entry.name)) continue;
        const directory = join(versionRoot, entry.name);
        if (!(await lstat(join(directory, readyFile)).catch(() => undefined))?.isFile() || !await hasVenv(directory)) continue;
        const pythonPath = venvPython(directory);
        try {
            await verifyPyOcd(pythonPath, directory, run, options);
            signal?.throwIfAborted();
            return { pythonPath, version: PY_OCD_VERSION };
        } catch {
            signal?.throwIfAborted();
        }
    }

    signal?.throwIfAborted();
    // Venv scripts contain absolute paths. Build at the final path and publish only a completion marker.
    const directory = await mkdtemp(join(versionRoot, directoryPrefix));
    const pythonPath = venvPython(directory);
    // Keep TMP/TEMP on the shorter OS temp directory to avoid hitting Windows MAX_PATH inside venvs.
    const localOptions = { ...options, cwd: directory };
    try {
        signal?.throwIfAborted();
        await run(basePython, ['-I', '-S', '-m', 'venv', '--copies', directory], { ...localOptions, timeoutMs: 60000 });
        signal?.throwIfAborted();
        if (!await hasVenv(directory)) throw new Error('Python did not create the managed virtual environment.');
        await run(pythonPath, ['-I', '-m', 'pip', '--isolated', '--require-virtualenv', '--disable-pip-version-check',
            '--no-input', 'install', '--index-url', 'https://pypi.org/simple', '--only-binary=:all:', '--no-cache-dir',
            '--retries', '1', '--timeout', '15', `pyocd==${PY_OCD_VERSION}`], { ...localOptions, timeoutMs: 360000 });
        signal?.throwIfAborted();
        await verifyPyOcd(pythonPath, directory, run, options);
        signal?.throwIfAborted();
        await writeFile(join(directory, readyFile), '', { flag: 'wx' });
        return { pythonPath, version: PY_OCD_VERSION };
    } catch (failure) {
        // Only remove the directory created by this attempt, under the already resolved storage root.
        if (await realpath(directory).catch(() => undefined) === directory) {
            // A locked partial directory has no ready marker and will be ignored by subsequent attempts.
            await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
        }
        throw failure;
    }
}
