import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { badge } from '../../shared/widgets.js';
import { pathLines, type SettingsController, type SettingsTab } from '../settings-controller.js';

const EMPTY_VALUE = '—';

function countLines(value: unknown): number {
    return String(value ?? '')
        .split(/\r?\n/)
        .filter(line => line.trim()).length;
}

function overviewRow(label: string, value: string | number | TemplateResult): TemplateResult {
    return html`
        <div class="settings-overview-row">
            <dt>${label}</dt>
            <dd>${value}</dd>
        </div>
    `;
}

function overviewGroup(
    id: string, label: string, rows: TemplateResult[], action: TemplateResult | typeof nothing = nothing
): TemplateResult {
    const headingId = `settings-overview-${id}`;
    return html`
        <section class="ku-workbench-section" aria-labelledby=${headingId}>
            <header class="settings-overview-header">
                <h2 id=${headingId} class="ku-workbench-section-title">${label}</h2>
                ${action}
            </header>
            <dl class="settings-overview-list">${rows}</dl>
        </section>
    `;
}

@customElement('ku-settings-overview')
export class SettingsOverviewPage extends KuLitElement {
    @property({ attribute: false }) controller!: SettingsController;
    /** Bumped by the host page after every controller change so a hidden
     *  overview still re-reads dirty/pending state when it becomes visible. */
    @property({ type: Number }) revision = 0;

    /** Switch tab and move focus into the destination page instead of dropping
     *  it on <body> when this overview link disappears. */
    private jump(tab: SettingsTab, selector: string): void {
        this.controller.selectTab(tab);
        requestAnimationFrame(() => {
            const root = this.getRootNode() as Document;
            const destination = root.querySelector<HTMLElement>(selector)
                ?? root.querySelector<HTMLElement>(`.ku-nav-item[data-page-id="${tab}"]`);
            destination?.focus();
        });
    }

    private statusBadge(c: SettingsController): TemplateResult {
        if (c.unavailable || c.diskChanged) {
            return badge(c.text.settingsDiskChanged, 'warn');
        }
        if (c.pending) {
            return badge(c.statusLabel, 'busy');
        }
        if (c.dirtyCount) {
            return badge(c.text.settingsUnsaved, 'warn');
        }
        return badge(c.text.settingsReady, 'ok');
    }

    override render(): TemplateResult {
        const c = this.controller;
        const settings = c.settings;
        if (!settings) return html``;
        // Controller values already separate macros into lines, preserving embedded commas.
        const defines = countLines(c.values.define);
        const undefines = countLines(c.values.undefine);
        const includes = pathLines(String(c.values.includePath ?? '')).length;
        const argumentsCount = countLines(c.values.misc);
        const regions = c.memoryRegions();
        const commands = settings.native?.commands ?? [];
        const outputDir = String(c.values.directory ?? settings.output?.directory ?? '');
        const outputName = String(c.values.name ?? settings.output?.name ?? '');
        const hex = Boolean(c.values.hex ?? settings.output?.hex);
        const tabs = c.visibleTabs();
        const shortcut = (tab: SettingsTab, label: string, selector: string) => tabs.includes(tab) ? html`
            <button type="button" class="icon-button section-link" title=${label} aria-label=${label}
                @click=${() => this.jump(tab, selector)}>
                <span class="codicon codicon-chevron-right" aria-hidden="true"></span>
            </button>
        ` : nothing;
        return html`
            <section id="overview" class="settings-overview" aria-label=${c.text.overview}>
                ${overviewGroup('identity', c.text.targetIdentity, [
                    overviewRow(c.text.target, html`<strong>${settings.name}</strong>`),
                    overviewRow(c.text.project, html`
                        <span>${settings.project}</span>
                        <code class="settings-overview-path">${settings.path}</code>
                    `),
                    overviewRow(c.text.device, settings.device || EMPTY_VALUE),
                    overviewRow(c.text.toolchain, settings.toolchain || EMPTY_VALUE),
                    overviewRow(c.text.product, settings.product || EMPTY_VALUE)
                ], html`
                    <div class="settings-overview-status" role="status">
                        ${this.statusBadge(c)}
                    </div>
                `)}
                ${overviewGroup('compiler', c.text.compilerOptions, [
                    overviewRow(c.text.defines, defines),
                    overviewRow(c.text.undefines, undefines),
                    overviewRow(c.text.includePath, includes),
                    overviewRow(c.text.compilerArguments, argumentsCount)
                ], shortcut('compiler', c.text.compilerOptions, '#define'))}
                ${overviewGroup('paths', c.text.pathSettings, [
                    overviewRow(c.text.includePath, includes),
                    overviewRow(c.text.commands, commands.length)
                ], shortcut('paths', c.text.pathSettings, '#includePath'))}
                ${overviewGroup('memory', c.text.memorySettings, regions.length
                    ? regions.slice(0, 4).map(region => {
                        const size = region.fields.find(field => field.label === 'memorySize');
                        const value = size ? c.values[size.id] : undefined;
                        return overviewRow(region.name ?? c.text.memoryRegion, html`<code>${value || EMPTY_VALUE}</code>`);
                    })
                    : [overviewRow(c.text.memoryRegion, EMPTY_VALUE)],
                shortcut('memory', c.text.memorySettings, '#memory :is(input, textarea, select):enabled'))}
                ${overviewGroup('output', c.text.outputOptions, [
                    overviewRow(c.text.outputDirectory, html`<code>${outputDir || EMPTY_VALUE}</code>`),
                    overviewRow(c.text.outputName, outputName || EMPTY_VALUE),
                    overviewRow(c.text.hex, hex ? c.text.yes : c.text.no)
                ], shortcut('output', c.text.outputOptions, '#directory'))}
            </section>
        `;
    }
}
