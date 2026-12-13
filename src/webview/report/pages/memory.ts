import { html, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { guard } from 'lit/directives/guard.js';
import type { MemoryNode, MemoryRegion, ReportData } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { emptyState } from '../../shared/widgets.js';
import type { SunburstRoot } from '../components/memory-sunburst.js';
import '../components/memory-sunburst.js';
import type { TreeEntry } from '../components/memory-tree.js';
import '../components/memory-tree.js';
import { memorySourceLabel, memoryUnavailable, memoryUsageRegions, memoryUsageRow } from '../memory-display.js';
import { remember, viewState } from '../view-state.js';

type Mode = 'all' | 'ram' | 'rom';

@customElement('ku-report-memory')
export class MemoryPage extends KuLitElement {
    @property({ attribute: false }) data!: ReportData;
    @state() private mode: Mode = viewState().mode ?? 'all';
    @state() private query = viewState().query ?? '';
    @state() private selected = '';

    protected override willUpdate(changed: PropertyValues<this>): void {
        if (!changed.has('data') || !this.selected) return;
        const previous = changed.get('data');
        const project = this.data.project;
        const containsSelection = (nodes: MemoryNode[], prefix: string): boolean => nodes.some(node => {
            const key = `${prefix}/${node.name}`;
            return key === this.selected ||
                (this.selected.startsWith(`${key}/`) && !!node.children && containsSelection(node.children, key));
        });
        if (previous?.project.path !== project.path || previous.project.target !== project.target || !this.data.memory ||
            !this.roots().some(root => containsSelection(root.children ?? [], `/${root.region}`))) this.selected = '';
    }

    private roots(): SunburstRoot[] {
        const memory = this.data.memory!;
        if (this.mode === 'all') {
            return memory.regions.map(region => ({
                name: region.label, size: region.used, region: region.id,
                children: region.id === 'rom' ? memory.nodes.rom : memory.nodes.ram
            }));
        }
        const region = memory.regions.find(candidate => candidate.id === this.mode);
        return [{
            name: this.mode === 'rom' ? 'Flash' : 'RAM',
            size: region?.used ?? 0,
            region: this.mode,
            children: this.mode === 'rom' ? memory.nodes.rom : memory.nodes.ram
        }];
    }

    private onTabKey(event: KeyboardEvent, current: Mode): void {
        const order: Mode[] = ['all', 'ram', 'rom'];
        const index = order.indexOf(current);
        let next = index;
        switch (event.key) {
            case 'ArrowRight': next = (index + 1) % order.length; break;
            case 'ArrowLeft': next = (index - 1 + order.length) % order.length; break;
            case 'Home': next = 0; break;
            case 'End': next = order.length - 1; break;
            default: return;
        }
        event.preventDefault();
        this.mode = order[next];
        remember({ mode: this.mode });
        this.selected = '';
        requestAnimationFrame(() => this.querySelector<HTMLElement>(`#ku-memory-tab-${order[next]}`)?.focus());
    }

    private activeRegions(): MemoryRegion[] {
        const regions = this.data.memory!.regions;
        return this.mode === 'all' ? regions : regions.filter(region => region.id === this.mode);
    }

    private entries(regions: MemoryRegion[]): TreeEntry[] {
        const memory = this.data.memory!;
        return regions.flatMap(region =>
            (region.id === 'rom' ? memory.nodes.rom : memory.nodes.ram).map(node => ({ node, region: region.id })));
    }

    private capacities(regions: ReturnType<typeof memoryUsageRegions>): TemplateResult | typeof nothing {
        return regions.length ? html`
            <div class="ku-memory-capacities">${regions.map(region => memoryUsageRow(region, false, this.data.capacityWarningPercent))}</div>
        ` : nothing;
    }

    override render(): TemplateResult {
        const heading = html`
            <header class="ku-memory-head">
                <h2 id="ku-memory-heading" class="ku-memory-title">${panelText('memory-title')}</h2>
                ${memorySourceLabel(this.data)}
            </header>
        `;
        if (!this.data.memory?.regions.length) {
            const usage = memoryUsageRegions(this.data);
            const hint = this.data.listingIssue === 'missing' ? panelText('enable-listing') : undefined;
            return html`
                <div class="ku-page ku-memory">
                    <section class="ku-memory-card" aria-labelledby="ku-memory-heading">
                        ${heading}
                        ${this.capacities(usage)}
                        <div class="ku-memory-empty">
                            ${usage.length ? emptyState(panelText('noMemoryBreakdown')) : emptyState(memoryUnavailable(this.data), hint)}
                        </div>
                    </section>
                </div>
            `;
        }
        const regions = this.activeRegions();
        const options: [Mode, string][] = [['all', panelText('memory-all')], ['ram', 'RAM'], ['rom', 'Flash']];
        return html`
            <div class="ku-page ku-memory">
                <section class="ku-memory-card" aria-labelledby="ku-memory-heading">
                    ${heading}
                    <div class="ku-memory-toolbar">
                    <div class="ku-tabs" role="tablist" aria-label=${panelText('memory-mode')}>
                        ${options.map(([value, label]) => html`
                            <button type="button" role="tab"
                                id="ku-memory-tab-${value}"
                                aria-controls="ku-memory-panel"
                                tabindex=${this.mode === value ? '0' : '-1'}
                                class="ku-tab${this.mode === value ? ' ku-tab-active' : ''}"
                                aria-selected=${String(this.mode === value)}
                                @click=${() => { this.mode = value; this.selected = ''; remember({ mode: value }); }}
                                @keydown=${(event: KeyboardEvent) => this.onTabKey(event, value)}
                            >${label}</button>
                        `)}
                    </div>
                    <label class="ku-memory-search">
                        <span class="codicon codicon-search" aria-hidden="true"></span>
                        <input type="search" class="ku-search" aria-label=${panelText('search')} placeholder=${panelText('search')}
                            title=${panelText('searchListOnly')}
                            .value=${this.query}
                            @input=${(event: Event) => {
                                this.query = (event.target as HTMLInputElement).value;
                                remember({ query: this.query });
                            }}>
                    </label>
                </div>
                    ${this.capacities(memoryUsageRegions({ ...this.data, memory: { ...this.data.memory, regions } }))}
                    <div class="ku-memory-layout" id="ku-memory-panel" role="tabpanel" aria-labelledby="ku-memory-tab-${this.mode}">
                        <div class="ku-sunburst-card">
                            <ku-memory-sunburst
                                flat
                                .roots=${guard([this.data.memory, this.mode], () => this.roots())}
                                selected=${this.selected}
                                @arc-select=${(event: CustomEvent<{ key: string; toggle: boolean }>) => {
                                    const { key, toggle } = event.detail;
                                    this.selected = toggle && this.selected === key ? '' : key;
                                }}
                            ></ku-memory-sunburst>
                        </div>
                        <div class="ku-tree-card">
                            <ku-memory-tree
                                .entries=${guard([this.data.memory, this.mode], () => this.entries(regions))}
                                query=${this.query.toLowerCase()}
                                selected=${this.selected}
                                @row-select=${(event: CustomEvent<{ key: string }>) => { this.selected = event.detail.key; }}
                            ></ku-memory-tree>
                        </div>
                    </div>
                </section>
            </div>
        `;
    }
}
