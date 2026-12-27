import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { isOutputMirrorDirectory, mirrorArtifacts, mirrorDirectory, mirroredElfPath, outputMirrorEnabled,
    readMirroredElf, readRetainedMirrorElf, type MirrorResult } from '../outputMirror';
import { buildArtifacts, compilerProgramPath, ensureElfArtifact, fingerprintFirmware, FirmwareFile, FirmwareHistory, FirmwareProvenance,
    generatedElfPath, legacyTargetHex, linkerListingLocations, outputDirectory, readFirmware, sameFirmware, targetFirmware, targetHexPath } from '../artifacts';
import { detectChip } from '../chipDetect';
import type { BuildFlashMessage, BuildFlashState } from '../flashState';
import { registerBuildTasks, TaskExecution } from '../buildTasks';
import { BuildReport, isUnchangedNativeBuild, nativeCompilationSignature, parseBuildLog } from '../buildLog';
import { captureReportMemory, collectReportData } from '../buildReportData';
import { BuildReportPanel } from '../reportPanel';
import { EnvironmentPanel, environmentRows } from '../environmentPanel';
import { FlashPanel } from '../flashPanel';
import { diagnoseFlashFailure } from '../features/flashDiagnosis';
import { showSourceDependencies, TargetComparisonView } from '../features/projectInspection';
import type { TreeReference } from '../workbenchViews';
import { MapDocumentProvider, openMapDocument } from '../mapProvider';
import { webviewMessages } from '../webviewText';
import { publishBuildDiagnostics, publishBuildReport } from '../buildDiagnostics';
import { exportCompilationDatabase, UnsupportedSingleFileCompile } from '../buildWorkflows';
import { compilationDatabaseMode } from '../compileCommands';
import { configureFlashEditorDebug, configureTargetDebug, debugEditorExecutable, debugElfCommand, exportTargetDebugProfile, isCortexDebugServer,
    prepareEditorOpenOcdLaunch, readTargetDebugConfiguration, readTargetDebugStatus, resolveEditorDebugElf, setSvdResolver,
    startTargetDebug, startTargetDebugQuick, TargetDebugStatus } from '../cortexDebug';
import { PackService } from '../cmsisPacks';
import { projectPackRoots, workspacePackRoots } from '../packRoots';
import { BuildHistoryStore, buildHistoryEntry, buildHistoryItems, formatBuildComparison } from '../features/buildHistory';
import { resolveCmsisProjectConfiguration } from '../cmsisIntellisense';
import { CppTarget, KeilCppProvider } from '../cppProvider';
import { cppcheckArguments, parseCppcheckXml, runCppcheck } from '../features/cppcheck';
import { DEFAULT_SERIAL_COMMAND, SerialMonitorError, serialMonitorCommand } from '../features/serialMonitor';
import { formatDoctorFindings } from '../features/intellisenseDoctor';
import { mapBrowserItems, readMapSymbols } from '../features/mapBrowser';
import { formatRteReport } from '../features/rteReport';
import { debuggerExtensionId, DebugConnectionContext, DebugRequest, isProbeAdapter } from '../debugConfig';
import { debugToolRequirements, DebugToolSettings } from '../debugTools';
import { FlashGuidance, isPyOcdImage, prepareNativeFlash, preparePyOcdFlash,
    pyOcdTargetId, scanFlashProbes, scanProbeInventory, selectFlashProbe, stringSetting } from '../flashCommands';
import { flashConnectionDetails, nativeFlashReason, nativeFlashToolReason, selectNativeFlashProfile } from '../flashConfiguration';
import type { ProbeInventoryEntry } from '../features/probeInventory';
import { scanUsbProbePresence, type UsbProbePresence } from '../features/usbProbePresence';
import { canInstallManagedOpenOcd, installManagedOpenOcd } from '../features/openOcdInstaller';
import { findPyOcdInstallPythons, installPyOcd } from '../features/pyOcdInstaller';
import type { InstallableFlashBackend } from '../report/protocol';
import { BoundedText } from '../processControl';
import { StateStore, WorkspaceHandoff } from '../state/stateStore';
import type { SavedFlashSession } from '../state/stateStore';
import { asCommandMessage, CommandAction } from '../protocol/commandMessage';
import { createEnvironmentHandlers } from '../handlers/envHandlers';
import { createInstallationHandlers } from '../handlers/installationHandlers';
import { createLifecycleHandlers } from '../handlers/lifecycleHandlers';
import { buildEnvelope, formatEnvelope } from '../errors/errorEnvelope';
import { UserError } from '../errors/userError';
import { FlashProbe, FlashProfile, matchingProbe, probeChangedExitCode, PyOcdExecutionError } from '../flashProbes';
import { diagnoseEnvironment, EnvironmentDiagnostic } from '../environmentDiagnostics';
import { prepareImport, PreparedWorkspace, pruneImportsForRemovedFolders,
    shouldOfferWorkspaceSwitch } from '../importPreview';
import { browsePaths, targetConfiguration } from '../intellisense';
import type { EditorEnvironment } from '../intellisense';
import { KeilInstallation, legacyFlashDriverPath, listKeilCompilers, readKeilInstallation, toolchainEnvironment } from '../keilInstallation';
import { incrementalBuildCompiler } from '../incrementalBuildCompiler';
import { queryArmccCompilerDefines } from '../armccMacros';
import { isSelectedCompiler } from '../compilerSelection';
import { decodeKeilXml } from '../keilXml';
import { assertArmElf, classifyOpenOcdFlashFailure, isNativeProbeSerial, nativeFlashConfigurationIssue,
    NativeFlashError, NativeFlashExecutionError, openOcdConfigFiles, openOcdFlashCompleted, resolveNativeFlashExecutable,
    suggestOpenOcdTargetConfig } from '../nativeFlash';
import type { OpenOcdFlashFailure } from '../nativeFlash';
import { keilPathKey, KeilProduct, KeilProjectDocument, KeilTarget, parseKeilProject } from '../KeilProjectDocument';
import { canUseSourceDirectory, chooseProjects, chooseSourceGroup, confirmImportPreview, confirmOperation,
    importSkipDetails, pickSourceFiles, pickSourceFolder, promptProjectEdit, promptSourcePath,
    promptTargetName, chooseTargetCopySource, chooseTargetToDelete, chooseMoveTargetGroup, promptSourceControls,
    sourceGroupStartDirectory } from '../projectCommands';
import { assertProjectSnapshot, disableBuildSound, editProject, ProjectConflict, ProjectSnapshot, readProjectSnapshot,
    createProjectTarget, deleteProjectTarget, selectProjectTarget, watchProject } from '../projectFiles';
import { discoverFromWorkspaceRoots, exclusiveProjectFolders, forgetRemovedProjectFolders, planProjectFolders,
    projectFolderContains, projectSourceRoot } from '../projectRoots';
import { createGroupSourceFile, createSourceGroupDirectory, SourceCreationError, sourceDirectoryEdit, sourceFilesEdit,
    sourceGroupChoices, unregisteredSourceFiles } from '../sourceFileCreation';
import { inspectSourceOptions } from '../sourceOptions';
import { changeSourceOnDisk, SourceOperationError } from '../sourceOperations';
import { sourcePathMatches } from '../sourceTree';
import { SourceOptionsView } from '../sourceOptionsView';
import { languageFromState, TextKey, translate } from '../strings';
import { hasUnsavedBuildSettings, notifyTargetSettings, SettingsSection, showTargetSettings, TargetSettingsBusy, TargetSettingsConflict } from '../targetSettings';
import { openUv4, runUv4, uv4Succeeded } from '../uv4';
import { WorkbenchViews } from '../workbenchViews';
import { discoverKeilProjects, importPath, isKeilWorkspace, KeilDiscoveryCache,
    mergeProjectImports, projectGlob, projectMetadataGlob } from '../workspaceProjects';
import { OperationBusyError, OperationCoordinator } from '../services/OperationCoordinator';
import { registerProjectCommands } from '../controllers/commandRegistry';
import { CommandRouter } from '../controllers/commandRouter';
import { createNavigationHandlers } from '../handlers/navigationHandlers';
import { BuildOperations, revealBuildOutput, type WorkspaceBuildImages, type WorkspaceBuildPublication } from '../features/buildOperations';
import { Installation } from '../features/installation';
import type { Action, BuildAttempt, Status } from '../domain/status';
import { closedProjects, directoryActions, editActions, isCortexTarget, isDebug, isRun,
    optionsFingerprint, physicalSourceActions, under, usesProbe } from '../domain/commandKinds';

interface IndexedProject {
    path: string;
    imported: boolean;
    snapshot?: ProjectSnapshot;
    watcher?: ReturnType<typeof watchProject>;
}
interface ActiveOperation {
    controller: AbortController;
    action: Action;
    handedOff?: boolean;
}

const editorFlashBackends = ['pyocd', 'openocd', 'jlink'] as const;
type EditorFlashBackend = typeof editorFlashBackends[number];
interface FlashResult {
    status: Status;
    detail?: string;
    log?: BoundedText;
    image?: FirmwareFile;
    program?: FirmwareFile;
}
interface FlashSession {
    result?: FlashResult;
}
interface EditorFlashSession extends FlashSession {
    identity: string;
    backend: EditorFlashBackend;
    profiles: Partial<Record<EditorFlashBackend, FlashProfile>>;
    manualPath?: string;
}
interface EditorFlashOperation {
    session: EditorFlashSession;
    profile: FlashProfile;
    image: FirmwareFile;
}

interface PublishedFirmware extends WorkspaceBuildPublication {
    raw?: FirmwareFile;
    elf?: FirmwareFile;
    hex?: FirmwareFile;
}

interface BuildPublication {
    owner: string;
    mirror?: string;
    sources: readonly FirmwareFile[];
    copies: readonly FirmwareFile[];
    images: PublishedFirmware;
}

interface NativeBuildObservation {
    entry: ProjectSnapshot;
    target: KeilTarget;
    executable: string;
    compiler: { version: string; path: string };
    units: string;
}

interface EnvironmentResult {
    key: string;
    items: EnvironmentDiagnostic[];
}

interface RunOptions {
    strict?: boolean;
    editor?: EditorFlashOperation;
    verifiedImage?: FirmwareFile;
    onLinked?: (settled: ProjectSnapshot, images: PublishedFirmware) => void;
    onNativeBuild?: (observation: NativeBuildObservation) => void;
}

const detectionAdapters = [
    { label: 'CMSIS-DAP', adapter: 'cmsis-dap' },
    { label: 'ST-Link', adapter: 'stlink' }
] as const;
interface DetectionProbe {
    id: string;
    adapter: typeof detectionAdapters[number]['adapter'];
    manual?: boolean;
}

const openOcdFailureText: Record<OpenOcdFlashFailure, TextKey> = {
    configuration: 'openOcdFlashConfiguration',
    probe: 'openOcdFlashProbe',
    target: 'openOcdFlashTarget',
    verify: 'openOcdFlashVerify',
    program: 'openOcdFlashProgram'
};

function inventoryAdapter(probe: ProbeInventoryEntry): FlashProfile['adapter'] {
    if (probe.backend === 'jlink' || /\b(?:j-?link|j-trace|segger|flasher)\b/i.test(probe.name)) return 'jlink';
    if (/\bst-?link\b/i.test(probe.name)) return 'stlink';
    if (/\b(?:cmsis[- ]?dap|daplink|picoprobe|raspberry pi debug probe)\b/i.test(probe.name)) return 'cmsis-dap';
}

const installSetting = 'installDirectory';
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


export class ExtensionHost {
    constructor(private readonly context: vscode.ExtensionContext) {}

