import * as vscode from 'vscode';
import { openMapDocument } from './mapProvider';
import { translate } from './strings';
import {
    reportBuildResult, reportEntrySummary, reportMemorySourceKey, reportTabs,
    type HostToWebview, type MemoryRegion, type ReportData, type ReportTab, type WebviewToHost
} from './report/protocol';
import { webviewDocument } from './webviewHtml';
import { webviewMessages } from './webviewText';

export interface ReportBinding {
    data: ReportData;
    rebuild: () => Promise<void>;
}

export type ReportProvider = () => Promise<ReportBinding | undefined>;

interface Delivery { id: number; binding?: ReportBinding }

/** Editor-area host for the build report webview. One panel per window; the
 *  provider is called on show and on every refresh request. */
export class BuildReportPanel {
    static readonly viewType = 'keilUtility.buildReport';
    private panel?: vscode.WebviewPanel;
    private ready = false;
    private delivery?: Delivery;
    private pendingTab?: ReportTab;
    private generation = 0;
    private rebuilding?: vscode.WebviewPanel;
    private renderedLanguage?: string;

    constructor(private readonly extensionUri: vscode.Uri, private readonly provider: ReportProvider,
        private readonly onDispose: () => void = () => undefined,
        private readonly language: () => string = () => vscode.env.language) { }

    get visible(): boolean {
        return !!this.panel?.visible;
    }

    private get chinese(): boolean {
        return this.language().toLowerCase().startsWith('zh');
    }

    private get defaultTitle(): string {
        return this.chinese ? 'Keil 构建报告' : 'Keil Build Report';
    }

