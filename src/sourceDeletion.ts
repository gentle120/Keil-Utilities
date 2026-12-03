import { lstat, opendir, realpath } from 'fs/promises';
import { createHash } from 'crypto';
import { basename, dirname, join, relative, resolve, sep } from 'path';
import { keilPathKey, KeilProjectDocument } from './KeilProjectDocument';
import { ProjectEdit, projectOptionsPath } from './projectFiles';
import { projectSourceRoot } from './projectRoots';
import { sourcePathHasLink, sourceScanEntryLimit, validLocalEntryPath } from './sourceFileCreation';
import { literalSourcePath, sourcePathMatches, sourcePathTokenSpans } from './sourceTree';

export type SourcePathKind = 'file' | 'folder';

export interface SourcePathReference {
    project: string;
    target: string;
    kind: 'source' | 'directory' | 'rte' | 'setting';
    path: string;
    group?: number;
    file?: number;
    groupName?: string;
    excluded?: boolean;
    field?: string;
}

function allSourcePathReferences(projects: readonly KeilProjectDocument[]): SourcePathReference[] {
    const references: SourcePathReference[] = [];
    const seen = new Set<string>();
    for (const project of projects) {
        if (seen.has(keilPathKey(project.path))) continue;
        seen.add(keilPathKey(project.path));
        for (const target of project.targets) {
            const setting = (configured: string | undefined, field: string, list: boolean,
                scope: Pick<SourcePathReference, 'group' | 'file' | 'groupName'> = {}) => {
                if (!configured) return;
                for (const { start, end } of sourcePathTokenSpans(configured, list) ?? []) {
                    const resolved = literalSourcePath(dirname(project.path), configured.slice(start, end));
                    if (resolved) {
                        references.push({ project: project.path, target: target.name, kind: 'setting', path: resolved, field, ...scope });
                    }
                }
            };
            setting(target.projectIncludePath, 'projectIncludePath', true);
            setting(target.controls?.includePath, 'includePath', true);
            setting(target.output?.directory, 'outputDirectory', false);
            for (const field of target.native.paths) {
                if (typeof field.value === 'string' && ['paths', 'file', 'directory'].includes(field.kind)) {
                    setting(field.value, field.id, field.kind === 'paths');
                }
            }
            target.groups.forEach((group, groupIndex) => {
                const owner = { project: project.path, target: target.name, group: groupIndex, groupName: group.name };
                setting(group.controls?.includePath, 'includePath', true, owner);
                setting(group.assemblerControls?.includePath, 'assemblerIncludePath', true, owner);
                if (group.directory) {
                    references.push({ ...owner, kind: 'directory', path: group.directory });
                }
                group.files.forEach((file, fileIndex) => {
                    setting(file.controls?.includePath, 'includePath', true, { ...owner, file: fileIndex });
                    setting(file.assemblerControls?.includePath, 'assemblerIncludePath', true, { ...owner, file: fileIndex });
                    references.push({ ...owner, kind: 'source', path: file.path, file: fileIndex,
                        ...(file.excluded && { excluded: true }) });
                });
            });
            for (const file of target.rte ?? []) {
                references.push({ project: project.path, target: target.name, kind: 'rte', path: file.path });
            }
        }
    }
    return references;
}

export function sourcePathReferences(projects: readonly KeilProjectDocument[], path: string,
    kind: SourcePathKind): SourcePathReference[] {
    return allSourcePathReferences(projects).filter(reference =>
        (kind === 'folder' || reference.kind !== 'directory') && sourcePathMatches(reference.path, path, kind));
}

async function physicalSourcePath(path: string): Promise<string | undefined> {
    // A missing leaf can still belong to an existing junction or symlinked include directory.
    const tail: string[] = [];
    for (let current = path; ; current = dirname(current)) {
        try {
            return join(await realpath(current), ...tail);
        } catch (error) {
            if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            if (dirname(current) === current) return;
            tail.unshift(basename(current));
        }
    }
}

export type SourceDeletionBlockReason = 'invalidPath' | 'outsideProject' | 'projectRoot' | 'workspaceRoot' |
    'projectMetadata' | 'rte' | 'sharedReference' | 'symbolicLink' | 'missingPath' | 'wrongType' | 'unreadable' |
    'destinationExists' | 'destinationRegistered' | 'unchangedPath' | 'scanLimit';

