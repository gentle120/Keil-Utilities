import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import type { SettingsController } from '../settings-controller.js';
import { renderField } from '../components/field.js';
import { toolsText } from '../components/tools.js';

@customElement('ku-settings-compiler')
export class SettingsCompilerPage extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    @property({ type: Number }) revision = 0;

    private macroEditor() {
        const c = this.controller;
        const t = toolsText(c);
        return html`<details class="macro-editor wide">
            <summary>${t.table}</summary>
            <input id="macro-filter" type="search" aria-label=${t.filter} placeholder=${t.filter} .value=${c.macroFilter}
                @input=${(event: Event) => c.setMacroFilter((event.target as HTMLInputElement).value)}>
            <div class="macro-rows">
                ${c.macroRows().map(({ index, name, value }) => html`
                    <div class="macro-row">
                        <input type="text" aria-label="${t.name} ${index + 1}" .value=${name} spellcheck="false"
                            @change=${(e: Event) => {
                                const input = e.target as HTMLInputElement;
                                if (!input.value.trim()) input.value = name;
                                c.updateMacro(index, input.value, value);
                            }}>
                        <input type="text" aria-label="${t.value} ${name}" .value=${value} spellcheck="false"
                            @change=${(e: Event) => c.updateMacro(index, name, (e.target as HTMLInputElement).value)}>
                        <button type="button" class="icon-button" title=${t.remove} aria-label="${t.remove} ${name}"
                            @click=${() => c.removeMacro(index)}>
                            <span class="codicon codicon-trash" aria-hidden="true"></span>
                        </button>
                    </div>`)}
            </div>
            <div class="macro-add">
                <textarea id="macro-bulk" rows="2" aria-label=${t.paste} placeholder=${t.paste} spellcheck="false"></textarea>
                <button type="button" class="secondary" id="macro-add" @click=${() => {
                    const input = this.querySelector<HTMLTextAreaElement>('#macro-bulk')!;
                    c.addMacros(input.value);
                    input.value = '';
                }}>${t.add}</button>
            </div>
        </details>`;
    }

    override render(): TemplateResult {
        const c = this.controller;
        const t = toolsText(c);
        const field = (id: string, label: string) => ({ id, label, kind: 'text' as const, value: c.values[id] });
        const cppWarning = c.values[`${c.settings?.toolchain}-useUlib`] && c.settings?.hasCpp;
        return html`
            <section id="compiler" class="ku-workbench-section settings-page-card" aria-label=${c.text.compilerOptions}>
                ${c.compilerFields.length ? html`
                    <h2 class="ku-workbench-section-title">${c.text.compilerDefaults}
                        <span class="ku-badge ku-badge-muted">${c.settings?.toolchain}</span></h2>
                    <p class="compiler-caption">${c.text.compilerOverrides}</p>
                    <div class="compiler-presets" role="group" aria-label=${t.presets}>
                        ${(['debug', 'speed', 'size'] as const).map(preset => {
                            const entries = Object.entries(c.presetValues(preset));
                            if (!entries.length) return nothing;
                            const flags = entries.map(([id, value]) => c.fieldDisplay(c.nativeFields.get(id)!, value)).join(' · ');
                            return html`<button type="button" class="secondary" data-preset=${preset} title=${flags}
                                aria-pressed=${String(entries.every(([id, value]) => c.values[id] === value))}
                                @click=${() => c.applyPreset(preset)}>${t[preset]}</button>`;
                        })}
                    </div>
                    <div class="compiler-fields">
                        ${c.compilerFields.map(native => renderField(c, native, {
                            hint: native.label === 'compilerMicroLib' ? 'microLibHint'
                                : native.id === 'AC6-Optim' && c.values[native.id] === '8' ? 'compilerOmax' : undefined
                        }))}
                    </div>
                    ${cppWarning ? html`<p class="compiler-warning" role="status">${c.text.microLibCpp}</p>` : nothing}
                    ${c.settings?.compiler ? html`<h2 class="ku-workbench-section-title compiler-macros">${c.text.compilerMacros}</h2>` : nothing}
                ` : nothing}
                ${c.settings?.compiler ? html`<div class="fields">
                    ${renderField(c, field('define', 'defines'), { hint: 'definesHint', rows: 3 })}
                    ${renderField(c, field('undefine', 'undefines'), { hint: 'definesHint', rows: 3 })}
                    ${this.macroEditor()}
                    ${renderField(c, field('misc', 'compilerArguments'), { hint: 'compilerArgumentsHint', rows: 2, wide: true })}
                </div>` : nothing}
            </section>
        `;
    }
}
