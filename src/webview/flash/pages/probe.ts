import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import type { FlashView } from '../../../report/protocol.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, kv } from '../../shared/widgets.js';
import { FlashPage } from '../flash-page.js';

type Detector = NonNullable<FlashView['detector']>;

@customElement('ku-flash-probe')
export class FlashProbePage extends FlashPage {
    private renderInventory(detector: Detector): TemplateResult {
        const { probes, scanning, detecting, error } = detector;
        const disabled = scanning || detecting || !detector.canScan;
        const status = scanning ? panelText('probeScanning') : error
            ?? (probes.length ? panelText('detectionProbesListed', probes.length) : panelText('detectionNoProbes'));
        return html`
            <section class="ku-workbench-section ku-flash-band" aria-labelledby="ku-detection-inventory">
                <h2 class="ku-workbench-section-title" id="ku-detection-inventory">${panelText('physicalProbe')}</h2>
                <div class="ku-flash-operation ku-flash-detector-controls">
                    <div class="ku-flash-detector-picker">${this.probePicker(detector, {
                        id: 'ku-detection-probe-select', selectAction: 'setDetectionProbe', scanAction: 'scanDetectionProbes',
                        selectDisabled: disabled, scanDisabled: disabled
                    })}</div>
                    <div class="ku-actions">
                        ${this.button(panelText('manualDetectionProbe'), 'configureDetectionProbe', false, disabled)}
                    </div>
                </div>
                <p class="ku-muted ku-flash-scan-state${!scanning && error ? ' ku-warn' : ''}" role="status">${status}</p>
            </section>
        `;
    }

    private renderResult(detector: Detector): TemplateResult {
        const { detecting, detection, detectionError, reason } = detector;
        const disabled = detecting || detector.scanning || !detector.canDetect;
        const projectDevice = this.view?.project?.device;
        const models = detection?.models ?? [];
        const model = models.length > 1 ? panelText('deviceModelCandidates', models.join(' / '))
            : models[0] ?? panelText('deviceModelUnknown');
        return html`
            <section class="ku-workbench-section" aria-labelledby="ku-detection-heading">
                <h2 class="ku-workbench-section-title" id="ku-detection-heading">${panelText('detectionResult')}</h2>
                <div class="ku-flash-operation">
                    <div class="ku-flash-status" role="status" aria-live="polite">
                        ${detecting ? badge(panelText('detectionReading'), 'busy')
                            : detectionError ? html`<p class="ku-muted ku-warn">${detectionError}</p>`
                            : detection ? html`
                                ${badge(panelText(detection.family ? 'detectionIdentified' : 'detectionPartial'), detection.family ? 'ok' : 'warn')}
                                <div class="ku-flash-identifiers">
                                    ${kv(panelText('deviceModel'), model)}
                                    ${detection.family ? kv(panelText('deviceFamily'), detection.family) : nothing}
                                    ${detection.core ? kv(panelText('deviceCore'), detection.core) : nothing}
                                    ${detection.deviceId ? kv(panelText('deviceId'), detection.deviceId) : nothing}
                                    ${detection.cpuid ? kv('CPUID', detection.cpuid) : nothing}
                                    ${detection.dpId ? kv('DPIDR', detection.dpId) : nothing}
                                    ${projectDevice ? kv(panelText('detectionProjectDevice'), projectDevice) : nothing}
                                </div>
                            ` : html`<p class="ku-muted">${reason ?? panelText('detectionNoResult')}</p>`}
                    </div>
                    <div class="ku-actions">
                        ${this.button(panelText('detectionRead'), 'detectAnyChip', true, disabled, reason)}
                        ${this.button(panelText('probeToolSettings'), 'probeToolSettings')}
                    </div>
                </div>
                ${detecting ? this.progress(panelText('detectionReading')) : nothing}
            </section>
        `;
    }

    override render(): TemplateResult {
        const detector = this.view?.detector;
        return detector ? html`${this.renderInventory(detector)}${this.renderResult(detector)}`
            : html`<p class="ku-muted">${panelText('detectionUnavailable')}</p>`;
    }
}
