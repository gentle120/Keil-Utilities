import { execFile } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { lstatSync, readFileSync, renameSync, watch } from 'fs';
import { lstat, open, readFile, unlink, writeFile } from 'fs/promises';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from 'path';
import { keilCompilerElements, keilPathKey, KeilControls, KeilOutput, KeilProjectDocument,
    parseKeilProject, resolveKeilPath } from './KeilProjectDocument';
import { applyXmlEdits, decodeKeilXml, element, elements, escapeXml, insertXml, parseXml, setText, value, XmlEdit, XmlNode,
    sourceDirectoryMarker, xmlSourceDirectory, xmlTag } from './keilXml';
import { nativeTargetChanges, NativeValue } from './nativeTargetOptions';
import { literalSourcePath, sourcePathMatches, sourcePathTokenSpans } from './sourceTree';
import { compilerSelectionEdits, KeilCompilerSelection } from './compilerSelection';
import { armInheritedSwitches } from './compilerOptions';

export interface ProjectSnapshot {
    project: KeilProjectDocument;
    projectBytes: Buffer;
    optionsPath: string;
    optionsBytes?: Buffer;
    activeTarget?: string;
}

export class KeilXmlReadError extends Error {
    constructor(readonly kind: 'workspace' | 'project' | 'options', readonly path: string, cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
    }
}

export class ProjectConflict extends Error {
    constructor(readonly backupPath?: string, options?: ErrorOptions) {
        super(backupPath ? `Keil project files changed. The original contents were saved to ${backupPath}.`
            : 'Keil project files changed after they were loaded.', options);
    }
}

export function projectOptionsPath(projectPath: string): string {
    const extension = extname(projectPath);
    return projectPath.slice(0, -extension.length) + (/\.uvprojx$/i.test(extension) ? '.uvoptx' : '.uvopt');
}

interface KeilWorkspace {
    projects: string[];
    active?: string;
}

export interface KeilWorkspaceMember {
    readonly path: string;
    readonly reason?: 'missing-member-path' | 'unsupported-extension';
}

export async function readKeilWorkspace(file: string): Promise<KeilWorkspace> {
    const { projects, active } = await readKeilWorkspaceWithMembers(file);
    return { projects, active };
}

export async function readKeilWorkspaceWithMembers(file: string): Promise<KeilWorkspace & { members: KeilWorkspaceMember[] }> {
    const bytes = await readFile(file);
    let root: XmlNode;
    try {
        root = parseXml(decodeKeilXml(bytes).text);
        if (root.name !== 'ProjectWorkspace') throw new Error('Invalid µVision workspace.');
    } catch (error) {
        throw new KeilXmlReadError('workspace', file, error);
    }
    const projects = new Map<string, string>();
    const members: KeilWorkspaceMember[] = [];
    let active: string | undefined;
    for (const entry of elements(root, 'project')) {
        const name = value(entry, 'PathAndName');
        if (!name) {
            members.push({ path: file, reason: 'missing-member-path' });
            continue;
        }
        const path = resolveKeilPath(dirname(file), name);
        if (!/\.uvprojx?$/i.test(name)) {
            members.push({ path, reason: 'unsupported-extension' });
            continue;
        }
        const key = keilPathKey(path);
        if (!projects.has(key)) {
            projects.set(key, path);
            members.push({ path });
        }
        if (!active && value(entry, 'NodeIsActive') === '1') active = projects.get(key);
    }
    return { projects: [...projects.values()], active, members };
}

export function watchProject(file: string, changed: () => void, failed: (error: Error) => void): { close: () => void } {
    const root = dirname(file);
    const names = new Set([keilPathKey(file), keilPathKey(projectOptionsPath(file))]);
    let timer: NodeJS.Timeout | undefined;
    const watcher = watch(root, (_event, entry) => {
        if (!entry || names.has(keilPathKey(join(root, entry)))) {
            clearTimeout(timer);
            timer = setTimeout(changed, 120);
        }
    });
    watcher.on('error', failed);
    return {
        close() {
            clearTimeout(timer);
            watcher.close();
        }
    };
}

async function optionalRead(path: string): Promise<Buffer | undefined> {
    return readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
            throw error;
        }
        return undefined;
    });
}

function equalBytes(a: Buffer | undefined, b: Buffer | undefined): boolean {
    return a === b || (!!a && !!b && a.equals(b));
}

function optionsTargets(xml: string): XmlNode[] {
    const root = parseXml(xml);
    if (root.name !== 'ProjectOpt') {
        throw new Error('Invalid µVision options file.');
    }
    return elements(root, 'Target');
}

function targetFlag(target: XmlNode): XmlNode | undefined {
    return element(target, 'TargetOption', 'OPTFL', 'IsCurrentTarget');
}

export async function readProjectSnapshot(file: string, previous?: ProjectSnapshot): Promise<ProjectSnapshot> {
    const path = resolve(file);
    const optionsPath = projectOptionsPath(path);
    const [projectBytes, optionsBytes] = await Promise.all([readFile(path), optionalRead(optionsPath)]);
    const sameProject = previous?.project.path === path && previous.projectBytes.equals(projectBytes);
    if (sameProject && equalBytes(previous.optionsBytes, optionsBytes)) {
        return previous;
    }
    let project: KeilProjectDocument;
    try {
        project = sameProject ? previous.project : await parseKeilProject(path, decodeKeilXml(projectBytes).text);
    } catch (error) {
        throw new KeilXmlReadError('project', path, error);
    }
    let saved: (string | undefined)[] = [];
    if (optionsBytes) {
        try {
            saved = optionsTargets(decodeKeilXml(optionsBytes).text)
                .filter(target => value(targetFlag(target)) === '1')
                .map(target => value(target, 'TargetName'));
        } catch (error) {
            throw new KeilXmlReadError('options', optionsPath, error);
        }
    }
    const activeTarget = saved.length === 1 && project.targets.some(target => target.name === saved[0]) ? saved[0] : undefined;
    return { project, projectBytes, optionsPath, optionsBytes, activeTarget };
}

export async function assertProjectSnapshot(snapshot: ProjectSnapshot): Promise<void> {
    const [project, options] = await Promise.all([
        optionalRead(snapshot.project.path), optionalRead(snapshot.optionsPath)
    ]).catch((error: NodeJS.ErrnoException) => {
        if (windowsFileBusy(error)) throw new ProjectConflict(undefined, { cause: error });
        throw error;
    });
    if (!equalBytes(project, snapshot.projectBytes) || !equalBytes(options, snapshot.optionsBytes)) {
        throw new ProjectConflict();
    }
}

