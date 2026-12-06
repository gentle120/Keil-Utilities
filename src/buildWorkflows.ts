import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import { KeilSourceFile, KeilTarget, keilPathKey } from './KeilProjectDocument';
import { EditorEnvironment, nativeSourceProjection, sourceProjection } from './intellisense';
import {
    clangdCompilationArguments, compilationDatabaseMode, mergeCompilationCommands,
    type CompilationCommand, type CompilationDatabaseMode
} from './compileCommands';
export type { CompilationCommand, CompilationDatabaseMode } from './compileCommands';
export {
    COMPILATION_DATABASE_MODE_SETTING, compilationDatabaseMode, resolveCompilationDatabaseMode,
    mergeCompilationCommands, clangdCompilationArguments
} from './compileCommands';
import { parseBuildLog } from './buildLog';
import { terminateProcessTree, BoundedText, BoundedOutputLines } from './processControl';
import { TaskScheduler } from './services/TaskScheduler';
import { Uv4Action, Uv4Result, runUv4, uv4Succeeded } from './uv4';

export type WorkspaceBuildAction = 'build' | 'rebuild';

export interface WorkspaceBuildEntry {
    projectPath: string;
    targetName: string;
    order?: number;
    resourcePaths?: readonly string[];
}

export interface PlannedWorkspaceBuildEntry extends WorkspaceBuildEntry {
    action: WorkspaceBuildAction;
}

export interface WorkspaceBuildFailure {
    entry: PlannedWorkspaceBuildEntry;
    result?: Uv4Result;
    error?: unknown;
}

export type WorkspaceBuildEntryStatus = 'success' | 'failed' | 'cancelled' | 'skipped';

export interface WorkspaceBuildOutcome {
    entry: PlannedWorkspaceBuildEntry;
    status: WorkspaceBuildEntryStatus;
    result?: Uv4Result;
    error?: unknown;
}

export interface WorkspaceBuildResult {
    entries: PlannedWorkspaceBuildEntry[];
    results: Uv4Result[];
    outcomes: WorkspaceBuildOutcome[];
    failures: WorkspaceBuildFailure[];
    failed?: WorkspaceBuildFailure;
    success: boolean;
    cancelled: boolean;
}

export type Uv4Runner = (
    executable: string,
    action: Uv4Action,
    projectPath: string,
    targetName: string,
    signal?: AbortSignal,
    beforeSpawn?: () => Promise<void>,
    onOutput?: (text: string) => void
) => Promise<Uv4Result>;

function buildSucceeded(projectPath: string, result: Uv4Result) {
    return uv4Succeeded('build', result) && parseBuildLog(dirname(projectPath), result.output).errors === 0;
}

async function workspaceResourceKey(path: string): Promise<string> {
    const absolute = resolve(path);
    try {
        return keilPathKey(await realpath(absolute));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const parent = dirname(absolute);
        // A not-yet-created output can still be under a junction shared by two projects.
        if ((code === 'ENOENT' || code === 'ENOTDIR') && parent !== absolute) {
            return keilPathKey(join(await workspaceResourceKey(parent), basename(absolute)));
        }
        return keilPathKey(absolute);
    }
}

/**
 * Build order is explicit and target binding is never inferred from the active
 * editor/project. Duplicate entries are collapsed while preserving the first
 * entry's order.
 */
export function planWorkspaceBuild(entries: readonly WorkspaceBuildEntry[], action: WorkspaceBuildAction = 'build') {
    if (action !== 'build' && action !== 'rebuild') {
        throw new Error(`Unsupported workspace build action: ${action}.`);
    }
    const unique = new Map<string, WorkspaceBuildEntry>();
    for (const entry of entries) {
        if (!entry || typeof entry.projectPath !== 'string' || !entry.projectPath.trim() ||
            typeof entry.targetName !== 'string' || !entry.targetName.trim()) {
            throw new Error('Workspace build entries require a project path and target name.');
        }
        const key = `${keilPathKey(entry.projectPath)}\u0000${entry.targetName}`;
        if (!unique.has(key)) unique.set(key, { ...entry });
    }
    return [...unique.values()]
        .map((entry, index) => ({ ...entry, action, order: Number.isFinite(entry.order) ? entry.order : 100, index }))
        .sort((a, b) => (a.order! - b.order!) || a.index - b.index)
        .map(({ index: _index, ...entry }) => entry);
}

