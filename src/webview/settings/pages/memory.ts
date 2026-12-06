import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import type { SettingsController } from '../settings-controller.js';
import { renderField } from '../components/field.js';
import { linkerSummary } from '../components/linker-summary.js';

@customElement('ku-settings-memory')
export class SettingsMemoryPage extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    @property({ type: Number }) revision = 0;

    override render(): TemplateResult {
        const c = this.controller;
        const regions = c.memoryRegions();
        const columns = c.memoryColumns();
        const inactive = c.memoryInactive;
        return html`
            <section id="memory" class="ku-workbench-section settings-page-card" aria-label=${c.text.memorySettings}>
                <div id="memory-options" class="fields">
                    ${c.memoryOptions().map(field => renderField(c, field, {
                        inactive: inactive && field.id !== 'useTargetMemory'
                    }))}
                </div>
                ${linkerSummary(c, 'memory')}
                <p class="inactive-note" id="target-memory-inactive" ?hidden=${!inactive}>${c.text.linkerInactiveMemory}</p>
                <p class="hint" id="memory-hint" ?hidden=${!regions.length}>${c.text.memoryHint}</p>
                <div id="memory-fields" ?data-inactive=${inactive}>
                    ${regions.length ? html`
                        <table class="memory-table" role="table" aria-label=${c.text.memorySettings}>
                            <thead role="rowgroup">
                                <tr role="row">
                                    <th scope="col" role="columnheader">${c.text.memoryRegion}</th>
                                    ${columns.map(label => html`
                                        <th scope="col" role="columnheader"
                                            class=${label === 'memoryEnabled' || label === 'memoryNoInit' ? 'memory-toggle' : label === 'memoryType' ? 'memory-type' : ''}>
                                            ${c.text[label]}
                                        </th>
                                    `)}
                                </tr>
                            </thead>
                            ${c.memorySections().map(({ section, regions: members }) => html`
                                <tbody role="rowgroup">
                                    <tr class="memory-section" role="row">
                                        <th colspan=${columns.length + 1} scope="rowgroup" role="rowheader">${c.text[section]}</th>
                                    </tr>
                                    ${members.map(region => html`
                                        <tr role="row">
                                            <th scope="row" role="rowheader">${region.name}</th>
                                            ${columns.map(label => {
                                                const field = region.fields.find(candidate => candidate.label === label);
                                                if (!field) return html`<td role="cell" class="memory-empty"></td>`;
                                                return html`
                                                    <td role="cell" class=${field.kind === 'address' ? 'memory-address' : field.kind === 'boolean' ? 'memory-toggle' : ''}>
                                                        ${renderField(c, field, { region: region.name, inactive })}
                                                    </td>
                                                `;
                                            })}
                                        </tr>
                                    `)}
                                </tbody>
                            `)}
                        </table>
                    ` : nothing}
                </div>
            </section>
        `;
    }
}
