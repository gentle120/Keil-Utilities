import { html, nothing, type TemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { ReportData } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { badge, card, emptyState, memoryBar, phaseStrip } from '../../shared/widgets.js';
import { format } from '../../shared/webview.js';

@customElement('ku-report-overview')
export class OverviewPage extends KuLitElement {
    @property({ attribute: false }) data!: ReportData;

    override render(): TemplateResult {
        const data = this.data;
        const build = data.build;
        const tone = build.result === 'success' ? 'ok' : build.result === 'warnings' ? 'warn' : build.result === 'failed' ? 'err' : 'muted';
        const delta = (value: number | undefined) => format.delta(value);
        return html`
            <div class="ku-page ku-overview">
                ${card(panelText('result'), html`
                    <div class="ku-result-row">
                        ${badge(panelText(build.result), tone)}
                        <span class="ku-muted">${build.errors} ${panelText('errors')} · ${build.warnings} ${panelText('warnings')}</span>
                        ${build.elapsedMs ? html`<span class="ku-muted">${panelText('elapsed')} ${format.duration(build.elapsedMs)}</span>` : nothing}
                        ${build.at ? html`<span class="ku-muted">${panelText('built')} ${format.date(build.at)}</span>` : nothing}
                    </div>
                    <div class="ku-meta-row">
                        <span class="ku-meta">${panelText('target')} ${data.project.name} / ${data.project.target}</span>
                        ${build.compiler ? html`<span class="ku-meta">${panelText('compiler')} ${build.compiler}</span>` : nothing}
                    </div>
                `)}
                ${data.memory ? html`
                    ${data.memory.regions.map((region, index) => {
                        const change = delta(region.delta);
                        return html`
                            <section class="ku-card ku-region-${region.id}" style="--ku-region-index:${index}">
                                <h2 class="ku-card-title">${region.label} · ${format.bytes(region.used)}${region.total ? ` / ${format.bytes(region.total)}` : ''}</h2>
                                ${memoryBar(region.segments, region.total)}
                                <div class="ku-meta-row">
                                    <span class="ku-meta">${panelText('used')} ${format.bytes(region.used)}${region.total ? ` (${format.percent(region.used, region.total)})` : ''}</span>
                                    <span class="ku-meta">${panelText('capacity')} ${region.total ? format.bytes(region.total) : panelText('no-capacity')}</span>
                                    ${change ? html`<span class="ku-meta ku-delta-${change.tone}">${panelText('delta')} ${change.text}</span>` : nothing}
                                </div>
                            </section>
                        `;
                    })}
                    ${this.topModules()}
                ` : card(panelText('memory'), emptyState(panelText('no-map'), panelText('enable-listing')))}
                ${card(`${panelText('phase-compile')} · ${panelText('elapsed')}`, phaseStrip(data.phases))}
                ${this.recentDiagnostics()}
                ${data.notes.length ? card(panelText('notes'), html`
                    <ul class="ku-list">
                        ${data.notes.map(note => html`<li class="ku-list-item ku-muted">${note}</li>`)}
                    </ul>
                `) : nothing}
            </div>
        `;
    }

    private topModules(): TemplateResult | typeof nothing {
        const modules = [...(this.data.memory?.modules ?? [])].sort((a, b) => b.total - a.total).slice(0, 10);
        if (!modules.length) return nothing;
        return card(panelText('table-module'), html`
            <div class="ku-chip-row">
                ${modules.map(module => html`<span class="ku-chip">${module.name} · ${format.bytes(module.total)}</span>`)}
            </div>
        `);
    }

    private recentDiagnostics(): TemplateResult | typeof nothing {
        const recent = this.data.diagnostics.slice(0, 4);
        if (!recent.length) return nothing;
        return card(panelText('diagnostics'), html`
            <ul class="ku-list">
                ${recent.map(diagnostic => html`
                    <li class="ku-list-item ku-sev-${diagnostic.severity}"
                        @click=${() => this.postCommand('open', { path: diagnostic.file, line: diagnostic.line, column: diagnostic.column })}>
                        <span class="ku-diag-loc">${diagnostic.displayFile}:${diagnostic.line}</span>
                        <span class="ku-diag-msg">${diagnostic.message}</span>
                    </li>
                `)}
            </ul>
        `);
    }
}
