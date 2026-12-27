import type { FlashProfile } from './flashProbes';
import { isNativeProbeSerial, quoteOpenOcdWord, resolveNativeFlashExecutable, runNativeFlashTool, shouldRetryOpenOcdWithHid } from './nativeFlash';

export interface ChipDetection {
    /** Recognized hardware family, not an exact part number. */
    family?: string;
    /** Model prefixes sharing the same hardware ID; package and density suffixes are not inferred. */
    models?: readonly string[];
    core?: string;
    deviceId?: string;
    cpuid?: string;
    dpId?: string;
    /** Details of an unsuccessful or interrupted connection. */
    attempts: string[];
}

const families: readonly [RegExp, string][] = [
    [/^STM32F0/i, 'stm32f0x'], [/^STM32F1/i, 'stm32f1x'], [/^STM32F2/i, 'stm32f2x'], [/^STM32F3/i, 'stm32f3x'],
    [/^STM32F4/i, 'stm32f4x'], [/^STM32F7/i, 'stm32f7x'], [/^STM32L0/i, 'stm32l0x'], [/^STM32L1/i, 'stm32l1x'],
    [/^STM32L4/i, 'stm32l4x'], [/^STM32L5/i, 'stm32l5x'], [/^STM32G0/i, 'stm32g0x'], [/^STM32G4/i, 'stm32g4x'],
    [/^STM32H7/i, 'stm32h7x'], [/^STM32U5/i, 'stm32u5x'], [/^STM32WB/i, 'stm32wbx'], [/^STM32WL/i, 'stm32wlx'],
    [/^(?:GD32|APM32)/i, 'stm32f1x']
];

export function targetFamily(device: string | undefined): string | undefined {
    const name = (device ?? '').trim();
    return name ? families.find(([pattern]) => pattern.test(name))?.[1] : undefined;
}

const cores: Readonly<Record<number, string>> = {
    0xc20: 'cortex-m0', 0xc21: 'cortex-m1', 0xc23: 'cortex-m3', 0xc24: 'cortex-m4',
    0xc27: 'cortex-m7', 0xc60: 'cortex-m0+', 0xd20: 'cortex-m23', 0xd21: 'cortex-m33',
    0xd22: 'cortex-m55', 0xd23: 'cortex-m85', 0xd24: 'cortex-m52', 0xd31: 'cortex-m35p'
};

interface Stm32Identity {
    family: string;
    models: readonly string[];
    revisions: readonly number[];
}

const cpuidSignatureMask = 0xff0ffff0;
const f40xModels = ['STM32F405', 'STM32F407', 'STM32F415', 'STM32F417'];
const stm32ClassicIdcodes: readonly {
    dpidr: number;
    cpuidSignature: number;
    devices: Readonly<Partial<Record<number, Stm32Identity>>>;
}[] = [
    {
        dpidr: 0x1ba01477, cpuidSignature: 0x410fc230,
        devices: {
            // RM0008 / ES096
            0x410: { family: 'stm32f1x', models: ['STM32F101', 'STM32F102', 'STM32F103'],
                revisions: [0x0000, 0x2000, 0x2001, 0x2003] }
        }
    },
    {
        dpidr: 0x2ba01477, cpuidSignature: 0x410fc240,
        devices: {
            // RM0090 / ES0182, RM0390 / ES0298, RM0368 / ES0222 and ES0299, RM0383 / ES0287.
            // Early F40x/F41x reads the F2 DEV_ID with REV_ID 0x2000; CPUID disambiguates.
            0x411: { family: 'stm32f4x', models: f40xModels, revisions: [0x2000] },
            0x413: { family: 'stm32f4x', models: f40xModels,
                revisions: [0x1000, 0x1001, 0x1003, 0x1007, 0x100f, 0x101f] },
            0x421: { family: 'stm32f4x', models: ['STM32F446'], revisions: [0x1000] },
            0x423: { family: 'stm32f4x', models: ['STM32F401'], revisions: [0x1000, 0x1001] },
            0x431: { family: 'stm32f4x', models: ['STM32F411'], revisions: [0x1000] },
            0x433: { family: 'stm32f4x', models: ['STM32F401'], revisions: [0x1000, 0x1001] },
            // RM0351 / ES0335: STM32L49x and STM32L4Ax share this DEV_ID.
            0x461: { family: 'stm32l4x', models: ['STM32L496', 'STM32L4A6'], revisions: [0x1000, 0x2000] },
            // RM0440 / ES0431
            0x468: { family: 'stm32g4x', models: ['STM32G431', 'STM32G441'], revisions: [0x2000, 0x2001, 0x2002, 0x2003] }
        }
    }
];

