import * as vscode from 'vscode';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { isDeepStrictEqual } from 'util';
import { ensureElfArtifact, fingerprintFirmware, generatedElfPath, publishFirmwareCopy, readFirmware, sameFirmware,
    type FirmwareFile } from './artifacts';
import { keilPathKey, KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import { createDebugConfiguration, debugArtifactToCheck, debuggerExtensionId, DebugConfigurationExtras, DebugConnectionContext, DebugRequest,
    DebugSelection, effectiveDebugConfiguration, LaunchDebugProfile, ProbeServer, pyOcdExecutableForPython,
    resolveDebugSelection, SavedDebugProfile, savedDebugSelection, supportedDebugConfigurations } from './debugConfig';
import { confirmOperation } from './projectCommands';
import { DebugExportError, readDebugExport, writeDebugExport } from './debugExport';
import { isCortexTarget } from './domain/commandKinds';
import { detectRtos } from './features/rtosDetect';
import { pyOcdTargetId } from './flashCommands';
import { assertArmElf, isOpenOcdConfigFile, openOcdConfigFiles, openOcdTargetCompatible, openOcdTransportSelection,
    quoteOpenOcdWord, suggestOpenOcdTargetConfig } from './nativeFlash';
import { assertProjectSnapshot, ProjectConflict, readProjectSnapshot, type ProjectSnapshot } from './projectFiles';
import { TextKey } from './strings';

type Text = (key: TextKey, value?: string) => string;

type SvdResolver = (device: string) => Promise<string | undefined>;
let svdResolver: SvdResolver | undefined;

/** Installed by the extension host once CMSIS pack roots are known. */
export function setSvdResolver(resolver: SvdResolver | undefined): void {
    svdResolver = resolver;
}

async function svdFileFor(target: KeilTarget): Promise<string | undefined> {
    const device = target.device?.trim();
    if (!device || !svdResolver) return undefined;
    try {
        return await svdResolver(device);
    } catch {
        return undefined;
    }
}

function readDebugSetting<T>(configuration: unknown, key: string, fallback: T): T {
    const config = configuration as {
        get?: (key: string, fallback: T) => T;
        inspect?: (key: string) => { workspaceValue?: T; globalValue?: T } | undefined;
    };
    if (typeof config.get === 'function') return config.get(key, fallback);
    const inspected = config.inspect?.(key);
    return inspected?.workspaceValue ?? inspected?.globalValue ?? fallback;
}

function debugConfigurationExtras(): DebugConfigurationExtras {
    const configuration = vscode.workspace.getConfiguration('keilUtility');
    const entry = readDebugSetting<unknown>(configuration, 'debug.runToEntryPoint', '');
    const runToEntryPoint = typeof entry === 'string' ? entry.trim() : '';
    const enabled = readDebugSetting<unknown>(configuration, 'debug.swo.enabled', false) === true;
    const cpuFrequency = readDebugSetting<unknown>(configuration, 'debug.swo.cpuFrequency', 0);
    const swoFrequency = readDebugSetting<unknown>(configuration, 'debug.swo.swoFrequency', 0);
    const source = readDebugSetting<unknown>(configuration, 'debug.swo.source', 'probe');
    const rawCmsisDapBackend = readDebugSetting<unknown>(configuration, 'debug.openocdCmsisDapBackend', '');
    const openocdCmsisDapBackend = rawCmsisDapBackend === 'hid' || rawCmsisDapBackend === 'usb_bulk'
        ? rawCmsisDapBackend : undefined;
    const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
    return {
        ...(runToEntryPoint && { runToEntryPoint }),
        ...(openocdCmsisDapBackend && { openocdCmsisDapBackend }),
        ...(enabled && positive(cpuFrequency) && positive(swoFrequency) && typeof source === 'string' && {
            swoConfig: { enabled: true, cpuFrequency, swoFrequency, source: source.trim() || 'probe' }
        })
    };
}

async function awaitUnlessCancelled<T>(operation: PromiseLike<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (!signal) return Promise.resolve(operation);
    if (signal.aborted) return undefined;
    let abort: (() => void) | undefined;
    const cancelled = new Promise<undefined>(resolve => {
        abort = () => resolve(undefined);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
    });
    try {
        return await Promise.race([Promise.resolve(operation), cancelled]);
    } finally {
        if (abort) signal.removeEventListener('abort', abort);
    }
}

export interface TargetDebugStatus {
    profile?: string;
    source?: 'folder' | 'workspace' | 'probe';
    issue?: 'extension' | 'configuration' | 'artifact';
    reason?: string;
}

type DebugResult = 'started' | 'cancelled' | 'failed' | 'build';

async function available(uri: vscode.Uri, signal?: AbortSignal): Promise<boolean> {
    return awaitUnlessCancelled(vscode.workspace.fs.stat(uri), signal)
        .then(stat => !!stat && !!(stat.type & vscode.FileType.File), () => false);
}

function launchProfiles(folder: vscode.WorkspaceFolder | undefined, request: DebugRequest): LaunchDebugProfile[] {
    const config = vscode.workspace.getConfiguration('launch', folder?.uri).inspect<unknown[]>('configurations');
    const hasWorkspaceFile = !!vscode.workspace.workspaceFile;
    const folderConfigs = folder && (config?.workspaceFolderValue ?? (hasWorkspaceFile ? undefined : config?.workspaceValue));
    const workspaceConfigs = hasWorkspaceFile ? config?.workspaceValue : undefined;
    return [
        ...supportedDebugConfigurations(Array.isArray(folderConfigs) ? folderConfigs : [], request)
            .map(configuration => ({ scope: 'folder' as const, configuration })),
        ...supportedDebugConfigurations(Array.isArray(workspaceConfigs) ? workspaceConfigs : [], request)
            .map(configuration => ({ scope: 'workspace' as const, configuration }))
    ];
}

function binding(project: KeilProjectDocument, target: KeilTarget, request: DebugRequest, state: vscode.Memento) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.path));
    const directory = dirname(project.path);
    const key = `keilUtility.debugBinding:${JSON.stringify([keilPathKey(project.path), target.name, request])}`;
    const saved = state.get<unknown>(key) ?? state.get<unknown>(`keilUtility.debug:${project.path}:${target.name}:${request}`);
    const entries = () => launchProfiles(folder, request).filter(({ configuration }) => {
        const effective = effectiveDebugConfiguration(configuration);
        if (effective.executable !== debugElfVariable) return true;
        const bound = folder && editorDebugTarget(effective, folder.uri.fsPath);
        return bound && keilPathKey(bound.path) === keilPathKey(project.path) && bound.name === target.name;
    });
    return {
        folder, directory, request, saved,
        entries,
        resolve: (selection: DebugSelection, profiles?: readonly LaunchDebugProfile[]) => resolveDebugSelection(selection,
            selection.kind === 'probe' ? [] : profiles ?? entries(), request, target.executable, directory),
        save: (selection: DebugSelection) => state.update(key, selection)
    };
}

