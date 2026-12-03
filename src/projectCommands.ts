import { realpathSync, statSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative } from 'path';
import * as vscode from 'vscode';
import type { ImportSkipReason, PreparedImport } from './importPreview';
import { keilPathKey, KeilProduct, KeilSourceGroup, KeilTarget, KeilControls } from './KeilProjectDocument';
import { ProjectEdit, sourceGroupNameKey, SourceControlsEdit } from './projectFiles';
import { projectSourceRoot } from './projectRoots';
import { planSourceDirectoryImport, scanSourceDirectory, SourceCreationError, sourceGroupChoices, sourceScanExclusions,
    unregisteredSourceFiles, validSourceName } from './sourceFileCreation';
import { sourcePathParts } from './sourceTree';
import { TextKey } from './strings';

type Text = (key: TextKey, value?: string) => string;

export async function confirmOperation(title: string, action: string, cancel: string, detail?: string, warning?: string, description?: string) {
    const proceed = { label: action, detail, description };
    return await vscode.window.showQuickPick([{ label: cancel }, proceed], { title, placeHolder: warning }) === proceed;
}

export async function promptProjectEdit(action: string, target: KeilTarget, t: Text,
    groupIndex?: number, fileIndex?: number): Promise<ProjectEdit | undefined> {
    const input = (key: TextKey, value = '', validateInput?: (value: string) => string | undefined) =>
        vscode.window.showInputBox({ prompt: t(key), value, validateInput, ignoreFocusOut: true });
    const group = groupIndex === undefined ? undefined : target.groups[groupIndex];
    const file = group && fileIndex !== undefined ? group.files[fileIndex] : undefined;
    const groupName = (name: string) => !name.trim() || (name.trim() !== group?.name &&
        target.groups.some(entry => entry !== group && sourceGroupNameKey(entry.name) === sourceGroupNameKey(name)))
        ? t('invalidGroup') : undefined;
    if (action === 'addGroup') {
        const name = await input('groupName', '', groupName);
        return name ? { kind: 'addGroup', name } : undefined;
    }
    if (!group || groupIndex === undefined) {
        return;
    }
    if (action === 'includeSource' || action === 'excludeSource') {
        const included = action === 'includeSource';
        if (fileIndex === undefined) return { kind: 'includeGroup', group: groupIndex, included };
        if (file) return { kind: 'includeFile', group: groupIndex, file: fileIndex, included };
        return;
    }
    if (fileIndex !== undefined) {
        if (action === 'removeFile' && file) {
            return { kind: 'removeFile', group: groupIndex, file: fileIndex };
        }
        return;
    }
    if (action === 'renameGroup') {
        const name = await input('groupName', group.name, groupName);
        return name ? { kind: 'renameGroup', group: groupIndex, name } : undefined;
    }
    if (action === 'removeGroup') {
        return { kind: 'removeGroup', group: groupIndex };
    }
}

