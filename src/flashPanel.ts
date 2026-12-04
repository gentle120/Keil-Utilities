import * as vscode from 'vscode';
import type { BuildFlashMessage, BuildFlashState, PanelAction } from './flashState';
import type { FlashToHost, FlashToWebview, FlashView } from './report/protocol';
import type { FlashProfile } from './flashProbes';
import { webviewDocument } from './webviewHtml';
import { webviewMessages } from './webviewText';

/** Editor-area companion to the sidebar: firmware, connection, flashing and
 *  debug readiness on one page, with the output/details that do not fit in a
 *  220px view. The sidebar stays the place you press buttons in a hurry. */
function profileRows(profile: FlashProfile, language: string): { label: string; value: string }[] {
    const zh = language.startsWith('zh');
    const rows: { label: string; value: string }[] = [];
    if (profile.transport) rows.push({ label: zh ? '传输' : 'Transport', value: profile.transport.toUpperCase() });
    if (profile.speed) rows.push({ label: zh ? '速率' : 'Speed', value: `${profile.speed} kHz` });
    if (profile.adapter) rows.push({ label: zh ? '适配器' : 'Adapter', value: profile.adapter });
    if (profile.interfaceConfig) rows.push({ label: zh ? '接口配置' : 'Interface', value: profile.interfaceConfig });
    if (profile.targetConfig) rows.push({ label: zh ? '目标配置' : 'Target config', value: profile.targetConfig });
    for (const file of profile.configFiles ?? []) rows.push({ label: zh ? '配置文件' : 'Config file', value: file });
    return rows;
}

export class FlashPanel {
    static readonly viewType = 'keilUtility.flashDebug';
    private panel?: vscode.WebviewPanel;
    private ready = false;
    private epoch = 0;

    constructor(private readonly extensionUri: vscode.Uri,
        private readonly readState: () => BuildFlashState,
        private readonly receive: (message: BuildFlashMessage) => Promise<boolean | undefined>,
        private readonly onVisible?: () => void) { }

    show(): void {
        this.onVisible?.();
        if (this.panel) {
            this.panel.reveal();
            this.post();
            return;
        }
        const panel = this.panel = vscode.window.createWebviewPanel(FlashPanel.viewType,
            'Keil Utility: Flash & Debug', vscode.ViewColumn.Active, {
            enableScripts: true, retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'out', 'webview')]
        });
        panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'res', 'icon', 'keil-utility-muted.svg');
        panel.webview.html = webviewDocument({
            cspSource: panel.webview.cspSource,
            script: this.uri(panel.webview, 'flash/index.js').toString(),
            styles: [this.uri(panel.webview, 'flash/index.css').toString()],
            codicon: this.uri(panel.webview, 'assets/codicon.css').toString(),
            messages: webviewMessages('flash', vscode.env.language),
            title: 'Keil Utility: Flash & Debug',
            bodyClass: 'ku-flash'
        });
        panel.webview.onDidReceiveMessage(async (message: FlashToHost) => {
            if (message?.type === 'ready') {
                this.ready = true;
                this.post();
                return;
            }
            if (message?.type === 'action' && message.action === 'openReport') {
                void vscode.commands.executeCommand('keilUtility.buildReport');
                return;
            }
            if (message?.type === 'action') {
                await this.receive({ action: message.action as PanelAction, revision: message.revision, value: message.value });
                this.post();
            }
        });
        panel.onDidDispose(() => {
            this.panel = undefined;
            this.ready = false;
        });
    }

    update(): void {
        if (!this.panel) return;
        this.epoch++;
        this.post();
    }

    private post(): void {
        if (!this.panel || !this.ready) return;
        const state = this.readState();
        const view: FlashView = {
            language: state.language === 'zh-CN' ? 'zh-cn' : 'en',
            revision: state.revision,
            project: state.project,
            idle: state.idle,
            operation: state.operation && { label: state.operation.label, cancelling: state.operation.cancelling },
            build: state.build && {
                enabled: state.build.enabled,
                result: state.build.kind,
                label: state.build.label,
                summary: state.build.summary,
                elapsed: state.build.elapsed,
                metrics: state.build.metrics,
                artifacts: state.build.artifacts
            },
            firmware: state.flash.firmware && {
                name: state.flash.firmware.name,
                path: state.flash.firmware.path,
                provenance: state.flash.firmware.provenance,
                reason: state.flash.firmwareReason
            },
            connection: {
                detail: state.flash.detail,
                backend: state.flash.profile.backend,
                backends: [...state.flash.backends],
                probe: state.flash.probeSummary ?? state.flash.profile.probe,
                chip: state.project?.device ?? state.flash.profile.target,
                rows: state.flash.connectionDetails ?? [],
                profileRows: profileRows(state.flash.profile, state.language),
                reason: state.flash.reason ?? state.flash.firmwareReason ?? state.flash.probeReason,
                canProgram: state.flash.canProgram,
                canBuildAndProgram: state.flash.canBuildAndProgram
            },
            probe: {
                scanning: state.flash.probeScanning,
                probes: (state.flash.probes ?? []).map(probe => ({
                    id: probe.id, name: probe.name, ambiguous: probe.ambiguous
                })),
                error: state.flash.probeScanError,
                detecting: state.flash.chipDetecting,
                chip: state.flash.chipDetection,
                chipError: state.flash.chipDetectError
            },
            debug: state.debug && {
                launch: { label: state.debug.launch.label, reason: state.debug.launch.reason, enabled: state.debug.canStart },
                attach: { label: state.debug.attach.label, reason: state.debug.attach.reason, enabled: state.debug.canAttach }
            }
        };
        void this.panel.webview.postMessage({ type: 'data', data: view, epoch: this.epoch + '' } satisfies FlashToWebview);
    }

    private uri(webview: vscode.Webview, path: string): vscode.Uri {
        return webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', path));
    }
}
