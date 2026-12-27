import * as vscode from 'vscode';
import { isAbsolute } from 'node:path';
import type { EnvironmentDiagnostic } from './environmentDiagnostics';
import type { EnvironmentRow, EnvironmentToWebview, EnvironmentView, InstallableFlashBackend } from './report/protocol';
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

interface EnvironmentPanelState {
    data: EnvironmentView;
    staleKey?: string;
}

function environmentTitle(language: string): string {
    return language.toLowerCase().startsWith('zh') ? 'Keil Utilities：环境与工具' : 'Keil Utilities: Environment & Tools';
}

export class EnvironmentPanel {
    static readonly viewType = 'keilUtility.environment';
    private panel?: vscode.WebviewPanel;
    private ready = false;
    private renderedLanguage?: string;
    private lastPost?: string;
    private lastAutomaticKey?: string;
    private automaticCheck?: Promise<void>;
    private manualCheck?: Promise<void>;

    constructor(private readonly extensionUri: vscode.Uri,
        private readonly provider: () => EnvironmentPanelState,
        private readonly recheck: () => Promise<void>,
        private readonly autoRecheck: () => Promise<void>,
        private readonly installTool?: (backend: InstallableFlashBackend) => Promise<boolean>) { }

    show(): void {
        if (this.panel) {
            this.panel.reveal();
            this.refresh();
            return;
        }
        const language = this.provider().data.language ?? vscode.env.language;
        const title = environmentTitle(language);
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
            messages: webviewMessages('environment', language),
            language,
            title,
            bodyClass: 'ku-environment'
        });
        panel.webview.onDidReceiveMessage(async (message: unknown) => {
            if (this.panel !== panel) return;
            const type = (message as { type?: string })?.type;
            if (type === 'ready') {
                this.renderedLanguage = language;
                this.ready = true;
                this.lastPost = undefined;
                this.refresh();
                return;
            }
            if (!this.ready || !panel.visible) return;
            const zh = this.renderedLanguage?.startsWith('zh');
            if (type === 'refresh') {
                this.manualCheck ??= Promise.resolve().then(() => this.recheck()).catch(error => {
                    void vscode.window.showErrorMessage(zh
                        ? `环境刷新失败：${String(error)}`
                        : `Environment refresh failed: ${String(error)}`);
                }).finally(() => {
                    this.manualCheck = undefined;
                    this.refresh();
                });
                this.refresh();
                await this.manualCheck;
                return;
            }
            if (type === 'install') {
                const { backend } = message as { backend?: unknown };
                if ((backend === 'openocd' || backend === 'pyocd' || backend === 'jlink') &&
                    this.provider().data.rows.some(row => row.installBackend === backend && !row.installing)) {
                    await this.installTool?.(backend);
                }
                return;
            }
            if (type === 'command') {
                const command = (message as { command?: unknown }).command;
                if (typeof command !== 'string') return;
                const flashSetting = FLASH_TOOL_SETTING_QUERIES.has(command) &&
                    this.provider().data.rows.some(row => row.action === command);
                if (!flashSetting && !COMMANDS.has(command)) return;
                try {
                    if (flashSetting) await vscode.commands.executeCommand('workbench.action.openSettings', command);
                    else await vscode.commands.executeCommand(command);
                } catch {
                    // A failed command must not reject the webview message handler.
                }
                this.refresh();
                return;
            }
            if (type === 'copy') {
                const path = (message as { path?: unknown }).path;
                if (typeof path === 'string' && path && this.provider().data.rows.some(row => row.path === path)) {
                    await vscode.env.clipboard.writeText(path).then(undefined, () =>
                        vscode.window.showErrorMessage(zh ? '无法复制路径' : 'Could not copy the path'));
                }
                return;
            }
            if (type === 'open') {
                const path = (message as { path?: unknown }).path;
                if (typeof path === 'string' && isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path)) &&
                    !/^[\\/]{2}|[\u0000-\u001f"<>|?*$%]/.test(path) &&
                    this.provider().data.rows.some(row => row.path === path)) {
                    try {
                        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
                    } catch (error) {
                        void vscode.window.showErrorMessage(zh
                            ? `无法打开该路径：${String(error)}`
                            : `Could not open the path: ${String(error)}`);
                    } finally {
                        this.refresh();
                    }
                }
            }
        });
        panel.onDidChangeViewState(() => {
            if (this.panel !== panel) return;
            if (panel.visible) this.refresh();
            else this.lastAutomaticKey = undefined;
        });
        panel.onDidDispose(() => {
            if (this.panel !== panel) return;
            this.panel = undefined;
            this.ready = false;
            this.lastPost = undefined;
            this.lastAutomaticKey = undefined;
        });
        this.refresh();
    }

    refresh(): void {
        if (!this.panel?.visible) return;
        const { data, staleKey } = this.provider();
        if (staleKey !== undefined && staleKey !== this.lastAutomaticKey && !this.automaticCheck && !this.manualCheck) {
            this.automaticCheck = Promise.resolve().then(async () => {
                if (!this.panel?.visible || this.manualCheck) return;
                const key = this.provider().staleKey;
                if (key === undefined || key === this.lastAutomaticKey) return;
                this.lastAutomaticKey = key;
                await this.autoRecheck();
            }).catch(() => {
                // A background failure can be retried on a new state or via Check again.
            }).finally(() => {
                this.automaticCheck = undefined;
                this.refresh();
            });
        }
        if (!this.ready) return;
        // Keep the last rows visible while a recheck runs, but mark the view so the panel can show progress.
        const view: EnvironmentView = this.automaticCheck || this.manualCheck ? { ...data, checking: true } : data;
        const serialized = JSON.stringify(view);
        if (this.lastPost === serialized) return;
        this.lastPost = serialized;
        const messages = this.renderedLanguage !== data.language ? webviewMessages('environment', data.language) : undefined;
        if (messages) {
            this.renderedLanguage = data.language;
            this.panel.title = environmentTitle(data.language);
        }
        void this.panel.webview.postMessage({ type: 'data', data: view, messages } satisfies EnvironmentToWebview);
    }

    private uri(webview: vscode.Webview, path: string): vscode.Uri {
        return webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', ...path.split('/')));
    }
}

export function environmentRows(items: readonly EnvironmentDiagnostic[]): EnvironmentRow[] {
    return items.map(item => ({
        id: item.id, label: item.label, status: item.status, kind: item.kind,
        path: item.path, source: item.source, version: item.version, detail: item.detail,
        // A healthy tool needs no repair shortcut; keep the row quiet and let the command palette
        // open its settings.
        action: item.status === 'ready' ? undefined
            : FLASH_TOOL_SETTINGS.get(item.id) ?? (item.id === 'python' || item.id === 'pyocd' ? 'keilUtility.pythonSettings'
                : item.id === 'cortex-debug' ? 'keilUtility.debuggerDetails'
                    : item.id.endsWith('-gdb') || item.id.endsWith('-server') ? 'keilUtility.debuggerSettings'
                        : item.id === 'uv4' || item.id === 'compiler' ? 'keilUtility.configureInstallation'
                            : undefined)
    }));
}
