import * as vscode from 'vscode';
import { win32 } from 'node:path';
import type { BuildFlashMessage, BuildFlashState, PanelAction } from './flashState';
import type { FlashToHost, FlashToWebview, FlashView } from './report/protocol';
import type { FlashProfile } from './flashProbes';
import { webviewDocument } from './webviewHtml';
import { webviewMessages } from './webviewText';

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
    private page = 'workbench';
    private watchingProbes = false;

    constructor(private readonly extensionUri: vscode.Uri,
        private readonly readState: () => BuildFlashState,
        private readonly receive: (message: BuildFlashMessage) => Promise<boolean | undefined>,
        private readonly onVisible?: () => void,
        private readonly onProbeVisibility?: (active: boolean) => void) { }

    show(): void {
        this.onVisible?.();
        if (this.panel) {
            this.panel.reveal();
            this.post();
            return;
        }
        this.page = 'workbench';
        const zh = vscode.env.language.toLowerCase().startsWith('zh');
        const title = zh ? 'Keil Utility：烧录与调试' : 'Keil Utility: Flash & Debug';
        const panel = this.panel = vscode.window.createWebviewPanel(FlashPanel.viewType,
            title, vscode.ViewColumn.Active, {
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
            language: vscode.env.language,
            title,
            bodyClass: 'ku-flash'
        });
        panel.webview.onDidReceiveMessage(async (message: FlashToHost) => {
            if (message?.type === 'ready') {
                this.ready = true;
                this.post();
                this.updateProbeVisibility();
                return;
            }
            if (message?.type === 'page' && this.ready) {
                this.page = message.id;
                this.updateProbeVisibility();
                return;
            }
            if (message?.type === 'action' && message.action === 'openReport') {
                void vscode.commands.executeCommand('keilUtility.buildReport');
                return;
            }
            if (message?.type === 'action') {
                try {
                    await this.receive({ action: message.action as PanelAction, revision: message.revision, value: message.value });
                } catch (error) {
                    void vscode.window.showErrorMessage(zh
                        ? `操作失败：${String(error)}`
                        : `Action failed: ${String(error)}`);
                } finally {
                    this.post();
                }
            }
        });
        panel.onDidChangeViewState?.(() => {
            this.updateProbeVisibility();
            if (panel.visible) this.post();
        });
        panel.onDidDispose(() => {
            this.panel = undefined;
            this.ready = false;
            this.updateProbeVisibility();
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
        const { flash } = state;
        const view: FlashView = {
            legacy: flash.legacy,
            language: state.language === 'zh-CN' ? 'zh-cn' : 'en',
            revision: state.revision,
            project: state.project,
            idle: state.idle,
            detail: flash.detail,
            log: flash.log,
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
            firmwareSource: flash.firmwareSource ?? 'target',
            targetFirmwarePath: flash.targetFirmwarePath,
            firmwareIssue: flash.firmwareReason,
            firmware: flash.firmware,
            connection: {
                backend: flash.profile.backend,
                backends: [...flash.backends],
                probe: flash.probeSummary ?? flash.profile.probe,
                chip: flash.profile.backend === 'openocd'
                    ? flash.profile.targetConfig && win32.basename(flash.profile.targetConfig)
                    : flash.legacy ? state.project?.device : flash.profile.target,
                rows: flash.connectionDetails ?? [],
                profileRows: profileRows(flash.profile, state.language),
                reason: flash.reason ?? flash.probeReason ?? flash.firmwareReason,
                recovery: flash.connectionRecovery,
                recoveryAction: flash.legacy && (flash.recovery?.action === 'openKeil' ||
                    flash.recovery?.action === 'configureInstallation') ? { action: flash.recovery.action, label: flash.recovery.label } : undefined,
                targetConfigSuggested: flash.targetConfigSuggested,
                canConfigure: flash.canConfigure,
                toolInstall: flash.toolInstall,
                canProgram: flash.canProgram,
                canBuildAndProgram: flash.canBuildAndProgram
            },
            probe: {
                scanning: flash.probeScanning,
                selected: flash.selectedProbe,
                canScan: flash.canScanProbes === true,
                probes: (flash.probes ?? []).map(probe => ({
                    id: probe.id, name: probe.name, ambiguous: probe.ambiguous
                })),
                usbProbes: flash.usbProbes,
                error: flash.probeScanError
            },
            detector: state.detector,
            result: flash.kind === 'success' || flash.kind === 'failed' || flash.kind === 'cancelled'
                ? { kind: flash.kind, label: flash.label } : undefined,
            debug: state.editorDebug
        };
        void this.panel.webview.postMessage({ type: 'data', data: view, epoch: this.epoch + '' } satisfies FlashToWebview);
    }

    private updateProbeVisibility(): void {
        const active = !!this.panel?.visible && this.ready && (this.page === 'workbench' || this.page === 'connection');
        if (active === this.watchingProbes) return;
        this.watchingProbes = active;
        this.onProbeVisibility?.(active);
    }

    private uri(webview: vscode.Webview, path: string): vscode.Uri {
        return webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', path));
    }
}
