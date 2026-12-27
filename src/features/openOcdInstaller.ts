import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const directory = 'xpack-openocd-0.12.0-7';
export const openOcdRelease = {
    directory,
    url: 'https://api.github.com/repos/xpack-dev-tools/openocd-xpack/releases/assets/300674338',
    fallbackUrl: 'https://github.com/xpack-dev-tools/openocd-xpack/releases/download/v0.12.0-7/xpack-openocd-0.12.0-7-win32-x64.zip',
    sha256: '6bfd3c97135aafef8affc9af1acf34fd0e2b9ca26044506f6abd7f95b7630052'
};

interface Release { directory: string; url: string; fallbackUrl?: string; sha256: string; }
interface InstallerOperations {
    download(url: string, signal?: AbortSignal): Promise<Buffer>;
    extract(file: string, root: string, signal?: AbortSignal): Promise<void>;
    version(executable: string, root: string, signal?: AbortSignal): Promise<void>;
}

const run = promisify(execFile);
const maxArchive = 16 * 1024 * 1024;
const releaseHosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

async function downloadArchive(address: string, signal?: AbortSignal): Promise<Buffer> {
    const deadline = AbortSignal.timeout(90_000);
    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.aborted ? signal.reason : deadline.reason);
    deadline.addEventListener('abort', cancel, { once: true });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const fetch = async (url: URL, redirects: number): Promise<Buffer> => {
        if (url.protocol !== 'https:' || !releaseHosts.has(url.host) || url.username || url.password) {
            throw new Error('Unexpected OpenOCD release download address.');
        }
        const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
            get(url, { signal: controller.signal, headers: {
                'User-Agent': 'Keil-Utility', Accept: 'application/octet-stream'
            } }, resolve).on('error', reject);
        });
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location && redirects > 0) {
            response.destroy();
            return fetch(new URL(response.headers.location, url), redirects - 1);
        }
        if (status !== 200 || Number(response.headers['content-length']) > maxArchive) {
            response.destroy();
            throw new Error(`OpenOCD download failed (HTTP ${status}).`);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
            const bytes = Buffer.from(chunk);
            size += bytes.length;
            if (size > maxArchive) throw new Error('OpenOCD archive exceeds the download limit.');
            chunks.push(bytes);
        }
        return Buffer.concat(chunks, size);
    };
    try {
        return await fetch(new URL(address), 4);
    } finally {
        signal?.removeEventListener('abort', cancel);
        deadline.removeEventListener('abort', cancel);
    }
}

const defaultOperations: InstallerOperations = {
    download: downloadArchive,
    async extract(file, root, signal) {
        const windows = process.env.SystemRoot;
        if (process.platform !== 'win32' || !windows || !isAbsolute(windows)) throw new Error('Windows tar is unavailable.');
        await run(join(windows, 'System32', 'tar.exe'), ['-xf', file, '-C', root],
            { cwd: root, windowsHide: true, timeout: 30_000, signal });
    },
    async version(executable, root, signal) {
        const { stdout, stderr } = await run(executable, ['--version'],
            { cwd: root, windowsHide: true, timeout: 5000, signal });
        if (!/\bOpen On-Chip Debugger\b/i.test(`${stdout}\n${stderr}`)) throw new Error('OpenOCD version check failed.');
    }
};

async function installedExecutable(root: string): Promise<string | undefined> {
    if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return;
    const executable = join(root, 'bin', 'openocd.exe');
    for (const file of [executable, join(root, 'openocd', 'scripts', 'interface', 'cmsis-dap.cfg'),
        join(root, 'openocd', 'scripts', 'target', 'stm32f1x.cfg')]) {
        if (!(await lstat(file).catch(() => undefined))?.isFile()) return;
    }
    return executable;
}

export function canInstallManagedOpenOcd(): boolean {
    return process.platform === 'win32' && process.arch === 'x64';
}

export async function installManagedOpenOcd(root: string, signal?: AbortSignal, operations = defaultOperations,
    release: Release = openOcdRelease): Promise<string> {
    signal?.throwIfAborted();
    const installed = join(root, release.directory);
    const ready = await installedExecutable(installed);
    if (ready) return ready;
    await mkdir(root, { recursive: true });
    const staging = await mkdtemp(join(root, '.openocd-'));
    try {
        let data: Buffer;
        try {
            data = await operations.download(release.url, signal);
        } catch (error) {
            if (signal?.aborted || !release.fallbackUrl || !/\bHTTP (?:403|429)\b/i.test(error instanceof Error ? error.message : String(error))) {
                throw error;
            }
            data = await operations.download(release.fallbackUrl, signal);
        }
        signal?.throwIfAborted();
        if (createHash('sha256').update(data).digest('hex') !== release.sha256) {
            throw new Error('OpenOCD archive SHA-256 verification failed.');
        }
        const archive = join(staging, 'openocd.zip');
        await writeFile(archive, data, { flag: 'wx', signal });
        const unpacked = join(staging, release.directory);
        await operations.extract(archive, staging, signal);
        const executable = await installedExecutable(unpacked);
        if (!executable) throw new Error('OpenOCD archive is missing required files.');
        signal?.throwIfAborted();
        await operations.version(executable, unpacked, signal);
        signal?.throwIfAborted();
        let backup: string | undefined;
        if (await lstat(installed).catch(() => undefined) && !await installedExecutable(installed)) {
            backup = join(staging, 'previous-broken-install');
            await rename(installed, backup).catch(() => { backup = undefined; });
        }
        for (let attempt = 0; ; attempt++) {
            try {
                await rename(unpacked, installed);
                return join(installed, 'bin', 'openocd.exe');
            } catch (error) {
                const concurrent = await installedExecutable(installed);
                if (concurrent) return concurrent;
                const code = (error as NodeJS.ErrnoException).code;
                if (attempt === 7 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
                    if (backup && !await lstat(installed).catch(() => undefined)) {
                        await rename(backup, installed).catch(() => undefined);
                    }
                    throw error;
                }
                await delay(125 * (attempt + 1), undefined, { signal });
            }
        }
    } finally {
        await rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
}
