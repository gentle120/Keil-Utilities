/*
 * SPDX-License-Identifier: Apache-2.0
 * Derived from Zephyr IDE (https://github.com/mylonics/zephyr-ide),
 * src/panels/dashboard_view/components/dashboard-app.ts, Apache License 2.0.
 * Modified for Keil Utility: the dashboard layout/nav became a reusable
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

/** App shell: fixed left navigation + scrolling content column. The host app
 *  owns the active page; the shell only renders and reports selection. */
@customElement('ku-app-shell')
export class KuAppShell extends KuLitElement {
    @property() heading = '';
    @property({ attribute: false }) pages: NavItem[] = [];
    @property() active = '';
    @property({ attribute: false }) content?: TemplateResult;
    /** Flush content: no padding/scroll — the child manages its own layout
     *  (used by the settings panel's scroll area + fixed save bar). */
    @property({ type: Boolean }) flush = false;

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
        return html`
            <div class="ku-layout">
                <nav class="ku-sidebar" aria-label=${this.heading}>
                    ${this.heading ? html`<p class="ku-sidebar-heading" title=${this.heading}>${this.heading}</p>` : nothing}
                    <ul class="ku-nav" role="tablist" aria-orientation="vertical">
                        ${this.pages.map(page => html`
                            <li
                                class="ku-nav-item"
                                role="tab"
                                tabindex=${this.active === page.id ? '0' : '-1'}
                                aria-selected=${this.active === page.id ? 'true' : 'false'}
                                data-page-id=${page.id}
                                @click=${() => this.select(page.id)}
                                @keydown=${(event: KeyboardEvent) => this.onKeydown(event, page.id)}
                            >
                                ${page.icon ? html`<span class="codicon ${page.icon}" aria-hidden="true"></span>` : nothing}
                                ${page.label}
                                ${page.busy ? html`<span class="codicon codicon-loading codicon-modifier-spin ku-nav-busy" aria-hidden="true"></span>` : nothing}
                                ${page.count ? html`<span class="ku-nav-count">${page.count}</span>` : nothing}
                            </li>
                        `)}
                    </ul>
                </nav>
                <main class="ku-content${this.flush ? ' ku-content-flush' : ''}" role="tabpanel">${this.content}</main>
            </div>
        `;
    }
}

export type PillTone = 'ok' | 'warn' | 'err' | 'busy' | 'muted' | 'info';

const PILL_CLASS: Record<PillTone, string> = {
    ok: 'status-success',
    warn: 'status-warning',
    err: 'status-error',
    busy: 'status-info',
    info: 'status-info',
    muted: 'status-info'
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
