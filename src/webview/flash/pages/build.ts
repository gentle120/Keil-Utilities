import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, card, kv } from '../../shared/widgets.js';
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
        return html`
            <div class="ku-page ku-flash-build-page">
                ${card(panelText('buildResult'), html`
                    ${build?.result ? html`
                        <div class="ku-firmware-row">
                            ${badge(build.label, buildTone(build.result))}
                            ${build.elapsed ? html`<span class="ku-muted">${build.elapsed}</span>` : nothing}
                        </div>
                        ${build.summary ? html`<p class="ku-muted">${build.summary}</p>` : nothing}
                        ${build.metrics.map(metric => kv(metric.label, metric.value))}
                    ` : html`<p class="ku-muted">${panelText('noBuild')}</p>`}
                    <div class="ku-actions">
                        ${this.button(panelText('compile'), 'build', true, !build?.enabled || busy)}
                        ${this.button(panelText('rebuild'), 'rebuild', false, !build?.enabled || busy)}
                        ${this.button(panelText('clean'), 'clean', false, busy)}
                        ${view?.operation ? this.button(panelText('stop'), 'stop') : nothing}
                        ${this.button(panelText('viewReport'), 'openReport')}
                    </div>
                `)}
                ${build?.artifacts.length ? card(panelText('artifacts'), html`
                    ${build.artifacts.map(artifact => kv(artifact.name, artifact.path))}
                `) : nothing}
            </div>
        `;
    }
}
