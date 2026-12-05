import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import type { NavItem } from '../shared/layout.js';
import '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { emptyState } from '../shared/widgets.js';
import { SettingsController, type SettingsTab } from './settings-controller.js';
import { focusField } from './components/field.js';
import './pages/overview.js';
import './pages/compiler.js';
import './pages/paths.js';
import './pages/memory.js';
import './pages/output.js';

const TAB_LABEL: Record<SettingsTab, string> = {
    overview: 'overview', compiler: 'compilerOptions', paths: 'pathSettings', memory: 'memorySettings', output: 'outputOptions'
};

const TAB_ICON: Record<SettingsTab, string> = {
    overview: 'codicon-dashboard', compiler: 'codicon-file-code', paths: 'codicon-folder', memory: 'codicon-circuit-board', output: 'codicon-package'
};

@customElement('ku-settings-app')
export class SettingsApp extends KuLitElement {
    @state() private initError?: string;
    @state() private revision = 0;
    private readonly controller: SettingsController;
    private handshake?: ReadyHandshake;

    constructor() {
        super();
        this.controller = new SettingsController({
            post: message => this.post(message),
            onChange: () => { this.revision++; this.requestUpdate(); }
        });
    }

    override connectedCallback(): void {
        super.connectedCallback();
        window.addEventListener('message', this.onMessage);
        document.addEventListener('keydown', this.onKeydown);
        this.handshake = readyHandshake({
            post: message => this.post(message),
            readyMessage: { action: 'ready' },
            onTimeout: () => { this.initError = panelText('init-timeout'); }
        });
    }

    override disconnectedCallback(): void {
        super.disconnectedCallback();
        window.removeEventListener('message', this.onMessage);
        document.removeEventListener('keydown', this.onKeydown);
        this.handshake?.cancel();
        this.controller.dispose();
    }

    private onMessage = (event: MessageEvent): void => {
        const data = event.data as Record<string, unknown> | undefined;
        if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
        if (data.type === 'settings') this.handshake?.cancel();
        this.controller.handleMessage(data);
    };

    private onKeydown = (event: KeyboardEvent): void => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
            event.preventDefault();
            this.controller.save(document.activeElement?.id);
        }
    };

    protected override updated(): void {
        const focus = this.controller.focusRequest;
        if (!focus) return;
        this.controller.focusRequest = undefined;
        if (focus.field) {
            focusField(focus.field);
        } else if (focus.focusTab) {
            requestAnimationFrame(() => {
                this.querySelector<HTMLElement>(`.ku-nav-item[data-page-id="${focus.section}"]`)?.focus();
            });
        }
    }

    private renderPage(): TemplateResult {
        const c = this.controller;
        const revision = this.revision;
        // All visible pages stay mounted (hidden when inactive) so field state,
        // scroll position and cross-tab queries survive tab switches.
        return html`
            ${c.visibleTabs().map(tab => {
                const hidden = c.activeTab !== tab;
                switch (tab) {
                    case 'overview': return html`<ku-settings-overview .controller=${c} .revision=${revision} ?hidden=${hidden}></ku-settings-overview>`;
                    case 'paths': return html`<ku-settings-paths .controller=${c} .revision=${revision} ?hidden=${hidden}></ku-settings-paths>`;
                    case 'memory': return html`<ku-settings-memory .controller=${c} .revision=${revision} ?hidden=${hidden}></ku-settings-memory>`;
                    case 'output': return html`<ku-settings-output .controller=${c} .revision=${revision} ?hidden=${hidden}></ku-settings-output>`;
                    default: return html`<ku-settings-compiler .controller=${c} .revision=${revision} ?hidden=${hidden}></ku-settings-compiler>`;
                }
            })}
        `;
    }

    private renderFooter(): TemplateResult {
        const c = this.controller;
        const count = c.dirtyCount;
        return html`
            <footer>
                <div class="save-controls">
                    <button id="save" type="button" title="Ctrl+S" aria-keyshortcuts="Control+S"
                        ?disabled=${c.saveDisabled} @click=${() => c.save(document.activeElement?.id)}>
                        <span class="codicon codicon-save" aria-hidden="true"></span>
                        <span>${c.text.saveOptions}</span>
                        <kbd aria-hidden="true">Ctrl+S</kbd>
                    </button>
                    <button id="revert-all" class="icon-button" type="button"
                        title=${c.text.revertAll} aria-label=${c.text.revertAll} ?disabled=${c.revertAllDisabled}
                        @click=${() => c.revertAll()}>
                        <span class="codicon codicon-discard" aria-hidden="true"></span>
                    </button>
                    <span id="dirty" aria-live="polite" ?hidden=${!count}>${count ? html`<span class="codicon codicon-check" aria-hidden="true"></span> ${c.text.unsavedCount?.replace('{0}', String(count))}` : ''}</span>
                    <span id="result" role="status" data-state=${c.result?.state ?? nothing}>${c.pending ? c.statusLabel : c.result?.label ?? ''}</span>
                </div>
            </footer>
        `;
    }

    override render(): TemplateResult {
        const c = this.controller;
        if (!c.settings) {
            return html`
                <ku-app-shell heading=${panelText('targetSettings')} navLabel=${panelText('navLabel')}
                    .pages=${[]} active=""
                    .content=${html`<div class="ku-page">${emptyState(this.initError ?? panelText('loading'))}</div>`}
                ></ku-app-shell>
            `;
        }
        const tabs = c.visibleTabs();
        const pages: NavItem[] = tabs.map(id => ({ id, label: c.text[TAB_LABEL[id]], icon: TAB_ICON[id] }));
        const isOverview = c.activeTab === 'overview';
        const identity = `${c.settings.project} / ${c.settings.name}`;
        const metadata = isOverview ? identity : [identity, c.settings.device, c.settings.toolchain].filter(Boolean).join(' · ');
        const statusTone = c.statusTone === 'success' ? 'status-success' : c.statusTone === 'warning' ? 'status-warning' : 'status-info';
        const content = html`
            <form class="settings-shell" novalidate ?inert=${!!c.pending}
                @submit=${(event: Event) => { event.preventDefault(); c.save(document.activeElement?.id); }}>
                <div class="settings-scroll">
                    <div class="container ku-page">
                        <header class="page-header ku-panel-header">
                            <div class="ku-title-wrap">
                                <h1 id="target" class="page-title">${c.text.targetSettings}</h1>
                                <p id="metadata" class="page-subtitle">${metadata}</p>
                            </div>
                            <div class="ku-header-actions">
                                ${!isOverview && c.statusLabel ? html`<span id="settings-status" class="status ${statusTone}" role="status">${c.statusLabel}</span>` : nothing}
                            </div>
                        </header>
                        <div id="disk-change" ?hidden=${!c.unavailable && !c.diskChangeVisible}>
                            <span id="disk-change-message" role="status">${c.unavailable ? c.text.settingsChanged : c.text.settingsDiskChanged}</span>
                            <button id="reload" class="secondary" type="button" ?disabled=${c.reloadDisabled}
                                @click=${() => c.reload()}>${c.text.reloadSettings}</button>
                        </div>
                        ${this.renderPage()}
                    </div>
                </div>
                ${this.renderFooter()}
            </form>
        `;
        return html`
            <ku-app-shell
                heading=${c.text.targetSettings}
                navLabel=${c.text.navLabel}
                .pages=${pages}
                active=${c.activeTab}
                workbench
                flush
                .content=${content}
                @nav-select=${(event: CustomEvent<{ id: string }>) => c.selectTab(event.detail.id as SettingsTab)}
            ></ku-app-shell>
        `;
    }
}
