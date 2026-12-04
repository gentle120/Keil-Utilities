import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { panelText } from '../../shared/panel-text.js';
import { card } from '../../shared/widgets.js';
import { FlashPage } from '../flash-page.js';

@customElement('ku-flash-debug')
export class FlashDebugPage extends FlashPage {
    override render(): TemplateResult {
        const view = this.view;
        const cards = [
            { ready: view?.debug?.launch, startLabel: panelText('start'), startAction: 'debug', configLabel: panelText('configureLaunch'), configAction: 'configureLaunch' },
            { ready: view?.debug?.attach, startLabel: panelText('attachDebug'), startAction: 'attach', configLabel: panelText('configureAttach'), configAction: 'configureAttach' }
        ];
        return html`
            <div class="ku-page ku-flash-debug-page">
                ${card(panelText('quickDebug'), html`
                    <p class="ku-muted">${panelText('quickDebugHint')}</p>
                    <div class="ku-actions">
                        ${this.button(panelText('quickDebug'), 'debugQuick', true, view?.connection.backend === 'uv4' || !view?.project)}
                    </div>
                `)}
                ${card(panelText('debug'), html`
                    ${cards.map(({ ready, startLabel, startAction, configLabel, configAction }) => ready ? html`
                        <div class="ku-debug-card">
                            <h3 class="ku-debug-title">${ready.label}</h3>
                            ${ready.reason ? html`<p class="ku-muted">${ready.reason}</p>` : nothing}
                            <div class="ku-actions">
                                ${this.button(startLabel, startAction, true, !ready.enabled)}
                                ${this.button(configLabel, configAction)}
                            </div>
                        </div>
                    ` : nothing)}
                    ${!view?.debug ? html`<p class="ku-muted">${panelText('noDetail')}</p>` : nothing}
                `)}
            </div>
        `;
    }
}