export function readTargetDebugConfiguration(project: KeilProjectDocument, target: KeilTarget, request: DebugRequest,
    state: vscode.Memento): vscode.DebugConfiguration | undefined {
    const current = binding(project, target, request, state);
    const selection = savedDebugSelection(current.saved, request);
    return selection ? current.resolve(selection)?.configuration : undefined;
}

const servers: Record<ProbeServer, string> = { jlink: 'J-Link', openocd: 'OpenOCD', pyocd: 'pyOCD' };

export function isCortexDebugServer(value: unknown): value is ProbeServer {
    return typeof value === 'string' && Object.hasOwn(servers, value);
}

function serverName(configuration: vscode.DebugConfiguration): string | undefined {
    const server: unknown = effectiveDebugConfiguration(configuration).servertype;
    return typeof server === 'string' && server.trim() ? isCortexDebugServer(server) ? servers[server] : server : undefined;
}

function targetArtifactCheck(configuration: vscode.DebugConfiguration, target: KeilTarget) {
    const check = debugArtifactToCheck(configuration);
    return {
        check,
        activeArtifact: check.kind === 'file' && !!target.executable && keilPathKey(check.path) === keilPathKey(target.executable)
    };
}

export function readTargetDebugStatus(project: KeilProjectDocument, target: KeilTarget, request: DebugRequest,
    state: vscode.Memento, artifacts: readonly string[], t: Text): TargetDebugStatus {
    if (!vscode.extensions.getExtension(debuggerExtensionId)) return { issue: 'extension', reason: t('missingCortex') };
    const current = binding(project, target, request, state);
    const selection = savedDebugSelection(current.saved, request);
    const resolved = selection && current.resolve(selection);
    if (!resolved || !selection) return {
        issue: 'configuration', reason: t(current.saved === undefined ? 'debugProfileRequired' : 'debugProfileUnavailable')
    };
    const { configuration } = resolved;
    const profile = selection.kind === 'launch' ? configuration.name : serverName(configuration) ?? configuration.name;
    const source = selection.kind === 'launch' ? selection.scope : 'probe';
    const { check, activeArtifact } = targetArtifactCheck(configuration, target);
    if (check.kind === 'missing') return { profile, source, issue: 'configuration', reason: t('missingArtifact') };
    if (check.kind === 'file') {
        if (artifacts.some(path => keilPathKey(path) === keilPathKey(check.path))) return { profile, source };
        if (activeArtifact) return { profile, source, issue: 'artifact', reason: t('missingArtifact') };
    }
    return { profile, source, reason: t('debugArtifactUnverified') };
}

async function chooseExecutable(target: KeilTarget, directory: string, t: Text, signal?: AbortSignal): Promise<{
    path: string; artifact: SavedDebugProfile['artifact'];
} | undefined> {
    if (target.executable) {
        const use = { label: t('useArtifact', basename(target.executable)), description: target.executable };
        const other = { label: t('pickArtifact'), description: '' };
        const result = await awaitUnlessCancelled(vscode.window.showQuickPick([use, other], {
            placeHolder: t('selectArtifact')
        }), signal);
        if (!result || result === use) {
            return result ? { path: target.executable, artifact: 'target' } : undefined;
        }
    }
    const file = (await awaitUnlessCancelled(vscode.window.showOpenDialog({
        title: t('selectArtifact'), defaultUri: vscode.Uri.file(directory),
        canSelectFiles: true, canSelectMany: false, filters: { [t('artifactType')]: ['axf', 'elf', 'out'] }
    }), signal))?.[0];
    return file?.scheme === 'file' ? { path: file.fsPath, artifact: 'custom' } : undefined;
}

