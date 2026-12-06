import { basename, dirname, join } from 'path';
import * as vscode from 'vscode';
import { keilPathKey, KeilTarget } from './KeilProjectDocument';
import { assertProjectSnapshot, editProject, ProjectConflict, ProjectSnapshot, restoreProjectSnapshot } from './projectFiles';
import { planSourceDeletion, planSourceRename, SourceDeletionBlockReason, SourceDeletionOptions, SourcePathKind } from './sourceDeletion';
import { validSourceName } from './sourceFileCreation';
import { sourcePathMatches } from './sourceTree';
import type { TextKey } from './strings';

type Text = (key: TextKey, value?: string) => string;

export class SourceOperationError extends Error {}

const blockKeys: Record<SourceDeletionBlockReason, TextKey> = {
    invalidPath: 'invalidSourceFile', outsideProject: 'sourceOutsideWorkspace',
    projectRoot: 'sourceProtectedRoot', workspaceRoot: 'sourceProtectedRoot',
    projectMetadata: 'sourceProtectedMetadata', rte: 'sourceProtectedRte',
    sharedReference: 'sourceSharedReference', symbolicLink: 'sourceProtectedLink',
    missingPath: 'sourceMissingPath', wrongType: 'invalidSourceFile', unreadable: 'sourceUnreadable',
    destinationExists: 'sourceFolderExists', destinationRegistered: 'sourceFileAlreadyRegistered',
    unchangedPath: 'sourcePathUnchanged', scanLimit: 'sourceScanLimit'
};

export async function changeSourceOnDisk(snapshot: ProjectSnapshot, target: KeilTarget, path: string,
    kind: SourcePathKind, rename: boolean, snapshots: readonly ProjectSnapshot[], t: Text,
    checkEdit: (snapshot: ProjectSnapshot) => void): Promise<ProjectSnapshot | undefined> {
    const options: SourceDeletionOptions = {
        projects: snapshots.map(entry => entry.project),
        workspaceRoots: vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath),
        protectedPaths: vscode.workspace.workspaceFile?.scheme === 'file' ? [vscode.workspace.workspaceFile.fsPath] : []
    };
    const blockDirtySources = () => {
        if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file'
            && sourcePathMatches(document.uri.fsPath, path, kind))) throw new SourceOperationError(t('sourceDirtyFile'));
    };
    blockDirtySources();
    let destination: string | undefined;
    if (rename) {
        const name = await vscode.window.showInputBox({
            title: t(kind === 'folder' ? 'renameFolder' : 'renameFile'), prompt: t('sourceRenamePrompt'),
            value: basename(path), ignoreFocusOut: true,
            validateInput: value => validSourceName(value) ? undefined : t('invalidSourceFile')
        });
        if (name === undefined || name === basename(path)) return;
        destination = join(dirname(path), name);
    }
    const inspect = () => destination
        ? planSourceRename(snapshot.project, path, destination, kind, options)
        : planSourceDeletion(snapshot.project, path, kind, options);
    const plan = await inspect();
    const assertAllowed = (candidate: typeof plan) => {
        if (candidate.allowed) return;
        const details = candidate.blockers.map(blocker =>
            `${t(blockKeys[blocker.reason], blocker.path)}\n${blocker.project ?? blocker.path}`);
        throw new SourceOperationError(t('deleteSourceBlocked', [...new Set(details)].join('\n')));
    };
    assertAllowed(plan);
    const confirmDelete = vscode.workspace.getConfiguration?.('explorer')?.get<boolean>('confirmDelete', true) ?? true;
    if (!rename && confirmDelete) {
        const action = t(kind === 'folder' ? 'deleteFolder' : 'deleteFile');
        const detail = [path, t('deleteSourceDetail'), `${plan.fileCount} ${t('sources')} · ${plan.affectedTargets.join(', ')}`]
            .filter(Boolean).join('\n');
        const confirmed = await vscode.window.showWarningMessage(t('deleteSourceConfirm', basename(path)),
            { modal: true, detail }, action);
        if (confirmed !== action) return;
    }
    for (const entry of snapshots) {
        checkEdit(entry);
        await assertProjectSnapshot(entry);
    }
    checkEdit(snapshot);
    await assertProjectSnapshot(snapshot);
    blockDirtySources();
    const next = await editProject(snapshot, target.name, plan.edit, () => checkEdit(snapshot));
    try {
        for (const entry of snapshots) {
            if (keilPathKey(entry.project.path) === keilPathKey(snapshot.project.path)) continue;
            checkEdit(entry);
            await assertProjectSnapshot(entry);
        }
        const current = await inspect();
        assertAllowed(current);
        if (current.stamp !== plan.stamp) throw new SourceOperationError(t('sourcePathChanged'));
        blockDirtySources();
        checkEdit(next);
        await assertProjectSnapshot(next);
        if (destination) {
            // Case-only renames resolve to the same Windows file; overwrite:false would reject them.
            const caseOnly = destination !== path && keilPathKey(destination) === keilPathKey(path);
            await vscode.workspace.fs.rename(vscode.Uri.file(path), vscode.Uri.file(destination), { overwrite: caseOnly });
        } else {
            await vscode.workspace.fs.delete(vscode.Uri.file(path), { recursive: kind === 'folder', useTrash: true });
        }
    } catch (cause) {
        try {
            await restoreProjectSnapshot(next, snapshot, () => checkEdit(next));
        } catch (rollback) {
            throw new SourceOperationError(t('sourceRollbackFailed'), { cause: new AggregateError([cause, rollback]) });
        }
        if (cause instanceof ProjectConflict || cause instanceof SourceOperationError) throw cause;
        throw new SourceOperationError(t('sourceOperationFailed'), { cause });
    }
    return next;
}