export async function runWorkspaceBuild(options: {
    executable: string;
    entries: readonly WorkspaceBuildEntry[];
    action?: WorkspaceBuildAction;
    signal?: AbortSignal;
    continueOnError?: boolean;
    maxParallel?: number;
    onOutput?: (text: string) => void;
    run?: Uv4Runner;
}): Promise<WorkspaceBuildResult> {
    if (!options.executable?.trim()) throw new Error('A uVision executable is required for workspace builds.');
    const entries = planWorkspaceBuild(options.entries, options.action ?? 'build');
    if (!entries.length) throw new Error('No Keil targets are available for workspace build.');
    const run = options.run ?? runUv4;
    const results: Uv4Result[] = [];
    const outcomes: WorkspaceBuildOutcome[] = [];
    const failures: WorkspaceBuildFailure[] = [];
    let internalFailFast = false;
    const finish = (): WorkspaceBuildResult => {
        const cancelled = !internalFailFast && outcomes.some(outcome => outcome.status === 'cancelled');
        return {
            entries, results, outcomes, failures, failed: failures[0],
            success: !cancelled && failures.length === 0,
            cancelled
        };
    };
    const stopRemaining = (from: number, status: 'cancelled' | 'skipped') => {
        for (const entry of entries.slice(from)) outcomes.push({ entry, status });
    };

    if ((options.maxParallel ?? 1) > 1) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) controller.abort();
        class BuildTaskFailure extends Error {
            constructor(readonly result?: Uv4Result, readonly runnerError?: unknown) {
                super('Workspace build entry failed.');
            }
        }
        const started = new Set<number>();
        try {
            const keyed = new Map<string, Promise<string>>();
            const keys = await Promise.all(entries.map(async entry => {
                const resources = [entry.projectPath, ...(entry.resourcePaths ?? [])];
                const resolved = await Promise.all(resources.map(path => {
                    const key = keilPathKey(path);
                    const pending = keyed.get(key) ?? workspaceResourceKey(path);
                    keyed.set(key, pending);
                    return pending;
                }));
                return [...new Set(resolved)];
            }));
            const scheduled = await new TaskScheduler({ maxParallel: options.maxParallel })
                .schedule(entries.map((entry, index) => ({
                    id: String(index),
                    keys: keys[index],
                    run: async (signal: AbortSignal) => {
                        started.add(index);
                        let result: Uv4Result;
                        try {
                            result = await run(options.executable, entry.action, entry.projectPath,
                                entry.targetName, signal, undefined, options.onOutput);
                        } catch (error) {
                            if (!options.continueOnError && !options.signal?.aborted && !signal.aborted) {
                                internalFailFast = true;
                                controller.abort();
                                return new BuildTaskFailure(undefined, error);
                            }
                            throw error;
                        }
                        if (!buildSucceeded(entry.projectPath, result)) {
                            if (!options.continueOnError && !options.signal?.aborted && !signal.aborted) {
                                internalFailFast = true;
                                controller.abort();
                                return new BuildTaskFailure(result);
                            }
                            throw new BuildTaskFailure(result);
                        }
                        return result;
                    }
                })), { signal: controller.signal, continueOnError: true });
            for (const [index, scheduledResult] of scheduled.entries()) {
                const entry = entries[index];
                if (scheduledResult.status === 'success' && scheduledResult.value instanceof BuildTaskFailure) {
                    const { result, runnerError } = scheduledResult.value;
                    failures.push({ entry, result, error: runnerError });
                    outcomes.push({ entry, status: 'failed', result, error: runnerError });
                } else if (scheduledResult.status === 'success' && scheduledResult.value &&
                    !(scheduledResult.value instanceof BuildTaskFailure)) {
                    const result = scheduledResult.value as Uv4Result;
                    results.push(result);
                    outcomes.push({ entry, status: 'success', result });
                } else if (scheduledResult.status === 'failed') {
                    const error = scheduledResult.error;
                    const failure = error instanceof BuildTaskFailure
                        ? { result: error.result, error: error.runnerError }
                        : { error };
                    failures.push({ entry, ...failure });
                    outcomes.push({ entry, status: 'failed', ...failure });
                } else {
                    const status = scheduledResult.status === 'cancelled' && internalFailFast &&
                        !options.signal?.aborted && !started.has(index)
                        ? 'skipped'
                        : scheduledResult.status;
                    outcomes.push({ entry, status });
                }
            }
        } finally {
            options.signal?.removeEventListener('abort', abort);
        }
        return finish();
    }

    for (const [index, entry] of entries.entries()) {
        if (options.signal?.aborted) {
            stopRemaining(index, 'cancelled');
            return finish();
        }
        let result: Uv4Result;
        try {
            result = await run(options.executable, entry.action, entry.projectPath, entry.targetName,
                options.signal, undefined, options.onOutput);
        } catch (error) {
            const failure = { entry, error };
            failures.push(failure);
            outcomes.push({ entry, status: options.signal?.aborted ? 'cancelled' : 'failed', error });
            if (!options.continueOnError || options.signal?.aborted) {
                stopRemaining(index + 1, options.signal?.aborted ? 'cancelled' : 'skipped');
                return finish();
            }
            continue;
        }
        results.push(result);
        if (!buildSucceeded(entry.projectPath, result)) {
            const failure = { entry, result };
            failures.push(failure);
            outcomes.push({ entry, status: result.cancelled ? 'cancelled' : 'failed', result });
            if (!options.continueOnError || result.cancelled || options.signal?.aborted) {
                stopRemaining(index + 1, result.cancelled || options.signal?.aborted ? 'cancelled' : 'skipped');
                return finish();
            }
            continue;
        }
        outcomes.push({ entry, status: 'success', result });
    }
    return finish();
}

export class UnsupportedSingleFileCompile extends Error {
    readonly code = 'UNSUPPORTED_SINGLE_FILE_COMPILE';
    constructor(readonly reason: string) {
        super(reason);
        this.name = 'UnsupportedSingleFileCompile';
    }
}

export interface CompilerInvocation {
    supported: true;
    executable: string;
    args: string[];
    cwd: string;
    outputPath: string;
    sourcePath: string;
    projectPath: string;
    targetName: string;
    toolchain: 'AC5' | 'AC6';
}

export interface UnsupportedCompilerInvocation {
    supported: false;
    reason: string;
    sourcePath: string;
    projectPath: string;
    targetName: string;
}

export type SingleFileCompilePlan = CompilerInvocation | UnsupportedCompilerInvocation;

export interface SingleFileCompileInput {
    projectPath: string;
    target: KeilTarget;
    sourcePath: string;
    environment: EditorEnvironment;
    outputPath?: string;
}

function absoluteLike(value: string) {
    return isAbsolute(value) || /^[a-z]:[\\/]/i.test(value) || /^[\\/]{2}/.test(value);
}