function windowsFileBusy(error: NodeJS.ErrnoException): boolean {
    return process.platform === 'win32' && error.code === 'EBUSY';
}

function assertUnchanged(path: string, expected?: Buffer): void {
    try {
        if (equalBytes(readFileSync(path), expected)) return;
    } catch (cause) {
        const error = cause as NodeJS.ErrnoException;
        if (windowsFileBusy(error)) throw new ProjectConflict(undefined, { cause });
        if (error.code !== 'ENOENT') throw error;
        if (!expected) return;
    }
    throw new ProjectConflict();
}

function assertWritable(stat: { isFile(): boolean; mode: number }): void {
    if (!stat.isFile() || !(stat.mode & 0o222)) {
        throw new Error('Only writable, regular Keil project files may be edited.');
    }
}

async function writeWindowsXml(pending: string, path: string, bytes: Buffer, companionPath: string, companionBytes?: Buffer): Promise<void> {
    const backup = `${pending}.bak`;
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = `
$ErrorActionPreference = 'Stop'
$original = [IO.File]::ReadAllBytes($env:KEIL_UTILITY_BACKUP)
$updated = [IO.File]::ReadAllBytes($env:KEIL_UTILITY_PENDING)
$sha = [Security.Cryptography.SHA256]::Create()
$file = $null
$companion = $null

function Get-StreamHash([IO.Stream]$stream) {
    [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
}

function Test-FilePresent([string]$path) {
    try {
        $null = [IO.File]::GetAttributes($path)
        return $true
    } catch [IO.FileNotFoundException] {
        return $false
    }
}

function Write-ProjectBytes([IO.FileStream]$stream, [byte[]]$data) {
    $stream.Position = 0
    $stream.Write($data, 0, $data.Length)
    $stream.SetLength($data.Length)
    $stream.Flush($true)
}

try {
    $expected = [BitConverter]::ToString($sha.ComputeHash($original)).Replace('-', '')
    try {
        $file = [IO.File]::Open($env:KEIL_UTILITY_FILE, 'Open', 'ReadWrite', 'None')
        try {
            $companion = [IO.File]::Open($env:KEIL_UTILITY_COMPANION, 'Open', 'Read', 'Read')
        } catch [IO.FileNotFoundException] {
            if ($env:KEIL_UTILITY_COMPANION_HASH) { exit 3 }
        }
    } catch [IO.IOException] {
        $code = $_.Exception.GetBaseException().HResult -band 0xffff
        if ($code -in 2, 3, 32, 33) { exit 3 }
        throw
    }
    if ((Get-StreamHash $file) -ne $expected) { exit 3 }
    if ($companion -and (Get-StreamHash $companion) -ne $env:KEIL_UTILITY_COMPANION_HASH) { exit 3 }
    $committed = $false
    try {
        Write-ProjectBytes $file $updated
        # A missing companion could have been created while the primary file was locked.
        $committed = $companion -or !(Test-FilePresent $env:KEIL_UTILITY_COMPANION)
    } finally {
        if (!$committed) { Write-ProjectBytes $file $original }
    }
    if (!$committed) { exit 3 }
} finally {
    if ($companion) { $companion.Dispose() }
    if ($file) { $file.Dispose() }
    $sha.Dispose()
}
`;
    // Keep a flushed copy for recovery before opening the shared file for in-place writes.
    const recovery = await open(backup, 'wx');
    let keepBackup = false;
    try {
        try {
            await recovery.writeFile(bytes);
            await recovery.sync();
        } finally {
            await recovery.close();
        }
        try {
            await new Promise<void>((resolve, reject) => {
                execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
                    windowsHide: true,
                    env: {
                        ...process.env,
                        KEIL_UTILITY_FILE: path,
                        KEIL_UTILITY_PENDING: pending,
                        KEIL_UTILITY_BACKUP: backup,
                        KEIL_UTILITY_COMPANION: companionPath,
                        KEIL_UTILITY_COMPANION_HASH: companionBytes ? createHash('sha256').update(companionBytes).digest('hex') : ''
                    }
                }, error => {
                    if (error) reject(error.code === 3 ? new ProjectConflict() : error);
                    else resolve();
                });
            });
        } catch (error) {
            if (!(error instanceof ProjectConflict) && !equalBytes(await optionalRead(path).catch(() => undefined), bytes)) {
                keepBackup = true;
                throw new ProjectConflict(backup, { cause: error });
            }
            throw error;
        }
    } finally {
        if (!keepBackup) await unlink(backup).catch(() => undefined);
    }
}

async function replaceXml(snapshot: ProjectSnapshot, path: string, bytes: Buffer, updated: Buffer, beforeWrite?: () => void): Promise<boolean> {
    if (bytes.equals(updated)) {
        await assertProjectSnapshot(snapshot);
        return false;
    }
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || windowsFileBusy(error)) throw new ProjectConflict(undefined, { cause: error });
        throw error;
    });
    assertWritable(stat);
    const pending = join(dirname(path), `.keil-utility-${randomUUID()}.tmp`);
    try {
        await writeFile(pending, updated, { mode: stat.mode & 0o777, flag: 'wx' });
        beforeWrite?.();
        // Check both files before editing either one.
        const editingProject = path === snapshot.project.path;
        const companion = editingProject ? snapshot.optionsPath : snapshot.project.path;
        const companionBytes = editingProject ? snapshot.optionsBytes : snapshot.projectBytes;
        assertUnchanged(companion, companionBytes);
        assertUnchanged(path, bytes);
        if (process.platform === 'win32') {
            await writeWindowsXml(pending, path, bytes, companion, companionBytes);
        } else {
            assertWritable(lstatSync(path));
            renameSync(pending, path);
        }
    } finally {
        await unlink(pending).catch(() => undefined);
    }
    return true;
}

