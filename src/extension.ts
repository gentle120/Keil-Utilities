import { createHash } from 'crypto';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { isOutputArtifact, mirrorArtifacts } from './outputMirror';
import { buildArtifacts, ensureElfArtifact, fingerprintFirmware, FirmwareFile, FirmwareHistory, FirmwareProvenance, outputDirectory,
    readFirmware, sameFirmware, targetFirmware } from './artifacts';
import type { BuildFlashState } from './flashState';
import { registerBuildTasks, TaskExecution } from './buildTasks';
import { BuildReport, parseBuildLog } from './buildLog';
import { collectReportData } from './buildReportData';
import { BuildReportPanel } from './reportPanel';
import { EnvironmentPanel, environmentRows } from './environmentPanel';
import { FlashPanel } from './flashPanel';
import { MapDocumentProvider } from './mapProvider';
import { publishBuildReport } from './buildDiagnostics';
import { exportCompilationDatabase, planSingleFileCompile, runSingleFileCompile,
    runWorkspaceBuild, UnsupportedSingleFileCompile } from './buildWorkflows';
import { configureTargetDebug, exportTargetDebugProfile, readTargetDebugConfiguration, readTargetDebugStatus,
    startTargetDebug, startTargetDebugQuick, TargetDebugStatus } from './cortexDebug';
import { resolveCmsisProjectConfiguration } from './cmsisIntellisense';
import { CppTarget, KeilCppProvider } from './cppProvider';
import { intellisenseReport } from './cppProvider';
import { detectChip } from './chipDetect';
import { debuggerExtensionId, DebugRequest, isProbeAdapter } from './debugConfig';
import { debugToolRequirements, DebugToolSettings } from './debugTools';
import { FlashGuidance, isPyOcdImage, prepareNativeFlash, preparePyOcdFlash, pyOcdTargetId, scanFlashProbes, selectFlashProbe } from './flashCommands';
import { flashConnectionDetails, nativeFlashReason, nativeFlashToolReason, selectNativeFlashProfile } from './flashConfiguration';
import { FlashProbe, FlashProfile, matchingProbe, probeChangedExitCode, PyOcdExecutionError } from './flashProbes';
import { diagnoseEnvironment, EnvironmentDiagnostic } from './environmentDiagnostics';
import { prepareImport, PreparedWorkspace } from './importPreview';
import { browsePaths } from './intellisense';
import type { EditorEnvironment } from './intellisense';
import { findKeilExecutable, listKeilCompilers, readKeilInstallation, toolchainEnvironment } from './keilInstallation';
import { isSelectedCompiler } from './compilerSelection';
import { NativeFlashExecutionError, openOcdConfigFiles, resolveNativeFlashExecutable } from './nativeFlash';
import { keilPathKey, KeilProduct, KeilTarget } from './KeilProjectDocument';
import { canUseSourceDirectory, chooseProjects, chooseSourceGroup, confirmImportPreview, confirmOperation, importProducts,
    importSkipDetails, pickSourceFiles, pickSourceFolder, promptProjectEdit, promptSourcePath,
    promptTargetName, chooseTargetCopySource, chooseTargetToDelete, chooseMoveTargetGroup, promptSourceControls,
    sourceGroupStartDirectory } from './projectCommands';
import { assertProjectSnapshot, disableBuildSound, editProject, ProjectConflict, ProjectSnapshot, readProjectSnapshot,
    createProjectTarget, deleteProjectTarget, selectProjectTarget, watchProject } from './projectFiles';
import { forgetRemovedProjectFolders, planProjectFolders, projectFolderContains, projectSourceRoot } from './projectRoots';
import { createGroupSourceFile, createSourceGroupDirectory, SourceCreationError, sourceDirectoryEdit, sourceFilesEdit,
    sourceGroupChoices, unregisteredSourceFiles } from './sourceFileCreation';
import { inspectSourceOptions } from './sourceOptions';
import { changeSourceOnDisk, SourceOperationError } from './sourceOperations';
import { SourceOptionsView } from './sourceOptionsView';
import { languageFromState, TextKey, translate } from './strings';
import { notifyTargetSettings, SettingsSection, showTargetSettings, TargetSettingsConflict } from './targetSettings';
import { openUv4, runUv4, Uv4Action, uv4Succeeded } from './uv4';
import { TreeReference, WorkbenchViews } from './workbenchViews';
import { discoverKeilProjects, importPath, isKeilWorkspace, KeilDiscoveryCache, KeilImport, KeilImportMembership,
    mergeProjectImports, projectGlob, projectMetadataGlob } from './workspaceProjects';
import { OperationCoordinator } from './services/OperationCoordinator';
import { registerProjectCommands } from './controllers/commandRegistry';

interface SavedSelection { path: string; target: string; }
type RememberedTarget = string | { target: string; optionsFingerprint: string | null };
interface IndexedProject {
    path: string;
    imported: boolean;
    snapshot?: ProjectSnapshot;
    watcher?: ReturnType<typeof watchProject>;
}
interface WorkspaceHandoff {
    imports: KeilImport[];
    membership?: KeilImportMembership;
    preparedWorkspaces?: readonly PreparedWorkspace[];
    closed?: string[];
    addedFolders?: string[];
    detachedFolders?: string[];
    selection?: SavedSelection | null;
    targets: [string, RememberedTarget][];
    focus?: string;
    expires: number;
}
type Action = Uv4Action | 'debug' | 'attach' | 'debugQuick';
type Status = { kind: 'ready' | 'preparing' | 'confirming' | 'running' | 'cancelling' | 'success' | 'warnings' | 'failed' | 'cancelled' | 'started'; action?: Action };
interface ActiveOperation {
    controller: AbortController;
    action: Action;
    handedOff?: boolean;
}
interface BuildAttempt {
    projectPath: string;
    target: string;
    action: 'build' | 'rebuild';
    started: number;
    status: Status;
    elapsed?: number;
    executable?: string;
    exit?: string;
}

const selectionKey = 'keilUtility.projectSelection';
const languageKey = 'keilUtility.language';
const installSetting = 'installDirectory';
const importsKey = 'keilUtility.projectImports';
const membershipKey = 'keilUtility.importMembership';
const closedKey = 'keilUtility.closedProjects';
const addedFoldersKey = 'keilUtility.addedFolders';
const detachedFoldersKey = 'keilUtility.detachedFolders';
const explorerFoldersKey = 'keilUtility.explorerFolders';
const rememberedKey = 'keilUtility.projectTargets';
const flashProfilesKey = 'keilUtility.flashProfiles';
const workspaceFolderKey = (folder: vscode.Uri) => folder.scheme === 'file' ? keilPathKey(folder.fsPath) : folder.toString();
const handoffKey = (folders: vscode.Uri[], workspace?: vscode.Uri) => `keilUtility.openFolders.${createHash('sha256')
    .update(JSON.stringify([workspace?.toString(), ...folders.map(workspaceFolderKey)])).digest('hex')}`;
const isDebug = (action: string) => action === 'debug' || action === 'attach' || action === 'debugQuick';
const isRun = (action: string): action is Action => isDebug(action) || ['build', 'rebuild', 'clean', 'flash'].includes(action);
const usesProbe = (action: string) => action === 'flash' || isDebug(action);
const directoryActions = new Set(['createFolder', 'createFile', 'addFolder', 'addFiles']);
const physicalSourceActions = new Set(['deleteFile', 'deleteFolder', 'renameFile', 'renameFolder']);
const editActions = new Set([...directoryActions, ...physicalSourceActions,
    'addGroup', 'renameGroup', 'removeGroup', 'removeFile', 'moveFile', 'includeSource', 'excludeSource', 'editSourceOptions']);

function optionsFingerprint(bytes?: Buffer): string | null {
    return bytes ? createHash('sha256').update(bytes).digest('hex') : null;
}

function closedProjects(paths: readonly string[]) {
    return new Map(paths.map(path => [keilPathKey(path), path]));
}

function isCortexTarget(target: KeilTarget): boolean {
    return target.product === 'ARM'
        && !/\b(?:ARM(?:7|9|11)[\w-]*|Cortex-[AR]\d*)\b/i.test(target.cpu ?? '');
}