async function configure(cwd: string, target: KeilTarget, request: DebugRequest, t: Text,
    connection?: DebugConnectionContext, signal?: AbortSignal): Promise<SavedDebugProfile | undefined> {
    const executable = await chooseExecutable(target, cwd, t, signal);
    if (signal?.aborted) return;
    if (!executable) {
        return;
    }
    const base = { targetName: target.name, cwd, executable: executable.path, request };
    const svdFile = await svdFileFor(target);
    if (signal?.aborted) return;
    const rtos = detectRtos(target);
    const profile = (configuration: vscode.DebugConfiguration): SavedDebugProfile =>
        ({ configuration, artifact: executable.artifact });
    const picked = await awaitUnlessCancelled(vscode.window.showQuickPick(Object.entries(servers)
        .map(([server, label]) => ({ label, server: server as ProbeServer })), { placeHolder: t('pickProbe') }), signal);
    if (signal?.aborted) return;
    let reuse = false;
    if (picked && connection && (!connection.backend || connection.backend === picked.server) &&
        (connection.probe?.trim() || connection.target?.trim() || (connection.configFiles?.length ?? 0) >= 2)) {
        const choice = await awaitUnlessCancelled(vscode.window.showQuickPick([
            { label: t('debugReuseFlash'), reuse: true,
                description: [connection.backend, connection.target, connection.probe].filter(Boolean).join(' · ') },
            { label: t('debugSeparateConnection'), reuse: false }
        ], { placeHolder: t('debugConnectionChoice') }), signal);
        if (signal?.aborted) return;
        if (!choice) return;
        reuse = choice.reuse;
    }
    if (picked?.server === 'pyocd') {
        const python = connection?.python?.trim();
        if (python) {
            const executable = pyOcdExecutableForPython(python);
            if (!executable) {
                void vscode.window.showWarningMessage(t('flashPythonPath'));
                return;
            }
            const exists = await available(vscode.Uri.file(executable), signal);
            if (signal?.aborted) return;
            if (!exists) {
                void vscode.window.showWarningMessage(t('debugPyOcdExecutableMissing', executable));
                return;
            }
        }
        const targetId = (await awaitUnlessCancelled(vscode.window.showInputBox({
            prompt: t('pyocdTarget'), value: reuse ? connection?.target || target.device : target.device
        }), signal))?.trim();
        if (signal?.aborted) return;
        if (targetId) {
            return profile(createDebugConfiguration({
                ...base, server: 'pyocd', targetId, python, ...(svdFile && { svdFile }), ...(rtos && { rtos }), ...debugConfigurationExtras(),
                ...(reuse && connection?.probe?.trim() && { probe: connection.probe.trim() })
            }));
        }
    } else if (picked?.server === 'jlink') {
        const value = (await awaitUnlessCancelled(vscode.window.showInputBox({
            prompt: t('probeDevice'), value: reuse ? connection?.target || target.device : target.device
        }), signal))?.trim();
        if (signal?.aborted) return;
        if (value) {
            return profile(createDebugConfiguration({
                ...base, server: 'jlink', device: value, ...(svdFile && { svdFile }), ...(rtos && { rtos }), ...debugConfigurationExtras(),
                ...(reuse && { probe: connection?.probe, transport: connection?.transport, speed: connection?.speed })
            }));
        }
    } else if (picked?.server === 'openocd') {
        if (reuse && (connection?.configFiles?.length ?? 0) >= 2) {
            return profile(createDebugConfiguration({
                ...base, server: 'openocd', configFiles: connection!.configFiles!, ...(svdFile && { svdFile }), ...(rtos && { rtos }), ...debugConfigurationExtras(),
                probe: connection!.probe, transport: connection!.transport, speed: connection!.speed,
                adapter: connection!.adapter, interfaceConfig: connection!.interfaceConfig, serverpath: connection!.serverpath
            }));
        }
        const files = await awaitUnlessCancelled(vscode.window.showOpenDialog({
            title: t('openOcdFiles'), defaultUri: vscode.Uri.file(cwd), canSelectFiles: true, canSelectMany: true,
            filters: { [t('cfgFiles')]: ['cfg'] }
        }), signal);
        if (signal?.aborted) return;
        if (files?.length && files.every(file => file.scheme === 'file')) {
            return profile(createDebugConfiguration({ ...base, server: 'openocd', configFiles: files.map(file => file.fsPath),
                ...(svdFile && { svdFile }), ...(rtos && { rtos }), ...debugConfigurationExtras() }));
        }
    }
}

async function requireDebugger(t: Text, signal?: AbortSignal) {
    if (signal?.aborted) return false;
    if (vscode.extensions.getExtension(debuggerExtensionId)) return true;
    const action = t('extensionDetails');
    if (await awaitUnlessCancelled(vscode.window.showWarningMessage(t('missingCortex'), action), signal) !== action ||
        signal?.aborted) {
        return false;
    }
    await awaitUnlessCancelled(vscode.commands.executeCommand('extension.open', debuggerExtensionId), signal);
    return false;
}

async function chooseProfile(current: ReturnType<typeof binding>, target: KeilTarget, t: Text, reason?: string,
    connection?: DebugConnectionContext, signal?: AbortSignal):
    Promise<DebugSelection | undefined> {
    type Item = vscode.QuickPickItem & ({ action: 'select'; selection: DebugSelection } |
        { action: 'new' } | { action: 'open'; uri: vscode.Uri });
    const entries = current.entries();
    const options = entries.flatMap<Item>(({ scope, configuration }) => {
        const selection: DebugSelection = { kind: 'launch', scope, name: configuration.name };
        if (!current.resolve(selection, entries)) return [];
        const location = scope === 'folder' ? 'launch.json' : vscode.workspace.workspaceFile &&
            basename(vscode.workspace.workspaceFile.path);
        const description = [serverName(configuration), location].filter(Boolean).join(' · ');
        return [{ label: configuration.name, description, action: 'select', selection }];
    });
    options.push({ label: t('newDebug'), action: 'new' });
    if (current.folder) {
        const uri = vscode.Uri.joinPath(current.folder.uri, '.vscode', 'launch.json');
        if (await available(uri, signal)) options.push({ label: t('debugOpenLaunch'), action: 'open', uri });
        if (signal?.aborted) return;
    }
    const title = t(current.request === 'launch' ? 'debugLaunch' : 'debugAttach');
    const chosen: Item | undefined = await awaitUnlessCancelled(vscode.window.showQuickPick(options, {
        title, placeHolder: reason ?? t('pickDebug')
    }), signal);
    if (signal?.aborted) return;
    if (chosen?.action === 'select') return chosen.selection;
    if (chosen?.action === 'open') {
        const document = await awaitUnlessCancelled(vscode.workspace.openTextDocument(chosen.uri), signal);
        if (!document || signal?.aborted) return;
        await awaitUnlessCancelled(vscode.window.showTextDocument(document), signal);
        return;
    }
    if (chosen?.action === 'new') {
        const profile = await configure(current.directory, target, current.request, t, connection, signal);
        if (signal?.aborted) return;
        return profile && { kind: 'probe', profile };
    }
}

export async function configureTargetDebug(project: KeilProjectDocument, target: KeilTarget, request: DebugRequest,
    state: vscode.Memento, t: Text, beforeSave: () => Promise<void>, connection?: DebugConnectionContext): Promise<void> {
    if (!await requireDebugger(t)) return;
    const current = binding(project, target, request, state);
    const chosen = await chooseProfile(current, target, t, undefined, connection);
    if (!chosen) return;
    await beforeSave();
    if (!current.resolve(chosen)) {
        void vscode.window.showWarningMessage(t('debugProfileChanged'));
        return;
    }
    await current.save(chosen);
}

class DebugExportStateError extends Error {
    constructor(readonly key: TextKey) {
        super(key);
    }
}

