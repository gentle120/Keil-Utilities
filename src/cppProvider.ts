import { dirname } from 'path';
import { isDeepStrictEqual } from 'util';
import * as vscode from 'vscode';
import { KeilControls, keilPathKey, KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import { CppProfile, cppPropertiesUri, hasRenamedCppProfile, writeCppProperties } from './cppProperties';
import { browsePaths, EditorEnvironment, sourceProjection, targetConfiguration } from './intellisense';
import { projectFolderContains, projectSourceRoot } from './projectRoots';
import type { EditorSourceProjection } from './sourceOptions';

export type CppTarget = {
    project: KeilProjectDocument;
    target: KeilTarget;
    configure?: boolean;
    tools: EditorEnvironment;
    toolsForTarget?: (target: KeilTarget) => EditorEnvironment;
};
type Profile = { folder: vscode.Uri; name: string; data: CppProfile; known: readonly CppProfile[] };

const workspaceFolderForPath = (path: string) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path))?.uri;

const CPP_PROVIDER_SETTING = 'C_Cpp.default.configurationProvider';

let channel: vscode.OutputChannel | undefined;
function trace(message: string) {
    if (!channel) {
        if (typeof vscode.window?.createOutputChannel !== 'function') return;
        channel = vscode.window.createOutputChannel('Keil Utility: C/C++');
    }
    channel.appendLine(new Date().toISOString().slice(11, 19) + ' ' + message);
}


// Another extension (EIDE ships "cl.eide") can own the folder default provider. cpptools
// keil-assistant's model: let cpptools read the generated c_cpp_properties.json directly.
// Any configurationProvider (ours included) makes cpptools ignore that file, and when the
// provider has not registered yet every header reports unknown types such as uint32_t.
// Dropping the key and putting our configuration first is deterministic.
// cpptools does not resolve <stdint.h> from includePath in every setup (no compilerPath =
// no built-in system includes), which leaves uint32_t undefined while everything else parses.

async function useFileConfiguration(folder: vscode.Uri) {
    try {
        const config = vscode.workspace.getConfiguration('C_Cpp', folder);
        const inspect = config.inspect<string>('default.configurationProvider');
        if (inspect?.workspaceFolderValue !== undefined) {
            await config.update('default.configurationProvider', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
        }
        const single = vscode.workspace.workspaceFolders?.length === 1;
        if (single && inspect?.workspaceValue !== undefined) {
            await config.update('default.configurationProvider', undefined, vscode.ConfigurationTarget.Workspace);
        }
    } catch {
        // Settings are best effort: a read-only folder must not fail the profile sync.
    }
}

const KEIL_CONFIG_NAME = /^Keil Utility(?: \(\d+\))?$/;

async function promoteKeilConfiguration(folder: vscode.Uri) {
    const uri = vscode.Uri.joinPath(folder, '.vscode', 'c_cpp_properties.json');
    try {
        const text = (await vscode.workspace.fs.readFile(uri)).toString().replace(/^\uFEFF/, '');
        const parsed = JSON.parse(text) as { configurations?: Array<{ name?: unknown }> };
        const list = parsed.configurations;
        if (!Array.isArray(list)) return;
        const index = list.findIndex(entry => typeof entry?.name === 'string' && KEIL_CONFIG_NAME.test(entry.name));
        if (index <= 0) return;
        const [entry] = list.splice(index, 1);
        list.unshift(entry);
        await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(parsed, undefined, 4) + '\n'));
    } catch {
        // A malformed file is reported by writeCppProperties; nothing to promote here.
    }
}

// cpptools falls back to its "default.*" settings when a provider cannot answer for a
// file. Mirroring the profile there keeps IntelliSense working even when the provider
// handshake is delayed, the folder belongs to another workspace, or another extension
// still owns C_Cpp.default.configurationProvider.

function projectCppFolders(project: string, folderForPath = workspaceFolderForPath) {
    const metadata = folderForPath(project);
    const root = projectSourceRoot(project);
    // If MDK-ARM has its own client, configure the board's source root without claiming a wider user root.
    const sources = root === dirname(project) ? undefined : folderForPath(root);
    const folders = metadata ? [metadata] : [];
    if (sources?.scheme === 'file' && keilPathKey(sources.fsPath) === keilPathKey(root) &&
        sources.toString() !== metadata?.toString()) folders.push(sources);
    return folders;
}

function checkProfileWrites(results: PromiseSettledResult<unknown>[]) {
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new Error(failures.map(String).join('\n'));
}

function oldProjection(target: KeilTarget): KeilTarget {
    const withoutArguments = (controls?: KeilControls) => controls && { ...controls, misc: undefined };
    return {
        ...target,
        projectIncludePath: undefined,
        controls: withoutArguments(target.controls),
        groups: target.groups.map(group => ({
            ...group,
            controls: withoutArguments(group.controls),
            files: group.files.map(file => ({ ...file, controls: withoutArguments(file.controls) }))
        }))
    };
}

