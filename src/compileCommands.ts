import { isAbsolute, resolve } from 'path';
import { keilPathKey } from './KeilProjectDocument';

/**
 * Output mode for the generated compilation database.
 *
 * `native` keeps the exact Keil compiler command line (armcc/armclang).
 * `clangd` rewrites the armcc-specific switches into a command line that
 * clangd can parse without a Keil installation.
 */
export type CompilationDatabaseMode = 'native' | 'clangd';

/** VS Code setting that selects the compilation database output mode. */
export const COMPILATION_DATABASE_MODE_SETTING = 'keilUtility.compilationDatabase.mode';

/** Normalize a stored setting value; unknown values fall back to `native`. */
export function compilationDatabaseMode(value: unknown): CompilationDatabaseMode {
    return typeof value === 'string' && value.trim().toLowerCase() === 'clangd' ? 'clangd' : 'native';
}

/** Alias kept for callers that read the setting themselves. */
export const resolveCompilationDatabaseMode = compilationDatabaseMode;

export interface CompilationCommand {
    directory: string;
    file: string;
    arguments: string[];
}

interface StoredCommand {
    file?: unknown;
    directory?: unknown;
}

function absoluteLike(value: string) {
    return isAbsolute(value) || /^[a-z]:[\\/]/i.test(value) || /^[\\/]{2}/.test(value);
}

function commandFileKey(entry: unknown, fallbackDirectory: string): string | undefined {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const record = entry as StoredCommand;
    if (typeof record.file !== 'string' || !record.file.trim()) return undefined;
    const directory = typeof record.directory === 'string' && record.directory.trim()
        ? record.directory : fallbackDirectory;
    const base = absoluteLike(directory) ? directory : resolve(fallbackDirectory, directory);
    const file = absoluteLike(record.file) ? record.file : resolve(base, record.file);
    return keilPathKey(resolve(file));
}

/**
 * Merge a previously written compilation database with fresh command records.
 * Records are matched by their absolute source path (case-insensitively on
 * Windows); a fresh record replaces an older one for the same source file and
 * unrelated entries are preserved. A malformed database is replaced instead of
 * being allowed to block export.
 */
export function mergeCompilationCommands(existing: string | undefined,
    records: readonly CompilationCommand[], directory = process.cwd()): CompilationCommand[] {
    let stored: unknown[] = [];
    if (existing && existing.trim()) {
        try {
            const parsed: unknown = JSON.parse(existing);
            if (Array.isArray(parsed)) stored = parsed;
        } catch {
            // Preserve the historical behavior for a corrupted/foreign database:
            // the fresh export replaces it rather than failing the command.
        }
    }

    const fresh: CompilationCommand[] = [];
    const freshIndex = new Map<string, number>();
    for (const record of records) {
        const key = commandFileKey(record, directory) ?? keilPathKey(resolve(record.file));
        const at = freshIndex.get(key);
        if (at === undefined) {
            freshIndex.set(key, fresh.length);
            fresh.push(record);
        } else {
            fresh[at] = record;
        }
    }

    const merged: CompilationCommand[] = [];
    const emitted = new Set<string>();
    for (const entry of stored) {
        const key = commandFileKey(entry, directory);
        if (!key || emitted.has(key)) continue;
        const replacement = freshIndex.get(key);
        merged.push(replacement === undefined ? entry as CompilationCommand : fresh[replacement]);
        emitted.add(key);
    }
    for (const record of fresh) {
        const key = commandFileKey(record, directory) ?? keilPathKey(resolve(record.file));
        if (emitted.has(key)) continue;
        merged.push(record);
        emitted.add(key);
    }
    return merged;
}

