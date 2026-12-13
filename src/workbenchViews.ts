import * as fs from 'node:fs';
import { basename, dirname, extname, join, relative } from 'path';
import { existingMirrorDirectory, isOutputMirrorDirectory, mirrorFolderName } from './outputMirror';
import * as vscode from 'vscode';
import type { BuildReport } from './buildLog';
import type { EditorEnvironment } from './intellisense';
import type { EnvironmentDiagnostic } from './environmentDiagnostics';
import { keilPathKey, KeilSourceFile, KeilTarget } from './KeilProjectDocument';
import type { ProjectSnapshot } from './projectFiles';
import { canUseSourceDirectory } from './projectCommands';
import { projectSourceRoot } from './projectRoots';
import { sourcePathParts, sourceTree, SourceTreeFolder } from './sourceTree';
import type { TextKey } from './strings';

type Text = (key: TextKey, value?: string) => string;
const { None, Collapsed, Expanded } = vscode.TreeItemCollapsibleState;

export interface TreeReference {
    revision: number;
    ref?: string;
    path?: string;
    contextValue?: string;
}

export interface WorkbenchState {
    projects: string[];
    snapshot?: ProjectSnapshot;
    target?: KeilTarget;
    revision: number;
    report?: BuildReport;
    buildStatus: string;
    buildKind: string;
    buildControl?: 'stop' | 'stopping';
    buildElapsed?: string;
    windows: boolean;
    trusted: boolean;
    busy: boolean;
    broken: boolean;
    canSelectCompiler: boolean;
    simpleMode?: boolean;
    installation?: string;
    installedTools?: EditorEnvironment;
    environment?: readonly EnvironmentDiagnostic[];
}

function buildCounts(report: BuildReport, t: Text) {
    return `${report.errors} ${t('errorCount')} · ${report.warnings} ${t('warningCount')}`;
}

class WorkbenchItem extends vscode.TreeItem {
    readonly revision: number;
    readonly ref?: string;
    readonly path?: string;
    readonly source?: SourceTreeFolder;
    readonly sourceGroups?: ReturnType<typeof sourceTree>['groups'];
    readonly nativeGroup?: ReturnType<typeof sourceTree>['groups'][number];
    readonly group?: string;

    constructor(label: string, icon: string | vscode.ThemeIcon | vscode.Uri, options: {
        revision: number;
        context?: string;
        state?: vscode.TreeItemCollapsibleState;
        id?: string;
        action?: string;
        ref?: string;
        path?: string;
        source?: SourceTreeFolder;
        sourceGroups?: ReturnType<typeof sourceTree>['groups'];
        nativeGroup?: ReturnType<typeof sourceTree>['groups'][number];
        group?: string;
    }) {
        super(label, options.state ?? None);
        this.revision = options.revision;
        this.ref = options.ref;
        this.path = options.path;
        this.source = options.source;
        this.sourceGroups = options.sourceGroups;
        this.nativeGroup = options.nativeGroup;
        this.group = options.group;
        this.id = options.id;
        this.contextValue = options.context;
        this.iconPath = typeof icon === 'string' ? new vscode.ThemeIcon(icon) : icon;
        if (options.action) {
            this.command = {
                command: `keilUtility.${options.action}`, title: label,
                arguments: [{ revision: this.revision, ref: this.ref, path: this.path, contextValue: this.contextValue } satisfies TreeReference]
            };
        }
    }
}

class WorkbenchTree implements vscode.TreeDataProvider<WorkbenchItem>, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    private readonly parents = new WeakMap<WorkbenchItem, WorkbenchItem | undefined>();
    readonly onDidChangeTreeData = this.changed.event;

    constructor(private readonly children: (item?: WorkbenchItem) => vscode.ProviderResult<WorkbenchItem[]>) {}

    getTreeItem(item: WorkbenchItem) { return item; }
    getChildren(item?: WorkbenchItem) {
        const result = this.children(item);
        if (Array.isArray(result)) for (const child of result) this.parents.set(child, item);
        return result;
    }
    getParent(item: WorkbenchItem) { return this.parents.get(item); }
    update() { this.changed.fire(); }
    dispose() { this.changed.dispose(); }
}

