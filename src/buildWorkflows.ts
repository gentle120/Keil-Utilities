import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import { KeilSourceFile, KeilTarget, keilPathKey } from './KeilProjectDocument';
import { EditorEnvironment, sourceProjection } from './intellisense';
import { parseBuildLog } from './buildLog';
import { terminateProcessTree, BoundedText, BoundedOutputLines } from './processControl';
import { Uv4Action, Uv4Result, runUv4, uv4Succeeded } from './uv4';

export type WorkspaceBuildAction = 'build' | 'rebuild';

export interface WorkspaceBuildEntry {
    projectPath: string;
    targetName: string;
    order?: number;
}

export interface PlannedWorkspaceBuildEntry extends WorkspaceBuildEntry {
    action: WorkspaceBuildAction;
}

export interface WorkspaceBuildFailure {
    entry: PlannedWorkspaceBuildEntry;
    result?: Uv4Result;
    error?: unknown;
}

export interface WorkspaceBuildResult {
    entries: PlannedWorkspaceBuildEntry[];
    results: Uv4Result[];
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
    onOutput?: (text: string) => void;
    run?: Uv4Runner;
}): Promise<WorkspaceBuildResult> {
    if (!options.executable?.trim()) throw new Error('A uVision executable is required for workspace builds.');
    const entries = planWorkspaceBuild(options.entries, options.action ?? 'build');
    if (!entries.length) throw new Error('No Keil targets are available for workspace build.');
    const run = options.run ?? runUv4;
    const results: Uv4Result[] = [];
    for (const entry of entries) {
        if (options.signal?.aborted) {
            return { entries, results, success: false, cancelled: true };
        }
        let result: Uv4Result;
        try {
            result = await run(options.executable, entry.action, entry.projectPath, entry.targetName,
                options.signal, undefined, options.onOutput);
        } catch (error) {
            const failed = { entry, error };
            return { entries, results, failed, success: false, cancelled: !!options.signal?.aborted };
        }
        results.push(result);
        const successful = buildSucceeded(entry.projectPath, result);
        if (!successful) {
            return { entries, results, failed: { entry, result }, success: false, cancelled: !!options.signal?.aborted };
        }
    }
    return {
        entries, results,
        success: results.every((result, index) => buildSucceeded(entries[index].projectPath, result)),
        cancelled: !!options.signal?.aborted
    };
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
    toolchain: 'AC6';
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
    if (input.target.toolchain !== 'AC6') {
        return unsupported('Single-file compile requires ARM AC6; C51, C251 and AC5 are not mapped yet.');
    }
    if (!sourceExtensionSupported(input.sourcePath)) {
        return unsupported('The selected file is not a supported C or C++ source.');
    }
    const located = sourceCompilerOptions(input.target, input.sourcePath);
    if ((!located.group || !located.file) && !located.rte) return unsupported('The selected file is not a member of this target.');
    if (located.file?.excluded) {
        return unsupported('The selected file or source group is excluded from this target.');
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
    onOutput?: (text: string) => void, timeoutMs = 120000, beforeSpawn?: () => Promise<void>): Promise<SingleFileCompileResult> {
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
    const stop = () => { cancellation ??= terminateProcessTree(child); };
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
            child.once('error', error => {
                if (child.pid) {
                    processError = error;
                    stop();
                } else {
                    reject(error);
                }
            });
            child.once('close', async (code, exitSignal) => {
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
        signal?.removeEventListener('abort', stop);
    }
    return {
        ...result, output: output.toString(), cancelled: !!signal?.aborted, timedOut, outputTruncated: output.truncated
    };
}

export interface CompilationCommand {
    directory: string;
    file: string;
    arguments: string[];
}

export function compileCommandsForTarget(input: {
    projectPath: string;
    target: KeilTarget;
    environment: EditorEnvironment;
}): CompilationCommand[] {
    if (input.target.product !== 'ARM') {
        throw new UnsupportedSingleFileCompile('Compilation database export is currently supported only for ARM Keil targets.');
    }
    if (input.target.toolchain !== 'AC6') {
        throw new UnsupportedSingleFileCompile('Compilation database export requires ARM AC6; AC5 is not mapped yet.');
    }
    const records: CompilationCommand[] = [];
    const seen = new Set<string>();
    for (const group of input.target.groups) {
        for (const file of group.files) {
            if (file.excluded || !sourceExtensionSupported(file.path)) continue;
            const key = keilPathKey(file.path);
            if (seen.has(key)) continue;
            seen.add(key);
            const plan = planSingleFileCompile({
                projectPath: input.projectPath, target: input.target, sourcePath: file.path, environment: input.environment
            });
            if (!plan.supported) throw new UnsupportedSingleFileCompile(plan.reason);
            records.push({
                directory: plan.cwd,
                file: plan.sourcePath,
                arguments: [plan.executable, ...plan.args]
            });
        }
    }
    for (const file of input.target.rte ?? []) {
        if (!sourceExtensionSupported(file.path)) continue;
        const key = keilPathKey(file.path);
        if (seen.has(key)) continue;
        seen.add(key);
        const plan = planSingleFileCompile({
            projectPath: input.projectPath, target: input.target, sourcePath: file.path, environment: input.environment
        });
        if (!plan.supported) throw new UnsupportedSingleFileCompile(plan.reason);
        records.push({ directory: plan.cwd, file: plan.sourcePath, arguments: [plan.executable, ...plan.args] });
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
    await mkdir(dirname(output), { recursive: true });
    const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.tmp`);
    try {
        await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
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
}, beforeWrite?: () => Promise<void>, beforeCommit?: () => void) {
    const records = compileCommandsForTarget(input);
    await writeCompilationDatabase(path, records, beforeWrite, beforeCommit);
    return records;
}
