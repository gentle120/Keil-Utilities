/*
 * SPDX-License-Identifier: Apache-2.0
 * Derived from Zephyr IDE (https://github.com/mylonics/zephyr-ide),
 * src/panels/dashboard_view/components/memory/memory-tree-table.ts,
 * Apache License 2.0. Modified for Keil Utilities: ku- grid classes instead of
 * tt-, keil MemoryNode entries, region pills, delta badges and the original
 * keil click/keyboard semantics. Full license text:
 * LICENSES/Zephyr-IDE-Apache-2.0.txt.
 */
import { html, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { MemoryNode } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { format } from '../../shared/webview.js';

export interface TreeEntry {
    node: MemoryNode;
    region: 'ram' | 'rom';
}

type SortKey = 'name' | 'size' | 'percent';
type SortDir = 'asc' | 'desc';

interface FlatRow {
    key: string;
    node: MemoryNode;
    depth: number;
    region: 'ram' | 'rom';
    hasChildren: boolean;
    expanded: boolean;
}

function sortNodes(nodes: MemoryNode[], key: SortKey, dir: SortDir): MemoryNode[] {
    const factor = dir === 'asc' ? 1 : -1;
    const compare = key === 'name'
        ? (a: MemoryNode, b: MemoryNode) => a.name.localeCompare(b.name)
        : (a: MemoryNode, b: MemoryNode) => a.size - b.size;
    return [...nodes].sort((a, b) => factor * compare(a, b));
}

function ancestorKeys(key: string): string[] {
    const parts = key.split('/').filter(Boolean);
    const keys: string[] = [];
    let path = '';
    for (const part of parts.slice(0, -1)) {
        path += `/${part}`;
        keys.push(path);
    }
    return keys;
}

function cssEscape(value: string): string {
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(value)
        : value.replace(/(["\\])/g, '\\$1');
}

@customElement('ku-memory-tree')
export class MemoryTree extends KuLitElement {
    @property({ attribute: false }) entries: TreeEntry[] = [];
    @property() query = '';
    @property() selected = '';

    @state() private sortKey: SortKey = 'size';
    @state() private sortDir: SortDir = 'desc';
    @state() private expanded: Set<string> = new Set();
    private initialized = false;

    protected override updated(changed: PropertyValues): void {
        if (!this.initialized && this.entries.length) {
            this.initialized = true;
            this.expanded = new Set(this.entries.map(entry => `/${entry.region}/${entry.node.name}`));
        }
        if (changed.has('selected') && this.selected) {
            // Auto-expand ancestors so the selected row is visible, then scroll
            // it into view. Filtered rows are already visible without opening
            // their ancestors in the unfiltered tree.
            if (!this.query) {
                const expanded = new Set(this.expanded);
                for (const key of ancestorKeys(this.selected)) expanded.add(key);
                if (expanded.size !== this.expanded.size) this.expanded = expanded;
            }
            requestAnimationFrame(() => {
                const row = this.querySelector<HTMLElement>(`[data-key="${cssEscape(this.selected)}"]`);
                row?.scrollIntoView({ block: 'nearest' });
            });
        }
    }

    private toggleExpand(row: FlatRow): void {
        if (this.query || !row.hasChildren) return;
        const next = new Set(this.expanded);
        if (next.has(row.key)) next.delete(row.key); else next.add(row.key);
        this.expanded = next;
    }

    private setSort(key: SortKey): void {
        if (this.sortKey === key) {
            this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
            this.sortKey = key;
            this.sortDir = key === 'name' ? 'asc' : 'desc';
        }
    }

    private flatten(): FlatRow[] {
        const query = this.query;
        const matching = query ? new Map<MemoryNode, boolean>() : undefined;
        const subtreeMatches = (node: MemoryNode): boolean => {
            if (!matching) return true;
            const cached = matching.get(node);
            if (cached !== undefined) return cached;
            const matches = node.name.toLowerCase().includes(query) || (node.children ?? []).some(subtreeMatches);
            matching.set(node, matches);
            return matches;
        };
        const rows: FlatRow[] = [];
        const walk = (node: MemoryNode, depth: number, region: 'ram' | 'rom', path: string): void => {
            if (!subtreeMatches(node)) return;
            const key = `${path}/${node.name}`;
            const children = query ? node.children?.filter(subtreeMatches) : node.children;
            const hasChildren = !!children?.length;
            const expanded = hasChildren && (!!query || this.expanded.has(key));
            rows.push({ key, node, depth, region, hasChildren, expanded });
            if (expanded && children) {
                for (const child of sortNodes(children, this.sortKey, this.sortDir)) {
                    walk(child, depth + 1, region, key);
                }
            }
        };
        const factor = this.sortDir === 'asc' ? 1 : -1;
        const compare = this.sortKey === 'name'
            ? (a: TreeEntry, b: TreeEntry) => a.node.name.localeCompare(b.node.name)
            : (a: TreeEntry, b: TreeEntry) => a.node.size - b.node.size;
        for (const entry of [...this.entries].sort((a, b) => factor * compare(a, b))) {
            walk(entry.node, 0, entry.region, `/${entry.region}`);
        }
        return rows;
    }

    private onRowClick(row: FlatRow, event: MouseEvent): void {
        const target = event.target as HTMLElement;
        if (target.classList.contains('ku-tree-toggle') || target.classList.contains('ku-tree-label')) {
            this.toggleExpand(row);
        }
        this.dispatchEvent(new CustomEvent('row-select', { detail: { key: row.key }, bubbles: true }));
    }

    private onKeydown(event: KeyboardEvent, row: FlatRow, rows: FlatRow[]): void {
        const index = rows.indexOf(row);
        switch (event.key) {
            case 'Enter':
            case ' ':
                event.preventDefault();
                this.toggleExpand(row);
                this.dispatchEvent(new CustomEvent('row-select', { detail: { key: row.key }, bubbles: true }));
                return;
            case 'ArrowDown':
            case 'ArrowUp': {
                event.preventDefault();
                const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
                if (next) {
                    this.dispatchEvent(new CustomEvent('row-select', { detail: { key: next.key }, bubbles: true }));
                    requestAnimationFrame(() => {
                        this.querySelector<HTMLElement>(`[data-key="${cssEscape(next.key)}"]`)?.focus();
                    });
                }
                return;
            }
            case 'ArrowRight':
                if (!this.query && row.hasChildren && !row.expanded) {
                    event.preventDefault();
                    this.toggleExpand(row);
                }
                return;
            case 'ArrowLeft':
                if (!this.query && row.expanded) {
                    event.preventDefault();
                    this.toggleExpand(row);
                }
                return;
            default:
                return;
        }
    }

    private highlight(name: string): unknown {
        if (!this.query) return name;
        const index = name.toLowerCase().indexOf(this.query);
        if (index < 0) return name;
        return html`${name.slice(0, index)}<mark>${name.slice(index, index + this.query.length)}</mark>${name.slice(index + this.query.length)}`;
    }

    private sortHeader(key: SortKey, label: string): TemplateResult {
        const active = this.sortKey === key;
        return html`
            <button type="button" class="ku-tree-sort${active ? ' ku-tree-sort-active' : ''}"
                aria-pressed=${String(active)}
                @click=${() => this.setSort(key)}>
                ${label}
                <span class="codicon ${active ? (this.sortDir === 'asc' ? 'codicon-arrow-up' : 'codicon-arrow-down') : 'codicon-arrow-down'}"
                    aria-hidden="true" style=${active ? '' : 'visibility:hidden'}></span>
            </button>
        `;
    }

    override render(): TemplateResult {
        const rows = this.flatten();
        const total = this.entries.reduce((sum, entry) => sum + entry.node.size, 0) || 1;
        return html`
            <div class="ku-tree">
                <div class="ku-tree-head">
                    ${this.sortHeader('name', panelText('table-symbol'))}
                    ${this.sortHeader('size', panelText('table-size'))}
                    ${this.sortHeader('percent', panelText('table-percent'))}
                    <span>${panelText('table-region')}</span>
                </div>
                <div class="ku-tree-body" role="tree" aria-label=${panelText('memory-title')}>
                    ${rows.length ? rows.map(row => this.renderRow(row, rows, total)) : html`
                        <div class="ku-tree-row ku-muted">${panelText('diagnostics-empty')}</div>
                    `}
                </div>
            </div>
        `;
    }

    private renderRow(row: FlatRow, rows: FlatRow[], total: number): TemplateResult {
        const { expanded } = row;
        const selected = this.selected === row.key;
        const delta = format.delta(row.node.delta);
        return html`
            <div class="ku-tree-row${selected ? ' ku-tree-selected' : ''}"
                role="treeitem"
                tabindex=${selected || rows[0]?.key === row.key ? '0' : '-1'}
                aria-level=${String(row.depth + 1)}
                aria-selected=${String(selected)}
                aria-expanded=${row.hasChildren ? String(expanded) : nothing}
                data-key=${row.key}
                @click=${(event: MouseEvent) => this.onRowClick(row, event)}
                @keydown=${(event: KeyboardEvent) => this.onKeydown(event, row, rows)}>
                <div class="ku-tree-name" style="padding-left:${row.depth * 14}px">
                    ${row.hasChildren
                        ? html`<span class="ku-tree-toggle codicon ${expanded ? 'codicon-chevron-down' : 'codicon-chevron-right'}" aria-hidden="true"></span>`
                        : html`<span class="ku-tree-toggle" aria-hidden="true"></span>`}
                    <span class="ku-tree-label" title=${row.node.name}>${this.highlight(row.node.name)}</span>
                </div>
                <div class="ku-tree-size">
                    <span class="ku-mini-bar"><span class="ku-mini-bar-fill" style="width:${Math.max(0.4, (row.node.size / total) * 100)}%"></span></span>
                    <span>${format.bytes(row.node.size)}</span>
                    ${delta ? html`<span class="ku-delta ku-delta-${delta.tone}">${delta.text}</span>` : nothing}
                </div>
                <div class="ku-tree-percent">${format.percent(row.node.size, total)}</div>
                <div class="ku-tree-region">
                    <span class="ku-pill ku-pill-${row.region}">${row.region === 'rom' ? 'Flash' : 'RAM'}</span>
                </div>
            </div>
        `;
    }
}
