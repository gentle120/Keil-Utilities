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
        const disabledReason = busy ? panelText('running') : panelText('buildUnavailable');
        return html`<div class="ku-workbench-section">
            ${build?.result ? html`
                <div class="ku-firmware-row">
                    ${badge(build.label, buildTone(build.result))}
                    ${build.elapsed ? html`<span class="ku-muted">${build.elapsed}</span>` : nothing}
                </div>
                ${build.summary ? html`<p class="ku-muted">${build.summary}</p>` : nothing}
                ${build.metrics.map(metric => kv(metric.label, metric.value))}
            ` : html`<p class="ku-muted">${panelText('noBuild')}</p>`}
            <div class="ku-actions">
                ${this.button(panelText('compile'), 'build', false, !build?.enabled || busy, disabledReason)}
                ${this.button(panelText('rebuild'), 'rebuild', false, !build?.enabled || busy, disabledReason)}
                ${this.button(panelText('clean'), 'clean', false, !build?.enabled || busy, disabledReason)}
                ${this.button(panelText('viewReport'), 'openReport', false, !view?.project)}
                ${this.button(panelText('buildAndFlash'), 'buildAndProgram', false,
                    busy || view?.firmwareSource === 'manual' || !view?.connection.canBuildAndProgram,
                    busy ? panelText('running') : view?.firmwareSource === 'manual' ? panelText('buildAndFlashTargetOnly')
                        : view?.connection.reason ?? panelText('buildUnavailable'))}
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
