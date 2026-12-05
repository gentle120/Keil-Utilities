import { html, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import type { FlashToWebview, FlashView } from '../../report/protocol.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { pageHeader, type NavItem } from '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { badge, emptyState } from '../shared/widgets.js';
import { FlashPage } from './flash-page.js';
import './pages/build.js';
import './pages/connection.js';
import './pages/debug.js';
import type { DebugBackend } from './pages/debug.js';
import './pages/flash.js';
import './pages/output.js';
import './pages/probe.js';

const TABS = [
    { id: 'workbench', label: 'flash', icon: 'codicon-zap' },
    { id: 'probe', label: 'tabProbe', icon: 'codicon-chip' },
    { id: 'debug', label: 'debug', icon: 'codicon-debug-alt' },
    { id: 'output', label: 'output', icon: 'codicon-output' },
    { id: 'build', label: 'tabBuild', icon: 'codicon-file-code' },
    { id: 'connection', label: 'advancedConnection', icon: 'codicon-plug' }
] as const;
type FlashTab = typeof TABS[number];

@customElement('ku-flash-app')
export class FlashApp extends FlashPage {
    @state() private tab: FlashTab = TABS[0];
    @state() private debugBackend: DebugBackend = 'pyocd';
    @state() private initError?: string;
    private handshake?: ReadyHandshake;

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
        const message = event.data as FlashToWebview | undefined;
        if (message?.type !== 'data' || !message.data) return;
        this.handshake?.cancel();
        this.view = message.data;
        this.initError = undefined;
    };

    private selectTab(id: string): void {
        const tab = TABS.find(item => item.id === id);
        if (!tab || tab === this.tab) return;
        this.tab = tab;
        const pane = this.querySelector('.ku-content');
        if (pane) pane.scrollTop = 0;
    }

    private openConnection(): void {
        this.selectTab('connection');
        this.querySelector<HTMLElement>('#ku-tab-connection')?.focus();
    }

    private renderPage(view: FlashView): TemplateResult {
        switch (this.tab.id) {
            case 'probe': return html`<ku-flash-probe .view=${view}></ku-flash-probe>`;
            case 'debug': return html`<ku-flash-debug .view=${view} .backend=${this.debugBackend}
                @flash-debug-backend=${(event: CustomEvent<DebugBackend>) => { this.debugBackend = event.detail; }}
            ></ku-flash-debug>`;
            case 'output': return html`<ku-flash-output .view=${view}></ku-flash-output>`;
            case 'build': return html`<ku-flash-build .view=${view}></ku-flash-build>`;
            case 'connection': return html`<ku-flash-connection-options .view=${view}></ku-flash-connection-options>`;
            default: return html`<ku-flash-flash .view=${view}
                @flash-open-connection=${() => this.openConnection()}></ku-flash-flash>`;
        }
    }

    private renderActiveOperation(operation: NonNullable<FlashView['operation']>): TemplateResult {
        return html`
            <div class="ku-flash-facts ku-flash-tab-operation">
                <div class="ku-flash-operation">
                    <div role="status" aria-live="polite">${badge(operation.label, 'busy')}</div>
                    <div class="ku-actions">
                        ${this.button(panelText('stop'), 'stop', false, operation.cancelling, operation.label)}
                    </div>
                </div>
                ${this.progress(operation.label)}
            </div>
        `;
    }

    override render(): TemplateResult {
        const view = this.view;
        const project = view?.project;
        const identity = project && this.tab.id !== 'probe' ? `${project.name} / ${project.target}` : undefined;
        const workbench = this.tab.id === 'workbench';
        const pages: NavItem[] = TABS.map(({ id, label, icon }) => ({ id, label: panelText(label), icon }));
        const content = html`
            ${pageHeader({ title: panelText(this.tab.label), subtitle: identity })}
            ${view ? html`
                ${!workbench && view.operation ? this.renderActiveOperation(view.operation) : ''}
                ${this.renderPage(view)}
            ` : emptyState(this.initError ?? panelText('loading'))}
        `;
        return html`
            <ku-app-shell
                heading=${panelText('title')}
                navLabel=${panelText('navLabel')}
                workbench
                .pages=${pages}
                active=${this.tab.id}
                .content=${content}
                @nav-select=${(event: CustomEvent<{ id: string }>) => this.selectTab(event.detail.id)}
            ></ku-app-shell>
        `;
    }
}
