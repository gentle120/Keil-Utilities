import '../shared/base.css';
import '../shared/styles/layout.css';
import '../shared/styles/components.css';
import '../shared/styles/workbench.css';
import './source.css';
import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import type { SourceOptionRow, SourcePanelData } from '../../sourceOptionsProtocol.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, pagePanel } from '../shared/layout.js';
import { vscode } from '../shared/webview.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';

@customElement('ku-source-app')
class SourceApp extends KuLitElement {
    @state() private data?: SourcePanelData;
    @state() private active = (vscode.getState() as { page?: string })?.page;
    @state() private feedback = '';
    private handshake?: ReadyHandshake;
    private timer?: number;

    override connectedCallback(): void {
        super.connectedCallback();
        window.addEventListener('message', this.receive);
        this.handshake = readyHandshake({
            post: msg => this.post(msg),
            onTimeout: () => {
                this.feedback = document.documentElement.lang.startsWith('zh') ? '载入超时' : 'Loading timed out';
            }
        });
    }

    override disconnectedCallback(): void {
        window.removeEventListener('message', this.receive);
        this.handshake?.cancel();
        window.clearTimeout(this.timer);
        super.disconnectedCallback();
    }

    private receive = ({ data: message }: MessageEvent): void => {
        if (message?.type === 'data') {
            this.handshake?.cancel();
            this.feedback = '';
            const data = this.data = message.data as SourcePanelData;
            if (!data.pages.some(page => page.id === this.active)) this.active = data.pages[0].id;
        } else if (message?.type === 'feedback' && this.data) {
            this.feedback = message.ok ? this.data.copied : this.data.failure;
            window.clearTimeout(this.timer);
            this.timer = window.setTimeout(() => { this.feedback = ''; }, 1800);
        }
    };

    private select(event: CustomEvent<{ id: string }>): void {
        this.active = event.detail.id;
        vscode.setState({ page: this.active });
        this.querySelector('main')?.scrollTo(0, 0);
    }

    private row(row: SourceOptionRow, data: SourcePanelData): TemplateResult {
        const action = (type: 'copy' | 'reveal', icon: string) => html`
            <button type="button" class="ku-icon-button" title=${data[type]} aria-label="${data[type]} ${row.value}"
                @click=${() => this.postCommand(type, { value: row.value })}>
                <span class="codicon codicon-${icon}" aria-hidden="true"></span>
            </button>`;
        return html`
            <li class="source-row">
                ${row.label ? html`<span class="source-label">${row.label}</span>` : nothing}
                <code title=${row.value}>${row.value}</code>
                ${row.origin ? html`<span class="source-origin">${row.origin}</span>` : nothing}
                <span class="source-actions">
                    ${action('copy', 'copy')}
                    ${row.path ? action('reveal', 'folder-opened') : nothing}
                </span>
            </li>`;
    }

    override render(): TemplateResult {
        const data = this.data;
        if (!data) return html`<p role="status">${this.feedback || '…'}</p>`;
        const page = data.pages.find(page => page.id === this.active) ?? data.pages[0];
        const body = html`
            ${page.notes.map(note => html`<div class="source-note"><span class="codicon codicon-info" aria-hidden="true"></span>${note}</div>`)}
            ${page.sections.map(section => html`
                <section class="ku-workbench-section">
                    <h2 class="ku-workbench-section-title">${section.title}</h2>
                    <ul>${section.rows.map(row => this.row(row, data))}</ul>
                </section>`)}
        `;
        const content = html`
            ${pageHeader({ title: data.title, subtitle: data.subtitle, status: { label: data.toolchain, tone: 'info' },
                actions: html`<button class="ku-icon-button" title=${data.text} aria-label=${data.text}
                    @click=${() => this.postCommand('text')}><span class="codicon codicon-file-text" aria-hidden="true"></span></button>` })}
            <ku-page-tabs .navLabel=${data.nav} .pages=${data.pages} .active=${page.id} @nav-select=${this.select}></ku-page-tabs>
            ${pagePanel(body, page.id)}
            <span class="source-feedback" role="status">${this.feedback}</span>`;
        return html`<ku-app-shell inline workbench .content=${content}></ku-app-shell>`;
    }
}

(document.getElementById('root') ?? document.body).appendChild(new SourceApp());