export async function exportTargetDebugProfile(project: KeilProjectDocument, target: KeilTarget, request: DebugRequest,
    state: vscode.Memento, t: Text, beforeWrite: () => Promise<void>, beforeCommit?: () => void): Promise<void> {
    if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(t('editTrust'));
        return;
    }
    const current = binding(project, target, request, state);
    if (!current.folder || current.folder.uri.scheme !== 'file') {
        void vscode.window.showWarningMessage(t('debugExportLocal'));
        return;
    }
    const selected = savedDebugSelection(current.saved, request);
    const resolved = selected && current.resolve(selected);
    if (!selected || !resolved) {
        void vscode.window.showWarningMessage(t(current.saved === undefined ? 'debugProfileRequired' : 'debugProfileUnavailable'));
        return;
    }
    const selection = structuredClone(selected);
    const configuration = structuredClone(resolved.configuration);
    const folder = current.folder.uri;
    const checkSelection = () => {
        if (!vscode.workspace.isTrusted) throw new DebugExportStateError('editTrust');
        const latest = binding(project, target, request, state);
        const latestSelection = savedDebugSelection(latest.saved, request);
        if (latest.folder?.uri.toString() !== folder.toString() ||
            !isDeepStrictEqual(latestSelection, selection) ||
            !latestSelection || !isDeepStrictEqual(latest.resolve(latestSelection)?.configuration, configuration)) {
            throw new DebugExportStateError('debugProfileChanged');
        }
    };
    await exportDebugConfiguration(folder, request, target.name, configuration, t, async () => {
        checkSelection();
        await beforeWrite();
        checkSelection();
    }, () => {
        checkSelection();
        beforeCommit?.();
    });
}

async function exportDebugConfiguration(folder: vscode.Uri, request: DebugRequest, targetName: string,
    configuration: vscode.DebugConfiguration, t: Text, beforeWrite: () => Promise<void>, beforeCommit: () => void): Promise<void> {
    try {
        const document = await readDebugExport(folder);
        const names = new Set(document.names);
        const preferred = `Keil Utilities: ${targetName} (${request})`;
        let suggested = preferred;
        for (let suffix = 2; names.has(suggested); suffix++) suggested = `${preferred} (${suffix})`;
        const validateInput = (value: string): string | undefined => {
            const name = value.trim();
            if (!name || /[\u0000-\u001f\u007f]/.test(value)) return t('debugExportNameInvalid');
            if (names.has(name)) return t('debugExportDuplicate', name);
            return undefined;
        };
        const entered = await vscode.window.showInputBox({
            title: t(request === 'launch' ? 'debugExportLaunch' : 'debugExportAttach'),
            prompt: t('debugExportName'), value: suggested, validateInput
        });
        if (entered === undefined) return;
        const invalid = validateInput(entered);
        if (invalid) {
            void vscode.window.showErrorMessage(invalid);
            return;
        }
        await writeDebugExport(document, { ...configuration, name: entered.trim() }, beforeWrite, beforeCommit);
        void vscode.window.showInformationMessage(t('debugExported', document.uri.fsPath));
    } catch (error) {
        reportDebugExportError(error, t);
    }
}

function reportDebugExportError(error: unknown, t: Text) {
    if (error instanceof DebugExportStateError) {
        void vscode.window.showWarningMessage(t(error.key));
    } else if (error instanceof DebugExportError) {
        const keys: Record<DebugExportError['problem'], TextKey> = {
            invalid: 'debugExportInvalid', dirty: 'debugExportDirty',
            changed: 'debugExportChanged', duplicate: 'debugExportDuplicate'
        };
        const key = keys[error.problem];
        void vscode.window.showErrorMessage(error.problem === 'invalid' || error.problem === 'duplicate'
            ? t(key, error.value) : t(key));
    } else {
        throw error;
    }
}

async function missingArtifact(configuration: vscode.DebugConfiguration, signal?: AbortSignal) {
    const check = debugArtifactToCheck(configuration);
    if (check.kind === 'missing') return true;
    if (check.kind === 'file') return !await available(vscode.Uri.file(check.path), signal);
    return false;
}

async function recoverArtifact(t: Text, canBuild: boolean, signal?: AbortSignal):
    Promise<'configure' | 'build' | 'cancelled'> {
    const configure = t('debugConfigure');
    const build = t('debugBuildNow');
    const result = await awaitUnlessCancelled(vscode.window.showWarningMessage(t('missingArtifact'),
        ...(canBuild ? [build, configure] : [configure])), signal);
    if (signal?.aborted) return 'cancelled';
    return result === build ? 'build' : result === configure ? 'configure' : 'cancelled';
}