export interface SourceDeletionBlocker {
    reason: SourceDeletionBlockReason;
    path: string;
    project?: string;
}

export interface SourceDeletionOptions {
    projects?: readonly KeilProjectDocument[];
    workspaceRoots?: readonly string[];
    protectedPaths?: readonly string[];
    maxEntries?: number;
}

export interface SourceDeletionPlan {
    path: string;
    kind: SourcePathKind;
    allowed: boolean;
    blockers: SourceDeletionBlocker[];
    references: SourcePathReference[];
    affectedTargets: string[];
    fileCount: number;
    directoryCount: number;
    stamp: string;
    edit: Extract<ProjectEdit, { kind: 'removeSourcePaths' }>;
}

export interface SourceRenamePlan extends Omit<SourceDeletionPlan, 'edit'> {
    destination: string;
    edit: Extract<ProjectEdit, { kind: 'renameSourcePath' }>;
}

const metadataDirectories = new Set(['.git', '.svn', '.hg', '.vscode', '.eide', '.idea']);

function pathComponents(project: KeilProjectDocument, path: string): string[] {
    return relative(projectSourceRoot(project.path), path).split(sep).map(part => part.toLowerCase());
}

function protectedMetadata(project: KeilProjectDocument, path: string): boolean {
    const parts = pathComponents(project, path);
    return parts.some(part => metadataDirectories.has(part)) ||
        /\.(?:uvprojx?|uvoptx?|uvmpw|code-workspace)$/i.test(path) ||
        parts.some(part => part.startsWith('.keil-utility-'));
}

function protectPath(project: KeilProjectDocument, path: string, kind: SourcePathKind, options: SourceDeletionOptions,
    block: (reason: SourceDeletionBlockReason, path: string, project?: string) => void): void {
    const root = projectSourceRoot(project.path);
    if (!sourcePathMatches(path, root, 'folder')) block('outsideProject', path);
    if (keilPathKey(root) === keilPathKey(path) || (kind === 'folder' && sourcePathMatches(root, path, kind))) {
        block('projectRoot', root);
    }
    for (const workspaceRoot of options.workspaceRoots ?? []) {
        if (kind === 'folder' && sourcePathMatches(workspaceRoot, path, kind)) block('workspaceRoot', workspaceRoot);
    }
    const metadata = [project.path, projectOptionsPath(project.path),
        ...(options.projects ?? []).flatMap(entry => [entry.path, projectOptionsPath(entry.path)]),
        ...(options.protectedPaths ?? [])];
    for (const entry of metadata) {
        if (sourcePathMatches(entry, path, kind)) block('projectMetadata', entry);
    }
    if (protectedMetadata(project, path)) block('projectMetadata', path);
    if (pathComponents(project, path).includes('rte')) block('rte', path);
}

