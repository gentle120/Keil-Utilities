import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { panelText } from '../../shared/panel-text.js';
import { card, kv } from '../../shared/widgets.js';
import { FlashPage } from '../flash-page.js';

@customElement('ku-flash-probe')
export class FlashProbePage extends FlashPage {
    override render(): TemplateResult {
        const probe = this.view?.probe;
        return html`
            <div class="ku-page ku-flash-probe-page">
                ${card(panelText('probeTitle'), html`
                    <p class="ku-muted">${panelText('probeHint')}</p>
                    ${probe?.scanning ? html`<p class="ku-muted"><span class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span> ${panelText('probeScanning')}</p>`
                        : probe?.error ? html`<div class="warning-box"><p>${panelText('probeError')}：${probe.error}</p></div>`
                        : !probe?.probes.length ? html`<p class="ku-muted">${panelText('probeEmpty')}</p>`
                        : probe.probes.map(item => kv(item.name, item.id))}
                    <div class="ku-actions">
                        ${this.button(panelText('probeScan'), 'scanProbes', false, !!probe?.scanning)}
                    </div>
                `)}
                ${card(panelText('chipDetect'), html`
                    ${probe?.detecting ? html`<p class="ku-muted"><span class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span> ${panelText('chipDetecting')}</p>`
                        : probe?.chipError ? html`<div class="warning-box"><p>${panelText('probeError')}：${probe.chipError}</p></div>`
                        : !probe?.chip ? html`<p class="ku-muted">${panelText('chipEmpty')}</p>`
                        : html`
                            ${probe.chip.family ? kv(panelText('chipFamily'), probe.chip.family) : nothing}
                            ${probe.chip.core ? kv(panelText('chipCore'), probe.chip.core) : nothing}
                            ${probe.chip.deviceId ? kv(panelText('chipId'), probe.chip.deviceId) : nothing}
                        `}
                    <div class="ku-actions">
                        ${this.button(panelText('chipDetect'), 'detectAnyChip', true, !!probe?.detecting)}
                    </div>
                `)}
            </div>
        `;
    }
}
