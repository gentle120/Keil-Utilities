import { posix, win32 } from 'path';
import type { DebugConfiguration } from 'vscode';
import { effectiveDebugConfiguration } from './debugConfig';
import type { EnvironmentDebuggerTool } from './environmentDiagnostics';

export type DebugToolPathSetting = string | Partial<Record<'windows' | 'osx' | 'linux', string>>;

export interface DebugToolSettings {
    gdbPath?: DebugToolPathSetting;
    armToolchainPath?: DebugToolPathSetting;
    toolchainPrefix?: string;
    JLinkGDBServerPath?: DebugToolPathSetting;
    openocdPath?: DebugToolPathSetting;
    pyocdPath?: DebugToolPathSetting;
}

interface ToolPath { path: string; source: string; }

function declared(value: unknown, source: string): ToolPath | undefined {
    return typeof value === 'string' && value.length ? { path: value, source } : undefined;
}

function toolchainExecutable(directory: string, executable: string): string {
    // VS Code, not the diagnostic, owns variable substitution and relative-path resolution.
    if (directory.includes('${')) {
        const separator = directory.includes('\\') ? '\\' : '/';
        return `${directory}${/[\\/]$/.test(directory) ? '' : separator}${executable}`;
    }
    const paths = process.platform === 'win32' || /^[a-z]:[\\/]/i.test(directory) || directory.includes('\\')
        ? win32 : posix;
    return paths.join(directory, executable);
}

export function debugToolRequirements(configuration: DebugConfiguration | undefined, settings: DebugToolSettings,
    scope: string): EnvironmentDebuggerTool[] {
    const profile = configuration && effectiveDebugConfiguration(configuration);
    const profileValue = (key: string) => declared(profile?.[key], `configuration.${key}`);
    const settingValue = (key: keyof DebugToolSettings, source: string = key) => {
        const value = settings[key];
        const origin = `settings.${source}`;
        if (key !== 'toolchainPrefix' && value && typeof value === 'object' && !Array.isArray(value)) {
            const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
            return declared(value[platform], `${origin}.${platform}`);
        }
        return declared(value, origin);
    };
    let gdb = profileValue('gdbPath') ?? settingValue('gdbPath');
    if (!gdb) {
        const directory = profileValue('armToolchainPath') ?? profileValue('toolchainPath') ?? settingValue('armToolchainPath');
        const prefix = profileValue('toolchainPrefix') ?? settingValue('toolchainPrefix', 'armToolchainPrefix');
        const executable = `${prefix?.path ?? 'arm-none-eabi'}-gdb${process.platform === 'win32' ? '.exe' : ''}`;
        gdb = {
            path: directory ? toolchainExecutable(directory.path, executable) : executable,
            source: [directory?.source, prefix?.source].filter(Boolean).join(' + ') || 'PATH'
        };
    }
    const result: EnvironmentDebuggerTool[] = [{
        id: `${scope}-gdb`, label: 'GDB', kind: 'gdb', path: gdb.path, source: `${scope}: ${gdb.source}`
    }];
    const server: unknown = profile?.servertype;
    if (server !== 'openocd' && server !== 'jlink' && server !== 'pyocd') return result;
    const backend = {
        openocd: {
            label: 'OpenOCD', alias: 'openOCDPath', setting: 'openocdPath',
            fallback: process.platform === 'win32' ? 'openocd.exe' : 'openocd'
        },
        jlink: {
            label: 'J-Link', alias: 'jlinkpath', setting: 'JLinkGDBServerPath',
            fallback: process.platform === 'win32' ? 'JLinkGDBServerCL.exe' : 'JLinkGDBServer'
        },
        pyocd: { label: 'pyOCD', alias: 'pyocdPath', setting: 'pyocdPath', fallback: 'pyocd' }
    }[server];
    const executable = profileValue('serverpath') ?? profileValue(backend.alias)
        ?? settingValue(backend.setting as keyof DebugToolSettings) ?? { path: backend.fallback, source: 'PATH' };
    result.push({
        id: `${scope}-server`, label: backend.label, kind: server,
        path: executable.path, source: `${scope}: ${executable.source}`
    });
    return result;
}