export class WorkbenchViews implements vscode.Disposable {
    private readonly projectTree = new WorkbenchTree(item => item ? [] : this.projectItems());
    private readonly activeProjectTree = new WorkbenchTree(item => this.activeProjectItems(item));
    private readonly toolTree = new WorkbenchTree(item => this.toolItems(item));
    private readonly projects = vscode.window.createTreeView('keilUtility.projects', { treeDataProvider: this.projectTree });
    private readonly tools = vscode.window.createTreeView('keilUtility.tools', { treeDataProvider: this.toolTree });
    private readonly activeProject = vscode.window.createTreeView('keilUtility.activeProject', { treeDataProvider: this.activeProjectTree });
    private readonly projectPicker = vscode.window.createStatusBarItem('keilUtility.project', vscode.StatusBarAlignment.Left, 26);
    private readonly targetStatus = vscode.window.createStatusBarItem('keilUtility.target', vscode.StatusBarAlignment.Left, 25);
    private readonly buildStatus = vscode.window.createStatusBarItem('keilUtility.build', vscode.StatusBarAlignment.Left, 24);
    private readonly diagnostics = vscode.window.createStatusBarItem('keilUtility.diagnostics', vscode.StatusBarAlignment.Left, 23);
    private projectStatus?: vscode.Disposable;
    private sourceTreeState?: readonly [ProjectSnapshot | undefined, KeilTarget | undefined, number, string, string];
    private projectSignature?: string;
    private toolSignature?: string;
    private writableCache?: Map<string, boolean>;
    private writableCacheKey?: string;

    constructor(private readonly state: () => WorkbenchState, private readonly t: Text) {}

    selectedItem(): TreeReference | undefined {
        const node = this.activeProject.selection[0];
        if (!node || node.revision !== this.state().revision) return undefined;
        return { revision: node.revision, ref: node.ref, path: node.path, contextValue: node.contextValue };
    }