export async function startTargetDebug(project: KeilProjectDocument, target: KeilTarget, request: DebugRequest,
    state: vscode.Memento, t: Text, beforeStart: () => Promise<void>, canBuild = false,
    connection?: DebugConnectionContext, signal?: AbortSignal, confirm = true,
    initialSelection?: DebugSelection): Promise<DebugResult> {
    if (signal?.aborted || !await requireDebugger(t, signal) || signal?.aborted) return 'cancelled';
    const current = binding(project, target, request, state);
    let selected = initialSelection ?? savedDebugSelection(current.saved, request);
    let needsSave = !!initialSelection;
    let choiceReason = current.saved === undefined ? undefined : t('debugProfileUnavailable');
    for (;;) {
        if (signal?.aborted) return 'cancelled';
        let resolved = selected && current.resolve(selected);
        if (!selected || !resolved) {
            selected = await chooseProfile(current, target, t, choiceReason, connection, signal);
            if (!selected || signal?.aborted) return 'cancelled';
            resolved = current.resolve(selected);
            if (!resolved) {
                void vscode.window.showWarningMessage(t('debugProfileChanged'));
                return 'cancelled';
            }
            needsSave = true;
        }
        const { configuration } = resolved;
        const { activeArtifact } = targetArtifactCheck(configuration, target);
        const missing = await missingArtifact(configuration, signal);
        if (signal?.aborted) return 'cancelled';
        if (missing) {
            const recover = await recoverArtifact(t, canBuild && activeArtifact, signal);
            if (signal?.aborted) return 'cancelled';
            if (recover === 'build') {
                if (needsSave) {
                    await current.save(selected);
                    if (signal?.aborted) return 'cancelled';
                }
                return 'build';
            }
            if (recover !== 'configure') return 'cancelled';
            selected = undefined;
            needsSave = false;
            choiceReason = undefined;
            continue;
        }
        const settings = effectiveDebugConfiguration(configuration);
        const proceed = t(request === 'attach' ? 'attach' : 'debug');
        const detail = [`${t(request === 'attach' ? 'debugAttach' : 'debugLaunch')}: ${configuration.name}`];
        const server = serverName(configuration);
        if (server) detail.push(server);
        if (typeof settings.executable === 'string') detail.push(t('debugArtifact', settings.executable));
        const loads = Array.isArray(settings.loadFiles) && settings.loadFiles.length;
        if (loads) detail.push(t('debugConfiguredLoads', settings.loadFiles.join(', ')));
        const warning = request === 'launch' || settings.preLaunchTask || loads ? t('debugMayFlash') : undefined;
        if (confirm) {
            const confirmed = await awaitUnlessCancelled(confirmOperation(t('debugConfirm', target.name), proceed,
                t('cancelOperation'), detail.join(' · '), warning), signal);
            if (!confirmed || signal?.aborted) return 'cancelled';
        }
        const disappeared = await missingArtifact(configuration, signal);
        if (signal?.aborted) return 'cancelled';
        if (disappeared) {
            const recover = await recoverArtifact(t, canBuild && activeArtifact, signal);
            if (signal?.aborted) return 'cancelled';
            if (recover === 'build') {
                if (needsSave) {
                    await current.save(selected);
                    if (signal?.aborted) return 'cancelled';
                }
                return 'build';
            }
            if (recover !== 'configure') return 'cancelled';
            selected = undefined;
            needsSave = false;
            choiceReason = undefined;
            continue;
        }
        await awaitUnlessCancelled(beforeStart(), signal);
        if (signal?.aborted) return 'cancelled';
        if (!isDeepStrictEqual(current.resolve(selected)?.configuration, configuration)) {
            void vscode.window.showWarningMessage(t('debugProfileChanged'));
            return 'cancelled';
        }
        if (needsSave) {
            await current.save(selected);
            if (signal?.aborted) return 'cancelled';
        }
        if (signal?.aborted) return 'cancelled';
        return await vscode.debug.startDebugging(current.folder, configuration) ? 'started' : 'failed';
    }
}

/** Builds a cortex-debug configuration from the current flash profile and starts it without a wizard. */
export async function startTargetDebugQuick(project: KeilProjectDocument, target: KeilTarget, request: DebugRequest,
    state: vscode.Memento, t: Text, beforeStart: () => Promise<void>, canBuild = false,
    connection?: DebugConnectionContext, signal?: AbortSignal): Promise<DebugResult> {
    if (!await requireDebugger(t, signal) || signal?.aborted) return 'cancelled';
    if (!connection?.backend) {
        void vscode.window.showWarningMessage(t('debugQuickNeedsProbe'));
        return 'cancelled';
    }
    if (target.executableDisabled || !target.executable) {
        void vscode.window.showWarningMessage(t('missingArtifact'));
        return 'cancelled';
    }
    const base = { targetName: target.name, cwd: dirname(project.path), executable: target.executable, request };
    const svdFile = await svdFileFor(target);
    if (signal?.aborted) return 'cancelled';
    const rtos = detectRtos(target);
    let configuration: vscode.DebugConfiguration;
    try {
        if (connection.backend === 'pyocd') {
            const python = connection.python?.trim();
            if (python) {
                const executable = pyOcdExecutableForPython(python);
                if (!executable) {
                    void vscode.window.showWarningMessage(t('flashPythonPath'));
                    return 'cancelled';
                }
                if (!await available(vscode.Uri.file(executable), signal)) {
                    void vscode.window.showWarningMessage(t('debugPyOcdExecutableMissing', executable));
                    return 'cancelled';
                }
            }
            const targetId = connection.target?.trim() || target.device?.trim().toLowerCase();
            if (!targetId) {
                void vscode.window.showWarningMessage(t('debugQuickNeedsProbe'));
                return 'cancelled';
            }
            configuration = {
                ...createDebugConfiguration({ ...base, server: 'pyocd', targetId, ...(svdFile && { svdFile }), ...(rtos && { rtos }), ...debugConfigurationExtras(),
                    ...(connection.probe?.trim() && { probe: connection.probe.trim() }), ...(python && { python }) }),
                serverArgs: ['--no-wait', '-O', 'auto_unlock=false'],
                overrideGDBServerStartedRegex: 'GDB server (?:started (?:at|on)|listening on) port'
            };
        } else if (connection.backend === 'openocd') {
            const configFiles = connection.configFiles ?? [];
            if (configFiles.length < 2) {
                void vscode.window.showWarningMessage(t('debugQuickNeedsProbe'));
                return 'cancelled';
            }
            if (connection.serverpath && !await available(vscode.Uri.file(connection.serverpath), signal)) {
                void vscode.window.showWarningMessage(t('flashNativeToolPath'));
                return 'cancelled';
            }
            configuration = createDebugConfiguration({ ...base, server: 'openocd', configFiles, ...(svdFile && { svdFile }), ...(rtos && { rtos }), ...debugConfigurationExtras(),
                ...(connection.probe?.trim() && { probe: connection.probe.trim() }), adapter: connection.adapter,
                interfaceConfig: connection.interfaceConfig, transport: connection.transport, speed: connection.speed,
                serverpath: connection.serverpath });
        } else {
            const device = connection.target?.trim() || target.device?.trim();
            if (!device) {
                void vscode.window.showWarningMessage(t('debugQuickNeedsProbe'));
                return 'cancelled';
            }
            configuration = createDebugConfiguration({ ...base, server: 'jlink', device, ...(svdFile && { svdFile }), ...(rtos && { rtos }), ...debugConfigurationExtras(),
                ...(connection.probe?.trim() && { probe: connection.probe.trim() }),
                transport: connection.transport, speed: connection.speed });
        }
    } catch (error) {
        void vscode.window.showWarningMessage(error instanceof Error ? error.message : t('debugQuickNeedsProbe'));
        return 'cancelled';
    }
    const current = binding(project, target, request, state);
    const selection: DebugSelection = { kind: 'probe', profile: { configuration, artifact: 'target' } };
    if (!current.resolve(selection)) {
        void vscode.window.showWarningMessage(t('debugProfileChanged'));
        return 'cancelled';
    }
    return startTargetDebug(project, target, request, state, t, beforeStart, canBuild, connection, signal, false, selection);
}

