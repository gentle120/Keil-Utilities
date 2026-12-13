import * as vscode from 'vscode';
import { basename, dirname } from 'path';
import type { KeilProjectDocument, KeilTarget } from '../KeilProjectDocument';
import { keilPathKey } from '../KeilProjectDocument';
import type { TextKey } from '../strings';
import { readSourceDependencies } from './sourceDependencies';
import { compareTargets } from './targetComparison';

type Text = (key: TextKey, value?: string) => string;
type Check = () => Promise<void>;

/** Each editor pair is an immutable snapshot. Closing it releases the two documents. */
export class TargetComparisonView implements vscode.Disposable {
    private readonly scheme = 'keil-target-diff';
    private readonly content = new Map<string, string>();
    private sequence = 0;
    private readonly provider = vscode.workspace.registerTextDocumentContentProvider(this.scheme, {
        provideTextDocumentContent: uri => this.content.get(uri.path)
    });
    private readonly close = vscode.workspace.onDidCloseTextDocument(doc => {
        if (doc.uri.scheme === this.scheme) this.content.delete(doc.uri.path);
    });

    async show(project: KeilProjectDocument, target: KeilTarget, check: Check, t: Text) {
        const items = project.targets.filter(other => other !== target).map(other => ({
            label: other.name, description: [other.toolchain, other.device].filter(Boolean).join(' · '), target: other
        }));
        if (!items.length) return;
        const other = (await vscode.window.showQuickPick(items, {
            title: t('compareTargetWith', target.name), matchOnDescription: true
        }))?.target;
        if (!other) return;
        await check();
        const diff = compareTargets(dirname(project.path), target, other, t);
        if (!diff.length) {
            void vscode.window.showInformationMessage(t('targetsMatch'));
            return;
        }
        const pair = ++this.sequence;
        const document = (side: 'left' | 'right') => {
            const uri = vscode.Uri.from({ scheme: this.scheme, path: `/${pair}/${side}.txt` });
            const rows = diff.map(row => {
                const value = row[side];
                return `${row.label} = ${value === undefined ? t('targetAbsent') : value === '' ? '""' : value.replace(/\r?\n/g, '\\n')}`;
            });
            this.content.set(uri.path, rows.join('\n'));
            return uri;
        };
        const left = document('left');
        const right = document('right');
        try {
            await vscode.commands.executeCommand('vscode.diff', left, right,
                `${project.name} · ${target.name} ↔ ${other.name} (${diff.length})`, { preview: true });
        } catch (error) {
            this.content.delete(left.path);
            this.content.delete(right.path);
            throw error;
        }
    }

    dispose() {
        this.close.dispose();
        this.provider.dispose();
        this.content.clear();
    }
}

const dependencyErrors = {
    unsupported: 'dependenciesUnsupported', excluded: 'excluded', shared: 'dependenciesShared',
    invalid: 'dependenciesInvalid', missing: 'dependenciesMissing', ambiguous: 'dependenciesAmbiguous',
    stale: 'dependenciesStale'
} as const;

export async function showSourceDependencies(project: KeilProjectDocument, target: KeilTarget, file: string,
    peers: () => Promise<(KeilProjectDocument | undefined)[]>, check: Check, t: Text) {
    const read = async () => {
        const result = await readSourceDependencies(project, target, file, await peers());
        await check();
        if (result.kind !== 'ok') {
            void vscode.window.showWarningMessage(t(dependencyErrors[result.kind]));
            return;
        }
        const files = new Set([file, ...result.headers].map(keilPathKey));
        if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === 'file' &&
            files.has(keilPathKey(doc.uri.fsPath)))) {
            void vscode.window.showWarningMessage(t('dependenciesStale'));
            return;
        }
        return result;
    };
    const result = await read();
    if (!result) return;
    if (!result.headers.length) {
        void vscode.window.showInformationMessage(t('dependenciesEmpty'));
        return;
    }
    const item = await vscode.window.showQuickPick(result.headers.map(path => ({ label: basename(path), detail: path })), {
        title: `${t('dependenciesTitle')} · ${target.name} / ${basename(file)} (${result.headers.length})`,
        placeHolder: result.dependencyFile, matchOnDetail: true
    });
    if (!item) return;
    await check();
    const latest = await read();
    if (!latest) return;
    if (latest.dependencyFile !== result.dependencyFile || !latest.headers.includes(item.detail)) {
        void vscode.window.showWarningMessage(t('dependenciesStale'));
        return;
    }
    await vscode.window.showTextDocument(vscode.Uri.file(item.detail), { preview: true });
}