export class KeilCppProvider {
    private disposed = false;
    private readonly configured = new Map<string, Profile>();
    private readonly renameChecks = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly watcher?: vscode.Disposable;

    constructor(
        readonly extensionId: string,
        private readonly legacyHeader: string,
        private readonly targets: () => readonly CppTarget[],
        private readonly onProfileRenamed?: () => void
    ) {
        if (onProfileRenamed) {
            const watcher = vscode.workspace.createFileSystemWatcher("**/.vscode/c_cpp_properties.json", false, false, true);
            const changed = (uri: vscode.Uri) => this.checkForRename(uri);
            this.watcher = vscode.Disposable.from(watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed));
        }
    }

    private checkForRename(uri: vscode.Uri) {
        if (this.disposed || !vscode.workspace.isTrusted || uri.scheme !== 'file') return;
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        const key = folder?.uri.toString();
        const profile = key && this.configured.get(key);
        if (!key || !profile || uri.toString() !== cppPropertiesUri(profile.folder).toString()) return;
        clearTimeout(this.renameChecks.get(key));
        this.renameChecks.set(key, setTimeout(() => {
            this.renameChecks.delete(key);
            if (this.disposed || this.configured.get(key) !== profile) return;
            void hasRenamedCppProfile(uri, this.extensionId, profile.known).then(renamed => {
                if (renamed && !this.disposed && vscode.workspace.isTrusted && this.configured.get(key) === profile) {
                    this.onProfileRenamed?.();
                }
            }, () => undefined);
        }, 180));
    }

    async prepareNewFolders(next: readonly vscode.Uri[], additions: readonly vscode.Uri[], targets: readonly CppTarget[],
        isCurrent: () => boolean) {
        if (this.disposed || !vscode.workspace.isTrusted) return;
        const remaining = new Set(additions.map(folder => folder.toString()));
        const candidates = next.filter(folder => folder.scheme === 'file').sort((a, b) => b.fsPath.length - a.fsPath.length);
        const plannedFolder = (path: string) => candidates.find(folder => projectFolderContains(folder.fsPath, path));
        const writes = targets.flatMap(current => {
            if (current.configure === false) return [];
            const folders = projectCppFolders(current.project.path, plannedFolder).filter(folder => remaining.delete(folder.toString()));
            if (!folders.length) return [];
            const profile = this.profileData(current);
            return folders.map(async folder => {
                const name = await writeCppProperties(folder, this.extensionId, profile, [], { onlyIfMissing: true, isCurrent, embedProvider: false });
                await useFileConfiguration(folder);
                await promoteKeilConfiguration(folder);
                return name;
            });
        });
        checkProfileWrites(await Promise.allSettled(writes));
    }

    async syncProperties() {
        if (this.disposed || !vscode.workspace.isTrusted) return;
        const desired = new Map<string, { folder: vscode.Uri; targets: CppTarget[] }>();
        for (const current of this.targets()) {
            if (current.configure === false) continue;
            for (const folder of projectCppFolders(current.project.path)) {
                if (folder.scheme !== 'file') continue;
                const key = folder.toString();
                const grouped = desired.get(key);
                if (grouped) grouped.targets.push(current);
                else desired.set(key, { folder, targets: [current] });
            }
        }
        const results = await Promise.allSettled([
            ...[...this.configured].filter(([key]) => !desired.has(key)).map(async ([key, profile]) => {
                await writeCppProperties(profile.folder, this.extensionId, undefined, profile.known);
                this.configured.delete(key);
            }),
            ...[...desired].map(async ([key, { folder, targets }]) => {
                const [current] = targets;
                const data = this.profileData(current);
                const known = [data];
                for (const row of targets) {
                    const rowData = row === current ? data : this.profileData(row);
                    if (row !== current) known.push(rowData);
                    for (const target of row.project.targets) {
                        const projected = target === row.target ? rowData : this.profileData(row, target);
                        if (target !== row.target) known.push(projected);
                        if (target.toolchain === 'AC5' && projected.forcedInclude) {
                            const { forcedInclude, ...beforeArmccHeader } = projected;
                            known.push(beforeArmccHeader);
                        }
                        // Recognize entries renamed by C/C++ Runner before the native projection changed.
                        known.push(this.profileData(row, target, true));
                    }
                }
                const previous = this.configured.get(key);
                if (previous && !isDeepStrictEqual(data, previous.data)) known.push(previous.data);
                const base = data as CppProfile;
                const effective: CppProfile = base;
                const name = await writeCppProperties(folder, this.extensionId, effective, known, { embedProvider: false });
                await useFileConfiguration(folder);
                await promoteKeilConfiguration(folder);
                if (name && previous?.name === name && isDeepStrictEqual(effective, previous.data)) previous.known = known;
                else if (name) this.configured.set(key, { folder, name, data: effective, known });
            })
        ]);
        checkProfileWrites(results);
    }

    dispose() {
        this.disposed = true;
        this.watcher?.dispose();
        for (const timer of this.renameChecks.values()) clearTimeout(timer);
        this.renameChecks.clear();
    }

    private environment(current: CppTarget, target = current.target) {
        const tools = target === current.target ? current.tools : current.toolsForTarget?.(target) ?? {};
        return {
            ...tools,
            armclang: vscode.workspace.isTrusted ? tools.armclang : undefined,
            legacyHeader: this.legacyHeader
        };
    }

    private profileData(current: CppTarget, target = current.target, legacy = false): CppProfile {
        const root = dirname(current.project.path);
        const env = this.environment(current, target);
        const projected = legacy ? oldProjection(target) : target;
        return {
            ...targetConfiguration(root, projected, legacy ? { ...env, armclang: undefined, armccHeader: undefined } : env),
            ...(legacy && env.armclang && { compilerPath: env.armclang, compilerArgs: ['--target=arm-arm-none-eabi'] }),
            cStandard: target.product === 'ARM' ? 'c11' : 'c89', cppStandard: 'c++17',
            browse: { path: browsePaths(root, projected, env), limitSymbolsToIncludedHeaders: true }
        };
    }

    sourceProjection(uri: vscode.Uri): EditorSourceProjection | undefined {
        if (uri.scheme !== 'file') return;
        const targets = this.targets();
        const forTarget = (current: CppTarget, explicitOnly = false, fallbackRoot?: string) => {
            const project = current.project.path;
            const projection = sourceProjection(dirname(project), current.target, uri.fsPath,
                this.environment(current), explicitOnly, fallbackRoot);
            return projection && { ...projection, projectPath: project, targetName: current.target.name };
        };
        // The controller lists the active target first; workspace folder priority only breaks heuristic ties.
        for (const current of targets) {
            const projection = forTarget(current, true);
            if (projection) return projection;
        }
        const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.toString();
        const local = folder ? targets.filter(current =>
            projectCppFolders(current.project.path).some(root => root.toString() === folder)) : [];
        const ordered = local.length ? [...local, ...targets.filter(item => !local.includes(item))] : targets;
        for (const current of ordered) {
            const projection = forTarget(current);
            if (projection) return projection;
        }
        // Claim standalone headers beside MDK-ARM only after all native include paths have been considered.
        for (const current of ordered) {
            const project = current.project.path;
            const fallbackRoot = projectSourceRoot(project);
            if (fallbackRoot === dirname(project)) continue;
            const projection = forTarget(current, false, fallbackRoot);
            if (projection) return projection;
        }
    }

}