const debugVariableStart = '${';
export const debugElfCommand = 'keilUtility.resolveDebugElf';
const debugElfVariable = '${command:' + debugElfCommand + '}';

function hasUnresolvedDebugText(value: string): boolean {
    return value.includes(debugVariableStart) || /[\u0000-\u001f\u007f]/.test(value);
}

// Keep ordinary names readable without letting literal project metadata become VS Code variables.
function encodeDebugBindingText(value: string): string {
    return value.replace(/%|\$(?=\{)|[\u0000-\u001f\u007f]/g, character => encodeURIComponent(character));
}

export function debugEditorExecutable(target: KeilTarget): string | undefined {
    const file = target.executableDisabled ? undefined : target.executable;
    return file && isAbsolute(file) && !hasUnresolvedDebugText(file) ? file : undefined;
}

function editorDebugBinding(configuration: Record<string, unknown>): Record<string, unknown> | undefined {
    const value = configuration.keilUtility;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function editorDebugRoot(configuration: Record<string, unknown>) {
    return editorDebugBinding(configuration)?.workspaceFolder ?? configuration.keilUtilityWorkspaceFolder;
}

function editorDebugTarget(configuration: Record<string, unknown>, root: string) {
    try {
        const binding = editorDebugBinding(configuration);
        const decode = (text: unknown) => typeof text === 'string' && !hasUnresolvedDebugText(text)
            ? decodeURIComponent(text) : undefined;
        const value: unknown = binding
            ? [decode(binding.project), decode(binding.target), decode(binding.device)]
            // Existing launch.json entries use the original workspace property and encoded tuple.
            : typeof configuration.keilUtilityTarget === 'string'
                ? JSON.parse(decodeURIComponent(configuration.keilUtilityTarget)) : undefined;
        if (!Array.isArray(value) || value.length !== 3) return;
        const [file, name, device] = value;
        if (typeof file !== 'string' || typeof name !== 'string' || !name || typeof device !== 'string' ||
            isAbsolute(file) || /[:\u0000-\u001f\u007f]/.test(file) || !/\.uvprojx?$/i.test(file)) return;
        const path = resolve(root, file);
        const fromRoot = relative(root, path);
        if (!fromRoot || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) return;
        return { path, name, device };
    } catch {
        return undefined;
    }
}

const preparedEditorOpenOcdImages = new Map<string, FirmwareFile>();

function openOcdDebugElfPath(storage: string, digest: string) {
    // Some Windows OpenOCD distributions use legacy file APIs. Prefer a short ASCII path.
    const candidates = [join(storage, 'dbg', `${digest}.elf`), join(tmpdir(), 'keil-debug-elf', `${digest}.elf`)];
    return candidates.find(path => process.platform !== 'win32'
        || (/^[\x00-\x7f]*$/.test(path) && Buffer.byteLength(path, 'utf8') < 260))
        ?? candidates.find(path => process.platform !== 'win32' || Buffer.byteLength(path, 'utf8') < 260);
}

function editorDebugImageKey(configuration: Record<string, unknown>, root: string, path: string) {
    const bound = editorDebugTarget(configuration, root);
    if (bound && typeof configuration.name === 'string') {
        return JSON.stringify([keilPathKey(root), keilPathKey(bound.path), bound.name, bound.device,
            configuration.name, keilPathKey(path)]);
    }
}

export async function prepareEditorOpenOcdLaunch(configuration: vscode.DebugConfiguration,
    folder: vscode.WorkspaceFolder | undefined, t: Text): Promise<vscode.DebugConfiguration | undefined> {
    const { type, request, servertype, executable, loadFiles, overrideLaunchCommands } = configuration;
    const root = editorDebugRoot(configuration);
    if (type !== 'cortex-debug' || request !== 'launch' || servertype !== 'openocd' ||
        loadFiles !== undefined || overrideLaunchCommands !== undefined ||
        typeof root !== 'string' || folder?.uri.scheme !== 'file' || keilPathKey(root) !== keilPathKey(folder.uri.fsPath) ||
        typeof executable !== 'string' || !isAbsolute(executable) || hasUnresolvedDebugText(executable)) return configuration;
    const key = editorDebugImageKey(configuration, root, executable);
    const prepared = key && preparedEditorOpenOcdImages.get(key);
    if (!prepared) return configuration;
    const current = await readFirmware(executable);
    if (!vscode.workspace.isTrusted || !sameFirmware(prepared, current)) {
        void vscode.window.showWarningMessage(t(vscode.workspace.isTrusted ? 'debugInvalidElf' : 'editTrust'));
        return;
    }
    // OpenOCD writes ELF PT_LOAD data, including Keil initializers that GDB's section-based load can miss.
    // Use the program helper's individual steps to avoid its second Tcl evaluation of the filename.
    const image = quoteOpenOcdWord(executable.replace(/\\/g, '/'));
    // A leading "-" passes raw MI to Cortex-Debug, preserving Tcl escapes inside the MI string.
    // Send a single Tcl command so OpenOCD stops at the first error even when Cortex-Debug queues MI commands.
    const monitor = [
        `monitor set ku_debug_image ${image}`,
        'if {[catch {if {![file exists $ku_debug_image]} {error {Cannot open the debug ELF}}',
        'reset init',
        'flash write_image erase $ku_debug_image 0 elf',
        'verify_image $ku_debug_image 0 elf',
        'reset halt} ku_debug_error]} {echo [format {Keil Utilities: OpenOCD debug preparation failed: %s} $ku_debug_error]',
        // Some older OpenOCD builds do not return the Tcl failure to GDB, so terminate the server on error.
        'shutdown error}',
        'unset ku_debug_image'
    ].join('; ');
    return {
        ...configuration,
        overrideLaunchCommands: [`-interpreter-exec console ${JSON.stringify(monitor)}`]
    };
}

/** VS Code resolves this variable before Cortex-Debug receives the executable. */
export async function resolveEditorDebugElf(input: unknown, storage: string, t: Text,
    ownsImage?: (snapshot: ProjectSnapshot, target: KeilTarget, source: FirmwareFile) => boolean): Promise<string | undefined> {
    if (!input || typeof input !== 'object') return;
    const config = input as Record<string, unknown>;
    const { type, request, executable, preLaunchTask } = config;
    const root = editorDebugRoot(config);
    if (type !== 'cortex-debug' || request !== 'launch' || executable !== debugElfVariable) return;
    try {
        // VS Code substitutes command variables before running preLaunchTask.
        if (preLaunchTask) throw new DebugExportStateError('debugEditorBuildBeforeLaunch');
        if (typeof root !== 'string' || !isAbsolute(root) || hasUnresolvedDebugText(root)) {
            throw new DebugExportStateError('debugExportLocal');
        }
        const bound = editorDebugTarget(config, root);
        if (!bound) throw new DebugExportStateError('debugProfileChanged');
        const project = vscode.Uri.file(bound.path);
        const checkWorkspace = () => {
            if (!vscode.workspace.isTrusted) throw new DebugExportStateError('editTrust');
            if (!vscode.workspace.workspaceFolders?.some(folder =>
                folder.uri.scheme === 'file' && keilPathKey(folder.uri.fsPath) === keilPathKey(root))) {
                throw new DebugExportStateError('debugExportLocal');
            }
        };
        checkWorkspace();
        const snapshot = await readProjectSnapshot(project.fsPath);
        const target = snapshot.project.targets.find(entry => entry.name === bound.name);
        if (!target || (target.device?.trim() ?? '') !== bound.device) throw new DebugExportStateError('debugProfileChanged');
        const sourcePath = target && isCortexTarget(target) && debugEditorExecutable(target);
        if (!sourcePath) throw new DebugExportStateError('debugEditorExecutable');
        const checkProject = () => {
            checkWorkspace();
            const paths = [project.fsPath, snapshot.optionsPath].map(keilPathKey);
            if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === 'file' &&
                paths.includes(keilPathKey(doc.uri.fsPath)))) throw new DebugExportStateError('projectChanged');
        };
        checkProject();
        const source = await readFirmware(sourcePath);
        if (!source) throw new DebugExportStateError('missingArtifact');
        if (snapshot.project.targets.some(entry => entry !== target && entry.executable &&
            keilPathKey(entry.executable) === keilPathKey(sourcePath)) && !ownsImage?.(snapshot, target, source)) {
            throw new DebugExportStateError('debugEditorSharedOutput');
        }
        await assertArmElf(source.path).catch(() => { throw new DebugExportStateError('debugInvalidElf'); });
        let image = source;
        const openocd = config.servertype === 'openocd';
        if (openocd || /\.axf$/i.test(source.path)) {
            const digest = await fingerprintFirmware(source);
            if (!digest) throw new DebugExportStateError('debugInvalidElf');
            const cache = join(storage, 'debug-launch', digest);
            const destination = openocd ? openOcdDebugElfPath(storage, digest) : generatedElfPath(snapshot.project, target, cache);
            if (!destination) throw new DebugExportStateError(openocd ? 'debugOpenOcdElfPathTooLong' : 'debugInvalidElf');
            let published = await readFirmware(destination);
            if (!published || await fingerprintFirmware(published) !== digest) {
                const path = openocd ? await publishFirmwareCopy(source, destination)
                    : await ensureElfArtifact(snapshot.project, target, cache, source);
                published = await readFirmware(path);
                if (!published || await fingerprintFirmware(published) !== digest) throw new DebugExportStateError('debugInvalidElf');
            }
            image = published;
        }
        await assertProjectSnapshot(snapshot);
        const [latestSource, latestImage] = await Promise.all([readFirmware(source.path), readFirmware(image.path)]);
        checkProject();
        if (!sameFirmware(source, latestSource) || !sameFirmware(image, latestImage)) throw new DebugExportStateError('debugInvalidElf');
        const key = config.servertype === 'openocd' && editorDebugImageKey(config, root, image.path);
        if (key) {
            preparedEditorOpenOcdImages.delete(key);
            preparedEditorOpenOcdImages.set(key, image);
            if (preparedEditorOpenOcdImages.size > 64) {
                const oldest = preparedEditorOpenOcdImages.keys().next().value;
                if (oldest !== undefined) preparedEditorOpenOcdImages.delete(oldest);
            }
        }
        return image.path;
    } catch (error) {
        const key = error instanceof DebugExportStateError ? error.key : error instanceof ProjectConflict
            ? 'projectChanged' : 'debugInvalidElf';
        void vscode.window.showWarningMessage(t(key));
    }
}

