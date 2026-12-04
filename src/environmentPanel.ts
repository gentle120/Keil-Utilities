import * as vscode from 'vscode';
import type { EnvironmentDiagnostic } from './environmentDiagnostics';
import type { EnvironmentRow, EnvironmentView } from './report/protocol';
import { webviewDocument } from './webviewHtml';
import { webviewMessages } from './webviewText';

/**
 * Environment panel: the `checkEnvironment` output used to be plain text in the
 * output channel. This turns it into a list where every row can be opened or
 * fixed with the command that owns it.
 */
/** Commands this panel may trigger: settings shortcuts, install checks and
 *  the environment re-run. Anything else is refused. */
const COMMANDS = new Set([
    'keilUtility.configureInstallation', 'keilUtility.detectInstallation', 'keilUtility.checkEnvironment',
    'keilUtility.debuggerSettings', 'keilUtility.flashToolSettings', 'keilUtility.settings',
    'keilUtility.language', 'keilUtility.pythonSettings', 'keilUtility.debuggerDetails',
    'workbench.action.openSettings'
]);

export class EnvironmentPanel {
    static readonly viewType = 'keilUtility.environment';
    private panel?: vscode.WebviewPanel;
    private ready = false;

    constructor(private readonly extensionUri: vscode.Uri,
        private readonly provider: () => EnvironmentView | undefined,
        private readonly recheck: () => Promise<void>) { }

    show(): void {
        if (this.panel) {
            this.panel.reveal();
            this.post();
            return;
        }
        const panel = this.panel = vscode.window.createWebviewPanel(
            EnvironmentPanel.viewType, 'Keil Utility: Environment', vscode.ViewColumn.Active,
            {
                enableScripts: true, retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'out', 'webview')]
            });
        panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'res', 'icon', 'keil-utility-muted.svg');
        panel.webview.html = webviewDocument({
            cspSource: panel.webview.cspSource,
            script: this.uri(panel.webview, 'environment/index.js').toString(),
            styles: [this.uri(panel.webview, 'environment/index.css').toString()],
            codicon: this.uri(panel.webview, 'assets/codicon.css').toString(),
            messages: webviewMessages('environment', vscode.env.language),
            title: 'Keil Utility: Environment',
            bodyClass: 'ku-environment'
        });
        panel.webview.onDidReceiveMessage(async (message: unknown) => {
            const type = (message as { type?: string })?.type;
            if (type === 'ready') {
                this.ready = true;
                this.post();
                return;
            }
            if (type === 'refresh') {
                await this.recheck();
                this.post();
                return;
            }
            if (type === 'command') {
                const command = (message as { command?: unknown }).command;
                if (typeof command === 'string' && COMMANDS.has(command)) {
                    try {
                        await vscode.commands.executeCommand(command);
                    } catch {
                        // A failed command must not reject the webview message handler.
                    }
                    this.post();
                }
                return;
            }
            if (type === 'open') {
                const path = (message as { path?: unknown }).path;
                if (typeof path === 'string' && vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path))) {
                    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
                }
            }
        });
        panel.onDidDispose(() => {
            this.panel = undefined;
            this.ready = false;
        });
    }

    refresh(): void {
        this.post();
    }

    private post(): void {
        if (!this.panel || !this.ready) return;
        const data = this.provider();
        if (data) void this.panel.webview.postMessage({ type: 'data', data });
    }

    private uri(webview: vscode.Webview, path: string): vscode.Uri {
        return webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', ...path.split('/')));
    }
}

export function environmentRows(items: readonly EnvironmentDiagnostic[]): EnvironmentRow[] {
    return items.map(item => ({
        id: item.id, label: item.label, status: item.status, kind: item.kind,
        path: item.path, source: item.source, version: item.version, detail: item.detail,
        action: item.id === 'python' || item.id === 'pyocd' ? 'keilUtility.pythonSettings'
            : item.id === 'cortex-debug' ? 'keilUtility.debuggerDetails'
                : item.id.endsWith('-gdb') || item.id.endsWith('-server') ? 'keilUtility.debuggerSettings'
                    : item.id === 'uv4' || item.id === 'compiler' ? 'keilUtility.configureInstallation'
                        : undefined
    }));
}
