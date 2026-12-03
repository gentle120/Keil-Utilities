import * as vscode from 'vscode';
import { openMapDocument } from './mapProvider';
import type { HostToWebview, ReportData, ReportTab, WebviewToHost } from './report/protocol';
import { webviewDocument } from './webviewHtml';

export type ReportProvider = () => Promise<ReportData | undefined>;

/** Editor-area host for the build report webview. One panel per window; the
 *  provider is called on show and on every refresh request. */
export class BuildReportPanel {
    static readonly viewType = 'keilUtility.buildReport';
    private panel?: vscode.WebviewPanel;
    private ready = false;
    private busy = false;
    private pending?: ReportData;
    private pendingTab?: ReportTab;
    private generation = 0;
    private last?: ReportData;

    constructor(private readonly extensionUri: vscode.Uri, private readonly provider: ReportProvider,
        private readonly onDispose: () => void = () => undefined) { }

    get visible(): boolean {
        return !!this.panel?.visible;
    }

    async show(tab?: ReportTab): Promise<void> {
        if (!this.panel) {
            this.panel = vscode.window.createWebviewPanel(BuildReportPanel.viewType, 'Keil Build Report',
                vscode.ViewColumn.Active, {
                    enableScripts: true,
                    retainContextWhenHidden: true,
                    localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'out', 'webview')]
                });
            this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'res', 'icon', 'keil-utility-muted.svg');
            this.panel.webview.html = this.html(this.panel.webview);
            this.panel.webview.onDidReceiveMessage((message: WebviewToHost | undefined) => this.receive(message));
            this.panel.onDidDispose(() => {
                this.panel = undefined;
                this.ready = false;
                this.onDispose();
            });
        } else {
            this.panel.reveal(undefined, false);
        }
        if (tab) this.pendingTab = tab;
        await this.refresh();
        await this.flushTab();
    }

    async refresh(): Promise<void> {
        if (!this.panel) return;
        const generation = ++this.generation;
        this.busy = true;
        const data = await this.provider().catch(() => undefined);
        this.busy = false;
        if (!this.panel) return;
        if (!data) {
            const message = vscode.env.language.toLowerCase().startsWith('zh')
                ? '没有活动的 Keil 目标，先打开一个工程并选择目标。'
                : 'No active Keil target. Open a Keil project and pick a target first.';
            void this.panel.webview.postMessage({ type: 'notice', message } as HostToWebview);
            return;
        }
        this.panel.title = `Build Report — ${data.project.name}`;
        if (!this.ready) {
            this.pending = data;
            return;
        }
        this.pending = undefined;
        this.last = data;
        if (generation !== this.generation) return;
        void this.panel.webview.postMessage({ type: 'data', data } as HostToWebview);
    }

    private async flushTab(): Promise<void> {
        const tab = this.pendingTab;
        if (!tab || !this.panel || !this.ready) return;
        this.pendingTab = undefined;
        await this.panel.webview.postMessage({ type: 'tab', tab } as unknown as HostToWebview);
    }

    private receive(message: WebviewToHost | undefined): void {
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
        switch (message.type) {
            case 'ready':
                this.ready = true;
                if (this.pending) {
                    void this.panel?.webview.postMessage({ type: 'data', data: this.pending } as HostToWebview);
                    this.pending = undefined;
                    void this.flushTab();
                } else {
                    void this.refresh().then(() => this.flushTab());
                }
                return;
            case 'refresh':
                void this.refresh();
                return;
            case 'open':
                void openLocation(message.path, message.line, message.column);
                return;
            case 'reveal':
                void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(message.path));
                return;
            case 'openMap':
                if (this.last?.memory?.source) void openMapDocument(this.last.memory.source);
                return;
            case 'export':
                void this.export(message.tab);
                return;
            default:
                return;
        }
    }

    private async export(tab: ReportTab): Promise<void> {
        if (!this.panel) return;
        const data = await this.provider().catch(() => undefined);
        if (!data) return;
        const target = await vscode.window.showSaveDialog({
            saveLabel: 'Export report', filters: { Markdown: ['md'] }, defaultUri: vscode.Uri.file(`${data.project.name}-${tab}.md`)
        });
        if (!target || !this.panel) return;
        const running = data.build.result === 'running';
        await vscode.workspace.fs.writeFile(target, Buffer.from(renderMarkdown(data, tab, running), 'utf8'));
        void this.panel?.webview.postMessage({ type: 'exported', path: target.fsPath } as HostToWebview);
    }

    private html(webview: vscode.Webview): string {
        const root = vscode.Uri.joinPath(this.extensionUri, 'out', 'webview');
        const uri = (path: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, path)).toString();
        return webviewDocument({
            cspSource: webview.cspSource,
            script: uri('src/webview/report/index.js'),
            styles: [
                uri('src/webview/shared/base.css'),
                uri('src/webview/shared/panel.css'),
                uri('src/webview/report/report.css')
            ],
            title: 'Keil Build Report',
            bodyClass: 'ku-report'
        });
    }
}

