import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { reportTabs as TABS, type DisplayedReport, type HostToWebview, type ReportTab } from '../../report/protocol.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, pagePanel, type NavItem } from '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { emptyState } from '../shared/widgets.js';
import { vscode } from '../shared/webview.js';
import { buildDisplay } from './build-display.js';
import { remember, reportOwner, viewState } from './view-state.js';
import './pages/overview.js';
import './pages/compile.js';
import './pages/diagnostics.js';
import './pages/memory.js';
import './pages/artifacts.js';
import './pages/log.js';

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
        const saved = viewState();
        this.tab = saved?.tab && TABS.includes(saved.tab) ? saved.tab : 'overview';
    }

    override connectedCallback(): void {
        super.connectedCallback();
        window.addEventListener('message', this.onMessage);
        this.addEventListener('report-tab', this.onReportTab as EventListener);
        this.addEventListener('scroll', this.saveScroll, true);
        this.handshake = readyHandshake({
            post: message => this.post(message),
            onTimeout: () => { this.initError = panelText('init-timeout'); }
        });
    }

    override disconnectedCallback(): void {
        super.disconnectedCallback();
        window.removeEventListener('message', this.onMessage);
        this.removeEventListener('report-tab', this.onReportTab as EventListener);
        this.removeEventListener('scroll', this.saveScroll, true);
        this.handshake?.cancel();
    }

    private onMessage = (event: MessageEvent): void => {
        const message = event.data as HostToWebview | undefined;
        if (!message || typeof message !== 'object') return;
        switch (message.type) {
            case 'data': {
                this.handshake?.cancel();
                const owner = reportOwner(message.data);
                const saved = viewState();
                const diagnosticBuild = message.data.build.at ?? message.data.revision;
                const restore = !this.data || saved.owner !== owner;
                if (saved.owner !== owner) vscode.setState({ owner, tab: this.tab, diagnosticBuild });
                else if (saved.diagnosticBuild !== diagnosticBuild) this.resetDiagnostics(diagnosticBuild);
                this.data = { ...message.data, reportId: message.reportId };
                if (restore) this.restoreScroll();
                this.updating = false;
                this.notice = undefined;
                this.initError = undefined;
                return;
            }
            case 'tab':
                if (TABS.includes(message.tab)) {
                    this.selectTab(message.tab);
                    if (message.tab === 'diagnostics') this.resetDiagnostics(viewState().diagnosticBuild);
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

    private resetDiagnostics(diagnosticBuild?: number): void {
        remember({ diagnosticBuild, filter: 'all', diagnosticQuery: '',
            scroll: { ...viewState().scroll, diagnostics: { page: 0, inner: 0 } } });
        this.querySelector('ku-report-diagnostics')?.dispatchEvent(new Event('reset-filter'));
        if (this.tab === 'diagnostics') this.restoreScroll();
    }

    private onReportTab = (event: Event): void => {
        const tab = (event as CustomEvent<string>).detail as ReportTab;
        if (TABS.includes(tab)) this.selectTab(tab);
    };

    private saveScroll = (): void => {
        if (!this.data) return;
        const page = this.querySelector('.ku-content')?.scrollTop ?? 0;
        const inner = this.querySelector('.ku-log-pre, .ku-tree-card')?.scrollTop ?? 0;
        remember({ scroll: { ...viewState().scroll, [this.tab]: { page, inner } } });
    };

    private restoreScroll(): void {
        const tab = this.tab;
        const position = viewState().scroll?.[tab];
        requestAnimationFrame(() => {
            if (this.tab !== tab || !this.data) return;
            this.querySelector('.ku-content')?.scrollTo(0, position?.page ?? 0);
            this.querySelector('.ku-log-pre, .ku-tree-card')?.scrollTo(0, position?.inner ?? 0);
        });
    }

    private selectTab(id: string): void {
        const tab = id as ReportTab;
        if (!TABS.includes(tab) || this.tab === tab) return;
        this.saveScroll();
        this.tab = tab;
        remember({ tab });
        this.restoreScroll();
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
        const pages: NavItem[] = TABS.map(id => ({ id, label: panelText(id) }));
        const project = data?.project;
        const subtitle = project ? [`${project.name} / ${project.target}`, project.device].filter(Boolean).join(' · ') : undefined;
        const display = data ? buildDisplay(data.build) : undefined;
        const header = pageHeader({
            title: panelText('title'),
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
        const page = this.data
            ? html`${keyed(reportOwner(this.data), this.renderPage())}`
            : emptyState(this.initError ?? this.notice ?? panelText('no-data'));
        const content = html`
            ${header}
            <ku-page-tabs navLabel=${panelText('navLabel')} .pages=${pages} active=${this.tab}
                @nav-select=${(event: CustomEvent<{ id: string }>) => this.selectTab(event.detail.id)}
            ></ku-page-tabs>
            ${pagePanel(page, this.tab)}
        `;
        return html`
            <ku-app-shell inline workbench .content=${content}></ku-app-shell>
        `;
    }
}