export async function selectProjectTarget(snapshot: ProjectSnapshot, name: string, beforeWrite?: () => void): Promise<boolean> {
    if (!snapshot.project.targets.some(target => target.name === name)) {
        throw new Error('Keil target not found.');
    }
    if (!snapshot.optionsBytes) {
        await assertProjectSnapshot(snapshot);
        return false;
    }
    const { text, encode } = decodeKeilXml(snapshot.optionsBytes);
    const targets = optionsTargets(text);
    const selected = targets.filter(target => value(target, 'TargetName') === name);
    if (selected.length !== 1 || !targetFlag(selected[0])) {
        await assertProjectSnapshot(snapshot);
        return false;
    }
    const edits = targets.flatMap(target => {
        const flag = targetFlag(target);
        const expected = target === selected[0] ? '1' : '0';
        return flag && value(flag) !== expected ? [setText(text, flag, expected)] : [];
    });
    const updated = applyXmlEdits(text, edits);
    parseXml(updated);
    await replaceXml(snapshot, snapshot.optionsPath, snapshot.optionsBytes, encode(updated), beforeWrite);
    return true;
}

export async function disableBuildSound(snapshot: ProjectSnapshot, beforeWrite?: () => void): Promise<ProjectSnapshot> {
    const bytes = snapshot.optionsBytes;
    if (!bytes) return snapshot;
    const { text, encode } = decodeKeilXml(bytes);
    const edits = optionsTargets(text).flatMap(target => {
        const sound = element(target, 'TargetOption', 'OPTTT', 'BeepAtEnd');
        return sound && value(sound) !== '0' ? [setText(text, sound, '0')] : [];
    });
    if (!edits.length) return snapshot;
    const optionsBytes = encode(applyXmlEdits(text, edits));
    await replaceXml(snapshot, snapshot.optionsPath, bytes, optionsBytes, beforeWrite);
    return { ...snapshot, optionsBytes };
}

export type AddSourceFiles = { kind: 'addFiles'; group: number | string; paths: string[] };
export type AddSourceGroup = { kind: 'addGroup'; name: string; directory?: string };
export type SourcePathEdit =
    | { kind: 'removeSourcePaths'; paths: readonly string[]; directories?: readonly string[]; dropEmptyGroups?: boolean }
    | { kind: 'renameSourcePath'; from: string; to: string; directory: boolean };
export type SourceControlsEdit = {
    kind: 'sourceControls';
    group: number;
    file?: number;
    language: 'compiler' | 'assembler';
    controls: Partial<KeilControls>;
};

export type ProjectEdit =
    | AddSourceGroup
    | { kind: 'renameGroup'; group: number; name: string }
    | { kind: 'removeGroup'; group: number }
    | { kind: 'moveFile'; group: number; file: number; targetGroup: number }
    | AddSourceFiles
    | { kind: 'addSourceBatches'; batches: (AddSourceFiles | AddSourceGroup)[] }
    | SourcePathEdit
    | SourceControlsEdit
    | { kind: 'removeFile'; group: number; file: number }
    | { kind: 'includeGroup'; group: number; included: boolean }
    | { kind: 'includeFile'; group: number; file: number; included: boolean }
    | { kind: 'selectCompiler'; compiler: KeilCompilerSelection }
    | { kind: 'compiler'; includePath: string; define: string; undefine: string }
    | { kind: 'output'; directory: string; name: string; hex: boolean }
    | { kind: 'settings'; compiler?: KeilControls; output?: KeilOutput; native?: Partial<Record<string, NativeValue>> };

export function sourceGroupNameKey(name: string): string {
    return posix.normalize(name.trim().replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase();
}

function groupLabel(name: string, groups: XmlNode[], selected?: XmlNode): string {
    const trimmed = name.trim();
    const key = sourceGroupNameKey(trimmed);
    if (!trimmed || /[\u0000-\u001f]/.test(trimmed) ||
        groups.some(group => group !== selected && sourceGroupNameKey(value(group, 'GroupName') ?? '') === key)) {
        throw new Error('The source group name is empty, invalid, or already in use.');
    }
    return trimmed;
}

function extensionType(file: string): string {
    const ext = extname(file).toLowerCase();
    if (ext === '.c') {
        return '1';
    }
    if (['.s', '.asm', '.a51', '.a251', '.src'].includes(ext)) {
        return '2';
    }
    if (['.o', '.obj'].includes(ext)) {
        return '3';
    }
    if (['.a', '.lib'].includes(ext)) {
        return '4';
    }
    return ['.cpp', '.cxx', '.cc', '.c++'].includes(ext) ? '8' : '5';
}

function addSourceFiles(xml: string, target: XmlNode, container: XmlNode | undefined, groups: XmlNode[],
    edit: AddSourceFiles, root: string, rte: readonly string[]): XmlEdit[] {
    const name = typeof edit.group === 'string' ? edit.group : undefined;
    const group = typeof edit.group === 'number' ? groups[edit.group] : undefined;
    if (!group && name === undefined) throw new ProjectConflict();

    const existing = new Set(rte.concat(groups.flatMap(node => elements(node, 'Files')).flatMap(block => elements(block, 'File'))
        .flatMap(node => {
            const path = value(node, 'FilePath');
            return path ? [keilPathKey(resolveKeilPath(root, path))] : [];
        })));
    const additions: string[] = [];
    for (const file of edit.paths) {
        if (!isAbsolute(file) || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\)/i.test(file))) {
            throw new Error('An added source file must have an absolute local path.');
        }
        const id = keilPathKey(file);
        if (existing.has(id)) continue;
        existing.add(id);
        const projectPath = relative(root, file).replace(/[\\/]/g, '\\');
        additions.push(`<File>${xmlTag('FileName', basename(file))}${xmlTag('FileType', extensionType(file))}${xmlTag('FilePath', projectPath)}</File>`);
    }
    if (!additions.length) return [];

    const files = `<Files>${additions.join('')}</Files>`;
    if (group) {
        const blocks = elements(group, 'Files');
        return [blocks.length ? insertXml(xml, blocks[blocks.length - 1], additions.join('')) : insertXml(xml, group, files)];
    }
    const child = `<Group>${xmlTag('GroupName', groupLabel(name!, groups))}${files}</Group>`;
    return [container ? insertXml(xml, container, child) : insertXml(xml, target, `<Groups>${child}</Groups>`)];
}

function removeXml(xml: string, node: Pick<XmlNode, 'start' | 'end'>): XmlEdit {
    const start = xml.lastIndexOf('\n', node.start - 1) + 1;
    const end = xml.indexOf('\n', node.end);
    return end !== -1 && !xml.slice(start, node.start).trim() && !xml.slice(node.end, end).trim()
        ? { start, end: end + 1, value: '' }
        : { start: node.start, end: node.end, value: '' };
}