async function openLocation(path: string, line?: number, column?: number): Promise<void> {
    const uri = vscode.Uri.file(path);
    let document: vscode.TextDocument | undefined;
    try {
        document = await vscode.workspace.openTextDocument(uri);
    } catch {
        return;
    }
    const position = new vscode.Position(Math.max(0, (line ?? 1) - 1), Math.max(0, (column ?? 1) - 1));
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position), preview: true });
}

/** Markdown export: the same numbers the panel shows, without the chart. */
function renderMarkdown(data: ReportData, tab: ReportTab, busy: boolean): string {
    const bytes = (value: number) => `${value.toLocaleString('en-US')} B`;
    const lines: string[] = [`# Build report — ${data.project.name} / ${data.project.target}`, ''];
    if (tab === 'compile') {
        lines.push('## Compile units', '', '| status | file | errors | warnings |', '| --- | --- | --- | --- |');
        for (const unit of data.units) lines.push(`| ${unit.status} | ${unit.displayFile} | ${unit.errors} | ${unit.warnings} |`);
    } else if (tab === 'diagnostics') {
        lines.push('## Diagnostics', '', '| severity | location | message |', '| --- | --- | --- |');
        for (const diagnostic of data.diagnostics) {
            lines.push(`| ${diagnostic.severity} | ${diagnostic.displayFile}:${diagnostic.line}:${diagnostic.column} | ${diagnostic.message.replace(/\|/g, '\\|')} |`);
        }
    } else if (tab === 'memory' && data.memory) {
        lines.push('## Memory', '');
        for (const region of data.memory.regions) lines.push(`- ${region.label}: ${bytes(region.used)}${region.total ? ` / ${bytes(region.total)}` : ''}`);
        lines.push('', '| module | code | ro | rw | zi | total |', '| --- | --- | --- | --- | --- | --- |');
        for (const module of data.memory.modules) {
            lines.push(`| ${module.name} | ${module.code} | ${module.ro} | ${module.rw} | ${module.zi} | ${module.total} |`);
        }
    } else if (tab === 'artifacts') {
        lines.push('## Artifacts', '', '| file | size | modified |', '| --- | --- | --- |');
        for (const artifact of data.artifacts) {
            lines.push(`| ${artifact.name} | ${bytes(artifact.size)} | ${new Date(artifact.modified).toISOString()} |`);
        }
    } else if (tab === 'log') {
        lines.push('## Log', '', '```', data.log?.text ?? '', '```');
    } else {
        lines.push(`- result: ${data.build.result}${busy ? ' (running)' : ''}`, `- errors: ${data.build.errors}`, `- warnings: ${data.build.warnings}`);
        for (const region of data.memory?.regions ?? []) lines.push(`- ${region.label}: ${bytes(region.used)}`);
    }
    return `${lines.join('\n')}\n`;
}