function readWord(output: string, name: string): number | undefined {
    const word = new RegExp(`^KU_${name} 0x([0-9a-f]{8})\\r?$`, 'im').exec(output)?.[1];
    return word ? Number.parseInt(word, 16) : undefined;
}

function hexWord(word: number): string {
    return `0x${word.toString(16).toUpperCase().padStart(8, '0')}`;
}

function identity(output: string): Omit<ChipDetection, 'attempts'> {
    const cpuid = readWord(output, 'CPUID');
    const dpidr = readWord(output, 'DPIDR');
    const core = cpuid !== undefined && (cpuid >>> 24) === 0x41
        ? cores[(cpuid >>> 4) & 0xfff] : undefined;
    const designerId = dpidr === undefined ? 0 : (dpidr >>> 1) & 0x7f;
    const validDp = dpidr !== undefined && (dpidr & 1) === 1 && (dpidr & 0x000e0000) === 0
        && (dpidr & 0xf000) !== 0 && designerId !== 0 && designerId !== 0x7f;
    const idcode = readWord(output, 'DBGMCU_IDCODE');
    const allowed = cpuid === undefined ? undefined : stm32ClassicIdcodes.find(signature =>
        dpidr === signature.dpidr && (cpuid & cpuidSignatureMask) === signature.cpuidSignature);
    const deviceId = idcode === undefined ? 0 : idcode & 0xfff;
    const match = allowed?.devices[deviceId];
    // Check the classic IDCODE layout and documented silicon revision, not DEV_ID alone.
    const recognized = idcode !== undefined && (idcode & 0xf000) === 0x6000 && match?.revisions.includes(idcode >>> 16)
        ? match : undefined;
    return {
        ...(validDp && { dpId: hexWord(dpidr) }),
        ...(core && cpuid !== undefined && { core, cpuid: hexWord(cpuid) }),
        ...(recognized && { family: recognized.family, models: recognized.models, deviceId: deviceId.toString(16).toUpperCase() })
    };
}

type DetectionAdapter = 'cmsis-dap' | 'stlink';

function detectionArgs(adapter: DetectionAdapter, serial: string, cmsisDapBackend?: 'hid'): string[] {
    const read = (variable: string, command: string, label: string) => `catch {set ${variable} [${command}]; `
        + `echo [format {KU_${label} 0x%08X} $${variable}]}`;
    const cpuid = read('ku_cpuid', 'lindex [read_memory 0xE000ED00 32 1] 0', 'CPUID');
    const dpidr = read('ku_dpidr', 'string trim [ku.dap dpreg 0]', 'DPIDR');
    const idcode = read('ku_idcode', 'lindex [read_memory 0xE0042000 32 1] 0', 'DBGMCU_IDCODE');
    const classicIdcodeCondition = stm32ClassicIdcodes.map(({ dpidr, cpuidSignature }) =>
        `($ku_dpidr == ${hexWord(dpidr)} && ($ku_cpuid & ${hexWord(cpuidSignatureMask)}) == ${hexWord(cpuidSignature)})`
    ).join(' || ');
    const stlink = adapter === 'stlink';
    // Exclude ST-Link V3 bootloader PID 0x374d, matching usbProbePresence.ts.
    const stlinkIds = '0x0483 0x3744 0x0483 0x3748 0x0483 0x374b 0x0483 0x374e'
        + ' 0x0483 0x374f 0x0483 0x3752 0x0483 0x3753 0x0483 0x3754';
    const commands = [
        'gdb_port disabled', 'tcl_port disabled', 'telnet_port disabled',
        `adapter driver ${stlink ? 'st-link' : adapter}`,
        ...(cmsisDapBackend ? [`cmsis_dap_backend ${cmsisDapBackend}`] : []),
        `adapter serial ${quoteOpenOcdWord(serial)}`,
        // Configure native SWD with the installed OpenOCD's command spelling, never HLA.
        stlink
            ? `if {[llength [info commands {adapter usb vid_pid}]]} {adapter usb vid_pid ${stlinkIds}`
                + ` 0x0483 0x3755 0x0483 0x3757; transport select swd} {st-link vid_pid ${stlinkIds}; transport select dapdirect_swd}`
            : 'transport select swd',
        'adapter speed 400',
        'reset_config none',
        'swd newdap ku cpu -expected-id 0',
        'dap create ku.dap -chain-position ku.cpu',
        // A Cortex-M debug target writes DHCSR/DEMCR during examination; a MEM-AP does not.
        'target create ku.mem mem_ap -dap ku.dap -ap-num 0',
        'init', dpidr, cpuid,
        `if {[info exists ku_dpidr] && [info exists ku_cpuid] && (${classicIdcodeCondition})} {${idcode}}`,
        'shutdown'
    ];
    // Override OPENOCD_DEBUG_LEVEL so echo emits unprefixed identity markers.
    return ['-d2', ...commands.flatMap(command => ['-c', command])];
}

