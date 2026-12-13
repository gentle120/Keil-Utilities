import { dirname } from 'path';
import * as vscode from 'vscode';
import { keilPathKey, KeilTarget } from './KeilProjectDocument';
import { InvalidNativeOption } from './nativeTargetOptions';
import type { ProjectEdit, ProjectSnapshot } from './projectFiles';
import { projectSourceRoot } from './projectRoots';
import { hasIncludeDirectory, previewSettingsPath, settingsDirectory, SettingsPathKind, SettingsPathPreview } from './settingsPaths';
import { webviewDocument } from './webviewHtml';
import { Language, translate, uiStrings } from './strings';

type Settings = Extract<ProjectEdit, { kind: 'settings' }>;
export type SettingsSection = 'includePath' | 'paths' | 'memory';

export class TargetSettingsConflict extends Error {}
export class TargetSettingsBusy extends Error {}
interface SettingsSource {
    loaded(): { snapshot: ProjectSnapshot; target: KeilTarget };
    advanceSnapshot(snapshot: ProjectSnapshot): void;
    reload(): Promise<'loaded' | 'unavailable' | 'busy'>;
    save(edit: Settings): Promise<void>;
}
const panels = new Map<string, {
    panel: vscode.WebviewPanel;
    projectKey: string;
    targetName: string;
    hasDraft(): boolean;
    changed(snapshot?: ProjectSnapshot, mutedFrom?: ProjectSnapshot): void;
    focus(section: SettingsSection): void;
}>();

export function hasUnsavedBuildSettings(projectPath: string, targetName: string): boolean {
    return panels.get(`${keilPathKey(projectPath)}\0${targetName}`)?.hasDraft() ?? false;
}

function fields(input: unknown, names: string[], original?: object): Record<string, string> | undefined {
    if (!input || typeof input !== 'object') return;
    const result: Record<string, string> = {};
    for (const name of names) {
        const value = (input as Record<string, unknown>)[name];
        if (typeof value !== 'string') return;
        const current = (original as Record<string, unknown> | undefined)?.[name];
        result[name] = value === current ? value : value.trim();
    }
    return result;
}

function sameContent(a: ProjectSnapshot, b: ProjectSnapshot): boolean {
    return keilPathKey(a.project.path) === keilPathKey(b.project.path) && a.projectBytes.equals(b.projectBytes) &&
        (a.optionsBytes && b.optionsBytes ? a.optionsBytes.equals(b.optionsBytes) : a.optionsBytes === b.optionsBytes);
}

export function notifyTargetSettings(snapshot?: ProjectSnapshot, activeTarget?: string, mutedFrom?: ProjectSnapshot) {
    const projectKey = snapshot && keilPathKey(snapshot.project.path);
    for (const entry of panels.values()) {
        entry.changed(entry.projectKey === projectKey && entry.targetName === activeTarget ? snapshot : undefined, mutedFrom);
    }
}

