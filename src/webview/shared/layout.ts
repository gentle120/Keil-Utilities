/*
 * SPDX-License-Identifier: Apache-2.0
 * Derived from Zephyr IDE (https://github.com/mylonics/zephyr-ide),
 * src/panels/dashboard_view/components/dashboard-app.ts, Apache License 2.0.
 * Modified for Keil Utilities: the dashboard layout/nav became a reusable
 * ku-app-shell element; pages are passed as a lit TemplateResult property and
 * selection is reported through a `nav-select` event instead of local state.
 * Full license text: LICENSES/Zephyr-IDE-Apache-2.0.txt.
 */
import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from './ku-lit-element.js';

export interface NavItem {
    id: string;
    label: string;
    icon?: string;
    busy?: boolean;
    /** Trailing count badge, e.g. ready/total per environment group. */
    count?: string;
}

/** App shell: top navigation above scrolling content. */
@customElement('ku-app-shell')
export class KuAppShell extends KuLitElement {
    @property() heading = '';
    /** Accessible name for the page tab list (not the project name). */
    @property() navLabel = '';
    @property({ attribute: false }) pages: NavItem[] = [];
    @property() active = '';
    @property({ type: Boolean }) workbench = false;
    @property({ attribute: false }) content?: TemplateResult;
    /** Flush content: no padding/scroll — the child manages its own layout
     *  (used by the settings panel's scroll area + fixed save bar). */
    @property({ type: Boolean }) flush = false;
    /** Render only the content column. The page supplies its own header and
     *  inline tabs (Zephyr dashboard style) instead of the global topbar. */
    @property({ type: Boolean }) inline = false;

    private select(id: string): void {
        this.dispatchEvent(new CustomEvent('nav-select', { detail: { id } }));
    }

    private onKeydown(event: KeyboardEvent, id: string): void {
        const index = this.pages.findIndex(page => page.id === id);
        const move = (next: number): void => {
            const target = this.pages[(next + this.pages.length) % this.pages.length];
            this.select(target.id);
            this.querySelector<HTMLElement>(`[data-page-id="${target.id}"]`)?.focus();
        };
        switch (event.key) {
            case 'Enter':
            case ' ':
                event.preventDefault();
                this.select(id);
                return;
            case 'ArrowDown':
            case 'ArrowRight':
                event.preventDefault();
                move(index + 1);
                return;
            case 'ArrowUp':
            case 'ArrowLeft':
                event.preventDefault();
                move(index - 1);
                return;
            case 'Home':
                event.preventDefault();
                move(0);
                return;
            case 'End':
                event.preventDefault();
                move(this.pages.length - 1);
                return;
            default:
                return;
        }
    }

    override render(): TemplateResult {
        const activeId = this.pages.some(page => page.id === this.active)
            ? this.active
            : this.pages[0]?.id ?? '';
        if (this.inline) {
            return html`
                <div class="ku-layout${this.workbench ? ' ku-workbench' : ''} ku-inline-shell">
                    <main class="ku-content${this.flush ? ' ku-content-flush' : ''}">${this.content}</main>
                </div>
            `;
        }
        return html`
            <div class="ku-layout${this.workbench ? ' ku-workbench' : ''}">
                <header class="ku-topbar">
                    <div class="ku-topbar-brand">
                        ${this.heading ? html`<p class="ku-topbar-heading" title=${this.heading}>${this.heading}</p>` : nothing}
                    </div>
                    <nav class="ku-topnav" aria-label=${this.navLabel || this.heading || 'Pages'}>
                        <ul class="ku-nav" role="tablist" aria-orientation="horizontal">
                            ${this.pages.map(page => html`
                                <li
                                    class="ku-nav-item"
                                    role="tab"
                                    id="ku-tab-${page.id}"
                                    tabindex=${activeId === page.id ? '0' : '-1'}
                                    aria-selected=${activeId === page.id ? 'true' : 'false'}
                                    aria-controls="ku-panel-active"
                                    data-page-id=${page.id}
                                    @click=${() => this.select(page.id)}
                                    @keydown=${(event: KeyboardEvent) => this.onKeydown(event, page.id)}
                                >
                                    ${page.icon ? html`<span class="codicon ${page.icon}" aria-hidden="true"></span>` : nothing}
                                    <span class="ku-nav-label">${page.label}</span>
                                    ${page.busy ? html`<span class="codicon codicon-loading codicon-modifier-spin ku-nav-busy" aria-hidden="true"></span>` : nothing}
                                    ${page.count ? html`<span class="ku-nav-count">${page.count}</span>` : nothing}
                                </li>
                            `)}
                        </ul>
                    </nav>
                </header>
                <main class="ku-content${this.flush ? ' ku-content-flush' : ''}" role="tabpanel"
                    id="ku-panel-active"
                    aria-labelledby=${activeId ? `ku-tab-${activeId}` : nothing}
                    tabindex="0">${this.content}</main>
            </div>
        `;
    }
}

