/**
 * Memory sunburst — the hand-written SVG implementation kept from the original
 * report panel (no d3 dependency). Arc geometry, palette and depth limit are
 * unchanged; keys are now region-qualified (`/rom/src/main.c`) so tree rows and
 * arcs always agree, and the tooltip stays an imperative DOM node so mousemove
 * never triggers a Lit re-render.
 */
import { svg, type PropertyValues, type SVGTemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { MemoryNode } from '../../../report/protocol.js';
import { KuLitElement } from '../../shared/ku-lit-element.js';
import { format } from '../../shared/webview.js';

export interface SunburstRoot {
    name: string;
    size: number;
    region: 'ram' | 'rom';
    children?: MemoryNode[];
}

const PALETTE = ['#4f9cff', '#5bce6a', '#ff9f43', '#b07cff', '#ff6b6b', '#ffd93d', '#3ecbb8', '#e879b8'];
const RING_WIDTH = 58;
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

    private emit(type: string, key: string): void {
        this.dispatchEvent(new CustomEvent(type, { detail: { key }, bubbles: true }));
    }

    protected override updated(changed: PropertyValues): void {
        // Mode switches replace the arcs; a stale tooltip would otherwise linger
        // because mouseleave never fires on the removed paths.
        if (changed.has('roots')) tooltipNode().style.display = 'none';
    }

    private computeArcs(): { arcs: Arc[]; total: number } {
        const ordered = (nodes: MemoryNode[]): MemoryNode[] => [...nodes].sort((a, b) => b.size - a.size);
        const total = this.roots.reduce((sum, root) => sum + root.size, 0) || 1;
        const arcs: Arc[] = [];
        let cursor = -Math.PI / 2;
        const walk = (node: MemoryNode, parentKey: string, depth: number, color: string): void => {
            const key = `${parentKey}/${node.name}`;
            const span = (node.size / total) * Math.PI * 2;
            const start = cursor;
            cursor += span;
            arcs.push({ node, key, depth, start, end: cursor, color });
            if (depth < 4) {
                ordered(node.children ?? []).forEach((child, index) =>
                    walk(child, key, depth + 1, depth === 1 ? PALETTE[index % PALETTE.length] : color));
            }
        };
        // Each top-level branch gets its own palette slot, counted across
        // regions so RAM and Flash never collapse onto the same two hues.
        let colorIndex = 0;
        for (const root of this.roots) {
            for (const child of ordered(root.children ?? [])) {
                walk(child, `/${root.region}`, 1, PALETTE[colorIndex % PALETTE.length]);
                colorIndex++;
            }
        }
        return { arcs, total };
    }

    private arcPath(start: number, end: number, inner: number, outer: number): string {
        const sweep = end - start;
        if (sweep >= Math.PI * 2 - 0.0001) {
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
                role="img" aria-label="Memory usage sunburst" tabindex="0">
                ${arcs.map(arc => {
                    const inner = CENTER_RADIUS + (arc.depth - 1) * RING_WIDTH;
                    const outer = inner + RING_WIDTH;
                    const isSelected = selected === arc.key;
                    const dimmed = selected && !isSelected && !arc.key.startsWith(selected);
                    return svg`
                        <path class="ku-arc" d=${this.arcPath(arc.start, arc.end, inner, outer)}
                            fill=${arc.color}
                            stroke=${isSelected ? 'var(--vscode-focusBorder, #007fd4)' : 'var(--vscode-editor-background, #1e1e1e)'}
                            stroke-width=${isSelected ? '2' : '1'}
                            opacity=${dimmed ? '0.25' : '0.95'}
                            aria-hidden="true"
                            @click=${() => this.emit('arc-select', arc.key)}
                            @dblclick=${() => this.emit('arc-drill', arc.key)}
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
