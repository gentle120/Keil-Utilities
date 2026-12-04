import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { panelText } from '../../shared/panel-text.js';
import { card } from '../../shared/widgets.js';
import { FlashPage } from '../flash-page.js';

@customElement('ku-flash-output')
export class FlashOutputPage extends FlashPage {
    override render(): TemplateResult {
        const view = this.view;
        return html`
            <div class="ku-page ku-flash-output-page">
                ${card(panelText('output'), html`
                    ${view?.detail ? html`<p class="ku-muted">${view.detail}</p>` : nothing}
                    <p class="ku-muted">${view?.firmware ? `${panelText('firmware')}: ${view.firmware.name}` : panelText('noFirmware')}</p>
                    <div class="ku-actions">
                        ${this.button(panelText('buildLog'), 'output')}
                        ${this.button(panelText('problems'), 'problems')}
                        ${this.button(panelText('outputFolder'), 'openOutputFolder')}
                    </div>
                `)}
            </div>
        `;
    }
}
