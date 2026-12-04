import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import type { FlashToWebview, FlashView } from '../../report/protocol.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, type NavItem } from '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { emptyState } from '../shared/widgets.js';
import { vscode } from '../shared/webview.js';
import './pages/overview.js';
import './pages/build.js';
import './pages/flash.js';
import './pages/probe.js';
import './pages/debug.js';
import './pages/output.js';

type Tab = 'overview' | 'build' | 'flash' | 'probe' | 'debug' | 'output';

const TABS: readonly Tab[] = ['overview', 'build', 'flash', 'probe', 'debug', 'output'];

const TAB_LABEL: Record<Tab, string> = {
    overview: 'tabOverview', build: 'tabBuild', flash: 'tabFlash', probe: 'tabProbe', debug: 'tabDebug', output: 'tabOutput'
};

const TAB_ICON: Record<Tab, string> = {
    overview: 'codicon-dashboard',
    build: 'codicon-tools',
    flash: 'codicon-zap',
    probe: 'codicon-plug',
    debug: 'codicon-debug',
    output: 'codicon-output'
};

@customElement('ku-flash-app')
export class FlashApp extends KuLitElement {
    @state() private view?: FlashView;
    @state() private loaded = false;
    @state() private initError?: string;
    @state() private tab: Tab;

    private handshake?: ReadyHandshake;

    constructor() {
        super();
        const saved = vscode.getState() as { tab?: Tab } | undefined;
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
        const message = event.data as FlashToWebview | undefined;
        if (message?.type !== 'data' || !message.data) return;
        this.handshake?.cancel();
        this.view = message.data;
        this.loaded = true;
        this.initError = undefined;
    };

    private selectTab(id: string): void {
        const tab = id as Tab;
        if (!TABS.includes(tab) || this.tab === tab) return;
        this.tab = tab;
        vscode.setState({ tab });
    }

    private act(action: string): void {
        this.post({ type: 'action', action, revision: this.view?.revision ?? 0 });
    }

    private renderPage(): TemplateResult | typeof nothing {
        const view = this.view;
        if (!view) return nothing;
        switch (this.tab) {
            case 'build': return html`<ku-flash-build .view=${view}></ku-flash-build>`;
            case 'flash': return html`<ku-flash-flash .view=${view}></ku-flash-flash>`;
            case 'probe': return html`<ku-flash-probe .view=${view}></ku-flash-probe>`;
            case 'debug': return html`<ku-flash-debug .view=${view}></ku-flash-debug>`;
            case 'output': return html`<ku-flash-output .view=${view}></ku-flash-output>`;
            default: return html`<ku-flash-overview .view=${view}></ku-flash-overview>`;
        }
    }

    override render(): TemplateResult {
        const view = this.view;
        const pages: NavItem[] = TABS.map(id => ({
            id, label: panelText(TAB_LABEL[id]), icon: TAB_ICON[id],
            busy: id === 'flash' && !!view?.operation
        }));
        const parts = view ? [view.project?.name, view.project?.target, view.connection.chip ?? view.project?.device].filter(Boolean) : [];
        const blocked = !!view && !view.connection.canProgram;
        const header = pageHeader({
            title: panelText('title'),
            subtitle: parts.join(' · ') || panelText('subtitle'),
            status: view
                ? view.operation
                    ? { label: panelText('running'), tone: 'busy' }
                    : blocked
                        ? { label: panelText('blocked'), tone: 'warn' }
                        : { label: panelText('idle'), tone: 'ok' }
                : undefined,
            actions: html`
                <button type="button" class="ku-button" @click=${() => this.act('refreshArtifacts')}>
                    <span class="codicon codicon-refresh" aria-hidden="true"></span> ${panelText('detect')}
                </button>
                <button type="button" class="ku-button" @click=${() => this.act('configureFlash')}>
                    <span class="codicon codicon-settings-gear" aria-hidden="true"></span> ${panelText('flashSettings')}
                </button>
            `
        });
        const content = view
            ? html`${header}${this.renderPage()}`
            : html`${header}${emptyState(this.initError ?? (this.loaded ? panelText('empty') : panelText('loading')))}`;
        return html`
            <ku-app-shell
                heading=${view?.project ? `${view.project.name} / ${view.project.target}` : panelText('title')}
                .pages=${pages}
                active=${this.tab}
                .content=${content}
                @nav-select=${(event: CustomEvent<{ id: string }>) => this.selectTab(event.detail.id)}
            ></ku-app-shell>
        `;
    }
}
