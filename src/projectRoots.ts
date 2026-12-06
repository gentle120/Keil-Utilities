import { basename, dirname, isAbsolute, relative, sep } from 'path';
import { keilPathKey } from './KeilProjectDocument';

export function projectSourceRoot(project: string): string {
    const metadata = dirname(project);
    return /\.uvprojx?$/i.test(project) && /^mdk(?:-arm)?$/i.test(basename(metadata))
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
    projects: readonly string[] = [], remaining: readonly string[] = []) {
    for (const folder of removed) {
        const key = keilPathKey(folder);
        owned.delete(key);
        for (const project of projects) {
            if (projectFolderContains(folder, project) && !remaining.some(root => projectFolderContains(root, project))) {
                detached.add(keilPathKey(projectSourceRoot(project)));
            }
        }
    }
}

/** An explicit Exit may close the project's own root, including one opened in Explorer. */
export function exclusiveProjectFolders(roots: readonly string[], file: string, remaining: readonly string[]) {
    const ownRoots = new Set([projectSourceRoot(file), dirname(file)].map(keilPathKey));
    return roots.filter(root => ownRoots.has(keilPathKey(root))
        && !remaining.some(project => projectFolderContains(root, project)));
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