function validatedTargetName(name: string, targets: readonly XmlNode[]): string {
    const normalized = name.trim();
    if (!normalized || normalized.length > 64 || /["\u0000-\u001f]/.test(normalized)) {
        throw new Error('Invalid target name.');
    }
    if (targets.some(target => (value(target, 'TargetName') ?? '').toLowerCase() === normalized.toLowerCase())) {
        throw new Error(`Target name "${normalized}" already exists.`);
    }
    return normalized;
}

export async function createProjectTarget(snapshot: ProjectSnapshot, name: string, copyFrom: string,
    beforeWrite?: () => void): Promise<ProjectSnapshot> {
    const { text, encode } = decodeKeilXml(snapshot.projectBytes);
    const document = parseXml(text);
    const targetsContainer = element(document, 'Targets');
    const targets = elements(targetsContainer, 'Target');
    if (!targetsContainer || !targets.length) throw new Error('The Keil project has no target to copy.');
    const targetName = validatedTargetName(name, targets);
    const sourceMatches = targets.filter(target => value(target, 'TargetName') === copyFrom);
    if (sourceMatches.length !== 1) throw new Error('The source target was not found or is ambiguous.');

    const source = sourceMatches[0];
    const nameNode = element(source, 'TargetName');
    if (!nameNode) throw new Error('The source target has no name field.');
    const sourceXml = text.slice(source.start, source.end);
    const nameStart = nameNode.content - source.start;
    const nameEnd = nameNode.close - source.start;
    const copiedXml = `${sourceXml.slice(0, nameStart)}${escapeXml(targetName)}${sourceXml.slice(nameEnd)}`;
    const edits = [insertXml(text, targetsContainer, copiedXml)];
    const copyRteBindings = (node: XmlNode) => {
        if (node.name === 'targetInfos') {
            const bindings = elements(node, 'targetInfo').filter(info => info.attributes.name === copyFrom);
            const copies = bindings.map(info => {
                const attributes = { ...info.attributes, name: targetName };
                const opening = `<${info.name}${Object.entries(attributes).map(([name, value]) =>
                    ` ${name}="${escapeXml(value).replace(/"/g, '&quot;')}"`).join('')}`;
                return info.selfClosing ? `${opening}/>` : `${opening}>${text.slice(info.content, info.end)}`;
            });
            if (copies.length) edits.push(insertXml(text, node, copies.join('')));
        } else {
            for (const child of node.children) copyRteBindings(child);
        }
    };
    const rte = element(document, 'RTE');
    if (rte) copyRteBindings(rte);
    const updated = applyXmlEdits(text, edits);
    const project = await parseKeilProject(snapshot.project.path, updated);
    const projectBytes = encode(updated);
    return await replaceXml(snapshot, snapshot.project.path, snapshot.projectBytes, projectBytes, beforeWrite)
        ? { ...snapshot, project, projectBytes } : snapshot;
}

function removeRteTargetBindings(xml: string, node: XmlNode, name: string): { removed: boolean; edits: XmlEdit[] } {
    const bindings = elements(node, 'targetInfos').flatMap(infos => elements(infos, 'targetInfo'));
    const matching = bindings.filter(info => info.attributes.name === name);
    if (matching.length && matching.length === bindings.length &&
        ['api', 'component', 'file', 'instance'].includes(node.name)) {
        return { removed: true, edits: [removeXml(xml, node)] };
    }
    const children = node.children.filter(child => child.name !== 'targetInfos')
        .map(child => ({ node: child, result: removeRteTargetBindings(xml, child, name) }));
    const instances = children.filter(child => child.node.name === 'instance');
    if (node.name === 'file' && instances.length && instances.every(child => child.result.removed)) {
        return { removed: true, edits: [removeXml(xml, node)] };
    }
    return {
        removed: false,
        edits: [...matching.map(info => removeXml(xml, info)), ...children.flatMap(child => child.result.edits)]
    };
}

export async function deleteProjectTarget(snapshot: ProjectSnapshot, name: string,
    beforeWrite?: () => void): Promise<ProjectSnapshot> {
    const { text, encode } = decodeKeilXml(snapshot.projectBytes);
    const document = parseXml(text);
    const targets = elements(element(document, 'Targets'), 'Target');
    const matches = targets.filter(target => value(target, 'TargetName') === name);
    if (matches.length !== 1) throw new Error('The Keil target was not found or is ambiguous.');
    if (targets.length <= 1) throw new Error('The last target in a Keil project cannot be deleted.');
    if (snapshot.activeTarget === name) throw new Error('The active target cannot be deleted.');

    const rte = element(document, 'RTE');
    const edits = [removeXml(text, matches[0]), ...(rte ? removeRteTargetBindings(text, rte, name).edits : [])];
    const updated = applyXmlEdits(text, edits);
    const project = await parseKeilProject(snapshot.project.path, updated);
    const projectBytes = encode(updated);
    let optionsBytes: Buffer | undefined;
    if (snapshot.optionsBytes) {
        const options = decodeKeilXml(snapshot.optionsBytes);
        const optionsTarget = optionsTargets(options.text).filter(target => value(target, 'TargetName') === name);
        if (optionsTarget.length === 1) {
            optionsBytes = options.encode(applyXmlEdits(options.text, [removeXml(options.text, optionsTarget[0])]));
        }
    }
    const written = await replaceXml(snapshot, snapshot.project.path, snapshot.projectBytes, projectBytes, beforeWrite);
    if (!written) return snapshot;

    const next = { ...snapshot, project, projectBytes };
    if (!optionsBytes || !snapshot.optionsBytes) return next;
    try {
        await replaceXml(next, snapshot.optionsPath, snapshot.optionsBytes, optionsBytes, beforeWrite);
    } catch (error) {
        // Keep the two files consistent if the companion write fails.
        try {
            await replaceXml(next, snapshot.project.path, projectBytes, snapshot.projectBytes, beforeWrite);
        } catch (rollbackError) {
            throw new Error(`Could not restore ${snapshot.project.path} after companion write failed (${error instanceof Error ? error.message : String(error)}): ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`, { cause: rollbackError });
        }
        throw error;
    }
    return { ...next, optionsBytes };
}

