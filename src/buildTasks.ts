import * as vscode from 'vscode';

type BuildAction = 'build' | 'rebuild';
export interface TaskExecution {
    signal: AbortSignal;
    write(text: string): void;
    writeChunk?(text: string): void;
}

export function registerBuildTasks(available: () => boolean, label: (action: BuildAction) => string,
    execute: (action: BuildAction, task: TaskExecution) => Promise<boolean>): vscode.Disposable {
    const type = 'keil-utility';
    function execution(action: BuildAction) {
        return new vscode.CustomExecution(async () => {
            const output = new vscode.EventEmitter<string>();
            const exit = new vscode.EventEmitter<number>();
            const controller = new AbortController();
            return {
                onDidWrite: output.event,
                onDidClose: exit.event,
                async open() {
                    let success = false;
                    try {
                        success = await execute(action, {
                            signal: controller.signal,
                            write: line => output.fire(`${line.replace(/\r?\n/g, '\r\n')}\r\n`),
                            writeChunk: text => output.fire(text.replace(/\r?\n/g, '\r\n'))
                        });
                    } catch (error) {
                        output.fire(`${String(error)}\r\n`);
                    } finally {
                        exit.fire(controller.signal.aborted ? 130 : success ? 0 : 1);
                        output.dispose();
                        exit.dispose();
                    }
                },
                close() { controller.abort(); }
            };
        });
    }
    function task(action: BuildAction) {
        const result = new vscode.Task({ type, operation: action }, vscode.TaskScope.Workspace, label(action),
            'Keil Utilities', execution(action), []);
        result.group = vscode.TaskGroup.Build;
        result.presentationOptions = { reveal: vscode.TaskRevealKind.Always, focus: false };
        return result;
    }
    return vscode.tasks.registerTaskProvider(type, {
        provideTasks: () => available() ? [task('build'), task('rebuild')] : [],
        resolveTask: unresolved => {
            const { operation } = unresolved.definition;
            if (!available() || (operation !== 'build' && operation !== 'rebuild')) return;
            unresolved.execution = execution(operation);
            return unresolved;
        }
    });
}
