import { execFile } from 'child_process';
import { resolve } from 'path';
import type { KeilTarget } from './KeilProjectDocument';

const macroName = /^__[A-Za-z_]\w*$/;
const armccMacroName = /^__(?:CC_ARM|ARMCC_VERSION|TARGET_[A-Z0-9_]+|ARM_[A-Z0-9_]+|APCS_[A-Z0-9_]+|sizeof_[A-Za-z0-9_]+|SOFTFP__|HARD__|VFP[A-Z0-9_]*|thumb(?:__)?|arm(?:__)?|t32__|a32__)$/;
const macroValue = /^(?:[A-Za-z_]\w*|(?:0[xX][\da-fA-F]+|\d+)[uUlL]*)$/;
const optionValuePattern = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/;
const queryTimeoutMs = 5000;
const maxOutputBytes = 1024 * 1024;

type MacroTarget = Pick<KeilTarget, 'cpu' | 'armCpu' | 'controls'>
    & Partial<Pick<KeilTarget, 'compilerVersionCode'>>;
export type ArmccMacroRunner = (executable: string, args: string[]) => Promise<string>;
export interface ArmccMacroQueryOptions {
    shell: false;
    windowsHide: true;
    timeout: number;
    maxBuffer: number;
}
export type ArmccMacroQueryRunner = (
    executable: string,
    args: string[],
    options: ArmccMacroQueryOptions
) => Promise<string>;

function normalizeOptionValue(value: string | undefined): string | undefined {
    const normalized = value?.trim().replace(/^(['"])(.*)\1$/, '$2');
    return normalized && optionValuePattern.test(normalized) ? normalized : undefined;
}

function targetCpu(value: string | undefined): string | undefined {
    if (!value) return;
    const wrapped = /\b(?:CPU|CPUTYPE)\s*\(\s*(?:"([^"]+)"|'([^']+)'|([^) \t]+))\s*\)/i.exec(value);
    return normalizeOptionValue(wrapped?.[1] ?? wrapped?.[2] ?? wrapped?.[3] ?? value);
}

function optionFromMisc(input: string | undefined, name: 'cpu' | 'fpu'): { found: boolean; value?: string } {
    const tokens = input?.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]+/g) ?? [];
    let found = false;
    let value: string | undefined;
    for (let index = 0; index < tokens.length; index++) {
        const match = /^--(cpu|fpu)(?:=(.*))?$/i.exec(tokens[index]);
        if (match?.[1].toLowerCase() !== name) continue;
        found = true;
        const candidate = match[2] ?? tokens[++index];
        value = normalizeOptionValue(candidate);
    }
    return { found, value };
}

function queryArguments(target: MacroTarget, separateFpu = false): string[] | undefined {
    const cpuOption = optionFromMisc(target.controls?.misc, 'cpu');
    const cpu = cpuOption.found ? cpuOption.value : targetCpu(target.armCpu) ?? targetCpu(target.cpu);
    if (!cpu) return;
    const fpuOption = optionFromMisc(target.controls?.misc, 'fpu');
    if (fpuOption.found && !fpuOption.value) return;
    return [
        '--list_macros', '--cpu', cpu,
        ...(fpuOption.value ? (separateFpu ? ['--fpu', fpuOption.value] : [`--fpu=${fpuOption.value}`]) : [])
    ];
}

export function parseArmccMacroOutput(output: string): string[] {
    const definitions = new Map<string, string>();
    for (const line of output.split(/\r?\n/)) {
        const match = /^\s*#\s*define\s+([A-Za-z_]\w*)(?:\s+(.*?))?\s*$/.exec(line);
        if (!match || !macroName.test(match[1]) || !armccMacroName.test(match[1])) continue;
        const value = match[2]?.trim();
        if (value && !macroValue.test(value)) continue;
        if (definitions.has(match[1])) continue;
        definitions.set(match[1], value ? `${match[1]}=${value}` : match[1]);
    }
    return [...definitions.values()];
}

const queryOptions: ArmccMacroQueryOptions = {
    shell: false,
    windowsHide: true,
    timeout: queryTimeoutMs,
    maxBuffer: maxOutputBytes
};

function runArmcc(executable: string, args: string[], options: ArmccMacroQueryOptions = queryOptions): Promise<string> {
    return new Promise((resolveOutput, reject) => {
        const child = execFile(executable, args, {
            shell: options.shell,
            windowsHide: options.windowsHide,
            timeout: options.timeout,
            maxBuffer: options.maxBuffer
        }, (error, stdout) => {
            if (error) reject(error);
            else resolveOutput(stdout);
        });
        child.stdin?.end();
    });
}

function cachePath(executable: string): string {
    return resolve(executable).replace(/\\/g, '/').toLowerCase();
}

export function createArmccMacroQuery(run: ArmccMacroQueryRunner = runArmcc) {
    const cache = new Map<string, Promise<string[]>>();
    return async (executable: string, target: MacroTarget): Promise<string[]> => {
        const args = queryArguments(target, true);
        if (!args) return [];
        const key = `${cachePath(executable)}\0${target.compilerVersionCode ?? ''}\0${args.join('\0')}`;
        const cached = cache.get(key);
        if (cached) return [...await cached];

        const pending = run(executable, args, queryOptions).then(output => {
            const definitions = parseArmccMacroOutput(output);
            if (!definitions.length) cache.delete(key);
            return definitions;
        }).catch(() => {
            cache.delete(key);
            return [];
        });
        cache.set(key, pending);
        return [...await pending];
    };
}

export function createArmccMacroResolver(run: ArmccMacroRunner = runArmcc) {
    const cache = new Map<string, Promise<string[]>>();
    return async (executable: string, target: MacroTarget): Promise<string[]> => {
        const args = queryArguments(target);
        if (!args) return [];
        const key = `${cachePath(executable)}\0${target.compilerVersionCode ?? ''}\0${args.join('\0')}`;
        const cached = cache.get(key);
        if (cached) return [...await cached];

        const pending = run(executable, args).then(output => {
            const definitions = parseArmccMacroOutput(output);
            if (!definitions.length) cache.delete(key);
            return definitions;
        }).catch(() => {
            cache.delete(key);
            return [];
        });
        cache.set(key, pending);
        return [...await pending];
    };
}

export const queryArmccCompilerDefines = createArmccMacroResolver();