function sourceMarkerNode(xml: string, group: XmlNode): Pick<XmlNode, 'start' | 'end'> | undefined {
    const marker = sourceDirectoryMarker(group);
    if (!marker) return;
    const comment = xmlSourceDirectory(marker);
    let cursor = group.content;
    for (const child of [...group.children, { start: group.close, end: group.close }]) {
        const start = xml.indexOf(comment, cursor);
        if (start >= cursor && start + comment.length <= child.start) return { start, end: start + comment.length };
        cursor = child.end;
    }
}

function renamedPath(path: string, edit: Extract<SourcePathEdit, { kind: 'renameSourcePath' }>): string | undefined {
    if (!sourcePathMatches(path, edit.from, edit.directory ? 'folder' : 'file')) return;
    return edit.directory ? join(edit.to, relative(edit.from, path)) : edit.to;
}

function nativePathFields(target: XmlNode): { node: XmlNode; list: boolean }[] {
    const fields: { node: XmlNode; list: boolean }[] = [];
    const add = (parent: XmlNode | undefined, name: string, list = false) => {
        const node = element(parent, name);
        if (node && !node.children.length) fields.push({ node, list });
    };
    const settings = element(target, 'TargetOption');
    const common = element(settings, 'TargetCommonOption');
    add(common, 'IncludePath', true);
    add(common, 'OutputDirectory');
    add(common, 'ListingPath');
    for (const type of keilCompilerElements) {
        const own = element(settings, type.target);
        const linker = element(own, type.product === 'ARM' ? 'LDads' : 'Lx51');
        add(linker, type.product === 'ARM' ? 'ScatterFile' : 'LinkerCmdFile');
        if (type.product === 'ARM') add(linker, 'IncludeLibsPath', true);
        const controls = (options: XmlNode | undefined) => {
            add(element(options, type.compiler, 'VariousControls'), 'IncludePath', true);
            add(element(options, type.assembler, 'VariousControls'), 'IncludePath', true);
        };
        controls(own);
        for (const group of elements(element(target, 'Groups'), 'Group')) {
            const groupOptions = element(group, 'GroupOption');
            controls(element(groupOptions, type.group));
            if (type.product === 'C251') controls(element(groupOptions, 'Group51'));
            for (const file of elements(group, 'Files').flatMap(block => elements(block, 'File'))) {
                const fileOptions = element(file, 'FileOption');
                controls(element(fileOptions, type.file));
                if (type.product === 'C251') controls(element(fileOptions, 'File51'));
            }
        }
    }
    return [...new Map(fields.map(field => [field.node, field])).values()];
}

function renameConfiguredPath(raw: string, root: string, edit: Extract<SourcePathEdit, { kind: 'renameSourcePath' }>): string {
    const token = raw.trim();
    const quoted = token.startsWith('"') && token.endsWith('"');
    const configured = quoted ? token.slice(1, -1) : token;
    const path = literalSourcePath(root, raw);
    if (!path) return raw;
    const next = renamedPath(path, edit);
    if (next === undefined) return raw;
    const slash = configured.includes('/') && !configured.includes('\\') ? '/' : '\\';
    let result = isAbsolute(configured.replace(/[\\/]/g, '/')) ? next : relative(root, next) || '.';
    result = result.replace(/[\\/]/g, slash);
    if (/^\.[\\/]/.test(configured) && !isAbsolute(result) && !result.startsWith('.')) result = `.${slash}${result}`;
    if (/[\\/]$/.test(configured) && !result.endsWith(slash)) result += slash;
    const padding = raw.indexOf(token);
    return raw.slice(0, padding) + (quoted ? `"${result}"` : result) + raw.slice(padding + token.length);
}

function renameConfiguredPaths(raw: string, root: string, edit: Extract<SourcePathEdit, { kind: 'renameSourcePath' }>,
    list: boolean): string {
    const tokens = sourcePathTokenSpans(raw, list);
    if (!tokens) return raw;
    let cursor = 0;
    let result = '';
    for (const { start, end } of tokens) {
        result += raw.slice(cursor, start) + renameConfiguredPath(raw.slice(start, end), root, edit);
        cursor = end;
    }
    return result + raw.slice(cursor);
}

export function editSourcePathsXml(xml: string, project: string, edit: SourcePathEdit): string {
    const root = dirname(project);
    const paths = edit.kind === 'removeSourcePaths' ? [...edit.paths, ...(edit.directories ?? [])] : [edit.from, edit.to];
    if (paths.some(path => !isAbsolute(path))) throw new Error('Source paths must be absolute local paths.');
    const document = parseXml(xml);
    const targets = elements(element(document, 'Targets'), 'Target');
    const edits: XmlEdit[] = [];
    if (edit.kind === 'renameSourcePath') {
        const rte = elements(element(document, 'RTE'), 'files').flatMap(block => elements(block, 'file'))
            .flatMap(file => elements(file, 'instance')).flatMap(instance => value(instance) ?? []);
        if (rte.some(path => renamedPath(resolveKeilPath(root, path), edit) !== undefined)) {
            throw new Error('RTE-managed sources cannot be renamed.');
        }
    }
    for (const target of targets) {
        for (const group of elements(element(target, 'Groups'), 'Group')) {
            const marker = sourceDirectoryMarker(group);
            const markerNode = marker && sourceMarkerNode(xml, group);
            if (edit.kind === 'removeSourcePaths' && edit.dropEmptyGroups) {
                const fileNodes = elements(group, 'Files').flatMap(block => elements(block, 'File'));
                const removable = (file: XmlNode) => {
                    const filePath = value(element(file, 'FilePath'));
                    if (!filePath) return false;
                    const absolute = resolveKeilPath(root, filePath);
                    return edit.paths.some(source => sourcePathMatches(absolute, source, 'file'))
                        || !!edit.directories?.some(source => sourcePathMatches(absolute, source, 'folder'));
                };
                const markerRemoved = !!marker && !!markerNode &&
                    !!edit.directories?.some(path => sourcePathMatches(resolveKeilPath(root, marker), path, 'folder'));
                if (fileNodes.length > 0 && fileNodes.every(removable) && (!marker || markerRemoved)) {
                    edits.push(removeXml(xml, group));
                    continue;
                }
            }
            if (marker && markerNode) {
                const directory = resolveKeilPath(root, marker);
                if (edit.kind === 'removeSourcePaths') {
                    if (edit.directories?.some(path => sourcePathMatches(directory, path, 'folder'))) {
                        edits.push(removeXml(xml, markerNode));
                    }
                } else {
                    const next = renamedPath(directory, edit);
                    if (next !== undefined && next !== directory) {
                        edits.push({ ...markerNode, value: xmlSourceDirectory(relative(root, next).replace(/\\/g, '/') || '.') });
                    }
                }
            }
            for (const file of elements(group, 'Files').flatMap(block => elements(block, 'File'))) {
                const field = element(file, 'FilePath');
                const configured = value(field);
                if (!field || !configured) continue;
                const path = resolveKeilPath(root, configured);
                if (edit.kind === 'removeSourcePaths') {
                    if (edit.paths.some(source => sourcePathMatches(path, source, 'file')) ||
                        edit.directories?.some(source => sourcePathMatches(path, source, 'folder'))) edits.push(removeXml(xml, file));
                    continue;
                }
                const next = renamedPath(path, edit);
                if (next === undefined || next === path) continue;
                edits.push(setText(xml, field, relative(root, next).replace(/[\\/]/g, '\\')));
                if (!edit.directory) {
                    let missing = '';
                    for (const [tag, text] of [['FileName', basename(next)], ['FileType', extensionType(next)]]) {
                        const field = element(file, tag);
                        if (field) {
                            if (value(field) !== text) edits.push(setText(xml, field, text));
                        } else missing += xmlTag(tag, text);
                    }
                    if (missing) edits.push(insertXml(xml, file, missing, element(file, 'FilePath')));
                }
            }
        }
        if (edit.kind === 'renameSourcePath') {
            for (const { node, list } of nativePathFields(target)) {
                const next = renameConfiguredPaths(node.text, root, edit, list);
                if (next !== node.text) edits.push(setText(xml, node, next));
            }
        }
    }
    const updated = applyXmlEdits(xml, edits);
    parseXml(updated);
    return updated;
}

