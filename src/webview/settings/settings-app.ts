import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, pagePanel, type NavItem } from '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { emptyState } from '../shared/widgets.js';
import { SettingsController, tabLabels } from './settings-controller.js';
import { focusField } from './components/field.js';
import { changeHistory, toolsText } from './components/tools.js';
import './components/search.js';
import './pages/overview.js';
import './pages/compiler.js';
import './pages/paths.js';
import './pages/memory.js';
import './pages/output.js';

@customElement('ku-settings-app')
export class SettingsApp extends KuLitElement {
    @state() private initError?: string;
    @state() private revision = 0;
    private readonly controller: SettingsController;
    private handshake?: ReadyHandshake;
    private lastTab?: string;
    @state() private showHistory = false;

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
        if (event.defaultPrevented || event.isComposing) return;
        if (event.key === '/' && !event.altKey && !event.ctrlKey && !event.metaKey &&
            !(event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) {
            event.preventDefault();
            this.querySelector<HTMLInputElement>('#setting-search')?.focus();
        }
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
            event.preventDefault();
            this.controller.save(document.activeElement?.id);
        }
    };

    private onFieldBlur = (event: FocusEvent): void => {
        const field = event.target;
        if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement && field.type === 'text') ||
            !field.name || !this.controller.isModified(field.name)) return;
        // Rendering the save status on mousedown can shift the tabs before
        // their click lands. Navigation can use the regular autosave timer.
        if (event.relatedTarget instanceof Element &&
            event.relatedTarget.closest('.field-revert, #revert-all, [data-browse], #reload, [role="tab"]')) return;
        this.controller.flushAutoSave();
    };

    protected override updated(): void {
        const c = this.controller;
        if (!c.settings) return;
        const key = JSON.stringify([c.draftIdentity(), c.settings.toolchain, c.activeTab]);
        if (this.lastTab !== key) {
            this.lastTab = key;
            requestAnimationFrame(() => {
                const scroll = this.querySelector<HTMLElement>('.settings-scroll');
                if (scroll && this.lastTab === key) scroll.scrollTop = c.scrollFor(c.activeTab);
            });
        }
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
                // Hidden pages retain their DOM and local scroll state. Keep their
                // revision stable so typing only renders the active page.
                const pageRevision = hidden ? 0 : revision;
                switch (tab) {
                    case 'overview': return html`<ku-settings-overview .controller=${c} .revision=${pageRevision} ?hidden=${hidden}></ku-settings-overview>`;
                    case 'paths': return html`<ku-settings-paths .controller=${c} .revision=${pageRevision} ?hidden=${hidden}></ku-settings-paths>`;
                    case 'memory': return html`<ku-settings-memory .controller=${c} .revision=${pageRevision} ?hidden=${hidden}></ku-settings-memory>`;
                    case 'output': return html`<ku-settings-output .controller=${c} .revision=${pageRevision} ?hidden=${hidden}></ku-settings-output>`;
                    default: return html`<ku-settings-compiler .controller=${c} .revision=${pageRevision} ?hidden=${hidden}></ku-settings-compiler>`;
                }
            })}
        `;
    }

    override render(): TemplateResult {
        const c = this.controller;
        if (!c.settings) {
            return html`
                <ku-app-shell inline workbench flush
                    .content=${html`
                    <div class="settings-empty ku-page">
                        ${pageHeader({ title: panelText('targetSettings') })}
                        ${emptyState(this.initError ?? panelText('loading'))}
                    </div>
                `}
                ></ku-app-shell>
            `;
        }
        const tabs = c.visibleTabs();
        const tools = toolsText(c);
        const pages: NavItem[] = tabs.map(id => ({ id, label: c.text[tabLabels[id]] }));
        const isOverview = c.activeTab === 'overview';
        const identity = `${c.settings.project} / ${c.settings.name}`;
        const metadata = isOverview ? identity : [identity, c.settings.device, c.settings.toolchain].filter(Boolean).join(' · ');
        const statusLabel = c.statusLabel || (c.dirtyCount ? c.text.settingsUnsaved : '');
        const statusTone = c.statusTone === 'success' ? 'status-success' : c.statusTone === 'warning' ? 'status-warning' : 'status-info';
        const saveError = !c.pending && c.result?.state === 'error' ? c.result.label : '';
        const content = html`
            <form class="settings-shell" novalidate @focusout=${this.onFieldBlur}
                @submit=${(event: Event) => event.preventDefault()}>
                <div class="settings-scroll" @scroll=${(event: Event) =>
                    c.rememberScroll(c.activeTab, (event.currentTarget as HTMLElement).scrollTop)}>
                    <div class="container ku-page">
                        <header class="page-header ku-panel-header">
                            <div class="ku-title-wrap">
                                <h1 id="target" class="page-title">${c.text.targetSettings}</h1>
                                <p id="metadata" class="page-subtitle">${metadata}</p>
                            </div>
                            <div class="ku-header-actions">
                                ${(['compareTargets', 'previewFileOptions'] as const).map(action => html`
                                    <button type="button" class="icon-button" data-action=${action}
                                        title=${tools[action]} aria-label=${tools[action]}
                                        ?disabled=${!!c.pending || c.projectState !== 'current' || !!c.dirtyCount}
                                        @click=${() => this.post({ action })}>
                                        <span class="codicon codicon-${action === 'compareTargets' ? 'diff' : 'file-code'}"
                                            aria-hidden="true"></span>
                                    </button>`)}
                                <button id="settings-history" type="button" class="icon-button"
                                    title=${tools.history} aria-label=${tools.history} aria-expanded=${String(this.showHistory)}
                                    @click=${() => { this.showHistory = !this.showHistory; }}>
                                    <span class="codicon codicon-history" aria-hidden="true"></span>
                                </button>
                                <span id="settings-status" class="status ${statusTone}" role="status">
                                    ${statusLabel}
                                </span>
                                ${!c.revertAllDisabled ? html`<button id="revert-all" class="icon-button" type="button"
                                    title=${c.text.revertAll} aria-label=${c.text.revertAll} @click=${() => c.revertAll()}>
                                    <span class="codicon codicon-discard" aria-hidden="true"></span>
                                </button>` : nothing}
                            </div>
                        </header>
                        ${this.showHistory ? changeHistory(c) : nothing}
                        ${saveError ? html`<p id="result" class="settings-save-error" role="alert">${saveError}</p>` : nothing}
                        <div class="settings-navigation">
                            <ku-page-tabs navLabel=${c.text.navLabel} .pages=${pages} active=${c.activeTab}
                                @nav-select=${(event: CustomEvent<{ id: keyof typeof tabLabels }>) => c.selectTab(event.detail.id)}
                            ></ku-page-tabs>
                            <ku-settings-search .controller=${c} .revision=${this.revision}></ku-settings-search>
                        </div>
                        <div id="disk-change" ?hidden=${!c.unavailable && !c.diskChangeVisible}>
                            <span id="disk-change-message" role="status">${c.unavailable ? c.text.settingsChanged : c.text.settingsDiskChanged}</span>
                            <button id="reload" class="secondary" type="button" ?disabled=${c.reloadDisabled}
                                @click=${() => c.reload()}>${c.text.reloadSettings}</button>
                        </div>
                        <div ?inert=${c.pending?.action === 'reload'}>${pagePanel(this.renderPage(), c.activeTab)}</div>
                    </div>
                </div>
            </form>
        `;
        return html`
            <ku-app-shell inline workbench flush .content=${content}></ku-app-shell>
        `;
    }
}
