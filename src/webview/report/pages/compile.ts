import { html, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { ReportData } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { card, emptyState, phaseStrip, statTile, table } from '../../shared/widgets.js';
import { format } from '../../shared/webview.js';

@customElement('ku-report-compile')
export class CompilePage extends KuLitElement {
    @property({ attribute: false }) data!: ReportData;

    override render(): TemplateResult {
        const data = this.data;
        const failed = data.units.filter(unit => unit.status === 'failed').length;
        const warned = data.units.filter(unit => unit.status === 'warning').length;
        const rows = data.units.map(unit => {
            const tone = unit.status === 'failed' ? 'err' : unit.status === 'warning' ? 'warn' : 'ok';
            const icon = unit.status === 'ok' ? 'codicon-check' : unit.status === 'warning' ? 'codicon-warning' : 'codicon-error';
            const first = unit.diagnostics.length ? data.diagnostics[unit.diagnostics[0]] : undefined;
            return [
                html`<span class="ku-badge ku-badge-${tone}" role="img" aria-label=${unit.status}><span class="codicon ${icon}" aria-hidden="true"></span></span>`,
                html`<button type="button" class="ku-link" title=${unit.name}
                    @click=${() => this.postCommand('open', { path: first?.file ?? unit.name, ...(first ? { line: first.line, column: first.column } : {}) })}
                >${unit.displayFile}</button>`,
                unit.kind,
                String(unit.errors),
                String(unit.warnings)
            ];
        });
        return html`
            <div class="ku-page ku-compile">
                ${card(panelText('compile'), html`
                    <div class="ku-stat-row">
                        ${statTile(String(data.units.length), panelText('units-title'))}
                        ${statTile(String(failed), panelText('failed'), failed ? 'err' : 'ok')}
                        ${statTile(String(warned), panelText('warnings'), warned ? 'warn' : 'ok')}
                        ${statTile(format.duration(data.build.elapsedMs), panelText('elapsed'))}
                    </div>
                    ${phaseStrip(data.phases)}
                `)}
                ${data.units.length
                    ? card(panelText('units-title'), table(['', panelText('file'), panelText('kind'), panelText('errors'), panelText('warnings')], rows, 'ku-units'))
                    : card(panelText('units-title'), emptyState(panelText('units-empty')))}
            </div>
        `;
    }
}
