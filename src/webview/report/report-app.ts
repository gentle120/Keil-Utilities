import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import type { HostToWebview, ReportData, ReportTab } from '../../report/protocol.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, type NavItem, type PillTone } from '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { emptyState } from '../shared/widgets.js';
import { vscode } from '../shared/webview.js';
import './pages/overview.js';
import './pages/compile.js';
import './pages/diagnostics.js';
import './pages/memory.js';
import './pages/artifacts.js';
import './pages/log.js';

const TABS: readonly ReportTab[] = ['overview', 'compile', 'diagnostics', 'memory', 'artifacts', 'log'];

const TAB_ICON: Record<ReportTab, string> = {
    overview: 'codicon-dashboard',
    compile: 'codicon-file-code',
    diagnostics: 'codicon-warning',
    memory: 'codicon-graph',
    artifacts: 'codicon-package',
    log: 'codicon-output'
};

const RESULT_TONE: Record<string, PillTone> = {
    success: 'ok', warnings: 'warn', failed: 'err', running: 'busy', cancelled: 'muted', unknown: 'muted'
};

@customElement('ku-report-app')
export class ReportApp extends KuLitElement {
    @state() private data?: ReportData;
    @state() private notice?: string;
    @state() private initError?: string;
    @state() private tab: ReportTab;

    private handshake?: ReadyHandshake;

    constructor() {
        super();
        const saved = vscode.getState() as { tab?: ReportTab } | undefined;
        this.tab = saved?.tab && TABS.includes(saved.tab) ? saved.tab : 'overview';
    }

    override connectedCallback(): void {
        super.connectedCallback();
        window.addEventListener('message', this.onMessage);
        this.handshake = readyHandshake({
            post: message => this.post(message),
            onTimeout: () => { this.initError = panelText('init-timeout'); }
        });
    }

    override disconnectedCallback(): void {
        super.disconnectedCallback();
        window.removeEventListener('message', this.onMessage);
        this.handshake?.cancel();
    }

    private onMessage = (event: MessageEvent): void => {
        const message = event.data as HostToWebview | undefined;
        if (!message || typeof message !== 'object') return;
        switch (message.type) {
            case 'data':
                this.handshake?.cancel();
                this.data = message.data;
                this.notice = undefined;
                this.initError = undefined;
                return;
            case 'tab':
                if (TABS.includes(message.tab)) {
                    this.tab = message.tab;
                    vscode.setState({ tab: message.tab });
                }
                return;
            case 'notice':
                // Drop stale numbers so the panel never shows the previous
                // build under the new message.
                this.handshake?.cancel();
                this.data = undefined;
                this.notice = message.message;
                return;
            default:
                return;
        }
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
            default: return html`<ku-report-overview .data=${data}></ku-report-overview>`;
        }
    }

    override render(): TemplateResult {
        const data = this.data;
        const pages: NavItem[] = TABS.map(id => ({ id, label: panelText(id), icon: TAB_ICON[id] }));
        const heading = data ? `${data.project.name} / ${data.project.target}` : panelText('title');
        const subtitle = data
            ? `${data.project.name} · ${data.project.target}${data.project.device ? ` · ${data.project.device}` : ''}`
            : '';
        const result = data?.build.result;
        const header = pageHeader({
            title: panelText('title'),
            subtitle,
            status: result ? { label: panelText(result), tone: RESULT_TONE[result] ?? 'muted' } : undefined,
            actions: html`
                <button type="button" class="ku-button" title=${panelText('refresh')}
                    @click=${() => this.postCommand('refresh')}>
                    <span class="codicon codicon-refresh" aria-hidden="true"></span> ${panelText('refresh')}
                </button>
                <button type="button" class="ku-button" ?disabled=${!data} title=${panelText('export')}
                    @click=${() => this.postCommand('export', { tab: this.tab })}>
                    <span class="codicon codicon-export" aria-hidden="true"></span> ${panelText('export')}
                </button>
                <button type="button" class="ku-button" ?disabled=${!data?.memory} title=${panelText('raw-map')}
                    @click=${() => this.postCommand('openMap')}>
                    <span class="codicon codicon-file-code" aria-hidden="true"></span> ${panelText('raw-map')}
                </button>
            `
        });
        const content = this.data
            ? html`${header}${this.renderPage()}`
            : html`${header}${emptyState(this.initError ?? this.notice ?? panelText('no-data'))}`;
        return html`
            <ku-app-shell
                heading=${heading}
                .pages=${pages}
                active=${this.tab}
                .content=${content}
                @nav-select=${(event: CustomEvent<{ id: string }>) => this.selectTab(event.detail.id)}
            ></ku-app-shell>
        `;
    }
}
