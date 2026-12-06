/**
 * Memory sunburst — the hand-written SVG implementation kept from the original
 * report panel (no d3 dependency). Region-qualified keys (`/rom/src/main.c`)
 * keep tree rows and arcs aligned, and the tooltip stays an imperative DOM
 * node so mousemove never triggers a Lit re-render.
 */
import { svg, type PropertyValues, type SVGTemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { MemoryNode } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { panelText } from '../../shared/panel-text.js';
import { format } from '../../shared/webview.js';

export interface SunburstRoot {
    name: string;
    size: number;
    region: 'ram' | 'rom';
    children?: MemoryNode[];
}

const PALETTE = ['#4f9cff', '#5bce6a', '#ff9f43', '#b07cff', '#ff6b6b', '#ffd93d', '#3ecbb8', '#e879b8'];
const RING_WIDTH = 43;
const CENTER_RADIUS = 54;
const SIZE = 460;

interface Arc {
    node: MemoryNode;
    key: string;
    depth: number;
    start: number;
    end: number;
    color: string;
}

let sharedTooltip: HTMLDivElement | undefined;
function tooltipNode(): HTMLDivElement {
    if (!sharedTooltip) {
        sharedTooltip = document.createElement('div');
        sharedTooltip.className = 'ku-tooltip';
        sharedTooltip.style.display = 'none';
        document.body.appendChild(sharedTooltip);
    }
    return sharedTooltip;
}

@customElement('ku-memory-sunburst')
export class MemorySunburst extends KuLitElement {
    @property({ attribute: false }) roots: SunburstRoot[] = [];
    @property() selected = '';
    /** Render one ring of top-level symbols (the Zephyr-style overview donut). */
    @property({ type: Boolean }) flat = false;

    private select(key: string, toggle = false): void {
        this.dispatchEvent(new CustomEvent('arc-select', { detail: { key, toggle }, bubbles: true }));
    }

    private onKeydown(event: KeyboardEvent): void {
        const { arcs } = this.computeArcs();
        if (!arcs.length) return;
        const current = arcs.findIndex(arc => arc.key === this.selected);
        let next: number;
        switch (event.key) {
            case 'ArrowRight':
            case 'ArrowDown': next = (current + 1) % arcs.length; break;
            case 'ArrowLeft':
            case 'ArrowUp': next = (Math.max(0, current) - 1 + arcs.length) % arcs.length; break;
            case 'Home': next = 0; break;
            case 'End': next = arcs.length - 1; break;
            case 'Enter':
            case ' ': next = Math.max(0, current); break;
            default: return;
        }
        event.preventDefault();
        this.select(arcs[next].key);
    }

    protected override updated(changed: PropertyValues): void {
        // Mode switches replace the arcs; a stale tooltip would otherwise linger
        // because mouseleave never fires on the removed paths.
        if (changed.has('roots')) tooltipNode().style.display = 'none';
    }

    private computeArcs(): { arcs: Arc[]; total: number } {
        const positive = (size: number) => Number.isFinite(size) && size > 0 ? size : 0;
        const total = this.roots.reduce((sum, root) => sum + positive(root.size), 0);
        const arcs: Arc[] = [];
        if (!total) return { arcs, total };
        let colorIndex = 0;
        if (this.flat) {
            let cursor = -Math.PI / 2;
            for (const root of this.roots) {
                const rootSize = positive(root.size);
                if (!rootSize) continue;
                const nextRoot = cursor + (rootSize / total) * Math.PI * 2;
                const leaves: Array<{ node: MemoryNode; key: string }> = [];
                const collect = (nodes: MemoryNode[], path: string): void => {
                    for (const node of nodes) {
                        if (!positive(node.size)) continue;
                        const key = `${path}/${node.name}`;
                        if (node.children?.length) collect(node.children, key);
                        else leaves.push({ node, key });
                    }
                };
                collect(root.children ?? [], `/${root.region}`);
                if (!leaves.length) {
                    leaves.push({ node: { name: root.name, size: root.size }, key: `/${root.region}/${root.name}` });
                }
                leaves.sort((a, b) => b.node.size - a.node.size);
                const size = Math.max(rootSize, leaves.reduce((sum, leaf) => sum + leaf.node.size, 0));
                let leafCursor = cursor;
                for (const leaf of leaves) {
                    const next = Math.min(nextRoot, leafCursor + (leaf.node.size / size) * (nextRoot - cursor));
                    if (next > leafCursor) {
                        arcs.push({
                            node: leaf.node,
                            key: leaf.key,
                            depth: 1,
                            start: leafCursor,
                            end: next,
                            color: PALETTE[colorIndex++ % PALETTE.length]
                        });
                    }
                    leafCursor = next;
                }
                cursor = nextRoot;
            }
            return { arcs, total };
        }
        const walk = (nodes: MemoryNode[], parentKey: string, parentSize: number,
            depth: number, start: number, end: number, parentColor = ''): void => {
            if (depth > 4 || end <= start) return;
            const siblings = nodes.filter(node => positive(node.size) > 0).sort((a, b) => b.size - a.size);
            // Leave a gap when the parent has bytes not attributed to any child.
            // Scaling an overfull sibling set keeps inaccurate input inside the parent.
            const size = Math.max(parentSize, siblings.reduce((sum, node) => sum + node.size, 0));
            let cursor = start;
            for (const [index, node] of siblings.entries()) {
                const key = `${parentKey}/${node.name}`;
                const next = Math.min(end, cursor + (node.size / size) * (end - start));
                const color = depth === 1 ? PALETTE[colorIndex++ % PALETTE.length]
                    : depth === 2 ? PALETTE[index % PALETTE.length] : parentColor;
                if (next > cursor) {
                    arcs.push({ node, key, depth, start: cursor, end: next, color });
                    if (node.children?.length) walk(node.children, key, node.size, depth + 1, cursor, next, color);
                }
                cursor = next;
            }
        };
        let cursor = -Math.PI / 2;
        for (const root of this.roots) {
            const next = cursor + (positive(root.size) / total) * Math.PI * 2;
            walk(root.children ?? [], `/${root.region}`, root.size, 1, cursor, next);
            cursor = next;
        }
        return { arcs, total };
    }

    private arcPath(start: number, end: number, inner: number, outer: number): string {
        const sweep = end - start;
        if (sweep >= Math.PI * 2 - 8 * Number.EPSILON) {
            return `M ${outer} 0 A ${outer} ${outer} 0 1 1 ${-outer} 0 A ${outer} ${outer} 0 1 1 ${outer} 0 Z`
                + ` M ${inner} 0 A ${inner} ${inner} 0 1 0 ${-inner} 0 A ${inner} ${inner} 0 1 0 ${inner} 0 Z`;
        }
        const point = (radius: number, angle: number) => `${radius * Math.cos(angle)} ${radius * Math.sin(angle)}`;
        return [`M ${point(outer, start)}`, `A ${outer} ${outer} 0 ${sweep > Math.PI ? 1 : 0} 1 ${point(outer, end)}`,
            `L ${point(inner, end)}`, `A ${inner} ${inner} 0 ${sweep > Math.PI ? 1 : 0} 0 ${point(inner, start)}`, 'Z'].join(' ');
    }

    private showTooltip(arc: Arc, total: number, event: MouseEvent): void {
        const tooltip = tooltipNode();
        tooltip.style.display = 'block';
        tooltip.textContent = `${arc.key.replace(/^\//, '')} · ${format.bytes(arc.node.size)} (${format.percent(arc.node.size, total)})`;
        tooltip.style.left = `${event.clientX + 14}px`;
        tooltip.style.top = `${event.clientY + 14}px`;
    }

    override render(): SVGTemplateResult {
        const { arcs, total } = this.computeArcs();
        const selected = this.selected;
        return svg`
            <svg class="ku-sunburst" viewBox="${-SIZE / 2} ${-SIZE / 2} ${SIZE} ${SIZE}"
                role="group" aria-label="${panelText('memory-title')}: ${format.bytes(total)}. ${panelText('sunburstKeyboardHint')}"
                tabindex="0" @keydown=${(event: KeyboardEvent) => this.onKeydown(event)}>
                ${arcs.map(arc => {
                    const ringWidth = this.flat ? 72 : RING_WIDTH;
                    const inner = CENTER_RADIUS + (arc.depth - 1) * ringWidth;
                    const outer = inner + ringWidth;
                    const isSelected = selected === arc.key;
                    const dimmed = selected && !isSelected && !arc.key.startsWith(`${selected}/`);
                    return svg`
                        <path class="ku-arc" d=${this.arcPath(arc.start, arc.end, inner, outer)}
                            fill=${arc.color}
                            stroke=${isSelected ? 'var(--vscode-focusBorder, #007fd4)' : 'var(--vscode-editor-background, #1e1e1e)'}
                            stroke-width=${isSelected ? '2' : '1'}
                            opacity=${dimmed ? '0.25' : '0.95'}
                            aria-hidden="true"
                            @click=${() => this.select(arc.key, true)}
                            @mousemove=${(event: MouseEvent) => this.showTooltip(arc, total, event)}
                            @mouseleave=${() => { tooltipNode().style.display = 'none'; }}
                        ></path>
                    `;
                })}
                <circle r=${CENTER_RADIUS - 1} fill="var(--ku-surface, #252526)" stroke="var(--ku-border, #454545)"></circle>
                <text text-anchor="middle" y="-2" fill="var(--vscode-foreground, #ccc)" font-size="13" font-weight="600">${format.bytes(total)}</text>
                <text text-anchor="middle" y="13" fill="var(--vscode-descriptionForeground, #999)" font-size="9">${this.roots.length > 1 ? 'RAM · Flash' : this.roots[0]?.name ?? ''}</text>
            </svg>
        `;
    }
}
