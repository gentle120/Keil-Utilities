/**
 * Shared Lit widgets for the editor-area panels. Template helpers (not custom
 * elements) so they compose naturally inside page templates and keep the ku-
 * class names the panel stylesheets already target.
 */
import { html, nothing, type TemplateResult } from 'lit';
import type { BuildPhase, MemorySegment } from '../../report/protocol.js';
import { format } from './webview.js';
import { panelText } from './panel-text.js';

export type Tone = 'ok' | 'warn' | 'err' | 'busy' | 'muted';

export function card(title: string, ...children: unknown[]): TemplateResult {
    return html`
        <section class="ku-card ku-report-card">
            <h2 class="ku-card-title">${title}</h2>
            ${children}
        </section>
    `;
}

export function emptyState(message: string, hint?: string): TemplateResult {
    return html`
        <div class="empty-state">
            <div class="empty-state-icon"><span class="codicon codicon-inbox" aria-hidden="true"></span></div>
            <p class="empty-state-title">${message}</p>
            ${hint ? html`<p class="help-text">${hint}</p>` : nothing}
        </div>
    `;
}

export function badge(text: string, tone: Tone): TemplateResult {
    return html`<span class="ku-badge ku-badge-${tone}">${text}</span>`;
}

export function kv(label: string, value: unknown, tone?: 'up' | 'down' | 'flat'): TemplateResult {
    return html`
        <div class="ku-kv">
            <span class="ku-kv-label">${label}</span>
            <span class="ku-kv-value${tone ? ` ku-delta-${tone}` : ''}">${value}</span>
        </div>
    `;
}

export function statTile(value: string, label: string, tone?: 'ok' | 'warn' | 'err'): TemplateResult {
    return html`
        <div class="ku-stat${tone ? ` ku-stat-${tone}` : ''}">
            <span class="ku-stat-value">${value}</span>
            <span class="ku-stat-label">${label}</span>
        </div>
    `;
}

export function memoryBar(used: number, total: number | undefined, segments: MemorySegment[]): TemplateResult | typeof nothing {
    const parts = segments.filter(segment => segment.size > 0);
    if (total === undefined && !parts.length) return nothing;
    const free = total === undefined ? 0 : Math.max(0, total - used);
    const freeLabel = free > 0 ? `${panelText('memory-free')} ${format.bytes(free)}` : '';
    return html`
        <div class="ku-bar-wrap">
            ${total === undefined ? nothing : html`
                <div class="ku-bar" aria-hidden="true" title=${freeLabel}>
                    ${(parts.length ? parts : [{ label: panelText('used'), size: used }]).map((segment, index) => html`
                        <span class="ku-bar-seg ku-bar-seg-${index % 8}"
                            style="width:${(segment.size / Math.max(total, used)) * 100}%"
                            title="${segment.label}: ${format.bytes(segment.size)} (${format.percent(segment.size, total)})"></span>
                    `)}
                </div>
            `}
            ${parts.length ? html`
                <div class="ku-legend">
                    ${parts.map((segment, index) => html`
                        <span class="ku-legend-item">
                            <span class="ku-swatch ku-bar-seg-${index % 8}" aria-hidden="true"></span>
                            ${segment.label} ${format.bytes(segment.size)}
                        </span>
                    `)}
                    ${freeLabel ? html`
                        <span class="ku-legend-item">
                            <span class="ku-swatch ku-bar-free" aria-hidden="true"></span>
                            ${freeLabel}
                        </span>
                    ` : nothing}
                </div>
            ` : nothing}
        </div>
    `;
}

export function phaseStrip(phases: BuildPhase[]): TemplateResult {
    return html`
        <ol class="ku-phases">
            ${phases.map(phase => html`
                <li class="ku-phase ku-phase-${phase.status}">
                    <span class="ku-phase-dot"></span>
                    <span class="ku-phase-label">${panelText(`phase-${phase.id}`)}</span>
                    <span class="ku-phase-time">${phase.durationMs ? format.duration(phase.durationMs) : '—'}</span>
                </li>
            `)}
        </ol>
    `;
}

export function table(headers: string[], rows: unknown[][], className = ''): TemplateResult {
    return html`
        <div class="ku-table-wrap">
            <table class="ku-table ${className}">
                <thead><tr>${headers.map(header => html`<th scope="col">${header}</th>`)}</tr></thead>
                <tbody>
                    ${rows.map(cells => html`<tr>${cells.map(cell => html`<td>${cell}</td>`)}</tr>`)}
                </tbody>
            </table>
        </div>
    `;
}
