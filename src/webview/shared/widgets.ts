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
        <section class="ku-card">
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

/** Stacked bar. Segments smaller than 10% of the bar do not print their
 *  percentage, matching the Zephyr IDE look. */
export function memoryBar(segments: MemorySegment[], total: number | undefined): TemplateResult {
    const sum = segments.reduce((value, segment) => value + segment.size, 0) || 1;
    const denominator = total && total > 0 ? total : sum;
    return html`
        <div class="ku-bar-wrap">
            <div class="ku-bar">
                ${segments.map((segment, index) => {
                    const share = segment.size / denominator;
                    return html`
                        <span
                            class="ku-bar-seg ku-bar-seg-${index % 8}"
                            style="width:${Math.max(0.4, share * 100)}%"
                            title="${segment.label}: ${format.bytes(segment.size)} (${format.percent(segment.size, denominator)})"
                        >${share >= 0.1 ? `${Math.round(share * 100)}%` : nothing}</span>
                    `;
                })}
                ${total && total > sum ? html`
                    <span
                        class="ku-bar-free"
                        style="width:${((total - sum) / total) * 100}%"
                        title="Free: ${format.bytes(Math.max(0, total - sum))}"
                    ></span>
                ` : nothing}
            </div>
            <div class="ku-legend">
                ${segments.map((segment, index) => html`
                    <span class="ku-legend-item">
                        <span class="ku-swatch ku-bar-seg-${index % 8}"></span>
                        ${segment.label} ${format.bytes(segment.size)}
                    </span>
                `)}
                ${total && total > sum ? html`
                    <span class="ku-legend-item">
                        <span class="ku-swatch ku-bar-free"></span>
                        Free ${format.bytes(total - sum)}
                    </span>
                ` : nothing}
            </div>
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
                <thead><tr>${headers.map(header => html`<th>${header}</th>`)}</tr></thead>
                <tbody>
                    ${rows.map(cells => html`<tr>${cells.map(cell => html`<td>${cell}</td>`)}</tr>`)}
                </tbody>
            </table>
        </div>
    `;
}
