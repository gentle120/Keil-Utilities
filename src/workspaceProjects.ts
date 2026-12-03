import * as vscode from 'vscode';
import { keilPathKey, KeilProduct } from './KeilProjectDocument';
import type { PreparedWorkspace } from './importPreview';
import { readKeilWorkspace, readProjectSnapshot } from './projectFiles';
import { discoverFromWorkspaceRoots } from './projectRoots';

export const projectMetadataGlob = '*.{[uU][vV][pP][rR][oO][jJ],[uU][vV][pP][rR][oO][jJ][xX],[uU][vV][mM][pP][wW]}';
export const projectGlob = `**/${projectMetadataGlob}`;
export const isKeilWorkspace = (file: string) => /\.uvmpw$/i.test(file);
const discoveryLimit = 200;

export type KeilImport = string | { path: string; products: KeilProduct[] };
export const importPath = (entry: KeilImport) => typeof entry === 'string' ? entry : entry.path;

export function mergeProjectImports(added: KeilImport[], previous: KeilImport[]): KeilImport[] {
    const imports = new Map<string, KeilImport>();
    for (const entry of [...added, ...previous]) {
        const path = importPath(entry);
        const key = keilPathKey(path);
        const stored = imports.get(key);
        if (typeof stored === 'string') continue;
        imports.set(key, !stored || typeof entry === 'string' ? entry :
            { path: stored.path, products: [...new Set([...stored.products, ...entry.products])] });
    }
    return [...imports.values()];
}

export interface KeilDiscoveryCache {
    workspaces: Map<string, Awaited<ReturnType<typeof readKeilWorkspace>>>;
    products: Map<string, KeilProduct[]>;
}

export interface KeilImportMembership {
    imported: string[];
    retired: string[];
}

interface WorkspaceReadFailure {
    path: string;
    cached: boolean;
    error: unknown;
}

export async function discoverKeilProjects(imports: KeilImport[], onError: (error: unknown) => void,
    owned: ReadonlySet<string>, cache: KeilDiscoveryCache, previous?: KeilImportMembership,
    preparedWorkspaces?: readonly PreparedWorkspace[]) {
    const roots = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    const userRoots = roots.filter(folder => discoverFromWorkspaceRoots(folder.uri.fsPath, [folder.uri.fsPath], owned));
    const found = await Promise.all(userRoots.map(folder =>
        vscode.workspace.findFiles(new vscode.RelativePattern(folder, projectGlob), undefined, discoveryLimit + 1)));
    const truncatedRoots = userRoots.filter((_folder, index) => found[index].length > discoveryLimit).map(folder => folder.uri.fsPath);
    const discoveredPaths = found.flatMap(matches => matches.slice(0, discoveryLimit))
        .filter(uri => uri.scheme === 'file').map(uri => uri.fsPath);
    const importedFiles = new Map(imports.map(entry => [keilPathKey(importPath(entry)), entry]));
    const prepared = new Map(preparedWorkspaces?.map(entry => [keilPathKey(entry.path), entry]));
    const previouslyImported = new Set(previous?.imported);
    const files = new Map<string, string>();
    for (const path of [...discoveredPaths, ...imports.map(importPath)]) {
        files.set(keilPathKey(path), path);
    }
    const workspaceReadFailures: WorkspaceReadFailure[] = [];
    const entries = await Promise.all([...files.values()].map(async path => {
        const key = keilPathKey(path);
        const entry = importedFiles.get(key);
        const imported = entry !== undefined;
        if (!isKeilWorkspace(path)) return { projects: [path], active: undefined, imported, rejected: [] };
        const approved = prepared.get(key);
        const knownMembers = approved && cache.workspaces.get(key)?.projects.map(keilPathKey);
        const workspace = approved ? { projects: approved.members.map(member => member.path), active: approved.active }
            : await readKeilWorkspace(path).then(loaded => {
                cache.workspaces.set(key, loaded);
                return loaded;
            }, (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') {
                    cache.workspaces.delete(key);
                    return;
                }
                const cached = cache.workspaces.get(key);
                workspaceReadFailures.push({ path, cached: cached !== undefined, error });
                return cached;
            });
        if (!workspace) return { projects: [], active: undefined, imported, rejected: [] };
        if (entry === undefined) return { ...workspace, imported, rejected: [] };
        if (approved) cache.workspaces.set(key, workspace);
        const accepts = (products: readonly KeilProduct[] | undefined) =>
            products?.some(product => typeof entry === 'string' || entry.products.includes(product)) ?? false;
        const matches = approved ? approved.members.map(({ path, products }) => {
            const fileKey = keilPathKey(path);
            // Preserve previously imported members across transient read errors, including a host handoff.
            if (!products.length) return previouslyImported.has(fileKey) && (!knownMembers || knownMembers.includes(fileKey));
            cache.products.set(fileKey, [...products]);
            return accepts(products);
        }) : await Promise.all(workspace.projects.map(async file => {
            const fileKey = keilPathKey(file);
            const products = await readProjectSnapshot(file).then(({ project }) => {
                const products = project.targets.map(target => target.product);
                cache.products.set(fileKey, products);
                return products;
            }, error => {
                onError(error);
                return cache.products.get(fileKey);
            });
            return accepts(products);
        }));
        return {
            projects: workspace.projects.filter((_file, index) => matches[index]), active: workspace.active, imported,
            rejected: workspace.projects.filter((_file, index) => !matches[index])
        };
    }));
    const imported = new Set(entries.filter(entry => entry.imported).flatMap(entry => entry.projects.map(keilPathKey)));
    // A member removed from every explicit import must not reappear through a user root's automatic scan.
    const retired = new Set(previous?.retired);
    for (const key of previouslyImported) if (!imported.has(key)) retired.add(key);
    for (const key of imported) retired.delete(key);
    const membership: KeilImportMembership = { imported: [...imported].sort(), retired: [...retired].sort() };
    const rejected = new Set(entries.flatMap(entry => entry.rejected.map(keilPathKey)));
    const candidates = new Map<string, string>();
    for (const path of entries.flatMap(entry => entry.projects)) {
        const key = keilPathKey(path);
        if (imported.has(key) || (!rejected.has(key) && !retired.has(key))) candidates.set(key, path);
    }
    const exists = await Promise.all([...candidates].map(async ([key, path]) => {
        const stat = await vscode.workspace.fs.stat(vscode.Uri.file(path)).then(value => value, () => undefined);
        return stat && (stat.type & vscode.FileType.File) ? key : undefined;
    }));
    const valid = new Set(exists.filter(key => key !== undefined));
    const projects = [...candidates].filter(([key]) => valid.has(key)).map(([, path]) => path);
    const active = entries.find(entry => entry.imported && entry.active && entry.projects.includes(entry.active) &&
        valid.has(keilPathKey(entry.active)))?.active ?? entries.find(entry => entry.active && entry.projects.includes(entry.active) &&
        valid.has(keilPathKey(entry.active)))?.active;
    return { projects, active, imported, membership, truncatedRoots, workspaceReadFailures };
}
