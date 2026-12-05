import { html, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { DisplayedReport } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, card, emptyState, table } from '../../shared/widgets.js';

type Filter = 'all' | 'error' | 'warning' | 'information';

@customElement('ku-report-diagnostics')
export class DiagnosticsPage extends KuLitElement {
    @property({ attribute: false }) data!: DisplayedReport;
    @state() private filter: Filter = 'all';

    protected override willUpdate(changed: PropertyValues<this>): void {
        if (changed.has('data') && this.filter === 'information' &&
            !this.data.diagnostics.some(entry => entry.severity === 'information')) {
            this.filter = 'all';
        }
    }

    override render(): TemplateResult {
        const data = this.data;
        const counts = {
            error: data.diagnostics.filter(entry => entry.severity === 'error').length,
            warning: data.diagnostics.filter(entry => entry.severity === 'warning').length,
            information: data.diagnostics.filter(entry => entry.severity === 'information').length
        };
        const options: [Filter, string][] = [
            ['all', `${panelText('diagnostics-filter')} ${data.diagnostics.length}`],
            ['error', `${panelText('errors')} ${counts.error}`],
            ['warning', `${panelText('warnings')} ${counts.warning}`]
        ];
        if (counts.information) options.push(['information', `${panelText('info')} ${counts.information}`]);
        const rows = data.diagnostics.filter(entry => this.filter === 'all' || entry.severity === this.filter);
        return html`
            <div class="ku-page ku-diagnostics">
                ${card(panelText('diagnostics'), html`
                    <div class="ku-chip-row ku-filter-chips">
                        ${options.map(([value, label]) => html`
                            <button type="button"
                                class="ku-chip ku-chip-button${this.filter === value ? ' ku-chip-active' : ''}"
                                aria-pressed=${String(this.filter === value)}
                                @click=${() => { this.filter = value; }}
                            >${label}</button>
                        `)}
                    </div>
                    <div class="ku-diagnostics-body">
                        ${rows.length
                            ? table(['', panelText('file'), panelText('message')], rows.map(entry => this.row(entry)))
                            : emptyState(panelText('diagnostics-empty'))}
                    </div>
                `)}
            </div>
        `;
    }

    private row(entry: DisplayedReport['diagnostics'][number]): unknown[] {
        const tone = entry.severity === 'error' ? 'err' : entry.severity === 'warning' ? 'warn' : 'muted';
        const label = entry.severity === 'error' ? panelText('errors') : entry.severity === 'warning' ? panelText('warnings') : panelText('info');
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
            </div>`
        ];
    }
}