type CompilerTags = typeof keilCompilerElements[number];

const xmlFields = (fields: Record<string, string>) => Object.entries(fields).map(([name, text]) => xmlTag(name, text)).join('');
const controlDefaults = { MiscControls: '', Define: '', Undefine: '', IncludePath: '' };
const controlsXml = (fields: Record<string, string>) => `<VariousControls>${xmlFields({ ...controlDefaults, ...fields })}</VariousControls>`;
const emptyControls = controlsXml({});

function inheritedSourceSwitches(type: CompilerTags, language: SourceControlsEdit['language']): Record<string, string> {
    // µVision uses separate inherit sentinels for switches, optimization and warning levels.
    const compiler: Record<string, string> = type.product === 'ARM' ? armInheritedSwitches : type.product === 'C51' ? {
        RegisterColoring: '2', VariablesInOrder: '2', IntegerPromotion: '2', uAregs: '2', UseInterruptVector: '2',
        Fuzzy: '8', Optimize: '10', WarningLevel: '3', SizeSpeed: '2', ObjectExtend: '2', ACallAJmp: '2',
        InterruptVectorAddress: '0'
    } : {
        RegColor: '2', uOrder: '2', uAlias: '2', uRentF: '2', uUch: '2', uFlt64: '2',
        Fuzzy: '8', Optim: '10', wLevel: '4', SizSpd: '2', AcaOpt: '2'
    };
    const assembler: Record<string, string> = type.product === 'ARM' ? {
        interw: '2', Ropi: '2', Rwpi: '2', thumb: '2', SplitLS: '2', SwStkChk: '2', NoWarn: '2', uSurpInc: '2'
    } : { UseMpl: '2', UseStandard: '2', UseCase: '2', UseMod51: '2' };
    return language === 'compiler' ? compiler : assembler;
}

function defaultGroupOptions(type: CompilerTags): string {
    return `<${type.group}><${type.compiler}>${xmlFields(inheritedSourceSwitches(type, 'compiler'))}${emptyControls}</${type.compiler}>` +
        `<${type.assembler}>${xmlFields(inheritedSourceSwitches(type, 'assembler'))}${emptyControls}</${type.assembler}></${type.group}>`;
}

function sourceCommonProperties(state: '0' | '1' | '2'): string {
    return `<CommonProperty>${xmlFields({
        UseCPPCompiler: '2', RVCTCodeConst: '0', RVCTZI: '0', RVCTOtherData: '0', ModuleSelection: '0',
        IncludeInBuild: state, AlwaysBuild: '2', GenerateAssemblyFile: '2', AssembleAssemblyFile: '2',
        PublicsOnly: '2', StopOnExitCode: '11', CustomArgument: '', IncludeLibraryModules: ''
    })}</CommonProperty>`;
}

function uniqueSourceChild(parent: XmlNode | undefined, name: string): XmlNode | undefined {
    const children = elements(parent, name);
    if (children.length > 1) throw new Error(`Ambiguous source options: duplicated ${name}.`);
    return children[0];
}

function sourceControlsEdits(xml: string, node: XmlNode, type: CompilerTags, edit: SourceControlsEdit): XmlEdit[] {
    const scope = edit.file === undefined ? 'group' : 'file';
    if (edit.language !== 'compiler' && edit.language !== 'assembler') throw new Error('Invalid source options language.');
    const fields: Record<string, string> = { includePath: 'IncludePath', define: 'Define', undefine: 'Undefine', misc: 'MiscControls' };
    const values: Record<string, string> = {};
    for (const [key, text] of Object.entries(edit.controls)) {
        if (!Object.prototype.hasOwnProperty.call(fields, key) || (text !== undefined && typeof text !== 'string')) {
            throw new Error('Invalid source control field.');
        }
        if (text !== undefined) values[fields[key]] = text;
    }
    if (!Object.keys(values).length) return [];
    const optionTag = scope === 'group' ? 'GroupOption' : 'FileOption';
    const option = uniqueSourceChild(node, optionTag);
    const native = uniqueSourceChild(option, type[scope]);
    const legacy = type.product === 'C251' ? uniqueSourceChild(option, scope === 'group' ? 'Group51' : 'File51') : undefined;
    const languageTag = type[edit.language];
    const nativeCompiler = uniqueSourceChild(native, languageTag);
    const legacyCompiler = uniqueSourceChild(legacy, languageTag);
    // Match the parser's per-language C251 fallback; never create a shadow block.
    const compiler = nativeCompiler ?? legacyCompiler;
    const controls = uniqueSourceChild(compiler, 'VariousControls');
    if (controls) return setControlsFields(xml, controls, values);
    const nonempty = Object.fromEntries(Object.entries(values).filter(([, text]) => text !== ''));
    // A C251 file compiler scope replaces structured group includes, even when explicitly empty.
    const clearC251FileIncludes = type.product === 'C251' && scope === 'file' &&
        edit.language === 'compiler' && values.IncludePath === '';
    if (!Object.keys(nonempty).length && !clearC251FileIncludes) return [];
    const controlsBlock = controlsXml(nonempty);
    if (compiler) return [insertXml(xml, compiler, controlsBlock)];
    const compilerXml = `<${languageTag}>${xmlFields(inheritedSourceSwitches(type, edit.language))}${controlsBlock}</${languageTag}>`;
    const platform = native ?? legacy;
    if (platform) return [insertXml(xml, platform, compilerXml)];
    const platformXml = `<${type[scope]}>${compilerXml}</${type[scope]}>`;
    if (option) return [insertXml(xml, option, platformXml)];
    const commonXml = sourceCommonProperties('2');
    return [insertXml(xml, node, `<${optionTag}>${commonXml}${platformXml}</${optionTag}>`, element(node, 'Files'))];
}

