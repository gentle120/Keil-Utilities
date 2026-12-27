import * as vscode from 'vscode';
import { win32 } from 'node:path';
import type { BuildFlashMessage, BuildFlashState, PanelAction } from './flashState';
import type { FlashToHost, FlashToWebview, FlashView } from './report/protocol';
import type { FlashProfile } from './flashProbes';
import { webviewDocument } from './webviewHtml';
import { webviewMessages } from './webviewText';

function flashTitle(language: string): string {
    return language.toLowerCase().startsWith('zh') ? 'Keil Utilities：烧录与调试' : 'Keil Utilities: Flash & Debug';
}

function profileRows(profile: FlashProfile, language: string): { label: string; value: string }[] {
    const zh = language.startsWith('zh');
    const rows: { label: string; value: string }[] = [];
    if (profile.transport) rows.push({ label: zh ? '传输' : 'Transport', value: profile.transport.toUpperCase() });
    if (profile.speed) rows.push({ label: zh ? '速率' : 'Speed', value: `${profile.speed} kHz` });
    if (profile.adapter) rows.push({ label: zh ? '适配器' : 'Adapter', value: profile.adapter });
    if (profile.interfaceConfig) rows.push({ label: zh ? '接口配置' : 'Interface', value: profile.interfaceConfig });
    if (profile.targetConfig) rows.push({ label: zh ? '目标配置' : 'Target config', value: profile.targetConfig });
    const listed = new Set(profile.targetConfig ? [profile.targetConfig] : []);
    for (const file of profile.configFiles ?? []) {
        if (listed.has(file)) continue;
        listed.add(file);
        rows.push({ label: zh ? '配置文件' : 'Config file', value: file });
    }
    return rows;
}

export class FlashPanel {
    static readonly viewType = 'keilUtility.flashDebug';
    private panel?: vscode.WebviewPanel;
    private ready = false;
    private renderedLanguage?: string;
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
        const language = this.readState().language ?? vscode.env.language;
        const title = flashTitle(language);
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
            messages: webviewMessages('flash', language),
            language,
            title,
            bodyClass: 'ku-flash'
        });
        panel.webview.onDidReceiveMessage(async (message: FlashToHost) => {
            if (this.panel !== panel) return;
            if (message?.type === 'ready') {
                this.renderedLanguage = language;
                this.ready = true;
                this.post();
                this.updateProbeVisibility();
                return;
            }
            if (!this.ready) return;
            if (message?.type === 'page') {
                this.page = message.id;
                this.updateProbeVisibility();
                return;
            }
            if (panel.visible === false) return;
            if (message?.type === 'firmwarePath' && panel.visible) {
                const state = this.readState();
                const path = state.flash.firmware?.path ?? state.flash.targetFirmwarePath;
                if (!path || path !== message.path || state.revision !== message.revision) return;
                try {
                    if (message.mode === 'copy') await vscode.env.clipboard.writeText(path);
                    else if (message.mode === 'reveal' && win32.isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path)) && !/^[\\/]{2}/.test(path)) {
                        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
                    }
                } catch (error) {
                    void vscode.window.showErrorMessage(String(error));
                }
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
                    void vscode.window.showErrorMessage(this.renderedLanguage?.startsWith('zh')
                        ? `操作失败：${String(error)}`
                        : `Action failed: ${String(error)}`);
                } finally {
                    if (this.panel === panel) this.post();
                }
            }
        });
        let wasVisible = !!panel.visible;
        panel.onDidChangeViewState?.(() => {
            if (this.panel !== panel) return;
            this.updateProbeVisibility();
            if (panel.visible && !wasVisible) this.onVisible?.();
            wasVisible = !!panel.visible;
            if (panel.visible) this.post();
        });
        panel.onDidDispose(() => {
            if (this.panel !== panel) return;
            this.panel = undefined;
            this.ready = false;
            this.updateProbeVisibility();
        });
    }

    update(precomputed?: BuildFlashState): void {
        if (!this.panel) return;
        this.epoch++;
        this.post(precomputed);
    }

    private post(precomputed?: BuildFlashState): void {
        if (!this.panel || !this.ready || this.panel.visible === false) return;
        const state = precomputed ?? this.readState();
        const language = state.language ?? vscode.env.language;
        const messages = this.renderedLanguage !== language ? webviewMessages('flash', language) : undefined;
        if (messages) {
            this.renderedLanguage = language;
            this.panel.title = flashTitle(language);
        }
        const { flash } = state;
        const view: FlashView = {
            legacy: flash.legacy,
            language: language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
            revision: state.revision,
            multipleProjects: state.multipleProjects,
            project: state.project,
            idle: state.idle,
            detail: flash.detail,
            log: flash.log,
            operation: state.operation && { label: state.operation.label, cancelling: state.operation.cancelling },
            build: state.build && {
                enabled: state.build.enabled,
                reason: state.build.reason,
                recoveryAction: state.build.recovery?.action === 'configureInstallation'
                    ? { action: 'configureInstallation', label: state.build.recovery.label } : undefined,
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
            canBuildFirmware: flash.canBuildFirmware,
            firmware: flash.firmware,
            connection: {
                backend: flash.profile.backend,
                backends: [...flash.backends],
                probe: flash.probeSummary ?? flash.profile.probe,
                chip: flash.profile.backend === 'openocd'
                    ? flash.profile.targetConfig && win32.basename(flash.profile.targetConfig)
                    : flash.legacy || flash.profile.backend === 'uv4' ? state.project?.device : flash.profile.target,
                rows: flash.connectionDetails ?? [],
                profileRows: profileRows(flash.profile, language),
                reason: flash.reason ?? flash.probeReason ?? flash.firmwareReason,
                recovery: flash.connectionRecovery,
                recoveryAction: (flash.legacy && flash.recovery?.action === 'openKeil') ||
                    flash.recovery?.action === 'configureInstallation' ? { action: flash.recovery.action, label: flash.recovery.label } : undefined,
                targetConfigSuggested: flash.targetConfigSuggested,
                canConfigure: flash.canConfigure,
                toolInstall: flash.toolInstall,
                canProgram: flash.canProgram,
                buildAndProgramReason: flash.buildAndProgramReason,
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
        void this.panel.webview.postMessage({ type: 'data', data: view, messages, epoch: this.epoch + '' } satisfies FlashToWebview);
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
