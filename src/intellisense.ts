import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { KeilControls, KeilTarget, keilPathKey, resolveKeilPath, targetSourceEntry } from './KeilProjectDocument';
import { includeDirectoryLines } from './settingsPaths';
import { editorStandard } from './compilerOptions';

export interface EditorEnvironment {
    toolchainInclude?: string;
    deviceInclude?: string;
    vendorInclude?: string;
    compilerExecutable?: string;
    compilerDefines?: string[];
    armclang?: string;
    ac5EditorProbe?: string;
    legacyHeader?: string;
    armccHeader?: string;
    cmsis?: {
        includePath?: string[];
        defines?: string[];
        forcedInclude?: string[];
    };
    extraDefines?: string[];
}

export interface SourceFileConfiguration {
    includePath?: string[];
    defines?: string[];
    compilerPath?: string;
    compilerArgs?: string[];
    forcedInclude?: string[];
    intelliSenseMode?: string;
    standard?: string;
}

export interface SourceConfigurationProjection {
    configuration: SourceFileConfiguration;
    group?: { index: number; name: string; fileIndex: number };
}

interface NativeSourceProjection extends SourceConfigurationProjection {
    undefinedNames: ReadonlySet<string>;
}

const macroName = /^[A-Za-z_]\w*/;

function macros(input: string): string[] {
    const result: string[] = [];
    let start = 0;
    let quote = '';
    let depth = 0;
    function push(end: number) {
        const entry = input.slice(start, end).trim().replace(/\s*=\s*/, '=');
        if (macroName.test(entry)) {
            result.push(entry);
        }
    }
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (quote) {
            if (char === '\\') {
                i++;
            } else if (char === quote) {
                quote = '';
            }
        } else if (char === '"' || char === '\'') {
            quote = char;
        } else if (char === '(') {
            depth++;
        } else if (char === ')') {
            depth = Math.max(0, depth - 1);
        } else if (!depth && (char === ',' || /\s/.test(char))) {
            if (char !== ',' && (input.slice(start, i).trimEnd().endsWith('=') || input.slice(i).trimStart().startsWith('='))) {
                continue;
            }
            push(i);
            start = i + 1;
        }
    }
    push(input.length);
    return result;
}

function includePaths(root: string, paths: string[]): string[] {
    return paths.filter(entry => entry && !/[$%*?\u0000-\u001f]/.test(entry))
        .map(entry => resolveKeilPath(root, entry));
}

function configuredPaths(input: string | undefined) {
    return includeDirectoryLines(input ?? '').map(entry => entry.replace(/^"(.*)"$/, '$1'));
}

function nativeArguments(input: string): string[] {
    const args: string[] = [];
    let quote = '';
    let value = '';
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (char === '\\' && quote !== "'") {
            let end = i;
            while (input[end] === '\\') end++;
            const count = end - i;
            // A Windows backslash only escapes a quote when it is part of the run immediately before it.
            if (input[end] === '"') {
                value += '\\'.repeat(Math.floor(count / 2));
                if (count % 2) value += '"';
                else quote = quote ? '' : '"';
                i = end;
            } else {
                value += input.slice(i, end);
                i = end - 1;
            }
        } else if (char === quote) {
            quote = '';
        } else if (!quote && (char === '"' || char === "'")) {
            quote = char;
        } else if (!quote && /\s/.test(char)) {
            if (value) args.push(value);
            value = '';
        } else {
            value += char;
        }
    }
    if (value && !quote) args.push(value);
    return args;
}

function* legacyDirectives(input: string) {
    const directives = /\b([a-z]\w*)\s*\(/gi;
    const tokens = /"[^"]*"|'[^']*'|[()]/g;
    for (let directive; (directive = directives.exec(input));) {
        const start = directives.lastIndex;
        tokens.lastIndex = start;
        let depth = 1;
        for (let token; (token = tokens.exec(input));) {
            if (token[0] === '(') depth++;
            if (token[0] !== ')' || --depth) continue;
            directives.lastIndex = tokens.lastIndex;
            yield { name: directive[1].toUpperCase(), value: input.slice(start, token.index) };
            break;
        }
        if (depth) return;
    }
}

