import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import type { SettingsController } from '../settings-controller.js';
import { renderField } from '../components/field.js';
import { linkerSummary } from '../components/linker-summary.js';

@customElement('ku-settings-paths')
export class SettingsPathsPage extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    @property({ type: Number }) revision = 0;

    override render(): TemplateResult {
        const c = this.controller;
        const searchFields = c.fieldsForGroup('search-paths');
        const linkerFields = c.fieldsForGroup('linker-paths');
        const searchVisible = !!c.settings?.compiler || searchFields.length > 0;
        const linkerVisible = linkerFields.length > 0;
        const includePath = { id: 'includePath', label: 'includePath', kind: 'paths' as const, value: c.values.includePath };
        return html`
            <section id="paths" class="ku-workbench-section settings-page-card" aria-label=${c.text.pathSettings}>
                <div class="settings-group" role="group" aria-labelledby="search-paths-heading" ?hidden=${!searchVisible}>
                    <h2 id="search-paths-heading" class="ku-workbench-section-title">${c.text.pathSearchGroup}</h2>
                    ${c.settings?.compiler ? renderField(c, includePath, { hint: 'includePathHint', rows: 3 }) : nothing}
                    <div id="search-paths">
                        ${searchFields.map(native => renderField(c, native))}
                    </div>
                </div>
                <div class="settings-group" role="group" aria-labelledby="linker-paths-heading" ?hidden=${!linkerVisible}>
                    <h2 id="linker-paths-heading" class="ku-workbench-section-title" tabindex="-1">${c.text.pathLinkerGroup}</h2>
                    ${linkerSummary(c, 'paths')}
                    <div id="linker-paths">
                        ${linkerFields.map(native => renderField(c, native, {
                            inactive: native.id === 'linkerFile' && c.useTargetMemory === true,
                            inactiveNote: native.id === 'linkerFile' && c.settings?.product === 'ARM' ? c.text.linkerInactiveScatter : undefined
                        }))}
                    </div>
                </div>
            </section>
        `;
    }
}
