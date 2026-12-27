import { isAbsolute, normalize, posix, resolve, win32 } from 'path';
import type { DebugConfiguration } from 'vscode';
import { openOcdAdapterCommands, openOcdTransportSelection, quoteOpenOcdWord } from './nativeFlash';
import type { FlashProfile } from './flashProbes';

export type DebugRequest = 'launch' | 'attach';
export type ProbeServer = 'jlink' | 'openocd' | 'pyocd';

export interface DebugConnectionContext {
    backend?: ProbeServer;
    probe?: string;
    target?: string;
    python?: string;
    transport?: 'swd' | 'jtag';
    speed?: number;
    adapter?: FlashProfile['adapter'];
    interfaceConfig?: string;
    configFiles?: string[];
    serverpath?: string;
}

export interface SavedDebugProfile {
    configuration: DebugConfiguration;
    artifact: 'custom' | 'target';
}

export type LaunchScope = 'folder' | 'workspace';
export interface LaunchDebugProfile { scope: LaunchScope; configuration: DebugConfiguration; }
export type DebugSelection = { kind: 'launch'; scope: LaunchScope; name: string }
    | { kind: 'probe'; profile: SavedDebugProfile };

export const debuggerExtensionId = 'marus25.cortex-debug';

export function isProbeAdapter(type: unknown): type is 'cortex-debug' {
    return type === 'cortex-debug';
}

type ProbeOptions = { server: 'jlink'; device: string; probe?: string; transport?: 'swd' | 'jtag'; speed?: number }
    | { server: 'openocd'; configFiles: string[]; probe?: string; adapter?: FlashProfile['adapter'];
        interfaceConfig?: string; transport?: 'swd' | 'jtag'; speed?: number; serverpath?: string }
    | { server: 'pyocd'; targetId: string; probe?: string; python?: string };

/** Serial Wire Output settings understood by cortex-debug. */
export interface SwoConfiguration {
    enabled: boolean;
    cpuFrequency: number;
    swoFrequency: number;
    source: string;
}

/** Optional cortex-debug settings that are only emitted when the caller supplies them. */
export interface DebugConfigurationExtras {
    svdFile?: string;
    rtos?: string;
    swoConfig?: SwoConfiguration;
    runToEntryPoint?: string;
    openocdCmsisDapBackend?: 'hid' | 'usb_bulk';
}

function isDebugConfiguration(candidate: unknown, request?: DebugRequest): candidate is DebugConfiguration {
    if (!candidate || typeof candidate !== 'object') return false;
    const entry = candidate as Partial<DebugConfiguration>;
    return isProbeAdapter(entry.type) && typeof entry.name === 'string' && !!entry.name.trim()
        && (entry.request === 'launch' || entry.request === 'attach') && (!request || entry.request === request);
}

export function supportedDebugConfigurations(configs: unknown[], request?: DebugRequest): DebugConfiguration[] {
    return configs.filter((candidate): candidate is DebugConfiguration => isDebugConfiguration(candidate, request));
}

export function cortexConfigurations(configs: unknown[]): DebugConfiguration[] {
    return supportedDebugConfigurations(configs);
}

export function useTargetArtifact(config: DebugConfiguration, executable: string | undefined, cwd: string): DebugConfiguration {
    return {
        ...config,
        executable: typeof config.executable === 'string' && config.executable.trim() ? config.executable : executable,
        cwd: typeof config.cwd === 'string' && config.cwd.trim() ? config.cwd : cwd
    };
}

export function restoreDebugProfile(profile: SavedDebugProfile, targetArtifact: string | undefined, cwd: string): DebugConfiguration | undefined {
    const executable = profile.artifact === 'target' ? targetArtifact : profile.configuration.executable;
    return typeof executable === 'string' && executable.trim() ? { ...profile.configuration, executable, cwd } : undefined;
}

