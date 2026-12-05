import { html, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import { panelText } from '../../shared/panel-text.js';
import { FlashPage } from '../flash-page.js';

@customElement('ku-flash-output')
export class FlashOutputPage extends FlashPage {
    override render(): TemplateResult {
        const log = this.view?.log || this.view?.detail;
        return html`<div class="ku-workbench-section">
            <div class="ku-actions">
                ${this.button(panelText('openOutput'), 'output')}
            </div>
            ${log ? html`<pre class="ku-flash-log">${log}</pre>`
                : html`<p class="ku-muted ku-flash-log">${panelText('emptyLog')}</p>`}
        </div>`;
    }
}