export async function planSourceDeletion(project: KeilProjectDocument, source: string, kind: SourcePathKind,
    options: SourceDeletionOptions = {}): Promise<SourceDeletionPlan> {
    const path = resolve(source);
    const blockers: SourceDeletionBlocker[] = [];
    const block = (reason: SourceDeletionBlockReason, path: string, owner?: string) => {
        if (!blockers.some(entry => entry.reason === reason && keilPathKey(entry.path) === keilPathKey(path)
            && entry.project === owner)) blockers.push({ reason, path, ...(owner && { project: owner }) });
    };
    if (!validLocalEntryPath(source)) block('invalidPath', source);
    protectPath(project, path, kind, options, block);
    const references = sourcePathReferences([project, ...(options.projects ?? [])], path, kind);
    const limit = sourceScanEntryLimit(options.maxEntries);
    if (!blockers.length) {
        const candidates = allSourcePathReferences([project, ...(options.projects ?? [])]);
        if (candidates.length > limit) block('scanLimit', path);
        else {
            const resolved = new Map<string, Promise<string | undefined>>();
            const physical = (path: string) => {
                const key = keilPathKey(path);
                const pending = resolved.get(key) ?? physicalSourcePath(path);
                resolved.set(key, pending);
                return pending;
            };
            try {
                const actual = await physical(path);
                if (actual) for (const candidate of candidates) {
                    if (kind === 'file' && candidate.kind === 'directory') continue;
                    if (sourcePathMatches(candidate.path, path, kind)) continue;
                    const source = await physical(candidate.path);
                    if (!source || !sourcePathMatches(source, actual, kind)) continue;
                    references.push(candidate);
                    if (keilPathKey(candidate.project) === keilPathKey(project.path)) {
                        block('symbolicLink', candidate.path, candidate.project);
                    }
                }
            } catch {
                block('unreadable', path);
            }
        }
    }
    for (const reference of references) {
        if (reference.kind === 'rte') block('rte', reference.path, reference.project);
        if (keilPathKey(reference.project) !== keilPathKey(project.path)) {
            block('sharedReference', reference.path, reference.project);
        }
    }
    const plan: SourceDeletionPlan = {
        path, kind, allowed: false, blockers, references,
        affectedTargets: [...new Set(references.filter(entry => keilPathKey(entry.project) === keilPathKey(project.path))
            .map(entry => entry.target))],
        fileCount: 0, directoryCount: 0, stamp: '',
        edit: { kind: 'removeSourcePaths', paths: kind === 'file' ? [path] : [], directories: kind === 'folder' ? [path] : [] }
    };
    if (blockers.length) return plan;

    const pending = [path];
    let entries = 1;
    const states: string[] = [];
    while (pending.length) {
        const current = pending.pop()!;
        try {
            // Check ancestors before a child is inspected; lstat(child) alone follows parent junctions.
            if (await sourcePathHasLink(current)) {
                block('symbolicLink', current);
                continue;
            }
            const stat = await lstat(current);
            states.push(JSON.stringify([keilPathKey(current), stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs]));
            if (stat.isSymbolicLink()) {
                block('symbolicLink', current);
                continue;
            }
            if (protectedMetadata(project, current)) {
                block('projectMetadata', current);
                continue;
            }
            if (pathComponents(project, current).includes('rte')) {
                block('rte', current);
                continue;
            }
            if (stat.isDirectory()) {
                if (current === path && kind !== 'folder') {
                    block('wrongType', current);
                    continue;
                }
                plan.directoryCount++;
                for await (const entry of await opendir(current)) {
                    if (++entries > limit) {
                        block('scanLimit', path);
                        return plan;
                    }
                    pending.push(join(current, entry.name));
                }
            } else if (stat.isFile()) {
                if (current === path && kind !== 'file') {
                    block('wrongType', current);
                    continue;
                }
                plan.fileCount++;
            } else block('wrongType', current);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            block(code === 'ENOENT' || code === 'ENOTDIR' ? 'missingPath' : 'unreadable', current);
        }
    }
    plan.stamp = createHash('sha256').update(states.sort().join('\n')).digest('hex');
    plan.allowed = blockers.length === 0;
    return plan;
}

export async function planSourceRename(project: KeilProjectDocument, source: string, destination: string,
    kind: SourcePathKind, options: SourceDeletionOptions = {}): Promise<SourceRenamePlan> {
    const { edit: _edit, ...deletion } = await planSourceDeletion(project, source, kind, options);
    const path = resolve(destination);
    const blockers = [...deletion.blockers];
    const block = (reason: SourceDeletionBlockReason, entry: string, owner?: string) => {
        if (!blockers.some(blocker => blocker.reason === reason && keilPathKey(blocker.path) === keilPathKey(entry)
            && blocker.project === owner)) blockers.push({ reason, path: entry, ...(owner && { project: owner }) });
    };
    if (!validLocalEntryPath(destination)) block('invalidPath', destination);
    protectPath(project, path, kind, options, block);
    const same = keilPathKey(path) === keilPathKey(deletion.path);
    if (path === deletion.path) block('unchangedPath', path);
    if (!same && kind === 'folder' && sourcePathMatches(path, deletion.path, kind)) block('invalidPath', path);
    if (!same && sourcePathReferences([project, ...(options.projects ?? [])], path, kind).length) {
        block('destinationRegistered', path);
    }
    if (!blockers.length) {
        try {
            if (await sourcePathHasLink(path)) block('symbolicLink', path);
            const parent = await lstat(dirname(path));
            if (!parent.isDirectory()) block('wrongType', dirname(path));
            if (!same && await lstat(path).then(() => true, error => {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
                throw error;
            })) block('destinationExists', path);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            block(code === 'ENOENT' || code === 'ENOTDIR' ? 'missingPath' : 'unreadable', path);
        }
    }
    return { ...deletion, blockers, allowed: blockers.length === 0, destination: path,
        edit: { kind: 'renameSourcePath', from: deletion.path, to: path, directory: kind === 'folder' } };
}