function isInside(root: string, candidate: string) {
    const path = relative(root, candidate);
    return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function shellArguments(input: string): string[] {
    const result: string[] = [];
    let value = '';
    let quote = '';
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (char === '\\' && quote !== "'") {
            let end = i;
            while (input[end] === '\\') end++;
            const count = end - i;
            if (input[end] === '"') {
                value += '\\'.repeat(Math.floor(count / 2));
                if (count % 2) value += '"';
                else quote = quote ? '' : '"';
                i = end;
            } else {
                value += input.slice(i, end);
                i = end - 1;
            }
        } else if (quote) {
            if (char === quote) quote = '';
            else value += char;
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (/\s/.test(char)) {
            if (value) {
                result.push(value);
                value = '';
            }
        } else {
            value += char;
        }
    }
    if (quote) throw new Error('Unterminated quote in native compiler controls.');
    if (value) result.push(value);
    return result;
}

function sourceCompilerOptions(target: KeilTarget, sourcePath: string) {
    const key = keilPathKey(sourcePath);
    const group = target.groups.find(entry => entry.files.some(file => keilPathKey(file.path) === key));
    const file = group?.files.find(entry => keilPathKey(entry.path) === key);
    const rte = target.rte?.find(entry => keilPathKey(entry.path) === key);
    return { group, file, rte };
}

function nativeCompilerArguments(target: KeilTarget, group: KeilTarget['groups'][number], file: KeilSourceFile) {
    const inherited: Record<string, string> = {
        Optim: '0', wLevel: '0', v6Lang: '0', v6LangP: '0',
        interw: '2', oTime: '2', SplitLS: '2', OneElfS: '2', Strict: '2', EnumInt: '2',
        PlainCh: '2', Ropi: '2', Rwpi: '2', uThumb: '2', uSurpInc: '2', uC99: '2', uGnu: '2',
        useXO: '2', vShortEn: '2', vShortWch: '2', v6Lto: '2', v6WtE: '2', v6Rtti: '2'
    };
    const effective = new Map<string, string>();
    for (const [index, controls] of [target.controls, group.controls, file.controls].entries()) {
        for (const [name, value] of Object.entries(controls?.native ?? {})) {
            if (!(name in inherited) || !/^\d+$/.test(value)) {
                throw new Error(`Unsupported native compiler option ${name}=${value}.`);
            }
            if (index > 0 && value === inherited[name]) continue;
            effective.set(name, value);
        }
    }
    const args: string[] = [];
    const unsupported = (name: string, value: string): never => {
        throw new Error(`Unsupported native compiler option ${name}=${value}; use the native target build.`);
    };
    const boolean = (name: string, enabled: string[], disabled: string[] = []) => {
        const value = effective.get(name);
        if (value === undefined || value === '2') return;
        if (value !== '0' && value !== '1') unsupported(name, value);
        args.push(...(value === '1' ? enabled : disabled));
    };
    const optimization = effective.get('Optim');
    if (optimization !== undefined && optimization !== '0') {
        const levels: Record<string, string> = { '1': '-O0', '2': '-O1', '3': '-O2', '4': '-O3' };
        args.push(levels[optimization] ?? unsupported('Optim', optimization));
    }
    const cpp = /\.(?:cc|cpp|cxx)$/i.test(file.path);
    const language = effective.get(cpp ? 'v6LangP' : 'v6Lang');
    if (language !== undefined && language !== '0') {
        const standards: Record<string, string> = cpp
            ? { '1': 'c++98', '2': 'gnu++98', '3': 'c++11', '4': 'gnu++11', '5': 'c++03',
                '6': 'c++14', '7': 'gnu++14', '8': 'c++17', '9': 'gnu++17' }
            : { '1': 'c90', '2': 'gnu90', '3': effective.get('uC99') === '0' ? 'c11' : 'c99',
                '4': effective.get('uGnu') === '0' ? 'gnu11' : 'gnu99', '5': 'c11', '6': 'gnu11' };
        args.push(`-std=${standards[language] ?? unsupported(cpp ? 'v6LangP' : 'v6Lang', language)}`);
    }
    boolean('vShortEn', ['-fshort-enums'], ['-fno-short-enums']);
    boolean('vShortWch', ['-fshort-wchar'], ['-fno-short-wchar']);
    boolean('v6Lto', ['-flto'], ['-fno-lto']);
    boolean('v6WtE', ['-Werror'], ['-Wno-error']);
    boolean('OneElfS', ['-ffunction-sections', '-fdata-sections'], ['-fno-function-sections', '-fno-data-sections']);
    if (cpp) boolean('v6Rtti', ['-frtti'], ['-fno-rtti']);
    else boolean('v6Rtti', []);
    for (const name of ['Ropi', 'Rwpi', 'SplitLS', 'Strict', 'EnumInt', 'PlainCh', 'uSurpInc', 'useXO', 'oTime']) {
        const value = effective.get(name);
        if (value !== undefined && value !== '0' && value !== '2') unsupported(name, value);
    }
    for (const name of ['interw', 'uThumb', 'uC99', 'uGnu']) {
        const value = effective.get(name);
        if (value !== undefined && !['0', '1', '2'].includes(value)) unsupported(name, value);
    }
    const warnings = effective.get('wLevel');
    if (warnings === '1') args.push('-w');
    else if (warnings === '2') args.push('-Weverything', '-Wno-reserved-id-macro', '-Wno-unused-macros',
        '-Wno-documentation-unknown-command', '-Wno-documentation');
    else if (warnings !== undefined && warnings !== '0') unsupported('wLevel', warnings);
    return args;
}

function assertNativeTargetCompilerOptions(target: KeilTarget) {
    for (const name of ['BigEnd', 'RvdsVP', 'RvdsMve', 'RvdsCdeCp', 'nBranchProt', 'useUlib',
        'uLtcg', 'nSecure', 'mOS', 'OptFeed']) {
        const value = target.nativeArmOptions?.[name];
        if (value && !/^0+$/.test(value)) {
            throw new Error(`Unsupported native target compiler option ${name}=${value}; use the native target build.`);
        }
    }
}

function assertProjectedArchitecture(target: KeilTarget, group: KeilTarget['groups'][number], file: KeilSourceFile) {
    for (const controls of [target.controls, group.controls, file.controls]) {
        const raw = shellArguments(controls?.misc ?? '');
        for (let index = 0; index < raw.length; index++) {
            const match = /^(--target|-target|-mcpu|-march|-mfpu|-mfloat-abi)(?:=(.*))?$/.exec(raw[index]);
            if (!match) continue;
            const value = match[2] ?? raw[++index];
            const normalized = value?.toLowerCase().replace(/^cortex-m0\+$/, 'cortex-m0plus');
            const cpus = /^(?:cortex-(?:m(?:0|0plus|1|3|4|7|23|33|35p|52|55|85)|r(?:4|4f|5|7|8|52)|a(?:5|7|8|9|15|17|32|35|53|55|57|72|73|75|76|77|78))|arm(?:7tdmi|9tdmi|926ej-s|946e-s|966e-s|1176jzf-s))$/;
            const fpus = new Set(['none', 'vfp', 'vfpv2', 'vfpv3', 'vfpv3-d16', 'vfpv3-fp16',
                'vfpv3-d16-fp16', 'vfpv4', 'vfpv4-d16', 'fpv4-sp-d16', 'fpv5-d16', 'fpv5-sp-d16',
                'fp-armv8', 'fp-armv8-fullfp16', 'neon', 'neon-vfpv3', 'neon-vfpv4', 'neon-fp-armv8']);
            if ((match[1] === '-mcpu' && (!normalized || !cpus.test(normalized))) ||
                (match[1] === '-mfpu' && (!normalized || !fpus.has(normalized)))) {
                throw new Error(`Unsupported native architecture argument ${match[1]}=${value ?? ''}.`);
            }
            const probe: KeilTarget = {
                ...target, cpu: undefined, armCpu: undefined,
                controls: { includePath: '', define: '', undefine: '', misc: `${match[1]}=${value ?? ''}` },
                groups: [{ name: 'projection', files: [{ name: basename(file.path), path: file.path }] }]
            };
            // CPU/triple/arch values must be accepted without falling back to the device CPU.
            // FPU and ABI need a known CPU to make the independent projection meaningful.
            if (match[1] !== '-mcpu' && match[1] !== '-march') probe.armCpu = 'Cortex-M4';
            const projection = sourceProjection(dirname(file.path), probe, file.path, { armclang: 'armclang' }, true);
            const args = projection?.configuration.compilerArgs ?? [];
            const flag = match[1] === '-target' ? '--target' : match[1];
            if (!normalized || !args.includes(`${flag}=${normalized}`)) {
                throw new Error(`Native architecture argument ${match[1]}=${value ?? ''} cannot be projected safely.`);
            }
        }
    }
}

function miscArguments(target: KeilTarget, group: KeilTarget['groups'][number], file: KeilSourceFile) {
    const raw = [target.controls?.misc, group.controls?.misc, file.controls?.misc].filter(Boolean)
        .flatMap(value => shellArguments(value!));
    const projectedValue = new Set(['-i', '/i', '-d', '/d', '-u', '/u', '-o', '--output', '--target', '-target',
        '-mcpu', '-march', '-mfpu', '-mfloat-abi']);
    const paired = new Set(['-include', '-isystem', '-imacros', '-iquote', '-idirafter', '-isysroot',
        '--sysroot', '-std', '-x']);
    const output: string[] = [];
    for (let i = 0; i < raw.length; i++) {
        const arg = raw[i];
        const lower = arg.toLowerCase();
        if (projectedValue.has(lower) || paired.has(lower)) {
            const value = raw[++i];
            if (!value || value.startsWith('-') || value.startsWith('@')) {
                throw new Error(`Missing or unsupported value for native compiler argument ${arg}.`);
            }
            if (paired.has(lower)) output.push(arg, value);
            continue;
        }
        if (/^(?:-[IDU].+|\/[IDU].+|-o.+|--output=.+|--target=.+|-target=.+|-mcpu=.+|-march=.+|-mfpu=.+|-mfloat-abi=.+)$/.test(arg)) continue;
        if (lower === '-c' || lower === '-mthumb' || lower === '-marm') continue;
        if (paired.has(arg.split('=')[0])) {
            const value = arg.slice(arg.indexOf('=') + 1);
            if (!arg.includes('=') || !value || value.startsWith('@')) {
                throw new Error(`Unsupported native compiler argument ${arg}.`);
            }
            output.push(arg);
            continue;
        }
        // Only known compile-only switches may pass through. Response files, extra
        // inputs, plugin arguments and side-output options need native Keil instead.
        if (/^-O(?:[0-3szg]|fast)?$/.test(arg) || /^-g(?:[0-3]|dwarf-[2-5]|line-tables-only)?$/.test(arg) ||
            /^-W(?![alp],)[A-Za-z0-9_=,+-]+$/.test(arg) || /^-f(?:no-)?(?:short-enums|short-wchar|signed-char|unsigned-char|function-sections|data-sections|exceptions|rtti|common|builtin|strict-aliasing|omit-frame-pointer|unwind-tables|asynchronous-unwind-tables)$/.test(arg) ||
            ['-w', '-pedantic', '-pedantic-errors', '-ffreestanding', '-fhosted', '-nostdinc', '-nostdinc++',
                '-flto', '-fno-lto'].includes(arg)) {
            output.push(arg);
            continue;
        }
        throw new Error(`Unsupported native compiler argument ${arg}; use the native target build.`);
    }
    return output;
}

function compilerFor(target: KeilTarget, environment: EditorEnvironment) {
    if (target.product !== 'ARM' || target.toolchain !== 'AC6') return;
    const executable = environment.armclang;
    if (!executable || !absoluteLike(executable) || /["\u0000-\u001f]/.test(executable) ||
        basename(executable).toLowerCase() !== 'armclang.exe') return;
    if (target.compilerFolder && basename(dirname(dirname(executable))).toLowerCase() !== target.compilerFolder.toLowerCase()) return;
    return executable;
}

interface Ac5Compiler {
    executable: string;
    cpp: boolean;
}

function ac5CompilerFor(target: KeilTarget, environment: EditorEnvironment, sourcePath: string): Ac5Compiler | undefined {
    if (target.product !== 'ARM' || target.toolchain !== 'AC5') return undefined;
    const executable = environment.compilerExecutable;
    if (!executable || !absoluteLike(executable) || /["\u0000-\u001f]/.test(executable)) return undefined;
    if (basename(executable).toLowerCase() !== 'armcc.exe') return undefined;
    if (target.compilerFolder && basename(dirname(dirname(executable))).toLowerCase() !== target.compilerFolder.toLowerCase()) return undefined;
    const cpp = /\.(?:cc|cpp|cxx)$/i.test(sourcePath);
    return { executable, cpp };
}

function ac5Cpu(target: KeilTarget, group: KeilTarget['groups'][number], file: KeilSourceFile): string | undefined {
    let selected: string | undefined;
    for (const controls of [target.controls, group.controls, file.controls]) {
        const raw = shellArguments(controls?.misc ?? '');
        for (let index = 0; index < raw.length; index++) {
            const match = /^--cpu(?:=(.*))?$/i.exec(raw[index]);
            if (!match) continue;
            const value = match[1] ?? raw[++index];
            if (value && !value.startsWith('-')) selected = value;
        }
    }
    if (!selected) {
        const fallback = target.armCpu ?? target.cpu;
        if (fallback) {
            const macro = /^(?:CPUTYPE|CPU)\s*\(\s*"?([^")\s]+)"?\s*\)$/i.exec(fallback.trim());
            selected = macro?.[1] ?? fallback.trim();
        }
    }
    if (!selected) return undefined;
    selected = selected.trim().replace(/^"|"$/g, '');
    if (!selected || !/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(selected)) return undefined;
    return selected;
}

function ac5EffectiveOptions(target: KeilTarget, group: KeilTarget['groups'][number],
    file: KeilSourceFile): Map<string, string> {
    const inherited: Record<string, string> = {
        Optim: '0', oTime: '2', SplitLS: '2', OneElfS: '2', Strict: '2', EnumInt: '2', PlainCh: '2',
        Ropi: '2', Rwpi: '2', wLevel: '0', uThumb: '2', uSurpInc: '2', uC99: '2', uGnu: '2',
        useXO: '2', vShortEn: '2', vShortWch: '2', interw: '2', v6Lto: '2', v6WtE: '2', v6Rtti: '2',
        v6Lang: '0', v6LangP: '0'
    };
    const effective = new Map<string, string>();
    for (const [index, controls] of [target.controls, group.controls, file.controls].entries()) {
        for (const [name, value] of Object.entries(controls?.native ?? {})) {
            if (!(name in inherited) || !/^\d+$/.test(value)) {
                throw new Error(`Unsupported native compiler option ${name}=${value}.`);
            }
            if (index > 0 && value === inherited[name]) continue;
            effective.set(name, value);
        }
    }
    return effective;
}

function assertAc5Undefines(target: KeilTarget, group: KeilTarget['groups'][number], file: KeilSourceFile): void {
    const raw = [target.controls?.undefine, group.controls?.undefine, file.controls?.undefine]
        .filter((value): value is string => !!value?.trim());
    const names = raw.flatMap(value => value.split(/[,\s]+/).filter(Boolean));
    for (const name of names) {
        if (!/^[A-Za-z_]\w*$/.test(name)) {
            throw new Error(`Unsupported undefine directive ${name}; use the native target build.`);
        }
    }
}

function ac5FpuArguments(target: KeilTarget, group: KeilTarget['groups'][number], file: KeilSourceFile): string[] {
    let selected: string | undefined;
    for (const controls of [target.controls, group.controls, file.controls]) {
        const raw = shellArguments(controls?.misc ?? '');
        for (let index = 0; index < raw.length; index++) {
            const match = /^--fpu(?:=(.*))?$/i.exec(raw[index]);
            if (!match) continue;
            const value = match[1] ?? raw[++index];
            if (value && !value.startsWith('-')) selected = value;
        }
    }
    if (!selected) return [];
    selected = selected.trim().replace(/^"|"$/g, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(selected)) {
        throw new Error(`Unsupported native compiler option --fpu=${selected}.`);
    }
    return [`--fpu=${selected}`];
}

function ac5NativeArguments(target: KeilTarget, group: KeilTarget['groups'][number], file: KeilSourceFile,
    cpp: boolean, cpu: string): string[] {
    const effective = ac5EffectiveOptions(target, group, file);
    const args: string[] = [];
    const unsupported = (name: string, value: string): never => {
        throw new Error(`Unsupported native compiler option ${name}=${value}; use the native target build.`);
    };

    if (/^cortex-m/i.test(cpu)) args.push('--thumb');
    else {
        const thumb = effective.get('uThumb');
        if (thumb === '1') args.push('--thumb');
        else if (thumb === '0') args.push('--arm');
        else if (thumb !== undefined && thumb !== '2') unsupported('uThumb', thumb);
    }

    const interwork = effective.get('interw');
    if (interwork === undefined || interwork === '1' || interwork === '2') args.push('--apcs=interwork');
    else if (interwork !== '0') unsupported('interw', interwork);

    if (cpp) args.push('--cpp');
    else if (effective.get('uC99') === '0') args.push('--c90');
    else args.push('--c99');
    if (effective.get('uGnu') === '1') args.push('--gnu');

    const optimization = effective.get('Optim');
    if (optimization !== undefined && optimization !== '0') {
        const levels: Record<string, string> = { '1': '-O0', '2': '-O1', '3': '-O2', '4': '-O3' };
        args.push(levels[optimization] ?? unsupported('Optim', optimization));
        const time = effective.get('oTime');
        if (time === '1') args.push('-Otime');
        else if (time === undefined || time === '0' || time === '2') args.push('-Ospace');
        else unsupported('oTime', time);
    }

    if (effective.get('vShortEn') === '1') args.push('--short_enums');
    if (effective.get('vShortWch') === '1') args.push('--short_wchar');
    if (effective.get('OneElfS') === '1') args.push('--split_sections');
    if (effective.get('Strict') === '1') args.push('--strict');
    if (effective.get('EnumInt') === '1') args.push('--enum_is_int');
    if (effective.get('PlainCh') === '1') args.push('--plain_chars');
    if (cpp && effective.get('v6Rtti') === '1') args.push('--rtti');
    for (const name of ['v6Lto', 'v6WtE']) {
        const value = effective.get(name);
        if (value !== undefined && value !== '0' && value !== '2') unsupported(name, value);
    }
    return args;
}

function ac5CompilationCommand(input: {
    projectPath: string;
    target: KeilTarget;
    sourcePath: string;
    environment: EditorEnvironment;
    outputPath?: string;
}): CompilationCommand {
    const located = sourceCompilerOptions(input.target, input.sourcePath);
    if ((!located.group || !located.file) && !located.rte) {
        throw new UnsupportedSingleFileCompile('The selected file is not a member of this target.');
    }
    if (located.file?.excluded) {
        throw new UnsupportedSingleFileCompile('The selected file or source group is excluded from this target.');
    }
    const compiler = ac5CompilerFor(input.target, input.environment, input.sourcePath);
    if (!compiler) {
        throw new UnsupportedSingleFileCompile('The selected ARMCC compiler executable is not configured or cannot be verified.');
    }
    const root = dirname(input.projectPath);
    const projection = nativeSourceProjection(root, input.target, input.sourcePath, input.environment);
    if (!projection) throw new UnsupportedSingleFileCompile('The selected source does not have a native compiler projection.');
    const group = located.group ?? { name: 'RTE', files: [] };
    const file = located.file ?? located.rte!;
    const cpu = ac5Cpu(input.target, group, file);
    if (!cpu) throw new UnsupportedSingleFileCompile('The target CPU is not configured for ARM AC5 compilation.');
    let outputPath: string;
    try {
        outputPath = objectPath({ ...input, outputPath: input.outputPath });
    } catch (error) {
        throw new UnsupportedSingleFileCompile(error instanceof Error ? error.message : String(error));
    }
    const args: string[] = [`--cpu=${cpu}`];
    for (const include of projection.configuration.includePath ?? []) args.push(`-I${include}`);
    for (const define of projection.configuration.defines ?? []) args.push(`-D${define}`);
    try {
        args.push(...ac5FpuArguments(input.target, group, file));
        assertAc5Undefines(input.target, group, file);
        for (const name of projection.undefinedNames) args.push(`-U${name}`);
        assertNativeTargetCompilerOptions(input.target);
        args.push(...ac5NativeArguments(input.target, group, file, compiler.cpp, cpu));
    } catch (error) {
        throw new UnsupportedSingleFileCompile(error instanceof Error ? error.message : String(error));
    }
    args.push('-c', input.sourcePath, '-o', outputPath);
    return { directory: root, file: input.sourcePath, arguments: [compiler.executable, ...args] };
}

function objectPath(input: SingleFileCompileInput) {
    const root = dirname(resolve(input.projectPath));
    const safeTarget = createHash('sha256').update(input.target.name).digest('hex').slice(0, 12);
    const file = createHash('sha256').update(keilPathKey(resolve(input.sourcePath))).digest('hex').slice(0, 20);
    const selected = input.outputPath
        ? absoluteLike(input.outputPath) ? input.outputPath : join(root, input.outputPath)
        : join(root, '.keil-utility', 'objects', safeTarget, `${file}.o`);
    const output = resolve(selected);
    if (!isInside(join(root, '.keil-utility', 'objects'), output) || !/\.o$/i.test(output)) {
        throw new Error('Single-file compiler output must be an object inside .keil-utility/objects.');
    }
    return output;
}

function sourceExtensionSupported(sourcePath: string) {
    return /\.(?:c|cc|cpp|cxx)$/i.test(sourcePath);
}

export function planSingleFileCompile(input: SingleFileCompileInput): SingleFileCompilePlan {
    const unsupported = (reason: string): UnsupportedCompilerInvocation => ({
        supported: false, reason, sourcePath: input.sourcePath, projectPath: input.projectPath, targetName: input.target.name
    });
    if (input.target.product !== 'ARM') {
        return unsupported('Single-file compile is currently supported only for ARM Keil targets.');
    }
    if (input.target.toolchain !== 'AC5' && input.target.toolchain !== 'AC6') {
        return unsupported('Single-file compile requires ARM AC5 or AC6; C51 and C251 are not mapped yet.');
    }
    if (!sourceExtensionSupported(input.sourcePath)) {
        return unsupported('The selected file is not a supported C or C++ source.');
    }
    const located = sourceCompilerOptions(input.target, input.sourcePath);
    if ((!located.group || !located.file) && !located.rte) return unsupported('The selected file is not a member of this target.');
    if (located.file?.excluded) {
        return unsupported('The selected file or source group is excluded from this target.');
    }
    if (input.target.toolchain === 'AC5') {
        try {
            const command = ac5CompilationCommand(input);
            const [executable, ...args] = command.arguments;
            return {
                supported: true, executable, args, cwd: command.directory, outputPath: objectPath(input),
                sourcePath: input.sourcePath, projectPath: input.projectPath,
                targetName: input.target.name, toolchain: 'AC5'
            };
        } catch (error) {
            return unsupported(error instanceof Error ? error.message : String(error));
        }
    }
    const executable = compilerFor(input.target, input.environment);
    if (!executable) {
        return unsupported('The selected ARM compiler executable is not configured or cannot be verified.');
    }
    const root = dirname(input.projectPath);
    const projection = sourceProjection(root, input.target, input.sourcePath, input.environment, true);
    if (!projection) return unsupported('The selected source does not have a native compiler projection.');
    const architecture = projection.configuration.compilerArgs;
    if (!architecture?.some(arg => /^--target=/.test(arg)) ||
        !architecture.some(arg => /^-m(?:cpu|arch)=/.test(arg) || /^--target=(?:aarch64|(?:arm|thumb)v\d)/.test(arg))) {
        return unsupported('The target CPU or architecture cannot be projected safely for single-file compilation.');
    }
    const group = located.group ?? { name: 'RTE', files: [] };
    const file = located.file ?? located.rte!;
    let outputPath: string;
    try {
        outputPath = objectPath(input);
    } catch (error) {
        return unsupported(error instanceof Error ? error.message : String(error));
    }
    const args = [...(projection.configuration.compilerArgs ?? [])];
    for (const include of projection.configuration.includePath ?? []) args.push('-I', include);
    for (const define of projection.configuration.defines ?? []) args.push(`-D${define}`);
    for (const forced of projection.configuration.forcedInclude ?? []) args.push('-include', forced);
    try {
        assertNativeTargetCompilerOptions(input.target);
        assertProjectedArchitecture(input.target, group, file);
        args.push(...nativeCompilerArguments(input.target, group, file));
        args.push(...miscArguments(input.target, group, file));
    } catch (error) {
        return unsupported(error instanceof Error ? error.message : String(error));
    }
    args.push('-c', input.sourcePath, '-o', outputPath);
    return {
        supported: true, executable, args, cwd: root, outputPath, sourcePath: input.sourcePath,
        projectPath: input.projectPath, targetName: input.target.name, toolchain: input.target.toolchain
    };
}

export interface SingleFileCompileResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    output: string;
    cancelled: boolean;
    timedOut: boolean;
    outputTruncated: boolean;
}

export async function runSingleFileCompile(plan: CompilerInvocation, signal?: AbortSignal,
    onOutput?: (text: string) => void, timeoutMs = 120000, beforeSpawn?: () => Promise<void>,
    terminationGraceMs = 15000): Promise<SingleFileCompileResult> {
    const grace = Number.isFinite(terminationGraceMs) && terminationGraceMs > 0 ? terminationGraceMs : 15000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error('Single-file compile timeout must be positive and finite.');
    }
    signal?.throwIfAborted();
    const root = dirname(resolve(plan.projectPath));
    if (!isInside(join(root, '.keil-utility', 'objects'), resolve(plan.outputPath)) || !/\.o$/i.test(plan.outputPath)) {
        throw new Error('Single-file compiler output must be an object inside .keil-utility/objects.');
    }
    for (let directory = dirname(resolve(plan.outputPath)); isInside(root, directory); directory = dirname(directory)) {
        const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
        });
        if (info?.isSymbolicLink()) throw new Error('Single-file compiler output must not follow symbolic links.');
        if (directory === root) break;
    }
    await mkdir(dirname(plan.outputPath), { recursive: true });
    const [projectRoot, outputDirectory] = await Promise.all([
        realpath(dirname(plan.projectPath)), realpath(dirname(plan.outputPath))
    ]);
    if (!isInside(projectRoot, outputDirectory)) {
        throw new Error('Single-file compiler output resolves outside the project folder.');
    }
    try {
        const outputStat = await lstat(plan.outputPath);
        if (outputStat.isSymbolicLink() || !outputStat.isFile()) {
            throw new Error('Single-file compiler output must be a regular file.');
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const output = new BoundedText(4 * 1024 * 1024, 256 * 1024);
    await beforeSpawn?.();
    signal?.throwIfAborted();
    const child = spawn(plan.executable, plan.args, {
        cwd: plan.cwd, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let cancellation: Promise<void> | undefined;
    let processError: Error | undefined;
    let timedOut = false;
    let settleCancelled: (() => void) | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleCancellationSettlement = () => {
        if (!settleCancelled || graceTimer) return;
        graceTimer = setTimeout(() => settleCancelled?.(), grace);
    };
    const stop = () => {
        cancellation ??= terminateProcessTree(child);
        scheduleCancellationSettlement();
    };
    const emit = (line: string) => {
        const chunk = `${line}\n`;
        output.append(chunk);
        if (!processError) onOutput?.(chunk);
    };
    const lines = new BoundedOutputLines(emit);
    const stderr = new BoundedOutputLines(emit);
    const consume = (action: () => void) => {
        try { action(); }
        catch (error) {
            processError ??= error instanceof Error ? error : new Error(String(error));
            stop();
        }
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout?.on('data', data => consume(() => lines.write(stdoutDecoder.write(Buffer.from(data)))));
    child.stderr?.on('data', data => consume(() => stderr.write(stderrDecoder.write(Buffer.from(data)))));
    const timer = setTimeout(() => {
        timedOut = true;
        stop();
    }, timeoutMs);
    let result: { code: number | null; signal: NodeJS.Signals | null };
    try {
        result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveResult, reject) => {
            settleCancelled = () => resolveResult({ code: null, signal: 'SIGKILL' });
            if (cancellation) scheduleCancellationSettlement();
            child.once('error', error => {
                if (child.pid) {
                    processError = error;
                    stop();
                } else {
                    reject(error);
                }
            });
            child.once('close', async (code, exitSignal) => {
                if (graceTimer) clearTimeout(graceTimer);
                consume(() => {
                    lines.write(stdoutDecoder.end());
                    stderr.write(stderrDecoder.end());
                    lines.flush();
                    stderr.flush();
                });
                await cancellation;
                if (processError) reject(processError);
                else resolveResult({ code, signal: exitSignal });
            });
            if (signal?.aborted) stop();
        });
    } finally {
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        signal?.removeEventListener('abort', stop);
    }
    return {
        ...result, output: output.toString(), cancelled: !!signal?.aborted, timedOut, outputTruncated: output.truncated
    };
}

export function compileCommandsForTarget(input: {
    projectPath: string;
    target: KeilTarget;
    environment: EditorEnvironment;
    mode?: CompilationDatabaseMode | string;
}): CompilationCommand[] {
    if (input.target.product !== 'ARM') {
        throw new UnsupportedSingleFileCompile('Compilation database export is currently supported only for ARM Keil targets.');
    }
    if (input.target.toolchain !== 'AC5' && input.target.toolchain !== 'AC6') {
        throw new UnsupportedSingleFileCompile('Compilation database export requires ARM AC5 or AC6; C51 and C251 are not mapped yet.');
    }
    const mode = compilationDatabaseMode(input.mode);
    const commandFor = (sourcePath: string): CompilationCommand => {
        if (input.target.toolchain === 'AC5') {
            return ac5CompilationCommand({
                projectPath: input.projectPath, target: input.target, sourcePath, environment: input.environment
            });
        }
        const plan = planSingleFileCompile({
            projectPath: input.projectPath, target: input.target, sourcePath, environment: input.environment
        });
        if (!plan.supported) throw new UnsupportedSingleFileCompile(plan.reason);
        return { directory: plan.cwd, file: plan.sourcePath, arguments: [plan.executable, ...plan.args] };
    };
    const records: CompilationCommand[] = [];
    const seen = new Set<string>();
    for (const group of input.target.groups) {
        for (const file of group.files) {
            if (file.excluded || !sourceExtensionSupported(file.path)) continue;
            const key = keilPathKey(file.path);
            if (seen.has(key)) continue;
            seen.add(key);
            const command = commandFor(file.path);
            records.push({ ...command, arguments: mode === 'clangd'
                ? clangdCompilationArguments(command.arguments) : command.arguments });
        }
    }
    for (const file of input.target.rte ?? []) {
        if (!sourceExtensionSupported(file.path)) continue;
        const key = keilPathKey(file.path);
        if (seen.has(key)) continue;
        seen.add(key);
        const command = commandFor(file.path);
        records.push({ ...command, arguments: mode === 'clangd'
            ? clangdCompilationArguments(command.arguments) : command.arguments });
    }
    return records;
}

export async function writeCompilationDatabase(path: string, records: readonly CompilationCommand[],
    beforeWrite?: () => Promise<void>, beforeCommit?: () => void) {
    const output = resolve(path);
    const readCurrent = async () => {
        try {
            const entry = await lstat(output);
            if (!entry.isFile() || entry.isSymbolicLink()) {
                throw new Error('Compilation database destination must be a regular file, not a directory or symbolic link.');
            }
            return await readFile(output);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }
    };
    await beforeWrite?.();
    const original = await readCurrent();
    const merged = mergeCompilationCommands(original?.toString('utf8'), records, dirname(output));
    await mkdir(dirname(output), { recursive: true });
    const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.tmp`);
    try {
        await writeFile(temporary, `${JSON.stringify(merged, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
        await beforeWrite?.();
        const current = await readCurrent();
        if (original ? !current?.equals(original) : current !== undefined) {
            throw new Error('Compilation database changed before it could be written.');
        }
        beforeCommit?.();
        await rename(temporary, output);
        return output;
    } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    }
}

export async function exportCompilationDatabase(path: string, input: {
    projectPath: string;
    target: KeilTarget;
    environment: EditorEnvironment;
    mode?: CompilationDatabaseMode | string;
}, beforeWrite?: () => Promise<void>, beforeCommit?: () => void) {
    const records = compileCommandsForTarget(input);
    await writeCompilationDatabase(path, records, beforeWrite, beforeCommit);
    return records;
}
