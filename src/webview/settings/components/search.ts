import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { tabLabels, type SettingMatch, type SettingsController } from '../settings-controller.js';

@customElement('ku-settings-search')
export class SettingsSearch extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    @property({ type: Number }) revision = 0;
    @state() private query = '';
    @state() private cursor = 0;

    private reset(): void {
        this.query = '';
        this.cursor = 0;
    }

    private choose(match: SettingMatch): void {
        this.reset();
        this.controller.revealField(match.id);
    }

    private navigate(event: KeyboardEvent, matches: SettingMatch[], index: number): void {
        if (event.isComposing || !this.query) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            this.reset();
        } else if (event.key === 'Enter') {
            event.preventDefault();
            if (matches[index]) this.choose(matches[index]);
        } else if (matches.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            event.preventDefault();
            this.cursor = (index + (event.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length;
            void this.updateComplete.then(() => {
                this.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
            });
        }
    }

    override render(): TemplateResult {
        const c = this.controller;
        const matches = c.findSettings(this.query);
        const index = Math.min(this.cursor, matches.length - 1);
        const open = !!this.query.trim();
        return html`
            <div class="setting-finder">
                <span class="codicon codicon-search" aria-hidden="true"></span>
                <input type="search" class="ku-search" id="setting-search" role="combobox" aria-autocomplete="list"
                    aria-label=${c.text.settingsSearch} placeholder=${c.text.settingsSearch}
                    aria-expanded=${String(open)} aria-controls="setting-results" autocomplete="off" spellcheck="false"
                    aria-activedescendant=${matches.length ? `match-${index}` : nothing}
                    .value=${this.query} @blur=${() => this.reset()}
                    @input=${(e: Event) => {
                        this.query = (e.target as HTMLInputElement).value;
                        this.cursor = 0;
                        const list = this.querySelector('#setting-results');
                        if (list) list.scrollTop = 0;
                    }}
                    @keydown=${(event: KeyboardEvent) => this.navigate(event, matches, index)}>
                ${!this.query ? html`<kbd aria-hidden="true">/</kbd>` : nothing}
            </div>
            <div id="setting-results" role="listbox" aria-label=${c.text.settingsResults} ?hidden=${!open}
                @mousedown=${(event: MouseEvent) => event.preventDefault()}>
                ${matches.length ? matches.map((match, i) => html`
                    <div role="option" aria-selected=${String(i === index)} id="match-${i}"
                        @click=${() => this.choose(match)}>
                        <span class="match-label">${match.label}</span>
                        <span class="match-tab">${c.text[tabLabels[match.tab]]}</span>
                        ${match.value ? html`<span class="match-value">${match.value}</span>` : nothing}
                    </div>
                `) : html`<div class="no-settings" role="option" aria-disabled="true">${c.text.settingsNoResults}</div>`}
            </div>
        `;
    }
}
