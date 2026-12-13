import { html, nothing, type TemplateResult } from 'lit';
import { property } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';
import type { FlashProbePanelView, FlashProbeView, FlashView } from '../../report/protocol.js';
import { flashToolInstallLabel } from '../shared/flash-tool-text.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { panelText } from '../shared/panel-text.js';

const ACTION_ICONS: Record<string, string> = {
    import: 'codicon-folder-opened',
    project: 'codicon-project',
    target: 'codicon-target',
    build: 'codicon-tools',
    buildAndProgram: 'codicon-run-all',
    browseFirmware: 'codicon-folder-opened',
    refreshArtifacts: 'codicon-refresh',
    useTargetFirmware: 'codicon-discard',
    configureFlash: 'codicon-settings-gear',
    flashToolSettings: 'codicon-tools',
    installFlashTool: 'codicon-cloud-download',
    configureEditorDebug: 'codicon-settings-gear',
    configureDetectionProbe: 'codicon-edit',
    detectAnyChip: 'codicon-microscope',
    probeToolSettings: 'codicon-tools',
    flash: 'codicon-zap',
    debugQuick: 'codicon-debug-start',
    attach: 'codicon-debug-disconnect',
    stop: 'codicon-debug-stop'
};

const BACKEND_LABELS: Record<string, string> = { pyocd: 'pyOCD', openocd: 'OpenOCD', jlink: 'J-Link', uv4: 'µVision' };

export const backendLabel = (backend: string): string => BACKEND_LABELS[backend] ?? backend;
export const probeLabel = (probe: FlashProbeView): string => probe.name === probe.id ? probe.id : `${probe.name} (${probe.id})`;

/** Base class for the flash panel pages: owns the view slice and the action
 *  message helper (revision-stamped, same protocol as the original panel). */
export class FlashPage extends KuLitElement {
    @property({ attribute: false }) view?: FlashView;

    protected act(action: string, value?: string): void {
        if (!this.view) return;
        this.post({
            type: 'action', action, revision: this.view.revision,
            ...(value === undefined ? {} : { value })
        });
    }

    protected get canEdit(): boolean {
        return !!this.view?.idle && !this.view.operation && this.view.connection.canConfigure;
    }

    protected select(event: Event, action: string, selected?: string): void {
        const control = event.currentTarget as HTMLSelectElement;
        const value = control.value;
        // Probe and backend changes are only applied after host confirmation.
        control.value = selected ?? '';
        if (value && value !== selected) this.act(action, value);
    }

    protected probePicker(probe: FlashProbePanelView, options: {
        id: string;
        selectAction: string;
        scanAction: string;
        selectDisabled: boolean;
        scanDisabled: boolean;
    }): TemplateResult {
        const { probes, scanning, selected } = probe;
        const usb = probe.usbProbes ?? [];
        const scanLabel = panelText(scanning ? 'probeScanning' : 'probeScan');
        return html`
            <span class="ku-flash-inline">
                <select class="ku-select" id=${options.id} aria-label=${panelText('probeLabel')}
                    ?disabled=${options.selectDisabled || scanning || (!probes.some(item => !item.ambiguous) && !usb.some(item => item.value))}
                    @change=${(event: Event) => this.select(event, options.selectAction, selected)}>
                    <option value="" disabled .selected=${live(!selected)}>${panelText('chooseProbe')}</option>
                    ${selected && !probes.some(item => item.id === selected)
                        ? html`<option value=${selected} .selected=${live(true)}>${selected}</option>` : nothing}
                    ${probes.map(item => html`
                        <option value=${item.id} ?disabled=${item.ambiguous} .selected=${live(item.id === selected)}
                            >${probeLabel(item)}${item.ambiguous ? ` · ${panelText('probeAmbiguous')}` : ''}</option>
                    `)}
                    ${usb.filter(item => item.value).map(item => html`
                        <option value=${item.value!}>${item.name} (${item.serial})</option>
                    `)}
                </select>
                <button type="button" class="ku-button ku-flash-icon-button" id="ku-act-${options.scanAction}"
                    title=${scanLabel} aria-label=${scanLabel} ?disabled=${options.scanDisabled || !probe.canScan || scanning}
                    @click=${() => this.act(options.scanAction)}>
                    <span class="codicon ${scanning ? 'codicon-loading codicon-modifier-spin' : 'codicon-refresh'}" aria-hidden="true"></span>
                </button>
            </span>
        `;
    }

    protected usbProbeHint(probe: FlashProbePanelView, onlyWithoutSerial = false): TemplateResult | typeof nothing {
        const names = (probe.usbProbes ?? []).filter(item => !onlyWithoutSerial || !item.value).map(item => item.name);
        return names.length ? html`<p class="ku-muted">${panelText('usbProbePresent')} ${[...new Set(names)].join(' · ')}</p>` : nothing;
    }

    protected installFlashToolButton(): TemplateResult | typeof nothing {
        const view = this.view;
        const install = view?.connection.toolInstall;
        if (!view || !install) return nothing;
        return this.button(flashToolInstallLabel(install.backend, install.installing),
            'installFlashTool', true, install.installing || !view.idle || !!view.operation);
    }

    protected button(label: string, action: string, primary = false, disabled = false, reason?: string, value?: string): TemplateResult {
        const icon = ACTION_ICONS[action];
        return html`
            <button type="button" id="ku-act-${action}"
                class="ku-button${primary ? ' ku-button-primary' : ''}"
                ?disabled=${disabled}
                title=${disabled && reason ? reason : nothing}
                aria-label=${disabled && reason ? `${label}: ${reason}` : nothing}
                @click=${() => this.act(action, value)}
            >${icon ? html`<span class="codicon ${icon}" aria-hidden="true"></span>` : nothing}${label}</button>
        `;
    }

    protected progress(label: string): TemplateResult {
        return html`<div class="ku-progress" role="progressbar" aria-label=${label}><span class="ku-progress-fill"></span></div>`;
    }
}