export async function promptSourceControls(target: KeilTarget, groupIndex: number, fileIndex: number | undefined,
    t: Text): Promise<SourceControlsEdit | undefined> {
    const group = target.groups[groupIndex];
    const source = fileIndex === undefined ? group : group?.files[fileIndex];
    if (!source) return;
    const language = (await vscode.window.showQuickPick([
        { id: 'compiler' as const, label: t('sourceOptionsCompiler') },
        { id: 'assembler' as const, label: t('sourceOptionsAssembler') }
    ], { title: t('editSourceOptions'), placeHolder: source.name, ignoreFocusOut: true }))?.id;
    if (!language) return;
    const current = language === 'compiler' ? source.controls : source.assemblerControls;
    const c251FileCompiler = target.product === 'C251' && language === 'compiler' && fileIndex !== undefined;
    const draft: Partial<Pick<KeilControls, 'includePath' | 'define' | 'undefine' | 'misc'>> = {};
    const fields: { id: keyof typeof draft; label: TextKey }[] = [
        { id: 'includePath', label: 'includePath' }, { id: 'define', label: 'defines' },
        { id: 'undefine', label: 'undefines' }, { id: 'misc', label: 'compilerArguments' }
    ];
    while (true) {
        const selected = await vscode.window.showQuickPick([
            ...fields.map(field => ({
                id: field.id as string, label: t(field.label),
                description: draft[field.id] ?? current?.[field.id] ?? '',
                detail: field.id in draft ? t('sourceOptionsModified') : undefined
            })),
            { id: 'save', label: t('saveOptions'), description: '', detail: undefined }
        ], { title: `${source.name}: ${t(language === 'compiler' ? 'sourceOptionsCompiler' : 'sourceOptionsAssembler')}`,
            ignoreFocusOut: true });
        if (!selected) return;
        if (selected.id === 'save') {
            if (!Object.keys(draft).length) return;
            if (c251FileCompiler && !current && draft.includePath === undefined &&
                Object.values(draft).some(value => value !== '') && group.controls?.includePath.trim()) {
                const includePath = await vscode.window.showInputBox({
                    title: t('includePath'), value: group.controls.includePath, ignoreFocusOut: true,
                    prompt: t('sourceOptionsC251FileIncludes'),
                    validateInput: text => /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)
                        ? t('sourceOptionsInvalidValue') : undefined
                });
                if (includePath === undefined) return;
                draft.includePath = includePath;
            }
            return { kind: 'sourceControls', group: groupIndex, ...(fileIndex !== undefined && { file: fileIndex }), language, controls: draft };
        }
        const field = fields.find(field => field.id === selected.id)!;
        const action = (await vscode.window.showQuickPick([
            { id: 'edit', label: t('sourceOptionsEditField') },
            { id: 'reset', label: t(c251FileCompiler && field.id === 'includePath'
                ? 'sourceOptionsClearInclude' : 'sourceOptionsResetField') }
        ], { title: t(field.label), ignoreFocusOut: true }))?.id;
        if (!action) return;
        if (action === 'reset') draft[field.id] = '';
        else {
            const value = await vscode.window.showInputBox({
                title: t(field.label), value: draft[field.id] ?? current?.[field.id] ?? '', ignoreFocusOut: true,
                prompt: t(field.id === 'includePath'
                    ? c251FileCompiler ? 'sourceOptionsC251FileIncludes' : 'sourceOptionsIncludePrompt'
                    : 'sourceOptionsValuePrompt'),
                validateInput: text => /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)
                    ? t('sourceOptionsInvalidValue') : undefined
            });
            if (value === undefined) return;
            draft[field.id] = value;
        }
    }
}

