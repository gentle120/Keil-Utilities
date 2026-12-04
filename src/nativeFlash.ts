import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { constants, createReadStream, createWriteStream, readdirSync } from 'fs';
import { access, mkdtemp, open, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'path';
import { addAbortSignal, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { FlashProfile } from './flashProbes';
import { BoundedOutputLines, BoundedText, terminateProcessTree } from './processControl';

export type NativeFlashIssue = 'backend' | 'probe' | 'target' | 'transport' | 'speed' | 'adapter'
    | 'interfaceConfig' | 'targetConfig' | 'configFiles' | 'executable' | 'image' | 'imageChanged' | 'configChanged';

const issueMessages: Record<NativeFlashIssue, string> = {
    backend: 'Select OpenOCD or SEGGER J-Link for native programming.',
    probe: 'Enter the exact probe serial. J-Link requires a decimal serial from 1 to 4294967295.',
    target: 'Enter a valid SEGGER device name, such as STM32F407VG.',
    transport: 'Select SWD or JTAG.',
    speed: 'Adapter speed must be an integer from 1 to 100000 kHz.',
    adapter: 'Select CMSIS-DAP, ST-Link or J-Link.',
    interfaceConfig: 'Select an OpenOCD interface .cfg file, not a Tcl command.',
    targetConfig: 'Select an OpenOCD target/board .cfg file.',
    configFiles: 'Additional OpenOCD configuration must be a list of .cfg files, not commands.',
    executable: 'Select an existing native executable using an absolute path, or leave the tool setting empty to search PATH.',
    image: 'Native programming requires an ARM AXF, ELF or OUT executable with loadable data.',
    imageChanged: 'Firmware changed after confirmation. Confirm the current image again.',
    configChanged: 'An OpenOCD configuration file changed after confirmation. Confirm it again.'
};

export class NativeFlashError extends Error {
    constructor(readonly issue: NativeFlashIssue, detail?: string, cause?: unknown) {
        super(detail ? `${issueMessages[issue]} ${detail}` : issueMessages[issue],
            cause === undefined ? undefined : { cause });
        this.name = 'NativeFlashError';
    }
}

export function isNativeFlashImage(image?: string): image is string {
    return !!image && ['.axf', '.elf', '.out'].includes(extname(image).toLowerCase());
}

function validConfig(value: unknown): value is string {
    return typeof value === 'string' && value === value.trim() && value.length <= 4096
        && !value.startsWith('-') && !/[\u0000-\u001f\u007f"'`;${}\[\]]/.test(value) && /\.cfg$/i.test(value);
}

function validSerial(value: unknown, jlink: boolean): value is string {
    if (typeof value !== 'string' || value !== value.trim()) return false;
    return jlink ? /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 0xffffffff
        : /^[A-Za-z0-9][A-Za-z0-9_.: -]{0,127}$/.test(value);
}

export function nativeFlashConfigurationIssue(profile: FlashProfile): NativeFlashIssue | undefined {
    if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return 'backend';
    if (!validSerial(profile.probe, profile.backend === 'jlink' || profile.adapter === 'jlink')) return 'probe';
    if (profile.transport !== undefined && profile.transport !== 'swd' && profile.transport !== 'jtag') return 'transport';
    if (profile.speed !== undefined && (!Number.isInteger(profile.speed) || profile.speed < 1 || profile.speed > 100000)) return 'speed';
    if (profile.target !== undefined && (typeof profile.target !== 'string' || profile.target !== profile.target.trim()
        || (profile.target !== '' && !/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(profile.target)))) return 'target';
    if (profile.backend === 'jlink') return profile.target ? undefined : 'target';
    if (profile.adapter !== undefined && !['cmsis-dap', 'stlink', 'jlink'].includes(profile.adapter)) return 'adapter';
    if (profile.interfaceConfig !== undefined && profile.interfaceConfig !== '' && !validConfig(profile.interfaceConfig)) return 'interfaceConfig';
    if (profile.targetConfig !== undefined && profile.targetConfig !== '' && !validConfig(profile.targetConfig)) return 'targetConfig';
    if (profile.configFiles !== undefined && (!Array.isArray(profile.configFiles) || profile.configFiles.length > 32
        || profile.configFiles.some(value => !validConfig(value)))) return 'configFiles';
    if (!profile.targetConfig && !profile.configFiles?.length) return 'targetConfig';
}

export function openOcdConfigFiles(profile: FlashProfile): string[] {
    const adapter = profile.adapter ?? 'cmsis-dap';
    const interfaceFile = profile.interfaceConfig || `interface/${adapter === 'stlink' ? 'stlink' : adapter}.cfg`;
    return [...new Set([interfaceFile, ...(profile.targetConfig ? [profile.targetConfig] : []), ...(profile.configFiles ?? [])])];
}

export function openOcdTransport(profile: FlashProfile): string {
    const transport = profile.transport ?? 'swd';
    if (profile.adapter !== 'stlink') return transport;
    return /(?:^|[\\/])stlink-dap\.cfg$/i.test(profile.interfaceConfig ?? '')
        ? `dapdirect_${transport}` : `hla_${transport}`;
}

// Tcl double quotes still substitute variables and commands; escape those independently of shell quoting.
export function quoteOpenOcdWord(value: string): string {
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new NativeFlashError('configFiles');
    return `"${value.replace(/[\\$"[\]]/g, character => `\\${character}`)}"`;
}

export function openOcdAdapterCommands(profile: FlashProfile): string[] {
    const issue = nativeFlashConfigurationIssue(profile);
    if (issue) throw new NativeFlashError(issue);
    const transport = profile.transport ?? 'swd';
    const selection = profile.adapter === 'stlink'
        ? `if {[adapter name] eq "st-link"} {transport select dapdirect_${transport}}`
            + ` elseif {[adapter name] eq "hla"} {transport select hla_${transport}}`
            + ' else {error {The selected interface does not define an ST-Link adapter.}}'
        : `transport select ${transport}`;
    return [`adapter serial ${quoteOpenOcdWord(profile.probe!)}`,
        selection, `adapter speed ${profile.speed ?? 4000}`];
}

export async function resolveNativeFlashExecutable(backend: 'openocd' | 'jlink', configured = '',
    environment: NodeJS.ProcessEnv = process.env): Promise<string> {
    const value = configured.trim();
    const usable = async (file: string) => {
        if (/\.(?:bat|cmd|ps1|sh)$/i.test(file)) return false;
        try {
            if (!(await stat(file)).isFile()) return false;
            await access(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
            return true;
        } catch { return false; }
    };
    if (value) {
        if (!isAbsolute(value) || !await usable(value)) throw new NativeFlashError('executable', value);
        return value;
    }
    const commands = backend === 'openocd' ? ['openocd'] : process.platform === 'win32' ? ['JLink'] : ['JLinkExe', 'JLink'];
    for (const directory of (environment.PATH ?? environment.Path ?? '').split(delimiter).filter(Boolean)) {
        for (const command of commands) {
            const candidate = resolve(directory, `${command}${process.platform === 'win32' ? '.exe' : ''}`);
            if (await usable(candidate)) return candidate;
        }
    }
    if (process.platform === 'win32') {
        const folders = (root: string | undefined, pattern: RegExp) => {
            if (!root) return [];
            try {
                return readdirSync(root, { withFileTypes: true })
                    .filter(entry => entry.isDirectory() && pattern.test(entry.name))
                    .map(entry => join(root, entry.name));
            } catch { return []; }
        };
        const programFiles = environment.ProgramFiles ?? 'C:\\Program Files';
        const programFilesX86 = environment['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
        const candidates = backend === 'openocd'
            ? [
                ...folders(programFiles, /^OpenOCD/i), ...folders(programFilesX86, /^OpenOCD/i),
                ...folders(environment.LOCALAPPDATA, /^OpenOCD/i), ...folders('C:\\', /^OpenOCD/i),
                join('C:\\msys64', 'mingw64'), join('C:\\msys64', 'mingw32')
            ]
            : [
                ...folders(join(programFiles, 'SEGGER'), /^JLink/i),
                ...folders(join(programFilesX86, 'SEGGER'), /^JLink/i)
            ];
        for (const directory of candidates) {
            const candidate = backend === 'openocd' ? join(directory, 'bin', 'openocd.exe') : join(directory, 'JLink.exe');
            if (await usable(candidate)) return candidate;
        }
    }
    throw new NativeFlashError('executable', `${backend === 'openocd' ? 'OpenOCD' : 'J-Link'} was not found on PATH or in its default installation folder.`);
}

export type NativeFlashInterruption = 'aborted' | 'timeout';

export class NativeFlashExecutionError extends Error {
    constructor(readonly reason: NativeFlashInterruption, readonly code: number | null,
        readonly stdout: string, readonly stderr: string, readonly signal: NodeJS.Signals | null,
        tool: string, timeoutMs: number, cause?: unknown) {
        super(reason === 'aborted' ? `${tool} was cancelled.` : `${tool} timed out after ${timeoutMs} ms.`,
            cause === undefined ? undefined : { cause });
        this.name = reason === 'aborted' ? 'AbortError' : 'TimeoutError';
    }
}

export function runNativeFlashTool(tool: string, executable: string, args: string[], cwd: string, signal?: AbortSignal,
    onOutput?: (line: string) => void, timeoutMs = 120000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolveResult, reject) => {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            reject(new RangeError('Native flash timeout must be a positive finite number.'));
            return;
        }
        if (signal?.aborted) {
            reject(new NativeFlashExecutionError('aborted', null, '', '', null, tool, timeoutMs, signal.reason));
            return;
        }
        const child = spawn(executable, args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
        const stdout = new BoundedText(1024 * 1024, 64 * 1024);
        const stderr = new BoundedText(16000);
        const lines: BoundedOutputLines[] = [];
        let interruption: NativeFlashInterruption | undefined;
        let stopping: Promise<void> | undefined;
        let processError: Error | undefined;
        let completed = false;
        const stop = (reason: NativeFlashInterruption) => {
            if (completed || interruption) return;
            interruption = reason;
            stopping ??= terminateProcessTree(child);
        };
        const abort = () => stop('aborted');
        const timeout = setTimeout(() => stop('timeout'), timeoutMs);
        const cleanup = () => {
            completed = true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abort);
        };
        for (const [stream, buffer] of [[child.stdout, stdout], [child.stderr, stderr]] as const) {
            stream!.setEncoding('utf8');
            const output = onOutput ? new BoundedOutputLines(onOutput) : undefined;
            if (output) lines.push(output);
            stream!.on('data', (chunk: string) => {
                buffer.append(chunk);
                try { output?.write(chunk); }
                catch (error) {
                    processError ??= error instanceof Error ? error : new Error(String(error));
                    stop('aborted');
                }
            });
        }
        signal?.addEventListener('abort', abort, { once: true });
        child.once('error', error => {
            if (!child.pid) {
                cleanup();
                reject(error);
            } else {
                processError = error;
                stopping ??= terminateProcessTree(child);
            }
        });
        child.once('close', async (code, exitSignal) => {
            cleanup();
            await stopping;
            try { for (const output of lines) output.flush(); }
            catch (error) { processError ??= error instanceof Error ? error : new Error(String(error)); }
            if (interruption) reject(new NativeFlashExecutionError(interruption, code, stdout.toString(),
                stderr.toString(), exitSignal, tool, timeoutMs, signal?.reason));
            else if (processError) reject(processError);
            else if (code === null) reject(new Error(`${tool} exited on signal ${exitSignal}`));
            else resolveResult({ code, stdout: stdout.toString(), stderr: stderr.toString() });
        });
        if (signal?.aborted) abort();
    });
}

interface ConfigReference { requested: string; value: string; digest?: string; }

async function digestFile(file: string, signal?: AbortSignal): Promise<string> {
    abortIfNeeded(signal);
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    if (signal) addAbortSignal(signal, stream);
    for await (const bytes of stream) hash.update(bytes);
    return hash.digest('hex');
}

async function configReference(value: string, cwd: string, scriptDirectories: string[],
    signal?: AbortSignal): Promise<ConfigReference> {
    const candidates = isAbsolute(value) ? [value] : [resolve(cwd, value), ...scriptDirectories.map(directory => resolve(directory, value))];
    for (const candidate of candidates) {
        abortIfNeeded(signal);
        const info = await stat(candidate).catch(() => undefined);
        if (info?.isFile()) return { requested: value, value: candidate, digest: await digestFile(candidate, signal) };
    }
    if (isAbsolute(value) || value.startsWith('.')) throw new NativeFlashError('configFiles', value);
    // Built-in names are resolved by OpenOCD, whose compiled search path need not be next to its executable.
    return { requested: value, value };
}

async function assertArmElf(file: string, signal?: AbortSignal): Promise<void> {
    const input = await open(file, 'r');
    try {
        const header = Buffer.alloc(52);
        if ((await input.read(header, 0, header.length, 0)).bytesRead !== header.length
            || !header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
            || header[4] !== 1 || header[5] !== 1 || header.readUInt16LE(16) !== 2
            || header.readUInt16LE(18) !== 40) throw new NativeFlashError('image');
        const count = header.readUInt16LE(44);
        const size = header.readUInt16LE(42);
        const offset = header.readUInt32LE(28);
        const length = (await input.stat()).size;
        if (!count || size < 32 || offset + count * size > length) throw new NativeFlashError('image');
        const program = Buffer.alloc(32);
        let loadable = false;
        for (let index = 0; index < count; index++) {
            abortIfNeeded(signal);
            await input.read(program, 0, program.length, offset + index * size);
            if (program.readUInt32LE(0) !== 1 || !program.readUInt32LE(16)) continue;
            if (program.readUInt32LE(4) + program.readUInt32LE(16) > length) throw new NativeFlashError('image');
            loadable = true;
        }
        if (!loadable) throw new NativeFlashError('image');
    } finally { await input.close(); }
}

function abortIfNeeded(signal?: AbortSignal): void {
    if (signal?.aborted) throw new NativeFlashExecutionError('aborted', null, '', '', null, 'Native flash', 120000, signal.reason);
}

export interface NativeFlashTools { openocdPath?: string; jlinkPath?: string; }
export interface PreparedNativeFlash {
    readonly connection: string;
    run(log: (line: string) => void): Promise<{ code: number; stdout: string; stderr: string }>;
}

export async function prepareNativeFlash(profile: FlashProfile, image: { path: string; digest: string }, cwd: string,
    tools: NativeFlashTools = {}, signal?: AbortSignal): Promise<Readonly<PreparedNativeFlash>> {
    const issue = nativeFlashConfigurationIssue(profile);
    if (issue) throw new NativeFlashError(issue);
    if (!isNativeFlashImage(image.path) || typeof image.digest !== 'string'
        || image.digest.length !== 64 || !/^[a-f\d]{64}$/i.test(image.digest)) throw new NativeFlashError('image');
    abortIfNeeded(signal);
    const selected = Object.freeze({ ...profile, configFiles: profile.configFiles ? [...profile.configFiles] : undefined });
    const backend = selected.backend as 'openocd' | 'jlink';
    const executable = await resolveNativeFlashExecutable(backend, backend === 'openocd' ? tools.openocdPath : tools.jlinkPath);
    const approved = Object.freeze({ path: resolve(cwd, image.path), digest: image.digest.toLowerCase() });
    const scriptDirectories = backend === 'openocd' ? [...new Set([
        ...(process.env.OPENOCD_SCRIPTS ? [process.env.OPENOCD_SCRIPTS] : []),
        resolve(dirname(executable), '../share/openocd/scripts'), resolve(dirname(executable), '../scripts')
    ])].filter(directory => isAbsolute(directory)) : [];
    const configs = backend === 'openocd' ? await Promise.all(openOcdConfigFiles(selected)
        .map(value => configReference(value, cwd, scriptDirectories, signal))) : [];
    const tool = backend === 'openocd' ? 'OpenOCD' : 'J-Link';
    const connection = `${tool} · ${selected.target || selected.targetConfig || selected.configFiles?.join(', ')}`
        + ` · ${selected.adapter || (backend === 'jlink' ? 'J-Link' : 'CMSIS-DAP')} (${selected.probe})`
        + ` · ${(selected.transport ?? 'swd').toUpperCase()} · ${selected.speed ?? 4000} kHz`;
    let started = false;
    return Object.freeze({
        connection,
        run: async (log: (line: string) => void) => {
            if (started) throw new Error('A confirmed native programming operation can only run once.');
            started = true;
            abortIfNeeded(signal);
            const temporary = await mkdtemp(join(tmpdir(), 'keil-utility-flash-'));
            try {
                const firmware = join(temporary, 'firmware.elf');
                const hash = createHash('sha256');
                try {
                    await pipeline(createReadStream(approved.path), new Transform({
                        transform(chunk: Buffer, _encoding, callback) { hash.update(chunk); callback(null, chunk); }
                    }), createWriteStream(firmware, { flags: 'wx', mode: 0o600 }), { signal });
                } catch (error) {
                    abortIfNeeded(signal);
                    throw new NativeFlashError('imageChanged', undefined, error);
                }
                if (hash.digest('hex') !== approved.digest) throw new NativeFlashError('imageChanged');
                await assertArmElf(firmware, signal);
                let args: string[];
                if (backend === 'openocd') {
                    args = ['-s', cwd, ...scriptDirectories.flatMap(directory => ['-s', directory]),
                        '-c', 'gdb_port disabled; tcl_port disabled; telnet_port disabled',
                        '-f', configs[0].value,
                        ...openOcdAdapterCommands(selected).flatMap(command => ['-c', command]),
                        ...configs.slice(1).flatMap(config => ['-f', config.value]),
                        '-c', `adapter serial ${quoteOpenOcdWord(selected.probe!)}; adapter speed ${selected.speed ?? 4000}`,
                        '-c', `program ${quoteOpenOcdWord(firmware)} verify reset exit`];
                } else {
                    if (/[\u0000-\u001f\u007f"]/.test(firmware)) throw new NativeFlashError('image');
                    const commander = join(temporary, 'flash.jlink');
                    await writeFile(commander, `r\nh\nloadfile "${firmware.replace(/\\/g, '/')}"\nr\ng\nexit\n`,
                        { encoding: 'utf8', flag: 'wx', mode: 0o600 });
                    args = ['-USB', selected.probe!, '-Device', selected.target!, '-If', (selected.transport ?? 'swd').toUpperCase(),
                        '-Speed', String(selected.speed ?? 4000), '-ExitOnError', '1', '-AutoConnect', '1', '-NoGui', '1',
                        ...(selected.transport === 'jtag' ? ['-JTAGConf', '-1,-1'] : []), '-CommandFile', commander];
                }
                // Recheck the original immediately before spawn; only the staged, approved bytes are ever programmed.
                const currentDigest = await digestFile(approved.path, signal).catch(error => {
                    abortIfNeeded(signal);
                    throw new NativeFlashError('imageChanged', undefined, error);
                });
                if (currentDigest !== approved.digest) throw new NativeFlashError('imageChanged');
                for (const config of configs) {
                    const current = await configReference(config.requested, cwd, scriptDirectories, signal).catch(error => {
                        abortIfNeeded(signal);
                        throw new NativeFlashError('configChanged', undefined, error);
                    });
                    if (current.value !== config.value || current.digest !== config.digest) throw new NativeFlashError('configChanged');
                }
                abortIfNeeded(signal);
                return await runNativeFlashTool(tool, executable, args, cwd, signal, log);
            } finally { await rm(temporary, { recursive: true, force: true }); }
        }
    });
}
