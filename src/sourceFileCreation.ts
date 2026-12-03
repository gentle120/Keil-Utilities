import { lstat, mkdir, open, opendir } from 'fs/promises';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from 'path';
import { keilPathKey, KeilSourceGroup, KeilTarget, resolveKeilPath } from './KeilProjectDocument';
import { AddSourceFiles, assertProjectSnapshot, editProject, ProjectConflict, ProjectEdit, ProjectSnapshot,
    sourceGroupNameKey } from './projectFiles';
import { projectSourceRoot } from './projectRoots';
import { sourcePathMatches, sourcePathParts } from './sourceTree';

export class SourceCreationError extends Error {
    constructor(readonly key: 'invalidSourceFile' | 'sourceFileExists' | 'sourceFileAlreadyRegistered' | 'sourceFileRetained' |
        'invalidSourceFolder' | 'sourceFolderExists' | 'sourceFolderRetained' | 'invalidGroup',
        readonly path: string, options?: ErrorOptions) {
        super(`${key}: ${path}`, options);
    }
}

export function validSourceName(name: string): boolean {
    return !!name && name === name.trim() && !/[<>:"/\\|?*\u0000-\u001f\ufffe\uffff]|\.$/.test(name)
        && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])(?: *\.|$)/i.test(name);
}

export function validLocalEntryPath(file: string): boolean {
    const { root, base } = parse(file);
    if (!isAbsolute(file) || !validSourceName(base) || /[\\/]$/.test(file)) {
        return false;
    }
    if (process.platform !== 'win32') return !file.includes('\\');
    return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/])/i.test(file)
        && !/^[\\/]{2}[.?][\\/]/.test(file)
        && file.slice(root.length).split(/[\\/]+/).every(validSourceName);
}

export async function sourcePathHasLink(path: string): Promise<boolean> {
    const parents: string[] = [];
    for (let current = resolve(path); ; current = dirname(current)) {
        parents.push(current);
        if (dirname(current) === current) break;
    }
    for (const parent of parents.reverse()) {
        try {
            if ((await lstat(parent)).isSymbolicLink()) return true;
        } catch (error) {
            if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
            throw error;
        }
    }
    return false;
}

function newSourceGroupName(project: string, directory: string, names: readonly string[]) {
    const name = relative(dirname(project), directory).replace(/\\/g, '/') || basename(directory);
    const externalParent = name === '..' && keilPathKey(directory) !== keilPathKey(projectSourceRoot(project));
    const preferred = externalParent ? directory.replace(/\\/g, '/') : name;
    const occupied = new Set(names.map(sourceGroupNameKey));
    for (let n = 2, candidate = preferred; ; candidate = `${preferred} (${n++})`) {
        if (!occupied.has(sourceGroupNameKey(candidate))) return { name: candidate, collision: candidate !== preferred };
    }
}

export function sourceGroupChoices(project: string, groups: readonly KeilSourceGroup[], directory: string,
    selectedFiles: readonly string[] = [], reserved: readonly string[] = []) {
    const key = keilPathKey(directory);
    const destinations = new Set(selectedFiles.length ? selectedFiles.map(file => keilPathKey(dirname(file))) : [key]);
    const matches = groups.flatMap((group, index) => {
        const marker = group.directory && keilPathKey(group.directory);
        const registeredHere = marker && (marker === key || destinations.has(marker));
        return registeredHere || group.files.some(file => destinations.has(keilPathKey(dirname(file.path)))) ? [index] : [];
    });
    const { name, collision } = newSourceGroupName(project, directory, [...groups.map(group => group.name), ...reserved]);
    const defaultGroup = matches.length === 1 && !groups[matches[0]].excluded ? matches[0]
        : !matches.length && !collision ? name : undefined;
    return { groups: matches, name, defaultGroup };
}

export function sourceFilesEdit(group: number | string, paths: string[]): AddSourceFiles {
    return { kind: 'addFiles', group, paths };
}

export function sourceDirectoryEdit(project: string, target: KeilTarget, directory: string):
    Extract<ProjectEdit, { kind: 'addGroup' }> | undefined {
    if (target.groups.some(group => (group.directory && sourcePathParts(directory, group.directory))
        || group.files.some(file => sourcePathParts(directory, dirname(file.path))))) return;
    const { name } = newSourceGroupName(project, directory, target.groups.map(group => group.name));
    return { kind: 'addGroup', name, directory };
}

export function unregisteredSourceFiles(target: KeilTarget, paths: readonly string[]): string[] {
    const registered = new Set([...target.groups.flatMap(group => group.files), ...(target.rte ?? [])]
        .map(file => keilPathKey(file.path)));
    return paths.filter(path => {
        const key = keilPathKey(path);
        if (registered.has(key)) return false;
        registered.add(key);
        return true;
    });
}