    async activate(): Promise<void> {
        const context = this.context;
    const storage = context.storageUri ?? context.globalStorageUri;
    const store = new StateStore(vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.length
        ? context.workspaceState : undefined, context.globalState);
    const windows = process.platform === 'win32';
    const debugSessions = new Set<string>();
    const operations = new OperationCoordinator();
    let language = languageFromState(store.getLanguage() ?? (vscode.env.language.startsWith('zh') ? 'zh-CN' : 'en'));
    let snapshot: ProjectSnapshot | undefined;
    let targetName: string | undefined;
    let revision = 0;
    let buildStatus: Status = { kind: 'ready' };
    const commandFlash: FlashSession = {};
    let debugStatus: Status = { kind: 'ready' };
    let legacyCompilerImage: FirmwareFile | undefined;
    let inventory: { key: string; scanning?: boolean; probes?: FlashProbe[]; error?: string } | undefined;
    let editorInventory: { key: string; scanning?: boolean; probes?: ProbeInventoryEntry[]; error?: string } | undefined;
    let usbProbes: UsbProbePresence[] = [];
    let usbVisible = false;
    let usbTimer: NodeJS.Timeout | undefined;
    let usbRead: AbortController | undefined;
    let usbDisconnected = new Set<string>();
    let usbUnchangedPolls = 0;
    const editorFlashSessions = new Map<string, EditorFlashSession>();
    for (const [key, saved] of store.get('flashSessions') ?? []) {
        const session = saved && typeof saved === 'object' ? saved : undefined;
        if (!session || typeof session.identity !== 'string' || typeof session.backend !== 'string'
            || !(editorFlashBackends as readonly string[]).includes(session.backend)
            || !session.profiles || typeof session.profiles !== 'object') continue;
        const profiles: EditorFlashSession['profiles'] = {};
        for (const backend of editorFlashBackends) {
            const profile = (session.profiles as Record<string, unknown>)[backend];
            if (!profile || typeof profile !== 'object' || (profile as FlashProfile).backend !== backend) continue;
            profiles[backend] = profile as FlashProfile;
        }
        editorFlashSessions.set(key, {
            identity: session.identity, backend: session.backend as EditorFlashBackend, profiles,
            ...(typeof session.manualPath === 'string' && session.manualPath ? { manualPath: session.manualPath } : {})
        });
    }
    let detectionInventory: { scanning?: boolean; probes?: ProbeInventoryEntry[]; error?: string } | undefined;
    let detectionProbe: DetectionProbe | undefined;
    let detectionResult: NonNullable<BuildFlashState['detector']>['detection'];
    let detectionError: string | undefined;
    let detectionController: AbortController | undefined;
    let chipDetection: { family?: string; core?: string; deviceId?: string } | undefined;
    let chipDetecting = false;
    let chipDetectionReserved = false;
    let chipDetectError: string | undefined;
    interface NativeToolCacheEntry {
        checking: boolean;
        reason?: string;
        promise?: Promise<void>;
        checkId: number;
        revalidating?: boolean;
        backend: 'openocd' | 'jlink';
        configured: string;
    }
    const nativeFlashTools = new Map<string, NativeToolCacheEntry>();
    let nativeToolCheckId = 0;
    let flashToolInstall: { backend: InstallableFlashBackend; controller: AbortController } | undefined;
    let buildAttempt: BuildAttempt | undefined;
    let lastNativeBuild: NativeBuildObservation | undefined;
    const offeredCompilerHints = new Set<string>();
    let report: BuildReport | undefined;
    let rawBuildLog = '';
    let artifacts: string[] = [];
    let firmware: FirmwareFile | undefined;
    let editorFirmware: (FirmwareFile & { retained?: true }) | undefined;
    let firmwareHistoryTimer: ReturnType<typeof setTimeout> | undefined;
    function writeFirmwareHistory() {
        firmwareHistoryTimer = undefined;
        void store.update('firmwareHistory', firmwareHistory.snapshot()).then(undefined, error => logError(error));
    }
    // A build publishes several artifacts in a burst; coalesce the workspace-state writes.
    const firmwareHistory = new FirmwareHistory(() => {
        if (firmwareHistoryTimer) return;
        firmwareHistoryTimer = setTimeout(writeFirmwareHistory, 250);
    });
    firmwareHistory.restore(store.get('firmwareHistory'));
    const buildPublications = new WeakMap<KeilTarget, BuildPublication>();
    const projectFingerprints = new WeakMap<ProjectSnapshot['project'], string>();
    let artifactScan = 0;
    let artifactRefresh: Promise<void> = Promise.resolve();
    const discoveryCache: KeilDiscoveryCache = { workspaces: new Map(), products: new Map() };
    let projectSync = Promise.resolve();
    let projectRefreshRequested = false;
    let projectRefreshTimer: NodeJS.Timeout | undefined;
    let projects: string[] = [];
    let imports = store.get('imports') ?? [];
    let detachedImports = new Set(store.get('detachedImports') ?? []);
    let membership = store.get('membership');
    let closed = closedProjects(store.get('closedProjects') ?? []);
    let addedFolders = new Set(store.get('addedFolders') ?? []);
    const detachedFolders = new Set(store.get('detachedFolders') ?? []);
    const previousExplorerFolders = store.get('explorerFolders') ?? [];
    let folderRevision = 0;
    let folderUpdate: { removed: Set<string>; added: Set<string>; finish: (changed: boolean) => void } | undefined;
    const projectIndex = new Map<string, IndexedProject>();
    let selection = store.get('selection');
    const remembered = new Map(store.get('rememberedTargets') ?? []);
    let watcher: ReturnType<typeof watchProject> | undefined;
    let uv4: string | undefined;
    let busy = true;
    let preLaunch = false;
    let taskRunning = false;
    let syncTask: Promise<void> | undefined;
    let pending = false;
    let broken = false;
    let disposed = false;
    // A folder change can tear down this host while a command is awaiting VS Code.
    // Stop callbacks before the output channel and other subscriptions are disposed.
    context.subscriptions.push({ dispose: () => {
        disposed = true;
        if (firmwareHistoryTimer) {
            clearTimeout(firmwareHistoryTimer);
            writeFirmwareHistory();
        }
        folderUpdate?.finish(false);
    } });
    let activeOperation: ActiveOperation | undefined;
    // Operations that are still running, oldest first. A queued operation can start before the
    // previous one's finally block runs, so restoring the previous pointer blindly could publish a
    // finished operation as active (or clear a live one). Recompute from this set instead.
    const liveOperations = new Set<ActiveOperation>();
    let environment: EnvironmentResult | undefined;
    let environmentGeneration = 0;
    let environmentCheck: { key: string; promise: Promise<EnvironmentResult | undefined> } | undefined;
    let reportVersion: readonly unknown[] = [];
    const reportPanel = new BuildReportPanel(context.extensionUri, collectReportBinding, undefined, () => language);
    const output = vscode.window.createOutputChannel('Keil Utilities');
    const diagnostics = vscode.languages.createDiagnosticCollection('keil-utility');
    const sourceOptionsView = new SourceOptionsView(context.extensionUri);
    context.subscriptions.push(sourceOptionsView);
    const t = (key: TextKey, value?: string) => translate(language, key, value);
    const installation = new Installation({
        windows, output, extensionId: context.extension.id, installSetting,
        isDisposed: () => disposed,
        uv4: () => uv4,
        setUv4: value => { uv4 = value; legacyDownloaderInstallation = undefined; environmentGeneration++; },
        syncCpp: () => syncCpp(),
        t
    });
    let packService: PackService | undefined;
    function refreshSvdResolver() {
        if (disposed) return;
        packService?.dispose();
        const packs = new PackService({
            configured: workspacePackRoots(
                vscode.workspace.getConfiguration('keilUtility').get<unknown>('cmsisPackRoots', []),
                vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? []),
            keilInstall: uv4 ? dirname(dirname(uv4)) : undefined,
            svdCacheDirectory: join(context.globalStorageUri.fsPath, 'cmsis-svd')
        });
        packService = packs;
        setSvdResolver(device => packs.findSvd(device));
    }
    const conflictMessage = (error: ProjectConflict, key: 'projectChanged' | 'settingsChanged') =>
        error.backupPath ? `${t(key)} ${t('conflictBackup', error.backupPath)}` : t(key);
    const statusText = (operation: Status) => t(operation.kind,
        operation.action ? t(operation.action === 'debugQuick' ? 'debug' : operation.action) : '');

    async function withOperation<T>(action: Action, task: TaskExecution | undefined,
        execute: (signal: AbortSignal) => Promise<T>, nested = false): Promise<T> {
        const previous = activeOperation;
        const selected = current();
        const key = selected ? `${keilPathKey(selected.project.path)}\0${selected.target.name}` : `workspace:${action}`;
        let operation: ActiveOperation | undefined;
        try {
            if (nested) {
                const parent = operations.get(key);
                if (!parent || !previous || parent.controller.signal !== previous.controller.signal || !isDebug(previous.action)) {
                    throw new OperationBusyError(key, parent?.action ?? previous?.action ?? action);
                }
                return await operations.runNested(key, action, parent, execute, { parent: task?.signal });
            }
            return await operations.run(key, action, execute, {
                queue: true,
                parents: [task?.signal, previous?.controller.signal].filter((signal): signal is AbortSignal => !!signal),
                onStart: handle => {
                    operation = { controller: handle.controller, action };
                    liveOperations.add(operation);
                    activeOperation = operation;
                    revision++;
                    update();
                }
            });
        } finally {
            if (operation) {
                liveOperations.delete(operation);
                if (activeOperation === operation) {
                    activeOperation = [...liveOperations].pop()
                        ?? (previous && liveOperations.has(previous) ? previous : undefined);
                }
            }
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
    function projectFingerprint(entry: ProjectSnapshot) {
        let fingerprint = projectFingerprints.get(entry.project);
        if (!fingerprint) {
            fingerprint = createHash('sha256').update(entry.projectBytes).digest('hex');
            projectFingerprints.set(entry.project, fingerprint);
        }
        return fingerprint;
    }
    function firmwareOwner(entry: ProjectSnapshot, target: KeilTarget) {
        return `${flashKey(entry.project.path, target)}\0${projectFingerprint(entry)}`;
    }

    const provenanceText: Record<FirmwareProvenance, TextKey> = {
        recent: 'flashFirmwareRecent', old: 'flashFirmwareOld', unknown: 'flashFirmwareUnknown'
    };

    function flashProfile(selected = current()): FlashProfile {
        return editorFlashProfile(selected);
    }

    function editorFlashSession(selected = current()) {
        return selected && editorFlashSessions.get(flashKey(selected.project.path, selected.target));
    }

    function flashTargetIdentity(target: KeilTarget): string {
        return JSON.stringify([target.product, target.device, target.toolchain, target.executableDisabled,
            target.executable && keilPathKey(target.executable)]);
    }

    function reconcileFlashSessions(project: ProjectSnapshot['project']) {
        const prefix = `${keilPathKey(project.path)}\0`;
        const targets = new Map(project.targets.map(target => [target.name, target]));
        let changed = false;
        for (const [key, session] of editorFlashSessions) {
            if (!key.startsWith(prefix)) continue;
            const target = targets.get(key.slice(prefix.length));
            if (!target) {
                editorFlashSessions.delete(key);
                changed = true;
                continue;
            }
            const identity = flashTargetIdentity(target);
            if (session.identity === identity) continue;
            // The Keil target changed what it programs. Keep the user's downloader and
            // physical probe choice, but drop chip-specific configuration and the image
            // selected for the previous part so it can never be written to the new one.
            const backend = (editorFlashBackends as readonly string[]).includes(session.backend)
                ? session.backend as EditorFlashBackend : 'pyocd';
            // A compiler or output change keeps the same part, so the image the user pinned
            // for that part is still valid. Only a different device invalidates it.
            const previousIdentity = (() => {
                try {
                    const parsed: unknown = JSON.parse(session.identity);
                    return Array.isArray(parsed) ? parsed : undefined;
                } catch { return undefined; }
            })();
            const samePart = !!previousIdentity &&
                previousIdentity[0] === target.product && previousIdentity[1] === target.device;
            const previous = session.profiles[backend];
            // A different device keeps the physical probe choice but must not inherit the
            // old part's script. A compiler or output change resets the saved connection the
            // same way a fresh session does, while keeping the pinned image.
            const cleaned: FlashProfile = !samePart && previous
                ? {
                    backend: previous.backend,
                    ...(previous.probe ? { probe: previous.probe } : {}),
                    ...(previous.transport ? { transport: previous.transport } : {}),
                    ...(previous.speed !== undefined ? { speed: previous.speed } : {}),
                    ...(previous.backend === 'openocd' && previous.adapter ? { adapter: previous.adapter } : {})
                }
                : { backend };
            editorFlashSessions.set(key, {
                identity, backend, profiles: { [backend]: cleaned },
                ...(samePart && session.manualPath ? { manualPath: session.manualPath } : {})
            });
            changed = true;
        }
        if (changed) void persistFlashSessions();
    }

    function editorFlashProfile(selected = current()): FlashProfile {
        if (!selected || !isCortexTarget(selected.target)) return { backend: 'uv4' };
        const session = editorFlashSession(selected);
        const backend = session?.backend ?? 'pyocd';
        const profile = session?.profiles[backend] ?? { backend };
        if (profile.target || backend === 'openocd') return profile;
        const device = selected.target.device;
        const scan = editorInventory?.key === flashKey(selected.project.path, selected.target) ? editorInventory.probes : undefined;
        const probe = backend === 'pyocd' && matchingProbe(editorProbeChoices(profile, scan ?? []), profile.probe);
        const target = backend === 'pyocd' ? pyOcdTargetId(device) ?? (probe ? pyOcdTargetId(probe.target) : undefined)
            : backend === 'jlink' ? device?.trim() : undefined;
        return target ? { ...profile, target } : profile;
    }

    function persistFlashSessions(): Promise<boolean> {
        const entries: [string, SavedFlashSession][] = [...editorFlashSessions].map(([key, session]) => [key, {
            identity: session.identity, backend: session.backend,
            profiles: session.profiles as Record<string, FlashProfile>,
            ...(session.manualPath ? { manualPath: session.manualPath } : {})
        }]);
        return Promise.resolve(store.update('flashSessions', entries))
            .then(() => true, error => { logError(error); return false; });
    }

    async function migrateLegacyFlashProfiles() {
        const legacy = store.get('flashProfiles');
        if (!legacy?.length) return;
        for (const [key, saved] of legacy) {
            if (editorFlashSessions.has(key) || !saved || !saved.targetIdentity) continue;
            if (!(editorFlashBackends as readonly string[]).includes(saved.backend)) continue;
            const { targetIdentity, ...profile } = saved;
            editorFlashSessions.set(key, {
                identity: targetIdentity, backend: saved.backend as EditorFlashBackend,
                profiles: { [saved.backend]: profile as FlashProfile }
            });
        }
        // Drop the old key only after the new one is durable, so a failed write cannot
        // silently discard the user's saved probe and target configuration.
        if (!await persistFlashSessions()) return;
        await store.update('flashProfiles', undefined).then(undefined, logError);
    }

    function editorTargetFirmwarePath(selected = current()): string | undefined {
        if (!selected || !isCortexTarget(selected.target) || selected.target.executableDisabled) return;
        const executable = selected.target.executable;
        return executable && /\.elf$/i.test(executable) ? executable
            : mirroredElfPath(selected.project, selected.target);
    }

    async function readEditorTargetFirmware(entry: ProjectSnapshot, target: KeilTarget):
        Promise<(FirmwareFile & { retained?: true }) | undefined> {
        const path = editorTargetFirmwarePath({ project: entry.project, target });
        if (!path) return;
        const native = await readFirmware(target.executable);
        if (!native) {
            const retained = await readRetainedMirrorElf(entry.project, target);
            if (retained && firmwareHistory.provenance(firmwareOwner(entry, target), retained) !== 'old') {
                try { await assertArmElf(retained.path); } catch { return; }
                return { ...retained, retained: true };
            }
            return;
        }
        if (native.path === path) return native;
        if (firmwareHistory.provenance(firmwareOwner(entry, target), native) === 'old') return;
        return readMirroredElf(entry.project, target, native);
    }

    function editorFirmwarePath(selected = current()): string | undefined {
        if (!selected || !isCortexTarget(selected.target)) return;
        return editorFlashSession(selected)?.manualPath ?? editorTargetFirmwarePath(selected);
    }

    async function readEditorFlashFirmware(entry: ProjectSnapshot, target: KeilTarget):
        Promise<(FirmwareFile & { retained?: true }) | undefined> {
        const manual = editorFlashSession({ project: entry.project, target })?.manualPath;
        return manual ? readFirmware(manual) : readEditorTargetFirmware(entry, target);
    }

    async function validateEditorFirmware(path: string, signal?: AbortSignal): Promise<void> {
        try {
            await assertArmElf(path, signal);
        } catch {
            signal?.throwIfAborted();
            throw new UserError('flashManualFirmwareInvalid');
        }
    }

    function editorProbeChoices(profile: FlashProfile, probes: ProbeInventoryEntry[]): ProbeInventoryEntry[] {
        const jlinkSerials = new Set(probes.filter(probe => probe.backend === 'jlink').map(probe => probe.id));
        return probes.filter(probe => {
            if (profile.backend === 'pyocd') return probe.backend === 'pyocd';
            const family = inventoryAdapter(probe);
            if (probe.backend === 'pyocd' && family === 'jlink' && jlinkSerials.has(probe.id)) return false;
            if (profile.backend === 'jlink') {
                return family === 'jlink' && /^[1-9]\d{0,9}$/.test(probe.id) && Number(probe.id) <= 0xffffffff;
            }
            return profile.adapter ? !family || profile.adapter === family : family !== 'jlink';
        });
    }

    function usbIdentity(adapter: string | undefined, serial: string | undefined): string | undefined {
        return adapter && serial ? `usb:${adapter}:${serial.toUpperCase()}` : undefined;
    }

    function usbChoices(profile: FlashProfile, verified: readonly ProbeInventoryEntry[]) {
        return usbProbes.filter(probe => profile.backend === 'jlink' ? probe.adapter === 'jlink'
            : probe.adapter !== 'jlink' && (profile.backend !== 'openocd' || !profile.adapter || profile.adapter === probe.adapter)).flatMap(probe => {
            const value = usbIdentity(probe.adapter, probe.serial);
            if (value && verified.some(entry => usbIdentity(inventoryAdapter(entry), entry.id) === value)) return [];
            return [{ name: probe.name, serial: probe.serial, value }];
        });
    }

    function editorAvailableProbes(profile: FlashProfile, probes: ProbeInventoryEntry[]) {
        return editorProbeChoices(profile, probes).filter(probe =>
            !usbDisconnected.has(usbIdentity(inventoryAdapter(probe), probe.id) ?? ''));
    }

    function setUsbVisibility(visible: boolean) {
        usbVisible = visible;
        if (!visible) {
            clearTimeout(usbTimer);
            usbTimer = undefined;
            usbRead?.abort();
        } else if (windows && !usbRead && !usbTimer) {
            usbUnchangedPolls = 0;
            usbTimer = setTimeout(pollUsb, 0);
        }
    }

    async function pollUsb() {
        usbTimer = undefined;
        if (disposed || !usbVisible) return;
        const selected = current();
        if (selected && isCortexTarget(selected.target) && !probeReservationBlock() && !vscode.debug.activeDebugSession) {
            const controller = new AbortController();
            usbRead = controller;
            let delay = 5000;
            try {
                const next = await scanUsbProbePresence(controller.signal);
                if (controller.signal.aborted || disposed || !usbVisible || probeReservationBlock() || vscode.debug.activeDebugSession) return;
                if (JSON.stringify(usbProbes) !== JSON.stringify(next)) {
                    const present = new Set(next.map(probe => usbIdentity(probe.adapter, probe.serial)));
                    const uncertain = new Set(next.filter(probe => !probe.serial).map(probe => probe.adapter));
                    const previous = usbProbes.filter(probe => !uncertain.has(probe.adapter)).map(probe => usbIdentity(probe.adapter, probe.serial));
                    usbDisconnected = new Set([...usbDisconnected, ...previous].filter((key): key is string => !!key && !present.has(key)).slice(-128));
                    usbProbes = next;
                    usbUnchangedPolls = 0;
                    flashPanel.update();
                } else {
                    usbUnchangedPolls++;
                    delay = !vscode.window.state.focused ? 30000 : usbUnchangedPolls >= 2 ? 15000 : 10000;
                }
            } catch {
                // An unavailable OS inventory is not evidence that a probe was unplugged.
                delay = 15000;
            } finally {
                usbRead = undefined;
                if (usbVisible && !disposed) usbTimer = setTimeout(pollUsb, controller.signal.aborted ? 0 : delay);
            }
        } else if (usbVisible) {
            usbTimer = setTimeout(pollUsb, 1000);
        }
    }

    function debugConnection(): DebugConnectionContext {
        const profile = flashProfile();
        const config = vscode.workspace.getConfiguration('keilUtility');
        const python = stringSetting(config, 'pyocdPython');
        const hasOpenOcdTarget = profile.backend === 'openocd' && !!(profile.targetConfig || profile.configFiles?.length);
        return {
            ...(profile.backend !== 'uv4' && {
                backend: profile.backend, probe: profile.probe, target: profile.target,
                transport: profile.transport, speed: profile.speed, adapter: profile.adapter,
                ...(profile.backend === 'openocd' && {
                    ...(profile.interfaceConfig && { interfaceConfig: profile.interfaceConfig }),
                    ...(hasOpenOcdTarget && { configFiles: openOcdConfigFiles(profile) }),
                    serverpath: stringSetting(config, 'openocdPath') || undefined
                })
            }),
            ...(python && { python })
        };
    }

    function environmentKey() {
        const selected = current();
        const compiler = cppTargets.find(entry => entry.target === selected?.target)?.tools.compilerExecutable;
        return JSON.stringify([environmentGeneration, language, selected?.project.path, selected?.target.name, uv4, compiler,
            vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath),
            vscode.workspace.getConfiguration('keilUtility').get('pyocdPython'),
            vscode.workspace.getConfiguration('keilUtility').get('openocdPath'),
            vscode.workspace.getConfiguration('keilUtility').get('jlinkPath'),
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

    function diagnoseCurrentEnvironment(): Promise<EnvironmentResult | undefined> {
        const key = environmentKey();
        if (environmentCheck?.key === key) return environmentCheck.promise;
        const active: { key: string; promise: Promise<EnvironmentResult | undefined> } = {
            key,
            promise: collectEnvironment().finally(() => {
                if (environmentCheck === active) environmentCheck = undefined;
            })
        };
        environmentCheck = active;
        return active.promise;
    }

    async function collectEnvironment(): Promise<EnvironmentResult | undefined> {
        if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
        for (;;) {
            await installation.pending();
            if (disposed) return;
            if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
            const synchronization = cppSync;
            await synchronization;
            if (disposed) return;
            if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
            if (!installation.pending() && synchronization === cppSync) break;
        }
        const selected = current();
        const compiler = cppTargets.find(entry => entry.target === selected?.target)?.tools.compilerExecutable;
        const python = stringSetting(vscode.workspace.getConfiguration('keilUtility'), 'pyocdPython');
        const key = environmentKey();
        const flashTools = await Promise.all((['openocd', 'jlink'] as const).map(async backend => {
            const setting = backend === 'openocd' ? 'openocdPath' : 'jlinkPath';
            const configured = stringSetting(vscode.workspace.getConfiguration('keilUtility'), setting);
            const detected = configured ? undefined : await resolveNativeFlashExecutable(backend).catch(() => undefined);
            const path = configured || detected || (backend === 'openocd' ? 'openocd' : windows ? 'JLink.exe' : 'JLinkExe');
            return {
                id: backend === 'openocd' ? 'flash-openocd-server' : 'flash-jlink-server',
                label: backend === 'openocd' ? 'OpenOCD' : 'J-Link Commander',
                kind: backend, path,
                source: configured ? t('environmentSettings') : detected ? t('environmentDetected') : 'PATH',
                requireAbsolute: !!configured,
                absolutePathDetail: t('flashToolAbsolutePath')
            };
        }));
        if (disposed || !vscode.workspace.isTrusted) return;
        const diagnostics = await diagnoseEnvironment({
            uv4, compiler, python: python || undefined,
            requireAbsolutePython: !!python,
            pythonAbsolutePathDetail: t('flashPythonPath'),
            sources: { uv4: installation.configuredDirectory() ? t('environmentSettings') : t('environmentDetected'),
                compiler: t('environmentKeil'), python: python ? t('environmentSettings') : 'PATH' },
            workspaceRoots: vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath),
            debuggerTools: targetDebugTools(), flashTools
        });
        const debuggerExtension = vscode.extensions.getExtension(debuggerExtensionId);
        if (selected && isCortexTarget(selected.target)) diagnostics.push({
            id: 'cortex-debug', label: 'Cortex-Debug', kind: 'gdb',
            status: debuggerExtension ? 'ready' : 'missing',
            version: debuggerExtension?.packageJSON.version,
            source: t('environmentExtension'), detail: debuggerExtension ? undefined : t('missingCortex')
        });
        if (selected && selected.target.product !== 'ARM') {
            const installation = uv4 ? await readKeilInstallation(uv4).catch(() => undefined) : undefined;
            const path = installation && legacyFlashDriverPath(installation, selected.target);
            diagnostics.push({
                id: 'flash-legacy-downloader', label: `${selected.target.product} · ${t('flashLegacyDriver')}`,
                status: selected.target.externalFlash ? 'unchecked' : path ? 'ready' : 'missing',
                path, detail: legacyDownloaderReason(selected.target, installation)
            });
        }
        if (disposed) return;
        if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
        const result = { key, items: diagnostics };
        if (key === environmentKey()) environment = result;
        return result;
    }

    async function checkEnvironment() {
        let result: EnvironmentResult | undefined;
        do {
            result = await diagnoseCurrentEnvironment();
            if (!result || disposed) return;
            if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
        } while (result.key !== environmentKey());
        output.appendLine(`\n${t('checkEnvironment')}`);
        for (const item of result.items) {
            output.appendLine(`[${t(`environment${item.status[0].toUpperCase()}${item.status.slice(1)}` as TextKey)}] ${item.label}`);
            for (const value of [item.path, item.version, item.source, item.detail]) {
                if (value) output.appendLine(`  ${value}`);
            }
        }
        output.show(true);
    }

    function flashBackends(target: KeilTarget): FlashProfile['backend'][] {
        return isCortexTarget(target) ? [...editorFlashBackends]
            : windows ? ['uv4'] : [];
    }

    function invalidateFlashResult(session: FlashSession | undefined, image?: FirmwareFile, program?: FirmwareFile) {
        const result = session?.result;
        if (!session || !result?.image) return;
        if (!sameFirmware(result.image, image) || (result.program && !sameFirmware(result.program, program))) {
            session.result = undefined;
        }
    }

    function withoutBackendSpecificFields(profile: FlashProfile): FlashProfile {
        const common = { probe: profile.probe, transport: profile.transport, speed: profile.speed };
        if (profile.backend === 'uv4') return { backend: 'uv4' };
        if (profile.backend === 'pyocd') return { backend: 'pyocd', ...common, ...(profile.target && { target: profile.target }) };
        if (profile.backend === 'jlink') return { backend: 'jlink', ...common };
        return { backend: 'openocd', ...common };
    }

    async function storeFlashProfile(entry: ProjectSnapshot, target: KeilTarget, next: FlashProfile) {
        if (!isCortexTarget(target) || next.backend === 'uv4') return;
        await preflight(entry, 'flash');
        const key = flashKey(entry.project.path, target);
        const previous = flashProfile({ project: entry.project, target });
        const previousSession = editorFlashSessions.get(key);
        const normalized = previous.backend === next.backend ? next : withoutBackendSpecificFields(next);
        const session: EditorFlashSession = {
            identity: flashTargetIdentity(target), backend: next.backend,
            profiles: { ...(previousSession?.profiles ?? {}), [next.backend]: normalized },
            ...(previousSession?.manualPath ? { manualPath: previousSession.manualPath } : {})
        };
        editorFlashSessions.set(key, session);
        try {
            const entries: [string, SavedFlashSession][] = [...editorFlashSessions].map(([sessionKey, value]) => [sessionKey, {
                identity: value.identity, backend: value.backend,
                profiles: value.profiles as Record<string, FlashProfile>,
                ...(value.manualPath ? { manualPath: value.manualPath } : {})
            }]);
            await store.update('flashSessions', entries);
        } catch (error) {
            if (editorFlashSessions.get(key) === session) {
                if (previousSession) editorFlashSessions.set(key, previousSession);
                else editorFlashSessions.delete(key);
            }
            throw error;
        }
        const backendChanged = previous.backend !== next.backend;
        if (JSON.stringify(previous) !== JSON.stringify(next)) revision++;
        commandFlash.result = undefined;
        if (backendChanged) await updateArtifacts();
    }

    let cppTargets: CppTarget[] = [];
    const armccHeader = vscode.Uri.joinPath(context.extensionUri, 'res', 'keil-armcc-intellisense.h').fsPath;
    const cpp = new KeilCppProvider(context.extension.id,
        vscode.Uri.joinPath(context.extensionUri, 'res', 'keil-8051-intellisense.h').fsPath, () => cppTargets,
        () => { void syncCpp(); },
        () => vscode.workspace.getConfiguration('keilUtility').get<boolean>('intellisense.autoSwitchConfiguration', true),
        store.get('userSelectedCppFolders') ?? [],
        folders => { void store.update('userSelectedCppFolders', folders.length ? folders : undefined).then(undefined, logError); });
    const logError = (error: unknown) => {
        if (!disposed) output.appendLine(formatEnvelope(buildEnvelope(error)));
    };
    // cpptools needs the provider registered before it builds a translation unit; waiting
    // for the first build left every header unresolved until the user compiled once.
    void cpp.syncProperties().catch(logError);
    void migrateLegacyFlashProfiles().catch(logError);
    const cmsisEnvironmentCache = new Map<string, {
        fingerprint: string;
        expires: number;
        promise: Promise<EditorEnvironment['cmsis']>;
    }>();
    async function cmsisEnvironment(project: ProjectSnapshot, target: KeilTarget, packRoots: readonly string[]) {
        if (target.product !== 'ARM') return;
        const fingerprint = projectFingerprint(project);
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

    async function scanEditorProbes(key: string, selecting = false) {
        const scan = { key, scanning: true };
        editorInventory = scan;
        update();
        try {
            const probes = await scanProbeInventory(context.extensionUri.fsPath, t, { preserveAmbiguity: true });
            for (const probe of probes) usbDisconnected.delete(usbIdentity(inventoryAdapter(probe), probe.id) ?? '');
            if (editorInventory === scan) editorInventory = { key, probes };
        } catch (error) {
            logError(error);
            if (error instanceof FlashGuidance && error.cause) logError(error.cause);
            if (editorInventory === scan) editorInventory = {
                key, error: error instanceof FlashGuidance ? error.message : t('flashProbeScanFailed')
            };
        }
        if (!selecting) revision++;
    }

    function projectBusy(): boolean {
        return busy || pending || !!syncTask || chipDetectionReserved;
    }

    function probeReservationBlock(): string | undefined {
        if (!vscode.workspace.isTrusted) return t('trustRequiredShort');
        if (debugSessions.size) return t('probeInUse');
        if (projectBusy() || activeOperation || inventory?.scanning || editorInventory?.scanning) return t('operationBusy');
    }

    function reserveProbe(): (() => void) | undefined {
        if (disposed || probeReservationBlock()) return;
        chipDetectionReserved = true;
        return () => {
            chipDetectionReserved = false;
            revision++;
            update();
        };
    }

    function detectionProbes() {
        return (detectionInventory?.probes ?? []).flatMap(probe => {
            const adapter = inventoryAdapter(probe);
            return (adapter === 'cmsis-dap' || adapter === 'stlink') && isNativeProbeSerial(probe.id, adapter)
                ? [{ ...probe, adapter }] : [];
        });
    }

    function detectorView(): NonNullable<BuildFlashState['detector']> {
        const probes = detectionProbes();
        const selected = detectionProbe;
        const exactProbe = selected && matchingProbe(probes, selected.id);
        const blocked = probeReservationBlock();
        const tool = selected && !blocked ? nativeToolReadiness({ backend: 'openocd' }) : undefined;
        const reason = blocked ?? (!selected ? t('probeChooseDetectionProbe')
            : selected.manual ? (probes.filter(probe => probe.id === selected.id && probe.adapter === selected.adapter).length > 1
                ? t('flashProbeUnavailable') : undefined)
                : exactProbe?.adapter !== selected.adapter ? t('flashProbeUnavailable') : undefined)
            ?? (tool?.checking ? t('flashToolChecking') : tool?.reason ? t('probeOpenOcdMissing') : undefined);
        return {
            probes: probes.map(({ id, name }) => ({ id, name, ambiguous: !matchingProbe(probes, id) })),
            selected: selected?.id,
            scanning: !!detectionInventory?.scanning,
            canScan: !blocked,
            error: detectionInventory?.error,
            detecting: !!detectionController,
            canDetect: !reason,
            detection: detectionResult,
            detectionError,
            reason
        };
    }

    function operationBlock(): string | undefined {
        return !vscode.workspace.isTrusted ? t('trustRequiredShort') : broken ? t('syncError') : projectBusy() ? t('operationBusy') : undefined;
    }

    function editorDebugView(selected: NonNullable<ReturnType<typeof current>>, block: string | undefined):
        NonNullable<BuildFlashState['editorDebug']> {
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(selected.project.path))?.uri;
        const executable = debugEditorExecutable(selected.target);
        const launchFile = folder?.scheme === 'file' ? vscode.Uri.joinPath(folder, '.vscode', 'launch.json').fsPath : undefined;
        const reason = block ?? (!isCortexTarget(selected.target) ? t('cortexOnly')
            : !launchFile ? t('debugExportLocal') : !executable ? t('debugEditorExecutable') : undefined);
        return { launchFile, executable, canConfigure: !reason, reason };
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

    const nativeToolCheckTimeoutMs = 10_000;

    function nativeToolCacheKey(profile: FlashProfile): { backend: 'openocd' | 'jlink'; configured: string; key: string } | undefined {
        if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return;
        const setting = profile.backend === 'openocd' ? 'openocdPath' : 'jlinkPath';
        const configured = stringSetting(vscode.workspace.getConfiguration('keilUtility'), setting);
        const key = JSON.stringify([profile.backend, configured, process.env.PATH, process.env.PATHEXT, language]);
        return { backend: profile.backend, configured, key };
    }

    function nativeToolReadiness(profile: FlashProfile): NativeToolCacheEntry | undefined {
        const info = nativeToolCacheKey(profile);
        if (!info) return;
        const { backend, configured, key } = info;
        const cached = nativeFlashTools.get(key);
        if (cached) return cached;
        const checkId = ++nativeToolCheckId;
        const pending: NativeToolCacheEntry = { checking: true, checkId, backend, configured };
        nativeFlashTools.set(key, pending);
        pending.promise = nativeFlashToolReason(profile, t, configured).then(reason => {
            if (disposed || nativeFlashTools.get(key) !== pending || pending.checkId !== checkId) return;
            pending.checking = false;
            pending.reason = reason;
            update();
        }, error => {
            if (disposed || nativeFlashTools.get(key) !== pending || pending.checkId !== checkId) return;
            logError(error);
            pending.checking = false;
            pending.reason = t('flashNativeToolPath');
            update();
        }).finally(() => {
            if (pending.checkId === checkId) pending.promise = undefined;
        });
        return pending;
    }

    function revalidateNativeFlashTools() {
        for (const [key, entry] of nativeFlashTools) {
            if (entry.checking || entry.revalidating) continue;
            const checkId = ++nativeToolCheckId;
            entry.checkId = checkId;
            entry.revalidating = true;
            entry.promise = nativeFlashToolReason({ backend: entry.backend }, t, entry.configured).then(reason => {
                if (disposed || nativeFlashTools.get(key) !== entry || entry.checkId !== checkId) return;
                if (entry.reason !== reason) {
                    entry.reason = reason;
                    update();
                }
            }, error => {
                if (disposed || nativeFlashTools.get(key) !== entry || entry.checkId !== checkId) return;
                logError(error);
                const fallback = t('flashNativeToolPath');
                if (entry.reason !== fallback) {
                    entry.reason = fallback;
                    update();
                }
            }).finally(() => {
                if (entry.checkId === checkId) {
                    entry.revalidating = false;
                    entry.promise = undefined;
                }
            });
        }
    }

    async function awaitWithTimeout(promise: Promise<void>, timeoutMs = nativeToolCheckTimeoutMs): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                promise,
                new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function waitForFlashToolReadiness(target: KeilTarget, profile: FlashProfile): Promise<boolean> {
        const legacy = target.product !== 'ARM';
        let pending: Promise<void> | undefined;
        if (legacy) {
            if (uv4 && !target.externalFlash && target.legacyFlashDriver) {
                legacyDownloaderReadiness(target);
                if (legacyDownloaderInstallation?.executable === uv4 && legacyDownloaderInstallation.pending) {
                    pending = legacyDownloaderInstallation.promise;
                }
            }
        } else {
            const entry = nativeToolReadiness(profile);
            if (entry?.checking || (entry?.revalidating && entry.reason)) pending = entry.promise;
        }
        if (!pending) return false;
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: t('flashToolChecking') },
            () => awaitWithTimeout(pending!)
        );
        return true;
    }

    function canInstallFlashBackend(backend: InstallableFlashBackend) {
        if (!windows || !vscode.workspace.isTrusted) return false;
        if (backend === 'jlink') return true;
        const { scheme, authority, fsPath } = context.globalStorageUri;
        // Local VS Code profiles may expose their on-disk directory as vscode-userdata.
        return (scheme === 'file' || scheme === 'vscode-userdata') && !authority && /^[a-z]:[\\/]/i.test(fsPath) &&
            (backend !== 'openocd' || canInstallManagedOpenOcd());
    }

    function flashInstallView(profile: FlashProfile, toolIssue: string | undefined) {
        const backend = profile.backend;
        if (backend === 'uv4' || !canInstallFlashBackend(backend)) return;
        if (flashToolInstall) return flashToolInstall.backend === backend ? { backend, installing: true } : undefined;
        const pyocd = environment?.key === environmentKey() ? environment?.items.find(item => item.id === 'pyocd') : undefined;
        if (backend === 'pyocd' ? pyocd?.status !== 'ready' && !environmentCheck : !!toolIssue) {
            return { backend, installing: false };
        }
    }

    let legacyDownloaderInstallation: { executable: string; pending: boolean; installation?: KeilInstallation; promise?: Promise<void> } | undefined;
    function legacyDownloaderReason(target: KeilTarget, installation?: KeilInstallation): string | undefined {
        if (target.externalFlash) return t('flashExternalTool');
        if (!target.legacyFlashDriver) return t('flashLegacyDriverRequired');
        if (!installation || !legacyFlashDriverPath(installation, target)) {
            return t('flashLegacyDriverMissing', target.legacyFlashDriver);
        }
    }

    function legacyDownloaderReadiness(target: KeilTarget): string | undefined {
        if (target.externalFlash || !target.legacyFlashDriver || !uv4) return legacyDownloaderReason(target);
        if (legacyDownloaderInstallation?.executable !== uv4) {
            const cached: { executable: string; pending: boolean; installation?: KeilInstallation; promise?: Promise<void> } =
                legacyDownloaderInstallation = { executable: uv4, pending: true };
            cached.promise = readKeilInstallation(uv4).then(installation => {
                if (legacyDownloaderInstallation === cached) legacyDownloaderInstallation.installation = installation;
            }, error => {
                logError(error);
                if (legacyDownloaderInstallation === cached) legacyDownloaderInstallation = undefined;
            }).finally(() => {
                cached.promise = undefined;
                if (disposed || legacyDownloaderInstallation !== cached) return;
                legacyDownloaderInstallation.pending = false;
                update();
            });
        }
        return legacyDownloaderInstallation.pending ? t('flashToolChecking')
            : legacyDownloaderReason(target, legacyDownloaderInstallation.installation);
    }

    function legacyOutputShared(project: KeilProjectDocument, target: KeilTarget, hex: FirmwareFile, program: FirmwareFile,
        peers: readonly (KeilProjectDocument | undefined)[]): boolean {
        const paths = new Set([keilPathKey(hex.path), keilPathKey(program.path)]);
        return [project, ...peers].some(peer => peer?.targets.some(other => (peer !== project || other !== target) &&
            [targetHexPath(peer, other), compilerProgramPath(peer, other)].some(file => !!file && paths.has(keilPathKey(file)))));
    }

    function legacyOutputPeers(project: KeilProjectDocument) {
        const key = keilPathKey(project.path);
        return projects.filter(path => keilPathKey(path) !== key)
            .map(path => ({ path, cached: projectIndex.get(keilPathKey(path))?.snapshot }));
    }

    async function readOutputPeers(project: KeilProjectDocument, requireCurrent = false) {
        // A peer can change while inactive. Consult its project file directly at launch;
        // the peer's options file and selected target do not affect potential output collisions.
        return Promise.all(legacyOutputPeers(project).map(async ({ path, cached }) => {
            try {
                const bytes = await fs.promises.readFile(path);
                return cached?.projectBytes.equals(bytes) ? cached.project : await parseKeilProject(path, decodeKeilXml(bytes).text);
            } catch {
                return requireCurrent ? undefined : cached?.project;
            }
        }));
    }

    function buildFlashState(editor = false): BuildFlashState {
        const selected = current();
        const target = selected?.target;
        const legacy = target?.product === 'C51' || target?.product === 'C251';
        const session = editor && !legacy ? editorFlashSession(selected) : undefined;
        const supported = !!selected && isCortexTarget(selected.target);
        const savedProfile = editor && !legacy ? editorFlashProfile(selected) : flashProfile(selected);
        const manualPath = editor && !legacy ? session?.manualPath : undefined;
        const targetImagePath = legacy && selected ? legacyTargetHex(selected.project, selected.target)
            : editor ? editorTargetFirmwarePath(selected)
            : selected && targetFirmware(selected.project, selected.target, savedProfile.backend);
        const suggestedConfig = editor && targetImagePath && !manualPath && savedProfile.backend === 'openocd'
            && !savedProfile.targetConfig && !savedProfile.configFiles?.length
            ? suggestOpenOcdTargetConfig(selected?.target.device, savedProfile) : undefined;
        const profile: FlashProfile = suggestedConfig
            ? { ...savedProfile, targetConfig: suggestedConfig, targetConfigSource: 'installation' } : savedProfile;
        const backends = editor && !legacy ? (supported ? [...editorFlashBackends] : [])
            : selected ? flashBackends(selected.target) : [];
        const pyocd = profile.backend === 'pyocd';
        const idle = !projectBusy();
        const block = operationBlock();
        const buildBlock = buildBlockReason(block);
        const installRecovery = windows && !block && !uv4
            ? { action: 'configureInstallation', label: t('keilSelectDirectory') } as const : undefined;
        const flashBlock = !backends.length ? t(editor && !legacy ? 'cortexOnly' : 'windowsOnlyShort')
            : block ?? (debugSessions.size ? t('probeInUse') : undefined);
        const nativeNeedsUv4 = profile.backend === 'uv4' && !uv4;
        const debugTarget = selected && isCortexTarget(selected.target) ? selected : undefined;
        const launch = !editor && debugTarget && readTargetDebugStatus(debugTarget.project, debugTarget.target, 'launch', context.workspaceState, artifacts, t);
        const attach = !editor && debugTarget && readTargetDebugStatus(debugTarget.project, debugTarget.target, 'attach', context.workspaceState, artifacts, t);
        const debugBlock = block ?? (debugSessions.size ? t('probeInUse') : undefined);
        const key = selected && flashKey(selected.project.path, selected.target);
        const editorScan = editor && editorInventory?.key === key ? editorInventory : undefined;
        const scan = editor ? editorScan : inventory?.key === key ? inventory : undefined;
        const verifiedEditorProbes = editorScan?.probes && editorAvailableProbes(profile, editorScan.probes);
        const probes = editor ? verifiedEditorProbes : scan?.probes;
        const probe = (editor ? !!profile.probe : pyocd) ? matchingProbe(probes ?? [], profile.probe) : undefined;
        const probeNote = scan?.scanning ? t('flashScanningProbes') : scan?.error ??
            (probes ? probes.length ? undefined : t('flashNoProbes') : t('flashScanRequired'));
        const imagePath = manualPath ?? targetImagePath;
        const canPublishEditorFirmware = legacy || !editor || targetImagePath === target?.executable || outputMirrorEnabled();
        const pathIssue = legacy ? (!imagePath ? t('flashLegacyHexRequired') : undefined)
            : profile.backend !== 'uv4' ? (!isPyOcdImage(imagePath) ? t('flashUnsupportedImage') : undefined)
            : target?.externalFlash ? t('flashExternalTool') : !imagePath ? t('flashExecutableRequired') : undefined;
        const nativeIssue = profile.backend === 'openocd' || profile.backend === 'jlink'
            ? nativeFlashConfigurationIssue(profile) : undefined;
        const chipIssue = pyocd && !pyOcdTargetId(profile.target) ? t('flashInvalidChip')
            : nativeIssue && (!editor || nativeIssue !== 'probe') ? nativeFlashReason(profile, t) : undefined;
        const knownEditorProbe = editorScan?.probes?.some(item => item.id === profile.probe);
        const automaticProbe = profile.backend === 'openocd' && profile.adapter === 'stlink' && !profile.probe;
        const probeIssue = editor && !legacy
                ? !profile.probe && !automaticProbe ? t('flashChooseProgrammingProbe')
                    : nativeIssue === 'probe' ? nativeFlashReason(profile, t)
                    : !probe && (pyocd || knownEditorProbe) ? probeNote ?? t('flashProbeUnavailable') : undefined
                : pyocd && !probe ? probeNote ?? t(profile.probe ? 'flashProbeUnavailable' : 'flashChooseProbe') : undefined;
        const tool = selected ? nativeToolReadiness(profile) : undefined;
        const toolIssue = tool?.checking ? t('flashToolChecking') : tool?.reason;
        const legacyIssue = legacy && !nativeNeedsUv4 ? legacyDownloaderReadiness(target) : undefined;
        const backendIssue = nativeNeedsUv4 ? t('keilNotDetected') : legacyIssue ?? toolIssue;
        const configBlock = backendIssue ?? pathIssue ?? chipIssue ?? probeIssue;
        const connectionRecovery = editor && !flashBlock
            ? tool?.reason ? 'tool' : tool?.checking ? undefined
                : probeIssue ? 'probe' : chipIssue ? 'configuration' : undefined
            : undefined;
        const observedImage = editor && !legacy ? editorFirmware : firmware;
        const image = observedImage && imagePath && keilPathKey(observedImage.path) === keilPathKey(imagePath) ? observedImage : undefined;
        const attempt = selected && buildAttempt?.projectPath === selected.project.path &&
            buildAttempt.target === selected.target.name ? buildAttempt : undefined;
        const provenance = image && snapshot && target ? manualPath ? 'unknown' :
            editor && !legacy && editorFirmware?.retained ? 'old' : firmwareHistory.provenance(firmwareOwner(snapshot, target), image)
            : undefined;
        // A workspace failure may belong to another project. Only the active target's
        // own verified build can keep its image available in that case.
        const activeBuildVerified = attempt?.scope === 'target' && attempt.confirmed && provenance === 'recent' &&
            (attempt.status.kind === 'success' || attempt.status.kind === 'warnings');
        const buildFailed = (buildStatus.kind === 'failed' && !activeBuildVerified) || (report?.hasTotals === true && report.errors > 0);
        const legacyProgramPath = legacy && selected ? targetFirmware(selected.project, selected.target) : undefined;
        const legacyProgram = legacyProgramPath && legacyCompilerImage &&
            keilPathKey(legacyProgramPath) === keilPathKey(legacyCompilerImage.path) ? legacyCompilerImage : undefined;
        const legacyOwner = selected && snapshot ? firmwareOwner(snapshot, selected.target) : undefined;
        const legacyShared = legacy && selected && image && legacyProgram && legacyOwner &&
            [image, legacyProgram].some(file => firmwareHistory.provenance(legacyOwner, file) !== 'recent') &&
            legacyOutputShared(selected.project, selected.target, image, legacyProgram,
                legacyOutputPeers(selected.project).map(peer => peer.cached?.project));
        const legacyFirmwareIssue = legacy && image
            ? !legacyProgram ? t('flashLegacyProgramMissing') : legacyShared ? t('flashLegacySharedOutput') : undefined
            : undefined;
        const needsBuild = !image || !!legacyFirmwareIssue || (!manualPath && buildFailed);
        const firmwareBuildBlock = pathIssue ?? (!canPublishEditorFirmware ? t('flashMirrorDisabled') : buildBlock);
        const canBuildFirmware = !!selected && !manualPath && !firmwareBuildBlock;
        const firmwareReason = pathIssue ?? (needsBuild
            ? legacyFirmwareIssue ?? (legacy ? t('flashLegacyHexMissing') : manualPath ? t('flashManualFirmwareMissing')
                : firmwareBuildBlock ?? t('flashBuildFirst')) : undefined);
        const flashRecovery = flashBlock ? undefined : nativeNeedsUv4 ? installRecovery
            : legacy && (legacyIssue !== undefined && legacyIssue !== t('flashToolChecking') || pathIssue)
                ? { action: 'openKeil', label: t('openKeil') } as const
            : tool?.reason ? { action: 'installFlashTool', label: t('installFlashTool') } as const
            : tool?.checking ? undefined
            : configBlock ? profile.backend !== 'uv4' ? { action: 'flashDetails', label: t('operationFlashDetails') } as const : undefined
            : !needsBuild || manualPath || !canPublishEditorFirmware ? undefined
            : canBuildFirmware ? { action: 'build', label: t('debugBuildNow') } as const : installRecovery;
        const size = report?.size;
        const hasCounts = report?.hasTotals;
        const metrics: [TextKey, number | string | undefined][] = report ? [
            ...(hasCounts ? [['errorCount', String(report.errors)], ['warningCount', String(report.warnings)]] as const : []),
            ...(size?.kind === 'arm' ? [['flashSize', size.flash], ['ramSize', size.ram]] as const
                : size?.kind === '8051' ? [['codeSize', size.code], ['dataSize', size.data], ['xdataSize', size.xdata],
                    ['extendedDataSize', size.extendedData], ['constantSize', size.constant]] as const : [])
        ].map(([label, value]): [TextKey, number | string | undefined] => [label as TextKey, value]) : [];
        const format = numberFormatFor(language);
        const attemptField = (label: TextKey, value?: string) => value ? [{ label: t(label), value }] : [];
        const elapsed = attempt?.elapsed === undefined ? undefined : secondFormatFor(language).format(attempt.elapsed / 1000);
        const artifact = (path: string) => ({ path, name: basename(path) });
        const result = (editor && !legacy ? session : commandFlash)?.result;
        const status = result?.status ?? { kind: 'ready' as const };
        return {
            language, revision, idle: idle && !broken, canSelectCompiler: canSelectCompiler(target),
            multipleProjects: projects.length > (selected ? 1 : 0),
            detector: editor && !legacy ? detectorView() : undefined,
            editorDebug: editor && selected && !legacy ? editorDebugView(selected, block) : undefined,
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
                legacy, kind: status.kind, label: statusText(status),
                detail: result?.detail, profile, backends, log: result?.log?.toString(),
                firmware: image && provenance ? {
                    ...artifact(image.path), provenance
                } : manualPath ? { ...artifact(manualPath), provenance: 'unknown' } : undefined,
                firmwareSource: editor ? manualPath ? 'manual' : 'target' : undefined,
                targetFirmwarePath: editor ? targetImagePath : undefined,
                selectedProbe: editor ? profile.probe : undefined,
                probeSummary: automaticProbe ? `ST-Link · ${t('flashProbeAuto')}` : probe?.name, connectionDetails: legacy
                    ? target.legacyFlashDriver ? [{ label: t('flashLegacyDriver'), value: target.legacyFlashDriver }] : []
                    : flashConnectionDetails(profile, t),
                connectionRecovery, targetConfigSuggested: !!suggestedConfig,
                firmwareReason: selected ? firmwareReason : undefined,
                probeReason: selected ? probeIssue : undefined,
                canConfigure: !!selected && !legacy && !flashBlock,
                toolInstall: editor && supported && !flashBlock
                    ? flashInstallView(profile, tool?.reason) : undefined,
                canScanProbes: editor ? supported && !flashBlock && !scan?.scanning : undefined,
                canProgram: !!selected && !flashBlock && !configBlock && !needsBuild,
                canBuildFirmware,
                canBuildAndProgram: canBuildFirmware && !flashBlock && !configBlock,
                buildAndProgramReason: selected && !manualPath ? firmwareBuildBlock : undefined,
                reason: idle ? flashBlock ?? backendIssue ?? pathIssue ?? (legacy ? undefined : editor ? probeIssue : undefined) ?? chipIssue : undefined,
                recovery: flashRecovery,
                probes: probes?.map(probe => ({ ...probe, ambiguous: !matchingProbe(probes, probe.id) })), probeNote,
                usbProbes: editor && supported && vscode.workspace.isTrusted ? usbChoices(profile, verifiedEditorProbes ?? []) : undefined,
                probeScanning: !!scan?.scanning,
                // pyOCD enumeration is irrelevant for OpenOCD/J-Link backends; their probe is
                // chosen through the native connection settings (or auto ST-Link selection).
                probeScanError: profile.backend === 'pyocd' ? scan?.error : undefined,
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
    const flashPanel = new FlashPanel(context.extensionUri, () => buildFlashState(true), receiveFlashEditor,
        () => {
            void updateArtifacts();
            if (vscode.workspace.isTrusted && current()?.target.product === 'ARM' &&
                editorFlashProfile().backend === 'pyocd' && (!environment || environment.key !== environmentKey())) {
                void diagnoseCurrentEnvironment().then(() => update(), logError);
            }
        }, setUsbVisibility);
    const environmentPanel = new EnvironmentPanel(context.extensionUri, () => {
        const key = !disposed && vscode.workspace.isTrusted ? environmentKey() : undefined;
        const checks = environment?.key === key ? environment : undefined;
        const selected = current();
        return {
            data: {
                language: language === 'zh-CN' ? 'zh-cn' : 'en',
                identity: selected ? [`${selected.project.name} / ${selected.target.name}`, selected.target.device].filter(Boolean).join(' · ') : undefined,
                installation: uv4,
                rows: checks ? environmentRows(checks.items).map(row => {
                    const backend = row.id === 'flash-openocd-server' ? 'openocd' : row.id === 'flash-jlink-server' ? 'jlink'
                        : row.id === 'pyocd' ? 'pyocd' : undefined;
                    return backend && canInstallFlashBackend(backend) && (row.status === 'missing' ||
                        (backend === 'pyocd' && row.status !== 'ready')) && (!flashToolInstall || flashToolInstall.backend === backend)
                        ? { ...row, installBackend: backend, installing: flashToolInstall?.backend === backend } : row;
                }) : []
            },
            staleKey: checks ? undefined : key
        };
    }, async () => { await receive({ action: 'checkEnvironment' }, false); }, async () => {
        await settleProjectRefresh();
        let result: EnvironmentResult | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
            result = await diagnoseCurrentEnvironment();
            if (!result || disposed || !vscode.workspace.isTrusted || result.key === environmentKey()) break;
        }
        if (result && result === environment) update();
    }, installFlashBackend);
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
            const installation = executable ? readKeilInstallation(executable).catch(error => {
                logError(error);
                return undefined;
            }) : undefined;
            const adding = beforeAdd?.adding.map(folder => folder.fsPath);
            const indexed = [...projectIndex].sort(([, left], [, right]) => Number(right.imported) - Number(left.imported));
            const others = await Promise.all(indexed.map(async ([key, entry]) => {
                if (key === selectedKey || (adding && (!entry.imported || !adding.some(folder => projectFolderContains(folder, entry.path))))) {
                    return [];
                }
                try {
                    const previous = entry.snapshot;
                    const loaded = await readProjectSnapshot(entry.path, previous);
                    if (projectIndex.get(key) !== entry || (snapshot && keilPathKey(snapshot.project.path) === key)) return [];
                    entry.snapshot = loaded;
                    if (loaded.project !== previous?.project) reconcileFlashSessions(loaded.project);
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
            if (disposed) return;
            const ac5EditorProbe = tools && vscode.workspace.isTrusted ?
                toolchainEnvironment(tools, { product: 'ARM', toolchain: 'AC6' }).armclang : undefined;
            const baseToolsForTarget = (target: KeilTarget) => {
                if (!tools) return {};
                const environment = toolchainEnvironment(tools, target);
                return target.toolchain === 'AC5' ? { ...environment, armccHeader, ac5EditorProbe } : environment;
            };
            const configuredPackRoots = vscode.workspace.getConfiguration('keilUtility').get<unknown>('cmsisPackRoots', []);
            const configuredExtraDefines = vscode.workspace.getConfiguration('keilUtility').get<unknown>('intellisense.defines', []);
            const extraDefines = Array.isArray(configuredExtraDefines)
                ? configuredExtraDefines.filter((item): item is string => typeof item === 'string') : [];
            const rows = [...(selected && snapshot ? [{ ...selected, snapshot, configure: true }] : []), ...others.flat()];
            const targets = await Promise.all(rows.map(async current => {
                const environments = new Map<string, EditorEnvironment>();
                const roots = projectPackRoots(current.project.path, configuredPackRoots, tools);
                const targetsToResolve = current.configure === false ? [current.target] : current.project.targets;
                await Promise.all(targetsToResolve.map(async target => {
                    const base = baseToolsForTarget(target);
                    const [compilerDefines, cmsis] = await Promise.all([
                        target.toolchain === 'AC5' && base.compilerExecutable
                            ? queryArmccCompilerDefines(base.compilerExecutable, target) : undefined,
                        cmsisEnvironment(current.snapshot, target, roots)
                    ]);
                    environments.set(target.name, {
                        ...base,
                        ...(compilerDefines?.length ? { compilerDefines } : {}),
                        ...(cmsis && { cmsis }),
                        ...(extraDefines.length ? { extraDefines } : {})
                    });
                }));
                const toolsForTarget = (target: KeilTarget) => environments.get(target.name) ?? baseToolsForTarget(target);
                return { ...current, tools: toolsForTarget(current.target), toolsForTarget };
            }));
            if (disposed) return;
            if (beforeAdd) {
                if (beforeAdd.isCurrent()) await cpp.prepareNewFolders(beforeAdd.folders, beforeAdd.adding, targets, beforeAdd.isCurrent);
                return;
            }
            cppTargets = targets;
            cppInstallation = executable;
            await cpp.registerWithCppTools();
            await cpp.syncProperties();
        }).catch(logError).then(() => {
            if (request === cppRequest) update();
        });
        return cppSync;
    }

    const views = new WorkbenchViews(() => {
        const selected = current();
        const build = activeOperation && !activeOperation.handedOff &&
            (activeOperation.action === 'build' || activeOperation.action === 'rebuild') &&
            (buildStatus.kind === 'running' || buildStatus.kind === 'cancelling') ? activeOperation : undefined;
        const installedTools = uv4 && cppInstallation === uv4 && selected
            ? cppTargets.find(entry => entry.target === selected.target)?.tools : undefined;
        return {
            projects, snapshot, target: selected?.target, revision,
            report: report?.hasTotals ? report : undefined,
            broken, windows, trusted: vscode.workspace.isTrusted, busy: projectBusy(),
            canSelectCompiler: canSelectCompiler(selected?.target),
            simpleMode: vscode.workspace.getConfiguration('keilUtility').get<boolean>('simpleMode', false),
            buildKind: buildStatus.kind, buildStatus: statusText(buildStatus),
            buildControl: build ? build.controller.signal.aborted ? 'stopping' : 'stop' : undefined,
            buildElapsed: buildAttempt?.elapsed ? `${(buildAttempt.elapsed / 1000).toFixed(1)}s` : undefined,
            installation: uv4, installedTools,
            environment: vscode.workspace.isTrusted && environment && environment.key === environmentKey() ? environment.items : undefined
        };
    }, t);
    const numberFormats = new Map<string, Intl.NumberFormat>();
    const secondFormats = new Map<string, Intl.NumberFormat>();
    function numberFormatFor(locale: string) {
        let formatter = numberFormats.get(locale);
        if (!formatter) {
            formatter = new Intl.NumberFormat(locale);
            numberFormats.set(locale, formatter);
        }
        return formatter;
    }
    function secondFormatFor(locale: string) {
        let formatter = secondFormats.get(locale);
        if (!formatter) {
            formatter = new Intl.NumberFormat(locale, { style: 'unit', unit: 'second', maximumFractionDigits: 1 });
            secondFormats.set(locale, formatter);
        }
        return formatter;
    }
    const contextValues = new Map<string, boolean>();
    function update() {
        if (disposed) return;
        const target = current()?.target;
        const canOperate = !!target && !projectBusy() && !broken && vscode.workspace.isTrusted;
        const hasDebug = !!target && isCortexTarget(target);
        const flashState = buildFlashState(hasDebug);
        const flash = flashState.flash;
        for (const [key, enabled] of [
            ['hasProject', !!target], ['hasProjects', projects.length > 0], ['hasClosedProjects', closed.size > 0], ['canChangeProject', !projectBusy()],
            ['canEdit', canOperate], ['hasTargetSettings', !!(target?.controls || target?.output || target?.native.compiler?.length ||
                target?.native.paths.length || target?.native.memory.length)],
            ['hasIncludePaths', !!target?.controls],
            ['hasTargetPaths', !!(target?.controls || target?.native.paths.length)], ['hasMemorySettings', !!target?.native.memory.length],
            ['hasMultipleTargets', (snapshot?.project.targets.length ?? 0) > 1],
            ['hasArmTarget', target?.product === 'ARM'],
            ['canBuild', canOperate && windows && !!uv4],
            ['canWorkspaceBuild', projects.length > 0 && !projectBusy() && vscode.workspace.isTrusted && windows && !!uv4],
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
        flashPanel?.update(hasDebug ? flashState : undefined);
        environmentPanel?.refresh();
        refreshReportPanel();
    }

    function activeImports() {
        return imports.filter(entry => !detachedImports.has(keilPathKey(importPath(entry))));
    }

    async function scanProjects(preparedWorkspaces?: readonly PreparedWorkspace[]) {
        const result = await discoverKeilProjects(activeImports(), logError, addedFolders, discoveryCache, membership, preparedWorkspaces);
        if (disposed) return result;
        for (const { path, cached, error } of result.workspaceReadFailures) {
            output.appendLine(`${t(cached ? 'workspaceReadCachedDetail' : 'workspaceReadFailedDetail', path)}: ${String(error)}`);
        }
        return result;
    }

    function updateProjects(reconcile = true, focus?: string, preparedWorkspaces?: readonly PreparedWorkspace[],
        allowRestart = true, closing?: string) {
        const scan = projectSync.then(async () => {
            for (;;) {
                const seen = folderRevision;
                const result = await scanProjects(preparedWorkspaces);
                if (!disposed && seen !== folderRevision) continue;
                const roots = explorerFolders();
                const visible = result.projects.filter(path => !closed.has(keilPathKey(path)) &&
                    (!detachedFolders.has(keilPathKey(projectSourceRoot(path))) ||
                        discoverFromWorkspaceRoots(path, roots, addedFolders)));
                const activeKey = result.active && keilPathKey(result.active);
                const active = visible.find(path => keilPathKey(path) === activeKey);
                const discovered = { ...result, projects: visible, active, folderRevision: seen };
                if (disposed) return { ...discovered, restarted: false };
                if (JSON.stringify(result.membership) !== JSON.stringify(membership)) {
                    await store.update('membership', result.membership);
                    membership = result.membership;
                    if (disposed || seen !== folderRevision) continue;
                }
                projects = visible;
                const visibleByKey = new Map(visible.map(path => [keilPathKey(path), path]));
                // A closed project stays on disk and keeps its saved connection. Only a
                // project that discovery no longer reports has really gone away.
                const discoveredKeys = new Set(result.projects.map(path => keilPathKey(path)));
                for (const [key, entry] of projectIndex) {
                    if (!visibleByKey.has(key)) {
                        entry.watcher?.close();
                        projectIndex.delete(key);
                        if (discoveredKeys.has(key)) continue;
                        let removedSession = false;
                        for (const sessionKey of editorFlashSessions.keys()) {
                            if (sessionKey.startsWith(`${key}\0`)) {
                                editorFlashSessions.delete(sessionKey);
                                removedSession = true;
                            }
                        }
                        if (removedSession) void persistFlashSessions();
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
                const restarted = reconcile && await reconcileProjectFolders([], focus, seen, preparedWorkspaces, allowRestart, closing);
                if (disposed) return { ...discovered, restarted };
                if (!restarted && seen !== folderRevision) continue;
                if (!restarted) void syncCpp();
                update();
                return { ...discovered, restarted };
            }
        });
        projectSync = scan.then(() => undefined, logError);
        return scan;
    }

    function updateArtifacts(): Promise<void> {
        const selected = current();
        const entry = snapshot;
        const generation = ++artifactScan;
        if (!selected || !entry) return Promise.resolve();
        const path = selected.target.product === 'ARM' ? targetFirmware(selected.project, selected.target, flashProfile(selected).backend)
            : legacyTargetHex(selected.project, selected.target);
        const scan = (async () => {
            const imageRead = readFirmware(path);
            const [files, image, editorImage, compilerImage] = await Promise.all([
                buildArtifacts(selected.project, selected.target, storage.fsPath).catch(error => { logError(error); return []; }),
                imageRead,
                readEditorFlashFirmware(entry, selected.target),
                selected.target.product !== 'ARM' ? readFirmware(targetFirmware(selected.project, selected.target)) : undefined
            ]);
            if (generation === artifactScan && !disposed) {
                invalidateFlashResult(editorFlashSession(selected), editorImage);
                invalidateFlashResult(commandFlash, image, compilerImage);
                artifacts = files;
                firmware = image;
                legacyCompilerImage = compilerImage;
                editorFirmware = editorImage;
                update();
            }
        })();
        artifactRefresh = scan.then(() => undefined, error => { logError(error); });
        return scan;
    }

    async function settleArtifactRefresh(): Promise<void> {
        for (;;) {
            const scan = artifactRefresh;
            await scan;
            if (scan === artifactRefresh || disposed) return;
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
            if (projectRefreshRequested && !busy && !disposed) {
                // Folder changes must be reflected before resolving a path-based command, even during the debounce.
                clearTimeout(projectRefreshTimer);
                projectRefreshTimer = undefined;
                projectRefreshRequested = false;
                void updateProjects().catch(logError);
            }
            const discovery = projectSync;
            await discovery;
            await syncTask;
            if (discovery === projectSync && !syncTask && (!projectRefreshRequested || busy || disposed)) return;
        }
    }

    const watchedImports = new Map<string, { explorerRoot?: string; disposable: vscode.Disposable }>();
    function watchImportedFile(file: string) {
        const key = keilPathKey(file);
        const parent = vscode.Uri.file(dirname(file));
        const root = vscode.workspace.getWorkspaceFolder(parent);
        const explorerRoot = root && workspaceFolderKey(root.uri);
        const previous = watchedImports.get(key);
        // Keep a working watcher when a workspace folder is added: a fresh
        // root-relative watcher may miss events arriving right after the folder change.
        if (previous && (previous.explorerRoot === explorerRoot || previous.explorerRoot === undefined)) return;
        // VS Code decides at registration whether this watch can rely on a workspace root.
        previous?.disposable.dispose();
        const pattern = new vscode.RelativePattern(parent, projectMetadataGlob);
        const imported = vscode.workspace.createFileSystemWatcher(pattern);
        const changed = (uri: vscode.Uri) => { if (keilPathKey(uri.fsPath) === key) rescan(); };
        const listeners = [imported.onDidCreate(changed), imported.onDidDelete(changed), imported.onDidChange(changed)];
        watchedImports.set(key, { explorerRoot, disposable: vscode.Disposable.from(imported, ...listeners) });
    }
    function refreshImportWatchers() {
        for (const key of detachedImports) {
            watchedImports.get(key)?.disposable.dispose();
            watchedImports.delete(key);
        }
        activeImports().forEach(entry => watchImportedFile(importPath(entry)));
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
                void restoreAddedProjectFolders(added).catch(logError);
                updateDetachedImports(removed, added);
                void persistFolderOwnership().catch(logError);
                rescan();
            }
            refreshImportWatchers();
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            const installationChanged = event.affectsConfiguration(`keilUtility.${installSetting}`);
            if (event.affectsConfiguration('keilUtility.simpleMode')) views.update();
            if (event.affectsConfiguration('keilUtility.capacityWarningPercent') ||
                event.affectsConfiguration('keilUtility.memoryDelta')) void reportPanel.refresh();
            const pythonChanged = event.affectsConfiguration('keilUtility.pyocdPython');
            const jlinkChanged = event.affectsConfiguration('keilUtility.jlinkPath');
            const flashToolsChanged = jlinkChanged || event.affectsConfiguration('keilUtility.openocdPath');
            if (installationChanged) {
                void installation.refresh().then(() => refreshSvdResolver()).catch(logError);
            }
            if (event.affectsConfiguration('keilUtility.cmsisPackRoots')) {
                cmsisEnvironmentCache.clear();
                refreshSvdResolver();
                if (snapshot || projectIndex.size) void syncCpp();
            }
            const autoSwitchChanged = event.affectsConfiguration('keilUtility.intellisense.autoSwitchConfiguration');
            if (autoSwitchChanged) cpp.resetUserSelectedConfigurations();
            if (autoSwitchChanged || event.affectsConfiguration('keilUtility.intellisense.defines')) {
                if (snapshot || projectIndex.size) void syncCpp();
            }
            if (pythonChanged) {
                inventory = undefined;
                editorInventory = undefined;
                detectionInventory = undefined;
                revision++;
            }
            if (flashToolsChanged) {
                nativeFlashTools.clear();
                if (jlinkChanged) editorInventory = undefined;
            }
            if (installationChanged || pythonChanged || flashToolsChanged || event.affectsConfiguration('launch') ||
                event.affectsConfiguration('cortex-debug')) {
                environmentGeneration++;
                update();
            }
            if (event.affectsConfiguration('keilUtility.outputMirror') || event.affectsConfiguration('keilUtility.outputMirrorDirectory')) {
                void updateArtifacts();
            }
        }),
        vscode.window.onDidChangeWindowState(event => {
            if (event.focused) {
                // Keep resolved tool readiness while rechecking in the background so refocusing
                // never bounces a ready Flash button back to "Checking the Flash tool path."
                revalidateNativeFlashTools();
                usbUnchangedPolls = 0;
                if (usbVisible && windows && !usbRead) {
                    clearTimeout(usbTimer);
                    usbTimer = setTimeout(pollUsb, 0);
                }
                update();
                // File watchers already keep the project metadata current. Re-reading on every
                // focus change caused a full tree repaint (and icon flicker) for no new data.
                requestRefresh();
            }
        }),
        vscode.window.onDidChangeActiveTextEditor(editor => {
            if (editor) void cpp.selectConfigurationFor(editor.document.uri);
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
                detectionController?.abort();
                update();
            }
        }),
        vscode.debug.onDidTerminateDebugSession(session => {
            if (debugSessions.delete(session.id)) update();
        }),
        { dispose: () => {
            setUsbVisibility(false);
            flashToolInstall?.controller.abort();
            activeOperation?.controller.abort();
            detectionController?.abort();
            packService?.dispose();
            packService = undefined;
            setSvdResolver(undefined);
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
        const previousSession = editorFlashSession();
        const sameOptions = previous?.optionsBytes === next.optionsBytes ||
            (!!next.optionsBytes && previous?.optionsBytes?.equals(next.optionsBytes));
        const keepLocal = previous?.project.path === next.project.path && sameOptions && previous?.activeTarget !== targetName;
        const preferredTarget = next.project.targets.find(entry => entry.name === preferred)?.name;
        const diskTarget = preferredTarget && (local || keepLocal) ? undefined : next.activeTarget;
        const selected = diskTarget ?? preferredTarget ?? next.project.targets[0].name;
        if (previous?.project !== next.project) reconcileFlashSessions(next.project);
        if (previous?.project !== next.project || selected !== previousTarget) {
            lastNativeBuild = undefined;
            resetReport();
            commandFlash.result = undefined;
            debugStatus = { kind: 'ready' };
            if (previous?.project.path !== next.project.path || selected !== previousTarget ||
                (previousSession && previousSession !== editorFlashSession())) {
                inventory = undefined;
                editorInventory = undefined;
            }
        }
        if (previous !== next || selected !== previousTarget) {
            revision++;
        }
        snapshot = next;
        targetName = selected;
        broken = false;
        notifyTargetSettings(next, selected, mutedFrom);
        refreshReportPanel();
        if (previous?.project !== next.project || selected !== previousTarget) {
            artifacts = [];
            firmware = undefined;
            editorFirmware = undefined;
            legacyCompilerImage = undefined;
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
                        // snapshot race and must not spam the Keil Utilities output channel.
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
            await store.update('selection', selection);
            await store.update('rememberedTargets', [...remembered]);
        }
    }

    async function advanceRememberedTarget(before: ProjectSnapshot, after: ProjectSnapshot) {
        const key = keilPathKey(before.project.path);
        const saved = remembered.get(key);
        if (typeof saved === 'object' && saved.optionsFingerprint === optionsFingerprint(before.optionsBytes)) {
            remembered.set(key, { ...saved, optionsFingerprint: optionsFingerprint(after.optionsBytes) });
            await store.update('rememberedTargets', [...remembered]);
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
            store.update('addedFolders', [...addedFolders]),
            store.update('detachedFolders', [...detachedFolders]),
            store.update('detachedImports', [...detachedImports]),
            store.update('explorerFolders', explorerFolders())
        ]);
    }

    async function createProjectWorkspace(folders: vscode.Uri[], label = folders[0]?.fsPath) {
        const storage = join(context.globalStorageUri.fsPath, 'workspaces');
        await mkdir(storage, { recursive: true });
        const directory = await mkdtemp(join(storage, 'workspace-'));
        const name = label ? basename(label) : 'Keil Projects';
        const workspace = join(directory, `${name}.code-workspace`);
        const entries = folders.map(uri => uri.scheme === 'file' ? { path: uri.fsPath } : { uri: uri.toString() });
        await writeFile(workspace, JSON.stringify({ folders: entries }, null, 4), { flag: 'wx' });
        return vscode.Uri.file(workspace);
    }

    async function openImportedWorkspace(files: readonly string[], state: Omit<WorkspaceHandoff, 'expires'>) {
        const folders = planProjectFolders([], new Set(), files).add.map(vscode.Uri.file);
        const workspace = await createProjectWorkspace(folders);
        const handoff = store.handoffKey(folders, workspace);
        let opening = false;
        try {
            await store.writeHandoff(handoff, { ...state, addedFolders: folders.map(workspaceFolderKey),
                expires: Date.now() + 300_000 });
            if (disposed) return;
            await vscode.commands.executeCommand('vscode.openFolder', workspace, { forceReuseWindow: true });
            opening = true;
        } finally {
            if (!opening) {
                await Promise.all([store.clearHandoff(handoff), rm(workspace.fsPath, { force: true })]).catch(logError);
            }
        }
    }

    async function updateProjectFolders(folders: vscode.Uri[], seen: number, index: number, remove: number,
        additions: vscode.Uri[], focus?: string, preparedWorkspaces?: readonly PreparedWorkspace[],
        allowRestart = true): Promise<'updated' | 'retry' | 'restarted'> {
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
            if (allowRestart && !existingWorkspace && (additions.length || !next.length)) {
                generated = await createProjectWorkspace(next, next[0]?.fsPath ?? folders[0]?.fsPath);
            }
            const nextOwned = new Set(addedFolders);
            removed.forEach(key => nextOwned.delete(key));
            added.forEach(key => nextOwned.add(key));
            handoff = store.handoffKey(next, generated ?? existingWorkspace);
            await store.writeHandoff(handoff, {
                imports, detachedImports: [...detachedImports], membership, preparedWorkspaces,
                closed: [...closed.values()], addedFolders: [...nextOwned],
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
            if (disposed) return 'restarted';
            if (!changed) throw new UserError('openProjectFoldersFailed');
            await persistFolderOwnership();
            clearHandoff = true;
            return 'updated';
        } finally {
            if (!disposed && clearHandoff && handoff) await store.clearHandoff(handoff);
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
            [...projects, ...files, ...standalone, ...(membership?.imported ?? [])], explorerFolders());
    }

    async function restoreAddedProjectFolders(added: readonly string[]) {
        if (!added.length) return;
        for (const key of detachedFolders) {
            if (added.some(root => projectFolderContains(root, key))) detachedFolders.delete(key);
        }
        const keys = new Set(added.map(keilPathKey));
        const restored = [...closed].filter(([, file]) =>
            keys.has(keilPathKey(projectSourceRoot(file))) || keys.has(keilPathKey(dirname(file))));
        if (!restored.length) return;
        for (const [key] of restored) closed.delete(key);
        for (const [, file] of restored) detachedFolders.delete(keilPathKey(projectSourceRoot(file)));
        await store.update('closedProjects', [...closed.values()]);
    }

    function updateDetachedImports(removed: readonly string[], added: readonly string[]) {
        if (!removed.length && !added.length) return;
        const roots = explorerFolders();
        for (const entry of imports) {
            const file = importPath(entry);
            if (!isKeilWorkspace(file)) continue;
            const key = keilPathKey(file);
            // Pause the import while its folder is closed, preserving the original architecture filter.
            if (added.some(root => projectFolderContains(root, file))) detachedImports.delete(key);
            else if (!roots.some(root => projectFolderContains(root, file)) &&
                !pruneImportsForRemovedFolders([entry], removed).length) detachedImports.add(key);
        }
    }

    async function reconcileProjectFolders(files: readonly string[] = [], focus?: string, seen = folderRevision,
        preparedWorkspaces?: readonly PreparedWorkspace[], allowRestart = true, closing?: string) {
        let synced = false;
        while (!disposed && seen === folderRevision) {
            const folders = vscode.workspace.workspaceFolders ?? [];
            const fileRoots = folders.filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
            const closingRoots = closing ? exclusiveProjectFolders(fileRoots, closing, projects) : [];
            const closingKeys = new Set(closingRoots.map(keilPathKey));
            const planned = planProjectFolders(fileRoots, new Set([...addedFolders, ...closingKeys]),
                requiredProjectFiles(files), detachedFolders);
            const { add } = planned;
            const missingImports = imports.map(importPath)
                .filter(file => !isKeilWorkspace(file) && !closed.has(keilPathKey(file)) && !fs.existsSync(file));
            const remove = planned.remove.filter(root => closingKeys.has(keilPathKey(root)) ||
                !missingImports.some(file => projectFolderContains(root, file)));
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
                index < 0 ? folders.length : index, count, add.map(vscode.Uri.file), focus, preparedWorkspaces,
                allowRestart);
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

    async function importProjects(uris: readonly vscode.Uri[], product?: KeilProduct,
        origin: 'direct' | 'picker' | 'flash' = 'direct') {
        let prepared = await prepareImport(uris, product);
        const mixedWorkspace = product && prepared.inputs.some(input => input.kind === 'workspace' &&
            input.members.some(member => member.products.some(architecture => architecture !== product)));
        if (origin !== 'direct' && prepared.preferred && (prepared.hasSkips || mixedWorkspace)) {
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
        const skipped = importSkipDetails(prepared, t);
        for (const row of skipped) {
            output.appendLine(`${t('importSkipped')}: ${row.detail} (${row.description})`);
            if (row.error) logError(row.error);
        }
        const { files, added, preferred } = prepared;
        if (!preferred) {
            const summary = t(prepared.skippedArchitecture ? 'importArchitectureMismatch' : 'importFailed');
            const issue = skipped[0];
            const message = issue ? `${summary} ${basename(issue.path)} — ${issue.description}` : summary;
            const showLog = t('output');
            void vscode.window.showWarningMessage(message, showLog).then(choice => {
                if (!disposed && choice === showLog) output.show(true);
            });
            return false;
        }
        const resumed = new Set(added.map(entry => keilPathKey(importPath(entry))).filter(key => detachedImports.has(key)));
        const merged = mergeProjectImports([...added], imports.filter(entry => !resumed.has(keilPathKey(importPath(entry)))));
        const paths = [...files.values()].map(file => file.project.path);
        // Stage the filtered choices until the user has chosen a workspace.
        const targets = new Map([...remembered].filter(([key]) => files.has(key)));
        let targetsChanged = false;
        if (product) {
            const active = snapshot && keilPathKey(snapshot.project.path);
            for (const [key, entry] of files) {
                const choices = entry.project.targets;
                if (key === active || choices.every(target => target.product === product)) continue;
                const fingerprint = optionsFingerprint(entry.optionsBytes);
                const saved = targets.get(key);
                if (typeof saved === 'object' && saved.optionsFingerprint === fingerprint &&
                    choices.some(target => target.name === saved.target && target.product === product)) continue;
                const target = choices.find(target => target.name === entry.activeTarget && target.product === product)
                    ?? choices.find(target => target.product === product)!;
                targets.set(key, { target: target.name, optionsFingerprint: fingerprint });
                targetsChanged = true;
            }
        }
        const preferredKey = keilPathKey(preferred);
        const preferredEntry = files.get(preferredKey)!;
        const savedTarget = targets.get(preferredKey);
        const preferredTarget = (typeof savedTarget === 'string' ? savedTarget : savedTarget?.target)
            ?? preferredEntry.activeTarget ?? preferredEntry.project.targets[0].name;
        // Importing is explicit work: when nothing is active, the imported project becomes active.
        const hasProject = snapshot !== undefined;
        if (shouldOfferWorkspaceSwitch(hasProject || projectIndex.size > 0 || projects.length > 0)) {
            const keep = (vscode.workspace.workspaceFolders?.length ?? 0) > 0
                ? t('importKeepWorkspace') : undefined;
            const choice = await vscode.window.showInformationMessage(t('importSwitchWorkspace'),
                t('importSwitchWorkspaceNow'), ...(keep ? [keep] : []));
            if (disposed) return;
            if (choice === t('importSwitchWorkspaceNow')) {
                // Commit the first import only in the new workspace; the source workspace may be reopened later.
                await openImportedWorkspace(paths, {
                    imports: [...added], preparedWorkspaces: prepared.workspaces,
                    selection: { path: preferred, target: preferredTarget },
                    targets: [...targets]
                });
                return;
            }
            if (!keep || choice !== keep) return;
        }
        for (const key of files.keys()) closed.delete(key);
        await store.update('closedProjects', [...closed.values()]);
        if (targetsChanged) {
            for (const [key, target] of targets) remembered.set(key, target);
            await store.update('rememberedTargets', [...remembered]);
        }
        imports = merged;
        resumed.forEach(key => detachedImports.delete(key));
        // An explicit import starts work on the imported project when none is active; the
        // Flash page's empty state also relies on this to reach an active target.
        if (!snapshot) await loadProject(vscode.Uri.file(preferred), preferredTarget, preferredEntry);
        added.forEach(entry => watchImportedFile(importPath(entry)));
        await store.update('imports', imports);
        if (resumed.size) await store.update('detachedImports', [...detachedImports]);
        await allowProjectFolders(paths);
        views.showProjectStatus('projectsImported', String(files.size), prepared.hasSkips ? t('projectScanSeeOutput') : undefined);
        // Apply the approved native membership, not another disk read after the state writes.
        // Importing is an editor flow: do not move focus into the Explorer view by revealing the project.
        await updateProjects(true, undefined, prepared.workspaces, false);
    }

    async function clearActiveProject() {
        selection = null;
        watcher?.close();
        watcher = undefined;
        snapshot = undefined;
        targetName = undefined;
        lastNativeBuild = undefined;
        pending = false;
        broken = false;
        artifacts = [];
        firmware = undefined;
        editorFirmware = undefined;
        legacyCompilerImage = undefined;
        artifactScan++;
        revision++;
        resetReport();
        commandFlash.result = undefined;
        debugStatus = { kind: 'ready' };
        inventory = undefined;
        editorInventory = undefined;
        notifyTargetSettings();
        refreshReportPanel();
        await store.update('selection', null);
    }

    async function exitProject(path: string) {
        const key = keilPathKey(path);
        const next = new Map(closed).set(key, path);
        await store.update('closedProjects', [...next.values()]);
        closed = next;
        if (snapshot && key === keilPathKey(snapshot.project.path)) {
            await clearActiveProject();
        }
        views.showProjectStatus('projectClosed', basename(path));
        await updateProjects(true, undefined, undefined, true, path);
    }

    async function restoreProject(path?: string) {
        if (!closed.size) return;
        const { projects: available } = await scanProjects();
        const availableKeys = new Set(available.map(keilPathKey));
        const retired = new Set(membership?.retired);
        const choices = [...closed.values()].reverse().filter(file => {
            const key = keilPathKey(file);
            return availableKeys.has(key) || (!retired.has(key) && fs.existsSync(file));
        }).map(file => ({
            file, label: basename(file), description: dirname(file)
        }));
        const picked = path ? choices.find(choice => keilPathKey(choice.file) === keilPathKey(path))?.file
            : (await vscode.window.showQuickPick(choices, { title: t('restoreProject'), matchOnDescription: true }))?.file;
        if (!picked) return;
        await readProjectSnapshot(picked);
        if (!availableKeys.has(keilPathKey(picked))) {
            imports = mergeProjectImports([picked], imports);
            watchImportedFile(picked);
            await store.update('imports', imports);
        }
        const next = new Map(closed);
        next.delete(keilPathKey(picked));
        await store.update('closedProjects', [...next.values()]);
        closed = next;
        await allowProjectFolders([picked]);
        await updateProjects(true, picked);
    }

    async function findKeil() {
        return installation.find();
    }

    async function autoDetectFlashTools() {
        return installation.autoDetectFlashTools();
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
            if (broken && snapshot && keilPathKey(snapshot.project.path) === keilPathKey(selected.project.path)) {
                throw new UserError('projectUnavailable');
            }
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

    function targetDescription(target: KeilTarget) {
        return [target.device, target.toolchain, target.compilerVersion].filter(Boolean).join(' · ');
    }

    async function selectTarget(selected: ProjectSnapshot, name?: string) {
        if (broken) throw new UserError('projectUnavailable');
        if (!name) {
            const targets = selected.project.targets.map(target => ({
                label: target.name, description: targetDescription(target),
                detail: target.name === targetName ? t('activeProjectIndicator') : undefined
            }));
            name = (await vscode.window.showQuickPick(targets, {
                title: `${t('switchTarget')} · ${selected.project.name}`, matchOnDescription: true
            }))?.label;
            if (name === targetName && selected.activeTarget === name) return;
        }
        if (!name || !selected.project.targets.some(target => target.name === name)) return;
        const shared = vscode.workspace.isTrusted
            ? await selectProjectTarget(selected, name, () => checkDirty(selected)) : false;
        const next = await readProjectSnapshot(selected.project.path, selected);
        if (!shared && next !== selected) throw new ProjectConflict();
        setSnapshot(next, name, !shared);
        await rememberSelection();
        await cppSync;
    }

    async function saveSources(selected: ProjectSnapshot, target: KeilTarget) {
        if (hasUnsavedBuildSettings(selected.project.path, target.name)) throw new UserError('buildUnsavedTargetSettings');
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
        try {
            return await buildOperations.buildWorkspace(action, task);
        } finally {
            await updateArtifacts();
        }
    }

    async function compileSource(selected: ProjectSnapshot, target: KeilTarget, sourcePath: string,
        expectedRevision: number, task?: TaskExecution): Promise<boolean> {
        return buildOperations.compileSource(selected, target, sourcePath, expectedRevision, task);
    }

    async function readBuildSelection(settled: ProjectSnapshot, target: KeilTarget): Promise<ProjectSnapshot> {
        const loaded = await readProjectSnapshot(settled.project.path, settled);
        // UV4 may rewrite options or persist the selected target as part of a build.
        if (loaded.project !== settled.project ||
            (loaded.activeTarget !== settled.activeTarget && loaded.activeTarget !== target.name)) {
            throw new ProjectConflict();
        }
        return loaded;
    }

    async function readBuildArtifacts(project: ProjectSnapshot['project'], target: KeilTarget): Promise<FirmwareFile[]> {
        const paths = await buildArtifacts(project, target);
        return (await Promise.all(paths.map(path => readFirmware(path)))).filter((file): file is FirmwareFile => !!file);
    }

    async function readPublishedCopy(path: string) {
        if ((await fs.promises.lstat(path).catch(() => undefined))?.isFile()) return readFirmware(path);
    }

    async function verifyMirrorCopy(path: string, directory: string, sources: readonly FirmwareFile[]) {
        const key = keilPathKey(path);
        const matches = sources.filter(file => keilPathKey(join(directory, basename(file.path))) === key);
        if (matches.length !== 1) return;
        const copy = await readPublishedCopy(path);
        if (!copy) return;
        const [sourceDigest, copyDigest] = await Promise.all([fingerprintFirmware(matches[0]), fingerprintFirmware(copy)]);
        if (sourceDigest && sourceDigest === copyDigest) return copy;
    }

    async function existingReportListings(project: KeilProjectDocument, target: KeilTarget, candidates: readonly FirmwareFile[],
        image: FirmwareFile, owner: string): Promise<ReadonlyMap<string, FirmwareFile> | undefined> {
        if (!candidates.length || target.nativeArmOptions?.AdsLLst === '0' ||
            firmwareHistory.provenance(owner, image) === 'old') return;
        const peers = await readOutputPeers(project, true);
        if (peers.some(peer => !peer)) return;
        const pathKey = async (path: string) => keilPathKey(await fs.promises.realpath(path).catch(() => path));
        const competing = [project, ...peers].flatMap(peer => peer ? peer.targets
            .filter(other => peer !== project || other !== target).map(other => ({ peer, other })) : []);
        const outputs = new Set(await Promise.all(competing.flatMap(({ peer, other }) => {
            const image = compilerProgramPath(peer, other);
            const location = linkerListingLocations(peer, other);
            return [...(image ? [pathKey(image)] : []),
                ...(location?.folders.map(folder => pathKey(join(folder, `${location.stem}.map`))) ?? [])];
        })));
        if (outputs.has(await pathKey(image.path))) return;
        const listings = (await Promise.all(candidates.map(async file =>
            !outputs.has(await pathKey(file.path)) && firmwareHistory.provenance(owner, file) !== 'old' &&
            sameFirmware(file, await readFirmware(file.path)) ? file : undefined)))
            .filter((file): file is FirmwareFile => !!file);
        if (sameFirmware(image, await readFirmware(image.path))) return new Map(listings.map(file => [keilPathKey(file.path), file]));
    }

    async function captureBuildMemory(project: KeilProjectDocument, target: KeilTarget, published: WorkspaceBuildPublication, unchanged: boolean) {
        // The report accepts only the exact listing stamps observed during publication.
        const capture = await captureReportMemory(project, target, unchanged ? undefined : storage,
            new Set(published.reportListings?.keys()), published.reportListings);
        return unchanged ? { ...capture, reused: true } : capture;
    }

    async function publishBuildArtifacts(selected: ProjectSnapshot, target: KeilTarget,
        { before, after, beforeArtifacts, confirmed, unchanged }: WorkspaceBuildImages): Promise<PublishedFirmware> {
        const project = selected.project;
        const owner = firmwareOwner(selected, target);
        const elfPath = generatedElfPath(project, target, storage.fsPath);
        const mirrorPath = mirroredElfPath(project, target);
        const mirror = outputMirrorEnabled() ? mirrorDirectory(project, target) : undefined;
        if (confirmed) {
            try {
                await readBuildSelection(selected, target);
            } catch (error) {
                if (!(error instanceof ProjectConflict)) logError(error);
                confirmed = false;
            }
        }
        const rawPath = target.executable ?? targetFirmware(project, target);
        const currentRaw = await readFirmware(rawPath);
        const rawConfirmed = confirmed && sameFirmware(after, currentRaw) && (!unchanged || sameFirmware(before, currentRaw));
        const unchangedRaw = unchanged && rawConfirmed && sameFirmware(before, currentRaw) ? currentRaw : undefined;
        firmwareHistory.recordBuild(owner, before, currentRaw ?? after, rawConfirmed);
        const raw = rawConfirmed && currentRaw && firmwareHistory.provenance(owner, currentRaw) === 'recent'
            ? currentRaw : undefined;

        const paths = new Set<string>();
        const files: FirmwareFile[] = [];
        const add = (file: FirmwareFile) => {
            const key = keilPathKey(file.path);
            if (paths.has(key)) return;
            paths.add(key);
            files.push(file);
        };
        if (raw) add(raw);
        const previous = new Map(beforeArtifacts?.map(file => [keilPathKey(file.path), file]));
        const artifactsAfterBuild = await readBuildArtifacts(project, target).catch(error => { logError(error); return undefined; });
        const unchangedListings: FirmwareFile[] = [];
        const linkedListings = new Map<string, FirmwareFile>();
        for (const file of artifactsAfterBuild ?? []) {
            const key = keilPathKey(file.path);
            if (rawPath && key === keilPathKey(rawPath)) continue;
            const same = sameFirmware(previous.get(key), file);
            const listing = /\.(?:map|m51|m251)$/i.test(file.path);
            const attributable = confirmed && !!beforeArtifacts && (!unchanged || same) &&
                !(listing && same && !unchanged && !sameFirmware(before, currentRaw));
            firmwareHistory.recordBuild(owner, previous.get(key), file, attributable);
            if (attributable && firmwareHistory.provenance(owner, file) === 'recent') {
                add(file);
                if (listing && !same) linkedListings.set(key, file);
            }
            if (unchangedRaw && same && /\.map$/i.test(file.path)) unchangedListings.push(file);
        }
        // The mirror may still need to repair a known copy. The report requires a new listing
        // from this link, or an explicit no-op with an unchanged, unshared listing.
        const reportListings = unchangedRaw
            ? await existingReportListings(project, target, unchangedListings, unchangedRaw, owner)
            : linkedListings;

        // This only reuses publication work after uVision has checked the project.
        const cached = confirmed && beforeArtifacts && artifactsAfterBuild && buildPublications.get(target);
        if (cached && cached.owner === owner && cached.mirror === mirror && cached.sources.length === files.length &&
            files.every((file, index) => sameFirmware(file, cached.sources[index])) &&
            (!mirror || isOutputMirrorDirectory(project, target, mirror)) &&
            (await Promise.all(cached.copies.map(async file => sameFirmware(file, await readPublishedCopy(file.path))))).every(Boolean)) {
            const elf = cached.images.elf;
            if ((!elf || firmwareHistory.provenance(owner, elf) === 'recent') &&
                (!raw || !mirrorPath || elf?.path !== mirrorPath ||
                    sameFirmware(elf, await readMirroredElf(project, target, raw)))) {
                views.refreshOutput();
                return { ...cached.images, reportListings };
            }
        }

        buildPublications.delete(target);
        const [oldElf, oldMirror] = await Promise.all([readFirmware(elfPath), readFirmware(mirrorPath)]);
        let editorElf = raw && /\.elf$/i.test(raw.path) ? raw : undefined;
        const mirrored: MirrorResult | undefined = files.length
            ? await mirrorArtifacts(project, target, files.map(file => file.path), raw)
                .catch(error => { logError(error); return undefined; })
            : undefined;
        if (files.length) {
            if (raw && mirrorPath && mirrored?.copied.includes(mirrorPath)) {
                editorElf = await readMirroredElf(project, target, raw);
            }
            if (mirrored?.warnings?.length) {
                for (const warning of mirrored.warnings) output.appendLine(warning);
            }
            if (mirrored?.failures.length) {
                logError(new Error(`Could not mirror ${mirrored.failures.length} artifact(s) to ${mirrored.directory}: ${mirrored.failures.join('; ')}`));
                void vscode.window.showWarningMessage(t('mirrorFailed', String(mirrored.failures.length)), t('output'))
                    .then(choice => { if (choice === t('output')) output.show(true); });
            }
            views.refreshOutput();
        }
        // A successful no-op did not replace the mirror. Validate its bytes on read as usual,
        // and retain its existing provenance instead of recording a failed publication.
        if (mirrorPath && (!unchangedRaw || editorElf)) {
            firmwareHistory.recordBuild(owner, oldMirror, editorElf ?? await readFirmware(mirrorPath), !!editorElf);
        }

        // Keep the private report artifact independent of the project-owned Flash image.
        let reportElf: FirmwareFile | undefined;
        if (elfPath) {
            if (raw) {
                const published = await ensureElfArtifact(project, target, storage.fsPath, raw)
                    .catch(error => { logError(error); return undefined; });
                const generated = await readFirmware(published);
                if (generated) {
                    const [compilerDigest, elfDigest] = await Promise.all([fingerprintFirmware(raw), fingerprintFirmware(generated)]);
                    if (compilerDigest && compilerDigest === elfDigest) reportElf = generated;
                }
            }
            firmwareHistory.recordBuild(owner, oldElf, reportElf ?? await readFirmware(elfPath), !!reportElf);
            if (reportElf) paths.add(keilPathKey(reportElf.path));
        }
        const hexPath = legacyTargetHex(project, target);
        const images = { raw, elf: editorElf, paths,
            hex: hexPath ? files.find(file => keilPathKey(file.path) === keilPathKey(hexPath)) : undefined };
        // A skipped alias can move the original file while leaving the mirror empty.
        if (confirmed && beforeArtifacts && artifactsAfterBuild && files.length && !mirrored?.skippedAlias &&
            (!mirror || (mirrored?.directory === mirror && !mirrored.failures.length && (!raw || !mirrorPath || editorElf))) &&
            (!raw || !elfPath || reportElf)) {
            const copies = mirrored ? await Promise.all(mirrored.copied.map(path =>
                path === editorElf?.path ? editorElf : verifyMirrorCopy(path, mirrored.directory, files))) : [];
            if (copies.every((copy): copy is FirmwareFile => !!copy)) {
                if (reportElf) copies.push(reportElf);
                buildPublications.set(target, { owner, mirror, sources: files, copies, images });
            }
        }
        return { ...images, reportListings };
    }

    function assertRunSelection(selected: ProjectSnapshot, target: KeilTarget) {
        if (disposed || selected !== snapshot || target !== current()?.target) throw new ProjectConflict();
    }

    async function run(action: Action, initial: ProjectSnapshot, initialTarget: KeilTarget, task?: TaskExecution,
        signal = task?.signal, options: RunOptions = {}): Promise<boolean> {
        let selected = initial;
        let target = initialTarget;
        const { editor, verifiedImage, onLinked, onNativeBuild } = options;
        const strict = options.strict || !!editor || !!verifiedImage || !!onLinked;
        const guard = (entry: ProjectSnapshot) => {
            if (strict) assertRunSelection(entry, target);
            if (editor && editorFirmwarePath({ project: entry.project, target }) !== editor.image.path) throw new ProjectConflict();
        };
        const checkRun = async (entry: ProjectSnapshot) => {
            guard(entry);
            await preflight(entry, action);
            guard(entry);
        };
        if (isDebug(action) && !isCortexTarget(target)) throw new UserError('cortexOnly');
        if (!strict) {
            selected = await refreshSelection(selected, target.name);
            target = selected.project.targets.find(entry => entry.name === target.name) ?? target;
        }
        guard(selected);
        const profile = editor?.profile ?? flashProfile({ project: selected.project, target });
        const pyocd = action === 'flash' && profile.backend === 'pyocd';
        const externalFlash = action === 'flash' && profile.backend !== 'uv4';
        if (!vscode.workspace.isTrusted) throw new UserError('trustRequired');
        if (!isDebug(action) && !windows && !externalFlash) throw new UserError('windowsOnly');
        const project = selected.project;
        const clock = performance.now();
        const attempt: BuildAttempt | undefined = action === 'build' || action === 'rebuild'
            ? { projectPath: project.path, target: target.name, action, scope: 'target', started: Date.now(), status: { kind: 'running', action } }
            : undefined;
        if (attempt) {
            buildAttempt = attempt;
            clearBuildReport();
        }
        let status: Status = { kind: 'ready' };
        const flashResult: FlashResult | undefined = action === 'flash' ? {
            status, log: editor || target.product !== 'ARM' ? new BoundedText(16384, 1024) : undefined
        } : undefined;
        if (flashResult) (editor?.session ?? commandFlash).result = flashResult;
        const setStatus = (kind: Status['kind']) => {
            status = { kind, action };
            if (attempt) attempt.status = status;
            if (flashResult) flashResult.status = status;
            else if (isDebug(action)) debugStatus = status;
            else buildStatus = status;
        };
        const setFlashDetail = (detail?: string) => {
            if (flashResult) flashResult.detail = detail;
        };
        setStatus(action === 'flash' ? 'preparing' : 'running');
        update();
        const write = (line: string) => {
            output.appendLine(line);
            task?.write(line);
            flashResult?.log?.append(`${line}\n`);
        };
        const building = !!attempt;
        const legacyFlash = action === 'flash' && target.product !== 'ARM';
        const imagePath = legacyFlash ? legacyTargetHex(project, target)
            : editor?.image.path ?? targetFirmware(project, target, profile.backend);
        const editorManual = editor?.session.manualPath;
        const compilerImagePath = target.executable ?? targetFirmware(project, target);
        let settled = selected;
        let parsed: BuildReport | undefined;
        let before: FirmwareFile | undefined;
        let beforeArtifacts: FirmwareFile[] | undefined;
        let confirmedBuild = false;
        let unchangedBuild = false;
        let nativeBuild: NativeBuildObservation | undefined;
        let cleaning = false;
        let cleaned = false;
        let programming = false;
        let nativeImage: { file: FirmwareFile; digest: string } | undefined;
        let legacyProgram: { file: FirmwareFile; digest: string } | undefined;
        const cancelling = () => { setStatus('cancelling'); update(); };
        signal?.addEventListener('abort', cancelling, { once: true });
        try {
            if (!isDebug(action)) {
                // A verified image continues the build's log without opening the panel twice.
                if (building || (action === 'flash' && !verifiedImage)) revealBuildOutput(output, task, 'running');
                write(`\n[${new Date().toLocaleTimeString(language)}] ${statusText(status)} · ${project.name} / ${target.name}`);
            }
            await checkRun(selected);
            signal?.throwIfAborted();
            if (editor && !sameFirmware(editor.image, await readEditorFlashFirmware(selected, target))) {
                throw new UserError('flashImageChanged');
            }
            if (action === 'debug' || action === 'attach' || action === 'debugQuick') {
                if (!isCortexTarget(target)) {
                    const open = await vscode.window.showWarningMessage(t('debugUvisionOnly'), t('openKeil'));
                    if (open === t('openKeil')) {
                        const executable = await findKeil();
                        if (executable) await openUv4(executable, selected.project.path, target.name);
                    }
                    setStatus('cancelled');
                    return false;
                }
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
                    await run('build', selected, target, task, signal);
                    return false;
                }
                setStatus(result);
                return result === 'started';
            }
            let executable: string | undefined;
            let legacyDriver: string | undefined;
            let unverifiedLegacyProgram: FirmwareFile | undefined;
            if (action === 'flash') {
                if (!externalFlash && target.externalFlash) throw new UserError('flashExternalTool');
                if (externalFlash && !isPyOcdImage(imagePath)) throw new UserError('flashUnsupportedImage');
                if (!imagePath) throw new UserError(legacyFlash ? 'flashLegacyHexRequired' : 'flashExecutableRequired');
                const image = await readFirmware(imagePath);
                if (!image) throw new UserError(legacyFlash ? 'flashLegacyHexMissing'
                    : editorManual ? 'flashManualFirmwareMissing' : 'flashBuildFirst');
                if (verifiedImage && !sameFirmware(verifiedImage, image)) throw new UserError('flashImageChanged');
                if (editor) {
                    if (!sameFirmware(editor.image, image)) throw new UserError('flashImageChanged');
                    await validateEditorFirmware(image.path, signal);
                }
                const provenance = editorManual ? 'unknown' : editor && editorFirmware?.retained
                    ? 'old' : firmwareHistory.provenance(firmwareOwner(selected, target), image);
                if (verifiedImage && provenance !== 'recent') {
                    throw new UserError('flashBuildImageUnverified');
                }
                const digest = await fingerprintFirmware(image);
                if (!digest) throw new UserError('flashNoFirmware');
                if (!externalFlash && !(executable = await findKeil())) {
                    setStatus('cancelled');
                    return false;
                }
                if (legacyFlash && executable) {
                    const installation = await readKeilInstallation(executable);
                    const reason = legacyDownloaderReason(target, installation);
                    if (reason) throw new FlashGuidance(reason);
                    legacyDriver = legacyFlashDriverPath(installation, target);
                    if (!legacyDriver) throw new FlashGuidance(t('flashLegacyDriverMissing', target.legacyFlashDriver));
                    // µVision -f loads the executable named by the project, which is
                    // normally distinct from the optional HEX exported by the linker.
                    const file = await readFirmware(targetFirmware(project, target));
                    if (!file) throw new UserError('flashLegacyProgramMissing');
                    if ([image, file].some(artifact => firmwareHistory.provenance(firmwareOwner(selected, target), artifact) !== 'recent')) {
                        if (verifiedImage) throw new UserError('flashBuildImageUnverified');
                        unverifiedLegacyProgram = file;
                    }
                    if (!sameFirmware(file, image)) {
                        const digest = await fingerprintFirmware(file);
                        if (!digest) throw new UserError('flashLegacyProgramMissing');
                        legacyProgram = { file, digest };
                    }
                }
                const prepared = pyocd ? await preparePyOcdFlash(profile, { path: image.path, digest }, context.extensionUri.fsPath, t,
                    probes => {
                        const key = flashKey(project.path, target);
                        if (editor) {
                            const jlink = editorInventory?.key === key ? editorInventory.probes?.filter(probe => probe.backend === 'jlink') : undefined;
                            editorInventory = probes
                                ? { key, probes: [...probes.map(probe => ({ ...probe, backend: 'pyocd' as const })), ...jlink ?? []] }
                                : jlink?.length ? { key, probes: jlink, error: t('flashProbeScanFailed') } : undefined;
                        } else inventory = probes ? { key, probes } : undefined;
                        flashPanel?.update();
                    }, signal) : externalFlash ? await prepareNativeFlash(profile,
                        { path: image.path, digest }, dirname(project.path), t, signal) : undefined;
                signal?.throwIfAborted();
                const connection = prepared?.connection ?? `${t('flashNative')} · ${t('flashNativeProbe')}`;
                setStatus('running');
                update();
                write(statusText(status));
                write(connection);
                write(image.path);
                if (provenance !== 'recent') write(t(provenanceText[provenance]));
                if (prepared) {
                    await checkRun(selected);
                    if (editor && !editorManual &&
                        !sameFirmware(editor.image, await readEditorFlashFirmware(selected, target))) {
                        throw new UserError('flashImageChanged');
                    }
                    signal?.throwIfAborted();
                    programming = true;
                    let flashUiTimer: ReturnType<typeof setTimeout> | undefined;
                    const scheduleFlashUi = () => {
                        if (flashUiTimer || disposed) return;
                        flashUiTimer = setTimeout(() => {
                            flashUiTimer = undefined;
                            flashPanel?.update();
                        }, 100);
                    };
                    const result = await prepared.run(line => {
                        write(line);
                        setFlashDetail(line.trim().slice(0, 360));
                        scheduleFlashUi();
                    }).finally(() => {
                        if (flashUiTimer) {
                            clearTimeout(flashUiTimer);
                            flashUiTimer = undefined;
                        }
                        flashPanel?.update();
                    });
                    if (signal?.aborted) {
                        setStatus('cancelled');
                        setFlashDetail(t('flashInterrupted'));
                        write(t('flashInterrupted'));
                        return false;
                    }
                    write(t('exitCode', String(result.code)));
                    if (pyocd && result.code === probeChangedExitCode) {
                        if (editor) await scanEditorProbes(flashKey(project.path, target));
                        else await scanProbes(project.path, target);
                    }
                    const succeeded = result.code === 0 &&
                        (profile.backend !== 'openocd' || openOcdFlashCompleted(result.stdout));
                    setStatus(succeeded ? 'success' : 'failed');
                    if (succeeded) {
                        // pyOCD's loader skips load segments outside flash; keep that visible in the result
                        // instead of leaving it buried in the log.
                        const skipped = profile.backend === 'pyocd' &&
                            /Skipping \d+ bytes .*? outside flash/i.test(`${result.stdout}\n${result.stderr}`);
                        setFlashDetail(skipped ? t('flashSkippedNonFlash') : undefined);
                    }
                    else if (profile.backend === 'openocd') {
                        const detail = result.code === 0 ? t('openOcdFlashUnconfirmed')
                            : t(openOcdFailureText[classifyOpenOcdFlashFailure(result.stdout, result.stderr) ?? 'program']);
                        setFlashDetail(detail);
                        write(detail);
                    } else if (profile.backend === 'pyocd' || profile.backend === 'jlink') {
                        const { key, evidence } = diagnoseFlashFailure(profile.backend, result);
                        const summary = t(key, String(result.code));
                        setFlashDetail(evidence ? `${summary}\n${evidence.slice(0, 240)}` : summary);
                        write(summary);
                    }
                    return succeeded;
                }
                nativeImage = { file: image, digest };
            } else if (action === 'clean') {
                if (!await confirmOperation(t('cleanConfirm'), t(action), t('cancelOperation'), undefined, undefined, undefined, signal)) {
                    setStatus('cancelled');
                    return false;
                }
            } else if (!await saveSources(selected, target)) {
                setStatus('cancelled');
                return false;
            }
            executable ??= await findKeil();
            if (!executable) throw new UserError('keilNotDetected');
            await checkRun(selected);
            signal?.throwIfAborted();
            settled = await disableBuildSound(selected, () => {
                signal?.throwIfAborted();
                guard(selected);
                checkDirty(selected);
            });
            if (settled !== selected) {
                setSnapshot(settled, target.name, true, selected);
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
                if (legacyProgram && await fingerprintFirmware(legacyProgram.file) !== legacyProgram.digest) {
                    throw new UserError('flashImageChanged');
                }
                if (legacyDriver && !(await fs.promises.stat(legacyDriver).catch(() => undefined))?.isFile()) {
                    throw new FlashGuidance(t('flashLegacyDriverMissing', target.legacyFlashDriver));
                }
                if (nativeImage && unverifiedLegacyProgram && legacyOutputShared(project, target, nativeImage.file,
                    unverifiedLegacyProgram, await readOutputPeers(project))) {
                    throw new UserError('flashLegacySharedOutput');
                }
                await checkRun(settled);
                if (nativeImage && !sameFirmware(nativeImage.file, await readFirmware(nativeImage.file.path))) {
                    throw new UserError('flashImageChanged');
                }
                if (legacyProgram && !sameFirmware(legacyProgram.file, await readFirmware(legacyProgram.file.path))) {
                    throw new UserError('flashImageChanged');
                }
                if (building || cleaning) {
                    before = await readFirmware(compilerImagePath);
                    beforeArtifacts = await readBuildArtifacts(project, target).catch(error => { logError(error); return undefined; });
                    await checkRun(settled);
                }
                signal?.throwIfAborted();
                programming = action === 'flash';
            }, text => {
                streamed = true;
                trailingNewline = text.endsWith('\n');
                output.append(text);
                flashResult?.log?.append(text);
                if (task?.writeChunk) task.writeChunk(text);
                else task?.write(text);
            });
            if (attempt) attempt.exit = result.code === null ? result.signal ?? undefined : String(result.code);
            if (streamed && !trailingNewline) write('');
            if (result.outputTruncated) write(t('buildLogTruncated'));
            if (result.cancelled || (!building && signal?.aborted)) {
                setStatus('cancelled');
                if (programming) {
                    setFlashDetail(t('flashInterrupted'));
                    write(t('flashInterrupted'));
                }
                return false;
            }
            if (!streamed) write(result.output.trimEnd() || t('noLog'));
            write(t('exitCode', String(result.code ?? result.signal ?? '-')));
            parsed = building ? parseBuildLog(dirname(project.path), result.output) : undefined;
            if (parsed) {
                report = parsed;
                rawBuildLog = result.output;
                revision++;
                publishBuildReport(diagnostics, parsed);
            } else if (action === 'clean' && uv4Succeeded(action, result)) {
                cleaned = true;
                revision++;
                resetReport();
            }
            const hasCompleteTotals = !!parsed?.hasTotals && !result.outputTruncated;
            const incomplete = !!onLinked && !hasCompleteTotals;
            if (incomplete) write(t('flashBuildUnconfirmed'));
            const failed = incomplete || !uv4Succeeded(action, result) || !!parsed?.errors;
            confirmedBuild = building && !failed && hasCompleteTotals;
            unchangedBuild = confirmedBuild && result.code === 0 && action === 'build' && target.product === 'ARM' &&
                !!compilerImagePath && isUnchangedNativeBuild(result.output, dirname(project.path), target.name, compilerImagePath);
            if (onNativeBuild && confirmedBuild && !signal?.aborted &&
                target.product === 'ARM' && !target.compilerFolder && parsed?.compiler?.path) {
                const units = nativeCompilationSignature(result.output, target.name);
                if (units) nativeBuild = { entry: settled, target, executable, units,
                    compiler: { version: parsed.compiler.version, path: parsed.compiler.path } };
            }
            setStatus(failed ? 'failed' : result.code === 1 || parsed?.warnings ? 'warnings' : 'success');
            if (action === 'clean' && failed && !task) output.show(true);
            return !failed;
        } catch (error) {
            if (signal?.aborted) {
                setStatus('cancelled');
                if (programming) {
                    const detail = t('flashInterrupted');
                    setFlashDetail(detail);
                    write(detail);
                }
                return false;
            }
            setStatus('failed');
            if (error instanceof PyOcdExecutionError || error instanceof NativeFlashExecutionError) {
                setFlashDetail(programming ? t('flashInterrupted') : error.message);
                write(error.message);
                if (programming) write(t('flashInterrupted'));
                return false;
            }
            if (error instanceof ProjectConflict || error instanceof UserError || error instanceof FlashGuidance) {
                if (action === 'flash') {
                    const detail = error instanceof UserError ? t(error.key)
                        : error instanceof FlashGuidance ? error.message : t('projectChanged');
                    setFlashDetail(detail);
                    write(detail);
                }
                throw error;
            }
            write(String(error));
            void vscode.window.showErrorMessage(t('failed', t(action === 'debugQuick' ? 'debug' : action)));
            return false;
        } finally {
            signal?.removeEventListener('abort', cancelling);
            if (attempt || action === 'flash') revealBuildOutput(output, task, status.kind);
            if (attempt) {
                attempt.elapsed = performance.now() - clock;
                const after = await readFirmware(compilerImagePath);
                const confirmed = confirmedBuild && !signal?.aborted;
                const published = await publishBuildArtifacts(settled, target, { before, after, confirmed, beforeArtifacts, unchanged: unchangedBuild })
                    .catch(error => { logError(error); return undefined; });
                if (confirmed && published) {
                    attempt.capturedMemory = await captureBuildMemory(project, target, published, unchangedBuild)
                        .catch(error => { logError(error); return undefined; });
                    onLinked?.(settled, published);
                }
                attempt.confirmed = confirmed && !signal?.aborted;
                attempt.unchanged = unchangedBuild;
                recordBuildHistory(attempt, parsed);
            } else if (cleaning) {
                const owner = firmwareOwner(settled, target);
                for (const file of beforeArtifacts ?? []) firmwareHistory.recordBuild(owner, file, undefined, false);
                firmwareHistory.recordBuild(owner, before, await readFirmware(compilerImagePath), false);
                const generated = generatedElfPath(project, target, storage.fsPath);
                if (generated) {
                    firmwareHistory.recordBuild(owner, await readFirmware(generated), undefined, false);
                    if (cleaned) await rm(generated, { force: true }).catch(logError);
                }
                const mirror = await readFirmware(mirroredElfPath(project, target));
                firmwareHistory.recordBuild(owner, mirror, undefined, false);
            }
            if (isDebug(action)) preLaunch = false;
            else {
                if (flashResult && programming) {
                    flashResult.image = editor?.image ?? nativeImage?.file;
                    if (legacyFlash) flashResult.program = legacyProgram?.file ?? nativeImage?.file;
                }
                await updateArtifacts();
                write(statusText(status));
            }
            if (nativeBuild && !signal?.aborted) onNativeBuild?.(nativeBuild);
        }
    }

    function observeNativeBuild(completed?: NativeBuildObservation) {
        const previous = lastNativeBuild;
        lastNativeBuild = undefined;
        const entry = snapshot;
        // The final refresh may pick up an options-file rewrite by UV4. Use it only
        // if the project bytes and selected target are still the ones that were built.
        if (!completed || entry?.project !== completed.entry.project || current()?.target !== completed.target) return;
        lastNativeBuild = completed;
        if (previous?.entry.project !== completed.entry.project || previous.target !== completed.target ||
            keilPathKey(previous.executable) !== keilPathKey(completed.executable) ||
            previous.compiler.version !== completed.compiler.version ||
            keilPathKey(previous.compiler.path) !== keilPathKey(completed.compiler.path) ||
            previous.units !== completed.units) return;
        void offerIncrementalCompiler(entry, completed, revision).catch(logError);
    }

    async function offerIncrementalCompiler(entry: ProjectSnapshot, { target, executable, compiler }: NativeBuildObservation,
        seen: number) {
        const key = flashKey(entry.project.path, target);
        const directory = installation.configuredDirectory();
        const matchesInstallation = (path?: string) => !!path && keilPathKey(path) === keilPathKey(executable);
        const sameSelection = () => !disposed && !broken && snapshot === entry && current()?.target === target
            && revision === seen && matchesInstallation(uv4) && installation.configuredDirectory() === directory;
        const canOffer = () => !offeredCompilerHints.has(key) && vscode.workspace.isTrusted && !projectBusy() && sameSelection();
        if (!canOffer()) return;
        const xml = decodeKeilXml(entry.projectBytes).text;
        const observedCompiler = async () => incrementalBuildCompiler(await readKeilInstallation(executable), xml, target, compiler);
        const candidate = await observedCompiler();
        if (!candidate || !canOffer()) return;
        try {
            checkDirty(entry);
        } catch {
            return;
        }
        offeredCompilerHints.add(key);
        const keep = t('incrementalCompilerKeep');
        const label = `${target.name} (${candidate.version})`;
        if (await vscode.window.showInformationMessage(t('incrementalCompilerHint', label), keep) !== keep) return;

        try {
            await settleProjectRefresh();
            const checkSelection = () => {
                if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                if (!sameSelection()) throw new ProjectConflict();
                checkDirty(entry);
            };
            checkSelection();
            if (projectBusy()) throw new UserError('settingsBusy');
            busy = true;
            update();
            try {
                const located = await installation.locate(directory);
                const currentCompiler = matchesInstallation(located) ? await observedCompiler() : undefined;
                if (!currentCompiler || keilPathKey(currentCompiler.executable) !== keilPathKey(candidate.executable) ||
                    currentCompiler.version !== candidate.version) throw new ProjectConflict();
                await preflight(entry, 'selectCompiler');
                checkSelection();
                const updated = await editProject(entry, target.name, { kind: 'selectCompiler', compiler: currentCompiler }, checkSelection);
                setSnapshot(updated, target.name, true);
                await cppSync;
                requestRefresh();
                void vscode.window.showInformationMessage(t('compilerChanged', `${candidate.toolchain} - ${candidate.version}`));
            } finally {
                busy = false;
                resumeBackgroundWork();
                update();
            }
        } catch (error) {
            if (disposed) return;
            if (error instanceof ProjectConflict) {
                requestRefresh();
                void vscode.window.showWarningMessage(conflictMessage(error, 'projectChanged'));
            } else if (error instanceof UserError) {
                void vscode.window.showWarningMessage(t(error.key));
            } else {
                logError(error);
                void vscode.window.showErrorMessage(t('editFailed'));
            }
        }
    }

    async function buildAndProgram(entry: ProjectSnapshot, target: KeilTarget, task: TaskExecution | undefined,
        signal: AbortSignal, editor?: Omit<EditorFlashOperation, 'image'>): Promise<boolean> {
        const session = editor?.session ?? commandFlash;
        session.result = undefined;
        if (target.product !== 'ARM') {
            if (!legacyTargetHex(entry.project, target)) throw new UserError('flashLegacyHexRequired');
            const executable = await findKeil();
            if (!executable) return false;
            const reason = legacyDownloaderReason(target, await readKeilInstallation(executable));
            if (reason) throw new FlashGuidance(reason);
        }
        lastNativeBuild = undefined;
        let linked: { snapshot: ProjectSnapshot; images: PublishedFirmware } | undefined;
        const built = await run('build', entry, target, task, signal, {
            onLinked: (settled, images) => { linked = { snapshot: settled, images }; }
        });
        if (!built || signal.aborted) return false;
        // The compiler has finished. A delayed Stop from its status button must not interrupt a download.
        if (activeOperation?.controller.signal === signal) {
            activeOperation.action = 'flash';
            revision++;
            update();
        }
        try {
            if (!linked) throw new UserError('flashBuildImageUnverified');
            const next = await readBuildSelection(linked.snapshot, target);
            assertRunSelection(linked.snapshot, target);
            if (next !== linked.snapshot) {
                setSnapshot(next, target.name, true);
                await rememberSelection();
            }
            if (signal.aborted) return false;
            const image = target.product !== 'ARM' ? linked.images.hex : editor ? linked.images.elf : linked.images.raw;
            if (!image) throw new UserError('flashBuildImageUnverified');
            return run('flash', next, target, task, signal, {
                verifiedImage: image, editor: editor && { ...editor, image }
            });
        } catch (error) {
            const detail = error instanceof UserError ? t(error.key)
                : error instanceof ProjectConflict ? t('projectChanged') : t('flashBuildImageUnverified');
            session.result = { status: { kind: 'failed', action: 'flash' }, detail };
            output.appendLine(detail);
            revealBuildOutput(output, task, 'failed');
            throw error;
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
                if (busy || chipDetectionReserved) return 'busy';
                requestRefresh();
                await settleProjectRefresh();
                if (busy || chipDetectionReserved) return 'busy';
                if (!snapshot || broken || disposed || name !== targetName || keilPathKey(snapshot.project.path) !== projectKey) return 'unavailable';
                const refreshed = snapshot.project.targets.find(entry => entry.name === name);
                if (!refreshed) return 'unavailable';
                loaded = snapshot;
                target = refreshed;
                return 'loaded';
            },
            async save(edit) {
                await settleProjectRefresh();
                if (busy || chipDetectionReserved || disposed) throw new TargetSettingsBusy(t('settingsBusy'));
                if (!vscode.workspace.isTrusted) throw new Error(t('editTrust'));
                if (broken || loaded !== snapshot || name !== targetName) throw new TargetSettingsConflict(t('settingsChanged'));
                busy = true;
                update();
                try {
                    await preflight(loaded, 'edit');
                    loaded = await editProject(loaded, name, edit, () => checkDirty(loaded));
                    target = loaded.project.targets.find(entry => entry.name === name)!;
                    setSnapshot(loaded);
                    // The native edit is on disk; let IntelliSense refresh independently.
                    requestRefresh();
                } catch (error) {
                    logError(error);
                    if (error instanceof ProjectConflict) {
                        requestRefresh();
                        throw new TargetSettingsConflict(conflictMessage(error, 'settingsChanged'));
                    }
                    if (error instanceof UserError) throw new Error(t(error.key), { cause: error });
                    throw error;
                } finally {
                    busy = false;
                    update();
                    resumeBackgroundWork();
                }
            }
        }, section);
    }

    async function openTargetSettings(section?: SettingsSection): Promise<boolean> {
        const entry = snapshot;
        if (!entry || disposed) return false;
        if (!vscode.workspace.isTrusted) {
            void vscode.window.showWarningMessage(t('editTrust'));
            return false;
        }
        // Use the last good snapshot during a build. When idle, read through the
        // refresh queue so an external Keil save is visible before its watcher fires.
        if (!busy && !chipDetectionReserved) {
            requestRefresh();
            await settleProjectRefresh();
        }
        const latest = snapshot;
        const active = current();
        if (disposed || !latest || !active || !vscode.workspace.isTrusted ||
            keilPathKey(latest.project.path) !== keilPathKey(entry.project.path)) return false;
        if (!broken) {
            editTarget(latest, active.target, section);
            return true;
        }
        void vscode.window.showErrorMessage(t('projectUnavailable'));
        return false;
    }

    const workspaceFolderKey = (folder: vscode.Uri) => folder.scheme === 'file' ? keilPathKey(folder.fsPath) : folder.toString();

    const lifecycle = createLifecycleHandlers({
        showOutput: () => output.show(true),
        showBuildFlash: () => flashPanel.show(),
        refreshOutput: () => views.refreshOutput(),
        stopOperation: (fromView, seen) => {
            if (disposed || !activeOperation || activeOperation.handedOff || activeOperation.controller.signal.aborted ||
                (fromView && seen !== revision)) return false;
            activeOperation.controller.abort();
            update();
            return true;
        },
    });
    const flashEnv = createEnvironmentHandlers({
        t,
        extensionRoot: context.extensionUri.fsPath,
        flashProfile: () => flashProfile(),
        selectedTarget: () => {
            const selected = current();
            return selected ? { projectPath: selected.project.path, device: selected.target.device } : undefined;
        },
        tryBeginChipDetection: () => {
            return broken ? undefined : reserveProbe();
        },
        patchChipState: state => {
            if (state.detecting !== undefined) chipDetecting = state.detecting;
            if ('detection' in state) chipDetection = state.detection;
            if ('error' in state) chipDetectError = state.error;
            update();
        },
        logError,
        autoDetectFlashTools,
    });

    const navigationRouter = new CommandRouter(createNavigationHandlers({ current, sourceRef, t }));
    const installationRouter = new CommandRouter(createInstallationHandlers({
        configure: async (fromView, seen) => {
            if (fromView && seen !== revision) throw new ProjectConflict();
            await installation.configure();
        },
        detect: async () => {
            if (!windows) throw new UserError('windowsOnly');
            if (!await installation.refresh()) throw new UserError('keilMissing');
        },
        openSettings: () => installation.openSettings(),
    }));
    const commandRouter = new CommandRouter(lifecycle, flashEnv);

    async function receiveDetectionAction({ action, revision: seen, value }: BuildFlashMessage): Promise<boolean> {
        if (disposed || seen !== revision) return false;
        if (action === 'probeToolSettings') {
            await vscode.commands.executeCommand('workbench.action.openSettings', 'keilUtility.openocdPath');
            return true;
        }
        if (probeReservationBlock()) return false;
        if (action === 'setDetectionProbe' || action === 'configureDetectionProbe') {
            if (action === 'setDetectionProbe') {
                const probe = typeof value === 'string' ? matchingProbe(detectionProbes(), value) : undefined;
                if (!probe) return false;
                detectionProbe = { id: probe.id, adapter: probe.adapter };
            } else {
                const currentProbe = detectionProbe;
                const choice = await vscode.window.showQuickPick([...detectionAdapters], {
                    title: t('flashAdapter'), ignoreFocusOut: true
                });
                if (!choice || disposed || seen !== revision || probeReservationBlock()) return false;
                const serial = (await vscode.window.showInputBox({
                    title: t('flashSerial'), value: currentProbe?.adapter === choice.adapter ? currentProbe.id : undefined,
                    ignoreFocusOut: true,
                    validateInput: input => isNativeProbeSerial(input.trim(), choice.adapter) ? undefined : t('flashInvalidSerial')
                }))?.trim();
                if (!isNativeProbeSerial(serial, choice.adapter) || disposed || seen !== revision || probeReservationBlock()) return false;
                detectionProbe = { id: serial, adapter: choice.adapter, manual: true };
            }
            detectionResult = undefined;
            detectionError = undefined;
            revision++;
            update();
            return true;
        }
        if (action !== 'scanDetectionProbes' && action !== 'detectAnyChip') return false;
        const reading = action === 'detectAnyChip';
        const probe = detectionProbe;
        if (reading && (!probe || !detectorView().canDetect)) return false;
        const release = reserveProbe();
        if (!release) return false;
        detectionResult = undefined;
        detectionError = undefined;
        try {
            if (!reading) {
                const scan = { scanning: true };
                detectionInventory = scan;
                update();
                try {
                    detectionController = new AbortController();
                    const probes = await scanFlashProbes(context.extensionUri.fsPath, t, detectionController.signal);
                    if (detectionInventory !== scan || disposed) return false;
                    detectionInventory = { probes: probes.map(probe => ({ ...probe, backend: 'pyocd' })) };
                    return true;
                } catch (error) {
                    if (detectionInventory !== scan || disposed) return false;
                    logError(error instanceof FlashGuidance && error.cause ? error.cause : error);
                    detectionInventory = { error: error instanceof FlashGuidance ? error.message : t('flashProbeScanFailed') };
                    return false;
                }
            }
            if (!probe) return false;
            detectionController = new AbortController();
            const { signal } = detectionController;
            update();
            try {
                const { attempts, ...found } = await detectChip({
                    backend: 'openocd', profile: { backend: 'openocd', adapter: probe.adapter, probe: probe.id, transport: 'swd' },
                    cwd: context.extensionUri.fsPath,
                    configuredPath: stringSetting(vscode.workspace.getConfiguration('keilUtility'), 'openocdPath'), signal
                });
                signal.throwIfAborted();
                if (found.dpId || found.cpuid) {
                    detectionResult = found;
                    return true;
                }
                output.appendLine(`[${t('chipDetect')}] ${attempts.join('\n').slice(0, 1600)}`);
                detectionError = t('probeNoChipLink');
                return false;
            } catch (error) {
                if (disposed) return false;
                if (signal.aborted) detectionError = t('probeInUse');
                else {
                    const message = error instanceof Error ? error.message : String(error);
                    output.appendLine(`[${t('chipDetect')}] ${message.slice(0, 1600)}`);
                    detectionError = t(error instanceof NativeFlashError && error.issue === 'executable'
                        ? 'probeOpenOcdMissing' : 'probeNoChipLink');
                }
                return false;
            }
        } finally {
            detectionController = undefined;
            release();
        }
    }

    async function receiveFlashEditor(message: BuildFlashMessage, fromShortcut = false): Promise<boolean | undefined> {
        const { action, revision: seen, value } = message;
        if (action === 'import') {
            if (disposed || seen !== revision || current() || projectBusy()) return false;
            return receive({ action, revision: seen, sourceContext: 'flash' });
        }
        if (action === 'scanDetectionProbes' || action === 'setDetectionProbe' || action === 'configureDetectionProbe'
            || action === 'detectAnyChip' || action === 'probeToolSettings') return receiveDetectionAction(message);
        if (action === 'installFlashTool') {
            await settleProjectRefresh();
            const install = buildFlashState(true).flash.toolInstall;
            if (disposed || seen !== revision || !install || install.installing) return false;
            return installFlashBackend(install.backend);
        }
        if (action === 'flashToolSettings') {
            if (disposed || seen !== revision) return false;
            const { backend } = editorFlashProfile();
            if (backend === 'uv4') return false;
            const setting = backend === 'pyocd' ? 'pyocdPython' : backend === 'jlink' ? 'jlinkPath' : 'openocdPath';
            await vscode.commands.executeCommand('workbench.action.openSettings', `keilUtility.${setting}`);
            return true;
        }
        if (action === 'openArtifact') {
            await settleProjectRefresh();
            const selected = current();
            const hex = selected && legacyTargetHex(selected.project, selected.target);
            if (disposed || broken || seen !== revision || !hex || value !== hex || firmware?.path !== hex) return false;
            try {
                await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(hex));
                return true;
            } catch {
                void vscode.window.showErrorMessage(t('sourceFailed', basename(hex)));
                return false;
            }
        }
        if (['project', 'target', 'build', 'rebuild', 'clean', 'stop', 'openOutputFolder',
            'refreshArtifacts', 'output', 'problems', 'debuggerDetails', 'openKeil', 'configureInstallation'].includes(action)) {
            return receive(message);
        }
        if (!['browseFirmware', 'useTargetFirmware', 'setFlashBackend', 'setFlashProbe', 'scanProbes', 'configureFlash',
            'flash', 'buildAndProgram', 'configureEditorDebug'].includes(action)) return false;
        await settleProjectRefresh();
        if (action === 'flash' || action === 'buildAndProgram') {
            await settleArtifactRefresh();
        }
        let entry = snapshot;
        let selected = current();
        const configuringDebug = action === 'configureEditorDebug';
        let block = operationBlock();
        const reject = (reason: string) => {
            if (fromShortcut && !disposed) void vscode.window.showWarningMessage(reason);
            return false;
        };
        if (disposed) return false;
        if (seen !== revision) return reject(t('projectChanged'));
        if (!entry || !selected) return reject(t('operationNoTarget'));
        let legacy = selected.target.product !== 'ARM';
        if (!isCortexTarget(selected.target) && !(legacy && (action === 'flash' || action === 'buildAndProgram'))) {
            return reject(t('cortexOnly'));
        }
        if (block || (!configuringDebug && debugSessions.size)) return reject(block ?? t('probeInUse'));

        const debugServer = configuringDebug && isCortexDebugServer(value) ? value : undefined;
        if (configuringDebug && (!debugServer || !editorDebugView(selected, block).canConfigure)) return false;
        let flash = configuringDebug ? undefined : buildFlashState(true).flash;
        if (!configuringDebug && flash && (action === 'flash' ? !flash.canProgram : action === 'buildAndProgram' && !flash.canBuildAndProgram)) {
            if (await waitForFlashToolReadiness(selected.target, flash.profile)) {
                await settleProjectRefresh();
                await settleArtifactRefresh();
                entry = snapshot;
                selected = current();
                block = operationBlock();
                if (disposed) return false;
                if (seen !== revision) return reject(t('projectChanged'));
                if (!entry || !selected) return reject(t('operationNoTarget'));
                legacy = selected.target.product !== 'ARM';
                if (!isCortexTarget(selected.target) && !(legacy && (action === 'flash' || action === 'buildAndProgram'))) {
                    return reject(t('cortexOnly'));
                }
                if (block || debugSessions.size) return reject(block ?? t('probeInUse'));
                flash = buildFlashState(true).flash;
            }
        }
        const { target } = selected;
        if (action === 'flash' && !flash?.canProgram) {
            return reject(flash?.reason ?? flash?.firmwareReason ?? t('flashNoFirmware'));
        }
        if (action === 'buildAndProgram' && !flash?.canBuildAndProgram) {
            return reject(flash?.buildAndProgramReason ?? flash?.reason ?? t('flashNoFirmware'));
        }

        const recheck = () => {
            if (disposed || seen !== revision || entry !== snapshot || target !== current()?.target) throw new ProjectConflict();
        };
        const refreshAfter = action === 'buildAndProgram' || action === 'flash';
        busy = true;
        update();
        try {
            await preflight(entry, configuringDebug ? action : 'flash');
            recheck();
            if (!flash) {
                return !!debugServer && await configureFlashEditorDebug(entry.project, target, debugServer, t, async () => {
                    await preflight(entry, action);
                    recheck();
                }, recheck);
            }
            if (legacy) {
                const succeeded = await withOperation(action === 'buildAndProgram' ? 'build' : 'flash', undefined, signal =>
                    action === 'buildAndProgram' ? buildAndProgram(entry, target, undefined, signal)
                        : run('flash', entry, target, undefined, signal));
                if (fromShortcut && succeeded && !disposed) {
                    vscode.window.setStatusBarMessage(statusText({ kind: 'success', action: 'flash' }), 4000);
                }
                return succeeded;
            }

            const key = flashKey(entry.project.path, target);
            const session: EditorFlashSession = editorFlashSession(selected) ??
                { identity: flashTargetIdentity(target), backend: 'pyocd', profiles: {} };
            const savedProfile = editorFlashProfile(selected);
            const profile = flash.profile;
            const save = () => {
                recheck();
                editorFlashSessions.set(key, session);
                session.result = undefined;
                revision++;
                void persistFlashSessions();
            };
            if (action === 'browseFirmware' || action === 'useTargetFirmware') {
                let path: string | undefined;
                if (action === 'browseFirmware') {
                    const defaultPath = session.manualPath ?? flash.firmware?.path;
                    const [file] = await vscode.window.showOpenDialog({
                        title: t('flashChooseFirmware'),
                        defaultUri: vscode.Uri.file(defaultPath ? dirname(defaultPath) : dirname(entry.project.path)),
                        canSelectFiles: true, canSelectMany: false, filters: { ELF: ['elf'] }
                    }) ?? [];
                    if (!file) return false;
                    if (file.scheme !== 'file' || !isAbsolute(file.fsPath) || !/\.elf$/i.test(file.fsPath)) {
                        throw new UserError('flashManualFirmwareInvalid');
                    }
                    if (!await readFirmware(file.fsPath)) throw new UserError('flashManualFirmwareMissing');
                    await validateEditorFirmware(file.fsPath);
                    path = file.fsPath;
                }
                await preflight(entry, 'flash');
                recheck();
                session.manualPath = path;
                save();
                await updateArtifacts();
            } else if (action === 'setFlashBackend') {
                const backend = flashBackends(target).find(backend => backend === value);
                if (!backend) return false;
                if (backend !== session.backend) {
                    session.backend = backend as EditorFlashBackend;
                    save();
                    await updateArtifacts();
                }
            } else if (action === 'scanProbes') {
                await scanEditorProbes(key);
            } else if (action === 'setFlashProbe') {
                let probes = editorInventory?.key === key ? editorInventory.probes : undefined;
                const usb = typeof value === 'string' && value.startsWith('usb:') ? value : undefined;
                if (usb) {
                    if (vscode.debug.activeDebugSession) throw new UserError('probeInUse');
                    if (!usbChoices(savedProfile, probes ?? []).some(candidate => candidate.value === usb)) {
                        throw new UserError('flashProbeUnavailable');
                    }
                    await scanEditorProbes(key, true);
                    await preflight(entry, 'flash');
                    recheck();
                    if (debugSessions.size || vscode.debug.activeDebugSession) throw new UserError('probeInUse');
                    probes = editorInventory?.key === key ? editorInventory.probes : undefined;
                }
                const eligible = editorAvailableProbes(savedProfile, probes ?? []);
                const candidate = usb ? eligible.filter(item => usbIdentity(inventoryAdapter(item), item.id) === usb) : [];
                const probe = candidate.length === 1 ? matchingProbe(eligible, candidate[0].id)
                    : !usb && typeof value === 'string' && matchingProbe(eligible, value);
                if (!probe) throw new UserError('flashProbeUnavailable');
                const adapter = savedProfile.backend === 'openocd' ? savedProfile.adapter ?? inventoryAdapter(probe) : undefined;
                if (savedProfile.backend !== 'pyocd' && !isNativeProbeSerial(probe.id,
                    savedProfile.backend === 'jlink' ? 'jlink' : adapter)) throw new UserError('flashInvalidSerial');
                session.profiles[session.backend] = {
                    ...session.profiles[session.backend], backend: session.backend, ...(adapter && { adapter }), probe: probe.id
                };
                save();
            } else if (action === 'configureFlash') {
                let next: FlashProfile | undefined;
                if (profile.backend === 'pyocd') {
                    const id = await vscode.window.showInputBox({
                        prompt: t('pyocdTarget'), value: profile.target, ignoreFocusOut: true,
                        validateInput: value => pyOcdTargetId(value) ? undefined : t('flashInvalidChip')
                    });
                    const device = pyOcdTargetId(id);
                    if (device) next = { ...profile, target: device };
                } else {
                    const flashTarget = savedProfile.backend === 'openocd' && session.manualPath
                        ? { ...target, device: undefined } : target;
                    next = await selectNativeFlashProfile(savedProfile, flashTarget, dirname(entry.project.path), t,
                        flash.probes?.filter(probe => !probe.ambiguous));
                }
                if (!next || next.backend !== session.backend) return false;
                await preflight(entry, 'flash');
                recheck();
                session.profiles[session.backend] = next;
                save();
            } else if (action === 'buildAndProgram') {
                if (!editorFlashSession(selected)) {
                    editorFlashSessions.set(key, session);
                    void persistFlashSessions();
                }
                const succeeded = await withOperation('build', undefined, signal =>
                    buildAndProgram(entry, target, undefined, signal, { session, profile }));
                if (fromShortcut && !disposed) {
                    if (succeeded) vscode.window.setStatusBarMessage(statusText({ kind: 'success', action: 'flash' }), 4000);
                    else if (session.result?.status.kind === 'failed' && session.result.detail) {
                        void vscode.window.showErrorMessage(session.result.detail, t('output'))
                            .then(choice => { if (choice === t('output')) output.show(true); });
                    }
                }
                return succeeded;
            } else if (action === 'flash') {
                if (!editorFlashSession(selected)) {
                    editorFlashSessions.set(key, session);
                    void persistFlashSessions();
                }
                const executable = flash.firmware?.path;
                const image = editorFirmware;
                // canProgram already checks probe selection, including OpenOCD's automatic ST-Link mode.
                if (!executable || !image || executable !== image.path) {
                    return reject(flash.firmwareReason ?? t('flashImageChanged'));
                }
                const succeeded = await withOperation(action, undefined, signal =>
                    run(action, entry, target, undefined, signal, { editor: { session, profile, image } }));
                if (fromShortcut && !disposed) {
                    if (succeeded) vscode.window.setStatusBarMessage(statusText({ kind: 'success', action }), 4000);
                    else if (session.result?.status.kind === 'failed' && session.result.detail) {
                        void vscode.window.showErrorMessage(session.result.detail, t('output'))
                            .then(choice => { if (choice === t('output')) output.show(true); });
                    }
                }
                return succeeded;
            }
            return true;
        } catch (error) {
            logError(error);
            if (error instanceof ProjectConflict) {
                requestRefresh();
                void vscode.window.showWarningMessage(conflictMessage(error, 'projectChanged'));
            } else if (error instanceof UserError) {
                void vscode.window.showWarningMessage(t(error.key));
            } else if (error instanceof FlashGuidance) {
                if (error.cause) logError(error.cause);
                void vscode.window.showErrorMessage(error.message);
            } else {
                void vscode.window.showErrorMessage(t(configuringDebug ? 'debugExportFailed' : 'flashOptionsFailed'));
            }
            return false;
        } finally {
            if (refreshAfter) await refresh().catch(logError);
            await cppSync;
            busy = false;
            resumeBackgroundWork();
            await syncTask;
            update();
        }
    }

    async function installFlashBackend(backend: InstallableFlashBackend): Promise<boolean> {
        if (disposed || flashToolInstall || !canInstallFlashBackend(backend)) return false;
        if (backend === 'jlink') {
            const installer = process.arch === 'arm64' ? 'JLink_Windows_arm64.exe'
                : process.arch === 'ia32' ? 'JLink_Windows.exe' : 'JLink_Windows_x86_64.exe';
            try {
                if (await vscode.env.openExternal(vscode.Uri.parse(`https://www.segger.com/downloads/jlink/${installer}`))) return true;
            } catch (error) {
                logError(error);
            }
            void vscode.window.showWarningMessage(t('managedToolInstallFailed', 'J-Link'));
            return false;
        }
        const configuration = () => vscode.workspace.getConfiguration('keilUtility');
        const setting = backend === 'openocd' ? 'openocdPath' : 'pyocdPython';
        const label = backend === 'openocd' ? 'OpenOCD' : 'pyOCD';
        const configured = stringSetting(configuration(), setting);
        const inspected = configuration().inspect<string>(setting);
        const priorSetting = inspected?.globalValue;
        const shadowedByWorkspace = inspected?.workspaceFolderValue !== undefined || inspected?.workspaceValue !== undefined;
        const controller = new AbortController();
        flashToolInstall = { backend, controller };
        update();
        try {
            return await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification, title: t('managedToolInstalling', label), cancellable: true
            }, async (_progress, token) => {
                const cancel = token.onCancellationRequested(() => controller.abort());
                if (token.isCancellationRequested) controller.abort();
                try {
                    const storageDirectory = join(context.globalStorageUri.fsPath, 'tools');
                    let path: string;
                    if (backend === 'openocd') {
                        if (!await nativeFlashToolReason({ backend }, t, configured)) return true;
                        path = await installManagedOpenOcd(storageDirectory, controller.signal);
                    } else {
                        const workspaceRoots = explorerFolders();
                        const candidates = await findPyOcdInstallPythons(configured || undefined, workspaceRoots);
                        if (!candidates.length) {
                            void vscode.window.showWarningMessage(t('pyOcdInstallPythonRequired'));
                            return false;
                        }
                        let selectedPath: string | undefined;
                        let lastError: unknown;
                        for (const pythonPath of candidates) {
                            controller.signal.throwIfAborted();
                            if (!vscode.workspace.isTrusted) return false;
                            const importable = await new Promise<boolean>(resolveImport => {
                                execFile(pythonPath, ['-X', 'utf8', '-u', '-m', 'pyocd', '--version'],
                                    { ...(isAbsolute(pythonPath) && { cwd: dirname(pythonPath) }), timeout: 5000, windowsHide: true },
                                    error => resolveImport(!error));
                            });
                            if (importable) {
                                selectedPath = pythonPath;
                                break;
                            }
                            try {
                                selectedPath = (await installPyOcd({ storageDirectory, pythonPath, workspaceRoots, signal: controller.signal })).pythonPath;
                                break;
                            } catch (error) {
                                if (controller.signal.aborted) throw error;
                                lastError = error;
                                const message = error instanceof Error ? error.message : String(error);
                                if (!/Python 3\.9 or newer|x64 Python/i.test(message)) throw error;
                            }
                        }
                        if (!selectedPath) throw lastError ?? new Error('No compatible Python interpreter was found.');
                        path = selectedPath;
                    }
                    controller.signal.throwIfAborted();
                    if (disposed || !vscode.workspace.isTrusted) return false;
                    if (shadowedByWorkspace ||
                        stringSetting(configuration(), setting) !== configured ||
                        configuration().inspect<string>(setting)?.globalValue !== priorSetting) {
                        void vscode.window.showInformationMessage(t('managedToolPathChanged', path));
                        return false;
                    }
                    await configuration().update(setting, path, vscode.ConfigurationTarget.Global);
                    void vscode.window.showInformationMessage(t('managedToolInstalled', label));
                    return true;
                } finally {
                    cancel.dispose();
                }
            });
        } catch (error) {
            if (!controller.signal.aborted && !disposed) {
                logError(error);
                const actions = backend === 'openocd'
                    ? [t('flashInstallChoose'), t('flashInstallOpen')]
                    : [t('flashInstallCopyCommand'), t('flashToolSettings'), t('flashInstallOpen')];
                void Promise.resolve(vscode.window.showErrorMessage(t('managedToolInstallFailed', label), ...actions)).then(async picked => {
                    if (disposed || !picked) return;
                    if (backend === 'openocd' && picked === t('flashInstallChoose')) {
                        const files = await vscode.window.showOpenDialog({
                            title: t('flashInstallChoose'), canSelectFiles: true, canSelectMany: false,
                            filters: { OpenOCD: ['exe'] }
                        });
                        const file = files?.[0];
                        if (file?.scheme === 'file' && !disposed && vscode.workspace.isTrusted) {
                            await configuration().update(setting, file.fsPath, vscode.ConfigurationTarget.Global);
                            void vscode.window.showInformationMessage(t('flashInstallChosen', file.fsPath));
                        }
                    } else if (backend === 'pyocd' && picked === t('flashInstallCopyCommand')) {
                        await vscode.env.clipboard.writeText('python -m pip install --upgrade pyocd');
                        void vscode.window.showInformationMessage(t('flashInstallCopied'));
                    } else if (backend === 'pyocd' && picked === t('flashToolSettings')) {
                        await vscode.commands.executeCommand('workbench.action.openSettings', 'keilUtility.pyocdPython');
                    } else if (picked === t('flashInstallOpen')) {
                        const guide = backend === 'openocd'
                            ? 'https://github.com/xpack-dev-tools/openocd-xpack/releases'
                            : 'https://pyocd.io/docs/installing';
                        await vscode.env.openExternal(vscode.Uri.parse(guide));
                    }
                }).catch(logError);
            }
            return false;
        } finally {
            flashToolInstall = undefined;
            nativeFlashTools.clear();
            environmentGeneration++;
            if (!disposed) update();
        }
    }

    async function receive(input: unknown, fromView = true, task?: TaskExecution, architecture?: KeilProduct,
        assertReportCurrent?: () => void): Promise<boolean | undefined> {
        const message = asCommandMessage(input);
        if (!message) return;
        let action: string = message.action;
        const { value, revision: seen, directory, sourceContext: rawSourceContext } = message;
        if (action === 'renameSelection' || action === 'deleteSelection') {
            const kind = /^sourceDirectory/.test(String(rawSourceContext)) ? 'Folder'
                : /^sourceFile/.test(String(rawSourceContext)) ? 'File' : undefined;
            if (!kind) return false;
            action = `${action === 'renameSelection' ? 'rename' : 'delete'}${kind}`;
        }
        const routed = await commandRouter.dispatch({ ...message, action: action as CommandAction }, fromView);
        if (routed) return routed.value;
        // Protected means "in the workspace but outside the source root"; it is still editable through
        // the metadata/disk paths below, so the tree action checks decide writability, not this suffix.
        const sourceContext = typeof rawSourceContext === 'string' && !physicalSourceActions.has(action)
            ? rawSourceContext.replace(/Protected$/, '') : rawSourceContext;
        if (fromView && typeof rawSourceContext === 'string' && rawSourceContext.endsWith('ReadOnly')
            && action !== 'removeExternalSources'
            && (editActions.has(action) || action === 'renameSelection' || action === 'deleteSelection')) {
            void vscode.window.showWarningMessage(t('readOnlySource'));
            return false;
        }
        if (action === 'language' && (value === 'en' || value === 'zh-CN')) {
            language = value;
            nativeFlashTools.clear();
            update();
            await store.setLanguage(language);
            return;
        }
        if (['targetSettings', 'includePaths', 'targetPaths', 'memorySettings'].includes(action)) {
            const section = action === 'includePaths' ? 'includePath'
                : action === 'targetPaths' ? 'paths' : action === 'memorySettings' ? 'memory' : undefined;
            return openTargetSettings(section);
        }
        await settleProjectRefresh();
        const selected = current();
        const ref = sourceRef(value);
        const navigationRouted = await navigationRouter.dispatch({ ...message, action: action as CommandAction }, fromView);
        if (navigationRouted) return navigationRouted.value;
        if (!task && selected && isCortexTarget(selected.target)
            && (action === 'flash' || action === 'buildAndProgram')) {
            return receiveFlashEditor({
                ...message, action: action as 'flash' | 'buildAndProgram', revision: typeof seen === 'number' ? seen : revision
            }, true);
        }
        if (action === 'recoverLaunch' || action === 'recoverAttach') {
            const block = operationBlock();
            if (!fromView || seen !== revision || block || debugSessions.size || !selected || !isCortexTarget(selected.target)) return false;
            const request = action === 'recoverLaunch' ? 'launch' : 'attach';
            const status = readTargetDebugStatus(selected.project, selected.target, request, context.workspaceState, artifacts, t);
            const recovery = debugRecoveryAction(request, status, !buildBlockReason(block));
            if (!recovery || value !== recovery) return false;
            action = recovery;
        }

        const entry = snapshot;
        const nestedBuild = preLaunch && !!task && !taskRunning && (action === 'build' || action === 'rebuild');
        if (((busy || chipDetectionReserved) && !nestedBuild) || disposed) {
            task?.write(t('settingsBusy'));
            return false;
        }
        if (fromView && seen === revision && (action === 'flash' || action === 'buildAndProgram')) {
            await settleArtifactRefresh();
            if (disposed || busy || chipDetectionReserved || seen !== revision || current()?.target !== selected?.target) {
                return false;
            }
            let { flash } = buildFlashState();
            if (selected && !(action === 'flash' ? flash.canProgram : flash.canBuildAndProgram)) {
                if (await waitForFlashToolReadiness(selected.target, flash.profile)) {
                    await settleArtifactRefresh();
                    if (disposed || busy || chipDetectionReserved || seen !== revision || current()?.target !== selected.target) {
                        return false;
                    }
                    ({ flash } = buildFlashState());
                }
            }
            if (!(action === 'flash' ? flash.canProgram : flash.canBuildAndProgram)) {
                flashPanel?.update();
                return false;
            }
        }
        const observeBuild = action === 'build' && message.action === 'build' && !task;
        let nativeBuild: NativeBuildObservation | undefined;
        if (!observeBuild && (isRun(action) || ['workspaceBuild', 'workspaceRebuild', 'compileFile'].includes(action))) {
            lastNativeBuild = undefined;
        }
        if (nestedBuild) taskRunning = true;
        busy = true;
        update();
        try {
            const installationRouted = await installationRouter.dispatch({ ...message, action: action as CommandAction }, fromView);
            if (installationRouted) return installationRouted.value;
            assertReportCurrent?.();
            if (action === 'import') {
                if (!fromView && (Array.isArray(value) || value instanceof vscode.Uri)) {
                    const uris = Array.isArray(value) ? value.filter(uri => uri instanceof vscode.Uri) : [value];
                    if (uris.length && await importProjects(uris, architecture) === false) return false;
                } else {
                    const fromFlash = fromView && sourceContext === 'flash';
                    if (fromFlash && (seen !== revision || entry)) return false;
                    const choice = await chooseProjects(t, entry?.project.path, architecture);
                    if (choice && await importProjects(choice.uris, choice.product, fromFlash ? 'flash' : 'picker') === false) return false;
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
                let path: string | undefined;
                if (typeof value === 'string') {
                    const requested = keilPathKey(value);
                    path = projects.find(file => keilPathKey(file) === requested);
                } else {
                    const activeKey = entry && keilPathKey(entry.project.path);
                    const choices = projects.map(file => {
                        const key = keilPathKey(file);
                        const active = key === activeKey;
                        const targets = active && selected ? [selected.target] : projectIndex.get(key)?.snapshot?.project.targets;
                        const summary = targets?.length === 1 ? `${targets[0].name} · ${targetDescription(targets[0])}`
                            : targets?.map(target => target.name).join(', ');
                        return { path: file, label: basename(file), description: [dirname(file), summary].filter(Boolean).join(' · '),
                            detail: active ? t('activeProjectIndicator') : undefined };
                    });
                    path = (await vscode.window.showQuickPick(choices, { title: t('switchProject'), matchOnDescription: true }))?.path;
                }
                if (path) {
                    if (!entry || keilPathKey(path) !== keilPathKey(entry.project.path)) {
                        await loadProject(vscode.Uri.file(path));
                    }
                    if (!discoverFromWorkspaceRoots(path, explorerFolders(), addedFolders)) await allowProjectFolders([path]);
                    if (!await reconcileProjectFolders([path])) await syncCpp();
                }
            } else if (action === 'exitProject') {
                // The native project row is path-based, unlike revision-bound target and source rows.
                const requested = typeof value === 'string' ? value : !fromView ? entry?.project.path : undefined;
                const file = requested && projects.find(path => keilPathKey(path) === keilPathKey(requested));
                if (file) await exitProject(file);
            } else if (action === 'restoreProject') {
                await restoreProject(!fromView && typeof value === 'string' ? value : undefined);
            } else if (action === 'checkEnvironment') {
                await checkEnvironment();
            } else if (action === 'language') {
                const picked = await vscode.window.showQuickPick([{ label: '简体中文', value: 'zh-CN' }, { label: 'English', value: 'en' }],
                    { title: t('language') });
                if (picked) {
                    language = languageFromState(picked.value);
                    nativeFlashTools.clear();
                    update();
                    await store.setLanguage(language);
                }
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
                        path => cpp.sourceProjection(vscode.Uri.file(path)), cppTargets.find(item => item.target === target)?.tools ?? {});
                    if (inspection) await sourceOptionsView.show(inspection, t, language);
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
                    const mode = compilationDatabaseMode(vscode.workspace.getConfiguration('keilUtility')
                        .get<string>('compilationDatabase.mode'));
                    const records = await exportCompilationDatabase(destination.fsPath,
                        { projectPath: entry.project.path, target, environment: tools, mode }, beforeWrite, checkDestination);
                    const message = t('compilationDatabaseExported', String(records.length)).replace('{1}', destination.fsPath);
                    output.appendLine(message);
                    void vscode.window.showInformationMessage(message);
                } else if (action === 'revealProjectFolder') {
                    const path = entry.project.path;
                    if (detachedFolders.has(keilPathKey(projectSourceRoot(path))) &&
                        discoverFromWorkspaceRoots(path, explorerFolders(), addedFolders)) await revealProject(path);
                    else await showProjectFolders([path], path);
                } else if (action === 'refreshArtifacts') {
                    await updateArtifacts();
                } else if (action === 'openOutputFolder') {
                    const uri = vscode.Uri.file(outputDirectory(entry.project, target));
                    const exists = await vscode.workspace.fs.stat(uri).then(stat => !!(stat.type & vscode.FileType.Directory), () => false);
                    if (!exists) throw new UserError('noOutputFolder');
                    await vscode.commands.executeCommand('revealFileInOS', uri);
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
                        const backends = isCortexTarget(target) ? [
                                { label: 'pyOCD', backend: 'pyocd' as const, detail: 'CMSIS-DAP / ST-Link / J-Link' },
                                { label: 'OpenOCD', backend: 'openocd' as const, detail: 'CMSIS-DAP / ST-Link / J-Link' },
                                { label: 'J-Link Commander', backend: 'jlink' as const, detail: 'SEGGER J-Link' }
                            ]
                            : windows ? [{ label: t('flashNative'), detail: t('flashNativeDetail'), backend: 'uv4' as const }] : [];
                        const choice = await vscode.window.showQuickPick(backends.map(item => ({
                            ...item, description: item.backend === profile.backend ? t('activeProjectIndicator') : undefined
                        })), { title: t('flashBackendTitle') });
                        if (choice) next = { ...profile, backend: choice.backend };
                    } else if (profile.backend === 'pyocd') {
                        next = await selectFlashProbe(profile, target, context.extensionUri.fsPath, t);
                    } else if (profile.backend === 'openocd' || profile.backend === 'jlink') {
                        const flashKeyId = flashKey(entry.project.path, target);
                        const rawProbes = editorInventory?.key === flashKeyId ? editorInventory.probes
                            : inventory?.key === flashKeyId ? inventory.probes?.map(probe => ({ ...probe, backend: 'pyocd' as const })) : undefined;
                        const filtered = rawProbes && editorAvailableProbes(profile, rawProbes)
                            .filter(probe => !!matchingProbe(rawProbes, probe.id));
                        next = await selectNativeFlashProfile(profile, target, dirname(entry.project.path), t, filtered);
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
                    return await withOperation('build', task, signal => buildAndProgram(entry, target, task, signal));
                } else if (isRun(action)) {
                    const operationAction = action;
                    return await withOperation(operationAction, task,
                        signal => run(operationAction, entry, target, task, signal, {
                            strict: !!assertReportCurrent,
                            onNativeBuild: observeBuild ? observation => { nativeBuild = observation; } : undefined
                        }), nestedBuild);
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
                    if (fromView && !path && !nativeGroup && sourceContext !== 'activeTarget') return;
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
                } else if (action === 'removeExternalSources') {
                    if (fromView && seen !== revision) throw new ProjectConflict();
                    if (!vscode.workspace.isTrusted) throw new UserError('editTrust');
                    const folderValue = typeof value === 'string' ? value : directory;
                    if (!folderValue) return false;
                    const folderPath = resolve(folderValue);
                    const underFolder = (candidate: string) => sourcePathMatches(candidate, folderPath, 'folder');
                    const referenced = target.groups.some(group =>
                        (!!group.directory && underFolder(group.directory)) || group.files.some(file => underFolder(file.path)));
                    if (!referenced) {
                        void vscode.window.showInformationMessage(t('removeExternalNone'));
                        return false;
                    }
                    await preflight(entry, action);
                    if (entry !== snapshot || target !== current()?.target || disposed) throw new ProjectConflict();
                    const confirmed = await confirmOperation(t('removeExternalConfirm', basename(folderPath)),
                        t('removeExternalSources'), t('cancelOperation'), undefined, t('removeExternalDetail'));
                    if (!confirmed) return false;
                    await preflight(entry, action);
                    if (entry !== snapshot || target !== current()?.target || seen !== revision || disposed) throw new ProjectConflict();
                    setSnapshot(await editProject(entry, target.name, {
                        kind: 'removeSourcePaths', paths: [], directories: [folderPath], dropEmptyGroups: true
                    }, () => checkDirty(entry)));
                    await cppSync;
                    requestRefresh();
                    void vscode.window.showInformationMessage(t('removeExternalDone', basename(folderPath)));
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
            if (disposed) return false;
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
            if (!disposed && !nestedBuild && (isRun(action) || action === 'buildAndProgram' ||
                action === 'workspaceBuild' || action === 'workspaceRebuild')) {
                // Native tools can rewrite metadata before its debounced watcher runs.
                try {
                    await refresh();
                    await settleArtifactRefresh();
                } catch (error) {
                    logError(error);
                }
            }
            if (!disposed) {
                await cppSync;
                if (nestedBuild) taskRunning = false;
                else busy = false;
                resumeBackgroundWork();
                await syncTask;
                update();
                if (!disposed && observeBuild) observeNativeBuild(nativeBuild);
            }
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
    const comparisonView = new TargetComparisonView();
    async function inspectProject(operation: 'compare' | 'headers' | 'preview', node?: TreeReference, uri?: vscode.Uri) {
        await settleProjectRefresh();
        const owner = snapshot;
        const target = current()?.target;
        const seen = revision;
        if (!owner || !target || (node && node.revision !== seen)) return;
        const check = async () => {
            await preflight(owner, operation === 'compare' ? 'inspectSourceOptions' : 'sourceDependencies');
            assertRunSelection(owner, target);
            if (seen !== revision) throw new ProjectConflict();
        };
        try {
            await check();
            if (operation === 'preview') {
                const files = target.groups.flatMap((group, groupIndex) => group.files.flatMap((file, index) =>
                    /\.(?:c|cc|cpp|cxx)$/i.test(file.path) ? [{
                        label: file.name, description: group.name, detail: file.path, group: groupIndex, file: index
                    }] : []));
                if (!files.length) {
                    void vscode.window.showInformationMessage(t('cppcheckNoSources'));
                    return;
                }
                const active = uri ?? vscode.window.activeTextEditor?.document.uri;
                const matches = active?.scheme === 'file' ? files.filter(item =>
                    keilPathKey(item.detail) === keilPathKey(active.fsPath)) : [];
                const choices = matches.length ? matches : files;
                const choice = choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices, {
                    title: `${t('sourceOptionsTitle')} · ${owner.project.name} / ${target.name}`,
                    matchOnDescription: true, matchOnDetail: true
                });
                if (!choice) return;
                await cppSync;
                await check();
                const inspection = inspectSourceOptions(owner.project, target, choice,
                    path => cpp.sourceProjection(vscode.Uri.file(path)), cppTargets.find(item => item.target === target)?.tools ?? {});
                if (inspection) await sourceOptionsView.preview(inspection, t, language);
                return;
            }
            if (operation === 'compare') {
                await comparisonView.show(owner.project, target, check, t);
                return;
            }
            const ref = sourceRef(node?.ref);
            if (ref?.file === undefined) return;
            const file = ref.group === undefined ? target.rte?.[ref.file] : target.groups[ref.group]?.files[ref.file];
            if (!file || file.path !== node?.path) return;
            await showSourceDependencies(owner.project, target, file.path, () => readOutputPeers(owner.project, true), check, t);
        } catch (error) {
            if (!(error instanceof UserError || error instanceof ProjectConflict)) logError(error);
            void vscode.window.showWarningMessage(t(error instanceof UserError ? error.key :
                error instanceof ProjectConflict ? 'projectChanged' : 'projectUnavailable'));
        }
    }
    context.subscriptions.push(comparisonView,
        vscode.commands.registerCommand('keilUtility.previewFileOptions', (uri?: vscode.Uri) =>
            inspectProject('preview', undefined, uri)),
        vscode.commands.registerCommand('keilUtility.compareTargets', node => inspectProject('compare', node)),
        vscode.commands.registerCommand('keilUtility.sourceDependencies', node => inspectProject('headers', node)));
    function refreshReportPanel(): void {
        const next = [snapshot, targetName, revision, broken, buildAttempt, buildAttempt?.status, buildAttempt?.elapsed,
            buildAttempt?.capturedMemory, report, rawBuildLog, language];
        if (next.every((value, index) => value === reportVersion[index])) return;
        reportVersion = next;
        void reportPanel.refresh();
    }

    const buildHistory = new BuildHistoryStore(join(storage.fsPath, 'build-history.jsonl'));
    function recordBuildHistory(attempt: BuildAttempt, parsed?: BuildReport) {
        void buildHistory.record(buildHistoryEntry(attempt, parsed)).catch(logError);
    }

    const buildOperations = new BuildOperations({
        get projects() { return projects; },
        get projectIndex() { return projectIndex; },
        get remembered() { return remembered; },
        get snapshot() { return snapshot; },
        get revision() { return revision; },
        get disposed() { return disposed; },
        get cppSync() { return cppSync; },
        get cppTargets() { return cppTargets; },
        output,
        current,
        t,
        statusText,
        findKeil,
        checkDirty,
        preflight,
        saveSources,
        setSnapshot,
        advanceRememberedTarget,
        update,
        clearBuildReport,
        setBuildAttempt: attempt => { buildAttempt = attempt; },
        setBuildStatus: status => { buildStatus = status; },
        withOperation: (action, task, execute) => withOperation(action, task, execute),
        publishReport: (parsed, log) => {
            report = parsed;
            rawBuildLog = log;
            publishBuildReport(diagnostics, parsed);
        },
        publishWorkspaceDiagnostics: entries => publishBuildDiagnostics(diagnostics, entries),
        readBuildArtifacts,
        publishBuildArtifacts,
        captureReportMemory: captureBuildMemory,
        recordBuildHistory
    });
    async function collectReportBinding() {
        const entry = snapshot;
        const selected = current();
        if (!entry || !selected || broken) return undefined;
        const seen = revision;
        const attempt = buildAttempt;
        const status = attempt?.status;
        const seenReport = report;
        const log = rawBuildLog;
        const data = await collectReportData({
            language: language === 'zh-CN' ? 'zh-cn' : 'en',
            revision: seen,
            project: selected.project,
            projectBytes: entry.projectBytes,
            target: selected.target,
            report: seenReport,
            log,
            capturedMemory: attempt?.capturedMemory,
            build: attempt ? {
                action: attempt.action,
                started: attempt.started,
                elapsedMs: attempt.elapsed,
                status: status?.kind
            } : undefined
        }, storage, {
            history: buildHistory,
            capacityWarningPercent: vscode.workspace.getConfiguration('keilUtility').get<number>('capacityWarningPercent', 90),
            memoryDelta: vscode.workspace.getConfiguration('keilUtility').get<boolean>('memoryDelta', true)
        });
        return {
            data,
            rebuild: async () => {
                await receive({ action: 'rebuild' }, false, undefined, undefined, () => {
                    assertRunSelection(entry, selected.target);
                    if (revision !== seen || buildAttempt !== attempt || attempt?.status !== status ||
                        report !== seenReport || rawBuildLog !== log) throw new ProjectConflict();
                });
            }
        };
    }
    // Reuse the diagnostic channels so repeated commands do not leak output channels.
    const doctorOutput = vscode.window.createOutputChannel('Keil Utilities: Doctor');
    const rteOutput = vscode.window.createOutputChannel('Keil Utilities: RTE');
    const intellisenseOutput = vscode.window.createOutputChannel('Keil Utilities: IntelliSense');
    context.subscriptions.push(doctorOutput, rteOutput, intellisenseOutput);
    // Keep the existing command ID for user keybindings.
    context.subscriptions.push(vscode.commands.registerCommand('keilUtility.flashOrBuild', () =>
        receiveFlashEditor({ action: 'flash', revision }, true)));
    context.subscriptions.push(new MapDocumentProvider(),
        vscode.commands.registerCommand(debugElfCommand, (configuration: unknown) =>
            resolveEditorDebugElf(configuration, storage.fsPath, t, (entry, target, source) =>
                firmwareHistory.provenance(firmwareOwner(entry, target), source) === 'recent')),
        vscode.debug.registerDebugConfigurationProvider('cortex-debug', {
            resolveDebugConfigurationWithSubstitutedVariables: (folder, configuration) =>
                prepareEditorOpenOcdLaunch(configuration, folder, t)
        }),
        vscode.commands.registerCommand('keilUtility.showEnvironment', () => environmentPanel?.show()));
    async function showIntellisenseReport(channel: vscode.OutputChannel) {
        const report = await cpp.intellisenseReport(current(), t);
        channel.clear();
        channel.appendLine(t('doctorTitle'));
        channel.appendLine([...report.lines, '', ...formatDoctorFindings(report.findings)].join('\n'));
        channel.show(true);
        return report;
    }
    context.subscriptions.push(vscode.commands.registerCommand('keilUtility.flashDebug', () => flashPanel?.show()),
        vscode.commands.registerCommand('keilUtility.buildReport', (tab: unknown) =>
            reportPanel?.show(tab === 'diagnostics' ? tab : undefined)),
        vscode.commands.registerCommand('keilUtility.doctor', async () => {
            const { findings, mode, profile, confirmed, uri, canConfigure } = await showIntellisenseReport(doctorOutput);
            if (!findings.length) {
                const message = confirmed ? t('doctorHealthy') :
                    mode === 'static' ? t('doctorStatic', profile) : t('doctorPreview');
                void vscode.window.showInformationMessage(message);
                return;
            }
            void vscode.window.showWarningMessage(t('doctorIssues', String(findings.length)));
            const setup = canConfigure && findings.some(finding =>
                finding.code !== 'target-mismatch' && finding.code !== 'no-projection');
            const action = await vscode.window.showQuickPick([
                ...(setup ? [{ label: t('doctorSetup'), value: 'setup' }] : []),
                ...(uri ? [{ label: t('doctorOpen'), value: 'open' }] : []),
                { label: t('doctorEnvironment'), value: 'environment' },
            ], { title: t('doctorTitle') });
            if (!action) return;
            if (action.value === 'setup') {
                await syncCpp();
            } else if (action.value === 'open' && uri) {
                try {
                    const document = await vscode.workspace.openTextDocument(uri);
                    await vscode.window.showTextDocument(document, { preview: false });
                } catch (error) {
                    void vscode.window.showErrorMessage(String(error));
                }
            } else if (action.value === 'environment') {
                environmentPanel?.show();
            }
        }),
        vscode.commands.registerCommand('keilUtility.rteComponents', async () => {
            const selected = current();
            if (!selected) {
                void vscode.window.showWarningMessage(t('rteNoProject'));
                return;
            }
            const tools = uv4 ? await readKeilInstallation(uv4).catch(error => {
                logError(error);
                return undefined;
            }) : undefined;
            const roots = projectPackRoots(selected.project.path,
                vscode.workspace.getConfiguration('keilUtility').get<unknown>('cmsisPackRoots', []), tools);
            const result = await resolveCmsisProjectConfiguration(selected.project.path, selected.target.name, roots);
            const channel = rteOutput;
            channel.clear();
            channel.appendLine(`${t('rteTitle')} · ${selected.target.name}`);
            for (const line of formatRteReport(result)) channel.appendLine(line);
            channel.show(true);
        }),
        vscode.commands.registerCommand('keilUtility.intellisenseReport', async () => {
            await showIntellisenseReport(intellisenseOutput);
        }),
        vscode.commands.registerCommand('keilUtility.openReportTab', (tab?: unknown) =>
            reportPanel?.show(typeof tab === 'string' ? tab as never : undefined)));
    context.subscriptions.push(registerBuildTasks(() => windows && !!current() && vscode.workspace.isTrusted,
        t, async (action, task) => (await receive({ action }, false, task)) === true));
    try {
        const key = store.handoffKey(vscode.workspace.workspaceFolders?.map(folder => folder.uri) ?? [], vscode.workspace.workspaceFile);
        const handoff = store.readHandoff(key);
        const restoring = handoff && handoff.expires > Date.now() ? handoff : undefined;
        if (restoring) {
            imports = restoring.imports;
            if (restoring.detachedImports) detachedImports = new Set(restoring.detachedImports);
            membership = restoring.membership ?? membership;
            closed = restoring.closed ? closedProjects(restoring.closed) : closed;
            addedFolders = new Set(restoring.addedFolders ?? addedFolders);
            for (const folder of restoring.detachedFolders ?? []) detachedFolders.add(folder);
            selection = restoring.selection;
            restoring.targets.forEach(([project, target]) => remembered.set(project, target));
            await store.update('imports', imports);
            await store.update('membership', membership);
            await store.update('closedProjects', [...closed.values()]);
            await store.update('rememberedTargets', [...remembered]);
            await store.update('selection', selection);
        }
        await installation.initialize();
        refreshSvdResolver();
        const folders = explorerFolders();
        const present = new Set(folders.map(keilPathKey));
        if (restoring) {
            for (const folder of addedFolders) if (!present.has(folder)) addedFolders.delete(folder);
        } else {
            const known = new Set([...previousExplorerFolders.map(keilPathKey), ...addedFolders]);
            const removedFolders = [...known].filter(folder => !present.has(folder));
            const addedInExplorer = folders.filter(folder => !known.has(keilPathKey(folder)));
            recordRemovedProjectFolders(removedFolders, selection?.path ? [selection.path] : []);
            await restoreAddedProjectFolders(addedInExplorer);
            updateDetachedImports(removedFolders, addedInExplorer);
        }
        refreshImportWatchers();
        const discovered = await updateProjects(false, undefined, restoring?.preparedWorkspaces);
        await persistFolderOwnership();
        if (handoff) await store.clearHandoff(key);
        if (selection?.path) {
            const path = discovered.projects.find(file => keilPathKey(file) === keilPathKey(selection!.path));
            if (path) await loadProject(vscode.Uri.file(path), selection.target, undefined, discovered.folderRevision).catch(logError);
            else await clearActiveProject();
        }
        if (!snapshot && selection) await loadDiscovered(discovered, discovered.folderRevision);
        await reconcileProjectFolders([], restoring?.focus, discovered.folderRevision, restoring?.preparedWorkspaces);
        context.subscriptions.push(vscode.commands.registerCommand('keilUtility.mapSymbols', async () => {
            const seen = revision;
            const attempt = buildAttempt;
            const currentReport = () => !disposed && revision === seen && attempt === buildAttempt;
            const data = (await collectReportBinding())?.data;
            const map = data?.memory;
            if (!currentReport()) return;
            if (!map) {
                void vscode.window.showWarningMessage(t('mapUnavailable'));
                return;
            }
            const symbols = await readMapSymbols(map);
            if (!currentReport()) return;
            if (!symbols) {
                void vscode.window.showWarningMessage(t('mapChanged'));
                return;
            }
            const items = [...symbols, ...mapBrowserItems(map)].map(({ label, description, detail, line }) =>
                ({ label, description, detail, line }));
            if (!items.length) {
                void vscode.window.showInformationMessage(t('mapEmpty'));
                return;
            }
            const source = webviewMessages('report', language)[`memory-source-${data.memorySource}`];
            const picked = await vscode.window.showQuickPick(items, {
                title: [t('mapSymbolsTitle'), data.project.target, source].filter(Boolean).join(' · '),
                placeHolder: symbols.length ? t('mapSearch') : t('mapModulesOnly'),
                matchOnDescription: true,
                matchOnDetail: true
            });
            if (!picked || !currentReport()) return;
            if (picked.line) return openMapDocument(map.source, map.sourceDigest, picked.line);
            output.show(true);
            output.appendLine(`${picked.label} — ${picked.description}`);
            output.appendLine(picked.detail);
        }));
        context.subscriptions.push(vscode.commands.registerCommand('keilUtility.cppcheck', async () => {
            const selected = current();
            if (!selected) return;
            const root = dirname(selected.project.path);
            const sourceFiles = [
                ...selected.target.groups.flatMap(group => group.files),
                ...(selected.target.rte ?? [])
            ].filter(file => !file.excluded && /\.(?:c|cc|cpp|cxx)$/i.test(file.path))
                .map(file => isAbsolute(file.path) ? file.path : resolve(root, file.path));
            const files = [...new Set(sourceFiles)];
            if (!files.length) {
                void vscode.window.showWarningMessage(t('cppcheckNoSources'));
                return;
            }
            const configuration = targetConfiguration(root, selected.target, {});
            const executable = vscode.workspace.getConfiguration('keilUtility').get<string>('cppcheckPath', 'cppcheck').trim() || 'cppcheck';
            output.show(true);
            output.appendLine(`${t('cppcheckTitle')} · ${selected.target.name}`);
            output.appendLine(t('cppcheckRunning', String(files.length)));
            try {
                const result = await runCppcheck(executable, cppcheckArguments({
                    files,
                    includePaths: configuration.includePath,
                    defines: configuration.defines
                }), root);
                const findings = parseCppcheckXml(result);
                if (!findings.length) {
                    output.appendLine(t('cppcheckClean'));
                    void vscode.window.showInformationMessage(t('cppcheckClean'));
                    return;
                }
                for (const finding of findings) {
                    output.appendLine(`${finding.file}:${finding.line}: ${finding.severity}: ${finding.message} [${finding.id}]`);
                }
                const summary = t('cppcheckFindings', String(findings.length));
                output.appendLine(summary);
                void vscode.window.showWarningMessage(summary);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                    void vscode.window.showWarningMessage(t('cppcheckMissing'));
                    return;
                }
                output.appendLine(t('cppcheckFailed', String(error)));
                logError(error);
                void vscode.window.showErrorMessage(t('cppcheckFailed', error instanceof Error ? error.message : String(error)));
            }
        }));
        context.subscriptions.push(vscode.commands.registerCommand('keilUtility.serialMonitor', async () => {
            const selected = current();
            if (!selected) return;
            const configuration = vscode.workspace.getConfiguration('keilUtility');
            let port = configuration.get<string>('serial.port', '').trim();
            if (!port) {
                port = (await vscode.window.showInputBox({
                    title: t('serialTitle'), prompt: t('serialPortPrompt'), placeHolder: 'COM3'
                }))?.trim() ?? '';
            }
            if (!port) return;
            let baud = configuration.get<number>('serial.baud', 115200);
            if (!Number.isInteger(baud) || baud < 300 || baud > 4_000_000) {
                const value = await vscode.window.showInputBox({
                    title: t('serialTitle'), prompt: t('serialBaudPrompt'), value: '115200'
                });
                if (!value) return;
                baud = Number(value);
            }
            try {
                const command = serialMonitorCommand({
                    port, baud,
                    command: configuration.get<string>('serial.command', DEFAULT_SERIAL_COMMAND)
                });
                const terminal = vscode.window.createTerminal({
                    name: t('serialTitle'), cwd: dirname(selected.project.path)
                });
                terminal.show();
                terminal.sendText(command, true);
            } catch (error) {
                if (error instanceof SerialMonitorError) {
                    void vscode.window.showWarningMessage(t(error.key));
                    return;
                }
                logError(error);
            }
        }));
        context.subscriptions.push(vscode.commands.registerCommand('keilUtility.buildHistory', async () => {
            const entries = await buildHistory.recent(20);
            if (!entries.length) {
                output.show(true);
                output.appendLine(`\n${t('buildHistoryTitle')}`);
                output.appendLine(t('buildHistoryEmpty'));
                return;
            }
            const picked = await vscode.window.showQuickPick(buildHistoryItems(entries.reverse(), language), {
                title: t('buildHistoryTitle'),
                placeHolder: t('buildHistoryPick')
            });
            if (!picked) return;
            output.show(true);
            output.appendLine(`\n${t('buildHistoryTitle')}`);
            output.appendLine(`${picked.label} — ${picked.description}`);
            output.appendLine(picked.entry.projectPath);
            output.appendLine(picked.detail);
        }));
        context.subscriptions.push(vscode.commands.registerCommand('keilUtility.compareBuilds', async () => {
            const selected = current();
            if (!selected) {
                void vscode.window.showInformationMessage(t('operationNoTarget'));
                return;
            }
            const { project, target } = selected;
            const title = `${t('buildHistoryCompare')} · ${basename(project.path)} · ${target.name}`;
            const choices = await buildHistory.comparisonChoices(project.path, target.name);
            if (!choices.newer.length) {
                void vscode.window.showInformationMessage(t('buildHistoryNoPair', `${project.path} · ${target.name}`));
                return;
            }
            const after = await vscode.window.showQuickPick(buildHistoryItems(choices.newer, language), {
                title: `${title} (1/2)`, placeHolder: t('buildHistoryNewer'), matchOnDescription: true, matchOnDetail: true
            });
            if (!after) return;
            const before = await vscode.window.showQuickPick(buildHistoryItems(choices.baselines(after.entry), language), {
                title: `${title} (2/2)`, placeHolder: t('buildHistoryOlder'), matchOnDescription: true, matchOnDetail: true
            });
            if (!before) return;
            output.appendLine(`\n${formatBuildComparison(before, after, language)}`);
            output.show(true);
        }));
    } catch (error) {
        logError(error);
    } finally {
        await cppSync;
        busy = false;
        update();
        resumeBackgroundWork();
    }
    }
}
