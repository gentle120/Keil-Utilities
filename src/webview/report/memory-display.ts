import { html, nothing, type TemplateResult } from 'lit';
import { capacityWarning, reportMemorySourceKey, type MemoryRegion, type ReportData } from '../../report/protocol.js';
import { panelText } from '../shared/panel-text.js';
import { format } from '../shared/webview.js';
import { memoryBar } from '../shared/widgets.js';

type MemoryUsage = Omit<MemoryRegion, 'id'> & { chip?: number };

export function memorySourceLabel(data: ReportData): TemplateResult | typeof nothing {
    const key = reportMemorySourceKey(data);
    if (!key || data.memorySource === 'unavailable') return nothing;
    return html`<span class="ku-muted ku-memory-source">${panelText('memory-source', panelText(key))}</span>`;
}

export function memoryUnavailable(data: ReportData): string {
    return panelText(reportMemorySourceKey(data) ?? (data.memory ? 'no-map-data' : 'no-map'));
}

export function memoryUsageRegions({ memory, size, capacity }: ReportData): MemoryUsage[] {
    if (memory?.regions.length) return memory.regions.map(region => ({
        ...region, chip: region.id === 'rom' ? capacity?.flash : capacity?.ram
    }));
    if (size?.kind === 'arm') return [
        { label: 'Flash', used: size.flash, total: memory?.linkerLimits?.flash, chip: capacity?.flash, segments: [
            { label: 'Code', size: size.code }, { label: 'RO data', size: size.ro }, { label: 'RW data', size: size.rw }
        ] },
        { label: 'RAM', used: size.ram, total: memory?.linkerLimits?.ram, chip: capacity?.ram, segments: [
            { label: 'RW data', size: size.rw }, { label: 'ZI data', size: size.zi }
        ] }
    ];
    if (size?.kind === '8051') return [
        { label: 'CODE', used: size.code, segments: [] },
        { label: 'DATA', used: size.data, segments: [] },
        { label: 'XDATA', used: size.xdata, segments: [] }
    ];
    return [];
}

export function memoryUsageRow(region: MemoryUsage, showBar = false, threshold = 90): TemplateResult {
    const { label, used, delta, segments, chip } = region;
    const limit = region.total;
    const fallback = limit ?? chip;
    const total = fallback !== undefined && Number.isFinite(fallback) && fallback > 0 ? fallback : undefined;
    const separateLimit = limit !== undefined && (chip !== limit);
    const capacityLabel = separateLimit ? panelText('linker-limit') : panelText('capacity');
    const range = total === undefined ? format.bytes(used) : `${format.bytes(used)} / ${format.bytes(total)}`;
    const change = format.delta(delta);
    return html`
        <div class="ku-region-row">
            <div class="ku-memory-usage">
                <span class="ku-region-name">${label}</span>
                <span title=${total === undefined ? panelText('used') : `${panelText('used')} / ${capacityLabel}`}>${range}</span>
                ${total === undefined ? html`<span class="ku-muted">${panelText('no-capacity')}</span>`
                    : html`<strong class="ku-memory-percent">${format.percent(used, total)}</strong>`}
                ${change ? html`<span class="ku-memory-delta ku-delta-${change.tone}" title=${panelText('delta')}>${change.text}</span>` : nothing}
                ${separateLimit ? html`<span class="ku-muted">${panelText('linker-limit')}</span>` : nothing}
                ${separateLimit && chip ? html`<span class="ku-muted">${panelText('chip-capacity')} ${format.bytes(chip)}</span>` : nothing}
                ${capacityWarning(used, total, threshold) ? html`<strong class="ku-capacity-warning">
                    <span class="codicon codicon-warning" aria-hidden="true"></span>${panelText('capacity-warning', threshold)}
                </strong>` : nothing}
            </div>
            ${showBar ? memoryBar(used, total, segments) : nothing}
        </div>
    `;
}
