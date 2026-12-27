import { dirname } from 'path';
import { isDeepStrictEqual } from 'util';
import * as vscode from 'vscode';
import { KeilControls, keilPathKey, KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import { CppProfile, cppProfile, cppProfileFolder, cppPropertiesUri, cppWorkspaceFolderVariable, hasRenamedCppProfile,
    isKeilProfile, isLegacyKeilProvider, readCppProfiles, writeCppProperties } from './cppProperties';
import { diagnoseIntellisense, type DoctorText } from './features/intellisenseDoctor';
import { browsePaths, EditorEnvironment, SourceFileConfiguration, sourceProjection, targetConfiguration } from './intellisense';
import { projectFolderContains, projectSourceRoot } from './projectRoots';
import type { EditorSourceProjection } from './sourceOptions';
import { editorStandard } from './compilerOptions';

export type CppTarget = {
    project: KeilProjectDocument;
    target: KeilTarget;
    configure?: boolean;
    tools: EditorEnvironment;
    toolsForTarget?: (target: KeilTarget) => EditorEnvironment;
};
type Profile = {
    folder: vscode.Uri;
    name: string;
    data: CppProfile;
    known: readonly CppProfile[];
    providerRegistered: boolean;
};
type CppToolsConfiguration = SourceFileConfiguration & {
    includePath: string[];
    defines: string[];
    intelliSenseMode: string;
    standard: string;
};
type CppToolsConfigurationItem = { uri: vscode.Uri; configuration: CppToolsConfiguration };
type CppToolsBrowseConfiguration = { browsePath: string[] };
type CppToolsProvider = {
    name: string;
    extensionId: string;
    dispose(): void;
    canProvideConfiguration(uri: vscode.Uri, token?: vscode.CancellationToken): boolean | Thenable<boolean>;
    provideConfigurations(uris: vscode.Uri[], token?: vscode.CancellationToken): CppToolsConfigurationItem[] | Thenable<CppToolsConfigurationItem[]>;
    canProvideBrowseConfiguration(token?: vscode.CancellationToken): boolean | Thenable<boolean>;
    provideBrowseConfiguration(token?: vscode.CancellationToken): CppToolsBrowseConfiguration | Thenable<CppToolsBrowseConfiguration>;
    canProvideBrowseConfigurationsPerFolder(token?: vscode.CancellationToken): boolean | Thenable<boolean>;
    provideFolderBrowseConfiguration(uri: vscode.Uri, token?: vscode.CancellationToken): CppToolsBrowseConfiguration | Thenable<CppToolsBrowseConfiguration>;
};
type CppToolsApi = {
    registerCustomConfigurationProvider(provider: CppToolsProvider): void;
    notifyReady?(provider: CppToolsProvider): void;
    didChangeCustomConfiguration?(provider: CppToolsProvider): void;
    didChangeCustomBrowseConfiguration?(provider: CppToolsProvider): void;
    dispose?(): void;
};
type CppToolsExports = { getApi(version: number): CppToolsApi | undefined };
type PendingIntelliSenseRefresh = { signature: string; dispose(): void };

const workspaceFolderForPath = (path: string) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path))?.uri;

async function activeCppConfiguration() {
    const name = await vscode.commands.executeCommand<string>('cpptools.activeConfigName');
    const folder = await vscode.commands.executeCommand<string>('cpptools.activeConfigCustomVariable', cppWorkspaceFolderVariable);
    return { name, folder };
}