function includeEdit(xml: string, node: XmlNode, type: CompilerTags, scope: 'group' | 'file', state: '0' | '1' | '2'): XmlEdit | undefined {
    const tag = scope === 'group' ? 'GroupOption' : 'FileOption';
    const option = element(node, tag);
    const common = element(option, 'CommonProperty');
    const flag = element(common, 'IncludeInBuild');
    if (flag) {
        return value(flag) === state ? undefined : setText(xml, flag, state);
    }
    if (state === '2') return;
    const field = xmlTag('IncludeInBuild', state);
    if (common) {
        return insertXml(xml, common, field, element(common, 'AlwaysBuild'));
    }
    const commonXml = sourceCommonProperties(state);
    if (option) return insertXml(xml, option, commonXml, option.children[0]);
    const platform = scope === 'group' ? defaultGroupOptions(type) : `<${type.file}/>`;
    return insertXml(xml, node, `<${tag}>${commonXml}${platform}</${tag}>`, element(node, 'Files'));
}

function setFields(xml: string, parent: XmlNode | undefined, values: Record<string, string>, order?: string[]): XmlEdit[] {
    if (!parent) {
        throw new Error('This target has no corresponding µVision settings block.');
    }
    const extra = new Map<XmlNode | undefined, string>();
    const edits: XmlEdit[] = [];
    const entries = Object.entries(values);
    if (order) entries.sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
    for (const [name, next] of entries) {
        const field = element(parent, name);
        if (field && value(field) !== next) {
            edits.push(setText(xml, field, next));
        } else if (!field && next) {
            const before = order?.includes(name)
                ? parent.children.find(child => order.indexOf(child.name) > order.indexOf(name)) : undefined;
            extra.set(before, (extra.get(before) ?? '') + xmlTag(name, next));
        }
    }
    for (const [before, content] of extra) edits.push(insertXml(xml, parent, content, before));
    return edits;
}

function setControlsFields(xml: string, parent: XmlNode | undefined, values: Record<string, string>): XmlEdit[] {
    if (!parent) throw new Error('This target has no corresponding µVision settings block.');
    const names = Object.keys(controlDefaults);
    const fields = names.map(name => uniqueSourceChild(parent, name));
    const updates = new Map<XmlNode, XmlEdit>();
    for (let index = 0; index < names.length; index++) {
        const field = fields[index];
        const next = values[names[index]];
        if (field && next !== undefined && value(field) !== next) updates.set(field, setText(xml, field, next));
    }
    if (!updates.size && !names.some((name, index) => !fields[index] && values[name])) return [];
    const existing = parent.children.filter(field => names.includes(field.name));
    if (existing.length === names.length && existing.every((field, index) => field === fields[index])) {
        return [...updates.values()];
    }
    // Native VariousControlsType is a required sequence; keep unknown XML between its original field slots.
    const contents = names.map((name, index) => {
        const field = fields[index];
        if (!field) return xmlTag(name, values[name] ?? '');
        const update = updates.get(field);
        return update ? xml.slice(field.start, update.start) + update.value + xml.slice(update.end, field.end)
            : xml.slice(field.start, field.end);
    });
    if (!existing.length) return [insertXml(xml, parent, contents.join(''), parent.children[0])];
    const outOfOrder = existing.some((field, index) => index > 0 &&
        names.indexOf(field.name) < names.indexOf(existing[index - 1].name));
    let cursor = 0;
    return existing.map((field, index) => {
        const end = index === existing.length - 1 ? names.length : outOfOrder ? cursor + 1 : names.indexOf(field.name) + 1;
        const replacement = contents.slice(cursor, end).join('');
        cursor = end;
        return { start: field.start, end: field.end, value: replacement };
    });
}