function savedProbe(raw: unknown, request: DebugRequest): SavedDebugProfile | undefined {
    if (isDebugConfiguration(raw, request)) return { configuration: raw, artifact: 'custom' };
    if (!raw || typeof raw !== 'object') return undefined;
    const { configuration, artifact } = raw as Partial<SavedDebugProfile>;
    if ((artifact === 'custom' || artifact === 'target') && isDebugConfiguration(configuration, request)) {
        return { configuration, artifact };
    }
}

export function savedDebugSelection(raw: unknown, request: DebugRequest): DebugSelection | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const record = raw as { kind?: unknown; scope?: unknown; name?: unknown; profile?: unknown };
    if (record.kind === 'launch') {
        const { scope, name } = record;
        return (scope === 'folder' || scope === 'workspace') && typeof name === 'string' && name.trim()
            ? { kind: 'launch', scope, name } : undefined;
    }
    const profile = savedProbe(record.kind === 'probe' ? record.profile : raw, request);
    return profile && { kind: 'probe', profile };
}

export function resolveDebugSelection(selection: DebugSelection, entries: readonly LaunchDebugProfile[], request: DebugRequest,
    targetArtifact: string | undefined, cwd: string): SavedDebugProfile | undefined {
    if (selection.kind === 'probe') {
        const { profile } = selection;
        if (!validProfile(profile.configuration, request)) return undefined;
        const configuration = restoreDebugProfile(profile, targetArtifact, cwd);
        return configuration ? { ...profile, configuration }
            : profile.artifact === 'target' ? { ...profile, configuration: { ...profile.configuration, executable: undefined, cwd } }
                : undefined;
    }
    const matches = entries.filter(entry => entry.scope === selection.scope && entry.configuration.name === selection.name &&
        isDebugConfiguration(entry.configuration, request));
    if (matches.length !== 1) return undefined;
    const { configuration } = matches[0];
    if (!validProfile(configuration, request)) return undefined;
    return {
        configuration: useTargetArtifact(configuration, targetArtifact, cwd),
        artifact: configuration.executable?.trim() ? 'custom' : 'target'
    };
}

function validProfile(configuration: DebugConfiguration, request: DebugRequest): boolean {
    const optionalString = (value: unknown) => value === undefined || typeof value === 'string';
    const effective = effectiveDebugConfiguration(configuration);
    return isDebugConfiguration(configuration, request) && isDebugConfiguration(effective, request) &&
        optionalString(configuration.executable) && optionalString(configuration.cwd) &&
        optionalString(effective.executable) && optionalString(effective.cwd);
}

export function effectiveDebugConfiguration(configuration: DebugConfiguration): DebugConfiguration {
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
    const override: unknown = configuration[platform];
    return override && typeof override === 'object' && !Array.isArray(override)
        ? { ...configuration, ...override } : configuration;
}

export function debugArtifactToCheck(configuration: DebugConfiguration):
    { kind: 'missing' | 'deferred' } | { kind: 'file'; path: string } {
    const { executable, cwd, preLaunchTask } = effectiveDebugConfiguration(configuration);
    if (typeof executable !== 'string' || !executable.trim()) return { kind: 'missing' };
    if (preLaunchTask || executable.includes('${')) return { kind: 'deferred' };
    if (isAbsolute(executable)) return { kind: 'file', path: normalize(executable) };
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('${')) return { kind: 'deferred' };
    return { kind: 'file', path: resolve(cwd, executable) };
}

