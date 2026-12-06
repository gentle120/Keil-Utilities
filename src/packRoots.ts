import { isAbsolute, join, resolve } from 'path';
import { keilPathKey } from './KeilProjectDocument';
import type { KeilInstallation } from './keilInstallation';

type PackTools = Pick<KeilInstallation, 'root' | 'iniDirectory'> | undefined;

function configured(configuredRoots: unknown, baseDirectory: string): string[] {
    if (!Array.isArray(configuredRoots)) return [];
    return configuredRoots
        .filter((value): value is string => typeof value === 'string' && !!value.trim())
        .map(value => value.trim())
        .map(value => isAbsolute(value) ? resolve(value) : resolve(baseDirectory, value));
}

function detected(tools: PackTools, env: NodeJS.ProcessEnv): string[] {
    const userPackBase = env.LOCALAPPDATA
        ?? (env.USERPROFILE ? join(env.USERPROFILE, 'AppData', 'Local') : undefined);
    return [
        env.CMSIS_PACK_ROOT,
        userPackBase && join(userPackBase, 'Arm', 'Packs'),
        ...(tools ? [tools.root, tools.iniDirectory].flatMap(base =>
            [join(base, 'ARM', 'PACK'), join(base, 'PACK')]) : [])
    ].filter((value): value is string => !!value && isAbsolute(value)).map(value => resolve(value));
}

function unique(values: readonly string[]): string[] {
    return [...new Map(values.map(value => [keilPathKey(value), value])).values()];
}

/** Roots for one project: relative entries are relative to the project directory. */
export function projectPackRoots(projectPath: string, configuredRoots: unknown,
    tools?: PackTools, env: NodeJS.ProcessEnv = process.env): string[] {
    return unique([...configured(configuredRoots, resolve(projectPath, '..')), ...detected(tools, env)]);
}

/** Roots for a workspace-scoped service: relative entries are relative to each workspace folder. */
export function workspacePackRoots(configuredRoots: unknown, workspaceFolders: readonly string[],
    env: NodeJS.ProcessEnv = process.env): string[] {
    const bases = workspaceFolders.length ? workspaceFolders : [process.cwd()];
    return unique([...bases.flatMap(base => configured(configuredRoots, base)), ...detected(undefined, env)]);
}