function settingsEdits(xml: string, settings: XmlNode, type: CompilerTags & { ac6?: boolean }, compiler?: KeilControls, output?: KeilOutput,
    native?: Partial<Record<string, NativeValue>>): XmlEdit[] {
    const edits: XmlEdit[] = [];
    const changed = nativeTargetChanges(settings, type, native ?? {});
    if (output) {
        if (!output.name.trim() || /[\\/:*?"<>|\u0000-\u001f]/.test(output.name)) {
            throw new Error('Invalid µVision output name.');
        }
        const directory = output.directory.replace(/\//g, '\\');
        const common = element(settings, 'TargetCommonOption');
        if (!common) throw new Error('This target has no corresponding µVision settings block.');
        changed.set(common, {
            ...changed.get(common),
            OutputDirectory: directory && !directory.endsWith('\\') ? `${directory}\\` : directory,
            OutputName: output.name.trim(), CreateHexFile: output.hex ? '1' : '0'
        });
    }
    if (compiler) {
        const block = element(settings, type.target, type.compiler);
        const values: Record<string, string> = {
            ...(compiler.misc !== undefined && { MiscControls: compiler.misc }),
            Define: compiler.define, Undefine: compiler.undefine, IncludePath: compiler.includePath
        };
        const controls = element(block, 'VariousControls');
        if (!controls && block) {
            edits.push(insertXml(xml, block, controlsXml(values)));
        } else {
            edits.push(...setControlsFields(xml, controls, values));
        }
    }
    for (const [node, fields] of changed) {
        const order = node.name === type.compiler
            ? [...Object.keys(inheritedSourceSwitches(type, 'compiler')), 'VariousControls']
            : node.name === 'ArmAdsMisc' && fields.useUlib !== undefined
                ? ['useUlib', 'EndSel', 'uLtcg', 'RoSelD', 'RwSelD', 'CodeSel', 'OptFeed', 'OnChipMemories'] : undefined;
        edits.push(...setFields(xml, node, fields, order));
    }
    return edits;
}

function projectEdits(xml: string, target: XmlNode, edit: Exclude<ProjectEdit, { kind: 'addSourceBatches' } | SourcePathEdit>, root: string,
    rte: readonly string[]): XmlEdit[] {
    if (edit.kind === 'selectCompiler') return compilerSelectionEdits(xml, target, edit.compiler);
    const settings = element(target, 'TargetOption')!;
    const type = keilCompilerElements.find(type => element(settings, type.target))!;
    if (edit.kind === 'settings') return settingsEdits(xml, settings, { ...type, ac6: value(target, 'uAC6') === '1' },
        edit.compiler, edit.output, edit.native);
    if (edit.kind === 'compiler') return settingsEdits(xml, settings, type, edit);
    if (edit.kind === 'output') return settingsEdits(xml, settings, type, undefined, edit);

    const container = element(target, 'Groups');
    const groups = elements(container, 'Group');
    if (edit.kind === 'addFiles') return addSourceFiles(xml, target, container, groups, edit, root, rte);
    if (edit.kind === 'addGroup') {
        const marker = edit.directory ? xmlSourceDirectory(relative(root, edit.directory).replace(/\\/g, '/') || '.') : '';
        const child = `<Group>${xmlTag('GroupName', groupLabel(edit.name, groups))}${marker}</Group>`;
        return [container ? insertXml(xml, container, child) : insertXml(xml, target, `<Groups>${child}</Groups>`)];
    }
    const group = groups[edit.group];
    if (!group || !Number.isSafeInteger(edit.group) || edit.group < 0) {
        throw new ProjectConflict();
    }
    if (edit.kind === 'sourceControls' && edit.file === undefined) return sourceControlsEdits(xml, group, type, edit);
    if (edit.kind === 'renameGroup') {
        if (value(group, 'GroupName') === edit.name.trim()) return [];
        return [setText(xml, element(group, 'GroupName')!, groupLabel(edit.name, groups, group))];
    }
    if (edit.kind === 'removeGroup') {
        return [removeXml(xml, group)];
    }
    if (edit.kind === 'includeGroup') {
        const change = includeEdit(xml, group, type, 'group', edit.included ? '2' : '0');
        return change ? [change] : [];
    }
    const blocks = elements(group, 'Files');
    const files = blocks.flatMap(block => elements(block, 'File')).filter(node => value(node, 'FilePath'));
    const fileIndex = edit.file;
    if (fileIndex === undefined || !Number.isSafeInteger(fileIndex) || fileIndex < 0) throw new ProjectConflict();
    const file = files[fileIndex];
    if (!file) throw new ProjectConflict();
    if (edit.kind === 'sourceControls') return sourceControlsEdits(xml, file, type, edit);
    if (edit.kind === 'removeFile') return [removeXml(xml, file)];
    if (edit.kind === 'moveFile') {
        const destination = groups[edit.targetGroup];
        if (!destination) throw new ProjectConflict();
        if (destination === group) return [];
        const filePath = value(file, 'FilePath');
        if (!filePath) throw new ProjectConflict();
        const sourceKey = keilPathKey(resolveKeilPath(root, filePath));
        const duplicate = elements(destination, 'Files').flatMap(block => elements(block, 'File'))
            .some(candidate => {
                const candidatePath = value(candidate, 'FilePath');
                return candidatePath && keilPathKey(resolveKeilPath(root, candidatePath)) === sourceKey;
            });
        if (duplicate) throw new Error('The source file already belongs to the destination group.');
        const rawFile = xml.slice(file.start, file.end);
        const destinationBlocks = elements(destination, 'Files');
        const addition = destinationBlocks.length
            ? insertXml(xml, destinationBlocks[destinationBlocks.length - 1], rawFile)
            : insertXml(xml, destination, `<Files>${rawFile}</Files>`);
        return [removeXml(xml, file), addition];
    }
    const groupExcluded = value(group, 'GroupOption', 'CommonProperty', 'IncludeInBuild') === '0';
    const change = includeEdit(xml, file, type, 'file', edit.included ? (groupExcluded ? '1' : '2') : '0');
    return change ? [change] : [];
}

export async function editProject(snapshot: ProjectSnapshot, name: string, edit: ProjectEdit, beforeWrite?: () => void): Promise<ProjectSnapshot> {
    const { text, encode } = decodeKeilXml(snapshot.projectBytes);
    const path = snapshot.project.path;
    const rte = snapshot.project.targets.find(target => target.name === name)?.rte?.map(file => keilPathKey(file.path)) ?? [];
    const updated = edit.kind === 'removeSourcePaths' || edit.kind === 'renameSourcePath'
        ? editSourcePathsXml(text, path, edit)
        : (edit.kind === 'addSourceBatches' ? edit.batches : [edit]).reduce((xml, next) => {
        const found = elements(element(parseXml(xml), 'Targets'), 'Target').filter(target => value(target, 'TargetName') === name);
        if (found.length !== 1) throw new Error('Keil target not found or duplicated.');
        return applyXmlEdits(xml, projectEdits(xml, found[0], next, dirname(path), rte));
    }, text);
    const project = await parseKeilProject(path, updated);
    const projectBytes = encode(updated);
    return await replaceXml(snapshot, path, snapshot.projectBytes, projectBytes, beforeWrite)
        ? { ...snapshot, project, projectBytes } : snapshot;
}

export async function restoreProjectSnapshot(current: ProjectSnapshot, previous: ProjectSnapshot,
    beforeWrite?: () => void): Promise<ProjectSnapshot> {
    if (keilPathKey(current.project.path) !== keilPathKey(previous.project.path)
        || keilPathKey(current.optionsPath) !== keilPathKey(previous.optionsPath)) throw new ProjectConflict();
    const restored = await replaceXml(current, current.project.path, current.projectBytes, previous.projectBytes, beforeWrite);
    return restored ? { ...current, project: previous.project, projectBytes: previous.projectBytes } : current;
}
