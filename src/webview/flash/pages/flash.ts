import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import type { FlashView } from '../../../report/protocol.js';
import { flashToolInstallLabel } from '../../shared/flash-tool-text.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, kv } from '../../shared/widgets.js';
import { backendLabel, FlashPage, probeLabel } from '../flash-page.js';

@customElement('ku-flash-flash')
export class FlashFlashPage extends FlashPage {
    private connectionLink(label: string, primary = false): TemplateResult {
        return html`
            <button type="button" class="ku-button${primary ? ' ku-button-primary' : ''}"
                @click=${() => this.dispatchEvent(new Event('flash-open-connection'))}>
                <span class="codicon ${primary ? 'codicon-arrow-right' : 'codicon-settings-gear'}" aria-hidden="true"></span>
                ${label}
            </button>
        `;
    }

    private renderConnection(view: FlashView): TemplateResult {
        const { probe, connection } = view;
        const selected = probe.probes.find(item => item.id === probe.selected);
        const fallback = panelText('unavailableValue');
        const targetLabel = connection.backend === 'openocd'
            ? connection.targetConfigSuggested ? 'targetConfigSuggested' : 'targetConfig'
            : 'chip';
        return html`
            <section class="ku-workbench-section ku-flash-band" aria-labelledby="ku-connection-heading">
                <h2 class="ku-workbench-section-title" id="ku-connection-heading">${panelText('connection')}</h2>
                <div class="ku-flash-operation">
                    <div class="ku-flash-summary">
                        ${view.legacy ? connection.rows.map(row => kv(row.label, row.value)) :
                            kv(panelText('probeLabel'), selected ? probeLabel(selected) : connection.probe || probe.selected || fallback)}
                        ${kv(panelText('backend'), connection.backend ? backendLabel(connection.backend) : fallback)}
                        ${kv(panelText(targetLabel), connection.chip || fallback)}
                    </div>
                    ${view.legacy ? nothing : html`<div class="ku-actions">${this.connectionLink(panelText('advancedConnection'))}</div>`}
                </div>
                ${this.usbProbeHint(probe)}
            </section>
        `;
    }

    private renderFirmware(view: FlashView): TemplateResult {
        const { firmware, connection } = view;
        const manual = view.firmwareSource === 'manual';
        const filename = firmware?.name ?? panelText(view.legacy ? 'noHex' : 'noFirmware');
        const path = firmware?.path ?? view.targetFirmwarePath;
        const disabledReason = view.operation?.label ?? connection.reason ?? (view.project ? undefined : panelText('empty'));
        return html`
            <section class="ku-workbench-section ku-flash-band" aria-labelledby="ku-firmware-heading">
                <div class="ku-flash-operation">
                    <h2 class="ku-workbench-section-title" id="ku-firmware-heading">${panelText('firmwareAndTarget')}</h2>
                    ${view.multipleProjects || view.project?.multipleTargets ? html`<div class="ku-actions">
                        ${view.multipleProjects ? this.button(panelText('projectPicker'), 'project', false,
                            !view.idle || !!view.operation) : nothing}
                        ${view.project?.multipleTargets ? this.button(panelText('targetPicker'), 'target', false,
                            !view.idle || !!view.operation) : nothing}
                    </div>` : nothing}
                </div>
                <div class="ku-flash-firmware-line">
                    <div class="ku-flash-file">
                        <div class="ku-firmware-row">
                            <span class="codicon codicon-file-binary" aria-hidden="true"></span>
                            <span class="ku-firmware-name">${filename}</span>
                            ${badge(panelText(view.legacy ? 'targetHex' : manual ? 'manualElf' : 'targetElf'), 'muted')}
                            ${firmware ? view.firmwareIssue ? badge(panelText('unavailableFirmware'), 'warn')
                                : manual ? nothing : badge(panelText(firmware.provenance),
                                    firmware.provenance === 'recent' ? 'ok' : firmware.provenance === 'old' ? 'warn' : 'muted') : nothing}
                        </div>
                        ${path ? html`<div class="ku-firmware-row">
                            <code class="ku-flash-path" dir="ltr" title=${path}>${path}</code>
                            ${(['copy', 'reveal'] as const).map(mode => html`
                                <button type="button" class="ku-button ku-button-small"
                                    title=${panelText(`${mode}Path`)} aria-label=${panelText(`${mode}Path`)}
                                    @click=${() => this.post({ type: 'firmwarePath', mode, revision: view.revision, path })}>
                                    <span class="codicon ${mode === 'copy' ? 'codicon-copy' : 'codicon-folder-opened'}" aria-hidden="true"></span>
                                </button>`)}
                        </div>` : nothing}
                    </div>
                    <div class="ku-actions">
                        ${view.legacy ? firmware ? this.button(panelText('openHex'), 'openArtifact', false, false, undefined, firmware.path) : nothing
                            : html`${manual ? this.button(panelText('useTargetElf'), 'useTargetFirmware', false, !this.canEdit, disabledReason) : nothing}
                                ${this.button(panelText('browseElf'), 'browseFirmware', false, !this.canEdit, disabledReason)}`}
                    </div>
                </div>
            </section>
        `;
    }