    private projectItems(state = this.state()): WorkbenchItem[] {
        const { projects, snapshot, revision } = state;
        const activePath = snapshot && keilPathKey(snapshot.project.path);
        const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
        const nameOf = (path: string) => basename(path, extname(path));
        const counts = new Map<string, number>();
        for (const path of projects) {
            const name = nameOf(path).toLowerCase();
            counts.set(name, (counts.get(name) ?? 0) + 1);
        }
        return projects.map(path => {
            const key = keilPathKey(path);
            const selected = key === activePath;
            const name = nameOf(path);
            const icon = selected ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('textLink.foreground')) : 'file-directory';
            const item = new WorkbenchItem(name, icon, {
                revision, path, id: `project:${key}`, context: selected ? 'activeProject' : 'project',
                action: selected ? undefined : 'useProject'
            });
            item.tooltip = path;
            item.accessibilityInformation = { label: `${selected ? `${this.t('activeProjectIndicator')}: ` : ''}${path}` };
            item.resourceUri = vscode.Uri.file(path);
            const directory = dirname(path);
            const folder = vscode.workspace.getWorkspaceFolder(item.resourceUri);
            const duplicate = (counts.get(name.toLowerCase()) ?? 0) > 1;
            const location = folder ? [
                multiRoot || duplicate ? folder.name : '', relative(folder.uri.fsPath, directory)
            ].filter(Boolean).join('/') : basename(directory);
            const qualification = duplicate ? [location || directory, extname(path).slice(1)].filter(Boolean).join(' · ') : location;
            item.description = [selected ? this.t('activeProjectIndicator') : '', qualification].filter(Boolean).join(' · ');
            return item;
        });
    }

    private activeProjectItems(parent?: WorkbenchItem): vscode.ProviderResult<WorkbenchItem[]> {
        const { snapshot, target, revision } = this.state();
        if (!snapshot || !target || (parent && parent.revision !== revision)) return [];
        // realpath and stat are per-directory syscalls; cache them until the project revision or folders change.
        const cacheKey = `${revision}\0${JSON.stringify(vscode.workspace.workspaceFolders?.map(folder => folder.uri.toString()) ?? [])}`;
        if (cacheKey !== this.writableCacheKey || !this.writableCache) {
            this.writableCacheKey = cacheKey;
            this.writableCache = new Map();
        }
        const cache = this.writableCache;
        const writable = (directory: string) => {
            const key = keilPathKey(directory);
            let value = cache.get(key);
            if (value === undefined) {
                value = canUseSourceDirectory(snapshot.project.path, directory);
                cache.set(key, value);
            }
            return value;
        };
        const node = (label: string, icon: string | vscode.ThemeIcon, options: Omit<ConstructorParameters<typeof WorkbenchItem>[2], 'revision'>) =>
            new WorkbenchItem(label, icon, { revision, ...options });
        const t = this.t;
        const id = `${snapshot.project.path}:${target.name}`;
        const localSource = (path: string) => (sourcePathParts(projectSourceRoot(snapshot.project.path), path)?.length ?? 0) > 0;
        if (!parent) {
            const item = node(target.name, 'circuit-board', { id, context: 'activeTarget', state: Expanded });
            item.description = [target.device, target.toolchain].filter(Boolean).join(' · ');
            item.tooltip = [snapshot.project.path, target.name, target.device, target.toolchain,
                t(snapshot.activeTarget === target.name ? 'savedSync' : 'localTarget')]
                .filter(Boolean).join('\n');
            return [item];
        }
        const folder = (source: SourceTreeFolder) => {
            const path = source.directory;
            const item = node(source.label, 'folder', {
                id: `${id}:folder:${keilPathKey(path)}`,
                context: writable(path)
                    ? localSource(path) ? 'sourceDirectory' : 'sourceDirectoryProtected' : 'sourceDirectoryReadOnly',
                path, source, state: source.folders.size || source.files.length ? Collapsed : None
            });
            item.tooltip = path;
            return item;
        };
        const outputChildren = (directory: string): WorkbenchItem[] => {
            let entries: fs.Dirent[];
            try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return []; }
            entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
            const items: WorkbenchItem[] = [];
            for (const entry of entries) {
                const full = join(directory, entry.name);
                if (entry.isDirectory()) {
                    const item = node(entry.name, 'folder', {
                        id: `${id}:out:${keilPathKey(full)}`, context: 'outputDirectory', state: Collapsed, path: full
                    });
                    item.tooltip = full;
                    items.push(item);
                } else if (entry.isFile()) {
                    const item = node(entry.name, vscode.ThemeIcon.File, {
                        id: `${id}:out:${keilPathKey(full)}`, context: 'outputArtifact', path: full, action: 'openArtifact'
                    });
                    item.resourceUri = vscode.Uri.file(full);
                    item.tooltip = full;
                    try { item.description = `${fs.statSync(full).size} B`; } catch { /* ignore */ }
                    items.push(item);
                }
            }
            return items;
        };
        if ((parent.contextValue === 'outputMirror' || parent.contextValue === 'outputDirectory') && parent.path) {
            return isOutputMirrorDirectory(snapshot.project, target, parent.path) ? outputChildren(parent.path) : [];
        }
        if (parent.sourceGroups) {
            return parent.sourceGroups.map(nativeGroup => {
                const index = nativeGroup.group;
                const group = target.groups[index];
                const duplicateName = target.groups.some((other, groupIndex) => groupIndex !== index && other.name === group.name);
                const item = node(group.name, 'symbol-namespace', {
                    id: `${id}:group:${index}`, ref: `${revision}:${index}`,
                    context: group.excluded ? 'sourceGroupExcluded' : 'sourceGroup',
                    state: nativeGroup.ambiguousFiles.length ? Collapsed : None, nativeGroup
                });
                item.description = [duplicateName ? `#${index + 1}` : '',
                    group.excluded ? t('excluded') : group.files.length ? String(group.files.length) : ''].filter(Boolean).join(' · ') || undefined;
                item.tooltip = group.name;
                return item;
            });
        }
        const fileItem = (file: KeilSourceFile, group: number | 'rte', index: number, ambiguous = false, physical = false) => {
            const context = ambiguous ? 'sourceFileAmbiguous' : file.excluded ? 'sourceFileExcluded' : 'sourceFile';
            const item = node(physical ? basename(file.path) : file.name, vscode.ThemeIcon.File, {
                id: physical ? `${id}:physicalFile:${keilPathKey(file.path)}` : `${id}:file:${group}:${index}`,
                context: group === 'rte' ? 'rteFile' : `${context}${localSource(file.path) ? '' : 'Protected'}`,
                ref: `${revision}:${group}:${index}`, path: file.path, action: 'openSource'
            });
            item.resourceUri = vscode.Uri.file(file.path);
            item.tooltip = file.path;
            if (ambiguous) {
                item.description = t('sourceMultipleGroups');
            } else if (file.excluded) {
                item.description = t('excluded');
                item.iconPath = new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('descriptionForeground'));
            } else if ('component' in file && typeof file.component === 'string') {
                item.description = file.component;
            }
            return item;
        };
        const sourceChildren = (source: SourceTreeFolder) => [
            ...[...source.folders.values()].map(folder),
            ...source.files.map(({ group, file, memberships }) => fileItem(target.groups[group].files[file], group, file,
                memberships.length > 1, true))
        ];
        if (parent.contextValue === 'activeTarget') {
            const tree = sourceTree(snapshot.project.path, target.groups);
            const items = [...sourceChildren(tree.root), ...[...tree.external.values()].map(folder)];
            const out = target.name ? existingMirrorDirectory(snapshot.project, target) : undefined;
            if (out) {
                const item = node(mirrorFolderName(), 'folder', { id: `${id}:out`, context: 'outputMirror', state: Collapsed, path: out });
                item.tooltip = `${out}\n${target.name}`;
                items.push(item);
            }
            if (target.rte?.length) items.push(node('RTE', 'library', { id: `${id}:rte`, context: 'rte', state: Collapsed }));
            return items;
        }
        if (parent.contextValue === 'rte') {
            return (target.rte ?? []).map((file, index) => fileItem(file, 'rte', index));
        }
        if (parent.nativeGroup) {
            const { group, ambiguousFiles } = parent.nativeGroup;
            return ambiguousFiles.map(file => fileItem(target.groups[group].files[file], group, file));
        }
        return parent.source ? sourceChildren(parent.source) : [];
    }

    private toolItems(parent?: WorkbenchItem, state = this.state()): WorkbenchItem[] {
        const { revision, target, buildKind, buildStatus, report, canSelectCompiler, simpleMode } = state;
        const t = this.t;
        const node = (label: string, icon: string | vscode.ThemeIcon | vscode.Uri,
            options: Omit<ConstructorParameters<typeof WorkbenchItem>[2], 'revision'> = {}) =>
            new WorkbenchItem(label, icon, { revision, ...options });
        const busy = buildKind === 'running' || buildKind === 'cancelling';
        const counts = report ? `${report.errors}E ${report.warnings}W` : undefined;
        const quick = (label: string, icon: string | vscode.ThemeIcon | vscode.Uri, action: string, description?: string) => {
            const item = node(label, icon, { id: `tool:${action}`, action });
            if (description) item.description = description;
            return item;
        };
        const buildRows = [
            quick(t('actionBuildFlash'), 'cloud-upload', 'flashDebug',
                busy ? t('buildRunning') : [buildStatus, counts].filter(Boolean).join(' · ')),
            quick(t('actionReport'), 'dashboard', 'buildReport', report ? counts : t('actionReportMissing'))
        ];
        const environmentRows: WorkbenchItem[] = [
            node(t('openEnvironmentPanel'), 'dashboard', {
                id: 'environmentPanel', action: 'showEnvironment'
            })
        ];
        if (canSelectCompiler && target) {
            environmentRows.push(quick(t('keilSelectCompiler'), 'tools', 'selectCompiler',
                [target.toolchain, target.compilerVersion].filter(Boolean).join(' · ')));
        }
        environmentRows.push(node(t('keilOpenSettings'), 'settings-gear', {
            id: 'keilInstallationSettings', action: 'settings'
        }));

        if (parent) {
            if (parent.group === 'build') return buildRows;
            if (parent.group === 'environment') return environmentRows;
            return [];
        }

        // Groups keep the utilities view short when it opens: two folded rows.
        const buildGroup = node(t('toolGroupBuild'), 'project', {
            id: 'toolGroup:build', context: 'toolGroupBuild', state: Collapsed, group: 'build'
        });
        if (counts) buildGroup.description = counts;
        const environmentGroup = node(t('toolGroupEnvironment'), 'beaker', {
            id: 'toolGroup:environment', context: 'toolGroupEnvironment', state: Collapsed, group: 'environment'
        });
        const targetRow = node(t('actionTargetSettings'), 'settings-gear', {
            id: 'tool:targetSettings', action: 'targetSettings'
        });
        targetRow.description = target?.name;
        if (simpleMode) return [targetRow, ...buildRows, environmentRows[0]];
        return [buildGroup, environmentGroup, targetRow];
    }

    showProjectStatus(key: 'projectsImported' | 'projectsRefreshed' | 'projectClosed', value: string, detail?: string) {
        this.projectStatus?.dispose();
        const message = this.t(key, value);
        this.projectStatus = vscode.window.setStatusBarMessage(detail ? `${message} · ${detail}` : message, 5000);
    }

    private static itemSignature(item: WorkbenchItem): string {
        const icon = item.iconPath instanceof vscode.ThemeIcon ? `${item.iconPath.id}:${item.iconPath.color ? String(item.iconPath.color) : ''}`
            : item.iconPath instanceof vscode.Uri ? item.iconPath.toString() : '';
        return JSON.stringify([item.id, item.label, item.description, item.contextValue, item.collapsibleState,
            icon, item.command?.command, typeof item.tooltip === 'string' ? item.tooltip : '']);
    }

    private static treeSignature(items: readonly WorkbenchItem[]): string {
        return items.map(item => WorkbenchViews.itemSignature(item)).join('\n');
    }

    refreshOutput() {
        this.activeProjectTree.update();
    }

    async revealPath(path: string): Promise<void> {
        const found = await this.findPath(path);
        if (found) await this.activeProject.reveal(found, { select: true, focus: false, expand: true });
    }

    private async findPath(path: string): Promise<WorkbenchItem | undefined> {
        const wanted = keilPathKey(path);
        let level: WorkbenchItem[] = (await this.activeProjectTree.getChildren()) ?? [];
        for (let depth = 0; depth < 24 && level.length; depth++) {
            const found = level.find(item => item.path && keilPathKey(item.path) === wanted);
            if (found) return found;
            const next: WorkbenchItem[] = [];
            for (const item of level) {
                if (item.collapsibleState !== vscode.TreeItemCollapsibleState.None) {
                    next.push(...((await this.activeProjectTree.getChildren(item)) ?? []));
                }
            }
            level = next;
        }
        return undefined;
    }

    update(refreshSources = false) {
        const state = this.state();
        const { projects, snapshot, target, revision, buildKind, buildStatus, buildControl, busy, broken, windows, trusted, report } = state;
        const t = this.t;
        this.projects.title = t('projectView');
        this.tools.title = t('toolView');
        const counts = report ? buildCounts(report, t) : '';
        const projectSignature = WorkbenchViews.treeSignature(this.projectItems(state));
        if (refreshSources || projectSignature !== this.projectSignature) {
            this.projectSignature = projectSignature;
            this.projectTree.update();
        }
        const sourceState = [snapshot, target, revision, t('activeProjectView'),
            JSON.stringify(vscode.workspace.workspaceFolders?.map(folder => folder.uri.toString()) ?? [])] as const;
        // Unrelated status updates must not invalidate the row behind an open context menu.
        if (refreshSources || !this.sourceTreeState || sourceState.some((value, index) => value !== this.sourceTreeState![index])) {
            this.sourceTreeState = sourceState;
            this.activeProjectTree.update();
        }
        const toolItems = this.toolItems(undefined, state);
        const toolSignature = JSON.stringify([revision, WorkbenchViews.treeSignature(toolItems),
            ...toolItems.filter(item => item.group).map(item => WorkbenchViews.treeSignature(this.toolItems(item, state)))]);
        if (refreshSources || toolSignature !== this.toolSignature) {
            this.toolSignature = toolSignature;
            this.toolTree.update();
        }
        const project = snapshot?.project;
        if (projects.length > 1 || (projects.length && !project)) {
            this.projectPicker.name = `Keil Utilities · ${t('project')}`;
            this.projectPicker.text = `$(folder) ${project?.name ?? t('selectProject')}`;
            this.projectPicker.command = busy ? undefined : 'keilUtility.useProject';
            this.projectPicker.tooltip = [t(busy ? 'operationBusy' : 'switchProject'), project?.path].filter(Boolean).join('\n');
            this.projectPicker.show();
        } else this.projectPicker.hide();
        const building = buildKind === 'running' || buildKind === 'cancelling';
        const icon = building ? 'sync~spin' : buildKind === 'success' ? 'check'
            : buildKind === 'failed' ? 'error' : buildKind === 'warnings' ? 'warning' : 'tools';
        const elapsed = state.buildElapsed;
        this.buildStatus.name = `Keil Utilities · ${t('build')}`;
        this.buildStatus.command = buildControl === 'stop'
            ? { command: 'keilUtility.stop', title: t('stopBuild'), arguments: [{ revision }] }
            : busy || building ? undefined : 'keilUtility.build';
        this.buildStatus.text = buildControl === 'stop' ? `$(debug-stop) ${t('stopBuild')}`
            : buildControl === 'stopping' ? `$(sync~spin) ${t('stopping')}`
            : `$(${icon}) ${t('build')}${report && elapsed ? ` · ${elapsed}` : ''}`;
        this.buildStatus.tooltip = [buildControl === 'stop' ? t('stopBuild') : undefined, project?.name, buildStatus, counts]
            .filter(Boolean).join('\n');
        if (windows && trusted && (buildControl || (project && target && !broken))) this.buildStatus.show();
        else this.buildStatus.hide();
        if (!project || !target) {
            this.targetStatus.hide();
            this.diagnostics.hide();
            return;
        }
        const single = project.targets.length === 1 && trusted;
        this.targetStatus.name = `Keil Utilities · ${t('target')}`;
        this.targetStatus.command = broken ? undefined : single ? 'keilUtility.targetSettings' : busy ? undefined : 'keilUtility.selectTarget';
        this.targetStatus.text = `$(circuit-board) ${target.name}`;
        this.targetStatus.tooltip = [
            t(broken ? 'projectUnavailable' : single ? 'actionTargetSettings' : busy ? 'operationBusy' : 'switchTarget'),
            project.path, [target.name, target.device, target.toolchain, target.compilerVersion].filter(Boolean).join(' · '),
            t(snapshot.activeTarget === target.name ? 'savedSync' : 'localTarget')
        ].join('\n');
        this.targetStatus.show();
        if (report && !broken && !building) {
            this.diagnostics.command = { command: 'keilUtility.buildReport', title: t('actionReport'), arguments: ['diagnostics'] };
            this.diagnostics.text = `$(error) ${report.errors}  $(warning) ${report.warnings}`;
            this.diagnostics.tooltip = `${t('actionReport')} · ${project.name} / ${target.name}\n${counts}`;
            this.diagnostics.backgroundColor = buildKind === 'failed' ? new vscode.ThemeColor('statusBarItem.errorBackground')
                : buildKind === 'warnings' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
            this.diagnostics.show();
        } else this.diagnostics.hide();
    }

    dispose() {
        this.projectStatus?.dispose();
        for (const item of [this.projects, this.tools, this.activeProject, this.projectTree, this.activeProjectTree,
            this.toolTree, this.projectPicker, this.targetStatus, this.buildStatus, this.diagnostics]) item.dispose();
    }
}
