import { html, nothing, type TemplateResult } from 'lit';
import { diagnosticHint, type ReportData, type ReportEntry } from '../../report/protocol.js';
import { panelText } from '../shared/panel-text.js';

export function suggestion(entry: ReportEntry) {
    const key = diagnosticHint(entry);
    return key ? html`<span class="ku-diag-hint">${panelText(key)}</span>` : nothing;
}

export function diagnosticContext(data: ReportData, incomplete: boolean): TemplateResult | typeof nothing {
    const hasLog = !!data.log?.text;
    if (!incomplete && !(hasLog && data.toolMessages?.length)) return nothing;
    return html`
        <div class="ku-diagnostic-context">
            ${incomplete ? html`<span class="ku-muted">${panelText(hasLog ? 'diagnostics-partial' : 'diagnostics-partial-no-log')}</span>` : nothing}
            ${hasLog ? html`<button type="button" class="ku-button"
                @click=${(event: Event) => event.currentTarget?.dispatchEvent(new CustomEvent('report-tab', {
                    detail: 'log', bubbles: true, composed: true
                }))}>${panelText('view-log')}</button>` : nothing}
        </div>
    `;
}
