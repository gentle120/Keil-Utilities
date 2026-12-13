import { html, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { reportEntrySummary, type DisplayedReport, type ReportEntry } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, card, emptyState, table } from '../../shared/widgets.js';
import { diagnosticContext, suggestion } from '../diagnostic-display.js';
import { remember, viewState } from '../view-state.js';

type Filter = 'all' | 'error' | 'warning' | 'information';

const normalize = (value: string) => value.toLowerCase().replaceAll('\\', '/');

@customElement('ku-report-diagnostics')
export class DiagnosticsPage extends KuLitElement {
    @property({ attribute: false }) data!: DisplayedReport;
    @state() private filter: Filter = viewState().filter ?? 'all';
    @state() private query = viewState().diagnosticQuery ?? '';
    private summary!: ReturnType<typeof reportEntrySummary>;
    private searchText: string[] = [];

    constructor() {
        super();
        this.addEventListener('reset-filter', () => { this.filter = 'all'; this.query = ''; });
    }

    override connectedCallback(): void {
        super.connectedCallback();
        document.addEventListener('keydown', this.focusSearch);
    }

    override disconnectedCallback(): void {
        document.removeEventListener('keydown', this.focusSearch);
        super.disconnectedCallback();
    }

    private focusSearch = (event: KeyboardEvent): void => {
        if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
            (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) return;
        const field = this.querySelector<HTMLInputElement>('.ku-search');
        if (!field) return;
        event.preventDefault();
        field.focus();
        field.select();
    };

    private search(value: string): void {
        this.query = value;
        remember({ diagnosticQuery: value });
    }

    private searchKey(event: KeyboardEvent): void {
        if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
        if (event.key === 'Escape' && this.query) {
            event.preventDefault();
            this.search('');
        } else if (event.key === 'Enter') {
            event.preventDefault();
            this.querySelector<HTMLButtonElement>('.ku-diagnostics-body .ku-link')?.click();
        }
    }

    protected override willUpdate(changed: PropertyValues<this>): void {
        if (!changed.has('data')) return;
        this.summary = reportEntrySummary(this.data);
        this.searchText = this.summary.entries.map(entry => normalize('file' in entry
            ? `${entry.file} ${entry.displayFile}:${entry.line}:${entry.column} ${entry.code ?? ''} ${entry.message}`
            : entry.message));
        if (this.filter === 'information' && !this.summary.counts.information) {
            this.filter = 'all';
            remember({ filter: 'all' });
        }
    }

    override render(): TemplateResult {
        const data = this.data;
        const { entries, counts, incomplete } = this.summary;
        const options: [Filter, string][] = [
            ['all', `${panelText('diagnostics-filter')} ${entries.length}`],
            ['error', `${panelText('errors')} ${counts.error}`],
            ['warning', `${panelText('warnings')} ${counts.warning}`]
        ];
        if (counts.information) options.push(['information', `${panelText('info')} ${counts.information}`]);
        const terms = normalize(this.query).trim().split(/\s+/).filter(Boolean);
        const rows = entries.filter((entry, i) => (this.filter === 'all' || entry.severity === this.filter) &&
            terms.every(term => this.searchText[i].includes(term)));
        return html`
            <div class="ku-page ku-diagnostics">
                ${card(panelText('diagnostics'), html`
                    <div class="ku-diagnostic-toolbar">
                        <div class="ku-chip-row ku-filter-chips">
                            ${options.map(([value, label]) => html`
                                <button type="button"
                                    class="ku-chip ku-chip-button${this.filter === value ? ' ku-chip-active' : ''}"
                                    aria-pressed=${String(this.filter === value)}
                                    @click=${() => { this.filter = value; remember({ filter: value }); }}
                                >${label}</button>
                            `)}
                        </div>
                        ${entries.length ? html`
                            <div class="ku-diagnostic-search">
                                <span class="codicon codicon-search" aria-hidden="true"></span>
                                <input type="search" class="ku-search" aria-label=${panelText('diagnostics-search')}
                                    aria-keyshortcuts="/" placeholder=${`${panelText('diagnostics-search')}  (/)`}
                                    title=${panelText('diagnostics-search-help')} .value=${this.query}
                                    @input=${(event: Event) => this.search((event.target as HTMLInputElement).value)}
                                    @keydown=${this.searchKey}>
                                <span class="ku-muted" role="status">${terms.length ? panelText('diagnostics-matches', rows.length) : ''}</span>
                            </div>` : nothing}
                    </div>
                    <div class="ku-diagnostics-body">
                        ${diagnosticContext(data, incomplete)}
                        ${rows.length
                            ? table(['', panelText('file'), panelText('message')], rows.map(entry => this.row(entry)))
                            : entries.length ? emptyState(panelText('diagnostics-no-match'))
                            : incomplete ? nothing : emptyState(panelText('diagnostics-empty'))}
                    </div>
                `)}
            </div>
        `;
    }

    private row(entry: ReportEntry): unknown[] {
        const tone = entry.severity === 'error' ? 'err' : entry.severity === 'warning' ? 'warn' : 'muted';
        const label = entry.severity === 'error' ? panelText('errors') : entry.severity === 'warning' ? panelText('warnings') : panelText('info');
        if (!('file' in entry)) return [
            badge(label, tone),
            panelText('tool-message'),
            html`<span class="ku-tool-message">${entry.message}</span>${suggestion(entry)}`
        ];
        return [
            badge(label, tone),
            html`<button type="button" class="ku-link" title=${entry.file}
                @click=${() => this.postCommand('open', {
                    reportId: this.data.reportId, path: entry.file, line: entry.line, column: entry.column
                })}
            >${entry.displayFile}:${entry.line}:${entry.column}</button>`,
            html`<div class="ku-diag-cell">
                <span class="ku-diag-message">${entry.message}</span>
                ${entry.code ? html`<code class="ku-code">${entry.code}</code>` : ''}
            </div>${suggestion(entry)}`
        ];
    }
}