export async function promptTargetName(targets: readonly KeilTarget[], t: Text): Promise<string | undefined> {
    return vscode.window.showInputBox({
        title: t('targetCreate'), prompt: t('targetNamePrompt'), ignoreFocusOut: true,
        validateInput: value => {
            const name = value.trim();
            if (!name || name.length > 64 || /["\u0000-\u001f]/.test(name)) return t('targetNameInvalid');
            return targets.some(target => target.name.toLowerCase() === name.toLowerCase())
                ? t('targetNameExists') : undefined;
        }
    });
}

export async function chooseTargetCopySource(targets: readonly KeilTarget[], active: string | undefined, t: Text) {
    return (await vscode.window.showQuickPick(targets.map(target => ({
        label: target.name, description: [target.name === active ? t('activeProjectIndicator') : '',
            target.toolchain, target.device].filter(Boolean).join(' · '), target
    })), { title: t('targetCopySource'), matchOnDescription: true, ignoreFocusOut: true }))?.target;
}

export async function chooseTargetToDelete(targets: readonly KeilTarget[], active: string | undefined,
    diskActive: string | undefined, t: Text) {
    const choices = targets.filter(target => target.name !== active && target.name !== diskActive);
    if (!choices.length) return;
    return (await vscode.window.showQuickPick(choices.map(target => ({
        label: target.name, description: [target.toolchain, target.device].filter(Boolean).join(' · '), target
    })), { title: t('targetDelete'), matchOnDescription: true, ignoreFocusOut: true }))?.target;
}

export async function chooseMoveTargetGroup(target: KeilTarget, sourceGroup: number, t: Text) {
    const choices = target.groups.flatMap((group, index) => index === sourceGroup ? [] : [{
        label: group.name,
        description: [
            `#${index + 1}`,
            ...(target.groups.some((other, otherIndex) => otherIndex !== index && other.name === group.name)
                ? [t('duplicateGroupName')] : []),
            ...(group.excluded ? [t('excluded')] : [])
        ].join(' · '),
        detail: group.files.length ? t('sourceCount', String(group.files.length)) : undefined,
        group: index
    }]);
    return (await vscode.window.showQuickPick(choices, {
        title: t('moveFileGroup'), matchOnDescription: true, ignoreFocusOut: true
    }))?.group;
}

export async function promptSourceFile(parent: string, t: Text): Promise<string | undefined> {
    const defaultUri = vscode.Uri.file(join(parent, 'new.c'));
    const uri = await vscode.window.showSaveDialog({ title: t('createFile'), saveLabel: t('createFile'), defaultUri });
    if (!uri) return;
    if (uri.scheme !== 'file') throw new SourceCreationError('invalidSourceFile', uri.toString());
    return uri.fsPath;
}

export function promptSourceFolder(parent: string, t: Text) {
    return vscode.window.showInputBox({
        title: t('createFolder'), prompt: t('sourceFolderLocation', parent), ignoreFocusOut: true,
        validateInput: name => validSourceName(name) ? undefined : t('invalidSourceFolder')
    });
}

/** Normalizes a user-entered relative path; returns undefined for unsafe paths. */
function relativeSourcePath(value: string): string | undefined {
    const normalized = value.trim().replace(/\\/g, '/');
    if (!normalized || isAbsolute(normalized) || normalized.startsWith('/')) return undefined;
    const parts = normalized.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || !validSourceName(part))) return undefined;
    return parts.join('/');
}

const presetPaths = new Map<string, { name: string; at: number }>();

/** Supplies the name typed inline in the project tree to the next create command. */
export function presetSourcePath(parent: string, kind: 'file' | 'folder', name: string): boolean {
    const relativePath = relativeSourcePath(name);
    if (!relativePath) return false;
    presetPaths.set(`${kind}\0${keilPathKey(parent)}`, { name: relativePath, at: Date.now() });
    return true;
}

/** Explorer-style name prompt for a new file or folder; supports nested relative paths. */
export async function promptSourcePath(parent: string, kind: 'file' | 'folder', t: Text): Promise<string | undefined> {
    const key = `${kind}\0${keilPathKey(parent)}`;
    const preset = presetPaths.get(key);
    presetPaths.delete(key);
    if (preset && Date.now() - preset.at < 10_000) return preset.name;
    const value = kind === 'file' ? 'new.c' : 'NewFolder';
    const answer = await vscode.window.showInputBox({
        title: t(kind === 'file' ? 'createFile' : 'createFolder'),
        prompt: t(kind === 'file' ? 'sourceFileLocation' : 'sourceFolderLocation', parent),
        value,
        valueSelection: kind === 'file' ? [0, value.length - 2] : [0, value.length],
        placeHolder: value,
        ignoreFocusOut: true,
        validateInput: input => relativeSourcePath(input) ? undefined : t('invalidSourcePath')
    });
    return answer === undefined ? undefined : relativeSourcePath(answer);
}

export function canUseSourceDirectory(project: string, directory: string): boolean {
    const opened = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(directory));
    const sourceRoot = projectSourceRoot(project);
    const logical = !!sourcePathParts(sourceRoot, directory) && !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project));
    if (!opened && !logical) return false;
    try {
        const actual = realpathSync.native(directory);
        return statSync(actual).isDirectory() && (
            (!!opened && !!sourcePathParts(realpathSync.native(opened.uri.fsPath), actual))
            || (logical && !!sourcePathParts(realpathSync.native(sourceRoot), actual)));
    } catch {
        return false;
    }
}

