import { basename, dirname, isAbsolute, join, relative, sep } from 'path';
import { keilPathKey, KeilSourceGroup, resolveKeilPath } from './KeilProjectDocument';
import { projectSourceRoot } from './projectRoots';

interface SourceMembership {
    group: number;
    file: number;
}

interface SourceTreeFile extends SourceMembership {
    memberships: SourceMembership[];
}

export interface SourceTreeFolder {
    label: string;
    directory: string;
    folders: Map<string, SourceTreeFolder>;
    files: SourceTreeFile[];
}

export function sourcePathParts(root: string, directory: string): string[] | undefined {
    const path = relative(root, directory);
    if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return;
    return path ? path.split(sep) : [];
}

export function sourcePathMatches(path: string, source: string, kind: 'file' | 'folder'): boolean {
    return kind === 'file' ? keilPathKey(path) === keilPathKey(source) : sourcePathParts(source, path) !== undefined;
}

export function literalSourcePath(root: string, raw: string): string | undefined {
    const token = raw.trim();
    const configured = token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token;
    if (!configured || /[\u0000-\u001f"<>|?*$%]|[#@!~&][a-z]/i.test(configured)) return;
    return resolveKeilPath(root, configured);
}

export function sourcePathTokenSpans(raw: string, list: boolean): { start: number; end: number }[] | undefined {
    if (!list) return [{ start: 0, end: raw.length }];
    const tokens: { start: number; end: number }[] = [];
    let quoted = false;
    let start = 0;
    for (let index = 0; index < raw.length; index++) {
        if (raw[index] === '"') quoted = !quoted;
        if (quoted || !/[;\r\n]/.test(raw[index])) continue;
        tokens.push({ start, end: index });
        start = index + 1;
    }
    if (quoted) return;
    tokens.push({ start, end: raw.length });
    return tokens;
}

function createFolder(directory: string): SourceTreeFolder {
    return { directory, label: basename(directory) || directory, folders: new Map(), files: [] };
}

function childFolder(folders: Map<string, SourceTreeFolder>, directory: string): SourceTreeFolder {
    const key = keilPathKey(directory);
    const node = folders.get(key) ?? createFolder(directory);
    folders.set(key, node);
    return node;
}

function externalRoot(root: string, directory: string): string {
    let current = directory;
    for (let parent = dirname(current); parent !== current && !sourcePathParts(parent, root); parent = dirname(current)) {
        current = parent;
    }
    return current;
}

export function sourceTree(project: string, groups: readonly KeilSourceGroup[]) {
    const base = projectSourceRoot(project);
    const root = createFolder(base);
    const external = new Map<string, SourceTreeFolder>();
    const directories = new Map<string, string>();
    const files = new Map<string, SourceTreeFile & { path: string }>();
    const registerDirectory = (directory: string) => {
        const key = keilPathKey(directory);
        if (!directories.has(key)) directories.set(key, directory);
    };
    groups.forEach((group, index) => {
        if (group.directory) registerDirectory(group.directory);
        group.files.forEach((file, fileIndex) => {
            registerDirectory(dirname(file.path));
            const key = keilPathKey(file.path);
            const membership = { group: index, file: fileIndex };
            const previous = files.get(key);
            if (previous) previous.memberships.push(membership);
            else files.set(key, { ...membership, memberships: [membership], path: file.path });
        });
    });

    // Consolidate external references sharing a branch before inserting their children.
    const anchors = [...new Set([...directories.values()].filter(directory => !sourcePathParts(base, directory))
        .map(directory => externalRoot(base, directory)))].sort((a, b) => a.length - b.length);
    const outerRoots = anchors.filter((anchor, index) => !anchors.slice(0, index).some(parent => sourcePathParts(parent, anchor)));
    const physical = new Map<string, SourceTreeFolder>();
    for (const [key, directory] of directories) {
        const local = sourcePathParts(base, directory);
        const anchor = local ? base : outerRoots.find(parent => sourcePathParts(parent, directory))!;
        let node = local ? root : childFolder(external, anchor);
        let current = anchor;
        for (const part of local ?? sourcePathParts(anchor, directory)!) {
            current = join(current, part);
            node = childFolder(node.folders, current);
        }
        physical.set(key, node);
    }
    const ambiguous = new Map<number, Set<number>>();
    for (const { path, ...file } of files.values()) {
        physical.get(keilPathKey(dirname(path)))!.files.push(file);
        if (file.memberships.length < 2) continue;
        for (const member of file.memberships) {
            const entries = ambiguous.get(member.group) ?? new Set();
            entries.add(member.file);
            ambiguous.set(member.group, entries);
        }
    }
    return { root, external, groups: groups.map((_, group) => ({ group, ambiguousFiles: [...(ambiguous.get(group) ?? [])] })) };
}
