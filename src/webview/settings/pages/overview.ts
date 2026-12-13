import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { memoryCapacity, pathLines, tabLabels, type SettingsController, type SettingsTab } from '../settings-controller.js';
import { pathActions, toolsText } from '../components/tools.js';

const countLines = (value: unknown) => String(value ?? '').split(/\r?\n/).filter(line => line.trim()).length;

@customElement('ku-settings-overview')
export class SettingsOverviewPage extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    @property({ type: Number }) revision = 0;

    private row(label: string, value: string | number, id: string, hint?: string): TemplateResult {
        const c = this.controller;
        const jump = c.text.settingsJump.replace('{0}', () => label);
        const flag = typeof c.values[id] === 'boolean';
        return html`
            <div class="settings-overview-row" ?data-modified=${c.isModified(id)}>
                <dt>${label}</dt>
                <dd>
                    <button type="button" class="summary-value" data-jump=${id} title=${jump}
                        aria-label=${`${jump} · ${value}`} @click=${() => c.revealField(id)}>
                        ${flag ? html`<span class="summary-dot" ?data-on=${c.values[id]}></span>` : nothing}
                        <span>${value === '' ? '—' : value}</span>
                        ${hint ? html`<small>${hint}</small>` : nothing}
                        <span class="codicon codicon-chevron-right" aria-hidden="true"></span>
                    </button>
                </dd>
            </div>`;
    }

    private group(tab: Exclude<SettingsTab, 'overview'>, rows: TemplateResult[], first?: string) {
        const c = this.controller;
        const label = c.text[tabLabels[tab]];
        return html`
            <section class="ku-workbench-section summary-group" data-summary=${tab} aria-labelledby="summary-${tab}">
                <h2 class="ku-workbench-section-title" id="summary-${tab}">
                    <button type="button" class="summary-link" @click=${() => first ? c.revealField(first) : c.selectTab(tab)}>
                        ${label}
                        <span class="codicon codicon-arrow-right" aria-hidden="true"></span>
                    </button>
                </h2>
                <dl class="settings-overview-list">${rows}</dl>
            </section>`;
    }

    private summary(tab: SettingsTab) {
        const c = this.controller;
        const { text, values } = c;
        const yesNo = (name: string) => text[values[name] ? 'yes' : 'no'];
        switch (tab) {
            case 'compiler': {
                const rows = c.compilerFields.map(field => this.row(text[field.label], c.fieldDisplay(field), field.id));
                if (c.settings?.compiler) {
                    rows.push(this.row(text.defines, countLines(values.define), 'define'));
                    if (values.undefine) rows.push(this.row(text.undefines, countLines(values.undefine), 'undefine'));
                    if (values.misc) rows.push(this.row(text.compilerArguments, String(values.misc), 'misc'));
                }
                return this.group(tab, rows, c.compilerFields[0]?.id ?? 'define');
            }
            case 'paths': {
                const rows = [];
                if (c.settings?.compiler) rows.push(this.row(text.includePath, pathLines(String(values.includePath)).length, 'includePath'));
                for (const field of c.fieldsForGroup('search-paths')) {
                    rows.push(this.row(text[field.label], pathLines(String(values[field.id])).length, field.id));
                }
                if (c.useTargetMemory !== undefined) {
                    rows.push(this.row(text.linkerSource, text[c.linkerMode], c.useTargetMemory ? 'useTargetMemory' : 'linkerFile'));
                } else if (values.linkerFile) rows.push(this.row(text.linkerCommandFile, String(values.linkerFile), 'linkerFile'));
                if (values.linkerArguments) rows.push(this.row(text.linkerArguments, String(values.linkerArguments), 'linkerArguments'));
                return this.group(tab, rows, c.settings?.compiler ? 'includePath'
                    : c.fieldsForGroup('search-paths')[0]?.id ?? c.fieldsForGroup('linker-paths')[0]?.id);
            }
            case 'memory': {
                const rows: TemplateResult[] = [];
                const banks = c.memorySections().flatMap(group => group.regions).filter(bank => c.regionEnabled(bank));
                if (c.memoryInactive) {
                    rows.push(this.row(text.linkerSource, c.scatterFile || text[c.linkerMode], 'useTargetMemory'));
                } else {
                    for (const bank of banks.slice(0, 4)) {
                        const size = bank.fields.find(field => field.label === 'memorySize');
                        if (size) rows.push(this.row(bank.name!, String(values[size.id]), size.id, memoryCapacity(values[size.id])));
                    }
                    if (banks.length > 4) rows.push(html`<div class="summary-note">${text.settingsMoreRegions.replace('{0}', String(banks.length - 4))}</div>`);
                    if (!banks.length) rows.push(html`<div class="summary-note">${text.settingsNoRegions}</div>`);
                }
                return this.group(tab, rows, c.memoryOptions()[0]?.id ?? banks[0]?.fields[0]?.id);
            }
            case 'output': {
                const rows = [
                    this.row(text.outputName, String(values.name ?? ''), 'name'),
                    this.row(text.outputDirectory, String(values.directory ?? ''), 'directory'),
                    this.row(text.hex, yesNo('hex'), 'hex')
                ];
                if (c.nativeFields.has('generateMap')) rows.push(this.row(text.generateMap, yesNo('generateMap'), 'generateMap'));
                const commands = c.settings?.native?.commands.filter(field => field.kind === 'boolean') ?? [];
                if (commands.length) rows.push(this.row(text.settingsActiveCommands,
                    commands.filter(field => values[field.id]).length, commands[0].id));
                return this.group(tab, rows, 'directory');
            }
            default: return nothing;
        }
    }

    override render(): TemplateResult {
        const c = this.controller;
        const s = c.settings;
        if (!s) return html``;
        return html`
            <section id="overview" class="settings-overview" aria-label=${c.text.overview}>
                <section class="ku-workbench-section target-identity" aria-labelledby="summary-identity">
                    <h2 class="ku-workbench-section-title" id="summary-identity">${c.text.targetIdentity}</h2>
                    <dl>
                        <div><dt>${c.text.device}</dt><dd>${s.device || '—'}</dd></div>
                        <div><dt>${c.text.toolchain}</dt><dd>${[s.toolchain, s.compilerVersion].filter(Boolean).join(' · ') || '—'}</dd></div>
                        <div><dt>${c.text.product}</dt><dd>${s.product || '—'}</dd></div>
                        <div class="project-path"><dt>${c.text.project}</dt><dd><code title=${s.path}>${s.path}</code>${pathActions(c, 'project')}</dd></div>
                    </dl>
                </section>
                ${c.favorites.length ? html`<section class="ku-workbench-section settings-favorites">
                    <h2 class="ku-workbench-section-title">${toolsText(c).favorites}</h2>
                    <dl class="settings-overview-list">${c.favorites.map(id => {
                        const field = c.nativeFields.get(id);
                        const raw = c.values[id];
                        const value = field?.choices ? c.fieldDisplay(field) :
                            typeof raw === 'boolean' ? c.text[raw ? 'yes' : 'no'] : raw;
                        return this.row(c.fieldLabel(id), value, id);
                    })}</dl>
                </section>` : nothing}
                <div class="summary-grid">
                    ${c.visibleTabs().map(tab => this.summary(tab))}
                </div>
            </section>`;
    }
}