export function sourceGroupStartDirectory(project: string, group: KeilSourceGroup): string {
    if (group.directory && canUseSourceDirectory(project, group.directory)) return group.directory;
    const directories = new Map(group.files.map(file => {
        const directory = dirname(file.path);
        return [keilPathKey(directory), directory] as const;
    }));
    const usable = [...directories.values()].filter(directory => canUseSourceDirectory(project, directory));
    return usable.length === 1 ? usable[0] : projectSourceRoot(project);
}

export async function chooseSourceGroup(project: string, target: KeilTarget, directory: string, t: Text,
    selectedFiles: readonly string[] = [], reserved: readonly string[] = []): Promise<number | string | undefined> {
    const { groups, name, defaultGroup } = sourceGroupChoices(project, target.groups, directory, selectedFiles, reserved);
    if (defaultGroup !== undefined) return defaultGroup;
    const items = groups.map(group => {
        const entry = target.groups[group];
        const duplicateName = groups.some(index => index !== group && target.groups[index].name === entry.name);
        return {
            label: entry.name,
            description: [duplicateName ? `#${group + 1}` : '', entry.excluded ? t('excluded') : ''].filter(Boolean).join(' · ') || undefined,
            detail: entry.files.map(file => relative(directory, file.path)).slice(0, 3).join(', ') || undefined,
            group: group as number | string
        };
    });
    items.push({ label: t('newSourceGroup', name), description: undefined, detail: undefined, group: name });
    return (await vscode.window.showQuickPick(items, {
        title: t('chooseSourceGroup', directory), ignoreFocusOut: true
    }))?.group;
}

export async function pickSourceFiles(parent: string, t: Text): Promise<string[]> {
    const uris = await vscode.window.showOpenDialog({
        title: t('addFiles'), defaultUri: vscode.Uri.file(parent),
        canSelectFiles: true, canSelectFolders: false, canSelectMany: true
    });
    return (uris ?? []).filter(uri => uri.scheme === 'file').map(uri => uri.fsPath);
}

export async function pickSourceFolder(parent: string, project: string, target: KeilTarget, t: Text) {
    const [uri] = await vscode.window.showOpenDialog({
        title: t('addSourceFolder'), defaultUri: vscode.Uri.file(parent), canSelectFolders: true, canSelectFiles: false
    }) ?? [];
    if (uri?.scheme !== 'file') return;
    const directory = uri.fsPath;
    const scan = await scanSourceDirectory(directory, sourceScanExclusions(project, target, directory),
        [dirname(project), projectSourceRoot(project)]);
    const complete = planSourceDirectoryImport(project, target, scan);
    if (!scan.files.length) return { directory, paths: [], edit: complete };
    const mode = await vscode.window.showQuickPick([
        { label: t('sourceImportAll'), description: t('sourceImportSummary', String(scan.files.length)), all: true },
        { label: t('sourceImportSelect'), all: false }
    ], { title: t('sourceImportMode'), placeHolder: directory, ignoreFocusOut: true });
    if (!mode) return;
    if (mode.all) return { directory, paths: scan.files, edit: complete };
    const items = unregisteredSourceFiles(target, scan.files).map(path => ({ label: relative(directory, path), path, picked: true }));
    if (!items.length) {
        void vscode.window.showInformationMessage(t('sourceFolderFilesAlreadyAdded'));
        return;
    }
    const picked = await vscode.window.showQuickPick(items, {
        title: t('selectSourceFiles'), placeHolder: directory, canPickMany: true, ignoreFocusOut: true
    });
    if (picked?.length) return { directory, paths: picked.map(item => item.path), edit: undefined };
}

export const importProducts = ['C251', 'C51', 'ARM'] as const satisfies readonly KeilProduct[];

