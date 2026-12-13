import { html, nothing, type TemplateResult } from 'lit';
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
        const commands = c.settings?.native?.commands ?? [];
        const field = (id: string, label: string, kind: 'text' | 'directory' | 'boolean') =>
            ({ id, label, kind, value: c.values[id] });
        return html`
            <section id="output" class="ku-workbench-section settings-page-card" aria-label=${c.text.outputOptions}>
                <h2 class="ku-workbench-section-title">${c.text.pathGeneratedGroup}</h2>
                <div class="fields">
                    ${renderField(c, field('directory', 'outputDirectory', 'directory'), { hint: 'outputDirectoryHint' })}
                    ${renderField(c, field('name', 'outputName', 'text'), { hint: 'outputNameHint', required: true })}
                    ${c.fieldsForGroup('output-paths').map(native => renderField(c, native, {
                        hint: native.id === 'listingDirectory' ? 'outputListingHint' : undefined
                    }))}
                    ${renderField(c, field('hex', 'hex', 'boolean'))}
                </div>
                ${commands.length ? html`<div id="build-commands">
                    <h2 class="ku-workbench-section-title">${c.text.commands}</h2>
                    ${commands.map(native => renderField(c, native))}
                </div>` : nothing}
            </section>
        `;
    }
}
