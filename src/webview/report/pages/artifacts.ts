import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { ArtifactRow, DisplayedReport } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, card, emptyState, table } from '../../shared/widgets.js';
import { format } from '../../shared/webview.js';

@customElement('ku-report-artifacts')
export class ArtifactsPage extends KuLitElement {
    @property({ attribute: false }) data!: DisplayedReport;

    override render(): TemplateResult {
        const data = this.data;
        if (!data.artifacts.length) {
            return html`<div class="ku-page ku-artifacts">${card(panelText('artifacts'), emptyState(panelText('artifacts-empty')))}</div>`;
        }
        const rows = data.artifacts.map(artifact => this.row(artifact));
        return html`
            <div class="ku-page ku-artifacts">
                ${card(panelText('artifacts'), table([panelText('size'), panelText('modified'), panelText('file')], rows, 'ku-artifacts-table'))}
                <div class="ku-footer-note">
                    <span class="ku-muted">${data.outputDirectory}${data.listingDirectory !== data.outputDirectory ? ` · ${data.listingDirectory}` : ''}</span>
                </div>
            </div>
        `;
    }

    private row(artifact: ArtifactRow): unknown[] {
        const action = { reportId: this.data.reportId, path: artifact.path };
        return [
            format.bytes(artifact.size),
            format.date(artifact.modified),
            html`
                <span class="ku-file-cell">
                    <button type="button" class="ku-link${artifact.primary ? ' ku-primary-artifact' : ''}" title=${artifact.path}
                        @click=${() => this.postCommand('open', action)}
                    >${artifact.name}</button>
                    ${artifact.primary ? badge(panelText('artifacts-primary'), 'ok') : nothing}
                    <span class="ku-row-actions">
                        <button type="button" class="ku-icon-button" title=${panelText('reveal')}
                            @click=${() => this.postCommand('reveal', action)}>
                            <span class="codicon codicon-folder-opened" aria-hidden="true"></span>
                        </button>
                        ${artifact.kind === 'map' || artifact.kind === 'listing' ? html`
                            <button type="button" class="ku-icon-button" title=${panelText('open-map')}
                                @click=${() => this.postCommand('openMap', action)}>
                                <span class="codicon codicon-list-flat" aria-hidden="true"></span>
                            </button>
                        ` : nothing}
                    </span>
                </span>
            `
        ];
    }
}
