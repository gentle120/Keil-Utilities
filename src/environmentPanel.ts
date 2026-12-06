import * as vscode from 'vscode';
import { isAbsolute } from 'node:path';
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
const FLASH_TOOL_SETTINGS = new Map([
    ['flash-openocd-server', 'keilUtility.openocdPath'],
    ['flash-jlink-server', 'keilUtility.jlinkPath']
]);
const FLASH_TOOL_SETTING_QUERIES = new Set(FLASH_TOOL_SETTINGS.values());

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
        const zh = vscode.env.language.toLowerCase().startsWith('zh');
        const title = zh ? 'Keil Utility：环境与工具' : 'Keil Utility: Environment & Tools';
        const panel = this.panel = vscode.window.createWebviewPanel(
            EnvironmentPanel.viewType, title, vscode.ViewColumn.Active,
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
            language: vscode.env.language,
            title,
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
                try {
                    await this.recheck();
                } catch (error) {
                    void vscode.window.showErrorMessage(zh
                        ? `环境刷新失败：${String(error)}`
                        : `Environment refresh failed: ${String(error)}`);
                } finally {
                    this.post();
                }
                return;
            }
            if (type === 'command') {
                const command = (message as { command?: unknown }).command;
                if (typeof command !== 'string') return;
                const flashSetting = FLASH_TOOL_SETTING_QUERIES.has(command) &&
                    this.provider()?.rows.some(row => row.action === command);
                if (!flashSetting && !COMMANDS.has(command)) return;
                try {
                    if (flashSetting) await vscode.commands.executeCommand('workbench.action.openSettings', command);
                    else await vscode.commands.executeCommand(command);
                } catch {
                    // A failed command must not reject the webview message handler.
                }
                this.post();
                return;
            }
            if (type === 'open') {
                const path = (message as { path?: unknown }).path;
                if (typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}|[\u0000-\u001f"<>|?*$%]/.test(path) &&
                    this.provider()?.rows.some(row => row.path === path)) {
                    try {
                        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
                    } catch (error) {
                        void vscode.window.showErrorMessage(zh
                            ? `无法打开该路径：${String(error)}`
                            : `Could not open the path: ${String(error)}`);
                    } finally {
                        this.post();
                    }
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
        action: FLASH_TOOL_SETTINGS.get(item.id) ?? (item.id === 'python' || item.id === 'pyocd' ? 'keilUtility.pythonSettings'
            : item.id === 'cortex-debug' ? 'keilUtility.debuggerDetails'
                : item.id.endsWith('-gdb') || item.id.endsWith('-server') ? 'keilUtility.debuggerSettings'
                    : item.id === 'uv4' || item.id === 'compiler' ? 'keilUtility.configureInstallation'
                        : undefined)
    }));
}
