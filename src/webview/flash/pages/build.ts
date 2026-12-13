import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, kv } from '../../shared/widgets.js';
import { FlashPage } from '../flash-page.js';

function buildTone(result: string): 'ok' | 'warn' | 'err' | 'busy' | 'muted' {
    return result === 'success' ? 'ok' : result === 'warnings' ? 'warn'
        : result === 'failed' ? 'err' : result === 'running' ? 'busy' : 'muted';
}

@customElement('ku-flash-build')
export class FlashBuildPage extends FlashPage {
    override render(): TemplateResult {
        const view = this.view;
        const build = view?.build;
        const busy = !!view?.operation;
        const disabledReason = busy ? panelText('running') : build?.reason ?? panelText('buildUnavailable');
        const recovery = view?.project && view.idle && !busy && !build?.enabled ? build?.recoveryAction : undefined;
        return html`<div class="ku-workbench-section">
            ${build?.result ? html`
                <div class="ku-firmware-row">
                    ${badge(build.label, buildTone(build.result))}
                    ${build.elapsed ? html`<span class="ku-muted">${build.elapsed}</span>` : nothing}
                </div>
                ${build.summary ? html`<p class="ku-muted">${build.summary}</p>` : nothing}
                ${build.metrics.map(metric => kv(metric.label, metric.value))}
            ` : html`<p class="ku-muted">${panelText('noBuild')}</p>`}
            ${view?.project && !busy && build?.reason ? html`<p class="ku-muted">${build.reason}</p>` : nothing}
            <div class="ku-actions">
                ${recovery ? this.button(recovery.label, recovery.action, true) : nothing}
                ${this.button(panelText('compile'), 'build', false, !build?.enabled || busy, disabledReason)}
                ${this.button(panelText('rebuild'), 'rebuild', false, !build?.enabled || busy, disabledReason)}
                ${this.button(panelText('clean'), 'clean', false, !build?.enabled || busy, disabledReason)}
                ${this.button(panelText('openOutput'), 'output')}
                ${this.button(panelText('viewReport'), 'openReport', false, !view?.project)}
                ${this.button(panelText('buildAndFlash'), 'buildAndProgram', false,
                    busy || view?.firmwareSource === 'manual' || !view?.connection.canBuildAndProgram,
                    busy ? panelText('running') : view?.firmwareSource === 'manual' ? panelText('buildAndFlashTargetOnly')
                        : view?.connection.buildAndProgramReason ?? view?.connection.reason ?? disabledReason)}
                ${this.button(panelText('problems'), 'problems')}
                ${this.button(panelText('refreshArtifacts'), 'refreshArtifacts', false, busy || !view?.project)}
                ${this.button(panelText('outputFolder'), 'openOutputFolder', false, !view?.project)}
            </div>
            ${build?.artifacts.length ? html`
                <section class="ku-flash-command-group">
                    <h2 class="ku-flash-detail-title">${panelText('artifacts')}</h2>
                    <div>
                        ${build.artifacts.map(artifact => kv(artifact.name, artifact.path))}
                    </div>
                </section>
            ` : nothing}
        </div>`;
    }
}
