import { html, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import type { SettingsController } from '../settings-controller.js';
import { renderField } from '../components/field.js';

@customElement('ku-settings-output')
export class SettingsOutputPage extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    @property({ type: Number }) revision = 0;

    override render(): TemplateResult {
        const c = this.controller;
        const field = (id: string, label: string, kind: 'text' | 'directory' | 'boolean') =>
            ({ id, label, kind, value: c.values[id] });
        return html`
            <section id="output" class="ku-workbench-section settings-page-card" aria-label=${c.text.outputOptions}>
                <div class="fields">
                    ${renderField(c, field('directory', 'outputDirectory', 'directory'), { hint: 'outputDirectoryHint' })}
                    ${renderField(c, field('name', 'outputName', 'text'), { hint: 'outputNameHint', required: true })}
                    <div id="output-paths">
                        ${c.fieldsForGroup('output-paths').map(native => renderField(c, native))}
                    </div>
                    <p class="field-note">${c.text.outputListingHint}</p>
                    <div id="build-commands">
                        ${(c.settings?.native?.commands ?? []).map(native => renderField(c, native))}
                    </div>
                    ${renderField(c, field('hex', 'hex', 'boolean'))}
                </div>
            </section>
        `;
    }
}