function debugWorkspacePath(file: string, folder: vscode.Uri): string {
    const rel = relative(folder.fsPath, file);
    if (!rel) return '${workspaceFolder}';
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return file;
    return '${workspaceFolder}/' + rel.split(sep).join('/');
}

async function editorOpenOcdOptions(target: KeilTarget, directory: string, folder: vscode.Uri, t: Text) {
    const targetConfig = suggestOpenOcdTargetConfig(target.device);
    if (targetConfig) {
        const presets = [
            { label: 'CMSIS-DAP', adapter: 'cmsis-dap' },
            { label: 'ST-Link', adapter: 'stlink' },
            { label: 'J-Link', adapter: 'jlink' }
        ] as const;
        const choice = await vscode.window.showQuickPick([
            ...presets.filter(preset => openOcdTargetCompatible(targetConfig, preset))
                .map(({ label, adapter }) => ({ label, description: targetConfig, adapter })),
            { label: t('flashCustomConfig'), adapter: undefined }
        ], { title: t('flashInterfaceConfig') });
        if (!choice) return;
        if (choice.adapter) {
            const { openocdCmsisDapBackend } = debugConfigurationExtras();
            const [interfaceFile, ...configFiles] = openOcdConfigFiles({ backend: 'openocd', adapter: choice.adapter, targetConfig });
            return { configFiles, openOCDPreConfigLaunchCommands: [
                `source [find ${quoteOpenOcdWord(interfaceFile)}]`,
                ...(choice.adapter === 'cmsis-dap' && openocdCmsisDapBackend
                    ? [`cmsis_dap_backend ${openocdCmsisDapBackend}`] : []),
                openOcdTransportSelection(choice.adapter)
            ] };
        }
    }
    const files = await vscode.window.showOpenDialog({
        title: t('openOcdFiles'), defaultUri: vscode.Uri.file(directory), canSelectFiles: true, canSelectMany: true,
        filters: { [t('cfgFiles')]: ['cfg'] }
    });
    if (!files?.length) return;
    if (files.some(file => file.scheme !== 'file' || !isAbsolute(file.fsPath) || !isOpenOcdConfigFile(file.fsPath))) {
        void vscode.window.showWarningMessage(t('flashInvalidConfig'));
        return;
    }
    return { configFiles: files.map(file => debugWorkspacePath(file.fsPath, folder)) };
}

