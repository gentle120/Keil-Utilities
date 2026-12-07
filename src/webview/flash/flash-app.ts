import { html, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import type { FlashToWebview, FlashView } from '../../report/protocol.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { pageHeader, pagePanel, type NavItem } from '../shared/layout.js';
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
    { id: 'workbench', label: 'flash' },
    { id: 'probe', label: 'tabProbe' },
    { id: 'debug', label: 'debug' },
    { id: 'output', label: 'output' },
    { id: 'build', label: 'tabBuild' },
    { id: 'connection', label: 'advancedConnection' }
] as const;
type FlashTab = typeof TABS[number];
const legacyTabs: readonly FlashTab[] = TABS.filter(tab => tab.id === 'workbench' || tab.id === 'output' || tab.id === 'build');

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
        if (this.view.legacy && !legacyTabs.includes(this.tab)) this.selectTab('workbench');
        this.initError = undefined;
    };

    private selectTab(id: string): void {
        const tab = (this.view?.legacy ? legacyTabs : TABS).find(item => item.id === id);
        if (!tab || tab === this.tab) return;
        this.tab = tab;
        this.post({ type: 'page', id });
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
        const pages: NavItem[] = (view?.legacy ? legacyTabs : TABS).map(({ id, label }) => ({ id, label: panelText(label) }));
        const page = view ? html`
            ${!workbench && view.operation ? this.renderActiveOperation(view.operation) : ''}
            ${this.renderPage(view)}
        ` : emptyState(this.initError ?? panelText('loading'));
        const content = html`
            ${pageHeader({ title: panelText('title'), subtitle: identity })}
            <ku-page-tabs navLabel=${panelText('navLabel')} .pages=${pages} active=${this.tab.id}
                @nav-select=${(event: CustomEvent<{ id: string }>) => this.selectTab(event.detail.id)}
            ></ku-page-tabs>
            ${pagePanel(page, this.tab.id)}
        `;
        return html`
            <ku-app-shell inline workbench .content=${content}></ku-app-shell>
        `;
    }
}