function failureDetail(output: string): string {
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return (lines.find(line => /^Error:/i.test(line)) ?? lines.at(-1) ?? '').slice(0, 500);
}

/**
 * Reads the selected probe's SWD debug port and core without a target script.
 * Project/device hints never constitute hardware evidence.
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
    options.signal?.throwIfAborted();
    const { probe, transport } = options.profile;
    const adapter = options.profile.adapter ?? 'cmsis-dap';
    if (adapter === 'jlink' || options.profile.backend === 'jlink') {
        throw new Error('J-Link chip detection cannot guarantee the exact hardware serial with OpenOCD. Use CMSIS-DAP or native ST-Link.');
    }
    if (adapter !== 'cmsis-dap' && adapter !== 'stlink') {
        throw new Error('Select CMSIS-DAP or native ST-Link for chip detection.');
    }
    if (transport !== undefined && transport !== 'swd') throw new Error('Chip detection only supports SWD.');
    if (!isNativeProbeSerial(probe, adapter)) throw new Error('An exact probe serial is required for chip detection.');
    const executable = await resolveNativeFlashExecutable('openocd', options.configuredPath ?? '');
    const failure = (detail: string): ChipDetection => ({
        attempts: [`${adapter} SWD: ${detail}${adapter === 'stlink'
            ? ' Read-only detection requires native ST-Link DAP support in OpenOCD and the probe firmware.' : ''}`]
    });
    try {
        let result = await runNativeFlashTool('OpenOCD', executable, detectionArgs(adapter, probe), options.cwd,
            options.signal, undefined, options.timeoutMs ?? 8000);
        if (adapter === 'cmsis-dap' && shouldRetryOpenOcdWithHid(result.stdout, result.stderr, result.code)) {
            options.signal?.throwIfAborted();
            const hidResult = await runNativeFlashTool('OpenOCD', executable, detectionArgs(adapter, probe, 'hid'), options.cwd,
                options.signal, undefined, options.timeoutMs ?? 8000);
            if (!/\b(?:invalid command name|unknown command)\b[^\r\n]*cmsis_dap_backend/i.test(`${hidResult.stdout}\n${hidResult.stderr}`)) {
                result = hidResult;
            }
        }
        options.signal?.throwIfAborted();
        const output = `${result.stdout}\n${result.stderr}`;
        const detail = failureDetail(output);
        if (result.code !== 0) {
            return failure(`exit code ${result.code}${detail ? `: ${detail}` : ''}`);
        }
        const found = identity(output);
        return found.cpuid || found.dpId ? { ...found, attempts: [] }
            : failure(`no valid SWD identity${detail ? `: ${detail}` : ''}`);
    } catch (error) {
        if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        return failure(error instanceof Error ? error.message : String(error));
    }
}