    async show(tab?: ReportTab): Promise<void> {
        if (!this.panel) {
            const panel = vscode.window.createWebviewPanel(BuildReportPanel.viewType, this.defaultTitle,
                vscode.ViewColumn.Active, {
                    enableScripts: true,
                    retainContextWhenHidden: true,
                    localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'out', 'webview')]
                });
            this.panel = panel;
            panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'res', 'icon', 'keil-utility-muted.svg');
            panel.webview.onDidReceiveMessage(message => {
                if (this.panel === panel) this.receive(panel, message);
            });
            panel.onDidDispose(() => {
                if (this.panel !== panel) return;
                this.generation++;
                this.panel = undefined;
                this.ready = false;
                this.delivery = undefined;
                this.pendingTab = undefined;
                if (this.rebuilding === panel) this.rebuilding = undefined;
                this.onDispose();
            });
            panel.onDidChangeViewState(({ webviewPanel }) => {
                if (this.panel !== panel || !webviewPanel.visible || !this.ready) return;
                if (this.delivery) this.deliver(panel);
                else this.send(panel, { type: 'updating' });
            });
            this.renderedLanguage = undefined;
        } else {
            this.panel.reveal(undefined, false);
        }
        if (tab && reportTabs.includes(tab)) this.pendingTab = tab;
        await this.refresh();
    }

    async refresh(): Promise<void> {
        const panel = this.panel;
        if (!panel) return;
        const id = ++this.generation;
        const hadDelivery = !!this.delivery?.binding;
        this.delivery = undefined;
        if (this.renderedLanguage !== this.language()) {
            this.ready = false;
            this.renderedLanguage = this.language();
            panel.title = this.defaultTitle;
            panel.webview.html = this.html(panel.webview);
        }
        if (hadDelivery && this.ready) this.send(panel, { type: 'updating' });
        const binding = await this.provider().catch(() => undefined);
        if (this.panel !== panel || id !== this.generation) return;
        this.delivery = { id, binding };
        this.deliver(panel);
    }

    private deliver(panel: vscode.WebviewPanel): void {
        if (!this.ready || !panel.visible || !this.delivery) return;
        const { binding, id } = this.delivery;
        if (binding) {
            panel.title = `${this.chinese ? '构建报告' : 'Build Report'} — ${binding.data.project.name}`;
            this.send(panel, { type: 'data', data: binding.data, reportId: id });
            this.send(panel, { type: 'rebuild-state', rebuilding: this.rebuilding === panel });
        } else {
            panel.title = this.defaultTitle;
            const message = this.chinese
                ? '没有活动的 Keil 目标，先打开一个工程并选择目标。'
                : 'No active Keil target. Open a Keil project and pick a target first.';
            this.send(panel, { type: 'notice', message });
        }
        if (this.pendingTab) {
            this.send(panel, { type: 'tab', tab: this.pendingTab });
            this.pendingTab = undefined;
        }
    }

    private send(panel: vscode.WebviewPanel, message: HostToWebview): void {
        void panel.webview.postMessage(message);
    }

    private receive(panel: vscode.WebviewPanel, message: WebviewToHost | undefined): void {
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
        const delivery = this.delivery;
        const binding = this.ready && delivery && 'reportId' in message && message.reportId === delivery.id
            ? delivery.binding : undefined;
        switch (message.type) {
            case 'ready':
                this.ready = true;
                this.deliver(panel);
                return;
            case 'refresh':
                void this.refresh();
                return;
            case 'rebuild':
                if (binding && binding.data.build.result !== 'running' && !this.rebuilding) void this.rebuild(panel, binding);
                return;
            case 'open': {
                if (!binding || typeof message.path !== 'string' || !message.path) return;
                const diagnostic = binding.data.diagnostics.find(entry =>
                    entry.file === message.path && entry.line === message.line && entry.column === message.column);
                if (diagnostic) void this.openLocation(binding, diagnostic.file, diagnostic.line, diagnostic.column);
                else if (binding.data.units.some(unit => unit.file === message.path) ||
                    binding.data.artifacts.some(artifact => artifact.path === message.path)) void this.openLocation(binding, message.path);
                return;
            }
            case 'reveal':
                if (binding?.data.artifacts.some(artifact => artifact.path === message.path)) {
                    void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(message.path));
                }
                return;
            case 'openMap': {
                if (!binding) return;
                const source = binding.data.memory?.source;
                const path = message.path ?? source;
                if (path && (source === path || binding.data.artifacts.some(artifact =>
                    artifact.path === path && (artifact.kind === 'map' || artifact.kind === 'listing')))) {
                    void openMapDocument(path, source === path ? binding.data.memory?.sourceDigest : undefined);
                }
                return;
            }
            case 'export':
                if (binding && reportTabs.includes(message.tab)) void this.export(panel, binding.data, message.tab);
                return;
            default:
                return;
        }
    }

    private async openLocation(binding: ReportBinding, path: string, line = 1, column = 1): Promise<void> {
        const current = () => this.visible && this.delivery?.binding === binding;
        if (!current()) return;
        try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
            if (!current()) return;
            const position = new vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1));
            await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position), preview: true });
        } catch {
            if (current()) void vscode.window.showErrorMessage(translate(this.chinese ? 'zh-CN' : 'en', 'sourceFailed', path));
        }
    }

    private async rebuild(panel: vscode.WebviewPanel, binding: ReportBinding): Promise<void> {
        this.rebuilding = panel;
        this.send(panel, { type: 'rebuild-state', rebuilding: true });
        try {
            await binding.rebuild();
        } catch {
            // The build command reports failures; release the guard either way.
        } finally {
            if (this.panel === panel) {
                this.rebuilding = undefined;
                this.send(panel, { type: 'rebuild-state', rebuilding: false });
                await this.refresh();
            }
        }
    }

    private async export(panel: vscode.WebviewPanel, data: ReportData, tab: ReportTab): Promise<void> {
        const contents = Buffer.from(renderMarkdown(data, tab), 'utf8');
        try {
            const target = await vscode.window.showSaveDialog({
                saveLabel: this.chinese ? '导出报告' : 'Export report', filters: { Markdown: ['md'] },
                defaultUri: vscode.Uri.file(`${data.project.name}-${tab}.md`)
            });
            if (!target || this.panel !== panel) return;
            await vscode.workspace.fs.writeFile(target, contents);
            if (this.panel === panel) this.send(panel, { type: 'exported', path: target.fsPath });
        } catch (error) {
            void vscode.window.showErrorMessage(this.chinese ? `无法导出构建报告：${String(error)}` :
                `Could not export the build report: ${String(error)}`);
        }
    }

    private html(webview: vscode.Webview): string {
        const root = vscode.Uri.joinPath(this.extensionUri, 'out', 'webview');
        const uri = (path: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, path)).toString();
        return webviewDocument({
            cspSource: webview.cspSource,
            script: uri('report/index.js'),
            styles: [uri('report/index.css')],
            codicon: uri('assets/codicon.css'),
            messages: webviewMessages('report', this.language()),
            language: this.language(),
            title: this.defaultTitle,
            bodyClass: 'ku-report'
        });
    }
}

