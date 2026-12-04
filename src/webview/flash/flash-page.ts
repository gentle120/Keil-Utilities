import { html, type TemplateResult } from 'lit';
import { property } from 'lit/decorators.js';
import type { FlashView } from '../../report/protocol.js';
import { KuLitElement } from '../shared/ku-lit-element.js';

/** Base class for the flash panel pages: owns the view slice and the action
 *  message helper (revision-stamped, same protocol as the original panel). */
export class FlashPage extends KuLitElement {
    @property({ attribute: false }) view?: FlashView;

    protected act(action: string, value?: string): void {
        this.post({
            type: 'action', action, revision: this.view?.revision ?? 0,
            ...(value === undefined ? {} : { value })
        });
    }

    protected button(label: string, action: string, primary = false, disabled = false): TemplateResult {
        return html`
            <button type="button" id="ku-act-${action}"
                class="ku-button${primary ? ' ku-button-primary' : ''}"
                ?disabled=${disabled}
                @click=${() => this.act(action)}
            >${label}</button>
        `;
    }
}
