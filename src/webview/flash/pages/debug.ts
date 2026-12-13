import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';
import { panelText } from '../../shared/panel-text.js';
import { kv } from '../../shared/widgets.js';
import { backendLabel, FlashPage } from '../flash-page.js';

const DEBUG_BACKENDS = ['pyocd', 'jlink', 'openocd'] as const;
export type DebugBackend = typeof DEBUG_BACKENDS[number];

@customElement('ku-flash-debug')
export class FlashDebugPage extends FlashPage {
    @property({ attribute: false }) backend: DebugBackend = 'pyocd';

    private selectBackend(event: Event): void {
        const value = (event.currentTarget as HTMLSelectElement).value;
        const backend = DEBUG_BACKENDS.find(item => item === value);
        if (backend) this.dispatchEvent(new CustomEvent<DebugBackend>('flash-debug-backend', { detail: backend }));
    }

    override render(): TemplateResult {
        const view = this.view;
        if (!view) return html``;
        const { debug } = view;
        const disabled = !debug?.canConfigure;
        const reason = disabled ? debug?.reason ?? panelText(view.project ? 'blocked' : 'empty') : undefined;
        const pathValue = (path?: string) => path
            ? html`<code class="ku-flash-path" dir="ltr" title=${path}>${path}</code>` : panelText('unavailableValue');
        return html`
            <section class="ku-workbench-section" aria-labelledby="ku-debug-heading">
                <h2 class="ku-workbench-section-title" id="ku-debug-heading">Cortex-Debug</h2>
                <div class="ku-flash-debug-options">
                    ${kv(panelText('debugBackend'), html`
                        <select class="ku-select" aria-label=${panelText('debugBackend')}
                            ?disabled=${disabled} @change=${this.selectBackend}>
                            ${DEBUG_BACKENDS.map(backend => html`
                                <option value=${backend} .selected=${live(backend === this.backend)}>${backendLabel(backend)}</option>
                            `)}
                        </select>
                    `)}
                    ${kv(panelText('debugSymbols'), pathValue(debug?.executable))}
                    ${kv(panelText('debugLaunchFile'), pathValue(debug?.launchFile))}
                </div>
                ${reason && reason !== view.operation?.label ? html`<p class="ku-muted" role="status">${reason}</p>` : nothing}
                ${view.project && view.firmwareSource === 'manual' ? html`<p class="ku-muted">${panelText('debugManual')}</p>` : nothing}
                ${disabled ? nothing : html`<p class="ku-muted">${panelText('debugSteps')}</p>`}
                <div class="ku-actions">
                    ${this.button(panelText('configureDebug'), 'configureEditorDebug', true, disabled, reason, this.backend)}
                </div>
            </section>
        `;
    }
}
