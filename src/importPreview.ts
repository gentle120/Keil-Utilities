import { createHash } from 'crypto';
import { resolve } from 'path';
import { keilPathKey, KeilProduct, KeilTarget } from './KeilProjectDocument';
import { KeilWorkspaceMember, KeilXmlReadError, ProjectSnapshot, readKeilWorkspaceWithMembers,
    readProjectSnapshot } from './projectFiles';
import { projectFolderContains } from './projectRoots';
import type { KeilImport } from './workspaceProjects';

interface ImportInput {
    readonly scheme: string;
    readonly fsPath: string;
}

export type ImportSkipReason = 'non-file' | 'unsupported-extension' | 'missing-member-path' | 'empty-workspace' |
    'missing' | 'unreadable' | 'invalid-workspace' | 'invalid-project' | 'invalid-options' | 'architecture-mismatch';

interface ImportSkip {
    readonly reason?: ImportSkipReason;
    readonly error?: unknown;
    readonly errorPath?: string;
}

export interface ImportMemberResult extends ImportSkip {
    readonly path: string;
    readonly products: readonly KeilProduct[];
    readonly eligibleTargets: readonly Readonly<Pick<KeilTarget, 'name' | 'product'>>[];
}

export interface ImportInputResult extends ImportSkip {
    readonly path: string;
    readonly kind: 'project' | 'workspace' | 'other';
    readonly members: readonly ImportMemberResult[];
}

export interface PreparedWorkspace {
    readonly path: string;
    readonly active?: string;
    readonly members: readonly Pick<ImportMemberResult, 'path' | 'products'>[];
}

export interface PreparedImport {
    readonly files: ReadonlyMap<string, ProjectSnapshot>;
    readonly added: readonly KeilImport[];
    readonly preferred?: string;
    readonly inputs: readonly ImportInputResult[];
    readonly workspaces: readonly PreparedWorkspace[];
    readonly hasSkips: boolean;
    readonly skippedArchitecture: boolean;
    readonly signature: string;
}

function failedRead(error: unknown, path: string): ImportSkip {
    if (error instanceof KeilXmlReadError) {
        const reason = { workspace: 'invalid-workspace', project: 'invalid-project', options: 'invalid-options' } as const;
        return { reason: reason[error.kind], error, errorPath: error.path };
    }
    const fsError = error as NodeJS.ErrnoException | undefined;
    const missing = fsError?.code === 'ENOENT' || fsError?.code === 'ENOTDIR';
    return { reason: missing ? 'missing' : 'unreadable', error, errorPath: fsError?.path ?? path };
}

async function readMember(member: KeilWorkspaceMember, product?: KeilProduct): Promise<{
    result: ImportMemberResult;
    snapshot?: ProjectSnapshot;
}> {
    const empty = { path: member.path, products: [], eligibleTargets: [] };
    if (member.reason) return { result: { ...empty, reason: member.reason } };
    try {
        const snapshot = await readProjectSnapshot(member.path);
        const { path, targets } = snapshot.project;
        const products = [...new Set(targets.map(target => target.product))];
        const eligibleTargets = targets.filter(target => !product || target.product === product)
            .map(({ name, product }) => ({ name, product }));
        const result = { path, products, eligibleTargets };
        return eligibleTargets.length ? { result, snapshot } : { result: { ...result, reason: 'architecture-mismatch' } };
    } catch (error) {
        const path = resolve(member.path);
        return { result: { ...empty, path, ...failedRead(error, path) } };
    }
}

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function importSignature(inputs: readonly ImportInputResult[], files: ReadonlyMap<string, ProjectSnapshot>,
    added: readonly KeilImport[], preferred?: string, product?: KeilProduct): string {
    const inputFacts = inputs.map(({ path, kind, reason, errorPath, members }) => [path, kind, reason, errorPath,
        members.map(({ path, reason, errorPath, products, eligibleTargets }) => [path, reason, errorPath, products, eligibleTargets])]);
    // A companion or project change can affect activation without changing the displayed targets.
    const snapshots = [...files].map(([key, { projectBytes, optionsBytes }]) =>
        [key, digest(projectBytes), optionsBytes && digest(optionsBytes)]);
    return digest(JSON.stringify([product, preferred, added, inputFacts, snapshots]));
}

