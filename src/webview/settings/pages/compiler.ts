import { html, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import type { SettingsController } from '../settings-controller.js';
import { renderField } from '../components/field.js';

@customElement('ku-settings-compiler')
export class SettingsCompilerPage extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    @property({ type: Number }) revision = 0;

    override render(): TemplateResult {
        const c = this.controller;
        const field = (id: string, label: string) => ({ id, label, kind: 'text' as const, value: c.values[id] });
        return html`
            <section id="compiler" class="ku-workbench-section settings-page-card" aria-label=${c.text.compilerOptions}>
                <div class="fields">
                    ${renderField(c, field('define', 'defines'), { hint: 'definesHint', rows: 3 })}
                    ${renderField(c, field('undefine', 'undefines'), { hint: 'definesHint', rows: 3 })}
                    ${renderField(c, field('misc', 'compilerArguments'), { hint: 'compilerArgumentsHint', rows: 2, wide: true })}
                </div>
            </section>
        `;
    }
}