export async function chooseProjects(t: Text, path?: string, architecture?: KeilProduct) {
    const product = architecture ?? (await vscode.window.showQuickPick(importProducts.map(product => ({
        label: product, detail: t('chooseProjectArchitecture', product), product
    })), { title: t('chooseArchitecture') }))?.product;
    if (!product) return;
    const uris = await vscode.window.showOpenDialog({
        title: t('chooseProjectArchitecture', product), openLabel: t('import'),
        defaultUri: path ? vscode.Uri.file(projectSourceRoot(path)) : vscode.workspace.workspaceFolders?.[0]?.uri,
        canSelectFiles: true, canSelectMany: true,
        filters: { [t('keilProjects')]: ['uvprojx', 'uvproj', 'uvmpw'] }
    });
    if (uris?.length) return { uris, product };
}

const importReasons: Record<ImportSkipReason, TextKey> = {
    'non-file': 'importNonFile', 'unsupported-extension': 'importUnsupportedFile',
    'missing-member-path': 'importMissingMemberPath', 'empty-workspace': 'importEmptyWorkspace',
    missing: 'importMissingFile', unreadable: 'importUnreadableFile',
    'invalid-workspace': 'importInvalidWorkspace', 'invalid-project': 'importInvalidProject',
    'invalid-options': 'importInvalidOptions', 'architecture-mismatch': 'importSkippedArchitecture'
};

function importMemberPath(path: string, workspace?: string, errorPath?: string) {
    const parts = errorPath && errorPath !== path ? [path, errorPath] : [path];
    if (workspace && workspace !== path) parts.push(workspace);
    return parts.join(' | ');
}

export function importSkipDetails(prepared: PreparedImport, t: Text) {
    return prepared.inputs.flatMap(input => [
        ...(input.reason ? [{ reason: input.reason, path: input.path, detail: importMemberPath(input.path, undefined, input.errorPath),
            error: input.error, products: [] as readonly KeilProduct[] }] : []),
        ...input.members.flatMap(member => member.reason ? [{
            reason: member.reason, path: member.path, detail: importMemberPath(member.path,
                input.kind === 'workspace' ? input.path : undefined, member.errorPath),
            error: member.error, products: member.products
        }] : [])
    ]).map(({ reason, products, ...row }) => ({
        ...row, description: [t(importReasons[reason]), products.join(', ')].filter(Boolean).join(' · ')
    }));
}

export function confirmImportPreview(prepared: PreparedImport, t: Text, changed: boolean): Promise<boolean> {
    type Item = vscode.QuickPickItem & { proceed?: boolean };
    const group = (key: TextKey): Item => ({ label: t(key), kind: vscode.QuickPickItemKind.Separator });
    const cancel: Item = { label: t('cancelOperation'), proceed: false };
    const picker = vscode.window.createQuickPick<Item>();
    picker.title = t('importPreview');
    picker.placeholder = changed ? t('importPreviewChanged') : undefined;
    picker.ignoreFocusOut = true;
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    const eligible = prepared.inputs.flatMap(input => input.members.filter(member => !member.reason).map(member => ({
        label: basename(member.path) || member.path,
        description: member.eligibleTargets.map(target => `${target.name} (${target.product})`).join(', '),
        detail: importMemberPath(member.path, input.kind === 'workspace' ? input.path : undefined)
    })));
    const skipped = importSkipDetails(prepared, t).map(({ path, description, detail }) => ({
        label: basename(path) || path, description, detail
    }));
    picker.items = [cancel, { label: t('importContinue'), proceed: true },
        group('importEligible'), ...eligible, ...(skipped.length ? [group('importSkipped'), ...skipped] : [])];
    picker.activeItems = [cancel];
    return new Promise(resolve => {
        let approved = false;
        const accept = picker.onDidAccept(() => {
            const item = picker.selectedItems[0];
            if (item?.proceed === undefined) return;
            approved = item.proceed;
            picker.hide();
        });
        const hide = picker.onDidHide(() => {
            accept.dispose();
            hide.dispose();
            picker.dispose();
            resolve(approved);
        });
        picker.show();
    });
}