async function editorDebugConfiguration(project: KeilProjectDocument, target: KeilTarget, folder: vscode.Uri,
    server: ProbeServer, t: Text): Promise<vscode.DebugConfiguration | undefined> {
    const executable = debugEditorExecutable(target);
    const directory = dirname(project.path);
    if (!executable || !isAbsolute(directory) || hasUnresolvedDebugText(directory)) {
        void vscode.window.showWarningMessage(t('debugEditorExecutable'));
        return;
    }
    const targetName = `${target.name} (${servers[server]})`
        .replaceAll(debugVariableStart, '$ {').replace(/[\u0000-\u001f\u007f]/g, ' ');
    const base = { ...debugConfigurationExtras(), targetName, cwd: debugWorkspacePath(directory, folder),
        executable: debugElfVariable };
    const settings = vscode.workspace.getConfiguration('keilUtility', folder);
    const toolPath = (key: string) => {
        const value = readDebugSetting<unknown>(settings, key, '');
        if (typeof value !== 'string' || !value.trim()) return undefined;
        const path = value.trim();
        if (!isAbsolute(path) || hasUnresolvedDebugText(path)) throw new DebugExportStateError('debugExportToolPath');
        return path;
    };
    if (server === 'openocd') {
        const serverpath = toolPath('openocdPath');
        const options = await editorOpenOcdOptions(target, directory, folder, t);
        return options && { ...createDebugConfiguration({ ...base, server, configFiles: options.configFiles, serverpath }),
            ...options, name: targetName };
    }
    if (server === 'jlink') {
        const valid = (device: string) => /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(device);
        let device = target.device?.trim() ?? '';
        if (!valid(device)) {
            device = (await vscode.window.showInputBox({
                title: t('probeDevice'), validateInput: value => valid(value.trim()) ? undefined : t('flashInvalidDevice')
            }))?.trim() ?? '';
        }
        return valid(device) ? { ...createDebugConfiguration({ ...base, server, device, transport: 'swd' }), name: targetName } : undefined;
    }
    const targetId = pyOcdTargetId(target.device) ?? pyOcdTargetId(await vscode.window.showInputBox({
        title: t('pyocdTarget'), validateInput: value => pyOcdTargetId(value) ? undefined : t('flashInvalidChip')
    }));
    return targetId ? {
        ...createDebugConfiguration({ ...base, server, targetId, python: toolPath('pyocdPython') }),
        name: targetName,
        serverArgs: ['--no-wait', '-O', 'auto_unlock=false'],
        overrideGDBServerStartedRegex: 'GDB server (?:started (?:at|on)|listening on) port'
    } : undefined;
}

export async function configureFlashEditorDebug(project: KeilProjectDocument, target: KeilTarget, backend: ProbeServer,
    t: Text, beforeWrite: () => Promise<void>, beforeCommit?: () => void): Promise<boolean> {
    if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(t('editTrust'));
        return false;
    }
    const currentFolder = () => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.path))?.uri;
    const folder = currentFolder();
    if (folder?.scheme !== 'file') {
        void vscode.window.showWarningMessage(t('debugExportLocal'));
        return false;
    }
    const checkFolder = () => {
        if (!vscode.workspace.isTrusted) throw new DebugExportStateError('editTrust');
        if (currentFolder()?.toString() !== folder.toString()) throw new DebugExportStateError('debugExportLocal');
    };
    try {
        const generated = await editorDebugConfiguration(project, target, folder, backend, t);
        if (!generated) return false;
        const configuration = {
            ...generated,
            keilUtility: {
                workspaceFolder: '${workspaceFolder}',
                project: encodeDebugBindingText(relative(folder.fsPath, project.path).split(sep).join('/')),
                target: encodeDebugBindingText(target.name),
                device: encodeDebugBindingText(target.device?.trim() ?? '')
            }
        };
        checkFolder();
        const document = await readDebugExport(folder);
        const check = async () => {
            checkFolder();
            await beforeWrite();
            checkFolder();
        };
        let launchName = configuration.name;
        for (let suffix = 1; ; suffix++) {
            const name = suffix === 1 ? configuration.name : `${configuration.name} (${suffix})`;
            launchName = name;
            const named = { ...configuration, name };
            const matches = document.configurations.filter(entry => entry.name === name);
            if (!matches.length) {
                await writeDebugExport(document, named, check, () => {
                    checkFolder();
                    beforeCommit?.();
                });
                break;
            }
            // JSONC objects have null prototypes; compare the data, not the prototypes.
            if (matches.length === 1 && isDeepStrictEqual(structuredClone(matches[0]), named)) {
                await check();
                break;
            }
        }
        try {
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(document.uri));
        } catch {
            // The configuration is written even if the editor can no longer reveal it.
        }
        void vscode.window.showInformationMessage(t('debugEditorLaunchReady', launchName));
        return true;
    } catch (error) {
        reportDebugExportError(error, t);
        return false;
    }
}
