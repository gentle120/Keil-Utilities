import { html, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { DisplayedReport } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, card, kv, phaseStrip, table } from '../../shared/widgets.js';
import { format } from '../../shared/webview.js';
import { buildDisplay } from '../build-display.js';
import { memoryUsageRegions, memoryUsageRow } from '../memory-display.js';

@customElement('ku-report-overview')
export class OverviewPage extends KuLitElement {
    @property({ attribute: false }) data!: DisplayedReport;
    @property({ type: Boolean }) rebuilding = false;
    @state() private requested = false;

    override updated(changed: PropertyValues): void {
        if (changed.has('data') || (changed.has('rebuilding') && !this.rebuilding)) {
            this.requested = false;
        }
    }

    private requestRebuild(): void {
        if (this.requested || this.rebuilding || this.data.build.result === 'running') return;
        this.requested = true;
        this.postCommand('rebuild', { reportId: this.data.reportId });
    }

    override render(): TemplateResult {
        const data = this.data;
        return html`
            <div class="ku-page ku-overview">
                ${this.buildAttributes()}
                ${this.buildAndOutputs()}
                ${this.memorySummary()}
                ${this.recentDiagnostics()}
                ${this.topModules()}
                ${data.phases.length ? card(`${panelText('phase-compile')} · ${panelText('elapsed')}`, phaseStrip(data.phases)) : nothing}
                ${data.notes.length ? card(panelText('notes'), html`
                    <ul class="ku-list">
                        ${data.notes.map(note => html`<li class="ku-list-item ku-muted">${note}</li>`)}
                    </ul>
                `) : nothing}
            </div>
        `;
    }

    private buildAttributes(): TemplateResult {
        const { project, build } = this.data;
        return html`
            <section class="ku-workbench-section ku-report-card ku-report-attributes" aria-labelledby="ku-report-attributes">
                <h2 id="ku-report-attributes" class="ku-workbench-section-title">${panelText('buildAttributes')}</h2>
                <div class="ku-report-facts">
                    ${kv(panelText('project'), project.name)}
                    ${kv(panelText('target'), project.target)}
                    ${kv(panelText('device'), project.device ?? panelText('unknown'))}
                    ${kv(panelText('toolchain'), project.toolchain)}
                    ${build.compiler && build.compiler !== project.toolchain ? kv(panelText('compiler'), build.compiler) : nothing}
                </div>
            </section>
        `;
    }

    private buildAndOutputs(): TemplateResult {
        const { build, outputDirectory, listingDirectory, artifacts, units, diagnostics } = this.data;
        const display = buildDisplay(build);
        const primary = artifacts.find(artifact => artifact.primary);
        const hasCounts = build.hasTotals || diagnostics.length > 0;
        const rebuilding = this.rebuilding || this.requested || build.result === 'running';
        return html`
            <section class="ku-workbench-section ku-report-card ku-report-build" aria-labelledby="ku-report-build">
                <h2 id="ku-report-build" class="ku-workbench-section-title">${panelText('buildOutputs')}</h2>
                <div class="ku-report-facts">
                    <div class="ku-conclusion">
                        ${kv(panelText('result'), html`
                            <span role="status">${badge(panelText(display.result), display.tone)}</span>
                        `)}
                        <button type="button" class="ku-button ku-button-primary" title=${panelText('rebuild')}
                            ?disabled=${rebuilding} aria-busy=${String(rebuilding)}
                            @click=${() => this.requestRebuild()}>
                            <span class="codicon codicon-tools" aria-hidden="true"></span> ${panelText('rebuild')}
                        </button>
                    </div>
                    ${kv(panelText('errors'), hasCounts || build.errors > 0 ? build.errors : '—')}
                    ${kv(panelText('warnings'), hasCounts || build.warnings > 0 ? build.warnings : '—')}
                    ${units.length ? kv(panelText('units-title'), units.length) : nothing}
                    ${build.elapsedMs !== undefined ? kv(panelText('elapsed'), format.duration(build.elapsedMs)) : nothing}
                    ${build.at !== undefined ? kv(panelText('built'), format.date(build.at)) : nothing}
                    ${kv(panelText('outputDirectory'), outputDirectory)}
                    ${listingDirectory !== outputDirectory ? kv(panelText('listingDirectory'), listingDirectory) : nothing}
                    ${primary ? kv(panelText('artifacts-primary'), primary.name) : nothing}
                </div>
            </section>
        `;
    }

    private memorySummary(): TemplateResult {
        const regions = memoryUsageRegions(this.data);
        return html`
            <section class="ku-workbench-section ku-report-card ku-report-memory-summary" aria-labelledby="ku-report-memory-summary">
                <div class="ku-memory-heading">
                    <h2 id="ku-report-memory-summary" class="ku-workbench-section-title">${panelText('memory')}</h2>
                    ${regions.length ? html`<span class="ku-muted">${panelText('used')} / ${panelText('capacity')}</span>` : nothing}
                </div>
                ${regions.length ? html`
                    <div class="ku-region-list">
                        ${regions.map(region => memoryUsageRow(region, true))}
                    </div>
                ` : html`<p class="ku-muted no-margin">${panelText(this.data.memory ? 'no-map-data' : 'no-map')}</p>`}
            </section>
        `;
    }

    private topModules(): TemplateResult | typeof nothing {
        const modules = [...(this.data.memory?.modules ?? [])].sort((a, b) => b.total - a.total).slice(0, 5);
        if (!modules.length) return nothing;
        return card(panelText('table-module'), table(
            [panelText('table-module'), panelText('table-total'), panelText('delta')],
            modules.map(module => {
                const delta = format.delta(module.delta);
                return [
                    module.name,
                    format.bytes(module.total),
                    delta ? html`<span class="ku-delta ku-delta-${delta.tone}">${delta.text}</span>` : '—'
                ];
            }),
            'ku-module-table'
        ));
    }

    private recentDiagnostics(): TemplateResult | typeof nothing {
        const recent = this.data.diagnostics.slice(0, 4);
        if (!recent.length) return nothing;
        return card(panelText('diagnostics'), html`
            <div class="ku-section-head">
                <span class="ku-muted">${this.data.diagnostics.length} ${panelText('diagnostics')}</span>
                <button type="button" class="ku-button" @click=${() => this.openDiagnostics()}>
                    ${panelText('diagnostics-filter')}
                </button>
            </div>
            <ul class="ku-list">
                ${recent.map(diagnostic => html`
                    <li>
                        <button type="button" class="ku-list-item ku-list-button ku-sev-${diagnostic.severity}"
                            @click=${() => this.postCommand('open', {
                                reportId: this.data.reportId, path: diagnostic.file, line: diagnostic.line, column: diagnostic.column
                            })}>
                            <span class="ku-diag-loc">${diagnostic.displayFile}:${diagnostic.line}</span>
                            <span class="ku-diag-msg">${diagnostic.message}</span>
                        </button>
                    </li>
                `)}
            </ul>
        `);
    }

    private openDiagnostics(): void {
        this.dispatchEvent(new CustomEvent('report-tab', { detail: 'diagnostics', bubbles: true, composed: true }));
    }
}