function armCpuName(value: string | undefined): string | undefined {
    const cpu = value?.trim().replace(/^"(.*)"$/, '$1').toLowerCase()
        .replace(/\.fp(?:\.(?:sp|dp))?$/, '')
        .replace(/^cortex-m0\+(?=\+|$)/, 'cortex-m0plus');
    if (cpu && /^(?:cortex-[mar]\d+[a-z]*|arm(?:7|9|10|11)[a-z0-9-]*)(?:\+[a-z][a-z0-9]*)*$/.test(cpu)) {
        return cpu;
    }
}

type ArmOption = 'target' | 'cpu' | 'arch' | 'fpu' | 'floatAbi' | 'instructionSet';

export function projectedControls(root: string, controls: KeilControls | undefined, arm: boolean) {
    const includes = configuredPaths(controls?.includePath);
    const argumentIncludes: string[] = [];
    const defines = macros(controls?.define ?? '').map(value => ({ value, undefine: false }));
    defines.push(...macros(controls?.undefine ?? '').map(value => ({ value, undefine: true })));
    const options = new Map<ArmOption, string>();
    if (!arm) {
        for (const { name, value } of legacyDirectives(controls?.misc ?? '')) {
            if (name === 'INCDIR') argumentIncludes.push(...configuredPaths(value));
            if (name === 'DEFINE' || name === 'DF') {
                defines.push(...macros(value).map(value => ({ value, undefine: false })));
            }
        }
    } else {
        const args = nativeArguments(controls?.misc ?? '');
        for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            const preprocessor = /^-([DIU])(.*)$/.exec(arg);
            const nextValue = () => args[i + 1] && !args[i + 1].startsWith('-') ? args[++i] : undefined;
            if (preprocessor) {
                const value = preprocessor[2] || nextValue();
                if (!value) continue;
                if (preprocessor[1] === 'I') {
                    if (value !== '-' && !/["<>|]/.test(value)) argumentIncludes.push(value);
                } else if (macroName.test(value)) {
                    defines.push({ value, undefine: preprocessor[1] === 'U' });
                }
                continue;
            }
            if (arg === '-mthumb' || arg === '-marm') {
                options.set('instructionSet', arg);
                continue;
            }
            const flag = /^(--target|-target|--cpu|-mcpu|-march|-mfpu|-mfloat-abi)(?:=(.+))?$/.exec(arg);
            if (!flag) continue;
            const value = (flag[2] ?? nextValue())?.toLowerCase();
            if (!value) continue;
            switch (flag[1]) {
                case '-target': case '--target':
                    if (/^(?:arm|thumb|(?:arm|thumb)v\d[\w.]*|aarch64)(?:-arm)?-none-(?:eabi(?:hf)?|elf)$/.test(value)) {
                        options.set('target', value);
                    }
                    break;
                case '--cpu': case '-mcpu': {
                    const cpu = armCpuName(value);
                    if (cpu) options.set('cpu', cpu);
                    break;
                }
                case '-march':
                    if (/^armv\d[a-z0-9.+-]*$/.test(value)) options.set('arch', value);
                    break;
                case '-mfpu':
                    if (/^[a-z][a-z0-9.+-]*$/.test(value)) options.set('fpu', value);
                    break;
                case '-mfloat-abi':
                    if (/^(?:soft|softfp|hard)$/.test(value)) options.set('floatAbi', value);
                    break;
            }
        }
    }
    const declaredPaths = includePaths(root, includes);
    const argumentPaths = includePaths(root, argumentIncludes);
    return { paths: [...declaredPaths, ...argumentPaths], declaredPaths, argumentPaths, defines, options };
}

function uniquePaths(paths: string[]): string[] {
    const entries = new Map<string, string>();
    for (const file of paths) {
        const key = keilPathKey(file);
        if (!entries.has(key)) {
            entries.set(key, file);
        }
    }
    return [...entries.values()];
}

function targetIncludes(root: string, target: KeilTarget, paths: string[]): string[] {
    return [root, ...paths, ...(target.rte?.length
        ? [join(root, 'RTE', `_${target.name.replace(/[\\/:*?"<>|\s]/g, '_')}`), ...target.rte.map(file => dirname(file.path))]
        : [])];
}

function systemIncludes(root: string, target: KeilTarget, env: EditorEnvironment) {
    return [
        ...includePaths(root, configuredPaths(target.projectIncludePath)),
        ...(env.toolchainInclude ? [env.toolchainInclude] : []),
        ...(env.deviceInclude ? [env.deviceInclude] : []),
        ...(env.vendorInclude ? [env.vendorInclude] : [])
    ];
}

export function browsePaths(root: string, target: KeilTarget, env: EditorEnvironment): string[] {
    const paths = (controls?: KeilControls) => controls ? projectedControls(root, controls, target.product === 'ARM').paths : [];
    return uniquePaths([
        ...targetIncludes(root, target, paths(target.controls)),
        ...target.groups.flatMap(group => [...paths(group.controls),
            ...group.files.flatMap(file => [dirname(file.path), ...paths(file.controls)])]),
        ...systemIncludes(root, target, env)
    ]);
}

function resolvedArmCpu(target: KeilTarget, options: ReadonlyMap<ArmOption, string>): string | undefined {
    const deviceCpu = /\bCPU(?:TYPE)?\s*\(\s*"?([\w+-]+)"?\s*\)/i.exec(target.cpu ?? '')?.[1];
    return options.get('cpu') ?? (armCpuName(deviceCpu ?? target.cpu) ?? armCpuName(target.armCpu));
}

function ac5FallbackDefines(cpu: string | undefined, includeGnu = true): string[] {
    const core = cpu?.replace(/\+.*$/, '');
    let archMacro: string | undefined;
    if (core === 'cortex-m0' || core === 'cortex-m0plus' || core === 'cortex-m1') archMacro = '__ARM_ARCH_6M__=1';
    else if (core === 'cortex-m3') archMacro = '__ARM_ARCH_7M__=1';
    else if (core === 'cortex-m4' || core === 'cortex-m7') archMacro = '__ARM_ARCH_7EM__=1';
    else if (core === 'cortex-m23') archMacro = '__ARM_ARCH_8M_BASE__=1';
    else if (core === 'cortex-m33' || core === 'cortex-m35p' || core === 'cortex-m55' || core === 'cortex-m85') {
        archMacro = '__ARM_ARCH_8M_MAIN__=1';
    }
    if (!archMacro) return [];
    // Only synthesize GCC/architecture compatibility macros for known Cortex-M cores
    // when ArmClang is unavailable to supply real built-in definitions.
    return includeGnu ? ['__GNUC__=4', '__GNUC_MINOR__=2', archMacro] : [archMacro];
}

function armCompilerArguments(target: KeilTarget, options: ReadonlyMap<ArmOption, string>, undefinedNames: ReadonlySet<string>) {
    const triple = options.get('target') ?? 'arm-arm-none-eabi';
    const arch = options.get('arch');
    const preciseTriple = /^(?:aarch64|(?:arm|thumb)v\d)/.test(triple);
    const cpu = options.get('cpu') ?? (arch || preciseTriple ? undefined : resolvedArmCpu(target, options));
    if (!cpu && !arch && !preciseTriple) return;
    const fpu = options.get('fpu');
    const floatAbi = options.get('floatAbi');
    const instructionSet = options.get('instructionSet');
    return [
        `--target=${triple}`, ...(cpu ? [`-mcpu=${cpu}`] : []), ...(arch ? [`-march=${arch}`] : []),
        ...(fpu ? [`-mfpu=${fpu}`] : []), ...(floatAbi ? [`-mfloat-abi=${floatAbi}`] : []),
        ...(instructionSet ? [instructionSet] : []), ...[...undefinedNames].map(name => `-U${name}`)
    ];
}

function configuration(root: string, target: KeilTarget, env: EditorEnvironment,
    overrides: (KeilControls | undefined)[]): NativeSourceProjection {
    const definitions = new Map<string, string>();
    const undefinedNames = new Set<string>();
    const armOptions = new Map<ArmOption, string>();
    if (target.product !== 'ARM') {
        // Cx51 library headers compare the compiler macro with a version number
        // (#if __C251__ >= 200), so a bare define selects the oldest branch.
        // C51 V9.60 and C251 V5.60 encode their version as version * 100.
        const version = target.product === 'C51' ? 960 : 560;
        definitions.set(`__${target.product}__`, `__${target.product}__=${version}`);
        // Keil Assistant compatibility: sources often guard interrupt keywords with these names.
        definitions.set(`__VSCODE_${target.product}__`, `__VSCODE_${target.product}__`);
    }
    if (target.rte?.length) {
        definitions.set('_RTE_', '_RTE_');
    }
    if (target.product === 'ARM' && target.toolchain === 'AC5') {
        definitions.set('__CC_ARM', '__CC_ARM=1');
        if (/^\d{7}$/.test(target.compilerVersionCode ?? '')) {
            definitions.set('__ARMCC_VERSION', `__ARMCC_VERSION=${target.compilerVersionCode}`);
        }
        for (const value of env.compilerDefines ?? []) {
            const name = macroName.exec(value)?.[0];
            if (name) definitions.set(name, value);
        }
    }
    if (target.product === 'ARM' && target.nativeArmOptions?.useUlib === '1') {
        definitions.set('__MICROLIB', '__MICROLIB');
    }
    const [base, ...additional] = [target.controls, ...overrides].map(controls => projectedControls(root, controls, target.product === 'ARM'));
    for (const config of [base, ...additional]) {
        for (const { value, undefine } of config.defines) {
            const name = macroName.exec(value)![0];
            if (undefine) {
                definitions.delete(name);
                undefinedNames.add(name);
            } else {
                definitions.set(name, value);
                undefinedNames.delete(name);
            }
        }
        for (const [name, value] of config.options) armOptions.set(name, value);
    }
    const ac5Clang = target.product === 'ARM' && target.toolchain === 'AC5';
    // C/C++ can misparse Cortex-M headers with no compiler probe. Use ArmClang
    // for editor built-ins only, and keep the original ARMCC runtime headers.
    const probe = ac5Clang && env.toolchainInclude ? env.ac5EditorProbe : target.toolchain === 'AC6' ? env.armclang : undefined;
    let compilerArgs = probe ? armCompilerArguments(target, armOptions, undefinedNames) : undefined;
    if (ac5Clang && compilerArgs) {
        compilerArgs = compilerArgs.some(arg => arg.startsWith('-mcpu=cortex-m'))
            ? [...compilerArgs, ...(armOptions.has('instructionSet') ? [] : ['-mthumb']), '-U__CC_ARM', '-U__ARMCC_VERSION']
            : undefined;
    }
    const forcedInclude = target.product !== 'ARM' ? env.legacyHeader
        : target.toolchain === 'AC5' && env.toolchainInclude ? env.armccHeader : undefined;
    const cmsisIncludes = env.cmsis?.includePath ?? [];
    const cmsisDefines = (env.cmsis?.defines ?? []).filter(value => {
        const name = macroName.exec(value)?.[0];
        return !name || (!definitions.has(name) && !undefinedNames.has(name));
    });
    const clangArmTarget = target.product === 'ARM' &&
        (target.toolchain === 'AC5' || target.toolchain === 'AC6');
    // __CC_ARM selects ARMCC5 code under Clang; AC6 still needs __ARMCC_VERSION for ArmClang branches.
    const baseDefines = [...definitions.values(), ...cmsisDefines].filter(value => {
        const name = macroName.exec(value)?.[0];
        return !clangArmTarget || (name !== '__CC_ARM' && (!ac5Clang || name !== '__ARMCC_VERSION'));
    });
    const includeGnu = !definitions.has('__GNUC__') && !undefinedNames.has('__GNUC__')
        && !cmsisDefines.some(entry => macroName.exec(entry)?.[0] === '__GNUC__');
    const fallbackDefines = ac5Clang && env.toolchainInclude && !compilerArgs
        ? ac5FallbackDefines(resolvedArmCpu(target, armOptions), includeGnu).filter(value => {
            const name = macroName.exec(value)?.[0];
            return !!name && !definitions.has(name) && !undefinedNames.has(name)
                && !cmsisDefines.some(entry => macroName.exec(entry)?.[0] === name);
        })
        : [];
    const defines = [...baseDefines, ...fallbackDefines];
    const extraDefinePattern = /^([A-Za-z_]\w*(?:\s*\(\s*(?:[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*(?:\s*,\s*\.\.\.)?|\.\.\.)?\s*\))?)(?:\s*=\s*(.*))?$/;
    for (const raw of env.extraDefines ?? []) {
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) continue;
        const match = extraDefinePattern.exec(trimmed);
        if (!match) continue;
        const value = match[2] !== undefined ? `${match[1]}=${match[2]}` : match[1];
        const name = macroName.exec(value)?.[0];
        if (!name) continue;
        const existing = defines.findIndex(entry => macroName.exec(entry)?.[0] === name);
        if (existing >= 0) defines[existing] = value;
        else defines.push(value);
    }
    const cmsisForced = env.cmsis?.forcedInclude ?? [];
    const lastSourceScope = overrides.reduce((last, controls, index) => controls ? index : last, -1);
    // C251 replaces group include paths at file scope but still appends target paths and inherited INCDIR arguments.
    const nativeIncludes = target.product === 'C251' ? targetIncludes(root, target, [
        ...(lastSourceScope < 0 ? [] : additional[lastSourceScope].declaredPaths),
        ...base.declaredPaths, ...[base, ...additional].flatMap(config => config.argumentPaths)
    ]) : [...targetIncludes(root, target, base.paths), ...additional.flatMap(config => config.paths)];
    return {
        undefinedNames,
        configuration: {
            includePath: uniquePaths([
                ...nativeIncludes, ...cmsisIncludes,
                ...systemIncludes(root, target, env)
            ]),
            defines,
            compilerPath: compilerArgs ? probe : '',
            ...(compilerArgs && { compilerArgs }),
            intelliSenseMode: target.product !== 'ARM' ? 'gcc-x86'
                : armOptions.get('target')?.startsWith('aarch64') ? 'clang-arm64' : 'clang-arm',
            ...((forcedInclude || cmsisForced.length) && {
                forcedInclude: uniquePaths([...(forcedInclude ? [forcedInclude] : []), ...cmsisForced])
            })
        }
    };
}

export function targetConfiguration(root: string, target: KeilTarget, env: EditorEnvironment): SourceFileConfiguration {
    return configuration(root, target, env, []).configuration;
}

function projectSource(root: string, target: KeilTarget, uri: string, env: EditorEnvironment,
    explicitOnly: boolean, fallbackRoot?: string): NativeSourceProjection | undefined {
    const key = keilPathKey(uri);
    const entry = targetSourceEntry(target, uri);
    const source = entry?.file;
    const rte = target.rte?.find(file => keilPathKey(file.path) === key);
    const extension = extname(uri).toLowerCase();
    const header = ['.h', '.hpp', '.hxx', '.hh', '.inl', '.inc'].includes(extension);
    if (!header && !['.c', '.cpp', '.cxx', '.cc'].includes(extension)) return;
    if (!source && !rte && (explicitOnly || !header || !(fallbackRoot ? [fallbackRoot] : browsePaths(root, target, env)).some(folder => {
        const child = relative(folder, resolve(uri));
        return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
    }))) return;
    const overrides = [entry?.group.controls, source?.controls];
    const { configuration: config, undefinedNames } = configuration(root, target, env, overrides);
    const cpp = ['.cpp', '.cxx', '.cc', '.hpp', '.hxx', '.hh'].includes(extension);
    const standard = target.product === 'ARM' ? editorStandard(target, cpp, overrides) : 'c89';
    return {
        undefinedNames,
        configuration: standard ? { ...config, standard } : config,
        ...(entry && { group: { index: entry.groupIndex, name: entry.group.name, fileIndex: entry.fileIndex } })
    };
}

export function nativeSourceProjection(root: string, target: KeilTarget, uri: string,
    env: EditorEnvironment): NativeSourceProjection | undefined {
    return projectSource(root, target, uri, env, true);
}

export function sourceProjection(root: string, target: KeilTarget, uri: string, env: EditorEnvironment = {},
    explicitOnly = false, fallbackRoot?: string): SourceConfigurationProjection | undefined {
    const projected = projectSource(root, target, uri, env, explicitOnly, fallbackRoot);
    if (!projected) return;
    const { configuration, group } = projected;
    return { configuration, ...(group && { group }) };
}

export function sourceConfiguration(root: string, target: KeilTarget, uri: string, env: EditorEnvironment = {},
    explicitOnly = false): SourceFileConfiguration | undefined {
    return sourceProjection(root, target, uri, env, explicitOnly)?.configuration;
}