export function pyOcdExecutableForPython(python: string): string | undefined {
    const value = python.trim();
    if (!value || /[\u0000-\u001f"<>|?*$%]/.test(value) || /^[\\/]{2}/.test(value)) return;
    const paths = /^[a-z]:[\\/]/i.test(value) ? win32 : posix;
    if (!paths.isAbsolute(value)) return;
    const directory = paths.dirname(value);
    const scripts = paths === win32 && paths.basename(directory).toLowerCase() !== 'scripts'
        ? paths.join(directory, 'Scripts') : directory;
    return paths.join(scripts, paths === win32 ? 'pyocd.exe' : 'pyocd');
}

export function createDebugConfiguration(options: ProbeOptions & DebugConfigurationExtras & {
    targetName: string;
    cwd: string;
    executable: string;
    request?: DebugRequest;
}): DebugConfiguration {
    const request = options.request ?? 'launch';
    const python = options.server === 'pyocd' ? options.python?.trim() : undefined;
    const serverpath = python ? pyOcdExecutableForPython(python) : undefined;
    if (python && !serverpath) throw new Error('The pyOCD Python interpreter must have an absolute path.');
    const boardId = options.server === 'pyocd' ? options.probe?.trim() : undefined;
    if (options.server === 'jlink' && options.probe !== undefined
        && (!/^[1-9]\d{0,9}$/.test(options.probe) || Number(options.probe) > 0xffffffff)) {
        throw new Error('Invalid J-Link serial number.');
    }
    if (options.server === 'openocd' && !options.configFiles.length) {
        throw new Error('Select an OpenOCD interface and target configuration.');
    }
    const adapterCommands = options.server === 'openocd' && (options.probe || options.adapter === 'stlink')
        ? openOcdAdapterCommands({
            backend: 'openocd', probe: options.probe, adapter: options.adapter,
            interfaceConfig: options.interfaceConfig, transport: options.transport,
            speed: options.speed, configFiles: options.configFiles
        })
        : options.server === 'openocd' && (options.adapter || options.transport || options.speed !== undefined)
            ? [
                openOcdTransportSelection(options.adapter, options.transport),
                ...(options.speed !== undefined ? [`adapter speed ${options.speed}`] : [])
            ]
            : undefined;
    const cmsisDapBackend = options.server === 'openocd' && options.openocdCmsisDapBackend
        && (options.adapter === 'cmsis-dap' || (!options.adapter && /(?:^|[\\/])cmsis-dap\.cfg$/i.test(options.configFiles[0])))
        ? options.openocdCmsisDapBackend : undefined;
    const launchCommands = options.server === 'openocd'
        ? adapterCommands?.filter(command =>
            command.startsWith('adapter serial ') || (options.speed !== undefined && command.startsWith('adapter speed ')))
        : undefined;
    const openOcdConnection = options.server === 'openocd' && (adapterCommands || cmsisDapBackend) ? {
        configFiles: options.configFiles.slice(1),
        openOCDPreConfigLaunchCommands: [
            `source [find ${quoteOpenOcdWord(options.configFiles[0].replace(/\\/g, '/'))}]`,
            ...(cmsisDapBackend ? [`cmsis_dap_backend ${cmsisDapBackend}`] : []),
            ...(adapterCommands ?? [])
        ],
        // Target scripts can set defaults; retain the confirmed connection after they load.
        ...(launchCommands?.length ? { openOCDLaunchCommands: launchCommands } : {})
    } : undefined;
    const probe = options.server === 'jlink' ? {
        device: options.device,
        ...(options.probe && { serialNumber: options.probe }),
        ...(options.transport && { interface: options.transport }),
        ...(options.speed && { serverArgs: ['-speed', String(options.speed)] })
    }
        : options.server === 'openocd' ? {
            configFiles: options.configFiles,
            ...(options.serverpath && { serverpath: options.serverpath }),
            ...openOcdConnection
        }
            : {
                targetId: options.targetId,
                ...(boardId && { boardId }),
                ...(serverpath && { serverpath })
            };
    const svdFile = options.svdFile?.trim();
    const rtos = options.rtos?.trim();
    const runToEntryPoint = options.runToEntryPoint?.trim();
    return {
        name: `Keil Utilities: ${options.targetName}`,
        type: 'cortex-debug',
        request,
        cwd: options.cwd,
        executable: options.executable,
        servertype: options.server,
        ...probe,
        ...(svdFile && { svdFile }),
        ...(rtos && { rtos }),
        ...(options.swoConfig && { swoConfig: { ...options.swoConfig } }),
        ...(runToEntryPoint ? { runToEntryPoint } : request === 'launch' ? { breakAfterReset: true } : {}),
        ...(request === 'attach' ? { loadFiles: [] } : {})
    };
}
