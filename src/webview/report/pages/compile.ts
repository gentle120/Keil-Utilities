import { html, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { DisplayedReport } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { card, emptyState, phaseStrip, statTile, table } from '../../shared/widgets.js';
import { format } from '../../shared/webview.js';

@customElement('ku-report-compile')
export class CompilePage extends KuLitElement {
    @property({ attribute: false }) data!: DisplayedReport;

    override render(): TemplateResult {
        const data = this.data;
        const failed = data.units.filter(unit => unit.status === 'failed').length;
        const warned = data.units.filter(unit => unit.status === 'warning').length;
        const rows = data.units.map(unit => {
            const tone = unit.status === 'failed' ? 'err' : unit.status === 'warning' ? 'warn' : 'ok';
            const icon = unit.status === 'ok' ? 'codicon-check' : unit.status === 'warning' ? 'codicon-warning' : 'codicon-error';
            const severity = unit.status === 'failed' ? 'error' : 'warning';
            const index = unit.diagnostics.find(id => data.diagnostics[id]?.severity === severity) ?? unit.diagnostics[0];
            const first = data.diagnostics[index];
            const path = first?.file ?? unit.file;
            const file = path
                ? html`<button type="button" class="ku-link" title=${unit.displayFile}
                    @click=${() => this.postCommand('open', {
                        reportId: data.reportId, path, ...(first ? { line: first.line, column: first.column } : {})
                    })}
                >${unit.displayFile}</button>`
                : html`<span title=${unit.name}>${unit.displayFile}</span>`;
            return [
                html`<span class="ku-badge ku-badge-${tone}" role="img" aria-label=${unit.status}><span class="codicon ${icon}" aria-hidden="true"></span></span>`,
                file,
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
                    ? card(panelText('units-title'), table([panelText('status'), panelText('file'), panelText('kind'), panelText('errors'), panelText('warnings')], rows, 'ku-units'))
                    : card(panelText('units-title'), emptyState(panelText('units-empty')))}
            </div>
        `;
    }
}