export function sourceScanExclusions(project: string, target: KeilTarget, directory: string): string[] {
    const metadata = dirname(project);
    const protectedRoots = [directory, metadata, projectSourceRoot(project)];
    return [target.output?.directory && resolveKeilPath(metadata, target.output.directory), target.listing]
        .filter((path): path is string => !!path && !protectedRoots.some(root => sourcePathParts(path, root)));
}

const sourceExtensions = new Set([
    '.c', '.cpp', '.cxx', '.cc', '.c++', '.h', '.hpp', '.hxx', '.hh', '.s', '.asm', '.a51', '.a251', '.src', '.inc',
    '.o', '.obj', '.a', '.lib'
]);
const generatedFolders = new Set(['.git', '.svn', '.hg', '.vscode', '.idea', '.eide', 'node_modules', 'objects', 'listings', 'build', 'dist', 'rte']);

export interface SourceDirectoryScan {
    directory: string;
    files: string[];
    directories: string[];
    skipped: string[];
}

export const maximumSourceScanEntries = 20_000;

export class SourceScanLimitError extends Error {
    constructor(readonly path: string, readonly limit: number) {
        super(`Source folder scan exceeded ${limit} entries: ${path}`);
    }
}

export function sourceScanEntryLimit(maximum = maximumSourceScanEntries): number {
    if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('Invalid source folder scan limit.');
    return Math.min(maximum, maximumSourceScanEntries);
}

export async function scanSourceDirectory(directory: string, ignored: readonly string[] = [],
    protectedRoots: readonly string[] = [], options: { maxEntries?: number } = {}): Promise<SourceDirectoryScan> {
    if (!validLocalEntryPath(directory) || await sourcePathHasLink(directory)
        || !await lstat(directory).then(value => value.isDirectory(), () => false)) {
        throw new SourceCreationError('invalidSourceFolder', directory);
    }
    const containsSourceRoot = (path: string) => [directory, ...protectedRoots].some(root => sourcePathParts(path, root));
    const ignoredRoots = ignored.filter(path => !containsSourceRoot(path));
    const files: string[] = [];
    const directories: string[] = [];
    const skipped: string[] = [];
    const pending = [directory];
    const limit = sourceScanEntryLimit(options.maxEntries);
    let entries = 1;
    while (pending.length) {
        const current = pending.pop()!;
        if (await sourcePathHasLink(current)) {
            if (current === directory) throw new SourceCreationError('invalidSourceFolder', directory);
            skipped.push(current);
            continue;
        }
        directories.push(current);
        for await (const entry of await opendir(current)) {
            if (++entries > limit) throw new SourceScanLimitError(directory, limit);
            const path = join(current, entry.name);
            const stat = await lstat(path);
            if (stat.isSymbolicLink()) {
                skipped.push(path);
            } else if (stat.isDirectory()) {
                if (ignoredRoots.some(root => sourcePathMatches(path, root, 'folder'))
                    || (generatedFolders.has(entry.name.toLowerCase()) && !containsSourceRoot(path))) {
                    skipped.push(path);
                } else pending.push(path);
            } else if (stat.isFile() && sourceExtensions.has(extname(entry.name).toLowerCase())) {
                files.push(path);
            }
        }
    }
    const sort = (paths: string[]) => paths.sort((a, b) => relative(directory, a).localeCompare(relative(directory, b)));
    return { directory, files: sort(files), directories: sort(directories), skipped: sort(skipped) };
}

export async function scanSourceFolder(directory: string, ignored: readonly string[] = [], protectedRoots: readonly string[] = []): Promise<string[]> {
    return (await scanSourceDirectory(directory, ignored, protectedRoots)).files;
}

