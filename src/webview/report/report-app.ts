import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { reportTabs as TABS, type DisplayedReport, type HostToWebview, type ReportTab } from '../../report/protocol.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, type NavItem } from '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { emptyState } from '../shared/widgets.js';
import { vscode } from '../shared/webview.js';
import { buildDisplay } from './build-display.js';
import './pages/overview.js';
import './pages/compile.js';
import './pages/diagnostics.js';
import './pages/memory.js';
import './pages/artifacts.js';
import './pages/log.js';

const TAB_ICON: Record<ReportTab, string> = {
    overview: 'codicon-dashboard',
    compile: 'codicon-file-code',
    diagnostics: 'codicon-warning',
    memory: 'codicon-graph',
    artifacts: 'codicon-package',
    log: 'codicon-output'
};



@customElement('ku-report-app')
export class ReportApp extends KuLitElement {
    @state() private data?: DisplayedReport;
    @state() private notice?: string;
    @state() private initError?: string;
    @state() private tab: ReportTab;
    @state() private rebuilding = false;
    @state() private updating = false;

    private handshake?: ReadyHandshake;

    constructor() {
        super();
        const saved = vscode.getState() as { tab?: ReportTab } | undefined;
        this.tab = saved?.tab && TABS.includes(saved.tab) ? saved.tab : 'overview';
    }

    override connectedCallback(): void {
        super.connectedCallback();
        window.addEventListener('message', this.onMessage);
        this.addEventListener('report-tab', this.onReportTab as EventListener);
        this.handshake = readyHandshake({
            post: message => this.post(message),
            onTimeout: () => { this.initError = panelText('init-timeout'); }
        });
    }

    override disconnectedCallback(): void {
        super.disconnectedCallback();
        window.removeEventListener('message', this.onMessage);
        this.removeEventListener('report-tab', this.onReportTab as EventListener);
        this.handshake?.cancel();
    }

    private onMessage = (event: MessageEvent): void => {
        const message = event.data as HostToWebview | undefined;
        if (!message || typeof message !== 'object') return;
        switch (message.type) {
            case 'data':
                this.handshake?.cancel();
                this.data = { ...message.data, reportId: message.reportId };
                this.updating = false;
                this.notice = undefined;
                this.initError = undefined;
                return;
            case 'tab':
                if (TABS.includes(message.tab)) {
                    this.tab = message.tab;
                    vscode.setState({ tab: message.tab });
                }
                return;
            case 'rebuild-state':
                this.rebuilding = message.rebuilding;
                return;
            case 'updating':
                this.updating = true;
                return;
            case 'notice':
                // Drop stale numbers so the panel never shows the previous
                // build under the new message.
                this.handshake?.cancel();
                this.data = undefined;
                this.initError = undefined;
                this.updating = false;
                this.notice = message.message;
                return;
            default:
                return;
        }
    };

    private onReportTab = (event: Event): void => {
        const tab = (event as CustomEvent<string>).detail as ReportTab;
        if (TABS.includes(tab)) this.selectTab(tab);
    };

    private selectTab(id: string): void {
        const tab = id as ReportTab;
        if (!TABS.includes(tab) || this.tab === tab) return;
        this.tab = tab;
        vscode.setState({ tab });
    }

    private renderPage(): TemplateResult | typeof nothing {
        const data = this.data;
        if (!data) return nothing;
        switch (this.tab) {
            case 'compile': return html`<ku-report-compile .data=${data}></ku-report-compile>`;
            case 'diagnostics': return html`<ku-report-diagnostics .data=${data}></ku-report-diagnostics>`;
            case 'memory': return html`<ku-report-memory .data=${data}></ku-report-memory>`;
            case 'artifacts': return html`<ku-report-artifacts .data=${data}></ku-report-artifacts>`;
            case 'log': return html`<ku-report-log .data=${data}></ku-report-log>`;
            default: return html`<ku-report-overview .data=${data} .rebuilding=${this.rebuilding || this.updating}></ku-report-overview>`;
        }
    }

    override render(): TemplateResult {
        const data = this.data;
        const pages: NavItem[] = TABS.map(id => ({ id, label: panelText(id), icon: TAB_ICON[id] }));
        const project = data?.project;
        const subtitle = project ? [`${project.name} / ${project.target}`, project.device].filter(Boolean).join(' · ') : undefined;
        const display = data ? buildDisplay(data.build) : undefined;
        const header = pageHeader({
            title: panelText(this.tab === 'overview' ? 'title' : this.tab === 'memory' ? 'memory-title' : this.tab),
            subtitle,
            status: display && this.tab !== 'overview' ? { label: panelText(display.result), tone: display.tone } : undefined,
            actions: html`
                <button type="button" class="ku-button" title=${panelText('refresh')}
                    @click=${() => this.postCommand('refresh')}>
                    <span class="codicon codicon-refresh" aria-hidden="true"></span> ${panelText('refresh')}
                </button>
                <button type="button" class="ku-button" ?disabled=${!data || this.updating} title=${panelText('export')}
                    @click=${() => this.postCommand('export', { reportId: data?.reportId, tab: this.tab })}>
                    <span class="codicon codicon-export" aria-hidden="true"></span> ${panelText('export')}
                </button>
                <button type="button" class="ku-button" ?disabled=${!data?.memory || this.updating} title=${panelText('raw-map')}
                    @click=${() => this.postCommand('openMap', { reportId: data?.reportId })}>
                    <span class="codicon codicon-file-code" aria-hidden="true"></span> ${panelText('raw-map')}
                </button>
            `
        });
        const content = this.data
            ? html`${header}${this.renderPage()}`
            : html`${header}${emptyState(this.initError ?? this.notice ?? panelText('no-data'))}`;
        return html`
            <ku-app-shell
                heading=${panelText('title')}
                navLabel=${panelText('navLabel')}
                workbench
                .pages=${pages}
                active=${this.tab}
                .content=${content}
                @nav-select=${(event: CustomEvent<{ id: string }>) => this.selectTab(event.detail.id)}
            ></ku-app-shell>
        `;
    }
}