function clangCpu(value: string): string[] {
    const cleaned = value.trim().replace(/^["']|["']$/g, '').toLowerCase()
        .replace(/^cortex-m0\+$/, 'cortex-m0plus');
    if (!cleaned || /[\s"'\\]/.test(cleaned)) return [];
    const floating = /^(.*?)\.fp(?:\.(sp|dp))?$/.exec(cleaned);
    const cpu = floating ? floating[1] : cleaned;
    const mode = floating?.[2];
    const args = [`-mcpu=${cpu}`];
    if (floating) {
        let fpu = 'fpv4-sp-d16';
        if (cpu === 'cortex-m7') fpu = mode === 'sp' ? 'fpv5-sp-d16' : 'fpv5-d16';
        else if (/^cortex-m(?:33|35p|52|55|85)$/.test(cpu)) fpu = 'fpv5-sp-d16';
        args.push(`-mfpu=${fpu}`, '-mfloat-abi=hard');
    }
    return args;
}

const ARMCC_VALUE_SWITCHES = new Set(['--device', '--library_type', '--locale']);

const FPU_NAMES: Record<string, string> = {
    'vfp': 'vfp', 'vfpv2': 'vfpv2', 'vfpv3': 'vfpv3', 'vfpv3-d16': 'vfpv3-d16',
    'vfpv3-fp16': 'vfpv3-fp16', 'vfpv3-d16-fp16': 'vfpv3-d16-fp16',
    'vfpv4': 'vfpv4', 'vfpv4-d16': 'vfpv4-d16', 'fpv4-sp-d16': 'fpv4-sp-d16',
    'fpv5-sp-d16': 'fpv5-sp-d16', 'fpv5-d16': 'fpv5-d16', 'fp-armv8': 'fp-armv8'
};

function clangFpu(value: string): string[] {
    const name = value.trim().replace(/^["']|["']$/g, '').toLowerCase();
    if (name === 'softvfp' || name === 'soft') return ['-mfloat-abi=soft'];
    const fpu = FPU_NAMES[name];
    return fpu ? [`-mfpu=${fpu}`, '-mfloat-abi=hard'] : [];
}

/**
 * Translate a native Keil command line into arguments accepted by clangd.
 * The executable (argv[0]) is kept for traceability; clangd does not execute it.
 * armcc-only switches are removed and architecture/standard switches are
 * rewritten to their clang spelling. When `--cpu` is present and no target was
 * supplied, an ARM bare-metal target triple is added so clangd can apply the
 * CPU selection.
 */
export function clangdCompilationArguments(arguments_: readonly string[]): string[] {
    if (arguments_.length === 0) return [];
    const output: string[] = [arguments_[0]];
    const gnu = arguments_.some(arg => arg.toLowerCase() === '--gnu');
    const armcc = /(?:^|[\\/])armcc(?:\.exe)?$/i.test(arguments_[0]);
    let hasTarget = false;
    let addedCpu = false;

    for (let index = 1; index < arguments_.length; index++) {
        const arg = arguments_[index];
        const lower = arg.toLowerCase();

        if (lower === '--c90' || lower === '--c99') {
            output.push(`-std=${gnu ? 'gnu' : 'c'}${lower.slice(-2)}`);
            continue;
        }
        if (lower === '--cpp') {
            output.push(gnu ? '-std=gnu++03' : '-std=c++03');
            continue;
        }
        if (armcc && arg === '-W') {
            output.push('-w');
            continue;
        }
        if (lower === '--gnu' || lower === '--strict' || lower === '--plain_chars' ||
            lower === '-otime' || lower === '-ospace') {
            continue;
        }
        if (lower === '--cpu' || lower.startsWith('--cpu=')) {
            const value = lower === '--cpu' ? arguments_[++index] : arg.slice('--cpu='.length);
            if (value && !value.startsWith('-')) {
                const converted = clangCpu(value);
                if (converted.length) {
                    output.push(...converted);
                    addedCpu = true;
                }
            }
            continue;
        }
        if (lower === '--target' || lower.startsWith('--target=') ||
            lower === '-target' || lower.startsWith('-target=')) {
            hasTarget = true;
            output.push(arg);
            if (!lower.includes('=')) {
                const value = arguments_[++index];
                if (value !== undefined) output.push(value);
            }
            continue;
        }
        if (lower === '--apcs' || lower.startsWith('--apcs=')) {
            if (lower === '--apcs') index++;
            continue;
        }
        if (/^--diag[_-]/.test(lower)) {
            if (!lower.includes('=')) index++;
            continue;
        }
        if (lower === '--fpu' || lower.startsWith('--fpu=')) {
            const value = lower === '--fpu' ? arguments_[++index] : arg.slice('--fpu='.length);
            if (value && !value.startsWith('-')) output.push(...clangFpu(value));
            continue;
        }
        if (lower === '--thumb') {
            output.push('-mthumb');
            continue;
        }
        if (lower === '--arm') {
            output.push('-marm');
            continue;
        }
        if (lower === '--littleend') {
            output.push('-mlittle-endian');
            continue;
        }
        if (lower === '--bigend') {
            output.push('-mbig-endian');
            continue;
        }
        if (lower === '--short_enums') {
            output.push('-fshort-enums');
            continue;
        }
        if (lower === '--short_wchar') {
            output.push('-fshort-wchar');
            continue;
        }
        if (lower === '--split_sections') {
            output.push('-ffunction-sections', '-fdata-sections');
            continue;
        }
        if (lower === '--enum_is_int') {
            output.push('-fno-short-enums');
            continue;
        }
        if (lower === '--rtti') {
            output.push('-frtti');
            continue;
        }
        if (lower === '--no_rtti') {
            output.push('-fno-rtti');
            continue;
        }
        if (lower === '--exceptions') {
            output.push('-fexceptions');
            continue;
        }
        if (lower === '--no_exceptions') {
            output.push('-fno-exceptions');
            continue;
        }
        if (lower === '--lto') {
            output.push('-flto');
            continue;
        }
        if (lower === '--no_lto') {
            output.push('-fno-lto');
            continue;
        }
        if (lower.startsWith('--')) {
            // Remaining double-dash switches are armcc-specific. Only the
            // switches known to take a separate value may consume the next
            // token; an unknown boolean switch must not swallow a source path.
            if (ARMCC_VALUE_SWITCHES.has(lower)) index++;
            continue;
        }
        output.push(arg);
    }

    if (addedCpu && !hasTarget) output.splice(1, 0, '--target=arm-arm-none-eabi');
    return output;
}
