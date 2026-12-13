import * as vscode from 'vscode';
import type { TaskExecution } from '../buildTasks';
import type { KeilProduct } from '../KeilProjectDocument';
import { importProducts } from '../projectCommands';
import type { TreeReference } from '../workbenchViews';

export type CommandReceiver = (message: unknown, fromView?: boolean, task?: TaskExecution,
    architecture?: KeilProduct) => Promise<boolean | undefined>;

export interface CommandHost {
    context: vscode.ExtensionContext;
    receive: CommandReceiver;
    selectedItem(): TreeReference | undefined;
}

export const commandActions = [
    ['import', 'import'], ['selectTarget', 'target'], ['createTarget', 'createTarget'], ['deleteTarget', 'deleteTarget'],
    ['workspaceBuild', 'workspaceBuild'], ['workspaceRebuild', 'workspaceRebuild'],
    ['refresh', 'refresh'], ['build', 'build'], ['rebuild', 'rebuild'],
    ['flash', 'flash'], ['debug', 'debug'], ['attach', 'attach'], ['openKeil', 'openKeil'], ['output', 'output'],
    ['buildFlash', 'buildFlash'], ['buildAndProgram', 'buildAndProgram'], ['stop', 'stop'], ['checkEnvironment', 'checkEnvironment'],
    ['pythonSettings', 'pythonSettings'], ['debuggerSettings', 'debuggerSettings'], ['debuggerDetails', 'debuggerDetails'],
    ['selectFlashBackend', 'selectFlashBackend'], ['selectFlashProbe', 'selectFlashProbe'], ['configureFlash', 'configureFlash'],
    ['flashToolSettings', 'flashToolSettings'], ['selectCompiler', 'selectCompiler'],
    ['discover', 'discover'], ['useProject', 'useProject'], ['exitProject', 'exitProject'], ['restoreProject', 'restoreProject'],
    ['revealProjectFolder', 'revealProjectFolder'], ['openSource', 'open'], ['revealSource', 'revealSource'],
    ['inspectSourceOptions', 'inspectSourceOptions'], ['editSourceOptions', 'editSourceOptions'],
    ['openProject', 'openProject'], ['targetSettings', 'targetSettings'], ['exportCompilationDatabase', 'exportCompilationDatabase'],
    ['compileFile', 'compileFile'], ['includePaths', 'includePaths'],
    ['targetPaths', 'targetPaths'], ['memorySettings', 'memorySettings'], ['openArtifact', 'openArtifact'],
    ['revealArtifact', 'revealArtifact'], ['copyArtifactPath', 'copyArtifactPath'], ['refreshOutput', 'refreshOutput'],
    ['renameSelection', 'renameSelection'], ['deleteSelection', 'deleteSelection'],
    ['openOutputFolder', 'openOutputFolder'], ['addGroup', 'addGroup'], ['renameGroup', 'renameGroup'], ['removeGroup', 'removeGroup'],
    ['createFolder', 'createFolder'], ['addFolder', 'addFolder'],
    ['addFiles', 'addFiles'], ['createFile', 'createFile'], ['includeSource', 'includeSource'], ['excludeSource', 'excludeSource'],
    ['removeExternalSources', 'removeExternalSources'], ['removeFile', 'removeFile'], ['moveFile', 'moveFile'], ['deleteFile', 'deleteFile'], ['deleteFolder', 'deleteFolder'],
    ['renameFile', 'renameFile'], ['renameFolder', 'renameFolder'],
    ['clean', 'clean'], ['problems', 'problems'], ['settings', 'settings'],
    ['configureInstallation', 'configureInstallation'], ['detectInstallation', 'detectInstallation'],
    ['setupCpp', 'setupCpp'], ['language', 'language'], ['configureLaunch', 'configureLaunch'], ['configureAttach', 'configureAttach'],
    ['exportLaunch', 'exportLaunch'], ['exportAttach', 'exportAttach']
] as const;

export function registerProjectCommands(host: CommandHost): void {
    const projectCommands = new Set<string>(['useProject', 'exitProject', 'restoreProject', 'revealProjectFolder', 'openProject', 'openKeil']);
    const titleCommands = new Set<string>((host.context.extension.packageJSON.contributes?.menus?.['view/title'] ?? [])
        .map((entry: { command: string }) => entry.command));
    for (const product of importProducts) {
        host.context.subscriptions.push(vscode.commands.registerCommand(`keilUtility.import${product}`, (first, selection) =>
            host.receive({ action: 'import', value: selection?.length ? selection : first }, false, undefined, product)));
    }
    for (const [command, action] of commandActions) {
        const id = `keilUtility.${command}`;
        host.context.subscriptions.push(vscode.commands.registerCommand(id, (...args: unknown[]) => {
            const [first, selection] = args;
            const value = action === 'import' && Array.isArray(selection) && selection.length ? selection : first;
            if (args.length && value === undefined && !titleCommands.has(id)) return;
            const node = value && typeof value === 'object' && 'revision' in value ? value as TreeReference : undefined;
            if (node) return host.receive({ action, value: node.ref ?? node.path, revision: node.revision,
                directory: node.path, sourceContext: node.contextValue });
            if (!args.length && !projectCommands.has(action)) {
                const selected = host.selectedItem();
                if (selected) return host.receive({ action, value: selected.ref ?? selected.path, revision: selected.revision,
                    directory: selected.path, sourceContext: selected.contextValue });
            }
            return host.receive({ action, value }, false);
        }));
    }
}
