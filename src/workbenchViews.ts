import * as fs from 'node:fs';
import { basename, dirname, extname, join, relative } from 'path';
import { mirrorDirectory, mirrorFolderName } from './outputMirror';
import * as vscode from 'vscode';
import type { BuildReport } from './buildLog';
import type { EditorEnvironment } from './intellisense';
import type { EnvironmentDiagnostic } from './environmentDiagnostics';
import { keilPathKey, KeilSourceFile, KeilTarget } from './KeilProjectDocument';
import type { ProjectSnapshot } from './projectFiles';
import { ActiveProjectView, ExplorerAction, ExplorerModel, ExplorerNode, ExplorerToolbar } from './activeProjectView';
import { CommandLabels } from './commandLabels';
import { canUseSourceDirectory, presetSourcePath, sourceGroupStartDirectory } from './projectCommands';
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
    buildElapsed?: string;
    windows: boolean;
    trusted: boolean;
    busy: boolean;
    broken: boolean;
    canSelectCompiler: boolean;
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
    readonly environment?: EnvironmentDiagnostic;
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
        environment?: EnvironmentDiagnostic;
        group?: string;
    }) {
        super(label, options.state ?? None);
        this.revision = options.revision;
        this.ref = options.ref;
        this.path = options.path;
        this.source = options.source;
        this.sourceGroups = options.sourceGroups;
        this.nativeGroup = options.nativeGroup;
        this.environment = options.environment;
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
    private readonly activeProjectView: ActiveProjectView;
    private readonly labels: CommandLabels;
    private readonly targetStatus = vscode.window.createStatusBarItem('keilUtility.target', vscode.StatusBarAlignment.Left, 25);
    private readonly buildStatus = vscode.window.createStatusBarItem('keilUtility.build', vscode.StatusBarAlignment.Left, 24);
    private projectStatus?: vscode.Disposable;
    private sourceTreeState?: readonly [ProjectSnapshot | undefined, KeilTarget | undefined, number, string, string];
    private projectSignature?: string;
    private toolSignature?: string;
    private writableCache?: Map<string, boolean>;
    private writableCacheKey?: string;

    constructor(private readonly state: () => WorkbenchState, private readonly t: Text, private readonly icons?: vscode.Uri) {
        this.targetStatus.command = 'keilUtility.selectTarget';
        this.buildStatus.command = 'keilUtility.buildReport';
        const extensionPath = icons ? dirname(dirname(icons.fsPath)) : '';
        this.labels = new CommandLabels(extensionPath);
        this.activeProjectView = new ActiveProjectView({
            model: () => this.activeProjectModel(),
            create: (node, kind, name) => this.createInline(node, kind, name),
            action: (node, command) => this.runExplorerAction(node, command),
            select: () => undefined
        });
    }

    selectedItem(): TreeReference | undefined {
        const node = this.activeProject.selection[0];
        if (!node || node.revision !== this.state().revision) return undefined;
        return { revision: node.revision, ref: node.ref, path: node.path, contextValue: node.contextValue };
    }

    private projectItems(): WorkbenchItem[] {
        const { projects, snapshot, revision } = this.state();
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
        const folder = (source: SourceTreeFolder, label = source.label, expanded = false) => {
            const path = source.directory;
            const item = node(label, 'folder', {
                id: `${id}:folder:${keilPathKey(path)}`,
                context: writable(path)
                    ? localSource(path) ? 'sourceDirectory' : 'sourceDirectoryProtected' : 'sourceDirectoryReadOnly',
                path, source, state: source.folders.size || source.files.length ? expanded ? Expanded : Collapsed : None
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
                let isDirectory = entry.isDirectory();
                if (entry.isSymbolicLink()) {
                    try { isDirectory = fs.statSync(full).isDirectory(); } catch { continue; }
                }
                if (isDirectory) {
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
        if (parent.contextValue === 'activeTarget') {
            const tree = sourceTree(snapshot.project.path, target.groups);
            const items = [folder(tree.root, t('sourceDirectories'), true), ...[...tree.external.values()].map(source => folder(source))];
            let out: string | undefined;
            try { out = target.name ? mirrorDirectory(snapshot.project, target) : undefined; } catch { out = undefined; }
            if (out && fs.existsSync(out)) {
                const item = node(mirrorFolderName(), 'folder', { id: `${id}:out`, context: 'outputMirror', state: Collapsed, path: out });
                item.tooltip = `${out}\n${target.name}`;
                items.push(item);
            }
            if (target.rte?.length) items.push(node('RTE', 'library', { id: `${id}:rte`, context: 'rte', state: Collapsed }));
            return items;
        }
        if ((parent.contextValue === 'outputMirror' || parent.contextValue === 'outputDirectory') && parent.path) {
            return outputChildren(parent.path);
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
        if (parent.contextValue === 'rte') {
            return (target.rte ?? []).map((file, index) => fileItem(file, 'rte', index));
        }
        if (parent.nativeGroup) {
            const { group, ambiguousFiles } = parent.nativeGroup;
            return ambiguousFiles.map(file => fileItem(target.groups[group].files[file], group, file));
        }
        if (!parent.source) return [];
        return [
            ...[...parent.source.folders.values()].map(source => folder(source)),
            ...parent.source.files.map(({ group, file, memberships }) => fileItem(target.groups[group].files[file], group, file,
                memberships.length > 1, true))
        ];
    }

    private toolItems(parent?: WorkbenchItem): WorkbenchItem[] {
        const { revision, windows, installation, installedTools, target, environment, canSelectCompiler, buildKind, buildStatus, report } = this.state();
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
        const environmentRows: WorkbenchItem[] = [];
        const check = node(t('checkEnvironment'), 'checklist', { id: 'environmentCheck', action: 'checkEnvironment' });
        check.description = environment ? undefined : t('environmentUnchecked');
        environmentRows.push(check);
        if (windows) {
            const recheck = node(t('keilRecheck'), 'refresh', { id: 'keilInstallationCheck', action: 'detectInstallation' });
            recheck.description = t(installation ? 'keilDetected' : 'keilNotDetected');
            recheck.tooltip = installation ?? t('keilMissing');
            environmentRows.push(recheck);
        }
        if (installation && target) {
            const compiler = installedTools?.compilerExecutable;
            const headers = installedTools?.toolchainInclude;
            const status = !installedTools ? 'keilToolsChecking' : compiler && headers ? 'keilToolsReady'
                : compiler ? 'keilToolsMissingHeaders' : headers ? 'keilToolsMissingCompiler' : 'keilToolsMissing';
            const toolchain = node(target.toolchain, installedTools && !(compiler && headers) ? 'warning' : 'tools', {
                id: 'keilTargetToolchain', action: canSelectCompiler ? 'selectCompiler' : undefined
            });
            toolchain.description = t(status);
            toolchain.tooltip = [toolchain.description, compiler, headers, installedTools?.vendorInclude].filter(Boolean).join('\n');
            environmentRows.push(toolchain);
        }
        for (const diagnostic of environment ?? []) {
            const action = diagnostic.id === 'python' || diagnostic.id === 'pyocd' ? 'pythonSettings'
                : diagnostic.id === 'cortex-debug' ? 'debuggerDetails'
                    : diagnostic.id.endsWith('-gdb') || diagnostic.id.endsWith('-server') ? 'debuggerSettings'
                        : diagnostic.id === 'uv4' || diagnostic.id === 'compiler' ? 'configureInstallation' : undefined;
            const item = node(diagnostic.label, diagnostic.status === 'ready' ? 'pass' : diagnostic.status === 'unchecked' ? 'question' : 'warning', {
                id: `environment:${diagnostic.id}`, state: Collapsed, environment: diagnostic,
                action: diagnostic.status !== 'ready' ? action : undefined
            });
            const label = diagnostic.status === 'ready' ? 'environmentReady' : diagnostic.status === 'missing' ? 'environmentMissing'
                : diagnostic.status === 'error' ? 'environmentError' : 'environmentUnchecked';
            item.description = [t(label), diagnostic.version].filter(Boolean).join(' · ');
            item.tooltip = [diagnostic.path, diagnostic.source, diagnostic.detail].filter(Boolean).join('\n');
            environmentRows.push(item);
        }
        if (windows) {
            environmentRows.push(node(t('keilSelectDirectory'), 'folder-opened', {
                id: 'keilInstallationFolder', action: 'configureInstallation'
            }));
        }
        environmentRows.push(node(t('keilOpenSettings'), 'settings-gear', {
            id: 'keilInstallationSettings', action: 'settings'
        }));

        if (parent) {
            if (parent.group === 'build') return buildRows;
            if (parent.group === 'environment') return environmentRows;
            if (!parent.environment) return [];
            const diagnostic = parent.environment;
            return [
                [t('environmentPath'), diagnostic.path],
                [t('environmentVersion'), diagnostic.version],
                [t('environmentSource'), diagnostic.source],
                [t('environmentDetail'), diagnostic.detail]
            ].flatMap(([label, value]) => {
                if (!value) return [];
                const item = node(label!, 'info');
                item.description = value;
                item.tooltip = value;
                return [item];
            });
        }

        // Groups keep the utilities view short when it opens: two folded rows.
        const buildGroup = node(t('toolGroupBuild'), 'project', {
            id: 'toolGroup:build', context: 'toolGroupBuild', state: Collapsed, group: 'build'
        });
        if (counts) buildGroup.description = counts;
        const ready = environment?.filter(entry => entry.status === 'ready').length ?? 0;
        const environmentGroup = node(t('toolGroupEnvironment'), 'tools', {
            id: 'toolGroup:environment', context: 'toolGroupEnvironment', state: Collapsed, group: 'environment'
        });
        if (environment?.length) environmentGroup.description = `${ready}/${environment.length}`;
        const targetRow = node(t('actionTargetSettings'), 'settings-gear', {
            id: 'tool:targetSettings', action: 'targetSettings'
        });
        targetRow.description = target?.name;
        return [buildGroup, environmentGroup, targetRow];
    }

    showProjectStatus(key: 'projectsImported' | 'projectsRefreshed' | 'projectClosed', value: string, detail?: string) {
        this.projectStatus?.dispose();
        const message = this.t(key, value);
        this.projectStatus = vscode.window.setStatusBarMessage(detail ? `${message} · ${detail}` : message, 5000);
    }

    private activeProjectModel(): ExplorerModel {
        const { snapshot, target, revision, broken } = this.state();
        const nodes: ExplorerNode[] = [];
        const walk = (parent: WorkbenchItem | undefined, depth: number) => {
            if (depth > 24) return;
            const children = this.activeProjectItems(parent);
            if (!Array.isArray(children)) return;
            for (const item of children) {
                nodes.push(this.explorerNode(item, parent?.id));
                if (item.collapsibleState !== vscode.TreeItemCollapsibleState.None) walk(item, depth + 1);
            }
        };
        walk(undefined, 0);
        return {
            title: target?.name ?? this.t('activeProjectView'),
            subtitle: snapshot?.project.name ?? '',
            message: broken ? this.t('syncError') : undefined,
            revision,
            nodes,
            toolbar: this.explorerToolbar()
        };
    }

    private explorerNode(item: WorkbenchItem, parentId?: string): ExplorerNode {
        const tooltip = typeof item.tooltip === 'string' ? item.tooltip : item.tooltip?.value;
        let icon = item.iconPath instanceof vscode.ThemeIcon ? item.iconPath.id
            : item.iconPath instanceof vscode.Uri ? basename(item.iconPath.fsPath).replace(/\.svg$/i, '') : 'file';
        if (icon === 'circuit-board') icon = 'chip';
        else if (icon === 'symbol-namespace') icon = 'group';
        else if (icon === 'file-directory') icon = 'folder';
        return {
            id: item.id ?? `${parentId ?? 'node'}:${item.label}`,
            parentId,
            label: typeof item.label === 'string' ? item.label : item.label?.label ?? '',
            description: typeof item.description === 'string' ? item.description : undefined,
            tooltip: tooltip || item.path,
            context: item.contextValue ?? '',
            icon,
            collapsible: item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded ? 'expanded'
                : item.collapsibleState === vscode.TreeItemCollapsibleState.Collapsed ? 'collapsed' : 'none',
            path: item.path,
            ref: item.ref,
            revision: item.revision,
            action: item.command?.command?.replace(/^keilUtility\./, ''),
            actions: this.explorerActions(item)
        };
    }

    private explorerActions(item: WorkbenchItem): ExplorerAction[] {
        const context = item.contextValue ?? '';
        const base = context.replace(/Protected$/, '');
        const commands: string[] = [];
        const add = (...values: string[]) => commands.push(...values);
        if (base === 'activeTarget') {
            add('selectTarget', 'selectCompiler', 'targetSettings', 'createTarget');
            if ((this.state().snapshot?.project.targets.length ?? 0) > 1) add('deleteTarget');
            add('build', 'rebuild', 'clean', 'flashDebug', 'debug', 'configureFlash', 'buildReport');
        } else if (base === 'sourceDirectory') {
            add('createFile', 'createFolder', 'addFiles', 'addFolder', 'addGroup', 'renameFolder', 'deleteFolder');
        } else if (base === 'sourceGroup') {
            add('createFile', 'createFolder', 'addFiles', 'renameGroup', 'removeGroup');
            add(item.contextValue === 'sourceGroupExcluded' ? 'includeSource' : 'excludeSource');
        } else if (base === 'sourceFile' || base === 'sourceFileExcluded' || base === 'sourceFileAmbiguous') {
            add('revealSource', 'inspectSourceOptions', 'editSourceOptions', 'compileFile',
                base === 'sourceFileExcluded' ? 'includeSource' : 'excludeSource',
                'renameFile', 'moveFile', 'removeFile', 'deleteFile');
        } else if (base === 'rteFile') {
            add('revealSource');
        } else if (base === 'outputArtifact') {
            add('openArtifact', 'revealArtifact', 'copyArtifactPath');
        } else if (base === 'outputMirror' || base === 'outputDirectory') {
            add('refreshOutput', 'openOutputFolder');
        }
        return [...new Set(commands)].map(command => ({ command, title: this.labels.label(`keilUtility.${command}`) }));
    }

    private explorerToolbar(): ExplorerToolbar[] {
        const buttons: Array<[string, string]> = [
            ['build', 'build'], ['rebuild', 'refresh'], ['clean', 'trash'],
            ['flashDebug', 'flash'], ['debug', 'debug'], ['targetSettings', 'settings']
        ];
        return buttons.map(([command, icon]) => ({ command, icon, title: this.labels.label(`keilUtility.${command}`) }));
    }

    private async runExplorerAction(node: ExplorerNode | undefined, command: string): Promise<boolean | undefined> {
        const id = `keilUtility.${command}`;
        if (!node) return vscode.commands.executeCommand(id);
        await vscode.commands.executeCommand(id, {
            revision: node.revision, ref: node.ref, path: node.path, contextValue: node.context
        });
        return true;
    }

    private async createInline(node: ExplorerNode, kind: 'file' | 'folder', name: string): Promise<boolean> {
        const { snapshot, target } = this.state();
        if (!snapshot || !target) return false;
        let parent = node.path;
        if (node.context === 'sourceGroup' || node.context === 'sourceGroupExcluded') {
            const groupIndex = Number(node.ref?.split(':')[1]);
            const group = Number.isInteger(groupIndex) ? target.groups[groupIndex] : undefined;
            if (!group) return false;
            parent = sourceGroupStartDirectory(snapshot.project.path, group);
        }
        if (!parent || !presetSourcePath(parent, kind, name)) return false;
        try {
            await vscode.commands.executeCommand(`keilUtility.${kind === 'file' ? 'createFile' : 'createFolder'}`, {
                revision: node.revision, ref: node.ref, path: parent, contextValue: node.context
            });
        } catch (error) {
            void vscode.window.showWarningMessage(this.t('sourceFailed', name));
            return false;
        }
        this.activeProjectView.refresh();
        return true;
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
        const { snapshot, target, revision, buildKind, buildStatus, broken, windows, trusted, report } = this.state();
        const t = this.t;
        this.projects.title = t('projectView');
        this.tools.title = t('toolView');
        const counts = report ? buildCounts(report, t) : '';
        const projectSignature = WorkbenchViews.treeSignature(this.projectItems());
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
        const toolSignature = WorkbenchViews.treeSignature(this.toolItems());
        if (refreshSources || toolSignature !== this.toolSignature) {
            this.toolSignature = toolSignature;
            this.toolTree.update();
        }
        if (!snapshot || !target) {
            this.targetStatus.hide();
            this.buildStatus.hide();
            return;
        }
        const project = snapshot.project;
        this.targetStatus.text = `$(circuit-board) ${target.name}`;
        this.targetStatus.tooltip = `${project.name} / ${target.name}\n${this.t(snapshot.activeTarget === target.name ? 'savedSync' : 'localTarget')}`;
        this.targetStatus.show();
        const icon = buildKind === 'running' || buildKind === 'cancelling' ? 'sync~spin' : buildKind === 'success' ? 'check'
            : buildKind === 'failed' ? 'error' : buildKind === 'warnings' ? 'warning' : 'tools';
        const elapsed = this.state().buildElapsed;
        this.buildStatus.text = `$(${icon}) ${report ? `$(error) ${report.errors}  $(warning) ${report.warnings}${elapsed ? ` · ${elapsed}` : ''}` : t('build')}`;
        this.buildStatus.tooltip = [project.name, buildStatus, counts].filter(Boolean).join('\n');
        this.buildStatus.backgroundColor = buildKind === 'failed' ? new vscode.ThemeColor('statusBarItem.errorBackground')
            : buildKind === 'warnings' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
        if (windows && trusted && !broken) this.buildStatus.show();
        else this.buildStatus.hide();
    }

    dispose() {
        this.projectStatus?.dispose();
        this.activeProjectView.dispose();
        for (const item of [this.projects, this.tools, this.activeProject, this.projectTree, this.activeProjectTree,
            this.toolTree, this.targetStatus, this.buildStatus]) item.dispose();
    }
}