    private renderRecovery(view: FlashView): TemplateResult | typeof nothing {
        const { connection } = view;
        if (connection.toolInstall) {
            return html`${this.installFlashToolButton()}${this.button(panelText('toolSettings'), 'flashToolSettings')}`;
        }
        if (connection.canProgram || !view.idle || view.operation || !connection.reason) return nothing;
        if (connection.recoveryAction) {
            const { label, action } = connection.recoveryAction;
            return this.button(label, action, false, false, undefined, action === 'openKeil' ? view.project?.path : undefined);
        }
        if (connection.recovery === 'tool') return this.button(panelText('toolSettings'), 'flashToolSettings', true);
        if (!connection.canConfigure) return nothing;
        if (connection.recovery === 'configuration') return this.button(panelText('flashSettings'), 'configureFlash', true);
        if (connection.recovery === 'probe') return this.connectionLink(panelText('chooseProbe'), true);
        return nothing;
    }

    private renderOperations(view: FlashView): TemplateResult {
        const { operation, connection, result } = view;
        const install = connection.toolInstall;
        const installationStatus = install?.installing ? flashToolInstallLabel(install.backend, true) : undefined;
        const ready = view.idle && connection.canProgram && !installationStatus;
        const busy = !!(operation || installationStatus);
        const target = view.firmwareSource === 'target';
        const buildFirst = target && !!view.firmwareIssue && view.canBuildFirmware;
        const combined = target && connection.canBuildAndProgram;
        const reason = connection.reason ?? view.firmwareIssue ?? panelText(view.project ? 'blockedHint' : 'empty');
        const blockedReason = !ready && !operation ? reason : undefined;
        const failureDetail = !operation && result?.kind === 'failed' && view.detail !== blockedReason ? view.detail : undefined;
        const successNote = !operation && result?.kind === 'success' && view.detail !== blockedReason ? view.detail : undefined;
        const status = operation?.label ?? installationStatus ?? panelText(ready ? 'ready' : 'blocked');
        return html`
            <section class="ku-workbench-section" aria-labelledby="ku-operation-heading">
                <h2 id="ku-operation-heading" class="ku-workbench-section-title">${panelText('actions')}</h2>
                <div class="ku-flash-facts">
                    <div class="ku-flash-operation">
                        <div class="ku-flash-status" role="status" aria-live="polite">
                            <div class="ku-firmware-row">
                                ${badge(status, busy ? 'busy' : ready ? 'ok' : 'warn')}
                                ${!operation && result ? badge(result.label,
                                    result.kind === 'success' ? 'ok' : result.kind === 'failed' ? 'err' : 'muted') : nothing}
                            </div>
                            ${blockedReason ? html`<p class="ku-muted">${blockedReason}</p>` : nothing}
                            ${failureDetail ? html`<p class="ku-muted">${failureDetail}</p>` : nothing}
                            ${successNote ? html`<p class="ku-muted">${successNote}</p>` : nothing}
                        </div>
                        <div class="ku-actions">
                            ${this.renderRecovery(view)}
                            ${buildFirst ? this.button(panelText('compile'), 'build', false, busy || !view.idle) : nothing}
                            ${target && (combined || busy) ? this.button(panelText('buildAndFlash'), 'buildAndProgram',
                                !ready && combined, busy || !view.idle || !combined, operation?.label ?? reason) : nothing}
                            ${this.button(panelText('flash'), 'flash', ready || !combined, !ready || !!operation, operation?.label ?? reason)}
                            ${operation ? this.button(panelText('stop'), 'stop', false, operation.cancelling, operation.label) : nothing}
                        </div>
                    </div>
                    ${busy ? this.progress(status) : nothing}
                </div>
            </section>
        `;
    }

    override render(): TemplateResult {
        const view = this.view;
        if (!view) return html``;
        if (!view.project && !view.operation) return html`
            <section class="ku-workbench-section ku-flash-start">
                <h2 class="ku-workbench-section-title">${panelText('empty')}</h2>
                <p class="ku-muted">${panelText('importHint')}</p>
                <div class="ku-actions">
                    ${this.button(panelText('importProject'), 'import', true, !view.idle)}
                    ${view.multipleProjects ? this.button(panelText('pickExisting'), 'project', false, !view.idle) : nothing}
                </div>
            </section>`;
        return html`${this.renderFirmware(view)}${this.renderConnection(view)}${this.renderOperations(view)}`;
    }
}