/** Markdown export: the same numbers the panel shows, without the chart. */
function renderMarkdown(data: ReportData, tab: ReportTab): string {
    const bytes = (value: number) => `${value.toLocaleString('en-US')} B`;
    const memoryUsage = (region: Omit<MemoryRegion, 'id'>, chip?: number) => {
        const limit = region.total ?? chip;
        const capacity = limit ? ` / ${bytes(limit)}` : '';
        const chipTotal = region.total && chip && region.total !== chip ? ` (linker limit; chip capacity ${bytes(chip)})` : '';
        const change = region.delta === undefined ? '' : `, delta ${region.delta > 0 ? '+' : ''}${bytes(region.delta)}`;
        return `- ${region.label}: ${bytes(region.used)}${capacity}${chipTotal}${change}`;
    };
    const memoryRows = data.memory?.regions.length ? data.memory.regions.map(region =>
        memoryUsage(region, region.id === 'rom' ? data.capacity?.flash : data.capacity?.ram))
        : data.size?.kind === 'arm' ? [
            memoryUsage({ label: 'Flash', used: data.size.flash, total: data.memory?.linkerLimits?.flash, segments: [] }, data.capacity?.flash),
            memoryUsage({ label: 'RAM', used: data.size.ram, total: data.memory?.linkerLimits?.ram, segments: [] }, data.capacity?.ram)
        ] : data.size?.kind === '8051' ? [
            `- CODE: ${bytes(data.size.code)}`, `- DATA: ${bytes(data.size.data)}`, `- XDATA: ${bytes(data.size.xdata)}`
        ] : [];
    const sourceKey = reportMemorySourceKey(data);
    if (sourceKey) memoryRows.unshift(`- Memory source: ${webviewMessages('report', 'en')[sourceKey]}`);
    if (data.build.at !== undefined) memoryRows.unshift(`- Started: ${new Date(data.build.at).toISOString()}`);
    const lines: string[] = [`# Build report — ${data.project.name} / ${data.project.target}`, ''];
    if (tab === 'compile') {
        lines.push('## Compile units', '', '| status | file | errors | warnings |', '| --- | --- | --- | --- |');
        for (const unit of data.units) lines.push(`| ${unit.status} | ${unit.displayFile} | ${unit.errors} | ${unit.warnings} |`);
    } else if (tab === 'diagnostics') {
        const { entries, incomplete } = reportEntrySummary(data);
        lines.push('## Diagnostics', '', '| severity | location | message |', '| --- | --- | --- |');
        for (const entry of entries) {
            const location = 'file' in entry ? `${entry.displayFile}:${entry.line}:${entry.column}` : 'Tool';
            const message = entry.message.replace(/\|/g, '\\|').replace(/\r\n?|\n/g, '<br>');
            lines.push(`| ${entry.severity} | ${location} | ${message} |`);
        }
        if (incomplete) lines.push('', webviewMessages('report', 'en')[data.log?.text ? 'diagnostics-partial' : 'diagnostics-partial-no-log']);
    } else if (tab === 'memory') {
        lines.push('## Memory', '', ...memoryRows);
        if (data.memory?.modules.length) {
            lines.push('', '| module | code | ro | rw | zi | total | delta |', '| --- | --- | --- | --- | --- | --- | --- |');
            for (const module of data.memory.modules) {
                lines.push(`| ${module.name} | ${module.code} | ${module.ro} | ${module.rw} | ${module.zi} | ${module.total} | ${module.delta ?? ''} |`);
            }
        }
    } else if (tab === 'artifacts') {
        lines.push('## Artifacts — Files on disk', '', '| file | size | modified |', '| --- | --- | --- |');
        for (const artifact of data.artifacts) {
            lines.push(`| ${artifact.name} | ${bytes(artifact.size)} | ${new Date(artifact.modified).toISOString()} |`);
        }
    } else if (tab === 'log') {
        lines.push('## Log', '', '```', data.log?.text ?? '', '```');
    } else {
        lines.push(`- result: ${reportBuildResult(data.build)}`, `- errors: ${data.build.errors}`, `- warnings: ${data.build.warnings}`, ...memoryRows);
    }
    return `${lines.join('\n')}\n`;
}
