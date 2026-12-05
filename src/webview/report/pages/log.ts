import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { ReportData } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { card, emptyState } from '../../shared/widgets.js';

@customElement('ku-report-log')
export class LogPage extends KuLitElement {
    @property({ attribute: false }) data!: ReportData;
    @state() private copyState: 'idle' | 'ok' | 'fail' = 'idle';

    private async copy(): Promise<void> {
        try {
            await navigator.clipboard.writeText(this.data.log?.text ?? '');
            this.copyState = 'ok';
        } catch {
            this.copyState = 'fail';
        }
        setTimeout(() => { this.copyState = 'idle'; }, 1500);
    }

    override render(): TemplateResult {
        const log = this.data.log;
        if (!log) {
            return html`<div class="ku-page ku-log">${card(panelText('log'), emptyState(panelText('log-empty')))}</div>`;
        }
        return html`
            <div class="ku-page ku-log">
                ${card(panelText('log'), html`
                    <div class="ku-log-tools">
                        <button type="button" class="ku-button" @click=${() => this.copy()}>
                            <span class="codicon ${this.copyState === 'ok' ? 'codicon-check' : this.copyState === 'fail' ? 'codicon-error' : 'codicon-copy'}" aria-hidden="true"></span>
                            ${this.copyState === 'ok' ? panelText('copied') : this.copyState === 'fail' ? panelText('copy-failed') : panelText('copy')}
                        </button>
                        ${log.truncated ? html`<span class="ku-muted">${panelText('log-truncated')}</span>` : nothing}
                    </div>
                    <pre class="ku-log-pre">${log.text}</pre>
                `)}
            </div>
        `;
    }
}