export async function prepareImport(inputs: readonly ImportInput[], product?: KeilProduct): Promise<PreparedImport> {
    const files = new Map<string, ProjectSnapshot>();
    const added: KeilImport[] = [];
    const results: ImportInputResult[] = [];
    const workspaces: PreparedWorkspace[] = [];
    const sources = new Set<string>();
    // Share reads across overlapping workspaces only within this review pass.
    const reads = new Map<string, ReturnType<typeof readMember>>();
    const readOnce = (member: KeilWorkspaceMember) => {
        if (member.reason) return readMember(member, product);
        const key = keilPathKey(member.path);
        const pending = reads.get(key) ?? readMember(member, product);
        reads.set(key, pending);
        return pending;
    };
    let preferred: string | undefined;
    for (const { scheme, fsPath: path } of inputs) {
        if (scheme !== 'file') {
            results.push({ path, kind: 'other', members: [], reason: 'non-file' });
            continue;
        }
        const kind = /\.uvmpw$/i.test(path) ? 'workspace' : /\.uvprojx?$/i.test(path) ? 'project' : 'other';
        if (kind === 'other') {
            results.push({ path, kind, members: [], reason: 'unsupported-extension' });
            continue;
        }
        const key = keilPathKey(path);
        if (sources.has(key)) continue;
        sources.add(key);
        let source: { members: KeilWorkspaceMember[]; active?: string };
        try {
            source = kind === 'workspace' ? await readKeilWorkspaceWithMembers(path) : { members: [{ path }], active: path };
        } catch (error) {
            results.push({ path, kind, members: [], ...failedRead(error, path) });
            continue;
        }
        const prepared = await Promise.all(source.members.map(readOnce));
        const members = prepared.map(member => member.result);
        results.push({ path, kind, members, reason: members.length ? undefined : 'empty-workspace' });
        const eligible = prepared.flatMap(member => member.snapshot ? [member.snapshot] : []);
        if (!eligible.length) continue;
        const activeKey = source.active && keilPathKey(source.active);
        const active = activeKey && eligible.find(entry => keilPathKey(entry.project.path) === activeKey);
        preferred ??= (active || eligible[0]).project.path;
        eligible.forEach(snapshot => files.set(keilPathKey(snapshot.project.path), snapshot));
        added.push(product && kind === 'workspace' ? { path, products: [product] } : path);
        if (kind === 'workspace') {
            workspaces.push({ path, active: source.active, members: members
                .filter(({ reason }) => reason !== 'unsupported-extension' && reason !== 'missing-member-path')
                .map(({ path, products }) => ({ path, products })) });
        }
    }
    const hasSkips = results.some(input => !!input.reason || input.members.some(member => !!member.reason));
    const skippedArchitecture = results.some(input => input.members.some(member => member.reason === 'architecture-mismatch'));
    return { files, added, preferred, inputs: results, workspaces, hasSkips, skippedArchitecture,
        signature: importSignature(results, files, added, preferred, product) };
}

/** Import only offers a workspace switch when no project is already available. */
export function shouldOfferWorkspaceSwitch(hasProject: boolean): boolean {
    return !hasProject;
}

/**
 * A folder removed in Explorer is no longer part of the workspace, so imports
 * below it must not be rediscovered and added back by the next scan.
 */
export function pruneImportsForRemovedFolders(imports: readonly KeilImport[],
    removed: readonly string[]): KeilImport[] {
    if (!removed.length) return [...imports];
    return imports.filter(entry => {
        const path = typeof entry === 'string' ? entry : entry.path;
        return !removed.some(folder => projectFolderContains(folder, path));
    });
}
