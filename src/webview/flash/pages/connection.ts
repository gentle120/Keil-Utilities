import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';
import { flashToolInstallLabel } from '../../shared/flash-tool-text.js';
import { panelText } from '../../shared/panel-text.js';
import { kv } from '../../shared/widgets.js';
import { backendLabel, FlashPage } from '../flash-page.js';

@customElement('ku-flash-connection-options')
export class FlashConnectionOptions extends FlashPage {
    override render(): TemplateResult {
        const view = this.view;
        if (!view) return html``;
        const { connection, probe } = view;
        const install = connection.toolInstall;
        const backends = connection.backends ?? [];
        const details = [...connection.rows, ...(connection.profileRows ?? [])];
        if (connection.targetConfigSuggested && connection.chip) {
            details.push({ label: panelText('targetConfigSuggested'), value: connection.chip });
        }
        const rows = new Map(details.filter(row => row.value).map(row => [JSON.stringify([row.label, row.value]), row]));
        return html`
            <section class="ku-workbench-section ku-flash-band" aria-labelledby="ku-programming-connection">
                <h2 class="ku-workbench-section-title" id="ku-programming-connection">${panelText('connection')}</h2>
                <div class="ku-flash-control-grid">
                    ${connection.backend === 'uv4' ? nothing : kv(panelText('probeLabel'), this.probePicker(probe, {
                        id: 'ku-probe-select', selectAction: 'setFlashProbe', scanAction: 'scanProbes',
                        selectDisabled: !this.canEdit, scanDisabled: !view.idle || !!view.operation
                    }))}
                    ${kv(panelText('backend'), html`
                        <select class="ku-select" id="ku-backend-select" aria-label=${panelText('backend')}
                            ?disabled=${!this.canEdit || !backends.length}
                            @change=${(event: Event) => this.select(event, 'setFlashBackend', connection.backend)}>
                            ${backends.length ? backends.map(backend => html`
                                <option value=${backend} .selected=${live(backend === connection.backend)}>${backendLabel(backend)}</option>
                            `) : html`<option value="">${panelText('unavailableValue')}</option>`}
                        </select>
                    `)}
                </div>
                ${connection.backend === 'uv4' ? nothing : probe.scanning || probe.error ? html`
                    <p class="ku-muted ku-flash-scan-state" role="status">
                        ${probe.scanning ? panelText('probeScanning') : probe.error}
                    </p>
                ` : nothing}
                ${connection.backend === 'uv4' ? nothing : this.usbProbeHint(probe, true)}
            </section>
            <div class="ku-workbench-section">
                ${[...rows.values()].map(({ label, value }) => kv(label, value))}
                <div class="ku-actions">
                    ${this.installFlashToolButton()}
                    ${this.button(panelText('flashSettings'), 'configureFlash', false,
                        !this.canEdit, view.operation?.label ?? connection.reason)}
                    ${connection.backend === 'uv4' ? nothing : this.button(panelText('toolSettings'), 'flashToolSettings')}
                </div>
                ${install?.installing ? this.progress(flashToolInstallLabel(install.backend, true)) : nothing}
            </div>
        `;
    }
}
