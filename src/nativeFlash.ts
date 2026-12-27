import { execFile, spawn } from 'child_process';
import { createHash } from 'crypto';
import { constants, createReadStream, createWriteStream, readdirSync } from 'fs';
import { access, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'path';
import { addAbortSignal, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { FlashProfile } from './flashProbes';
import { BoundedOutputLines, BoundedText, terminateProcessTree } from './processControl';

export type NativeFlashIssue = 'backend' | 'probe' | 'target' | 'transport' | 'speed' | 'adapter'
    | 'interfaceConfig' | 'targetConfig' | 'configFiles' | 'installationScripts' | 'executable' | 'image'
    | 'imageChanged' | 'configChanged';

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
    installationScripts: 'Could not find the required configuration scripts in the selected OpenOCD installation.',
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

type OpenOcdInterface = Pick<FlashProfile, 'adapter' | 'interfaceConfig'>;

export function openOcdTargetCompatible(config: string, connection: OpenOcdInterface): boolean {
    if (!/(?:^|[\\/])rp2040\.cfg$/i.test(config) || connection.adapter !== 'stlink') return true;
    const file = connection.interfaceConfig ?? 'stlink.cfg';
    return !/(?:^|[\\/])stlink(?:-hla|-v[12](?:-1)?)?\.cfg$/i.test(file);
}

export function suggestOpenOcdTargetConfig(device?: string, connection: OpenOcdInterface = {}): string | undefined {
    const name = device?.trim().toUpperCase();
    if (!name) return;
    // STM32F10x XL-density parts need a separate dual-bank configuration.
    if (/^STM32F10[012357][A-Z][468BCDE][A-Z0-9]{0,4}$/.test(name)) return 'target/stm32f1x.cfg';
    const stm32 = /^STM32(F0|F2|F3|F4|F7|G0|G4|L4)\d{2}[A-Z0-9]{2,7}$/.exec(name);
    if (stm32) return `target/stm32${stm32[1].toLowerCase()}x.cfg`;
    if (/^NRF528(?:05|10|11|20|32|33|40)(?:_XX[A-Z]{2})?$/.test(name)) return 'target/nrf52.cfg';
    if (name === 'RP2040' && openOcdTargetCompatible('target/rp2040.cfg', connection)) return 'target/rp2040.cfg';
}

export type OpenOcdFlashFailure = 'configuration' | 'probe' | 'target' | 'verify' | 'program';

const flashCompleteMarker = 'KEIL_UTILITY_FLASH_COMPLETE';
const logMetadata = String.raw`(?:\d+\s+\d+\s+\S+:\d+\s+\w+\(\):\s*)?`;
const openOcdLogPrefix = new RegExp(String.raw`^(?:error|warn|info|user|debug)\s*:\s*${logMetadata}`, 'i');
const openOcdErrorPrefix = new RegExp(String.raw`^error\s*:\s*${logMetadata}`, 'i');

export function openOcdFlashCompleted(stdout: string): boolean {
    return stdout.split(/\r?\n/).includes(flashCompleteMarker);
}

const openOcdFailurePatterns: readonly (readonly [OpenOcdFlashFailure, RegExp])[] = [
    ['configuration', /^(?:(?:can't|cannot|could not|unable to) (?:find|open) .+\.(?:cfg|tcl)\b|the selected interface does not define an ST-Link adapter\b)/i],
    ['configuration', /^(?:invalid (?:command name|subcommand)\b|unknown command\b|wrong # args\b|missing close-(?:brace|bracket|quote)\b|extra characters after close-(?:brace|quote)\b|can't read .+: no such variable\b)/i],
    ['probe', /^(?:unable to find a matching (?:CMSIS-DAP|ST-LINK|J-Link|debug adapter)\b|no (?:ST-LINK|J-Link|CMSIS-DAP)(?: device)? (?:detected|found)\b|no device found\b|ST-LINK open failed\b)/i],
    ['probe', /^(?:no device matches the serial string\b|open failed\b|CMSIS[-_]DAP:?\s+(?:command|transfer count) mismatch\b)/i],
    ['probe', /^(?:(?:can't|cannot|could not|unable to|failed to) open (?:the )?(?:USB device|device|probe|adapter|CMSIS-DAP|ST-LINK|J-Link)\b|libusb_\w+\(\) failed\b|(?:stlink|jlink)_open\(\))/i],
    ['probe', /^(?:could not claim interface\b|error (?:reading|writing) data:\s|CMSIS[-_]DAP command\b.+\bfailed\b)/i],
    ['target', /^(?:(?:can't|cannot|could not|unable to|failed to) (?:connect to|examine|halt|reset) (?:the )?target\b|\*\* Unable to reset target \*\*$)/i],
    ['target', /^(?:init mode failed\b|error connecting DP\b|JTAG scan chain interrogation failed\b|(?:target [\w.-]+ )?examination failed\b|unexpected idcode\b)/i],
    ['verify', /^(?:\*\* Verify Failed \*\*$|verify failed\b|verification failed\b|checksum mismatch\b)/i],
    ['program', /^(?:\*\* Programming Failed \*\*$|error writing to flash\b|failed (?:to write|writing to) flash\b|failed erasing sectors\b|no flash bank found for address\b)/i]
];

export function classifyOpenOcdFlashFailure(stdout: string, stderr: string): OpenOcdFlashFailure | undefined {
    const rawLines = `${stdout}\n${stderr}`.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const normalize = (line: string) => line
        .replace(openOcdLogPrefix, '')
        .replace(/^.+?\.(?:cfg|tcl):\d+:\s*/i, '')
        .replace(openOcdLogPrefix, '')
        .replace(/^\[[^\]]+\]\s*/, '');
    const errorLines = rawLines.filter(line => openOcdErrorPrefix.test(line)
        || /^.+?\.(?:cfg|tcl):\d+:\s*error\s*:/i.test(line)
        || /^\*\*\s*(?:Programming|Verify|OpenOCD init|Unable to reset)[^*]*\*\*/i.test(line));
    const match = (lines: string[]) => {
        const messages = lines.map(normalize);
        return openOcdFailurePatterns.find(([, pattern]) => messages.some(message => pattern.test(message)))?.[0];
    };
    return match(errorLines) ?? match(rawLines);
}

export function isOpenOcdConfigFile(value: unknown): value is string {
    return typeof value === 'string' && value === value.trim() && value.length <= 4096
        && !value.startsWith('-') && !/[\u0000-\u001f\u007f"'`;${}[\]]/.test(value) && /\.cfg$/i.test(value);
}

export function isOpenOcdBuiltinConfigFile(value: unknown): value is string {
    return isOpenOcdConfigFile(value) && !value.includes(':')
        && value.split(/[\\/]/).every(part => part && part !== '.' && part !== '..');
}

export function isNativeProbeSerial(value: unknown, adapter?: FlashProfile['adapter']): value is string {
    if (typeof value !== 'string' || value !== value.trim()) return false;
    return adapter === 'jlink' ? /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 0xffffffff
        : /^[A-Za-z0-9][A-Za-z0-9_.: -]{0,127}$/.test(value);
}

export function nativeFlashConfigurationIssue(profile: FlashProfile): NativeFlashIssue | undefined {
    if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return 'backend';
    // ST-Link clones and some single-probe setups expose no stable serial. OpenOCD's
    // ST-Link driver can select the only connected probe when no serial is given.
    const automaticStlink = profile.backend === 'openocd' && profile.adapter === 'stlink' && !profile.probe;
    if (!automaticStlink && !isNativeProbeSerial(profile.probe, profile.backend === 'jlink' ? 'jlink' : profile.adapter)) return 'probe';
    if (profile.transport !== undefined && profile.transport !== 'swd' && profile.transport !== 'jtag') return 'transport';
    if (profile.speed !== undefined && (!Number.isInteger(profile.speed) || profile.speed < 1 || profile.speed > 100000)) return 'speed';
    if (profile.target !== undefined && (typeof profile.target !== 'string' || profile.target !== profile.target.trim()
        || (profile.target !== '' && !/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(profile.target)))) return 'target';
    if (profile.backend === 'jlink') return profile.target ? undefined : 'target';
    if (profile.adapter !== undefined && !['cmsis-dap', 'stlink', 'jlink'].includes(profile.adapter)) return 'adapter';
    if (profile.interfaceConfig !== undefined && profile.interfaceConfig !== '' && !isOpenOcdConfigFile(profile.interfaceConfig)) return 'interfaceConfig';
    if (profile.targetConfig !== undefined && profile.targetConfig !== '' && !isOpenOcdConfigFile(profile.targetConfig)) return 'targetConfig';
    if (profile.targetConfigSource === 'installation' && !isOpenOcdBuiltinConfigFile(profile.targetConfig)) return 'targetConfig';
    if (profile.configFiles !== undefined && (!Array.isArray(profile.configFiles) || profile.configFiles.length > 32
        || profile.configFiles.some(value => !isOpenOcdConfigFile(value)))) return 'configFiles';
    if ([profile.targetConfig, ...profile.configFiles ?? []].some(config => config && !openOcdTargetCompatible(config, profile))) {
        return 'interfaceConfig';
    }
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

export function openOcdTransportSelection(adapter?: FlashProfile['adapter'], transport = 'swd'): string {
    return adapter === 'stlink'
        ? `if {[adapter name] eq "st-link"} {set ku_legacy_transport dapdirect_${transport}}`
            + ` elseif {[adapter name] eq "hla"} {set ku_legacy_transport hla_${transport}}`
            + ' else {error {The selected interface does not define an ST-Link adapter.}}; '
            + 'if {[lsearch -exact [capture {transport list}] $ku_legacy_transport] >= 0}'
            + ` {transport select $ku_legacy_transport} else {transport select ${transport}}`
        : `transport select ${transport}`;
}

export function shouldRetryOpenOcdWithHid(stdout: string, stderr: string, code: number): boolean {
    if (code === 0) return false;
    const combined = `${stdout}\n${stderr}`;
    if (/\*\*\s*(?:Programming|Verify)\s+Started\s*\*\*/i.test(combined)) return false;
    if (!/Using CMSIS-DAPv2 interface\b/i.test(combined)) return false;
    const interfaceFailure = /\bwrong class\b|\bcould not claim interface\b|\berror (?:reading|writing) data:/i.test(combined);
    const initFailure = /\bCMSIS[-_]DAP command CMD_INFO failed\b|\*\*\s*OpenOCD init failed\s*\*\*/i.test(combined);
    return interfaceFailure && initFailure;
}

export function openOcdAdapterCommands(profile: FlashProfile): string[] {
    const issue = nativeFlashConfigurationIssue(profile);
    if (issue) throw new NativeFlashError(issue);
    return [...(profile.probe ? [`adapter serial ${quoteOpenOcdWord(profile.probe)}`] : []),
        openOcdTransportSelection(profile.adapter, profile.transport), `adapter speed ${profile.speed ?? 1000}`];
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
                ...folders(join(programFilesX86, 'SEGGER'), /^JLink/i),
                ...folders(environment.USERPROFILE && join(environment.USERPROFILE, 'SEGGER'), /^JLink/i)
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

export async function createAsciiTempDirectory(prefix: string): Promise<string> {
    const base = tmpdir();
    if (process.platform !== 'win32' || /^[\x00-\x7f]*$/.test(base)) {
        return mkdtemp(join(base, prefix));
    }
    if (!/[\u0000-\u001f"&|<>^%]/.test(base)) {
        const short = await new Promise<string | undefined>(resolveShort => {
            execFile(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
                ['/d', '/c', 'for %I in ("%KU_TMP%") do @echo %~sI'],
                { windowsHide: true, timeout: 3000, env: { ...process.env, KU_TMP: base } },
                (error, stdout) => {
                    const value = !error ? stdout.trim() : '';
                    resolveShort(value && /^[\x00-\x7f]+$/.test(value) && !value.includes('"') ? value : undefined);
                });
        });
        if (short) return mkdtemp(join(short, prefix));
    }
    return mkdtemp(join(base, prefix));
}

export function runNativeFlashTool(tool: string, executable: string, args: string[], cwd: string, signal?: AbortSignal,
    onOutput?: (line: string) => void, timeoutMs = 120000,
    env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolveResult, reject) => {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            reject(new RangeError('Native flash timeout must be a positive finite number.'));
            return;
        }
        if (signal?.aborted) {
            reject(new NativeFlashExecutionError('aborted', null, '', '', null, tool, timeoutMs, signal.reason));
            return;
        }
        const detached = process.platform !== 'win32';
        const child = spawn(executable, args, { cwd, env, windowsHide: true, detached, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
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
            stopping ??= terminateProcessTree(child, detached);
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
                stopping ??= terminateProcessTree(child, detached);
            }
        });
        child.once('close', async (code, exitSignal) => {
            cleanup();
            await stopping;
            try { for (const output of lines) output.flush(); }
            catch (error) { processError ??= error instanceof Error ? error : new Error(String(error)); }
            if (processError) reject(processError);
            else if (interruption) reject(new NativeFlashExecutionError(interruption, code, stdout.toString(),
                stderr.toString(), exitSignal, tool, timeoutMs, signal?.reason));
            else if (code === null) reject(new Error(`${tool} exited on signal ${exitSignal}`));
            else resolveResult({ code, stdout: stdout.toString(), stderr: stderr.toString() });
        });
        if (signal?.aborted) abort();
    });
}

interface ConfigReference { value: string; digest?: string; }

async function digestFile(file: string, signal?: AbortSignal): Promise<string> {
    abortIfNeeded(signal);
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    if (signal) addAbortSignal(signal, stream);
    for await (const bytes of stream) hash.update(bytes);
    return hash.digest('hex');
}

async function existingConfigReference(candidates: string[], signal?: AbortSignal): Promise<ConfigReference | undefined> {
    for (const candidate of candidates) {
        abortIfNeeded(signal);
        const info = await stat(candidate).catch(() => undefined);
        if (info?.isFile()) return { value: candidate, digest: await digestFile(candidate, signal) };
    }
}

async function configReference(value: string, cwd: string, scriptDirectories: string[],
    signal?: AbortSignal): Promise<ConfigReference> {
    const candidates = isAbsolute(value) ? [value] : [resolve(cwd, value), ...scriptDirectories.map(directory => resolve(directory, value))];
    const config = await existingConfigReference(candidates, signal);
    if (config) return config;
    if (isAbsolute(value) || value.startsWith('.')) throw new NativeFlashError('configFiles', value);
    // Built-in names are resolved by OpenOCD, whose compiled search path need not be next to its executable.
    return { value };
}

async function openOcdScriptDirectories(executable: string, installedPreset: boolean): Promise<string[]> {
    const bin = dirname(await realpath(executable).catch(() => executable));
    const installed = [
        resolve(bin, '../share/openocd/scripts'), resolve(bin, '../scripts'), resolve(bin, '../openocd/scripts'),
        resolve(bin, 'scripts')
    ];
    const override = installedPreset ? undefined : process.env.OPENOCD_SCRIPTS;
    const extra = override && isAbsolute(override) ? [override] : [];
    return [...new Set([...extra, ...installed])];
}

async function resolveOpenOcdConfigs(profile: FlashProfile, cwd: string, scriptDirectories: string[],
    signal?: AbortSignal): Promise<{ files: ConfigReference[]; directories: string[] }> {
    const names = openOcdConfigFiles(profile);
    if (profile.targetConfigSource === 'installation') {
        const stockNames = profile.interfaceConfig ? [profile.targetConfig!] : [names[0], profile.targetConfig!];
        for (const directory of scriptDirectories) {
            const stock = await Promise.all(stockNames.map(name =>
                existingConfigReference([resolve(directory, name.replaceAll('\\', '/'))], signal)));
            if (stock.some(config => !config)) continue;
            const custom = names.some(name => !stockNames.includes(name));
            return {
                files: await Promise.all(names.map(name => stock[stockNames.indexOf(name)]
                    ?? configReference(name, cwd, [directory], signal))),
                directories: custom ? [...new Set([directory, resolve(cwd)])] : [directory]
            };
        }
        throw new NativeFlashError('installationScripts', stockNames.join(', '));
    }
    return { files: await Promise.all(names.map(name => configReference(name, cwd, scriptDirectories, signal))),
        directories: [...new Set([resolve(cwd), ...scriptDirectories])] };
}

export interface ArmElfSegment { offset: number; size: number; address: number; }

export async function armElfLoadSegments(file: string, signal?: AbortSignal): Promise<ArmElfSegment[]> {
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
        const segments: ArmElfSegment[] = [];
        for (let index = 0; index < count; index++) {
            abortIfNeeded(signal);
            await input.read(program, 0, program.length, offset + index * size);
            if (program.readUInt32LE(0) !== 1 || !program.readUInt32LE(16)) continue;
            if (program.readUInt32LE(4) + program.readUInt32LE(16) > length) throw new NativeFlashError('image');
            segments.push({
                offset: program.readUInt32LE(4), size: program.readUInt32LE(16),
                address: program.readUInt32LE(12) || program.readUInt32LE(8)
            });
        }
        if (!segments.length) throw new NativeFlashError('image');
        return segments;
    } finally { await input.close(); }
}

export async function assertArmElf(file: string, signal?: AbortSignal): Promise<void> {
    await armElfLoadSegments(file, signal);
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
    const installedPreset = backend === 'openocd' && selected.targetConfigSource === 'installation';
    const search = backend === 'openocd' ? await openOcdScriptDirectories(executable, installedPreset) : [];
    const openocd = backend === 'openocd' ? await resolveOpenOcdConfigs(selected, cwd, search, signal) : undefined;
    const tool = backend === 'openocd' ? 'OpenOCD' : 'J-Link';
    const speedLabel = selected.speed !== undefined ? ` · ${selected.speed} kHz` : backend === 'jlink' ? ' · 4000 kHz' : '';
    const connection = `${tool} · ${selected.target || selected.targetConfig || selected.configFiles?.join(', ')}`
        + ` · ${selected.adapter || (backend === 'jlink' ? 'J-Link' : 'CMSIS-DAP')} (${selected.probe ?? 'auto'})`
        + ` · ${(selected.transport ?? 'swd').toUpperCase()}${speedLabel}`;
    let started = false;
    return Object.freeze({
        connection,
        run: async (log: (line: string) => void) => {
            if (started) throw new Error('A confirmed native programming operation can only run once.');
            started = true;
            abortIfNeeded(signal);
            const temporary = await createAsciiTempDirectory('keil-utility-flash-');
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
                const openOcdArgs = (cmsisDapBackend?: 'hid') => openocd ? [
                    ...openocd.directories.flatMap(directory => ['-s', directory]),
                    '-c', 'gdb_port disabled; tcl_port disabled; telnet_port disabled',
                    '-f', openocd.files[0].value,
                    ...(cmsisDapBackend ? ['-c', `cmsis_dap_backend ${cmsisDapBackend}`] : []),
                    ...openOcdAdapterCommands(selected).flatMap(command => ['-c', command]),
                    ...openocd.files.slice(1).flatMap(config => ['-f', config.value]),
                    ...(selected.probe || selected.speed !== undefined
                        ? ['-c', [
                            ...(selected.probe ? [`adapter serial ${quoteOpenOcdWord(selected.probe)}`] : []),
                            ...(selected.speed !== undefined ? [`adapter speed ${selected.speed}`] : [])
                        ].join('; ')]
                        : []),
                    // Unlike echo, Tcl stdout is not redirected by log_output.
                    '-c', `program ${quoteOpenOcdWord(firmware.replace(/\\/g, '/'))} verify reset; puts stdout "\\n${flashCompleteMarker}"; flush stdout; shutdown`
                ] : [];
                let args: string[];
                if (openocd) {
                    args = openOcdArgs();
                } else {
                    if (/[\u0000-\u001f\u007f"]/.test(firmware)) throw new NativeFlashError('image');
                    // J-Link's loadfile only programs the image; verify every flash load segment
                    // explicitly so a reported success means the flash matches the ELF.
                    const segments = await armElfLoadSegments(firmware, signal);
                    const flashSegments = segments.filter(segment => {
                        const start = segment.address >>> 0;
                        const end = (start + segment.size) >>> 0;
                        const inCortexRam = start >= 0x20000000 && end <= 0x40000000 && end >= start;
                        if (inCortexRam) {
                            log(`Skipping ${segment.size} bytes at 0x${start.toString(16)} outside flash (SRAM) for J-Link verification.`);
                        }
                        return !inCortexRam;
                    });
                    if (!flashSegments.length) throw new NativeFlashError('image', 'The selected image contains no flash load segments.');
                    const contents = await readFile(firmware, { signal });
                    const commands = ['r', 'h', `loadfile "${firmware.replace(/\\/g, '/')}"`];
                    for (const [index, segment] of flashSegments.entries()) {
                        const binary = join(temporary, `segment-${index}.bin`);
                        if (/[\u0000-\u001f\u007f"]/.test(binary)) throw new NativeFlashError('image');
                        await writeFile(binary, contents.subarray(segment.offset, segment.offset + segment.size),
                            { flag: 'wx', mode: 0o600 });
                        commands.push(`verifybin "${binary.replace(/\\/g, '/')}" 0x${segment.address.toString(16)}`);
                    }
                    commands.push('r', 'g', 'exit');
                    const commander = join(temporary, 'flash.jlink');
                    await writeFile(commander, `${commands.join('\n')}\n`,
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
                if (openocd) {
                    const current = await resolveOpenOcdConfigs(selected, cwd, search, signal).catch(error => {
                        abortIfNeeded(signal);
                        throw new NativeFlashError('configChanged', undefined, error);
                    });
                    if (openocd.files.some((config, index) =>
                        current.files[index].value !== config.value || current.files[index].digest !== config.digest)) {
                        throw new NativeFlashError('configChanged');
                    }
                }
                abortIfNeeded(signal);
                // OpenOCD searches its working directory before -s and also consults OPENOCD_SCRIPTS.
                const env = installedPreset
                    ? Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'OPENOCD_SCRIPTS'))
                    : undefined;
                const runDirectory = installedPreset ? temporary : cwd;
                const result = await runNativeFlashTool(tool, executable, args, runDirectory, signal, log, undefined, env);
                if (openocd && (selected.adapter ?? 'cmsis-dap') === 'cmsis-dap' && !selected.interfaceConfig
                    && shouldRetryOpenOcdWithHid(result.stdout, result.stderr, result.code)) {
                    abortIfNeeded(signal);
                    log('Retrying OpenOCD with CMSIS-DAP v1 (HID) backend after CMSIS-DAPv2 interface failure.');
                    const buffered: string[] = [];
                    const hidResult = await runNativeFlashTool(tool, executable, openOcdArgs('hid'), runDirectory, signal,
                        line => { buffered.push(line); }, undefined, env);
                    if (!/\b(?:invalid command name|unknown command)\b[^\r\n]*cmsis_dap_backend/i.test(`${hidResult.stdout}\n${hidResult.stderr}`)) {
                        for (const line of buffered) log(line);
                        return hidResult;
                    }
                    log('This OpenOCD build does not support cmsis_dap_backend hid; keeping the original error.');
                }
                return result;
            } finally { await rm(temporary, { recursive: true, force: true }); }
        }
    });
}
