import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, card, kv } from '../../shared/widgets.js';
import { diagnose } from '../diagnose.js';
import { FlashPage } from '../flash-page.js';

@customElement('ku-flash-overview')
export class FlashOverviewPage extends FlashPage {
    override render(): TemplateResult {
        const view = this.view;
        const verdict = !view ? undefined
            : view.operation ? { tone: 'status-info', text: `${panelText('running')} · ${view.operation.label}` }
            : !view.connection.canProgram ? { tone: 'status-warning', text: `${panelText('blocked')}${view.connection.reason ? `：${view.connection.reason}` : ''}` }
            : { tone: 'status-success', text: panelText('idle') };
        const failure = !view?.operation ? diagnose(view?.detail ?? view?.connection.reason ?? '') : undefined;
        const provenanceTone = view?.firmware?.provenance === 'recent' ? 'ok' : view?.firmware?.provenance === 'old' ? 'warn' : 'muted';
        return html`
            <div class="ku-page ku-flash-overview-page">
                ${verdict ? html`<div class="status-banner ${verdict.tone}" role="status">${verdict.text}</div>` : nothing}
                ${card(panelText('status'), html`
                    ${view?.operation ? html`
                        <div class="ku-running">
                            <span class="ku-dot"></span>
                            <span class="ku-running-label">${view.operation.label}</span>
                            ${this.button(panelText('stop'), 'stop')}
                        </div>
                    ` : !view?.connection.canProgram ? html`<p class="ku-muted">${panelText('blockedHint')}</p>`
                        : html`<p class="ku-muted">${panelText('noDetail')}</p>`}
                    ${failure ? html`
                        <div class="ku-debug-card">
                            <h3 class="ku-debug-title">
                                <span class="codicon codicon-debug" aria-hidden="true"></span>
                                ${panelText('diagnosisTitle')}：${failure.title}
                            </h3>
                            <p class="ku-muted">${panelText('diagnosisNext')}：${failure.next}</p>
                        </div>
                    ` : nothing}
                    <div class="ku-actions">
                        ${this.button(panelText('flash'), 'flash', true, !view?.connection.canProgram || !!view?.operation)}
                        ${this.button(panelText('buildAndFlash'), 'buildAndProgram', false, !view?.connection.canBuildAndProgram || !!view?.operation)}
                    </div>
                `)}
                ${card(panelText('firmware'), view?.firmware ? html`
                    <div class="ku-firmware-row">
                        <span class="ku-firmware-name">${view.firmware.name}</span>
                        ${badge(panelText(view.firmware.provenance), provenanceTone)}
                    </div>
                    ${kv(panelText('firmwarePath'), view.firmware.path)}
                    ${view.firmware.reason ? html`<p class="ku-muted">${view.firmware.reason}</p>` : nothing}
                    <div class="ku-actions">
                        ${this.button(panelText('openArtifact'), 'openArtifact')}
                        ${this.button(panelText('detect'), 'refreshArtifacts')}
                    </div>
                ` : html`<p class="ku-muted">${panelText('noFirmware')}</p>`)}
                ${card(panelText('quick'), html`
                    <div class="ku-actions">
                        ${this.button(panelText('scan'), 'scanProbes')}
                        ${this.button(panelText('detectChip'), 'detectChip')}
                        ${this.button(panelText('toolSettings'), 'flashToolSettings')}
                        ${this.button(panelText('buildLog'), 'output')}
                        ${this.button(panelText('problems'), 'problems')}
                    </div>
                `)}
            </div>
        `;
    }
}