export function planSourceDirectoryImport(project: string, target: KeilTarget, scan: SourceDirectoryScan):
    Extract<ProjectEdit, { kind: 'addSourceBatches' }> {
    if (!validLocalEntryPath(scan.directory)) throw new SourceCreationError('invalidSourceFolder', scan.directory);
    const directories = new Map<string, string>([[keilPathKey(scan.directory), scan.directory]]);
    for (const directory of scan.directories) {
        if (!validLocalEntryPath(directory) || !sourcePathMatches(directory, scan.directory, 'folder')) {
            throw new SourceCreationError('invalidSourceFolder', directory);
        }
        directories.set(keilPathKey(directory), directory);
    }
    const pending = new Map<string, string[]>();
    for (const file of unregisteredSourceFiles(target, scan.files)) {
        if (!validLocalEntryPath(file) || !sourcePathMatches(file, scan.directory, 'folder')) {
            throw new SourceCreationError('invalidSourceFile', file);
        }
        const key = keilPathKey(dirname(file));
        const files = pending.get(key) ?? [];
        files.push(file);
        pending.set(key, files);
        for (let directory = dirname(file); sourcePathMatches(directory, scan.directory, 'folder'); directory = dirname(directory)) {
            directories.set(keilPathKey(directory), directory);
            if (keilPathKey(directory) === keilPathKey(scan.directory)) break;
        }
    }
    const groups = target.groups.map(group => ({ ...group, files: [...group.files] }));
    const batches: Extract<ProjectEdit, { kind: 'addSourceBatches' }>['batches'] = [];
    for (const directory of [...directories.values()].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
        const key = keilPathKey(directory);
        const paths = pending.get(key) ?? [];
        const markers = groups.flatMap((group, index) => group.directory && keilPathKey(group.directory) === key ? [index] : []);
        const residents = groups.flatMap((group, index) =>
            group.files.some(file => keilPathKey(dirname(file.path)) === key) ? [index] : []);
        if (!paths.length && (markers.length || residents.length)) continue;
        const candidates = (markers.length ? markers : residents).filter(index => !groups[index].excluded);
        let index = candidates.length === 1 ? candidates[0] : undefined;
        if (index === undefined) {
            const { name } = newSourceGroupName(project, directory, groups.map(group => group.name));
            index = groups.length;
            groups.push({ name, directory, files: [] });
            batches.push({ kind: 'addGroup', name, directory });
        }
        if (paths.length) {
            batches.push(sourceFilesEdit(index, paths));
            groups[index].files.push(...paths.map(path => ({ name: basename(path), path })));
        }
    }
    return { kind: 'addSourceBatches', batches };
}

export async function createSourceGroupDirectory(snapshot: ProjectSnapshot, target: string, name: string,
    { parent, checkEdit }: { parent?: string; checkEdit?: () => void } = {}): Promise<ProjectSnapshot> {
    const relativeName = name.replace(/\\/g, '/');
    if (!relativeName || relativeName.startsWith('/') || isAbsolute(relativeName)
        || relativeName.split('/').some(part => !part || part === '.' || part === '..' || !validSourceName(part))) {
        throw new SourceCreationError('invalidSourceFolder', name);
    }
    const directory = join(parent ?? projectSourceRoot(snapshot.project.path), relativeName);
    if (!validLocalEntryPath(directory)) throw new SourceCreationError('invalidSourceFolder', directory);
    const selected = snapshot.project.targets.find(entry => entry.name === target);
    if (!selected) throw new ProjectConflict();
    const groupName = newSourceGroupName(snapshot.project.path, directory, selected.groups.map(group => group.name)).name;

    await assertProjectSnapshot(snapshot);
    checkEdit?.();
    if (await lstat(directory).then(() => true, () => false)) {
        throw new SourceCreationError('sourceFolderExists', directory);
    }
    await mkdir(directory, { recursive: true });
    try {
        return await editProject(snapshot, target, { kind: 'addGroup', name: groupName, directory }, checkEdit);
    } catch (cause) {
        // The folder may already contain user files. Keep it if registration fails.
        throw new SourceCreationError('sourceFolderRetained', directory, { cause });
    }
}

export async function createGroupSourceFile(snapshot: ProjectSnapshot, target: string, group: number | string, file: string,
    checkEdit?: () => void): Promise<ProjectSnapshot> {
    const selected = snapshot.project.targets.find(entry => entry.name === target);
    if (!selected || (typeof group === 'number' && !selected.groups[group])) {
        throw new ProjectConflict();
    }
    if (!validLocalEntryPath(file) || /\.(?:uvprojx?|uvoptx?|uvmpw)$/i.test(file)) {
        throw new SourceCreationError('invalidSourceFile', file);
    }
    if (typeof group === 'string' && (!group.trim() || selected.groups.some(entry =>
        sourceGroupNameKey(entry.name) === sourceGroupNameKey(group)))) {
        throw new SourceCreationError('invalidGroup', group);
    }
    const key = keilPathKey(file);
    const belongsToGroup = typeof group === 'number' && selected.groups[group].files.some(entry => keilPathKey(entry.path) === key);
    if (!belongsToGroup && !unregisteredSourceFiles(selected, [file]).length) {
        throw new SourceCreationError('sourceFileAlreadyRegistered', file);
    }
    await assertProjectSnapshot(snapshot);
    checkEdit?.();
    await mkdir(dirname(file), { recursive: true });
    const handle = await open(file, 'wx').catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === 'EEXIST' || cause.code === 'EISDIR') {
            throw new SourceCreationError('sourceFileExists', file, { cause });
        }
        throw cause;
    });
    try {
        await handle.close();
        return await editProject(snapshot, target, sourceFilesEdit(group, [file]), checkEdit);
    } catch (cause) {
        // Another editor may already be using the file. Keep it if registration fails.
        throw new SourceCreationError('sourceFileRetained', file, { cause });
    }
}
