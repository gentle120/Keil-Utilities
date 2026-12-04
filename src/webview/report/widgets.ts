import { append, element, format } from '../shared/webview.js';
import type { MemorySegment, ReportData } from '../../report/protocol.js';

export type Translator = (key: string) => string;

export function card(title: string, ...children: (Node | string | undefined)[]): HTMLElement {
    const section = element('section', 'ku-card');
    section.appendChild(element('h2', 'ku-card-title', title));
    append(section, ...children);
    return section;
}

export function emptyState(message: string, hint?: string): HTMLElement {
    const node = element('div', 'empty-state');
    node.appendChild(element('div', 'empty-state-icon', '○'));
    node.appendChild(element('p', 'empty-state-title', message));
    if (hint) node.appendChild(element('p', 'help-text', hint));
    return node;
}

export function statusBadge(text: string, tone: 'ok' | 'warn' | 'err' | 'busy' | 'muted'): HTMLElement {
    return element('span', `ku-badge ku-badge-${tone}`, text);
}

export function kv(label: string, value: string, tone?: 'up' | 'down' | 'flat'): HTMLElement {
    const row = element('div', 'ku-kv');
    row.appendChild(element('dt', 'ku-kv-label', label));
    row.appendChild(element('dd', `ku-kv-value${tone ? ` ku-delta-${tone}` : ''}`, value));
    return row;
}

/** Stacked bar used by the overview and the memory page. Segments smaller than
 *  10% of the bar do not print their percentage, matching the Zephyr IDE look. */
export function memoryBar(_data: ReportData, segments: MemorySegment[], total: number | undefined): HTMLElement {
    const wrap = element('div', 'ku-bar-wrap');
    const bar = element('div', 'ku-bar');
    const sum = segments.reduce((value, segment) => value + segment.size, 0) || 1;
    const denominator = total && total > 0 ? total : sum;
    segments.forEach((segment, index) => {
        const part = element('span', `ku-bar-seg ku-bar-seg-${index % 8}`);
        const share = segment.size / denominator;
        part.style.width = `${Math.max(0.4, share * 100)}%`;
        if (share >= 0.1) part.textContent = `${Math.round(share * 100)}%`;
        part.title = `${segment.label}: ${format.bytes(segment.size)} (${format.percent(segment.size, denominator)})`;
        bar.appendChild(part);
    });
    if (total && total > sum) {
        const free = element('span', 'ku-bar-free');
        free.style.width = `${((total - sum) / total) * 100}%`;
        free.title = `Free: ${format.bytes(Math.max(0, total - sum))}`;
        bar.appendChild(free);
    }
    wrap.appendChild(bar);
    const legend = element('div', 'ku-legend');
    segments.forEach((segment, index) => {
        const item = element('span', 'ku-legend-item');
        const swatch = element('span', `ku-swatch ku-bar-seg-${index % 8}`);
        item.appendChild(swatch);
        item.appendChild(document.createTextNode(`${segment.label} ${format.bytes(segment.size)}`));
        legend.appendChild(item);
    });
    if (total && total > sum) {
        const item = element('span', 'ku-legend-item');
        item.appendChild(element('span', 'ku-swatch ku-bar-free'));
        item.appendChild(document.createTextNode(`Free ${format.bytes(total - sum)}`));
        legend.appendChild(item);
    }
    wrap.appendChild(legend);
    return wrap;
}

export function phaseStrip(data: ReportData, t: Translator): HTMLElement {
    const strip = element('ol', 'ku-phases');
    for (const phase of data.phases) {
        const item = element('li', `ku-phase ku-phase-${phase.status}`);
        const label = t(`phase-${phase.id}`);
        item.appendChild(element('span', 'ku-phase-dot'));
        item.appendChild(element('span', 'ku-phase-label', label));
        item.appendChild(element('span', 'ku-phase-time', phase.durationMs ? format.duration(phase.durationMs) : '—'));
        strip.appendChild(item);
    }
    return strip;
}

export function table(headers: string[], rows: (Node | string)[][], className = ''): HTMLElement {
    const node = element('table', `ku-table ${className}`.trim());
    const head = element('thead');
    const headRow = element('tr');
    for (const header of headers) headRow.appendChild(element('th', undefined, header));
    head.appendChild(headRow);
    const body = element('tbody');
    for (const cells of rows) {
        const row = element('tr');
        for (const cell of cells) {
            const td = element('td');
            append(td, cell);
            row.appendChild(td);
        }
        body.appendChild(row);
    }
    node.appendChild(head);
    node.appendChild(body);
    const wrap = element('div', 'ku-table-wrap');
    wrap.appendChild(node);
    return wrap;
}
