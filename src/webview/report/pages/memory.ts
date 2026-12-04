import { html, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { ReportData } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { card, emptyState } from '../../shared/widgets.js';
import type { SunburstRoot } from '../components/memory-sunburst.js';
import '../components/memory-sunburst.js';
import type { TreeEntry } from '../components/memory-tree.js';
import '../components/memory-tree.js';

type Mode = 'all' | 'ram' | 'rom';

@customElement('ku-report-memory')
export class MemoryPage extends KuLitElement {
    @property({ attribute: false }) data!: ReportData;
    @state() private mode: Mode = 'all';
    @state() private query = '';
    @state() private selected = '';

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

    private entries(): TreeEntry[] {
        const memory = this.data.memory!;
        const regions = this.mode === 'all' ? memory.regions : memory.regions.filter(region => region.id === this.mode);
        return regions.flatMap(region =>
            (region.id === 'rom' ? memory.nodes.rom : memory.nodes.ram).map(node => ({ node, region: region.id })));
    }

    override render(): TemplateResult {
        if (!this.data.memory) {
            return html`<div class="ku-page ku-memory">${card(panelText('memory'), emptyState(panelText('no-map'), panelText('enable-listing')))}</div>`;
        }
        const options: [Mode, string][] = [['all', panelText('memory-all')], ['ram', 'RAM'], ['rom', 'Flash']];
        return html`
            <div class="ku-page ku-memory">
                ${card(panelText('memory-title'), html`
                    <div class="ku-memory-toolbar">
                        <div class="ku-tabs" role="tablist">
                            ${options.map(([value, label]) => html`
                                <button type="button" role="tab"
                                    class="ku-tab${this.mode === value ? ' ku-tab-active' : ''}"
                                    aria-selected=${String(this.mode === value)}
                                    @click=${() => { this.mode = value; this.selected = ''; }}
                                >${label}</button>
                            `)}
                        </div>
                        <input type="search" class="ku-search" placeholder=${panelText('search')}
                            @input=${(event: Event) => { this.query = (event.target as HTMLInputElement).value.toLowerCase(); }}>
                    </div>
                `)}
                <div class="ku-memory-layout">
                    <div class="ku-sunburst-card">
                        <ku-memory-sunburst
                            .roots=${this.roots()}
                            selected=${this.selected}
                            @arc-select=${(event: CustomEvent<{ key: string }>) => {
                                this.selected = this.selected === event.detail.key ? '' : event.detail.key;
                            }}
                            @arc-drill=${(event: CustomEvent<{ key: string }>) => { this.selected = event.detail.key; }}
                        ></ku-memory-sunburst>
                    </div>
                    <div class="ku-tree-card">
                        <ku-memory-tree
                            .entries=${this.entries()}
                            query=${this.query}
                            selected=${this.selected}
                            @row-select=${(event: CustomEvent<{ key: string }>) => { this.selected = event.detail.key; }}
                        ></ku-memory-tree>
                    </div>
                </div>
            </div>
        `;
    }
}
