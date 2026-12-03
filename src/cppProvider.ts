import { dirname } from 'path';
import { isDeepStrictEqual } from 'util';
import * as vscode from 'vscode';
import { CppToolsApi, CustomConfigurationProvider, getCppToolsApi, Version } from 'vscode-cpptools';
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


// Another extension (EIDE ships "cl.eide") can own the folder default provider. cpptools
// then ignores the Keil profile we just wrote, so every header reports unknown types such
// as uint32_t. Claim the folder default only for projects this extension configures.
async function claimDefaultProvider(folder: vscode.Uri, provider: string) {
    try {
        const config = vscode.workspace.getConfiguration('C_Cpp', folder);
        const inspect = config.inspect<string>('default.configurationProvider');
        const current = inspect?.workspaceFolderValue ?? inspect?.workspaceValue ?? inspect?.globalValue;
        if (current !== provider) {
            await config.update('default.configurationProvider', provider, vscode.ConfigurationTarget.WorkspaceFolder);
            await config.update('default.configurationProvider', provider, vscode.ConfigurationTarget.Workspace).then(undefined, () => undefined);
        }
    } catch {
        // Settings are best effort: a read-only folder must not fail the profile sync.
    }
}

// cpptools falls back to its "default.*" settings when a provider cannot answer for a
// file. Mirroring the profile there keeps IntelliSense working even when the provider
// handshake is delayed, the folder belongs to another workspace, or another extension
// still owns C_Cpp.default.configurationProvider.
async function mirrorDefaultSettings(folder: vscode.Uri, profile: CppProfile) {
    if (typeof vscode.workspace.getConfiguration !== 'function') return;
    const config = vscode.workspace.getConfiguration('C_Cpp', folder);
    const writes: Promise<void>[] = [];
    const put = (key: string, value: unknown) => {
        if (value === undefined) return;
        const inspect = config.inspect(key);
        const current = inspect?.workspaceFolderValue;
        if (isDeepStrictEqual(current, value)) return;
        writes.push(Promise.resolve(config.update(key, value, vscode.ConfigurationTarget.WorkspaceFolder)));
    };
    for (const key of ['includePath', 'defines', 'forcedInclude', 'compilerPath', 'compilerArgs', 'intelliSenseMode', 'cStandard', 'cppStandard']) {
        put(`default.${key}`, profile[key]);
    }
    const browse = profile.browse as { path?: unknown } | undefined;
    if (browse?.path) put('default.browse.path', browse.path);
    try {
        await Promise.all(writes);
    } catch {
        // A read-only folder must not fail the profile sync.
    }
}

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

export class KeilCppProvider implements CustomConfigurationProvider {
    // cpptools matches C_Cpp.default.configurationProvider and the configuration entry's
    // configurationProvider against this exact string, so it must equal the id we write.
    get name() { return this.extensionId; }
    private api?: CppToolsApi;
    private disposed = false;
    private connecting?: Promise<void>;
    private readonly configured = new Map<string, Profile>();
    private readonly selecting = new Set<Profile>();
    private readonly renameChecks = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly watcher?: vscode.Disposable;

    constructor(
        readonly extensionId: string,
        private readonly legacyHeader: string,
        private readonly targets: () => readonly CppTarget[],
        private readonly onProfileRenamed?: () => void
    ) {
        if (onProfileRenamed) {
            const watcher = vscode.workspace.createFileSystemWatcher('**/.vscode/c_cpp_properties.json', false, false, true);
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

    async connect() {
        if (!this.api && !this.disposed && !this.connecting) {
            this.connecting = this.register().finally(() => { this.connecting = undefined; });
        }
        await this.connecting;
    }

    private async register() {
        if (!vscode.extensions.getExtension('ms-vscode.cpptools')) {
            return;
        }
        const api = await getCppToolsApi(Version.v6);
        if (!api || this.disposed) {
            api?.dispose();
            return;
        }
        api.registerCustomConfigurationProvider(this);
        api.notifyReady(this);
        this.api = api;
    }

    changed() {
        this.api?.didChangeCustomConfiguration(this);
        this.api?.didChangeCustomBrowseConfiguration(this);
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
                const name = await writeCppProperties(folder, this.extensionId, profile, [], { onlyIfMissing: true, isCurrent });
                await claimDefaultProvider(folder, this.extensionId);
                await mirrorDefaultSettings(folder, profile);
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
                const name = await writeCppProperties(folder, this.extensionId, data, known);
                await claimDefaultProvider(folder, this.extensionId);
                await mirrorDefaultSettings(folder, data);
                if (name && previous?.name === name && isDeepStrictEqual(data, previous.data)) previous.known = known;
                else if (name) this.configured.set(key, { folder, name, data, known });
            })
        ]);
        checkProfileWrites(results);
    }

    async selectProfile() {
        const editorFolder = () => {
            const doc = vscode.window.activeTextEditor?.document;
            if (!doc || doc.uri.scheme !== 'file' || !['c', 'cpp', 'cuda-cpp'].includes(doc.languageId)) return;
            return vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString();
        };
        const folder = editorFolder();
        const configured = folder && this.configured.get(folder);
        if (!configured || this.selecting.has(configured) || !this.api) return;
        const stillCurrent = () => !this.disposed && folder === editorFolder() && configured === this.configured.get(folder);
        this.selecting.add(configured);
        try {
            for (const delay of [100, 150, 400, 800]) {
                await new Promise(resolve => setTimeout(resolve, delay));
                if (!stillCurrent()) return;
                // C/C++ switches folder clients asynchronously; a matching name can still belong to the previous folder.
                const active = await vscode.commands.executeCommand('cpptools.activeConfigName');
                if (!stillCurrent()) return;
                if (active !== configured.name) {
                    await vscode.commands.executeCommand('C_Cpp.ConfigurationSelect', configured.name);
                }
            }
        } finally {
            this.selecting.delete(configured);
        }
    }

    dispose() {
        this.disposed = true;
        this.watcher?.dispose();
        for (const timer of this.renameChecks.values()) clearTimeout(timer);
        this.renameChecks.clear();
        const api = this.api;
        this.api = undefined;
        api?.dispose();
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

    async canProvideConfiguration(uri: vscode.Uri) {
        return !!this.sourceProjection(uri);
    }

    async provideConfigurations(uris: vscode.Uri[]) {
        return uris.flatMap(uri => {
            const configuration = this.sourceProjection(uri)?.configuration;
            return configuration ? [{ uri, configuration }] : [];
        });
    }

    async canProvideBrowseConfiguration() {
        return this.targets().length > 0;
    }

    async provideBrowseConfiguration() {
        const current = this.targets()[0];
        return current ? this.browseConfiguration(current) : null;
    }

    private browseConfiguration(current: CppTarget) {
        const root = dirname(current.project.path);
        const env = this.environment(current);
        const { compilerPath, compilerArgs } = targetConfiguration(root, current.target, env);
        return { browsePath: browsePaths(root, current.target, env), compilerPath, compilerArgs };
    }

    async canProvideBrowseConfigurationsPerFolder() {
        return true;
    }

    async provideFolderBrowseConfiguration(uri: vscode.Uri) {
        const current = this.targets().find(item => projectCppFolders(item.project.path).some(folder => folder.toString() === uri.toString()));
        return current ? this.browseConfiguration(current) : { browsePath: [uri.fsPath] };
    }
}
