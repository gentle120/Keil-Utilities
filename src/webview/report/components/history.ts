import { html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { reportComparable, reportGrowth, type ReportHistoryRow } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { table } from '../../shared/widgets.js';

@customElement('ku-report-history')
export class ReportHistory extends KuLitElement {
    @property({ attribute: false }) rows!: ReportHistoryRow[];
    @state() private selected?: number;
    @state() private baseline?: number;

    private picker(label: string, rows: ReportHistoryRow[], selected: ReportHistoryRow, change: (value: number) => void) {
        return html`<label>${panelText(label)}
            <select @change=${(event: Event) => change(Number((event.target as HTMLSelectElement).value))}>
                ${rows.map(row => html`<option value=${row.started} .selected=${row === selected}>${row.description}</option>`)}
            </select>
        </label>`;
    }

    private trends() {
        const rows = this.rows.filter(row => Object.keys(row.metrics).length).slice(0, 10).reverse();
        if (rows.length < 2) return nothing;
        const keys = new Set(rows.flatMap(row => Object.keys(row.metrics)));
        const columns = [...keys, 'elapsed'].map(key => {
            const values = rows.map(row => key === 'elapsed' ? row.elapsedMs : row.metrics[key]);
            const measured = values.filter((n): n is number => n !== undefined);
            if (measured.length < 2) return nothing;
            const label = key === 'elapsed' ? panelText('elapsed') : key;
            const unit = key === 'elapsed' ? 'ms' : 'B';
            const max = Math.max(1, ...measured);
            return html`<div class="ku-trend">
                <span>${label}</span>
                <div class="ku-trend-plot">
                    ${rows.map((row, index) => {
                        const value = values[index];
                        const title = `${row.description} · ${label} ${value === undefined ? '—' : `${value} ${unit}`}`;
                        return html`<button type="button" aria-label=${title} title=${title}
                            @click=${() => this.choose(row.started)}>
                            ${value === undefined ? nothing : html`<span style="height:${100 * value / max}%"></span>`}
                        </button>`;
                    })}
                </div>
                <span>${measured[0]} → ${measured.at(-1)} ${unit}</span>
            </div>`;
        });
        return columns.every(column => column === nothing) ? nothing : html`
            <h3>${panelText('history-trends')}</h3>${columns}`;
    }

    private choose(started: number) {
        this.selected = started;
        this.baseline = undefined;
    }

    private comparison(before: ReportHistoryRow, after: ReportHistoryRow) {
        const headings = [panelText('history-baseline'), panelText('history-selected'), panelText('delta')];
        const cells = (label: string, a: number, b: number, unit = 'B') => [
            label, `${a} ${unit}`, `${b} ${unit}`, `${b > a ? '+' : ''}${b - a} ${unit}`
        ];
        const rows = Object.keys(before.metrics).filter(key => after.metrics[key] !== undefined)
            .map(key => cells(key, before.metrics[key], after.metrics[key]));
        if (before.elapsedMs !== undefined && after.elapsedMs !== undefined) {
            rows.push(cells(panelText('elapsed'), before.elapsedMs, after.elapsedMs, 'ms'));
        }
        const growth = reportGrowth(before, after);
        return html`
            ${table([panelText('history-metric'), ...headings], rows)}
            <h3>${panelText('history-growth')}</h3>
            <p class="ku-muted">${panelText('history-limit')}</p>
            ${(['modules', 'functions'] as const).map(key => {
                const title = panelText(key === 'modules' ? 'table-module' : 'history-functions');
                const increases = growth[key];
                return increases?.length ? table([title, ...headings], increases.map(row => cells(row.name, row.before, row.after)))
                    : html`<p class="ku-muted">${title} · ${panelText(increases ? 'history-no-growth' : 'history-no-data')}</p>`;
            })}`;
    }

    override render() {
        const after = this.rows.find(row => row.started === this.selected) ?? this.rows[0];
        const baselines = this.rows.filter(row => reportComparable(row, after));
        const before = baselines.find(row => row.started === this.baseline) ?? baselines[0];
        return html`<section class="ku-workbench-section ku-history">
            <h2 class="ku-workbench-section-title">${panelText('history-title')}</h2>
            <div class="ku-history-choices">
                ${this.picker('history-selected', this.rows, after, started => this.choose(started))}
                ${before ? this.picker('history-baseline', baselines, before, value => { this.baseline = value; }) : nothing}
            </div>
            <p>${after.detail}</p>
            ${before ? this.comparison(before, after) : html`<p class="ku-muted">${panelText('history-unavailable')}</p>`}
            ${this.trends()}
        </section>`;
    }
}
