import * as vscode from 'vscode';
import type { HandlerTable } from './types';

export interface LifecycleHost {
    showOutput(): void;
    showBuildFlash(): void;
    refreshOutput(): void;
    stopOperation(fromView: boolean, revision: number | undefined): boolean;
}

/* View-lifecycle actions extracted from receive() (plan P0-1 step 3). Each handler mirrors
 * the old branch exactly, including the "handled → return undefined" vs "refused → false"
 * distinction that callers read back. "language" intentionally stays in receive(): an
 * invalid value used to fall through into the snapshot-scoped branch, and table hits end
 * dispatch. */
export function createLifecycleHandlers(host: LifecycleHost): HandlerTable {
    return {
        output: () => { host.showOutput(); },
        problems: async () => { await vscode.commands.executeCommand('workbench.actions.view.problems'); },
        buildFlash: () => { host.showBuildFlash(); },
        pythonSettings: async () => {
            await vscode.commands.executeCommand('workbench.action.openSettings', 'keilUtility.pyocdPython');
        },
        debuggerSettings: async () => {
            await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:marus25.cortex-debug');
        },
        refreshOutput: () => { host.refreshOutput(); },
        stop: (message, fromView) => host.stopOperation(fromView, message.revision),
    };
}
