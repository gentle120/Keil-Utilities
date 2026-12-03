import type { FlashProfile } from './flashProbes';
import { openOcdConfigFiles, resolveNativeFlashExecutable, runNativeFlashTool } from './nativeFlash';

export interface ChipDetection {
    /** OpenOCD target name, for example `stm32f1x`. */
    family?: string;
    core?: string;
    deviceId?: string;
    /** Configurations that were tried, newest last, for the failure message. */
    attempts: string[];
}

const families: readonly [RegExp, string][] = [
    [/^STM32F0/i, 'stm32f0x'], [/^STM32F1/i, 'stm32f1x'], [/^STM32F2/i, 'stm32f2x'], [/^STM32F3/i, 'stm32f3x'],
    [/^STM32F4/i, 'stm32f4x'], [/^STM32F7/i, 'stm32f7x'], [/^STM32L0/i, 'stm32l0x'], [/^STM32L1/i, 'stm32l1x'],
    [/^STM32L4/i, 'stm32l4x'], [/^STM32L5/i, 'stm32l5x'], [/^STM32G0/i, 'stm32g0x'], [/^STM32G4/i, 'stm32g4x'],
    [/^STM32H7/i, 'stm32h7x'], [/^STM32U5/i, 'stm32u5x'], [/^STM32WB/i, 'stm32wbx'], [/^STM32WL/i, 'stm32wlx'],
    [/^(?:GD32|APM32)/i, 'stm32f1x']
];

/** Target scripts to try when the project device family cannot be derived. */
export const fallbackTargets: readonly string[] = ['stm32f1x', 'stm32f4x', 'stm32f0x', 'stm32f7x', 'stm32l4x', 'stm32g4x', 'stm32g0x', 'stm32h7x'];

export function targetFamily(device: string | undefined): string | undefined {
    const name = (device ?? '').trim();
    return name ? families.find(([pattern]) => pattern.test(name))?.[1] : undefined;
}

/** Parses the target list OpenOCD prints for `-c "init; targets; shutdown"`. */
export function parseTargets(output: string): string[] {
    const names = new Set<string>();
    for (const match of output.matchAll(/^\s*([A-Za-z][\w]*)\.[\w]+\s+/gm)) {
        const name = match[1].toLowerCase();
        if (!/^(?:info|warn|error|debug|target|adapter|transport)$/.test(name)) names.add(name);
    }
    return [...names];
}

function identity(output: string, family?: string): ChipDetection {
    const core = /\b(?:cortex-m\d+\+?|cortex-a\d+|cortex-r\d+)\b/i.exec(output)?.[0];
    const deviceId = /\b(?:DEV_ID|DBGMCU_IDCODE)\b[^\n]*?0x([0-9a-f]{2,8})/i.exec(output)?.[1];
    return {
        ...(family && { family }),
        ...(core && { core: core.toLowerCase() }),
        ...(deviceId && { deviceId: deviceId.toUpperCase() }),
        attempts: []
    };
}

/**
 * Identifies the attached part through OpenOCD: a generic SWD session reads the
 * CPUID first, then the project's target script (or a few common ones) provides
 * the target name, with a small retry set and a timeout per attempt.
 */
export async function detectChip(options: {
    backend: FlashProfile['backend'];
    profile: FlashProfile;
    cwd: string;
    device?: string;
    configuredPath?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
}): Promise<ChipDetection> {
    if (options.backend !== 'openocd') throw new Error('chip-detection-backend');
    const executable = await resolveNativeFlashExecutable('openocd', options.configuredPath ?? '');
    const configFiles = openOcdConfigFiles(options.profile);
    const interfaceConfig = configFiles[0] || 'interface/cmsis-dap.cfg';
    const known = targetFamily(options.device);
    const normalized = configFiles.map(file => file.replace(/\\/g, '/'));
    const candidates = [...(options.profile.targetConfig ? [options.profile.targetConfig] : []),
        ...(known && !normalized.some(file => file.includes(`target/${known}.cfg`)) ? [`target/${known}.cfg`] : []),
        ...fallbackTargets.filter(name => name !== known).slice(0, 3).map(name => `target/${name}.cfg`)];
    const attempts: string[] = [];
    const timeout = options.timeoutMs ?? 8000;
    const run = (args: string[]) => runNativeFlashTool('openocd', executable, args, options.cwd, options.signal, undefined, timeout);
    const generic = await run([...['-f', interfaceConfig], '-c', 'init; targets; shutdown']).catch(error => {
        attempts.push(`generic: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    });
    if (generic) {
        const output = `${generic.stdout}\n${generic.stderr}`;
        const names = parseTargets(output);
        if (names.length) return { ...identity(output, names[0]), attempts };
    }
    for (const candidate of [...new Set(candidates)]) {
        try {
            const result = await run(['-f', interfaceConfig, '-f', candidate, '-c', 'init; targets; shutdown']);
            const output = `${result.stdout}\n${result.stderr}`;
            const names = parseTargets(output);
            if (names.length) return { ...identity(output, names[0]), attempts };
            attempts.push(`${candidate}: no target reported`);
        } catch (error) {
            attempts.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return { attempts };
}