export function showTargetSettings(extension: vscode.Uri, language: Language, source: SettingsSource,
    section?: SettingsSection): void {
    const { snapshot, target: initialTarget } = source.loaded();
    const projectKey = keilPathKey(snapshot.project.path);
    const key = `${projectKey}\0${initialTarget.name}`;
    const existing = panels.get(key);
    if (existing) {
        existing.panel.reveal();
        if (section) existing.focus(section);
        return;
    }
    const t = (key: Parameters<typeof translate>[1]) => translate(language, key);
    const panel = vscode.window.createWebviewPanel('keilUtility.settings', `${t('targetSettings')} · ${initialTarget.name}`,
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
        { enableScripts: true, retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(extension, 'out', 'webview')] });
    panel.iconPath = vscode.Uri.joinPath(extension, 'res', 'icon', 'keil-utility-muted.svg');
    const webview = panel.webview;
    const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extension, 'out', 'webview', ...file.split('/'))).toString();
    let busy = false;
    let browsing = false;
    let ready = false;
    let disposed = false;
    let dirty = false;
    let draftVersion = 0;
    let latest: ProjectSnapshot | undefined = snapshot;
    let needsSync = false;
    let deferred: object[] = [];
    let previewRevision = -1;
    let pathEntries = new Map<string, SettingsPathPreview[]>();

    function post(message: object) {
        if (disposed) return;
        if (panel.visible) void webview.postMessage(message);
        else {
            deferred.push(message);
            if (deferred.length > 20) deferred.shift();
        }
    }

    function loadedSettings() {
        const { snapshot: { project }, target } = source.loaded();
        return {
            language, text: uiStrings(language), project: project.name, path: project.path,
            name: target.name, device: target.device, toolchain: target.toolchain, product: target.product,
            compiler: target.controls, output: target.output, compilerVersion: target.compilerVersion,
            hasCpp: [...target.groups?.flatMap(group => group.files) ?? [], ...target.rte ?? []]
                .some(file => !file.excluded && /\.(?:cpp|cc|cxx|c\+\+)$/i.test(file.path)),
            native: target.native
        };
    }

    function sendSettings() {
        post({ type: 'settings', ...loadedSettings() });
    }

    function deliverChange() {
        if (!ready || !panel.visible || busy || !needsSync) return;
        needsSync = false;
        const state = !latest ? 'unavailable' : source.loaded().snapshot === latest ? 'current' : 'changed';
        void webview.postMessage({ type: 'projectState', state });
    }

    function focusSection() {
        if (ready && panel.visible && section) {
            void webview.postMessage({ type: 'focusSettings', section });
            section = undefined;
        }
    }

    async function previewPaths(message: { revision?: unknown; paths?: unknown; useTargetMemory?: unknown }) {
        const { revision, paths } = message;
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || !paths ||
            typeof paths !== 'object' || Array.isArray(paths)) return;
        previewRevision = revision;
        pathEntries.clear();
        const { snapshot: { project }, target } = source.loaded();
        const root = dirname(project.path);
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.path));
        const trustedRoots = [root, projectSourceRoot(project.path)];
        if (folder?.uri.scheme === 'file') trustedRoots.push(folder.uri.fsPath);
        const savedLayout = target.native.memory.flatMap(group => group.fields).find(field => field.id === 'useTargetMemory')?.value;
        const useTargetMemory = typeof message.useTargetMemory === 'boolean' ? message.useTargetMemory : savedLayout;
        const kinds = new Map<string, SettingsPathKind>();
        if (target.controls) kinds.set('includePath', 'paths');
        if (target.output) kinds.set('directory', 'directory');
        for (const { id, kind } of target.native.paths) {
            if (kind === 'paths' || kind === 'directory' || kind === 'file') kinds.set(id, kind);
        }
        const previews = await Promise.all([...kinds].flatMap(([id, kind]) => {
            const value = (paths as Record<string, unknown>)[id];
            if (typeof value !== 'string' || value.length > 65_536) return [];
            const inactive = target.product === 'ARM' && id === 'linkerFile' && useTargetMemory === true;
            const check = vscode.workspace.isTrusted && kind !== 'directory' && !inactive;
            return [previewSettingsPath(root, value, kind, check, trustedRoots).then(entries => [id, entries] as const)];
        }));
        if (disposed || previewRevision !== revision) return;
        pathEntries = new Map(previews);
        void webview.postMessage({ type: 'pathPreviews', revision, fields: Object.fromEntries(previews) });
    }

    async function browse(message: { field?: unknown; includePaths?: unknown }) {
        const { field } = message;
        const { snapshot: loaded, target } = source.loaded();
        const native = target.native.paths.find(entry => entry.id === field);
        const list = field === 'includePath' ? !!target.controls : native?.kind === 'paths';
        const directory = field === 'directory' ? !!target.output : native?.kind === 'directory';
        const file = native?.kind === 'file';
        if (browsing || (!list && !directory && !file)) return;
        browsing = true;
        try {
            const root = dirname(loaded.project.path);
            const selected = (await vscode.window.showOpenDialog({
                canSelectFolders: !file, canSelectFiles: file, canSelectMany: list,
                defaultUri: vscode.Uri.file(projectSourceRoot(loaded.project.path))
            }))?.filter(uri => uri.scheme === 'file');
            if (disposed || busy || source.loaded().snapshot !== loaded || latest !== loaded || !selected?.length) return;
            if (list) {
                const saved = field === 'includePath' ? target.controls?.includePath : native?.value;
                const paths = typeof message.includePaths === 'string' ? message.includePaths : String(saved ?? '');
                const values = selected.filter(uri => !hasIncludeDirectory(root, paths, uri.fsPath))
                    .map(uri => settingsDirectory(root, uri.fsPath, 'includePath'));
                if (values.length) post({ type: 'picked', field, values });
            } else {
                post({ type: 'picked', field, value: settingsDirectory(root, selected[0].fsPath, file ? 'linkerFile' : 'directory') });
            }
        } catch {
            if (!disposed) void vscode.window.showErrorMessage(t(file ? 'browseFileFailed' : 'browseFolderFailed'));
        } finally {
            browsing = false;
        }
    }

    const listener = webview.onDidReceiveMessage(async message => {
        if (message?.action === 'ready') {
            ready = true;
            sendSettings();
            focusSection();
            deliverChange();
            return;
        }
        if (!ready || disposed) return;
        if (message?.action === 'draftState') {
            if (typeof message.dirty === 'boolean') {
                dirty = message.dirty;
                draftVersion++;
            }
            return;
        }
        if (message?.action === 'previewPaths') {
            await previewPaths(message);
            return;
        }
        if (busy) {
            // Never leave a webview pending forever when a save/reload is
            // rejected because another Keil operation owns the host.  The
            // webview clears its pending state when it receives this result.
            if (message?.action === 'save' || message?.action === 'reload') {
                post({ type: 'result', label: t('settingsBusy'), ...(message.action === 'save' && { retry: true }) });
            }
            return;
        }
        if (message?.action === 'compareTargets' || message?.action === 'previewFileOptions' ||
            message?.action === 'copyPath' || message?.action === 'revealPath') {
            const { snapshot: loaded, target } = source.loaded();
            if (latest !== loaded || target.name !== initialTarget.name || keilPathKey(loaded.project.path) !== projectKey) return;
            try {
                if (message.action === 'compareTargets' || message.action === 'previewFileOptions') {
                    if (!dirty) await vscode.commands.executeCommand(`keilUtility.${message.action}`);
                    return;
                }
                const entry = message.field === 'project' ? { resolved: loaded.project.path, configured: loaded.project.path } :
                    message.revision === previewRevision && Number.isSafeInteger(message.index)
                        ? pathEntries.get(message.field)?.[message.index] : undefined;
                if (!entry) return;
                if (message.action === 'copyPath') await vscode.env.clipboard.writeText(entry.resolved ?? entry.configured);
                else if (entry.resolved && !entry.status && vscode.workspace.isTrusted) {
                    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(entry.resolved));
                }
            } catch (error) {
                void vscode.window.showErrorMessage(error instanceof Error ? error.message : t('openProjectFoldersFailed'));
            }
        } else if (message?.action === 'browse') {
            await browse(message);
        } else if (message?.action === 'reload') {
            busy = true;
            try {
                if (message.dirty === true) {
                    const discard = t('settingsDiscardAndReload');
                    const selected = await vscode.window.showWarningMessage(t('settingsDiscardDraft'), { modal: true }, discard);
                    if (selected !== discard) {
                        post({ type: 'reloadCancelled' });
                        return;
                    }
                }
                if (disposed) return;
                const result = await source.reload();
                if (result === 'busy') post({ type: 'result', label: t('settingsBusy') });
                else if (result === 'loaded') {
                    if (source.loaded().snapshot === latest) needsSync = false;
                    sendSettings();
                } else post({ type: 'result', label: t('settingsChanged'), unavailable: true });
            } catch (error) {
                post({ type: 'result', label: error instanceof Error ? error.message : t('settingsChanged'), unavailable: true });
            } finally {
                busy = false;
                deliverChange();
            }
        } else if (message?.action === 'save') {
            busy = true;
            const submittedDraft = draftVersion;
            try {
                const { snapshot: loaded, target } = source.loaded();
                if (latest !== loaded) throw new TargetSettingsConflict(t('settingsChanged'));
                const compiler = fields(message.compiler, ['includePath', 'define', 'undefine', 'misc'], target.controls);
                const output = fields(message.output, ['directory', 'name'], target.output);
                if ((target.controls && !compiler) || (target.output && (!output || typeof message.output.hex !== 'boolean'))) {
                    throw new Error(t('invalidSettings'));
                }
                const edit: Settings = { kind: 'settings' };
                if (target.controls && compiler) {
                    const { includePath, define, undefine, misc } = compiler;
                    if (includePath !== target.controls.includePath || define !== target.controls.define ||
                        undefine !== target.controls.undefine || misc !== (target.controls.misc ?? '')) {
                        edit.compiler = { includePath, define, undefine, misc };
                    }
                }
                if (target.output && output) {
                    const { directory, name } = output;
                    const hex = message.output.hex;
                    if (directory !== target.output.directory || name !== target.output.name || hex !== target.output.hex) {
                        edit.output = { directory, name, hex };
                    }
                }
                if (message.native !== undefined) {
                    if (!message.native || typeof message.native !== 'object' || Array.isArray(message.native)) {
                        throw new InvalidNativeOption(t('nativeOptionInvalid'));
                    }
                    edit.native = message.native;
                }
                await source.save(edit);
                if (draftVersion === submittedDraft) dirty = false;
                post({ type: 'result', label: t('settingsSaved'), success: true, settings: loadedSettings() });
            } catch (error) {
                const label = error instanceof InvalidNativeOption ? t('nativeOptionInvalid') :
                    error instanceof Error ? error.message : t('invalidSettings');
                post({ type: 'result', label, conflict: error instanceof TargetSettingsConflict,
                    ...(error instanceof TargetSettingsBusy && { retry: true }) });
            } finally {
                busy = false;
                deliverChange();
            }
        }
    });
    const visibility = panel.onDidChangeViewState(() => {
        if (!panel.visible) return;
        for (const message of deferred) void webview.postMessage(message);
        deferred = [];
        deliverChange();
        focusSection();
    });
    panel.onDidDispose(() => {
        disposed = true;
        listener.dispose();
        visibility.dispose();
        panels.delete(key);
    });
    panels.set(key, {
        panel, projectKey, targetName: initialTarget.name,
        hasDraft: () => dirty,
        changed(next, mutedFrom) {
            if (next === latest) return;
            const loaded = source.loaded().snapshot;
            if (next && (loaded === mutedFrom || sameContent(loaded, next))) source.advanceSnapshot(next);
            latest = next;
            needsSync = true;
            deliverChange();
        },
        focus: next => { section = next; focusSection(); }
    });
    const zh = language === 'zh-CN';
    webview.html = webviewDocument({
        cspSource: webview.cspSource,
        script: uri('settings/index.js'),
        styles: [uri('settings/index.css')],
        codicon: uri('assets/codicon.css'),
        messages: {
            ...uiStrings(language),
            loading: zh ? '正在读取目标设置…' : 'Loading target settings…',
            'init-timeout': zh ? '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
                : 'Panel initialization timed out waiting for extension data. Close and reopen the panel.'
        },
        title: `${t('targetSettings')} · ${initialTarget.name}`,
        language,
        bodyClass: 'ku-settings'
    });
}