// Diagnostics for the "why is everything red" case: cpptools gives no error when a
// configuration points at folders that no longer exist, so print what it will read.
export async function intellisenseReport(folder: vscode.Uri): Promise<string[]> {
    const uri = vscode.Uri.joinPath(folder, '.vscode', 'c_cpp_properties.json');
    const lines: string[] = [];
    try {
        const parsed = JSON.parse((await vscode.workspace.fs.readFile(uri)).toString().replace(/^\uFEFF/, '')) as {
            configurations?: Array<Record<string, unknown>>;
        };
        const list = parsed.configurations ?? [];
        lines.push(`file: ${uri.fsPath}`);
        lines.push(`configurations: ${list.map(entry => String(entry.name)).join(' | ') || '(none)'}`);
        const active = list[0];
        if (!active) return lines;
        const includes = Array.isArray(active.includePath) ? active.includePath as string[] : [];
        lines.push(`active (first): ${String(active.name)}`);
        lines.push(`includePath: ${includes.length}`);
        for (const entry of includes) {
            const exists = await vscode.workspace.fs.stat(vscode.Uri.file(entry)).then(() => true, () => false);
            lines.push(`  ${exists ? 'ok  ' : 'MISS'} ${entry}`);
        }
        const forced = Array.isArray(active.forcedInclude) ? active.forcedInclude as string[] : [];
        for (const entry of forced) {
            const exists = await vscode.workspace.fs.stat(vscode.Uri.file(entry)).then(() => true, () => false);
            lines.push(`  ${exists ? 'ok  ' : 'MISS'} forced ${entry}`);
        }
        lines.push(`compilerPath: ${String(active.compilerPath ?? '(none)')}`);
        lines.push(`intelliSenseMode: ${String(active.intelliSenseMode ?? '(default)')}`);
    } catch (error) {
        lines.push(`cannot read ${uri.fsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const setting = vscode.workspace.getConfiguration('C_Cpp', folder).inspect('default.configurationProvider');
    lines.push(`C_Cpp.default.configurationProvider: ${JSON.stringify(setting?.workspaceFolderValue ?? setting?.workspaceValue ?? setting?.globalValue ?? null)}`);
    return lines;
}