function projectCppFolders(project: string, folderForPath = workspaceFolderForPath) {
    const metadata = folderForPath(project);
    const root = projectSourceRoot(project);
    // If MDK or MDK-ARM has its own client, also configure the board's source root without claiming a wider user root.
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

function profileForFolder(folder: vscode.Uri, profile: CppProfile): CppProfile {
    const variables = profile.customConfigurationVariables;
    const existing = variables && typeof variables === 'object' && !Array.isArray(variables)
        ? variables as Record<string, unknown> : {};
    return {
        ...profile,
        customConfigurationVariables: {
            ...existing,
            [cppWorkspaceFolderVariable]: folder.toString()
        }
    };
}

export class KeilCppProvider {
    private disposed = false;
    private readonly configured = new Map<string, Profile>();
    private readonly renameChecks = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly pendingIntelliSenseRefreshes = new Map<string, PendingIntelliSenseRefresh>();
    private readonly watcher?: vscode.Disposable;
    private readonly apiProvider: CppToolsProvider;
    private propertiesSync: Promise<void> = Promise.resolve();
    private cppToolsApi?: CppToolsApi;
    private registration?: Promise<boolean>;
    private selectionRequest = 0;
    private syncRequest = 0;
    private readyFolders = new Set<string>();
    private readonly refreshedConfigurations = new Map<string, { signature: string; attempts: number }>();
    private readonly refreshRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly autoSwitchedFolders = new Set<string>();
    private readonly userSelectedFolders = new Set<string>();
    private lastActiveFolder?: string;

    constructor(
        readonly extensionId: string,
        private readonly legacyHeader: string,
        private readonly targets: () => readonly CppTarget[],
        private readonly onProfileRenamed?: () => void,
        private readonly autoSwitchEnabled: () => boolean = () => true,
        initialUserSelectedFolders: readonly string[] = [],
        private readonly onUserSelectedFoldersChanged?: (folders: string[]) => void
    ) {
        for (const folder of initialUserSelectedFolders) this.userSelectedFolders.add(folder);
        this.apiProvider = {
            name: cppProfile,
            extensionId,
            dispose: () => undefined,
            canProvideConfiguration: uri => this.canProvideConfiguration(uri),
            provideConfigurations: uris => this.provideConfigurations(uris),
            canProvideBrowseConfiguration: () => this.canProvideBrowseConfiguration(),
            provideBrowseConfiguration: () => this.provideBrowseConfiguration(),
            canProvideBrowseConfigurationsPerFolder: () => this.canProvideBrowseConfiguration(),
            provideFolderBrowseConfiguration: folder => this.provideFolderBrowseConfiguration(folder)
        };
        if (onProfileRenamed) {
            const watcher = vscode.workspace.createFileSystemWatcher("**/.vscode/c_cpp_properties.json", false, false, true);
            const changed = (uri: vscode.Uri) => this.checkForRename(uri);
            this.watcher = vscode.Disposable.from(watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed));
        }
    }

    async registerWithCppTools(): Promise<boolean> {
        if (this.disposed || !vscode.workspace.isTrusted) return false;
        this.readyFolders.clear();
        if (this.cppToolsApi) return true;
        if (this.registration) return this.registration;
        this.registration = (async () => {
            const extension = vscode.extensions.getExtension<CppToolsExports>('ms-vscode.cpptools');
            if (!extension) return false;
            const exports = extension.isActive ? extension.exports : await extension.activate();
            if (this.disposed || !exports?.getApi) return false;
            const api = exports.getApi(3);
            if (!api?.registerCustomConfigurationProvider) return false;
            api.registerCustomConfigurationProvider(this.apiProvider);
            this.cppToolsApi = api;
            api.notifyReady?.(this.apiProvider);
            return true;
        })();
        try {
            return await this.registration;
        } catch {
            return false;
        } finally {
            this.registration = undefined;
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
        const providerRegistered = !!this.cppToolsApi;
        const remaining = new Set(additions.map(folder => folder.toString()));
        const candidates = next.filter(folder => folder.scheme === 'file').sort((a, b) => b.fsPath.length - a.fsPath.length);
        const plannedFolder = (path: string) => candidates.find(folder => projectFolderContains(folder.fsPath, path));
        const writes = targets.flatMap(current => {
            if (current.configure === false) return [];
            const folders = projectCppFolders(current.project.path, plannedFolder).filter(folder => remaining.delete(folder.toString()));
            if (!folders.length) return [];
            const profile = this.profileData(current);
            return folders.map(async folder => {
                const name = await writeCppProperties(folder, this.extensionId, profileForFolder(folder, profile), [], {
                    onlyIfMissing: true, isCurrent, embedProvider: providerRegistered,
                    promoteManagedToFirst: providerRegistered && this.autoSwitchEnabled()
                });
                return name;
            });
        });
        checkProfileWrites(await Promise.allSettled(writes));
    }

    syncProperties(): Promise<void> {
        const request = ++this.syncRequest;
        const sync = this.propertiesSync.then(async () => {
            await this.synchronizeProperties();
            if (this.disposed || request !== this.syncRequest) return;
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor) await this.selectConfigurationFor(activeEditor.document.uri);
        });
        this.propertiesSync = sync.catch(() => undefined);
        return sync;
    }

    private async synchronizeProperties() {
        if (this.disposed || !vscode.workspace.isTrusted) return;
        const providerRegistered = !!this.cppToolsApi;
        let configurationChanged = false;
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
                this.readyFolders.delete(key);
                configurationChanged = true;
            }),
            ...[...desired].map(async ([key, { folder, targets }]) => {
                this.readyFolders.delete(key);
                const [current] = targets;
                const originalData = this.profileData(current);
                const data = profileForFolder(folder, originalData);
                const known = [data, originalData];
                for (const row of targets) {
                    const originalRowData = row === current ? originalData : this.profileData(row);
                    const rowData = row === current ? data : profileForFolder(folder, originalRowData);
                    if (row !== current) known.push(rowData, originalRowData);
                    for (const target of row.project.targets) {
                        const originalProjection = target === row.target ? originalRowData : this.profileData(row, target);
                        const projected = target === row.target ? rowData : profileForFolder(folder, originalProjection);
                        if (target !== row.target) known.push(projected, originalProjection);
                        if (target.toolchain === 'AC5' && projected.forcedInclude) {
                            const { forcedInclude, ...beforeArmccHeader } = projected;
                            known.push(beforeArmccHeader);
                        }
                        // Recognize entries renamed by C/C++ Runner before the native projection changed.
                        const oldProjection = this.profileData(row, target, true);
                        known.push(profileForFolder(folder, oldProjection), oldProjection);
                    }
                }
                const previous = this.configured.get(key);
                if (previous && !isDeepStrictEqual(data, previous.data)) known.push(previous.data);
                const base = data as CppProfile;
                const effective: CppProfile = base;
                const name = await writeCppProperties(folder, this.extensionId, effective, known, {
                    embedProvider: providerRegistered,
                    promoteManagedToFirst: providerRegistered && this.autoSwitchEnabled() && !this.userSelectedFolders.has(key)
                });
                const changed = !previous || previous.name !== name ||
                    previous.providerRegistered !== providerRegistered || !isDeepStrictEqual(effective, previous.data);
                if (!changed && previous) previous.known = known;
                else if (name) {
                    configurationChanged = true;
                    this.configured.set(key, { folder, name, data: effective, known, providerRegistered });
                }
                this.readyFolders.add(key);
            })
        ]);
        checkProfileWrites(results);
        if (providerRegistered && configurationChanged) {
            this.cppToolsApi?.didChangeCustomConfiguration?.(this.apiProvider);
            this.cppToolsApi?.didChangeCustomBrowseConfiguration?.(this.apiProvider);
        }
    }

    resetUserSelectedConfigurations(): void {
        if (!this.userSelectedFolders.size) return;
        this.userSelectedFolders.clear();
        this.onUserSelectedFoldersChanged?.([]);
    }

    private setUserSelectedFolder(folderKey: string, selected: boolean): void {
        const changed = selected ? !this.userSelectedFolders.has(folderKey) : this.userSelectedFolders.delete(folderKey);
        if (selected) this.userSelectedFolders.add(folderKey);
        if (changed) this.onUserSelectedFoldersChanged?.([...this.userSelectedFolders]);
    }

    private async isUserSelectedProfile(folder: vscode.Uri, activeName: string, allowDefaultPlatform: boolean): Promise<boolean> {
        if (!allowDefaultPlatform && /^(?:Win32|Mac|Linux)$/.test(activeName)) return false;
        const profiles = await readCppProfiles(cppPropertiesUri(folder)).catch(() => []);
        const matched = profiles.find(entry => entry.name === activeName);
        return !!matched && !isKeilProfile(matched, this.extensionId);
    }

    async selectConfigurationFor(uri: vscode.Uri): Promise<boolean> {
        if (!this.autoSwitchEnabled()) return false;
        const projection = this.sourceProjection(uri);
        if (this.disposed || !vscode.workspace.isTrusted || uri.scheme !== 'file' ||
            vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString() || !projection) return false;
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        const folderKey = folder?.uri.toString();
        const profile = folderKey ? this.configured.get(folderKey) : undefined;
        if (!folder || !folderKey || !profile || !this.readyFolders.has(folderKey)) return false;
        if (!vscode.extensions.getExtension('ms-vscode.cpptools')?.isActive) return false;
        const expectedFolder = cppProfileFolder(profile.data);
        if (typeof expectedFolder !== 'string') return false;
        const sameFolder = this.lastActiveFolder === folderKey;
        const initialCheck = this.lastActiveFolder === undefined;
        this.lastActiveFolder = folderKey;
        const request = ++this.selectionRequest;
        if (this.userSelectedFolders.has(folderKey)) {
            try {
                const active = await activeCppConfiguration();
                if (this.disposed || request !== this.selectionRequest ||
                    vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString()) return false;
                if (active.name === profile.name && active.folder === expectedFolder) {
                    this.setUserSelectedFolder(folderKey, false);
                    this.autoSwitchedFolders.add(folderKey);
                    const signature = JSON.stringify({ name: profile.name, configuration: projection.configuration });
                    this.refreshAfterDiagnostics(uri, signature);
                    return true;
                }
            } catch {
                // Keep respecting the manual selection when cpptools is temporarily unavailable.
            }
            return false;
        }

        let checkedManual = false;
        for (const wait of [0, 50, 100, 250, 500, 1000, 1500, 2000, 500]) {
            if (wait) await new Promise(resolve => setTimeout(resolve, wait));
            if (this.disposed || request !== this.selectionRequest ||
                vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString()) return false;
            try {
                const active = await activeCppConfiguration();
                if (active.name === profile.name && active.folder === expectedFolder) {
                    this.autoSwitchedFolders.add(folderKey);
                    const signature = JSON.stringify({ name: profile.name, configuration: projection.configuration });
                    this.refreshAfterDiagnostics(uri, signature);
                    return true;
                }
                if (!checkedManual && active.name && (active.folder === expectedFolder || active.folder === undefined)) {
                    checkedManual = true;
                    const allowDefaultPlatform = (sameFolder && this.autoSwitchedFolders.has(folderKey));
                    const allowCheck = active.folder === expectedFolder || allowDefaultPlatform || initialCheck || !/^(?:Win32|Mac|Linux)$/.test(active.name);
                    if (allowCheck) {
                        const manual = await this.isUserSelectedProfile(folder.uri, active.name, allowDefaultPlatform);
                        if (this.disposed || request !== this.selectionRequest ||
                            vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString()) return false;
                        if (manual) {
                            this.setUserSelectedFolder(folderKey, true);
                            return false;
                        }
                    }
                }
            } catch {
                // cpptools can still be switching clients for the newly active editor.
            }
            try {
                await vscode.commands.executeCommand('cpptools.setActiveConfigName', profile.name);
            } catch {
                // The old client may not contain the target folder's profile yet.
            }
        }
        return false;
    }

    private refreshAfterDiagnostics(uri: vscode.Uri, signature: string) {
        const key = uri.toString();
        const refreshed = this.refreshedConfigurations.get(key);
        if (refreshed?.signature === signature) return;
        if (refreshed) {
            const retry = this.refreshRetryTimers.get(key);
            if (retry) clearTimeout(retry);
            this.refreshRetryTimers.delete(key);
            this.refreshedConfigurations.delete(key);
        }
        const existing = this.pendingIntelliSenseRefreshes.get(key);
        if (existing?.signature === signature) return;
        existing?.dispose();

        let settling: ReturnType<typeof setTimeout> | undefined;
        const pending: PendingIntelliSenseRefresh = {
            signature,
            dispose: () => {
                subscription?.dispose();
                if (settling) clearTimeout(settling);
                if (deadline) clearTimeout(deadline);
                if (this.pendingIntelliSenseRefreshes.get(key) === pending) {
                    this.pendingIntelliSenseRefreshes.delete(key);
                }
            }
        };
        const complete = (expired: boolean) => {
            if (this.disposed || this.pendingIntelliSenseRefreshes.get(key) !== pending) return;
            if (vscode.window.activeTextEditor?.document.uri.toString() !== key) {
                pending.dispose();
                return;
            }
            const diagnostics = vscode.languages.getDiagnostics(uri).filter(item => item.source === 'C/C++');
            if (!diagnostics.length && !expired) return;
            pending.dispose();
            if (!diagnostics.length) return;
            if (!diagnostics.some(item => item.severity === vscode.DiagnosticSeverity.Error)) return;
            this.restartIntelliSense(uri, signature);
        };
        const subscription = vscode.languages.onDidChangeDiagnostics(event => {
            if (!event.uris.some(changed => changed.toString() === key)) return;
            if (settling) clearTimeout(settling);
            settling = setTimeout(() => complete(false), 2500);
        });
        const deadline = setTimeout(() => complete(true), 30000);
        this.pendingIntelliSenseRefreshes.set(key, pending);
        if (vscode.languages.getDiagnostics(uri).some(item => item.source === 'C/C++')) {
            settling = setTimeout(() => complete(false), 2500);
        }
    }

    private restartIntelliSense(uri: vscode.Uri, signature: string) {
        const key = uri.toString();
        const previous = this.refreshedConfigurations.get(key);
        if (previous?.signature === signature && previous.attempts >= 2) return;
        const attempts = previous?.signature === signature ? previous.attempts + 1 : 1;
        this.refreshedConfigurations.set(key, { signature, attempts });
        void vscode.commands.executeCommand('C_Cpp.RestartIntelliSenseForFile', uri).then(undefined, () => {
            const current = this.refreshedConfigurations.get(key);
            if (current?.signature === signature && current.attempts === attempts) {
                this.refreshedConfigurations.delete(key);
            }
        });
        const previousTimer = this.refreshRetryTimers.get(key);
        if (previousTimer) clearTimeout(previousTimer);
        if (attempts === 1) {
            this.refreshRetryTimers.set(key, setTimeout(() => {
                this.refreshRetryTimers.delete(key);
                if (this.disposed || this.refreshedConfigurations.get(key)?.signature !== signature ||
                    this.refreshedConfigurations.get(key)?.attempts !== 1 ||
                    vscode.window.activeTextEditor?.document.uri.toString() !== key) return;
                const folder = vscode.workspace.getWorkspaceFolder(uri);
                const profile = folder && this.configured.get(folder.uri.toString());
                const projection = this.sourceProjection(uri);
                const currentSignature = profile && projection
                    ? JSON.stringify({ name: profile.name, configuration: projection.configuration }) : undefined;
                if (currentSignature !== signature) return;
                const hasErrors = vscode.languages.getDiagnostics(uri)
                    .some(item => item.source === 'C/C++' && item.severity === vscode.DiagnosticSeverity.Error);
                if (hasErrors) this.restartIntelliSense(uri, signature);
                else this.refreshedConfigurations.set(key, { signature, attempts: 2 });
            }, 18000));
        }
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.selectionRequest++;
        this.watcher?.dispose();
        for (const timer of this.renameChecks.values()) clearTimeout(timer);
        this.renameChecks.clear();
        for (const pending of this.pendingIntelliSenseRefreshes.values()) pending.dispose();
        this.pendingIntelliSenseRefreshes.clear();
        for (const timer of this.refreshRetryTimers.values()) clearTimeout(timer);
        this.refreshRetryTimers.clear();
        const api = this.cppToolsApi;
        this.cppToolsApi = undefined;
        api?.dispose?.();
    }

    canProvideConfiguration(uri: vscode.Uri) {
        return !this.disposed && vscode.workspace.isTrusted && !!this.sourceProjection(uri);
    }

    provideConfigurations(uris: vscode.Uri[]): CppToolsConfigurationItem[] {
        return uris.flatMap(uri => {
            if (!this.canProvideConfiguration(uri)) return [];
            const projection = this.sourceProjection(uri);
            if (!projection) return [];
            const configuration = projection.configuration;
            const cpp = /\.(?:cc|cpp|cxx|hh|hpp|hxx|ipp|ixx)$/i.test(uri.fsPath);
            return [{
                uri,
                configuration: {
                    ...configuration,
                    includePath: configuration.includePath ?? [],
                    defines: configuration.defines ?? [],
                    intelliSenseMode: configuration.intelliSenseMode ?? 'clang-arm',
                    standard: configuration.standard ?? (cpp ? 'c++17' : 'c11')
                }
            }];
        });
    }

    canProvideBrowseConfiguration() {
        return !this.disposed && vscode.workspace.isTrusted &&
            this.targets().some(current => current.configure !== false);
    }

    provideBrowseConfiguration(): CppToolsBrowseConfiguration {
        return this.browseConfiguration();
    }

    provideFolderBrowseConfiguration(folder: vscode.Uri): CppToolsBrowseConfiguration {
        return this.browseConfiguration(folder);
    }

    private browseConfiguration(folder?: vscode.Uri): CppToolsBrowseConfiguration {
        const paths = this.targets().flatMap(current => {
            if (current.configure === false) return [];
            if (folder && !projectCppFolders(current.project.path)
                .some(candidate => candidate.toString() === folder.toString())) return [];
            const browse = this.profileData(current).browse as { path?: unknown } | undefined;
            return Array.isArray(browse?.path) ? browse.path.filter((item): item is string => typeof item === 'string') : [];
        });
        const browsePath = [...new Set(paths)];
        return { browsePath: browsePath.length ? browsePath : ['${workspaceFolder}/**'] };
    }

    private environment(current: CppTarget, target = current.target) {
        const tools = target === current.target ? current.tools : current.toolsForTarget?.(target) ?? {};
        return {
            ...tools,
            armclang: vscode.workspace.isTrusted ? tools.armclang : undefined,
            ac5EditorProbe: vscode.workspace.isTrusted ? tools.ac5EditorProbe : undefined,
            legacyHeader: this.legacyHeader
        };
    }

    private profileData(current: CppTarget, target = current.target, legacy = false): CppProfile {
        const root = dirname(current.project.path);
        const env = this.environment(current, target);
        const projected = legacy ? oldProjection(target) : target;
        // The AC5 probe is file specific. Keep it out of the static fallback
        // profile, where C/C++ can query it without a source's Cortex-M flags.
        const profileEnvironment = { ...env, ac5EditorProbe: undefined };
        return {
            ...targetConfiguration(root, projected, legacy
                ? { ...profileEnvironment, armclang: undefined, armccHeader: undefined } : profileEnvironment),
            ...(legacy && env.armclang && { compilerPath: env.armclang, compilerArgs: ['--target=arm-arm-none-eabi'] }),
            cStandard: target.product === 'ARM' ? (!legacy && editorStandard(target, false)) || 'c11' : 'c89',
            cppStandard: (!legacy && editorStandard(target, true)) || 'c++17',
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
        // Claim standalone headers beside MDK project folders only after considering native include paths.
        for (const current of ordered) {
            const project = current.project.path;
            const fallbackRoot = projectSourceRoot(project);
            if (fallbackRoot === dirname(project)) continue;
            const projection = forTarget(current, false, fallbackRoot);
            if (projection) return projection;
        }
    }

    async intellisenseReport(selected: Pick<CppTarget, 'project' | 'target'> | undefined, t: DoctorText) {
        const editor = vscode.window.activeTextEditor;
        const file = editor?.document.uri;
        const folders = vscode.workspace.workspaceFolders;
        // Never substitute another workspace's profile for a file outside the workspace.
        const folder = file ? vscode.workspace.getWorkspaceFolder(file)?.uri :
            selected ? workspaceFolderForPath(selected.project.path) : folders?.length === 1 ? folders[0].uri : undefined;
        const projection = file && this.sourceProjection(file);
        const build = selected && { projectPath: selected.project.path, targetName: selected.target.name };
        const uri = folder && cppPropertiesUri(folder);
        const canConfigure = folder && vscode.workspace.isTrusted && this.targets().some(target =>
            target.configure !== false && projectCppFolders(target.project.path).some(root => root.toString() === folder.toString()));
        const defaultProvider = folder && vscode.workspace.getConfiguration('C_Cpp', editor?.document ?? folder)
            .get<string>('default.configurationProvider');
        let profiles: Awaited<ReturnType<typeof readCppProfiles>> = [];
        let readError: string | undefined;
        if (uri) {
            try {
                profiles = await readCppProfiles(uri);
            } catch (error) {
                readError = error instanceof Error ? error.message : String(error);
            }
        }
        // Unlike selectConfigurationFor, the doctor never switches clients or restarts IntelliSense.
        let active;
        if (folder && editor && editor === vscode.window.activeTextEditor &&
            vscode.extensions.getExtension('ms-vscode.cpptools')?.isActive) {
            const result = await activeCppConfiguration().catch(() => undefined);
            if (editor === vscode.window.activeTextEditor) active = result;
        }
        const report = await diagnoseIntellisense({
            file: file?.fsPath, folder: folder?.fsPath, folderId: folder?.toString(), configurationFile: uri?.fsPath,
            projection, build, active, readError, defaultProvider, extensionId: this.extensionId,
            registered: !!this.cppToolsApi && vscode.workspace.isTrusted,
            profiles: profiles.map(profile => ({
                ...profile, folder: cppProfileFolder(profile), managed: isKeilProfile(profile, this.extensionId)
            }))
        }, path => vscode.workspace.fs.stat(vscode.Uri.file(path)).then(() => true, () => false), isLegacyKeilProvider, t);
        return { ...report, uri, canConfigure };
    }
}
