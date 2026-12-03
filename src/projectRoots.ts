import { basename, dirname, isAbsolute, relative, sep } from 'path';
import { keilPathKey } from './KeilProjectDocument';

export function projectSourceRoot(project: string): string {
    const metadata = dirname(project);
    return /\.uvprojx?$/i.test(project) && basename(metadata).toLowerCase() === 'mdk-arm'
        ? dirname(metadata)
        : metadata;
}

export function projectFolderContains(root: string, path: string) {
    const child = relative(root, path);
    return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

export function discoverFromWorkspaceRoots(file: string, roots: readonly string[], owned: ReadonlySet<string>) {
    return roots.some(root => !owned.has(keilPathKey(root)) && projectFolderContains(root, file));
}

export function forgetRemovedProjectFolders(owned: Set<string>, detached: Set<string>, removed: readonly string[],
    projects: readonly string[] = []) {
    const projectFolders = projects.map(projectSourceRoot);
    for (const folder of removed) {
        const key = keilPathKey(folder);
        if (owned.delete(key)) detached.add(key);
        for (const projectFolder of projectFolders) {
            if (projectFolderContains(folder, projectFolder)) detached.add(keilPathKey(projectFolder));
        }
    }
}

export function planProjectFolders(roots: readonly string[], owned: ReadonlySet<string>,
    projects: readonly string[], detached: ReadonlySet<string> = new Set()) {
    const present = new Map(roots.map(folder => [keilPathKey(folder), folder]));
    const userRoots = roots.filter(folder => !owned.has(keilPathKey(folder)));
    const candidates = new Map(projects.map(project => {
        const folder = projectSourceRoot(project);
        return [keilPathKey(folder), folder];
    }));
    const remaining = [...candidates].filter(([key, folder]) =>
        !detached.has(key) && !userRoots.some(root => projectFolderContains(root, folder)));
    const required = new Map(remaining.filter(([key, folder]) =>
        !remaining.some(([other, parent]) => other !== key && projectFolderContains(parent, folder))));
    return {
        add: [...required].filter(([key]) => !present.has(key)).map(([, folder]) => folder),
        remove: roots.filter(folder => {
            const key = keilPathKey(folder);
            return owned.has(key) && !required.has(key);
        })
    };
}