/** Inline page tabs: text-only tabs rendered under the page header. */
@customElement('ku-page-tabs')
export class KuPageTabs extends KuLitElement {
    @property({ attribute: false }) pages: NavItem[] = [];
    @property() active = '';
    @property() navLabel = '';

    private select(id: string): void {
        this.dispatchEvent(new CustomEvent('nav-select', { detail: { id } }));
    }

    private onKeydown(event: KeyboardEvent, id: string): void {
        const index = this.pages.findIndex(page => page.id === id);
        const move = (next: number): void => {
            const target = this.pages[(next + this.pages.length) % this.pages.length];
            this.select(target.id);
            this.querySelector<HTMLElement>(`[data-page-id="${target.id}"]`)?.focus();
        };
        switch (event.key) {
            case 'Enter':
            case ' ':
                event.preventDefault();
                this.select(id);
                return;
            case 'ArrowDown':
            case 'ArrowRight':
                event.preventDefault();
                move(index + 1);
                return;
            case 'ArrowUp':
            case 'ArrowLeft':
                event.preventDefault();
                move(index - 1);
                return;
            case 'Home':
                event.preventDefault();
                move(0);
                return;
            case 'End':
                event.preventDefault();
                move(this.pages.length - 1);
                return;
            default:
                return;
        }
    }

    override render(): TemplateResult {
        const activeId = this.pages.some(page => page.id === this.active)
            ? this.active
            : this.pages[0]?.id ?? '';
        return html`
            <nav class="ku-page-tabs-nav" aria-label=${this.navLabel || 'Pages'}>
                <ul class="ku-page-tabs" role="tablist" aria-orientation="horizontal">
                    ${this.pages.map(page => html`
                        <li
                            class="ku-nav-item ku-page-tab"
                            role="tab"
                            id="ku-tab-${page.id}"
                            tabindex=${activeId === page.id ? '0' : '-1'}
                            aria-selected=${activeId === page.id ? 'true' : 'false'}
                            aria-controls="ku-panel-active"
                            data-page-id=${page.id}
                            @click=${() => this.select(page.id)}
                            @keydown=${(event: KeyboardEvent) => this.onKeydown(event, page.id)}
                        >
                            <span class="ku-nav-label">${page.label}</span>
                            ${page.busy ? html`<span class="codicon codicon-loading codicon-modifier-spin ku-nav-busy" aria-hidden="true"></span>` : nothing}
                            ${page.count ? html`<span class="ku-nav-count">${page.count}</span>` : nothing}
                        </li>
                    `)}
                </ul>
            </nav>
        `;
    }
}

/** The active page surface used with `<ku-page-tabs>`. */
export function pagePanel(content: TemplateResult | typeof nothing, active: string): TemplateResult {
    return html`
        <div class="ku-page-panel" role="tabpanel" id="ku-panel-active"
            aria-labelledby=${active ? `ku-tab-${active}` : nothing} tabindex="0">${content}</div>
    `;
}

export type PillTone = 'ok' | 'warn' | 'err' | 'busy' | 'muted' | 'info';

const PILL_CLASS: Record<PillTone, string> = {
    ok: 'status-success',
    warn: 'status-warning',
    err: 'status-error',
    busy: 'status-info',
    info: 'status-info',
    muted: 'status-muted'
};

/** Header status pill with a leading dot (styles in components.css). */
export function statusPill(label: string, tone: PillTone): TemplateResult {
    return html`<span class="status ${PILL_CLASS[tone]}" role="status">${label}</span>`;
}

/** Content-column header: title + subtitle on the left, status pill and
 *  action buttons on the right. */
export function pageHeader(options: {
    title: string;
    subtitle?: string;
    status?: { label: string; tone: PillTone };
    actions?: TemplateResult;
}): TemplateResult {
    return html`
        <header class="page-header ku-panel-header">
            <div class="ku-title-wrap">
                <h1 class="page-title">${options.title}</h1>
                ${options.subtitle ? html`<p class="page-subtitle">${options.subtitle}</p>` : nothing}
            </div>
            <div class="ku-header-actions">
                ${options.status ? statusPill(options.status.label, options.status.tone) : nothing}
                ${options.actions ?? nothing}
            </div>
        </header>
    `;
}