function under(root: string, file: string) {
    const child = relative(root, file);
    return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

/** The closest existing ancestor, used to validate a nested destination before its parent exists. */
function existingAncestor(directory: string) {
    let current = resolve(directory);
    for (;;) {
        if (fs.existsSync(current)) return current;
        const parent = dirname(current);
        if (parent === current) return current;
        current = parent;
    }
}

class UserError extends Error {
    constructor(readonly key: TextKey) { super(key); }
}

export async function activate(context: vscode.ExtensionContext) {
    const state = vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.length
        ? context.workspaceState : undefined;
    const windows = process.platform === 'win32';
    const debugSessions = new Set<string>();
    const operations = new OperationCoordinator();
    let language = languageFromState(context.globalState.get(languageKey) ?? (vscode.env.language.startsWith('zh') ? 'zh-CN' : 'en'));
    let snapshot: ProjectSnapshot | undefined;
    let targetName: string | undefined;
    let revision = 0;
    let buildStatus: Status = { kind: 'ready' };
    let flashStatus: Status = { kind: 'ready' };
    let debugStatus: Status = { kind: 'ready' };
    let flashDetail: string | undefined;
    let inventory: { key: string; scanning?: boolean; probes?: FlashProbe[]; error?: string } | undefined;
    let chipDetection: { family?: string; core?: string; deviceId?: string } | undefined;
    let chipDetecting = false;
    let chipDetectError: string | undefined;
    const nativeFlashTools = new Map<string, { checking: boolean; reason?: string }>();
    let buildAttempt: BuildAttempt | undefined;
    let report: BuildReport | undefined;
    let rawBuildLog = '';
    let reportPanel: BuildReportPanel | undefined;
    let environmentPanel: EnvironmentPanel | undefined;
    let flashPanel: FlashPanel | undefined;
    let artifacts: string[] = [];
    let firmware: FirmwareFile | undefined;
    const firmwareHistory = new FirmwareHistory();
    const projectFingerprints = new WeakMap<ProjectSnapshot['project'], string>();
    let artifactScan = 0;
    const discoveryCache: KeilDiscoveryCache = { workspaces: new Map(), products: new Map() };
    let projectSync = Promise.resolve();
    let projectRefreshRequested = false;
    let projectRefreshTimer: NodeJS.Timeout | undefined;
    let projects: string[] = [];
    let imports = state?.get<KeilImport[]>(importsKey) ?? [];
    let membership = state?.get<KeilImportMembership>(membershipKey);
    let closed = closedProjects(state?.get<string[]>(closedKey) ?? []);
    let addedFolders = new Set(state?.get<string[]>(addedFoldersKey) ?? []);
    const detachedFolders = new Set(state?.get<string[]>(detachedFoldersKey) ?? []);
    const previousExplorerFolders = state?.get<string[]>(explorerFoldersKey) ?? [];
    let folderRevision = 0;
    let folderUpdate: { removed: Set<string>; added: Set<string>; finish: (changed: boolean) => void } | undefined;
    const projectIndex = new Map<string, IndexedProject>();
    let selection = state?.get<SavedSelection | null>(selectionKey);
    const remembered = new Map(state?.get<[string, RememberedTarget][]>(rememberedKey) ?? []);
    const flashProfiles = new Map(state?.get<[string, FlashProfile][]>(flashProfilesKey) ?? []);
    let watcher: ReturnType<typeof watchProject> | undefined;
    let uv4: string | undefined;
    let busy = true;
    let preLaunch = false;
    let taskRunning = false;
    let syncTask: Promise<void> | undefined;
    let pending = false;
    let broken = false;
    let disposed = false;
    let activeOperation: ActiveOperation | undefined;
    let environment: { key: string; items: EnvironmentDiagnostic[] } | undefined;
    const output = vscode.window.createOutputChannel('Keil Utility');
    const diagnostics = vscode.languages.createDiagnosticCollection('keil-utility');
    const sourceOptionsView = new SourceOptionsView();
    context.subscriptions.push(sourceOptionsView);
    const t = (key: TextKey, value?: string) => translate(language, key, value);
    const conflictMessage = (error: ProjectConflict, key: 'projectChanged' | 'settingsChanged') =>
        error.backupPath ? `${t(key)} ${t('conflictBackup', error.backupPath)}` : t(key);
    const statusText = (operation: Status) => t(operation.kind,
        operation.action ? t(operation.action === 'debugQuick' ? 'debug' : operation.action) : '');

    async function withOperation<T>(action: Action, task: TaskExecution | undefined,
        execute: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const previous = activeOperation;
        const selected = current();
        const key = selected ? `${keilPathKey(selected.project.path)}\0${selected.target.name}` : `workspace:${action}`;
        let operation: ActiveOperation | undefined;
        try {
            return await operations.run(key, action, execute, {
                parents: [task?.signal, previous?.controller.signal].filter((signal): signal is AbortSignal => !!signal),
                onStart: handle => {
                    operation = { controller: handle.controller, action };
                    activeOperation = operation;
                    revision++;
                    update();
                }
            });
        } finally {
            if (operation && activeOperation === operation) activeOperation = previous;
            revision++;
            update();
        }
    }

    function current() {
        const project = snapshot?.project;
        const target = project?.targets.find(entry => entry.name === targetName);
        return project && target ? { project, target } : undefined;
    }

    const flashKey = (project: string, target: KeilTarget) => `${keilPathKey(project)}\0${target.name}`;
    function firmwareOwner(entry: ProjectSnapshot, target: KeilTarget) {
        let fingerprint = projectFingerprints.get(entry.project);
        if (!fingerprint) {
            fingerprint = createHash('sha256').update(entry.projectBytes).digest('hex');
            projectFingerprints.set(entry.project, fingerprint);
        }
        return `${flashKey(entry.project.path, target)}\0${fingerprint}`;
    }

    const provenanceText: Record<FirmwareProvenance, TextKey> = {
        recent: 'flashFirmwareRecent', old: 'flashFirmwareOld', unknown: 'flashFirmwareUnknown'
    };

    function flashProfile(selected = current()): FlashProfile {
        if (!selected || !isCortexTarget(selected.target)) return { backend: 'uv4' };
        const saved = flashProfiles.get(flashKey(selected.project.path, selected.target));
        const profile = saved && flashBackends(selected.target).includes(saved.backend) ? saved
            : { backend: windows ? 'uv4' as const : 'pyocd' as const };
        // Flashing always targets the part configured by the Keil project. Probe
        // detection may identify another chip, but it must not change what gets flashed.
        const device = pyOcdTargetId(selected.target.device) ?? selected.target.device?.trim().toLowerCase();
        return profile.backend === 'pyocd' && device ? { ...profile, target: device } : profile;
    }

    function debugConnection() {
        const profile = flashProfile();
        const python = vscode.workspace.getConfiguration('keilUtility').get<string>('pyocdPython', '').trim();
        return {
            ...(profile.backend !== 'uv4' && {
                backend: profile.backend, probe: profile.probe, target: profile.target,
                transport: profile.transport, speed: profile.speed, adapter: profile.adapter,
                ...(profile.backend === 'openocd' && {
                    configFiles: openOcdConfigFiles(profile),
                    serverpath: vscode.workspace.getConfiguration('keilUtility').get<string>('openocdPath', '').trim() || undefined
                })
            }),
            ...(python && { python })
        };
    }

    function environmentKey() {
        const selected = current();
        const compiler = cppTargets.find(entry => entry.target === selected?.target)?.tools.compilerExecutable;
        return JSON.stringify([selected?.project.path, selected?.target.name, uv4, compiler,
            vscode.workspace.getConfiguration('keilUtility').get('pyocdPython'),
            vscode.workspace.getConfiguration('keilUtility').get('openocdPath'),
            vscode.workspace.getConfiguration('keilUtility').get('jlinkPath'), flashProfile().backend,
            targetDebugTools(),
            vscode.extensions.getExtension(debuggerExtensionId)?.packageJSON.version]);
    }

    function targetDebugTools() {
        const selected = current();
        if (!selected || !isCortexTarget(selected.target)) return [];
        const config = vscode.workspace.getConfiguration('cortex-debug', vscode.Uri.file(selected.project.path));
        const settings: DebugToolSettings = {
            gdbPath: config.get('gdbPath'), armToolchainPath: config.get('armToolchainPath'),
            toolchainPrefix: config.get('armToolchainPrefix'),
            JLinkGDBServerPath: config.get('JLinkGDBServerPath'),
            openocdPath: config.get('openocdPath'), pyocdPath: config.get('pyocdPath')
        };
        const tools = (['launch', 'attach'] as const).flatMap(request => {
            const configuration = readTargetDebugConfiguration(selected.project, selected.target, request, context.workspaceState);
            return configuration ? debugToolRequirements(configuration, settings, request) : [];
        });
        return tools.length ? tools : debugToolRequirements(undefined, settings, 'target');
    }

    async function checkEnvironment() {
        if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
        for (;;) {
            await installationProbe?.result;
            if (disposed) return;
            if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
            const synchronization = cppSync;
            await synchronization;
            if (disposed) return;
            if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
            if (!installationProbe && synchronization === cppSync) break;
        }
        const selected = current();
        const compiler = cppTargets.find(entry => entry.target === selected?.target)?.tools.compilerExecutable;
        const python = vscode.workspace.getConfiguration('keilUtility').get<string>('pyocdPython', '').trim();
        const key = environmentKey();
        const diagnostics = await diagnoseEnvironment({
            uv4, compiler, python: python || undefined,
            sources: { uv4: configuredDirectory() ? t('environmentSettings') : t('environmentDetected'),
                compiler: t('environmentKeil'), python: python ? t('environmentSettings') : 'PATH' },
            workspaceRoots: vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath),
            debuggerTools: [...targetDebugTools(), ...(
                flashProfile().backend === 'openocd' ? [{
                    id: 'flash-openocd-server', label: 'OpenOCD (Flash)', kind: 'openocd' as const,
                    path: vscode.workspace.getConfiguration('keilUtility').get<string>('openocdPath', '').trim() || 'openocd',
                    source: t('flashToolSettings')
                }] : flashProfile().backend === 'jlink' ? [{
                    id: 'flash-jlink-server', label: 'J-Link Commander (Flash)', kind: 'jlink' as const,
                    path: vscode.workspace.getConfiguration('keilUtility').get<string>('jlinkPath', '').trim()
                        || (windows ? 'JLink.exe' : 'JLinkExe'), source: t('flashToolSettings')
                }] : [])]
        });
        const debuggerExtension = vscode.extensions.getExtension(debuggerExtensionId);
        if (selected && isCortexTarget(selected.target)) diagnostics.push({
            id: 'cortex-debug', label: 'Cortex-Debug',
            status: debuggerExtension ? 'ready' : 'missing',
            version: debuggerExtension?.packageJSON.version,
            source: t('environmentExtension'), detail: debuggerExtension ? undefined : t('missingCortex')
        });
        if (!disposed && key === environmentKey()) environment = { key, items: diagnostics };
        output.appendLine(`\n${t('checkEnvironment')}`);
        for (const item of diagnostics) {
            output.appendLine(`[${t(`environment${item.status[0].toUpperCase()}${item.status.slice(1)}` as TextKey)}] ${item.label}`);
            for (const value of [item.path, item.version, item.source, item.detail]) {
                if (value) output.appendLine(`  ${value}`);
            }
        }
        output.show(true);
    }

    function flashBackends(target: KeilTarget): FlashProfile['backend'][] {
        return [...(windows ? ['uv4' as const] : []),
            ...(isCortexTarget(target) ? ['pyocd' as const, 'openocd' as const, 'jlink' as const] : [])];
    }

    function resetFlashStatus() {
        flashStatus = { kind: 'ready' };
        flashDetail = undefined;
    }

    async function storeFlashProfile(entry: ProjectSnapshot, target: KeilTarget, next: FlashProfile) {
        await preflight(entry, 'flash');
        const key = flashKey(entry.project.path, target);
        const previous = flashProfile({ project: entry.project, target });
        const profiles = new Map(flashProfiles).set(key, next);
        await state?.update(flashProfilesKey, [...profiles]);
        flashProfiles.set(key, next);
        const backendChanged = previous.backend !== next.backend;
        if (JSON.stringify(previous) !== JSON.stringify(next)) revision++;
        resetFlashStatus();
        if (backendChanged) await updateArtifacts();
    }

    let cppTargets: CppTarget[] = [];
    const armccHeader = vscode.Uri.joinPath(context.extensionUri, 'res', 'keil-armcc-intellisense.h').fsPath;
    const cpp = new KeilCppProvider(context.extension.id,
        vscode.Uri.joinPath(context.extensionUri, 'res', 'keil-8051-intellisense.h').fsPath, () => cppTargets,
        () => { void syncCpp(); });
    const logError = (error: unknown) => output.appendLine(String(error));
    // cpptools needs the provider registered before it builds a translation unit; waiting
    // for the first build left every header unresolved until the user compiled once.
    void cpp.syncProperties().catch(logError);
    const cmsisEnvironmentCache = new Map<string, {
        fingerprint: string;
        expires: number;
        promise: Promise<EditorEnvironment['cmsis']>;
    }>();
    async function cmsisEnvironment(project: ProjectSnapshot, target: KeilTarget, packRoots: readonly string[]) {
        if (target.product !== 'ARM') return;
        const fingerprint = createHash('sha256').update(project.projectBytes).digest('hex');
        const key = `${keilPathKey(project.project.path)}\0${target.name}\0${packRoots.map(keilPathKey).join('\0')}`;
        const cached = cmsisEnvironmentCache.get(key);
        if (cached?.fingerprint === fingerprint && cached.expires > Date.now()) return cached.promise;
        const promise = resolveCmsisProjectConfiguration(project.project.path, target.name, packRoots)
            .then(({ includePath, defines, forcedInclude }) => ({
                includePath, defines, ...(forcedInclude && { forcedInclude })
            }))
            .catch(error => {
                logError(error);
                return undefined;
            });
        const now = Date.now();
        for (const [cacheKey, entry] of cmsisEnvironmentCache) {
            if (entry.expires <= now) cmsisEnvironmentCache.delete(cacheKey);
        }
        if (cmsisEnvironmentCache.size >= 128) {
            const oldest = cmsisEnvironmentCache.keys().next().value;
            if (oldest) cmsisEnvironmentCache.delete(oldest);
        }
        cmsisEnvironmentCache.set(key, { fingerprint, expires: now + 30000, promise });
        return promise;
    }
    async function scanProbes(project: string, target: KeilTarget) {
        const scan = { key: flashKey(project, target), scanning: true };
        inventory = scan;
        update();
        try {
            const probes = await scanFlashProbes(context.extensionUri.fsPath, t);
            if (inventory === scan) inventory = { key: scan.key, probes };
        } catch (error) {
            logError(error);
            if (error instanceof FlashGuidance && error.cause) logError(error.cause);
            if (inventory === scan) inventory = {
                key: scan.key, error: error instanceof FlashGuidance ? error.message : t('flashProbeScanFailed')
            };
        }
    }

    function projectBusy(): boolean {
        return busy || pending || !!syncTask;
    }

    function operationBlock(): string | undefined {
        return !vscode.workspace.isTrusted ? t('trustRequiredShort') : broken ? t('syncError') : projectBusy() ? t('operationBusy') : undefined;
    }

    function buildBlockReason(block: string | undefined): string | undefined {
        return !windows ? t('windowsOnlyShort') : block ?? (!uv4 ? t('keilNotDetected') : undefined);
    }

    const configureDebugAction = (request: DebugRequest) => request === 'launch' ? 'configureLaunch' : 'configureAttach';
    function debugRecoveryAction(request: DebugRequest, status: TargetDebugStatus, canBuild: boolean) {
        switch (status.issue) {
            case 'extension': return 'debuggerDetails';
            case 'artifact': return canBuild ? 'build' : configureDebugAction(request);
            case 'configuration': return configureDebugAction(request);
        }
    }

    const debugSources: Record<NonNullable<TargetDebugStatus['source']>, TextKey> = {
        folder: 'debugFolderBinding', workspace: 'debugWorkspaceBinding', probe: 'debugProbeBinding'
    };

    function debugReadiness(request: DebugRequest, status: TargetDebugStatus, blocked: boolean, canBuild: boolean):
        NonNullable<BuildFlashState['debug']>['launch'] {
        const recovery = !blocked && debugRecoveryAction(request, status, canBuild);
        const configureKey = request === 'launch' ? 'debugChangeLaunch' : 'debugChangeAttach';
        return {
            kind: status.issue ? 'blocked' : status.reason ? 'unverified' : 'ready',
            label: status.issue ? t('debugNeedsAttention') : status.reason ?? t('ready'),
            profile: status.profile,
            source: status.source && t(debugSources[status.source]),
            reason: status.reason,
            canConfigure: !blocked && status.issue !== 'extension',
            recovery: recovery ? {
                action: request === 'launch' ? 'recoverLaunch' : 'recoverAttach',
                label: t(recovery === 'debuggerDetails' ? 'extensionDetails' : recovery === 'build' ? 'debugBuildNow' : configureKey),
                value: recovery
            } : undefined
        };
    }

    function canSelectCompiler(target: KeilTarget | undefined): boolean {
        return !!target && target.product === 'ARM' && !projectBusy() && !broken && vscode.workspace.isTrusted && windows && !!uv4;
    }

    function nativeToolReadiness(profile: FlashProfile): { checking: boolean; reason?: string } | undefined {
        if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return;
        const setting = profile.backend === 'openocd' ? 'openocdPath' : 'jlinkPath';
        const configured = vscode.workspace.getConfiguration('keilUtility').get<string>(setting, '');
        const key = JSON.stringify([profile.backend, configured, process.env.PATH, process.env.PATHEXT, language]);
        const cached = nativeFlashTools.get(key);
        if (cached) return cached;
        const pending: { checking: boolean; reason?: string } = { checking: true };
        nativeFlashTools.set(key, pending);
        void nativeFlashToolReason(profile, t, configured).then(reason => {
            if (disposed || nativeFlashTools.get(key) !== pending) return;
            pending.checking = false;
            pending.reason = reason;
            update();
        }, error => {
            if (disposed || nativeFlashTools.get(key) !== pending) return;
            logError(error);
            pending.checking = false;
            pending.reason = t('flashNativeToolPath');
            update();
        });
        return pending;
    }

    function buildFlashState(): BuildFlashState {
        const selected = current();
        const profile = flashProfile(selected);
        const backends = selected ? flashBackends(selected.target) : [];
        const pyocd = profile.backend === 'pyocd';
        const idle = !projectBusy();
        const block = operationBlock();
        const buildBlock = buildBlockReason(block);
        const installRecovery = windows && !block && !uv4
            ? { action: 'configureInstallation', label: t('keilSelectDirectory') } as const : undefined;
        const flashBlock = !backends.length ? t('windowsOnlyShort') : block ?? (debugSessions.size ? t('probeInUse') : undefined);
        const nativeNeedsUv4 = profile.backend === 'uv4' && !uv4;
        const target = selected?.target;
        const debugTarget = selected && isCortexTarget(selected.target) ? selected : undefined;
        const launch = debugTarget && readTargetDebugStatus(debugTarget.project, debugTarget.target, 'launch', context.workspaceState, artifacts, t);
        const attach = debugTarget && readTargetDebugStatus(debugTarget.project, debugTarget.target, 'attach', context.workspaceState, artifacts, t);
        const debugBlock = block ?? (debugSessions.size ? t('probeInUse') : undefined);
        const key = selected && flashKey(selected.project.path, selected.target);
        const scan = inventory?.key === key ? inventory : undefined;
        const probes = scan?.probes;
        const probe = pyocd ? matchingProbe(probes ?? [], profile.probe) : undefined;
        const probeNote = scan?.scanning ? t('flashScanningProbes') : scan?.error ??
            (probes ? probes.length ? undefined : t('flashNoProbes') : t('flashScanRequired'));
        const imagePath = selected && targetFirmware(selected.project, selected.target, profile.backend);
        const pathIssue = profile.backend !== 'uv4' ? (!isPyOcdImage(imagePath) ? t('flashUnsupportedImage') : undefined)
            : target?.externalFlash ? t('flashExternalTool') : !imagePath ? t('flashExecutableRequired') : undefined;
        const chipIssue = pyocd && !pyOcdTargetId(profile.target) ? t('flashInvalidChip')
            : profile.backend === 'openocd' || profile.backend === 'jlink' ? nativeFlashReason(profile, t) : undefined;
        const probeIssue = pyocd && !probe
            ? probeNote ?? t(profile.probe ? 'flashProbeUnavailable' : 'flashChooseProbe') : undefined;
        const tool = selected ? nativeToolReadiness(profile) : undefined;
        const toolIssue = tool?.checking ? t('flashToolChecking') : tool?.reason;
        const backendIssue = nativeNeedsUv4 ? t('keilNotDetected') : toolIssue;
        const configBlock = backendIssue ?? pathIssue ?? chipIssue ?? probeIssue;
        const image = firmware && imagePath && keilPathKey(firmware.path) === keilPathKey(imagePath) ? firmware : undefined;
        const needsBuild = !image;
        const flashRecovery = flashBlock ? undefined : nativeNeedsUv4 ? installRecovery
            : tool?.reason ? { action: 'installFlashTool', label: t('installFlashTool') } as const
            : tool?.checking ? undefined
            : configBlock ? profile.backend !== 'uv4' ? { action: 'flashDetails', label: t('operationFlashDetails') } as const : undefined
                : needsBuild && !buildBlock ? { action: 'build', label: t('debugBuildNow') } as const : undefined;
        const size = report?.size;
        const hasCounts = report?.hasTotals;
        const metrics: [TextKey, number | string | undefined][] = report ? [
            ...(hasCounts ? [['errorCount', String(report.errors)], ['warningCount', String(report.warnings)]] as const : []),
            ...(size?.kind === 'arm' ? [['flashSize', size.flash], ['ramSize', size.ram]] as const
                : size?.kind === '8051' ? [['codeSize', size.code], ['dataSize', size.data], ['xdataSize', size.xdata],
                    ['extendedDataSize', size.extendedData], ['constantSize', size.constant]] as const : [])
        ].map(([label, value]): [TextKey, number | string | undefined] => [label as TextKey, value]) : [];
        const format = new Intl.NumberFormat(language);
        const attempt = selected && buildAttempt?.projectPath === selected.project.path &&
            buildAttempt.target === selected.target.name ? buildAttempt : undefined;
        const attemptField = (label: TextKey, value?: string) => value ? [{ label: t(label), value }] : [];
        const elapsed = attempt?.elapsed === undefined ? undefined : new Intl.NumberFormat(language, {
            style: 'unit', unit: 'second', maximumFractionDigits: 1
        }).format(attempt.elapsed / 1000);
        const artifact = (path: string) => ({ path, name: basename(path) });
        return {
            language, revision, idle: idle && !broken, canSelectCompiler: canSelectCompiler(target),
            operation: activeOperation && !activeOperation.handedOff ? {
                label: statusText({ kind: activeOperation.controller.signal.aborted ? 'cancelling' : 'running',
                    action: activeOperation.action }),
                cancelling: activeOperation.controller.signal.aborted
            } : undefined,
            project: selected && {
                name: selected.project.name, path: selected.project.path, target: selected.target.name,
                device: selected.target.device, toolchain: selected.target.toolchain, multipleTargets: selected.project.targets.length > 1
            },
            build: {
                kind: buildStatus.kind, label: statusText(buildStatus), enabled: !!selected && !buildBlock,
                reason: idle ? buildBlock : undefined, recovery: installRecovery,
                summary: hasCounts && report ? `${report.errors} ${t('errorCount')} · ${report.warnings} ${t('warningCount')}` : undefined, elapsed,
                metrics: metrics.flatMap(([label, value]) => value === undefined ? [] : [{
                    label: t(label), value: typeof value === 'number' ? `${format.format(value)} B` : value
                }]),
                attempt: attempt ? [
                    ...attemptField('project', attempt.projectPath), ...attemptField('target', attempt.target),
                    ...attemptField('buildAttemptOperation', t(attempt.action)), ...attemptField('buildAttemptTool', attempt.executable),
                    ...attemptField('buildAttemptCompiler', report?.compiler && [report.compiler.version, report.compiler.path].filter(Boolean).join(' · ')),
                    ...attemptField('buildAttemptElapsed', elapsed), ...attemptField('buildAttemptResult', statusText(attempt.status)),
                    ...attemptField('buildAttemptExit', attempt.exit)
                ] : undefined,
                messages: report?.messages,
                report: !!report?.diagnostics.length, artifacts: artifacts.map(artifact), hasOutput: !!target?.output,
                badge: hasCounts && report?.errors ? { value: report.errors, tooltip: `${report.errors} ${t('errorCount')}` } : undefined
            },
            flash: {
                kind: flashStatus.kind, label: statusText(flashStatus), detail: flashDetail, profile, backends,
                firmware: image && snapshot && target ? {
                    ...artifact(image.path), provenance: firmwareHistory.provenance(firmwareOwner(snapshot, target), image)
                } : undefined,
                probeSummary: probe?.name, connectionDetails: flashConnectionDetails(profile, t),
                firmwareReason: selected ? pathIssue ?? (needsBuild ? t('flashBuildFirst') : undefined) : undefined,
                probeReason: selected ? probeIssue : undefined,
                canConfigure: !!selected && !flashBlock,
                canProgram: !!selected && !flashBlock && !configBlock && !needsBuild,
                canBuildAndProgram: !!selected && !flashBlock && !buildBlock && !configBlock,
                reason: idle ? flashBlock ?? backendIssue ?? chipIssue : undefined, recovery: flashRecovery,
                probes: probes?.map(probe => ({ ...probe, ambiguous: !matchingProbe(probes, probe.id) })), probeNote,
                probeScanning: !!scan?.scanning, probeScanError: scan?.error,
                chipDetection, chipDetecting, chipDetectError
            },
            debug: launch && attach ? {
                kind: debugStatus.kind, label: debugSessions.size ? t('debugActive') : statusText(debugStatus),
                launch: debugReadiness('launch', launch, !!debugBlock, !buildBlock),
                attach: debugReadiness('attach', attach, !!debugBlock, !buildBlock),
                reason: idle ? debugBlock : undefined,
                canStart: !debugBlock && !launch.issue,
                canAttach: !debugBlock && attach.issue !== 'extension'
            } : undefined
        };
    }
    flashPanel = new FlashPanel(context.extensionUri, buildFlashState, message => receive(message), () => {
        void updateArtifacts();
        if (!busy && vscode.workspace.isTrusted && !broken && !debugSessions.size && flashProfile().backend === 'pyocd' && !inventory) {
            void receive({ action: 'scanProbes', revision });
        }
    });
    let cppSync = Promise.resolve();
    let cppRequest = 0;
    let cppInstallation: string | undefined;
    function syncCpp(beforeAdd?: { folders: readonly vscode.Uri[]; adding: readonly vscode.Uri[]; isCurrent: () => boolean }) {
        const request = beforeAdd ? undefined : ++cppRequest;
        cppSync = cppSync.then(async () => {
            if (disposed || beforeAdd && !beforeAdd.isCurrent()) return;
            const selected = current();
            const selectedKey = selected && keilPathKey(selected.project.path);
            const executable = uv4;
            const installation = executable ? readKeilInstallation(executable).catch(logError) : undefined;
            const adding = beforeAdd?.adding.map(folder => folder.fsPath);
            const indexed = [...projectIndex].sort(([, left], [, right]) => Number(right.imported) - Number(left.imported));
            const others = await Promise.all(indexed.map(async ([key, entry]) => {
                if (key === selectedKey || (adding && (!entry.imported || !adding.some(folder => projectFolderContains(folder, entry.path))))) {
                    return [];
                }
                try {
                    entry.snapshot = await readProjectSnapshot(entry.path, entry.snapshot);
                } catch (error) {
                    logError(error);
                }
                const loaded = entry.snapshot;
                if (!loaded || projectIndex.get(key) !== entry) return [];
                const saved = remembered.get(key);
                const local = typeof saved === 'object' && saved.optionsFingerprint === optionsFingerprint(loaded.optionsBytes);
                const preferred = local ? saved.target : loaded.activeTarget ?? (typeof saved === 'string' ? saved : undefined);
                const target = loaded.project.targets.find(item => item.name === preferred) ?? loaded.project.targets[0];
                return [{ project: loaded.project, target, snapshot: loaded, configure: entry.imported }];
            }));
            const tools = await installation;
            const baseToolsForTarget = (target: KeilTarget) => {
                if (!tools) return {};
                const environment = toolchainEnvironment(tools, target);
                // IntelliSense only: when the target pins a compiler version this MDK no
                // longer ships, toolchainEnvironment stays unresolved so builds keep
                // failing loudly. The headers on disk are still the right ones for
                // uint32_t and friends, so fall back to them for the editor.
                if (!environment.toolchainInclude) {
                    const include = ['ARMCC', 'ARMCLANG']
                        .map(folder => join(tools.root, 'ARM', folder, 'include'))
                        .find(directory => fs.existsSync(join(directory, 'stdint.h')));
                    if (include) environment.toolchainInclude = include;
                }
                return target.toolchain === 'AC5' ? { ...environment, armccHeader } : environment;
            };
            const configuredPackRoots = vscode.workspace.getConfiguration('keilUtility').get<unknown>('cmsisPackRoots', []);
            const packRootsFor = (projectPath: string) => {
                const projectRoot = dirname(projectPath);
                const configured = Array.isArray(configuredPackRoots)
                    ? configuredPackRoots.filter((value): value is string => typeof value === 'string' && !!value.trim())
                        .map(value => value.trim())
                        .map(value => isAbsolute(value) ? resolve(value) : resolve(projectRoot, value))
                    : [];
                const userPackBase = process.env.LOCALAPPDATA
                    ?? (process.env.USERPROFILE ? join(process.env.USERPROFILE, 'AppData', 'Local') : undefined);
                const detected = [
                    process.env.CMSIS_PACK_ROOT,
                    userPackBase && join(userPackBase, 'Arm', 'Packs'),
                    ...(tools ? [tools.root, tools.iniDirectory].flatMap(base =>
                        [join(base, 'ARM', 'PACK'), join(base, 'PACK')]) : [])
                ].filter((value): value is string => !!value && isAbsolute(value)).map(value => resolve(value));
                return [...new Map([...configured, ...detected].map(value => [keilPathKey(value), value])).values()];
            };
            const rows = [...(selected && snapshot ? [{ ...selected, snapshot, configure: true }] : []), ...others.flat()];
            const targets = await Promise.all(rows.map(async current => {
                const environments = new Map<string, EditorEnvironment>();
                const roots = packRootsFor(current.project.path);
                const targetsToResolve = current.configure === false ? [current.target] : current.project.targets;
                await Promise.all(targetsToResolve.map(async target => {
                    const base = baseToolsForTarget(target);
                    const cmsis = await cmsisEnvironment(current.snapshot, target, roots);
                    environments.set(target.name, { ...base, ...(cmsis && { cmsis }) });
                }));
                const toolsForTarget = (target: KeilTarget) => environments.get(target.name) ?? baseToolsForTarget(target);
                return { ...current, tools: toolsForTarget(current.target), toolsForTarget };
            }));
            if (beforeAdd) {
                if (beforeAdd.isCurrent()) await cpp.prepareNewFolders(beforeAdd.folders, beforeAdd.adding, targets, beforeAdd.isCurrent);
                return;
            }
            cppTargets = targets;
            cppInstallation = executable;
            try {
                await cpp.syncProperties();
            } finally {
                if (cppTargets.length && vscode.workspace.isTrusted) {
                    void cpp.syncProperties().catch(logError);
                }
            }
        }).catch(logError).then(() => {
            if (request === cppRequest) update();
        });
        return cppSync;
    }

    const views = new WorkbenchViews(() => {
        const selected = current();
        const installedTools = uv4 && cppInstallation === uv4 && selected
            ? cppTargets.find(entry => entry.target === selected.target)?.tools : undefined;
        return {
            projects, snapshot, target: selected?.target, revision,
            report: report?.hasTotals ? report : undefined,
            broken, windows, trusted: vscode.workspace.isTrusted, busy: projectBusy(),
            canSelectCompiler: canSelectCompiler(selected?.target),
            buildKind: buildStatus.kind, buildStatus: statusText(buildStatus),
            buildElapsed: buildAttempt?.elapsed ? `${(buildAttempt.elapsed / 1000).toFixed(1)}s` : undefined,
            installation: uv4, installedTools,
            environment: environment?.key === environmentKey() ? environment.items : undefined
        };
    }, t, vscode.Uri.joinPath(context.extensionUri, 'out', 'icons'));
    const contextValues = new Map<string, boolean>();
    function update() {
        if (disposed) return;
        const target = current()?.target;
        const canOperate = !!target && !projectBusy() && !broken && vscode.workspace.isTrusted;
        const hasDebug = !!target && isCortexTarget(target);
        const flash = buildFlashState().flash;
        for (const [key, enabled] of [
            ['hasProject', !!target], ['hasProjects', projects.length > 0], ['hasClosedProjects', closed.size > 0], ['canChangeProject', !projectBusy()],
            ['canEdit', canOperate], ['hasTargetSettings', !!(target?.controls || target?.output || target?.native.paths.length || target?.native.memory.length)],
            ['hasIncludePaths', !!target?.controls],
            ['hasTargetPaths', !!(target?.controls || target?.native.paths.length)], ['hasMemorySettings', !!target?.native.memory.length],
            ['hasMultipleTargets', (snapshot?.project.targets.length ?? 0) > 1],
            ['canBuild', canOperate && windows && !!uv4],
            ['canWorkspaceBuild', projects.length > 0 && !projectBusy() && !broken && vscode.workspace.isTrusted && windows && !!uv4],
            ['canFlash', flash.canProgram],
            ['canBuildAndProgram', flash.canBuildAndProgram],
            ['canSelectCompiler', canSelectCompiler(target)],
            ['canConfigureFlash', canOperate && (windows || hasDebug) && !debugSessions.size],
            ['hasDebug', hasDebug],
            ['canDebug', hasDebug && canOperate && !debugSessions.size],
            ['canStop', !!activeOperation && !activeOperation.handedOff && !activeOperation.controller.signal.aborted]
        ] as const) {
            if (contextValues.get(key) === enabled) continue;
            contextValues.set(key, enabled);
            void vscode.commands.executeCommand('setContext', `keilUtility.${key}`, enabled);
        }
        views.update();
        flashPanel?.update();
    }

    async function scanProjects(preparedWorkspaces?: readonly PreparedWorkspace[]) {
        const result = await discoverKeilProjects(imports, logError, addedFolders, discoveryCache, membership, preparedWorkspaces);
        for (const { path, cached, error } of result.workspaceReadFailures) {
            output.appendLine(`${t(cached ? 'workspaceReadCachedDetail' : 'workspaceReadFailedDetail', path)}: ${String(error)}`);
        }
        return result;
    }

    function updateProjects(reconcile = true, focus?: string, preparedWorkspaces?: readonly PreparedWorkspace[]) {
        const scan = projectSync.then(async () => {
            for (;;) {
                const seen = folderRevision;
                const result = await scanProjects(preparedWorkspaces);
                if (!disposed && seen !== folderRevision) continue;
                const visible = result.projects.filter(path => !closed.has(keilPathKey(path)));
                const activeKey = result.active && keilPathKey(result.active);
                const active = visible.find(path => keilPathKey(path) === activeKey);
                const discovered = { ...result, projects: visible, active, folderRevision: seen };
                if (disposed) return { ...discovered, restarted: false };
                if (JSON.stringify(result.membership) !== JSON.stringify(membership)) {
                    await state?.update(membershipKey, result.membership);
                    membership = result.membership;
                    if (disposed || seen !== folderRevision) continue;
                }
                projects = visible;
                const visibleByKey = new Map(visible.map(path => [keilPathKey(path), path]));
                for (const [key, entry] of projectIndex) {
                    if (!visibleByKey.has(key)) {
                        entry.watcher?.close();
                        projectIndex.delete(key);
                    }
                }
                for (const [key, path] of visibleByKey) {
                    const imported = result.imported.has(key);
                    const indexed = projectIndex.get(key);
                    if (indexed) {
                        indexed.imported = imported;
                        continue;
                    }
                    const entry: IndexedProject = { path, imported };
                    try {
                        entry.watcher = watchProject(path, () => {
                            if (keilPathKey(snapshot?.project.path ?? '.') !== key) void syncCpp();
                        }, logError);
                    } catch (error) {
                        logError(error);
                    }
                    projectIndex.set(key, entry);
                }
                if (snapshot && !visibleByKey.has(keilPathKey(snapshot.project.path))) {
                    await clearActiveProject();
                }
                const restarted = reconcile && await reconcileProjectFolders([], focus, seen, preparedWorkspaces);
                if (!restarted && !disposed && seen !== folderRevision) continue;
                if (!restarted) void syncCpp();
                update();
                return { ...discovered, restarted };
            }
        });
        projectSync = scan.then(() => undefined, logError);
        return scan;
    }

    async function updateArtifacts() {
        const selected = current();
        const generation = ++artifactScan;
        if (!selected) return;
        const [files, image] = await Promise.all([
            buildArtifacts(selected.project, selected.target).catch(error => { logError(error); return []; }),
            readFirmware(targetFirmware(selected.project, selected.target, flashProfile(selected).backend))
        ]);
        if (generation === artifactScan && !disposed) {
            artifacts = files;
            firmware = image;
            update();
        }
    }

    const trackedSession = vscode.debug.activeDebugSession;
    if (trackedSession && isProbeAdapter(trackedSession.type)) {
        debugSessions.add(trackedSession.id);
    }

    const workspaceWatcher = vscode.workspace.createFileSystemWatcher(projectGlob);
    function scheduleProjectRefresh() {
        if (busy || disposed || projectRefreshTimer) return;
        projectRefreshTimer = setTimeout(() => {
            projectRefreshTimer = undefined;
            if (busy || disposed) return;
            projectRefreshRequested = false;
            void updateProjects().catch(logError);
        }, 120);
    }
    function rescan() {
        if (disposed) return;
        projectRefreshRequested = true;
        clearTimeout(projectRefreshTimer);
        projectRefreshTimer = undefined;
        scheduleProjectRefresh();
    }
    function resumeBackgroundWork() {
        if (pending) requestRefresh();
        if (projectRefreshRequested) scheduleProjectRefresh();
    }

    async function settleProjectRefresh() {
        for (;;) {
            const discovery = projectSync;
            await discovery;
            await syncTask;
            if (discovery === projectSync && !syncTask) return;
        }
    }

    const watchedImports = new Map<string, { explorerRoot?: string; disposable: vscode.Disposable }>();
    function watchImportedFile(file: string) {
        const key = keilPathKey(file);
        const workspace = isKeilWorkspace(file);
        const parent = vscode.Uri.file(dirname(file));
        const root = vscode.workspace.getWorkspaceFolder(parent);
        const explorerRoot = root && workspaceFolderKey(root.uri);
        const previous = watchedImports.get(key);
        if (previous && previous.explorerRoot === explorerRoot) return;
        // VS Code decides at registration whether this watch can rely on a workspace root.
        previous?.disposable.dispose();
        const pattern = new vscode.RelativePattern(parent, projectMetadataGlob);
        const imported = vscode.workspace.createFileSystemWatcher(pattern, false, !workspace);
        const changed = (uri: vscode.Uri) => { if (keilPathKey(uri.fsPath) === key) rescan(); };
        const listeners = [imported.onDidCreate(changed), imported.onDidDelete(changed)];
        if (workspace) listeners.push(imported.onDidChange(changed));
        watchedImports.set(key, { explorerRoot, disposable: vscode.Disposable.from(imported, ...listeners) });
    }
    context.subscriptions.push(output, diagnostics, cpp, views, workspaceWatcher,
        workspaceWatcher.onDidCreate(rescan), workspaceWatcher.onDidDelete(rescan),
        workspaceWatcher.onDidChange(uri => { if (isKeilWorkspace(uri.fsPath)) rescan(); }),
        vscode.workspace.onDidChangeWorkspaceFolders(event => {
            const removed = event.removed.filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
            const added = event.added.filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
            const matches = (paths: string[], expected: Set<string>) =>
                paths.length === expected.size && paths.every(path => expected.has(keilPathKey(path)));
            const change = folderUpdate;
            if (change && matches(removed, change.removed) && matches(added, change.added)) {
                change.removed.forEach(key => addedFolders.delete(key));
                change.added.forEach(key => addedFolders.add(key));
                change.finish(true);
                void syncCpp();
            } else {
                folderRevision++;
                recordRemovedProjectFolders(removed);
                void persistFolderOwnership().catch(logError);
                rescan();
            }
            imports.forEach(entry => watchImportedFile(importPath(entry)));
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration(`keilUtility.${installSetting}`)) void refreshKeilInstallation().catch(logError);
            if (event.affectsConfiguration('keilUtility.cmsisPackRoots')) {
                cmsisEnvironmentCache.clear();
                if (snapshot || projectIndex.size) void syncCpp();
            }
            if (event.affectsConfiguration('launch') || event.affectsConfiguration('cortex-debug')) {
                environment = undefined;
                update();
            }
            if (event.affectsConfiguration('keilUtility.pyocdPython')) {
                inventory = undefined;
                environment = undefined;
                update();
            }
            if (event.affectsConfiguration('keilUtility.openocdPath') || event.affectsConfiguration('keilUtility.jlinkPath')) {
                nativeFlashTools.clear();
                environment = undefined;
                update();
            }
        }),
        vscode.window.onDidChangeWindowState(event => {
            if (event.focused) {
                nativeFlashTools.clear();
                // File watchers already keep the project metadata current. Re-reading on every
                // focus change caused a full tree repaint (and icon flicker) for no new data.
                requestRefresh();
            }
        }),
        vscode.workspace.onDidSaveTextDocument(doc => {
            if (snapshot && isMetadata(doc.uri, snapshot)) requestRefresh();
            if (doc.uri.scheme === 'file' && basename(doc.uri.fsPath) === 'c_cpp_properties.json') void syncCpp();
        }),
        vscode.workspace.onDidGrantWorkspaceTrust(() => { update(); void syncCpp(); }),
        vscode.extensions.onDidChange(() => { update(); if (snapshot || projectIndex.size) void syncCpp(); }),
        vscode.debug.onDidStartDebugSession(session => {
            if (isProbeAdapter(session.type)) {
                debugSessions.add(session.id);
                update();
            }
        }),
        vscode.debug.onDidTerminateDebugSession(session => {
            if (debugSessions.delete(session.id)) update();
        }),
        { dispose: () => {
            disposed = true;
            activeOperation?.controller.abort();
            clearTimeout(projectRefreshTimer);
            watcher?.close();
            for (const entry of watchedImports.values()) entry.disposable.dispose();
            for (const entry of projectIndex.values()) entry.watcher?.close();
        } });

    function clearBuildReport() {
        report = undefined;
        rawBuildLog = '';
        diagnostics.clear();
    }

    function resetReport() {
        buildStatus = { kind: 'ready' };
        buildAttempt = undefined;
        clearBuildReport();
    }

    function setSnapshot(next: ProjectSnapshot, preferred = targetName, local = false, mutedFrom?: ProjectSnapshot) {
        const previous = snapshot;
        const previousTarget = targetName;
        const sameOptions = previous?.optionsBytes === next.optionsBytes ||
            (!!next.optionsBytes && previous?.optionsBytes?.equals(next.optionsBytes));
        const keepLocal = previous?.project.path === next.project.path && sameOptions && previous?.activeTarget !== targetName;
        const preferredTarget = next.project.targets.find(entry => entry.name === preferred)?.name;
        const diskTarget = preferredTarget && (local || keepLocal) ? undefined : next.activeTarget;
        const selected = diskTarget ?? preferredTarget ?? next.project.targets[0].name;
        if (previous?.project !== next.project || selected !== previousTarget) {
            resetReport();
            resetFlashStatus();
            debugStatus = { kind: 'ready' };
            if (previous?.project.path !== next.project.path || selected !== previousTarget) inventory = undefined;
        }
        if (previous !== next || selected !== previousTarget) {
            revision++;
        }
        snapshot = next;
        targetName = selected;
        broken = false;
        notifyTargetSettings(next, selected, mutedFrom);
        if (previous?.project !== next.project || selected !== previousTarget) {
            artifacts = [];
            firmware = undefined;
            void updateArtifacts();
            void syncCpp();
        }
    }

    async function refresh() {
        const previous = snapshot;
        if (!previous) return;
        const next = await readProjectSnapshot(previous.project.path, previous).catch(error => {
            if (disposed || snapshot !== previous) return;
            broken = true;
            notifyTargetSettings();
            throw error;
        });
        if (next && !disposed && snapshot === previous) {
            setSnapshot(next);
            if (previous !== next) await rememberSelection();
        }
    }

    function requestRefresh() {
        if (disposed || !snapshot) return;
        pending = true;
        if (busy || syncTask) return;
        syncTask = (async () => {
            try {
                while (pending && !disposed) {
                    pending = false;
                    const wasBroken = broken;
                    try {
                        await refresh();
                    } catch (error) {
                        // Keil/UV4 can rewrite uvoptx/uvprojx while a build is running; that is an expected
                        // snapshot race and must not spam the Keil Utility output channel.
                        if (!wasBroken && !(error instanceof ProjectConflict)) logError(error);
                    }
                }
            } finally {
                syncTask = undefined;
                // updateArtifacts() already repaints when its result lands; only refresh here when it was skipped.
                if (broken) update();
                else void updateArtifacts();
            }
        })().catch(logError);
    }

    async function rememberSelection() {
        if (snapshot && targetName) {
            remembered.set(keilPathKey(snapshot.project.path), targetName === snapshot.activeTarget ? targetName : {
                target: targetName, optionsFingerprint: optionsFingerprint(snapshot.optionsBytes)
            });
            selection = { path: snapshot.project.path, target: targetName };
            await state?.update(selectionKey, selection);
            await state?.update(rememberedKey, [...remembered]);
        }
    }

    async function loadProject(uri: vscode.Uri, preferred?: string, loaded?: ProjectSnapshot, seen?: number) {
        if (uri.scheme !== 'file') return;
        const next = loaded ?? await readProjectSnapshot(uri.fsPath);
        if (disposed || (seen !== undefined && seen !== folderRevision)) return;
        watcher?.close();
        const saved = remembered.get(keilPathKey(next.project.path));
        const keepLocal = typeof saved === 'object' && saved.optionsFingerprint === optionsFingerprint(next.optionsBytes);
        setSnapshot(next, keepLocal ? saved.target : preferred ?? (typeof saved === 'string' ? saved : saved?.target), keepLocal);
        if (!projects.some(path => keilPathKey(path) === keilPathKey(next.project.path))) {
            projects = [...projects, next.project.path];
        }
        watcher = undefined;
        try {
            watcher = watchProject(next.project.path, requestRefresh, logError);
        } catch (error) {
            logError(error);
        }
        requestRefresh();
        await rememberSelection();
    }

    async function revealProject(path: string) {
        await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(path));
    }

    function explorerFolders() {
        return (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
            .map(folder => folder.uri.fsPath);
    }

    async function persistFolderOwnership() {
        await Promise.all([
            state?.update(addedFoldersKey, [...addedFolders]),
            state?.update(detachedFoldersKey, [...detachedFolders]),
            state?.update(explorerFoldersKey, explorerFolders())
        ]);
    }

    async function createProjectWorkspace(folders: vscode.Uri[]) {
        const storage = join(context.globalStorageUri.fsPath, 'workspaces');
        await mkdir(storage, { recursive: true });
        const directory = await mkdtemp(join(storage, 'workspace-'));
        const name = basename(folders[0].fsPath) || 'Keil Projects';
        const workspace = join(directory, `${name}.code-workspace`);
        const entries = folders.map(uri => uri.scheme === 'file' ? { path: uri.fsPath } : { uri: uri.toString() });
        await writeFile(workspace, JSON.stringify({ folders: entries }, null, 4), { flag: 'wx' });
        return vscode.Uri.file(workspace);
    }

    async function updateProjectFolders(folders: vscode.Uri[], seen: number, index: number, remove: number,
        additions: vscode.Uri[], focus?: string, preparedWorkspaces?: readonly PreparedWorkspace[]): Promise<'updated' | 'retry' | 'restarted'> {
        const existingWorkspace = vscode.workspace.workspaceFile;
        const before = folders.map(workspaceFolderKey);
        const isCurrent = () => {
            const actual = vscode.workspace.workspaceFolders ?? [];
            return !disposed && seen === folderRevision && existingWorkspace?.toString() === vscode.workspace.workspaceFile?.toString()
                && before.length === actual.length && actual.every((folder, at) => workspaceFolderKey(folder.uri) === before[at]);
        };
        const replaceFolders = () => vscode.workspace.updateWorkspaceFolders(index, remove, ...additions.map(uri => ({ uri })));
        if (!isCurrent()) return 'retry';
        const removed = new Set(before.slice(index, index + remove));
        const added = new Set(additions.map(workspaceFolderKey));
        const next = [...folders];
        next.splice(index, remove, ...additions);
        let generated: vscode.Uri | undefined;
        let handoff: string | undefined;
        if (!existingWorkspace || index === 0) {
            // VS Code can restart the extension host without emitting the folder-change event.
            if (!existingWorkspace && additions.length) generated = await createProjectWorkspace(next);
            const nextOwned = new Set(addedFolders);
            removed.forEach(key => nextOwned.delete(key));
            added.forEach(key => nextOwned.add(key));
            handoff = handoffKey(next, generated ?? existingWorkspace);
            await context.globalState.update(handoff, {
                imports, membership, preparedWorkspaces, closed: [...closed.values()], addedFolders: [...nextOwned],
                detachedFolders: [...detachedFolders], selection,
                targets: [...remembered], focus, expires: Date.now() + 300_000
            } satisfies WorkspaceHandoff);
        }

        let clearHandoff = true;
        try {
            if (!isCurrent()) return 'retry';
            if (additions.length && vscode.workspace.isTrusted) {
                // New C/C++ clients check for a profile before their file watchers settle.
                await syncCpp({ folders: next, adding: additions, isCurrent });
                if (!isCurrent()) return 'retry';
            }
            if (generated) {
                await vscode.commands.executeCommand('vscode.openFolder', generated, { forceReuseWindow: true });
                clearHandoff = false;
                return 'restarted';
            }
            const changed = await new Promise<boolean>(resolve => {
                const finish = (result: boolean) => {
                    folderUpdate = undefined;
                    clearTimeout(timer);
                    resolve(result);
                };
                const timer = setTimeout(() => finish(false), 5000);
                folderUpdate = { removed, added, finish };
                if (replaceFolders()) clearHandoff = false;
                else finish(false);
            });
            if (!changed) throw new UserError('openProjectFoldersFailed');
            await persistFolderOwnership();
            clearHandoff = true;
            return 'updated';
        } finally {
            if (clearHandoff && handoff) await context.globalState.update(handoff, undefined);
        }
    }

    function requiredProjectFiles(files: readonly string[] = []) {
        const required = [...files, ...[...projectIndex.values()].filter(entry => entry.imported).map(entry => entry.path)];
        if (snapshot) required.push(snapshot.project.path);
        return required;
    }

    function recordRemovedProjectFolders(removed: readonly string[], files: readonly string[] = []) {
        if (!removed.length) return;
        const standalone = imports.map(importPath).filter(file => !isKeilWorkspace(file));
        // Missing imports can be detached even though they do not require a root.
        forgetRemovedProjectFolders(addedFolders, detachedFolders, removed,
            [...requiredProjectFiles(files), ...standalone, ...(membership?.imported ?? [])]);
    }

    async function reconcileProjectFolders(files: readonly string[] = [], focus?: string, seen = folderRevision,
        preparedWorkspaces?: readonly PreparedWorkspace[]) {
        let synced = false;
        while (!disposed && seen === folderRevision) {
            const folders = vscode.workspace.workspaceFolders ?? [];
            const { add, remove } = planProjectFolders(folders.filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath),
                addedFolders, requiredProjectFiles(files), detachedFolders);
            if (!add.length && !remove.length) break;
            if (remove.length && !synced) {
                await syncCpp();
                synced = true;
                continue;
            }
            const obsolete = new Set(remove.map(keilPathKey));
            const isObsolete = (folder?: vscode.WorkspaceFolder) =>
                folder?.uri.scheme === 'file' && obsolete.has(keilPathKey(folder.uri.fsPath));
            const index = folders.findIndex(isObsolete);
            let count = 0;
            while (index >= 0 && isObsolete(folders[index + count])) count++;
            const result = await updateProjectFolders(folders.map(folder => folder.uri), seen,
                index < 0 ? folders.length : index, count, add.map(vscode.Uri.file), focus, preparedWorkspaces);
            if (result === 'restarted') return true;
        }
        if (focus && !disposed && seen === folderRevision) await revealProject(focus);
        return false;
    }

    async function allowProjectFolders(files: readonly string[]) {
        let changed = false;
        for (const project of files) if (detachedFolders.delete(keilPathKey(projectSourceRoot(project)))) changed = true;
        if (changed) await persistFolderOwnership();
    }

    async function showProjectFolders(files: string[], focus: string) {
        await allowProjectFolders(files);
        if (!await reconcileProjectFolders(files, focus)) await syncCpp();
    }

    async function importProjects(uris: readonly vscode.Uri[], product?: KeilProduct, interactive = false) {
        let prepared = await prepareImport(uris, product);
        const mixedWorkspace = product && prepared.inputs.some(input => input.kind === 'workspace' &&
            input.members.some(member => member.products.some(architecture => architecture !== product)));
        if (interactive && prepared.preferred && (prepared.hasSkips || mixedWorkspace)) {
            let changed = false;
            while (prepared.preferred) {
                if (!await confirmImportPreview(prepared, t, changed) || disposed) return;
                const fresh = await prepareImport(uris, product);
                changed = fresh.signature !== prepared.signature;
                prepared = fresh;
                if (!changed) break;
            }
        }
        if (disposed) return;
        for (const row of importSkipDetails(prepared, t)) {
            output.appendLine(`${t('importSkipped')}: ${row.detail} (${row.description})`);
            if (row.error) logError(row.error);
        }
        const { files, added, preferred } = prepared;
        if (!preferred) throw new UserError(prepared.skippedArchitecture ? 'importArchitectureMismatch' : 'importFailed');
        for (const key of files.keys()) closed.delete(key);
        await state?.update(closedKey, [...closed.values()]);
        if (product) {
            const active = snapshot && keilPathKey(snapshot.project.path);
            let changed = false;
            for (const [key, entry] of files) {
                const { targets } = entry.project;
                if (key === active || targets.every(target => target.product === product)) continue;
                const fingerprint = optionsFingerprint(entry.optionsBytes);
                const saved = remembered.get(key);
                if (typeof saved === 'object' && saved.optionsFingerprint === fingerprint &&
                    targets.some(target => target.name === saved.target && target.product === product)) continue;
                const target = targets.find(target => target.name === entry.activeTarget && target.product === product)
                    ?? targets.find(target => target.product === product)!;
                remembered.set(key, { target: target.name, optionsFingerprint: fingerprint });
                changed = true;
            }
            if (changed) await state?.update(rememberedKey, [...remembered]);
        }
        if (!snapshot && selection !== null) {
            await loadProject(vscode.Uri.file(preferred), undefined, files.get(keilPathKey(preferred)));
        }
        imports = mergeProjectImports([...added], imports);
        added.forEach(entry => watchImportedFile(importPath(entry)));
        await state?.update(importsKey, imports);
        await allowProjectFolders([...files.values()].map(file => file.project.path));
        views.showProjectStatus('projectsImported', String(files.size), prepared.hasSkips ? t('projectScanSeeOutput') : undefined);
        // Apply the approved native membership, not another disk read after the state writes.
        await updateProjects(true, preferred, prepared.workspaces);
    }

    async function clearActiveProject() {
        selection = null;
        watcher?.close();
        watcher = undefined;
        snapshot = undefined;
        targetName = undefined;
        pending = false;
        broken = false;
        artifacts = [];
        firmware = undefined;
        artifactScan++;
        revision++;
        resetReport();
        resetFlashStatus();
        debugStatus = { kind: 'ready' };
        inventory = undefined;
        notifyTargetSettings();
        await state?.update(selectionKey, null);
    }

    async function exitProject(path: string) {
        const key = keilPathKey(path);
        const next = new Map(closed).set(key, path);
        await state?.update(closedKey, [...next.values()]);
        closed = next;
        if (snapshot && key === keilPathKey(snapshot.project.path)) {
            await clearActiveProject();
        }
        views.showProjectStatus('projectClosed', basename(path));
        await updateProjects();
    }

    async function restoreProject(path?: string) {
        if (!closed.size) return;
        const { projects: available } = await scanProjects();
        const availableKeys = new Set(available.map(keilPathKey));
        const choices = [...closed.values()].reverse().filter(file => availableKeys.has(keilPathKey(file))).map(file => ({
            file, label: basename(file), description: dirname(file)
        }));
        const picked = path ? choices.find(choice => keilPathKey(choice.file) === keilPathKey(path))?.file
            : (await vscode.window.showQuickPick(choices, { title: t('restoreProject'), matchOnDescription: true }))?.file;
        if (!picked) return;
        await readProjectSnapshot(picked);
        const next = new Map(closed);
        next.delete(keilPathKey(picked));
        await state?.update(closedKey, [...next.values()]);
        closed = next;
        await allowProjectFolders([picked]);
        await updateProjects(true, picked);
    }

    function configuredDirectory() {
        const path = vscode.workspace.getConfiguration('keilUtility').get<unknown>(installSetting);
        return typeof path === 'string' ? path.trim() : '';
    }

    async function locateKeil(directory: string) {
        if (!windows) return;
        const roots = ['C:', 'D:'].flatMap(drive => ['Keil_v5', 'Keil'].map(directory => `${drive}\\${directory}`));
        return findKeilExecutable(directory, process.env.Keil_Root, roots);
    }

    let installationProbe: { directory: string; result: Promise<string | undefined> } | undefined;
    function refreshKeilInstallation() {
        const directory = configuredDirectory();
        if (installationProbe?.directory === directory) return installationProbe.result;
        const result: Promise<string | undefined> = locateKeil(directory).then(async executable => {
            if (installationProbe?.result !== result || directory !== configuredDirectory() || disposed) return;
            uv4 = executable;
            await syncCpp();
            return executable;
        }).finally(() => {
            if (installationProbe?.result === result) installationProbe = undefined;
        });
        installationProbe = { directory, result };
        return result;
    }

    async function configureInstallation() {
        if (!windows) throw new UserError('windowsOnly');
        const configured = configuredDirectory();
        const picked = (await vscode.window.showOpenDialog({
            title: t('keilChooseDirectory'),
            defaultUri: uv4 ? vscode.Uri.file(dirname(uv4)) : isAbsolute(configured) ? vscode.Uri.file(configured) : undefined,
            canSelectFolders: true, canSelectFiles: false, canSelectMany: false
        }))?.[0];
        if (picked?.scheme !== 'file') return;
        if (!await findKeilExecutable(picked.fsPath, undefined, [])) throw new UserError('keilInvalidDirectory');
        await vscode.workspace.getConfiguration('keilUtility').update(installSetting, picked.fsPath, vscode.ConfigurationTarget.Global);
        await refreshKeilInstallation();
    }

    async function findKeil() {
        const executable = await locateKeil(configuredDirectory());
        if (executable) {
            if (uv4 !== executable) {
                uv4 = executable;
                await syncCpp();
            }
            return executable;
        }
        const message = t('keilMissing');
        uv4 = undefined;
        void syncCpp();
        output.appendLine(message);
        const action = t('keilSelectDirectory');
        if (await vscode.window.showWarningMessage(message, action) === action) await configureInstallation();
    }

    /** Fills empty tool settings from PATH and the usual Windows install folders. */
    async function autoDetectFlashTools() {
        const config = vscode.workspace.getConfiguration('keilUtility');
        for (const [key, backend] of [['openocdPath', 'openocd'], ['jlinkPath', 'jlink']] as const) {
            if (config.get<string>(key, '').trim()) continue;
            try {
                const found = await resolveNativeFlashExecutable(backend);
                if (found) await config.update(key, found, vscode.ConfigurationTarget.Global);
            } catch {
                // Missing tools are reported by the flash panel when they are needed.
            }
        }
    }

    async function openKeilSettings() {
        if (!windows) throw new UserError('windowsOnly');
        await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`);
    }

    function isMetadata(uri: vscode.Uri, selected: ProjectSnapshot) {
        return uri.scheme === 'file' && [selected.project.path, selected.optionsPath]
            .some(file => keilPathKey(file) === keilPathKey(uri.fsPath));
    }

    function checkDirty(selected: ProjectSnapshot) {
        if (vscode.workspace.textDocuments.some(doc => doc.isDirty && isMetadata(doc.uri, selected))) {
            throw new UserError('unsavedProject');
        }
    }

    function checkSourceDestination(selected: ProjectSnapshot, directory: string) {
        if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
        if (!canUseSourceDirectory(selected.project.path, directory)) throw new UserError('sourceOutsideWorkspace');
        checkDirty(selected);
    }

    async function preflight(selected: ProjectSnapshot, action: string) {
        const check = () => {
            if (broken) throw new UserError('projectUnavailable');
            if (action !== 'inspectSourceOptions' && !vscode.workspace.isTrusted) throw new UserError('trustRequired');
            if (usesProbe(action) && debugSessions.size) throw new UserError('probeBusy');
            checkDirty(selected);
        };
        check();
        await assertProjectSnapshot(selected);
        check();
    }

    async function refreshSelection(selected: ProjectSnapshot, targetName: string): Promise<ProjectSnapshot> {
        try {
            await assertProjectSnapshot(selected);
            return selected;
        } catch (error) {
            if (!(error instanceof ProjectConflict)) throw error;
            await refresh();
            if (!snapshot || keilPathKey(snapshot.project.path) !== keilPathKey(selected.project.path)
                || !snapshot.project.targets.some(entry => entry.name === targetName)) throw error;
            return snapshot;
        }
    }

    async function selectTarget(selected: ProjectSnapshot, name?: string) {
        if (broken) throw new UserError('projectUnavailable');
        if (!name) {
            const targets = selected.project.targets.map(target => ({
                label: target.name, description: target.device,
                detail: target.name === targetName ? t('activeProjectIndicator') : undefined
            }));
            name = (await vscode.window.showQuickPick(targets, { title: t('target'), matchOnDescription: true }))?.label;
        }
        if (!name || !selected.project.targets.some(target => target.name === name)) return;
        const shared = vscode.workspace.isTrusted
            ? await selectProjectTarget(selected, name, () => checkDirty(selected)) : false;
        const next = await readProjectSnapshot(selected.project.path, selected);
        if (!shared && next !== selected) throw new ProjectConflict();
        setSnapshot(next, name, !shared);
        await rememberSelection();
    }

    async function saveSources(selected: ProjectSnapshot, target: KeilTarget) {
        const root = dirname(selected.project.path);
        const listed = new Set([...target.groups.flatMap(group => group.files), ...(target.rte ?? [])]
            .map(file => keilPathKey(file.path)));
        const includes = browsePaths(root, target, {});
        for (const doc of vscode.workspace.textDocuments) {
            if (!doc.isDirty || doc.uri.scheme !== 'file' || isMetadata(doc.uri, selected)) continue;
            const file = doc.uri.fsPath;
            if ((listed.has(keilPathKey(file)) ||
                (/\.(?:c|cpp|cc|cxx|h|hpp|hh|s|asm|a51|a251|inc|sct|src|lnp|ld)$/i.test(file) && includes.some(dir => under(dir, file))))
                && !await doc.save()) return false;
        }
        return true;
    }

    async function buildWorkspace(action: 'build' | 'rebuild', task?: TaskExecution): Promise<boolean> {
        const executable = await findKeil();
        if (!executable) return false;
        const entries: { projectPath: string; targetName: string; order: number }[] = [];
        const snapshots = new Map<string, ProjectSnapshot>();
        for (const [order, path] of projects.entries()) {
            const key = keilPathKey(path);
            const indexed = projectIndex.get(key);
            const loaded = await readProjectSnapshot(path, indexed?.snapshot);
            if (!projects.some(candidate => keilPathKey(candidate) === key)) throw new ProjectConflict();
            if (indexed && projectIndex.get(key) === indexed) indexed.snapshot = loaded;
            const active = current();
            const saved = remembered.get(key);
            const preferred = active && keilPathKey(active.project.path) === key ? active.target.name
                : loaded.activeTarget ?? (typeof saved === 'string' ? saved : saved?.target);
            const target = loaded.project.targets.find(candidate => candidate.name === preferred) ?? loaded.project.targets[0];
            if (!target) continue;
            snapshots.set(`${key}\0${target.name}`, loaded);
            entries.push({ projectPath: path, targetName: target.name, order });
        }
        if (!entries.length) {
            void vscode.window.showInformationMessage(t('workspaceBuildEmpty'));
            return false;
        }
        for (const entry of entries) {
            const selected = snapshots.get(`${keilPathKey(entry.projectPath)}\0${entry.targetName}`)!;
            const target = selected.project.targets.find(candidate => candidate.name === entry.targetName)!;
            await preflight(selected, action);
            if (!await saveSources(selected, target)) {
                buildStatus = { kind: 'cancelled', action };
                update();
                return false;
            }
            await preflight(selected, action);
        }

        clearBuildReport();
        buildAttempt = undefined;
        buildStatus = { kind: 'running', action };
        output.show(true);
        output.appendLine(`\n${statusText(buildStatus)}`);
        update();
        let operationSignal: AbortSignal | undefined;
        return withOperation(action, task, async signal => {
            operationSignal = signal;
            const result = await runWorkspaceBuild({
                executable, entries, action, signal,
                onOutput: text => {
                    output.append(text);
                    if (task?.writeChunk) task.writeChunk(text);
                    else task?.write(text);
                },
                run: async (tool, runAction, projectPath, targetName, runSignal, _beforeSpawn, onOutput) => {
                    const key = keilPathKey(projectPath);
                    const indexed = projectIndex.get(key);
                    const loaded = await readProjectSnapshot(projectPath, indexed?.snapshot);
                    if (!projects.some(candidate => keilPathKey(candidate) === key)) throw new ProjectConflict();
                    const target = loaded.project.targets.find(candidate => candidate.name === targetName);
                    if (!target) throw new ProjectConflict();
                    const planned = snapshots.get(`${key}\0${targetName}`);
                    if (planned && !planned.projectBytes.equals(loaded.projectBytes)) throw new ProjectConflict();
                    await preflight(loaded, runAction);
                    const quiet = await disableBuildSound(loaded, () => checkDirty(loaded));
                    if (indexed && projectIndex.get(key) === indexed) indexed.snapshot = quiet;
                    if (snapshot && keilPathKey(snapshot.project.path) === key) {
                        setSnapshot(quiet, targetName, true, loaded);
                    }
                    await preflight(quiet, runAction);
                    runSignal?.throwIfAborted();
                    const entryLabel = t('workspaceBuildEntry', basename(projectPath)).replace('{1}', targetName);
                    output.appendLine(`\n${entryLabel}`);
                    task?.write(`${entryLabel}\n`);
                    return runUv4(tool, runAction, projectPath, targetName, runSignal, async () => {
                        await preflight(quiet, runAction);
                        runSignal?.throwIfAborted();
                    }, onOutput);
                }
            });
            if (result.failed?.error instanceof ProjectConflict) throw result.failed.error;
            buildStatus = { kind: result.cancelled ? 'cancelled' : result.success ? 'success' : 'failed', action };
            if (result.failed) {
                const failed = `${basename(result.failed.entry.projectPath)} / ${result.failed.entry.targetName}`;
                output.appendLine(t('workspaceBuildFailed', failed));
                task?.write(`${t('workspaceBuildFailed', failed)}\n`);
                if (!result.cancelled) void vscode.window.showErrorMessage(t('workspaceBuildFailed', failed));
            }
            update();
            return result.success;
        }).catch(error => {
            buildStatus = { kind: operationSignal?.aborted ? 'cancelled' : 'failed', action };
            update();
            throw error;
        });
    }

    async function compileSource(selected: ProjectSnapshot, target: KeilTarget, sourcePath: string,
        expectedRevision: number, task?: TaskExecution): Promise<boolean> {
        await preflight(selected, 'build');
        if (!await saveSources(selected, target)) return false;
        await cppSync;
        await preflight(selected, 'build');
        if (selected !== snapshot || target !== current()?.target || revision !== expectedRevision || disposed) throw new ProjectConflict();
        const toolchain = cppTargets.find(entry => entry.target === target)?.tools ?? {};
        const plan = planSingleFileCompile({ projectPath: selected.project.path, target, sourcePath, environment: toolchain });
        if (!plan.supported) {
            const message = t('singleCompileUnsupported', plan.reason);
            output.appendLine(message);
            void vscode.window.showWarningMessage(message);
            return false;
        }
        clearBuildReport();
        const attempt: BuildAttempt = {
            projectPath: selected.project.path, target: target.name, action: 'build', started: performance.now(),
            executable: plan.executable, status: { kind: 'running', action: 'build' }
        };
        buildAttempt = attempt;
        buildStatus = attempt.status;
        output.show(true);
        output.appendLine(`\n${t('singleCompileStart', basename(sourcePath)).replace('{1}', () => target.name)}`);
        update();
        return await withOperation('build', task, async signal => {
            const operationRevision = revision;
            try {
                await preflight(selected, 'build');
                signal.throwIfAborted();
                const result = await runSingleFileCompile(plan, signal, text => {
                    output.append(text);
                    if (task?.writeChunk) task.writeChunk(text);
                    else task?.write(text);
                }, undefined, async () => {
                    await preflight(selected, 'build');
                    if (selected !== snapshot || target !== current()?.target || revision !== operationRevision || disposed) {
                        throw new ProjectConflict();
                    }
                    signal.throwIfAborted();
                });
                if (signal.aborted || result.cancelled) {
                    attempt.status = buildStatus = { kind: 'cancelled', action: 'build' };
                    return false;
                }
                report = parseBuildLog(dirname(selected.project.path), result.output);
                rawBuildLog = result.output;
                publishBuildReport(diagnostics, report);
                attempt.exit = result.code === null ? result.signal ?? undefined : String(result.code);
                const failed = result.timedOut || result.outputTruncated || result.code !== 0 || !!report.errors;
                attempt.status = buildStatus = { kind: failed ? 'failed' : report.warnings ? 'warnings' : 'success', action: 'build' };
                output.appendLine(t('exitCode', String(result.code ?? result.signal ?? '-')));
                if (failed && !task) output.show(true);
                offerReport(true);
                return !failed;
            } catch (error) {
                if (signal.aborted) {
                    attempt.status = buildStatus = { kind: 'cancelled', action: 'build' };
                    return false;
                }
                attempt.status = buildStatus = { kind: 'failed', action: 'build' };
                throw error;
            } finally {
                attempt.elapsed = performance.now() - attempt.started;
                update();
            }
        });
    }

    async function run(action: Action, initial: ProjectSnapshot, initialTarget: KeilTarget, task?: TaskExecution,
        combined = false, signal = task?.signal): Promise<boolean> {
        let selected = initial;
        let target = initialTarget;
        if (isDebug(action) && !isCortexTarget(target)) throw new UserError('cortexOnly');
        selected = await refreshSelection(selected, target.name);
        target = selected.project.targets.find(entry => entry.name === target.name) ?? target;
        const profile = flashProfile({ project: selected.project, target });
        const pyocd = action === 'flash' && profile.backend === 'pyocd';
        const externalFlash = action === 'flash' && profile.backend !== 'uv4';
        if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
        if (!isDebug(action) && !windows && !externalFlash) throw new UserError('windowsOnly');
        const project = selected.project;
        const attempt: BuildAttempt | undefined = action === 'build' || action === 'rebuild'
            ? { projectPath: project.path, target: target.name, action, started: performance.now(), status: { kind: 'running', action } }
            : undefined;
        if (attempt) {
            buildAttempt = attempt;
            clearBuildReport();
        }
        let status: Status = { kind: 'ready' };
        const setStatus = (kind: Status['kind']) => {
            status = { kind, action };
            if (attempt) attempt.status = status;
            if (action === 'flash') flashStatus = status;
            else if (isDebug(action)) debugStatus = status;
            else buildStatus = status;
        };
        if (action === 'flash') flashDetail = undefined;
        setStatus(action === 'flash' ? 'preparing' : 'running');
        update();
        const write = (line: string) => {
            output.appendLine(line);
            task?.write(line);
        };
        const building = !!attempt;
        const imagePath = targetFirmware(project, target, profile.backend);
        let previousImage: FirmwareFile | undefined;
        let confirmedBuild = false;
        let cleaning = false;
        let programming = false;
        const cancelling = () => { setStatus('cancelling'); update(); };
        signal?.addEventListener('abort', cancelling, { once: true });
        try {
            if (!isDebug(action)) {
                if (action !== 'clean') output.show(true);
                write(`\n[${new Date().toLocaleTimeString(language)}] ${statusText(status)} · ${project.name} / ${target.name}`);
            }
            await preflight(selected, action);
            signal?.throwIfAborted();
            if (action === 'debug' || action === 'attach' || action === 'debugQuick') {
                const request = action === 'attach' ? 'attach' : 'launch';
                const beforeStart = async () => {
                    await preflight(selected, action);
                    signal?.throwIfAborted();
                    if (activeOperation) {
                        activeOperation.handedOff = true;
                        revision++;
                        update();
                    }
                    preLaunch = true;
                };
                const result = action === 'debugQuick'
                    ? await startTargetDebugQuick(selected.project, target, request, context.workspaceState, t,
                        beforeStart, windows && !!uv4, debugConnection(), signal)
                    : await startTargetDebug(selected.project, target, request, context.workspaceState, t,
                        beforeStart, windows && !!uv4, debugConnection(), signal);
                if (result === 'build') {
                    setStatus('cancelled');
                    await run('build', selected, target, task, false, signal);
                    return false;
                }
                setStatus(result);
                return result === 'started';
            }
            let executable: string | undefined;
            let nativeImage: { file: FirmwareFile; digest: string } | undefined;
            if (action === 'flash') {
                if (!externalFlash && target.externalFlash) throw new UserError('flashExternalTool');
                if (externalFlash && !isPyOcdImage(imagePath)) throw new UserError('flashUnsupportedImage');
                if (!imagePath) throw new UserError('flashExecutableRequired');
                const image = await readFirmware(imagePath);
                if (!image) throw new UserError('flashBuildFirst');
                const provenance = firmwareHistory.provenance(firmwareOwner(selected, target), image);
                if (combined && provenance !== 'recent') {
                    throw new UserError('flashBuildImageUnverified');
                }
                const digest = await fingerprintFirmware(image);
                if (!digest) throw new UserError('flashNoFirmware');
                if (!externalFlash && !(executable = await findKeil())) {
                    setStatus('cancelled');
                    return false;
                }
                const prepared = pyocd ? await preparePyOcdFlash(profile, { path: image.path, digest }, context.extensionUri.fsPath, t,
                    probes => {
                        inventory = probes ? { key: flashKey(project.path, target), probes } : undefined;
                        flashPanel?.update();
                    }, signal) : externalFlash ? await prepareNativeFlash(profile,
                        { path: image.path, digest }, dirname(project.path), t, signal) : undefined;
                signal?.throwIfAborted();
                const connection = prepared?.connection ?? `${t('flashNative')} · ${t('flashNativeProbe')}`;
                const warning = provenance === 'recent' ? undefined : t(provenanceText[provenance]);
                setStatus('confirming');
                update();
                const proceed = t(warning ? 'flashExisting' : 'flash');
                if (!await confirmOperation(t('flashConfirm', target.name), proceed, t('cancelOperation'), image.path,
                    warning, [connection, t('flashProjectLabel', project.path), warning].filter(Boolean).join(' · '))) {
                    setStatus('cancelled');
                    return false;
                }
                signal?.throwIfAborted();
                setStatus('running');
                update();
                write(statusText(status));
                write(connection);
                write(image.path);
                if (prepared) {
                    await preflight(selected, action);
                    signal?.throwIfAborted();
                    programming = true;
                    const result = await prepared.run(line => {
                        write(line);
                        flashDetail = line.trim().slice(0, 360);
                        flashPanel?.update();
                    });
                    if (signal?.aborted) {
                        setStatus('cancelled');
                        flashDetail = t('flashInterrupted');
                        write(flashDetail);
                        return false;
                    }
                    write(t('exitCode', String(result.code)));
                    if (pyocd && result.code === probeChangedExitCode) await scanProbes(project.path, target);
                    setStatus(result.code ? 'failed' : 'success');
                    if (!result.code) flashDetail = undefined;
                    return result.code === 0;
                }
                nativeImage = { file: image, digest };
            } else if (action === 'clean') {
                if (!await confirmOperation(t('cleanConfirm'), t(action), t('cancelOperation'))) {
                    setStatus('cancelled');
                    return false;
                }
            } else if (!await saveSources(selected, target)) {
                setStatus('cancelled');
                return false;
            }
            executable ??= await findKeil();
            if (!executable) {
                setStatus('cancelled');
                return false;
            }
            await preflight(selected, action);
            signal?.throwIfAborted();
            const quiet = await disableBuildSound(selected, () => checkDirty(selected));
            if (quiet !== selected) {
                setSnapshot(quiet, target.name, true, selected);
                await rememberSelection();
            }
            cleaning = action === 'clean';
            if (attempt) attempt.executable = executable;
            let streamed = false;
            let trailingNewline = true;
            const result = await runUv4(executable, action, project.path, target.name, signal, async () => {
                if (nativeImage && await fingerprintFirmware(nativeImage.file) !== nativeImage.digest) {
                    throw new UserError('flashImageChanged');
                }
                await preflight(quiet, action);
                if (nativeImage && !sameFirmware(nativeImage.file, await readFirmware(nativeImage.file.path))) {
                    throw new UserError('flashImageChanged');
                }
                if (building || cleaning) previousImage = await readFirmware(imagePath);
                signal?.throwIfAborted();
                programming = action === 'flash';
            }, text => {
                streamed = true;
                trailingNewline = text.endsWith('\n');
                output.append(text);
                if (task?.writeChunk) task.writeChunk(text);
                else task?.write(text);
            });
            if (attempt) attempt.exit = result.code === null ? result.signal ?? undefined : String(result.code);
            if (streamed && !trailingNewline) write('');
            if (result.outputTruncated) write(t('buildLogTruncated'));
            if (result.cancelled || signal?.aborted) {
                setStatus('cancelled');
                if (programming) {
                    flashDetail = t('flashInterrupted');
                    write(flashDetail);
                }
                return false;
            }
            if (!streamed) write(result.output.trimEnd() || t('noLog'));
            write(t('exitCode', String(result.code ?? result.signal ?? '-')));
            const parsed = building ? parseBuildLog(dirname(project.path), result.output) : undefined;
            if (parsed) {
                report = parsed;
                rawBuildLog = result.output;
                revision++;
                publishBuildReport(diagnostics, parsed);
            } else if (action === 'clean' && uv4Succeeded(action, result)) {
                revision++;
                resetReport();
            }
            const incomplete = building && combined && !parsed?.hasTotals;
            if (incomplete) write(t('flashBuildUnconfirmed'));
            const failed = incomplete || !uv4Succeeded(action, result) || !!parsed?.errors;
            confirmedBuild = building && !failed && !!parsed?.hasTotals;
            setStatus(failed ? 'failed' : result.code === 1 ? 'warnings' : 'success');
            if (failed && !task) output.show(true);
            if (building && !failed) await ensureElfArtifact(target.executable).catch(logError);
            offerReport(building);
            return !failed;
        } catch (error) {
            if (signal?.aborted) {
                setStatus('cancelled');
                if (programming) {
                    flashDetail = t('flashInterrupted');
                    write(flashDetail);
                }
                return false;
            }
            setStatus('failed');
            if (error instanceof PyOcdExecutionError || error instanceof NativeFlashExecutionError) {
                flashDetail = programming ? t('flashInterrupted') : error.message;
                write(error.message);
                if (programming) write(flashDetail);
                return false;
            }
            if (error instanceof ProjectConflict || error instanceof UserError || error instanceof FlashGuidance) {
                if (action === 'flash') flashDetail = error instanceof UserError ? t(error.key)
                    : error instanceof FlashGuidance ? error.message : t('projectChanged');
                throw error;
            }
            write(String(error));
            void vscode.window.showErrorMessage(t('failed', t(action === 'debugQuick' ? 'debug' : action)));
            return false;
        } finally {
            signal?.removeEventListener('abort', cancelling);
            if (attempt) attempt.elapsed = performance.now() - attempt.started;
            if (isDebug(action)) preLaunch = false;
            else {
                if (building || cleaning) {
                    firmwareHistory.recordBuild(firmwareOwner(selected, target), previousImage, await readFirmware(imagePath), confirmedBuild);
                }
                await updateArtifacts();
                write(statusText(status));
            }
        }
    }

    function sourceRef(value: unknown) {
        const match = typeof value === 'string' ? /^(\d+):(\d+|rte)(?::(\d+))?$/.exec(value) : null;
        return match && Number(match[1]) === revision
            ? { group: match[2] === 'rte' ? undefined : Number(match[2]), file: match[3] === undefined ? undefined : Number(match[3]) }
            : undefined;
    }

    function editTarget(selected: ProjectSnapshot, target: KeilTarget, section?: SettingsSection): void {
        let loaded = selected;
        const projectKey = keilPathKey(selected.project.path);
        const name = target.name;
        showTargetSettings(context.extensionUri, language, {
            loaded: () => ({ snapshot: loaded, target }),
            advanceSnapshot(next) { loaded = next; },
            async reload() {
                requestRefresh();
                await settleProjectRefresh();
                if (!snapshot || broken || disposed || name !== targetName || keilPathKey(snapshot.project.path) !== projectKey) return false;
                const refreshed = snapshot.project.targets.find(entry => entry.name === name);
                if (!refreshed) return false;
                loaded = snapshot;
                target = refreshed;
                return true;
            },
            async save(edit) {
                await settleProjectRefresh();
                if (busy || disposed) throw new Error(t('settingsBusy'));
                if (!vscode.workspace.isTrusted) throw new Error(t('editTrust'));
                if (broken || loaded !== snapshot || name !== targetName) throw new TargetSettingsConflict(t('settingsChanged'));
                busy = true;
                update();
                try {
                    await preflight(loaded, 'edit');
                    loaded = await editProject(loaded, name, edit, () => checkDirty(loaded));
                    target = loaded.project.targets.find(entry => entry.name === name)!;
                    setSnapshot(loaded);
                    await cppSync;
                    requestRefresh();
                } catch (error) {
                    logError(error);
                    if (error instanceof ProjectConflict) {
                        requestRefresh();
                        throw new TargetSettingsConflict(conflictMessage(error, 'settingsChanged'));
                    }
                    if (error instanceof UserError) throw new Error(t(error.key));
                    throw error;
                } finally {
                    busy = false;
                    update();
                    resumeBackgroundWork();
                }
            }
        }, section);
    }

    async function receive(message: unknown, fromView = true, task?: TaskExecution, architecture?: KeilProduct): Promise<boolean | undefined> {
        if (!message || typeof message !== 'object' || !('action' in message) || typeof message.action !== 'string') return;
        let action = message.action;
        const { value, revision: seen, directory, sourceContext: rawSourceContext } = message as {
            value?: unknown; revision?: unknown; directory?: unknown; sourceContext?: unknown;
        };
        if (action === 'renameSelection' || action === 'deleteSelection') {
            const kind = /^sourceDirectory/.test(String(rawSourceContext)) ? 'Folder'
                : /^sourceFile/.test(String(rawSourceContext)) ? 'File' : undefined;
            if (!kind) return false;
            action = `${action === 'renameSelection' ? 'rename' : 'delete'}${kind}`;
        }
        // Protected means "in the workspace but outside the source root"; it is still editable through
        // the metadata/disk paths below, so the tree action checks decide writability, not this suffix.
        const sourceContext = typeof rawSourceContext === 'string' && !physicalSourceActions.has(action)
            ? rawSourceContext.replace(/Protected$/, '') : rawSourceContext;
        if (fromView && typeof rawSourceContext === 'string' && rawSourceContext.endsWith('ReadOnly')
            && (editActions.has(action) || action === 'renameSelection' || action === 'deleteSelection')) {
            void vscode.window.showWarningMessage(t('readOnlySource'));
            return false;
        }
        if (action === 'language' && (value === 'en' || value === 'zh-CN')) {
            language = value;
            nativeFlashTools.clear();
            update();
            await context.globalState.update(languageKey, language);
            return;
        }
        if (action === 'output') { output.show(true); return; }
        if (action === 'stop') {
            if (disposed || !activeOperation || activeOperation.handedOff || (fromView && seen !== revision)) return false;
            activeOperation.controller.abort();
            update();
            return true;
        }
        if (action === 'problems') { await vscode.commands.executeCommand('workbench.actions.view.problems'); return; }
        if (action === 'buildFlash') {
            flashPanel?.show();
            return;
        }
        if (action === 'pythonSettings') {
            await vscode.commands.executeCommand('workbench.action.openSettings', 'keilUtility.pyocdPython');
            return;
        }
        if (action === 'installFlashTool') {
            const backend = flashProfile().backend;
            const guide = backend === 'jlink' ? 'https://www.segger.com/downloads/jlink/'
                : backend === 'openocd' ? 'https://github.com/openocd-org/openocd/releases'
                    : 'https://pyocd.io/docs/installing';
            const copy = backend === 'pyocd' ? t('flashInstallCopyCommand') : undefined;
            const choose = backend === 'openocd' || backend === 'jlink' ? t('flashInstallChoose') : undefined;
            const picked = await vscode.window.showInformationMessage(t('flashInstallHint'), t('flashInstallOpen'),
                ...(choose ? [choose] : []), ...(copy ? [copy] : []));
            if (picked === t('flashInstallOpen')) await vscode.env.openExternal(vscode.Uri.parse(guide));
            else if (choose && picked === choose) {
                const files = await vscode.window.showOpenDialog({
                    title: t('flashInstallChoose'), canSelectFiles: true, canSelectMany: false,
                    filters: backend === 'openocd' ? { OpenOCD: ['exe'] } : { 'J-Link': ['exe'] }
                });
                const file = files?.[0];
                if (file?.scheme === 'file') {
                    const setting = backend === 'openocd' ? 'openocdPath' : 'jlinkPath';
                    await vscode.workspace.getConfiguration('keilUtility').update(setting, file.fsPath, vscode.ConfigurationTarget.Global);
                    void vscode.window.showInformationMessage(t('flashInstallChosen', file.fsPath));
                }
            } else if (copy && picked === copy) {
                await vscode.env.clipboard.writeText('python -m pip install --upgrade pyocd');
                void vscode.window.showInformationMessage(t('flashInstallCopied'));
            }
            return;
        }
        if (action === 'detectAnyChip') {
            if (chipDetecting) return false;
            const selected = current();
            chipDetecting = true;
            chipDetectError = undefined;
            update();
            try {
                const stored = flashProfile(selected);
                const profile: FlashProfile = stored.backend === 'openocd' ? stored : {
                    backend: 'openocd', adapter: stored.adapter, probe: stored.probe
                };
                const configured = vscode.workspace.getConfiguration('keilUtility').get<string>('openocdPath', '');
                const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('chipDetecting') },
                    () => detectChip({
                        backend: 'openocd', profile, cwd: selected ? dirname(selected.project.path) : context.extensionUri.fsPath,
                        device: undefined, configuredPath: configured
                    }));
                chipDetection = { family: found.family, core: found.core, deviceId: found.deviceId };
                if (!found.family) chipDetectError = t('chipDetectFailed');
            } catch (error) {
                logError(error);
                chipDetectError = error instanceof Error ? error.message : t('chipDetectFailed');
            } finally {
                chipDetecting = false;
                update();
            }
            return true;
        }
        if (action === 'detectChip') {
            const selected = current();
            const profile = selected && flashProfile(selected);
            if (!selected || !profile) return false;
            if (profile.backend !== 'openocd') { void vscode.window.showWarningMessage(t('chipDetectOpenOcdOnly')); return false; }
            try {
                const configured = vscode.workspace.getConfiguration('keilUtility').get<string>('openocdPath', '');
                const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('chipDetecting') },
                    () => detectChip({ backend: 'openocd', profile, cwd: dirname(selected.project.path), device: selected.target.device, configuredPath: configured }));
                if (found.family) void vscode.window.showInformationMessage(t('chipDetected', found.family));
                else void vscode.window.showWarningMessage(t('chipDetectFailed'));
            } catch (error) {
                void vscode.window.showErrorMessage(t('chipDetectFailed') + ' ' + (error instanceof Error ? error.message : ''));
            }
            return;
        }
        if (action === 'flashToolSettings') {
            await autoDetectFlashTools();
            const setting = flashProfile().backend === 'jlink' ? 'jlinkPath' : 'openocdPath';
            await vscode.commands.executeCommand('workbench.action.openSettings', `keilUtility.${setting}`);
            return;
        }
        if (action === 'debuggerSettings') {
            await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:marus25.cortex-debug');
            return;
        }
        await settleProjectRefresh();
        const selected = current();
        const ref = sourceRef(value);
        if (action === 'recoverLaunch' || action === 'recoverAttach') {
            const block = operationBlock();
            if (!fromView || seen !== revision || block || debugSessions.size || !selected || !isCortexTarget(selected.target)) return false;
            const request = action === 'recoverLaunch' ? 'launch' : 'attach';
            const status = readTargetDebugStatus(selected.project, selected.target, request, context.workspaceState, artifacts, t);
            const recovery = debugRecoveryAction(request, status, !buildBlockReason(block));
            if (!recovery || value !== recovery) return false;
            action = recovery;
        }
        if ((action === 'open' || action === 'revealSource') && selected && ref?.file !== undefined) {
            const source = ref.group === undefined ? selected.target.rte?.[ref.file] : selected.target.groups[ref.group]?.files[ref.file];
            if (source) {
                const uri = vscode.Uri.file(source.path);
                const target = action === 'open' ? { preserveFocus: true, preview: false } : undefined;
                await vscode.commands.executeCommand(action === 'open' ? 'vscode.open' : 'revealFileInOS', uri, target)
                    .then(undefined, () => vscode.window.showErrorMessage(t('sourceFailed', source.name)));
            }
            return;
        }
        if (action === 'openArtifact' || action === 'revealArtifact') {
            if (typeof value !== 'string' || !selected || !isOutputArtifact(selected.project, selected.target, value)) return false;
            const uri = vscode.Uri.file(value);
            await vscode.commands.executeCommand(action === 'revealArtifact' ? 'revealFileInOS' : 'vscode.open', uri)
                .then(undefined, () => vscode.window.showErrorMessage(t('sourceFailed', basename(value))));
            return;
        }
        if (action === 'copyArtifactPath' && typeof value === 'string') {
            await vscode.env.clipboard.writeText(value);
            void vscode.window.showInformationMessage(t('artifactPathCopied'));
            return;
        }
        if (action === 'refreshOutput') {
            views.refreshOutput();
            return;
        }
        const entry = snapshot;
        const nestedBuild = preLaunch && !!task && !taskRunning && (action === 'build' || action === 'rebuild');
        if ((busy && !nestedBuild) || disposed) {
            task?.write(t('settingsBusy'));
            return false;
        }
        if (fromView && seen === revision && (action === 'flash' || action === 'buildAndProgram')) {
            const { flash } = buildFlashState();
            if (!(action === 'flash' ? flash.canProgram : flash.canBuildAndProgram)) {
                flashPanel?.update();
                return false;
            }
        }
        if (nestedBuild) taskRunning = true;
        busy = true;
        update();
        try {
            if (action === 'import') {
                if (!fromView && (Array.isArray(value) || value instanceof vscode.Uri)) {
                    const uris = Array.isArray(value) ? value.filter(uri => uri instanceof vscode.Uri) : [value];
                    if (uris.length) await importProjects(uris, architecture);
                } else {
                    const choice = await chooseProjects(t, entry?.project.path, architecture);
                    if (choice) await importProjects(choice.uris, choice.product, true);
                }
            } else if (action === 'discover') {
                const discovered = await updateProjects(false);
                for (const root of discovered.truncatedRoots) output.appendLine(t('projectScanLimitDetail', root));
                const notices: string[] = [];
                if (discovered.truncatedRoots.length) notices.push(t('projectScanLimited'));
                if (discovered.workspaceReadFailures.some(failure => failure.cached)) notices.push(t('workspaceReadCached'));
                if (discovered.workspaceReadFailures.some(failure => !failure.cached)) notices.push(t('workspaceReadFailed'));
                if (notices.length) notices.push(t('projectScanSeeOutput'));
                views.showProjectStatus('projectsRefreshed', String(discovered.projects.length), notices.join(' · '));
                if (!snapshot && selection !== null) await loadDiscovered(discovered, discovered.folderRevision);
                else {
                    await refresh();
                    void updateArtifacts();
                }
                await reconcileProjectFolders([], undefined, discovered.folderRevision);
            } else if (action === 'useProject' || action === 'project') {
                // A native row identifies a path, not a target or index in the previous snapshot.
                const fromProjectRow = action === 'useProject' && typeof value === 'string';
                if (fromView && seen !== revision && !fromProjectRow) throw new ProjectConflict();
                const choices = projects.map(path => ({ path, label: basename(path), description: dirname(path),
                    detail: entry && keilPathKey(entry.project.path) === keilPathKey(path) ? t('activeProjectIndicator') : undefined }));
                const path = typeof value === 'string' ? choices.find(item => keilPathKey(item.path) === keilPathKey(value))?.path
                    : (await vscode.window.showQuickPick(choices, { title: t('switchProject'), matchOnDescription: true }))?.path;
                if (path) {
                    if (!entry || keilPathKey(path) !== keilPathKey(entry.project.path)) {
                        await loadProject(vscode.Uri.file(path));
                    }
                    await allowProjectFolders([path]);
                    if (!await reconcileProjectFolders([path])) await syncCpp();
                }
            } else if (action === 'exitProject') {
                if (!fromView || seen === revision) {
                    const requested = typeof value === 'string' ? value : !fromView ? entry?.project.path : undefined;
                    const file = requested && projects.find(path => keilPathKey(path) === keilPathKey(requested));
                    if (file) await exitProject(file);
                }
            } else if (action === 'restoreProject') {
                await restoreProject(!fromView && typeof value === 'string' ? value : undefined);
            } else if (action === 'configureInstallation') {
                if (fromView && seen !== revision) throw new ProjectConflict();
                await configureInstallation();
            } else if (action === 'detectInstallation') {
                if (!windows) throw new UserError('windowsOnly');
                if (!await refreshKeilInstallation()) throw new UserError('keilMissing');
            } else if (action === 'checkEnvironment') {
                await checkEnvironment();
            } else if (action === 'language') {
                const picked = await vscode.window.showQuickPick([{ label: '简体中文', value: 'zh-CN' }, { label: 'English', value: 'en' }],
                    { title: t('language') });
                if (picked) {
                    language = languageFromState(picked.value);
                    nativeFlashTools.clear();
                    await context.globalState.update(languageKey, language);
                }
            } else if (action === 'settings') {
                await openKeilSettings();
            } else if (action === 'workspaceBuild' || action === 'workspaceRebuild') {
                if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
                if (!windows) throw new UserError('windowsOnly');
                return await buildWorkspace(action === 'workspaceRebuild' ? 'rebuild' : 'build', task);
            } else if (entry && selected) {
                const { target } = selected;
                if (action === 'refresh') {
                    await refresh();
                    views.update(true);
                    updateArtifacts();
                } else if (fromView && (seen !== revision ||
                    ((action === 'openProject' || action === 'openKeil') &&
                        (typeof value !== 'string' || keilPathKey(value) !== keilPathKey(entry.project.path))))) {
                    throw new ProjectConflict();
                } else if (action === 'target') {
                    await selectTarget(entry, !fromView && typeof value === 'string' ? value : undefined);
                } else if (action === 'createTarget') {
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    await preflight(entry, action);
                    const source = await chooseTargetCopySource(entry.project.targets, targetName, t);
                    if (!source) return false;
                    const name = await promptTargetName(entry.project.targets, t);
                    if (!name) return false;
                    await preflight(entry, action);
                    if (entry !== snapshot || target !== current()?.target || disposed) throw new ProjectConflict();
                    const next = await createProjectTarget(entry, name, source.name, () => checkDirty(entry));
                    if (next !== entry) {
                        setSnapshot(next, name, true);
                        await rememberSelection();
                        requestRefresh();
                    }
                } else if (action === 'deleteTarget') {
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    await preflight(entry, action);
                    const doomed = await chooseTargetToDelete(entry.project.targets, targetName, entry.activeTarget, t);
                    if (!doomed || !await confirmOperation(t('targetDeleteConfirm', doomed.name), t('targetDelete'),
                        t('cancelOperation'), undefined, t('targetDeleteDetail'))) return false;
                    await preflight(entry, action);
                    if (entry !== snapshot || target !== current()?.target || disposed) throw new ProjectConflict();
                    const next = await deleteProjectTarget(entry, doomed.name, () => checkDirty(entry));
                    if (next !== entry) {
                        setSnapshot(next, target.name, true);
                        await rememberSelection();
                        requestRefresh();
                    }
                } else if (action === 'selectCompiler') {
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    await preflight(entry, action);
                    if (target.product !== 'ARM') throw new UserError('compilerFamilyFixed');
                    const executable = await findKeil();
                    if (!executable) return;
                    const compilers = listKeilCompilers(await readKeilInstallation(executable), target.product);
                    if (!compilers.length) throw new UserError('compilerNoCandidates');
                    const selectedCompiler = await vscode.window.showQuickPick(compilers.map(compiler => ({
                        label: `${compiler.toolchain} - ${compiler.version}`,
                        description: isSelectedCompiler(target, compiler) ? t('compilerCurrent') : compiler.compilerFolder,
                        detail: compiler.executable, compiler
                    })), { title: t('compilerSelect'), matchOnDetail: true, ignoreFocusOut: true });
                    if (selectedCompiler) {
                        await preflight(entry, action);
                        setSnapshot(await editProject(entry, target.name, { kind: 'selectCompiler', compiler: selectedCompiler.compiler },
                            () => checkDirty(entry)));
                        await cppSync;
                        requestRefresh();
                        void vscode.window.showInformationMessage(t('compilerChanged', selectedCompiler.label));
                    }
                } else if (action === 'openProject') {
                    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(entry.project.path));
                } else if (action === 'editSourceOptions') {
                    if (!fromView || ref?.group === undefined || (ref.file === undefined
                        ? sourceContext !== 'sourceGroup' && sourceContext !== 'sourceGroupExcluded'
                        : sourceContext !== 'sourceFile' && sourceContext !== 'sourceFileExcluded')) return false;
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    await preflight(entry, action);
                    const edit = await promptSourceControls(target, ref.group, ref.file, t);
                    if (!edit) return false;
                    await preflight(entry, action);
                    if (entry !== snapshot || target !== current()?.target || seen !== revision || disposed) throw new ProjectConflict();
                    setSnapshot(await editProject(entry, target.name, edit, () => checkDirty(entry)));
                    await cppSync;
                    requestRefresh();
                } else if (action === 'inspectSourceOptions') {
                    if (!fromView || ref?.group === undefined || (ref.file === undefined
                        ? sourceContext !== 'sourceGroup' && sourceContext !== 'sourceGroupExcluded'
                        : sourceContext !== 'sourceFile' && sourceContext !== 'sourceFileExcluded')) return false;
                    await cppSync;
                    await preflight(entry, action);
                    if (entry !== snapshot || target !== current()?.target || seen !== revision || disposed) throw new ProjectConflict();
                    const inspection = inspectSourceOptions(entry.project, target, { group: ref.group, file: ref.file },
                        path => cpp.sourceProjection(vscode.Uri.file(path)));
                    if (inspection) await sourceOptionsView.show(inspection, t);
                } else if (action === 'compileFile') {
                    if (!fromView || ref?.group === undefined || ref.file === undefined || sourceContext !== 'sourceFile') return false;
                    const source = target.groups[ref.group]?.files[ref.file];
                    if (!source || entry !== snapshot || target !== current()?.target || seen !== revision) throw new ProjectConflict();
                    return await compileSource(entry, target, source.path, seen as number, task);
                } else if (action === 'exportCompilationDatabase') {
                    await preflight(entry, action);
                    const expectedRevision = revision;
                    const destination = await vscode.window.showSaveDialog({
                        title: t('compilationDatabaseTitle'), saveLabel: t('compilationDatabaseExport'),
                        defaultUri: vscode.Uri.file(join(dirname(entry.project.path), 'compile_commands.json')),
                        filters: { JSON: ['json'] }
                    });
                    if (!destination) return false;
                    if (destination.scheme !== 'file') throw new UserError('compilationDatabaseLocalOnly');
                    const checkDestination = () => {
                        if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
                        if (entry !== snapshot || target !== current()?.target || revision !== expectedRevision || disposed) {
                            throw new ProjectConflict();
                        }
                        if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file'
                            && keilPathKey(document.uri.fsPath) === keilPathKey(destination.fsPath))) {
                            throw new UserError('compilationDatabaseUnsaved');
                        }
                    };
                    const beforeWrite = async () => {
                        checkDestination();
                        await preflight(entry, action);
                        checkDestination();
                    };
                    await cppSync;
                    await beforeWrite();
                    const tools = cppTargets.find(candidate => candidate.target === target)?.tools ?? {};
                    const records = await exportCompilationDatabase(destination.fsPath,
                        { projectPath: entry.project.path, target, environment: tools }, beforeWrite, checkDestination);
                    const message = t('compilationDatabaseExported', String(records.length)).replace('{1}', destination.fsPath);
                    output.appendLine(message);
                    void vscode.window.showInformationMessage(message);
                } else if (action === 'revealProjectFolder') {
                    await showProjectFolders([entry.project.path], entry.project.path);
                } else if (action === 'refreshArtifacts') {
                    await updateArtifacts();
                } else if (action === 'openOutputFolder') {
                    const uri = vscode.Uri.file(outputDirectory(entry.project, target));
                    const exists = await vscode.workspace.fs.stat(uri).then(stat => !!(stat.type & vscode.FileType.Directory), () => false);
                    if (!exists) throw new UserError('noOutputFolder');
                    await vscode.commands.executeCommand('revealFileInOS', uri);
                } else if (['targetSettings', 'includePaths', 'targetPaths', 'memorySettings'].includes(action)) {
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    await preflight(entry, action);
                    const section = action === 'includePaths' ? 'includePath'
                        : action === 'targetPaths' ? 'paths' : action === 'memorySettings' ? 'memory' : undefined;
                    editTarget(entry, target, section);
                } else if (action === 'openKeil') {
                    if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
                    if (!windows) throw new UserError('windowsOnly');
                    const executable = await findKeil();
                    if (executable) {
                        await preflight(entry, action);
                        await openUv4(executable, entry.project.path, target.name);
                    }
                } else if (action === 'setupCpp') {
                    if (vscode.extensions.getExtension('ms-vscode.cpptools')) {
                        await syncCpp();
                        if (!vscode.window.activeTextEditor) await vscode.commands.executeCommand('C_Cpp.ConfigurationProviderSelect');
                    } else {
                        await vscode.commands.executeCommand('extension.open', 'ms-vscode.cpptools');
                    }
                } else if (['setFlashBackend', 'scanProbes', 'setFlashProbe', 'setFlashChip'].includes(action)) {
                    if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
                    await preflight(entry, 'flash');
                    const profile = flashProfile(selected);
                    const key = flashKey(entry.project.path, target);
                    if (action === 'setFlashBackend') {
                        if (!['uv4', 'pyocd', 'openocd', 'jlink'].includes(String(value))
                            || !flashBackends(target).includes(value as FlashProfile['backend'])) return false;
                        await storeFlashProfile(entry, target, { ...profile, backend: value as FlashProfile['backend'] });
                        if (value === 'pyocd') await scanProbes(entry.project.path, target);
                    } else if (action === 'scanProbes') await scanProbes(entry.project.path, target);
                    else if (profile.backend !== 'pyocd') return false;
                    else if (action === 'setFlashChip') {
                        const device = pyOcdTargetId(value);
                        if (!device) throw new UserError('flashInvalidChip');
                        await storeFlashProfile(entry, target, { ...profile, target: device });
                    } else if (value === null || typeof value === 'string') {
                        const probe = inventory?.key === key && matchingProbe(inventory.probes ?? [], value ?? undefined);
                        if (value !== null && !probe) throw new UserError('flashProbeUnavailable');
                        await storeFlashProfile(entry, target, { ...profile, probe: value ?? undefined,
                            target: profile.target ?? (probe ? pyOcdTargetId(probe.target) : undefined) });
                    } else return false;
                    return true;
                } else if (action === 'selectFlashBackend' || action === 'selectFlashProbe' || action === 'configureFlash') {
                    if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
                    await preflight(entry, 'flash');
                    const profile = flashProfile();
                    let next: FlashProfile | undefined;
                    if (action === 'selectFlashBackend') {
                        const backends = [
                            ...(windows ? [{ label: t('flashNative'), detail: t('flashNativeDetail'), backend: 'uv4' as const }] : []),
                            ...(isCortexTarget(target) ? [
                                { label: 'pyOCD', backend: 'pyocd' as const, detail: 'CMSIS-DAP / ST-Link / J-Link' },
                                { label: 'OpenOCD', backend: 'openocd' as const, detail: 'CMSIS-DAP / ST-Link / J-Link' },
                                { label: 'J-Link Commander', backend: 'jlink' as const, detail: 'SEGGER J-Link' }
                            ] : [])
                        ];
                        const choice = await vscode.window.showQuickPick(backends.map(item => ({
                            ...item, description: item.backend === profile.backend ? t('activeProjectIndicator') : undefined
                        })), { title: t('flashBackendTitle') });
                        if (choice) next = { ...profile, backend: choice.backend };
                    } else if (profile.backend === 'pyocd') {
                        next = await selectFlashProbe(profile, target, context.extensionUri.fsPath, t);
                    } else if (profile.backend === 'openocd' || profile.backend === 'jlink') {
                        next = await selectNativeFlashProfile(profile, target, dirname(entry.project.path), t,
                            inventory?.key === flashKey(entry.project.path, target) ? inventory.probes : undefined);
                    } else if (windows) {
                        const open = await vscode.window.showQuickPick([
                            { label: t('flashNativeProbe'), detail: t('flashNativeDetail'), open: false },
                            { label: t('openKeil'), open: true }
                        ], { title: t('flashProbeTitle') });
                        if (open?.open) {
                            const executable = await findKeil();
                            if (executable) {
                                await preflight(entry, 'flash');
                                await openUv4(executable, entry.project.path, target.name);
                            }
                        }
                    }
                    if (next) await storeFlashProfile(entry, target, next);
                } else if (action === 'debuggerDetails') {
                    if (isCortexTarget(target)) await vscode.commands.executeCommand('extension.open', debuggerExtensionId);
                } else if (action === 'configureLaunch' || action === 'configureAttach') {
                    if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
                    if (!isCortexTarget(target)) throw new UserError('cortexOnly');
                    await preflight(entry, action);
                    await configureTargetDebug(entry.project, target, action === 'configureAttach' ? 'attach' : 'launch',
                        context.workspaceState, t, () => preflight(entry, action), debugConnection());
                } else if (action === 'exportLaunch' || action === 'exportAttach') {
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    if (!isCortexTarget(target)) throw new UserError('cortexOnly');
                    if (debugSessions.size) throw new UserError('probeBusy');
                    await preflight(entry, action);
                    const exportRevision = revision;
                    const checkExport = () => {
                        if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                        checkDirty(entry);
                        if (entry !== snapshot || target !== current()?.target || revision !== exportRevision || disposed) {
                            throw new ProjectConflict();
                        }
                    };
                    await exportTargetDebugProfile(entry.project, target, action === 'exportAttach' ? 'attach' : 'launch',
                        context.workspaceState, t, async () => {
                            await preflight(entry, action);
                            checkExport();
                        }, checkExport);
                } else if (action === 'buildAndProgram') {
                    if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
                    await preflight(entry, 'flash');
                    if (flashProfile(selected).backend === 'uv4' && target.externalFlash) throw new UserError('flashExternalTool');
                    return await withOperation('build', task, async signal => {
                        resetFlashStatus();
                        if (!await run('build', entry, target, task, true, signal) || !snapshot) return false;
                        if (signal.aborted) return false;
                        const next = current();
                        if (!next || next.project !== entry.project || next.target.name !== target.name) throw new ProjectConflict();
                        return await run('flash', snapshot, next.target, task, true, signal);
                    });
                } else if (isRun(action)) {
                    const operationAction = action;
                    return await withOperation(operationAction, task, signal => run(operationAction, entry, target, task, false, signal));
                } else if (physicalSourceActions.has(action)) {
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    if (!fromView) return false;
                    const folder = action.endsWith('Folder');
                    const source = folder ? /^sourceDirectory(?:Protected)?$/.test(String(sourceContext)) && typeof directory === 'string' ? directory : undefined
                        : /^sourceFile(?:Excluded|Ambiguous)?(?:Protected)?$/.test(String(sourceContext)) && ref?.group !== undefined && ref.file !== undefined
                            ? target.groups[ref.group]?.files[ref.file]?.path : undefined;
                    if (!source || !isAbsolute(source)) return false;
                    await preflight(entry, action);
                    if (fromView && (entry !== snapshot || seen !== revision || disposed)) throw new ProjectConflict();
                    const knownPaths = [...new Set([...projects, ...closed.values(), ...[...projectIndex.values()].map(item => item.path)])];
                    const known = [entry, ...await Promise.all(knownPaths.filter(path =>
                        keilPathKey(path) !== keilPathKey(entry.project.path)).map(path => readProjectSnapshot(path)))];
                    const next = await changeSourceOnDisk(entry, target, source, folder ? 'folder' : 'file',
                        action.startsWith('rename'), known, t, checkDirty);
                    if (next) {
                        setSnapshot(next);
                        requestRefresh();
                    }
                } else if (directoryActions.has(action)) {
                    const path = fromView && (sourceContext === 'sourceDirectory' || sourceContext === 'sourceDirectoryProtected')
                        && typeof directory === 'string' && isAbsolute(directory) ? directory : undefined;
                    const groupIndex = fromView && (action === 'createFile' || action === 'addFiles' || action === 'addFolder')
                        && (sourceContext === 'sourceGroup' || sourceContext === 'sourceGroupExcluded') && ref?.file === undefined
                        ? ref?.group : undefined;
                    const nativeGroup = groupIndex === undefined ? undefined : target.groups[groupIndex];
                    if (fromView && !path && !nativeGroup) return;
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    await preflight(entry, action);
                    if (fromView && (entry !== snapshot || seen !== revision || disposed)) throw new ProjectConflict();
                    const project = entry.project.path;
                    const parent = path ?? (nativeGroup ? sourceGroupStartDirectory(project, nativeGroup) : projectSourceRoot(project));
                    const checkEdit = () => checkSourceDestination(entry, parent);
                    checkEdit();
                    if (action === 'createFolder') {
                        const name = await promptSourcePath(parent, 'folder', t);
                        if (!name) return;
                        const directory = join(parent, name);
                        setSnapshot(await createSourceGroupDirectory(entry, target.name, name, { parent, checkEdit }));
                        views.update();
                        requestRefresh();
                        await views.revealPath(directory);
                        if (!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(parent))) {
                            await showProjectFolders([project], directory);
                        }
                    } else if (action === 'createFile') {
                        const name = await promptSourcePath(parent, 'file', t);
                        if (!name) return;
                        const source = join(parent, name);
                        const actual = dirname(source);
                        const destination = fs.existsSync(actual) ? actual : existingAncestor(actual);
                        checkSourceDestination(entry, destination);
                        let group: number | string | undefined = groupIndex;
                        if (group === undefined) {
                            const choice = sourceGroupChoices(project, target.groups, actual);
                            const usable = choice.groups.filter(index => !target.groups[index].excluded);
                            const preferred = basename(actual);
                            const emptyGroup = target.groups.findIndex(candidate => !candidate.directory && !candidate.files.length &&
                                !candidate.excluded && (candidate.name === '.' || candidate.name.toLowerCase() === preferred.toLowerCase()));
                            group = choice.defaultGroup ?? (emptyGroup >= 0 ? emptyGroup : usable[0] ?? choice.name);
                        }
                        setSnapshot(await createGroupSourceFile(entry, target.name, group, source,
                            () => checkSourceDestination(entry, fs.existsSync(actual) ? actual : existingAncestor(actual))));
                        views.update();
                        requestRefresh();
                        await vscode.window.showTextDocument(vscode.Uri.file(source), { preview: false }).then(undefined, error => {
                            logError(error);
                            void vscode.window.showErrorMessage(t('sourceFailed', basename(source)));
                        });
                        await views.revealPath(source);
                        if (!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dirname(source)))) {
                            await showProjectFolders([project], source);
                        }
                    } else {
                        const destinations = new Map<string, { directory: string; paths: string[] }>();
                        if (action === 'addFolder') {
                            const picked = await pickSourceFolder(parent, project, target, t);
                            if (!picked) return;
                            if (picked.edit) {
                                const next = await editProject(entry, target.name, picked.edit, checkEdit);
                                if (next !== entry) {
                                    setSnapshot(next);
                                    requestRefresh();
                                } else void vscode.window.showInformationMessage(t('sourceFolderAlreadyLinked'));
                                return;
                            }
                            if (!picked.paths.length) {
                                const edit = sourceDirectoryEdit(project, target, picked.directory);
                                if (!edit) {
                                    void vscode.window.showInformationMessage(t('sourceFolderAlreadyLinked'));
                                    return;
                                }
                                setSnapshot(await editProject(entry, target.name, edit, checkEdit));
                                requestRefresh();
                                void vscode.window.showInformationMessage(t('sourceFolderLinked', picked.directory));
                                return;
                            }
                            destinations.set(keilPathKey(picked.directory), picked);
                        } else {
                            const picked = await pickSourceFiles(parent, t);
                            if (!picked.length) return;
                            const paths = unregisteredSourceFiles(target, picked);
                            if (!paths.length) {
                                void vscode.window.showInformationMessage(t('noNewSourceFiles'));
                                return;
                            }
                            if (nativeGroup) destinations.set(keilPathKey(parent), { directory: parent, paths });
                            else for (const file of paths) {
                                const directory = dirname(file);
                                const key = keilPathKey(directory);
                                const destination = destinations.get(key);
                                if (destination) destination.paths.push(file);
                                else destinations.set(key, { directory, paths: [file] });
                            }
                        }
                        const batches = [];
                        const reserved: string[] = [];
                        for (const { directory, paths } of destinations.values()) {
                            const group = groupIndex ?? await chooseSourceGroup(project, target, directory, t, paths, reserved);
                            if (group === undefined) return;
                            if (typeof group === 'string') reserved.push(group);
                            batches.push(sourceFilesEdit(group, paths));
                        }
                        const next = await editProject(entry, target.name, { kind: 'addSourceBatches', batches }, checkEdit);
                        if (next !== entry) {
                            setSnapshot(next);
                            requestRefresh();
                        }
                    }
                } else if (editActions.has(action)) {
                    if (fromView && action !== 'addGroup') {
                        const validGroup = ref?.group !== undefined && ref.file === undefined
                            && (sourceContext === 'sourceGroup' || sourceContext === 'sourceGroupExcluded');
                        const validFile = ref?.group !== undefined && ref.file !== undefined
                            && (sourceContext === 'sourceFile' || sourceContext === 'sourceFileExcluded' || sourceContext === 'sourceFileAmbiguous');
                        if (action === 'removeFile' || action === 'moveFile' ? !validFile
                            : action === 'removeGroup' || action === 'renameGroup' ? !validGroup : !validFile && !validGroup) return;
                    }
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    await preflight(entry, action);
                    if (fromView && (entry !== snapshot || seen !== revision || disposed)) throw new ProjectConflict();
                    if (action === 'moveFile') {
                        const targetGroup = ref?.group === undefined
                            ? undefined : await chooseMoveTargetGroup(target, ref.group, t);
                        if (targetGroup === undefined) return false;
                        await preflight(entry, action);
                        if (entry !== snapshot || target !== current()?.target || seen !== revision || disposed) throw new ProjectConflict();
                        setSnapshot(await editProject(entry, target.name, {
                            kind: 'moveFile', group: ref!.group!, file: ref!.file!, targetGroup
                        }, () => checkDirty(entry)));
                        requestRefresh();
                        return true;
                    }
                    const edit = await promptProjectEdit(action, target, t, ref?.group, ref?.file);
                    if (edit) {
                        setSnapshot(await editProject(entry, target.name, edit, () => checkDirty(entry)));
                        requestRefresh();
                    }
                }
            }
        } catch (error) {
            logError(error);
            if (error instanceof ProjectConflict) {
                requestRefresh();
                const message = conflictMessage(error, 'projectChanged');
                task?.write(message);
                void vscode.window.showWarningMessage(message);
            } else if (error instanceof UserError) {
                task?.write(t(error.key));
                void vscode.window.showWarningMessage(t(error.key));
            } else if (error instanceof SourceCreationError) {
                const cause = error.cause;
                if (cause) logError(cause);
                let message = t(error.key, error.path);
                if (cause instanceof ProjectConflict) {
                    requestRefresh();
                    message = `${conflictMessage(cause, 'projectChanged')} ${message}`;
                } else if (cause instanceof UserError) {
                    message = `${t(cause.key)} ${message}`;
                }
                task?.write(message);
                void vscode.window.showWarningMessage(message);
            } else if (error instanceof FlashGuidance || error instanceof SourceOperationError) {
                if (error.cause) logError(error.cause);
                void vscode.window.showErrorMessage(error.message);
            } else if (error instanceof UnsupportedSingleFileCompile) {
                task?.write(error.message);
                void vscode.window.showWarningMessage(error.message);
            } else {
                const key = action === 'useProject' || action === 'project' ? 'projectActivationFailed'
                    : action === 'import' || action === 'restoreProject' ? 'importFailed'
                    : action === 'refresh' || action === 'discover' ? 'projectUnavailable'
                    : ['selectFlashBackend', 'selectFlashProbe', 'configureFlash', 'setFlashBackend', 'setFlashProbe', 'setFlashChip'].includes(action) ? 'flashOptionsFailed'
                    : editActions.has(action) ? 'editFailed' : 'failed';
                task?.write(t(key, action));
                void vscode.window.showErrorMessage(t(key, action));
            }
            return false;
        } finally {
            if (!nestedBuild && (isRun(action) || action === 'buildAndProgram' ||
                action === 'workspaceBuild' || action === 'workspaceRebuild')) {
                // Native tools can rewrite metadata before its debounced watcher runs.
                try {
                    await refresh();
                } catch (error) {
                    logError(error);
                }
            }
            await cppSync;
            if (nestedBuild) taskRunning = false;
            else busy = false;
            resumeBackgroundWork();
            await syncTask;
            update();
        }
    }

    async function loadDiscovered({ active, projects: found }: Awaited<ReturnType<typeof discoverKeilProjects>>, seen: number) {
        const ordered = active ? [active, ...found.filter(path => keilPathKey(path) !== keilPathKey(active))] : found;
        for (const path of ordered) {
            try {
                await loadProject(vscode.Uri.file(path), undefined, undefined, seen);
                break;
            } catch (error) {
                logError(error);
            }
        }
    }

    registerProjectCommands({ context, receive, selectedItem: () => views.selectedItem() });
    function offerReport(build: boolean): void {
        if (build) {
            // EIDE-style mirror: the map/elf belong next to the sources, not only in Objects.
            const selected = current();
            if (selected) {
                void mirrorArtifacts(selected.project, selected.target).then(result => {
                    if (result.failures.length) {
                        logError(new Error(`Could not mirror ${result.failures.length} artifact(s) to ${result.directory}: ${result.failures.join('; ')}`));
                        void vscode.window.showWarningMessage(t('mirrorFailed', String(result.failures.length)), t('output'))
                            .then(choice => { if (choice === t('output')) output.show(true); });
                    }
                    views.refreshOutput();
                }).catch(error => logError(error));
            }
        }
        if (reportPanel) void reportPanel.refresh();
        if (!build || !reportPanel) return;
        if (!vscode.workspace.getConfiguration('keilUtility').get<boolean>('openReportAfterBuild', false)) return;
        void reportPanel.show();
    }
    environmentPanel = new EnvironmentPanel(context.extensionUri, () => {
        const current = environment?.key === environmentKey() ? environment : undefined;
        return {
            language: vscode.env.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
            installation: uv4,
            rows: current ? environmentRows(current.items) : []
        };
    }, async () => { await receive({ action: 'checkEnvironment' }, false); });
    reportPanel = new BuildReportPanel(context.extensionUri, async () => {
        const selected = current();
        if (!selected) return undefined;
        return collectReportData({
            language: vscode.env.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
            revision,
            project: selected.project,
            target: selected.target,
            report,
            log: rawBuildLog,
            build: buildAttempt ? {
                action: buildAttempt.action,
                started: buildAttempt.started,
                elapsedMs: buildAttempt.elapsed,
                status: buildAttempt.status.kind
            } : undefined
        }, context.storageUri, { memoryDelta: vscode.workspace.getConfiguration('keilUtility').get<boolean>('memoryDelta', true) });
    });
    // One row, one button: only compile first when the image is missing or stale.
    context.subscriptions.push(vscode.commands.registerCommand('keilUtility.flashOrBuild', async () => {
        const selected = current();
        if (!selected) return receive({ action: 'flash' }, false);
        const image = firmware ?? await readFirmware(targetFirmware(selected.project, selected.target, flashProfile(selected).backend));
        const stale = !report || report.errors > 0 || buildStatus.kind === 'failed' || !image;
        if (stale) {
            const built = await receive({ action: 'build' }, false);
            if (built !== true) return;
        }
        return receive({ action: 'flash' }, false);
    }));
    context.subscriptions.push(new MapDocumentProvider(),
        vscode.commands.registerCommand('keilUtility.showEnvironment', () => environmentPanel?.show()));
    context.subscriptions.push(vscode.commands.registerCommand('keilUtility.flashDebug', () => flashPanel?.show()),
        vscode.commands.registerCommand('keilUtility.buildReport', () => reportPanel?.show()),
        vscode.commands.registerCommand('keilUtility.intellisenseReport', async () => {
            const selected = current();
            const folder = selected ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(selected.project.path))?.uri : undefined;
            const target = folder ?? (vscode.workspace.workspaceFolders?.[0]?.uri);
            if (!target) return;
            const lines = await intellisenseReport(target);
            const channel = vscode.window.createOutputChannel('Keil Utility: IntelliSense');
            channel.appendLine(lines.join('\n'));
            channel.show(true);
            void vscode.window.showInformationMessage(lines.slice(0, 2).join(' · '));
        }),
        vscode.commands.registerCommand('keilUtility.openReportTab', (tab?: unknown) =>
            reportPanel?.show(typeof tab === 'string' ? tab as never : undefined)));
    context.subscriptions.push(registerBuildTasks(() => windows && !!current() && vscode.workspace.isTrusted,
        t, async (action, task) => (await receive({ action }, false, task)) === true));
    try {
        const key = handoffKey(vscode.workspace.workspaceFolders?.map(folder => folder.uri) ?? [], vscode.workspace.workspaceFile);
        const handoff = context.globalState.get<WorkspaceHandoff>(key);
        const restoring = handoff && handoff.expires > Date.now() ? handoff : undefined;
        if (restoring) {
            imports = restoring.imports;
            membership = restoring.membership ?? membership;
            closed = restoring.closed ? closedProjects(restoring.closed) : closed;
            addedFolders = new Set(restoring.addedFolders ?? addedFolders);
            for (const folder of restoring.detachedFolders ?? []) detachedFolders.add(folder);
            selection = restoring.selection;
            restoring.targets.forEach(([project, target]) => remembered.set(project, target));
            await state?.update(importsKey, imports);
            await state?.update(membershipKey, membership);
            await state?.update(closedKey, [...closed.values()]);
            await state?.update(rememberedKey, [...remembered]);
            await state?.update(selectionKey, selection);
        }
        imports.forEach(entry => watchImportedFile(importPath(entry)));
        uv4 = await locateKeil(configuredDirectory());
        const discovered = await updateProjects(false, undefined, restoring?.preparedWorkspaces);
        const present = new Set(explorerFolders().map(keilPathKey));
        if (restoring) {
            for (const folder of addedFolders) if (!present.has(folder)) addedFolders.delete(folder);
        } else {
            const known = new Set([...previousExplorerFolders.map(keilPathKey), ...addedFolders]);
            recordRemovedProjectFolders([...known].filter(folder => !present.has(folder)),
                selection?.path ? [selection.path] : []);
        }
        await persistFolderOwnership();
        if (handoff) await context.globalState.update(key, undefined);
        if (selection?.path) {
            const path = discovered.projects.find(file => keilPathKey(file) === keilPathKey(selection!.path));
            if (path) await loadProject(vscode.Uri.file(path), selection.target, undefined, discovered.folderRevision).catch(logError);
            else await clearActiveProject();
        }
        if (!snapshot && selection !== null) await loadDiscovered(discovered, discovered.folderRevision);
        await reconcileProjectFolders([], restoring?.focus, discovered.folderRevision, restoring?.preparedWorkspaces);
    } catch (error) {
        logError(error);
    } finally {
        await cppSync;
        busy = false;
        update();
        resumeBackgroundWork();
    }
}
