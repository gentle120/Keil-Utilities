import { element, format } from '../shared/webview.js';
import type { MemoryNode, MemoryRegion, ReportData } from '../../report/protocol.js';
import { card, emptyState, type Translator } from './widgets.js';

type Mode = 'all' | 'ram' | 'rom';

interface Entry {
    node: MemoryNode;
    region: 'ram' | 'rom' | 'all';
    parent?: string;
}

const palette = ['#4f9cff', '#5bce6a', '#ff9f43', '#b07cff', '#ff6b6b', '#ffd93d', '#3ecbb8', '#e879b8'];

export function renderMemory(data: ReportData, t: Translator): HTMLElement {
    const root = element('div', 'ku-page ku-memory');
    if (!data.memory) {
        root.appendChild(card(t('memory'), emptyState(t('no-map'), t('enable-listing'))));
        return root;
    }
    const memory = data.memory;
    let mode: Mode = 'all';
    let query = '';
    let selected: string | undefined;

    const tabs = element('div', 'ku-tabs', );
    const layout = element('div', 'ku-memory-layout');
    const sunburstCard = element('div', 'ku-sunburst-card');
    const treeCard = element('div', 'ku-tree-card');
    const search = element('input', 'ku-search') as HTMLInputElement;
    search.type = 'search';
    search.placeholder = t('search');

    const regions: MemoryRegion[] = memory.regions;
    const entriesFor = (value: Mode): Entry[] => {
        if (value === 'all') {
            return regions.flatMap(region => (region.id === 'rom' ? memory.nodes.rom : memory.nodes.ram)
                .map(node => ({ node, region: region.id, parent: region.label })));
        }
        const nodes = value === 'rom' ? memory.nodes.rom : memory.nodes.ram;
        return nodes.map(node => ({ node, region: value }));
    };

    const expanded = new Set<string>();
    const draw = () => {
        tooltipNode().style.display = 'none';
        while (tabs.firstChild) tabs.removeChild(tabs.firstChild);
        const options: [Mode, string][] = [['all', t('memory-all')], ['ram', 'RAM'], ['rom', 'Flash']];
        for (const [value, label] of options) {
            const button = element('button', `ku-tab${mode === value ? ' ku-tab-active' : ''}`, label);
            button.addEventListener('click', () => { mode = value; selected = undefined; draw(); });
            tabs.appendChild(button);
        }
        const roots = mode === 'all'
            ? regions.map(region => ({
                name: region.label, size: region.used, region: region.id,
                children: region.id === 'rom' ? memory.nodes.rom : memory.nodes.ram
            }))
            : [{ name: mode === 'rom' ? 'Flash' : 'RAM', size: regions.find(region => region.id === mode)?.used ?? 0,
                region: mode, children: entriesFor(mode).map(entry => entry.node) }];
        while (sunburstCard.firstChild) sunburstCard.removeChild(sunburstCard.firstChild);
        sunburstCard.appendChild(drawSunburst(roots, palette, selected, key => {
            selected = selected === key ? undefined : key;
            draw();
        }, (key) => { selected = key; draw(); }));
        while (treeCard.firstChild) treeCard.removeChild(treeCard.firstChild);
        treeCard.appendChild(drawTree(entriesFor(mode), query, selected, expanded, key => { selected = key; draw(); }, t));
    };

    search.addEventListener('input', () => { query = search.value.toLowerCase(); draw(); });
    const toolbar = element('div', 'ku-memory-toolbar');
    toolbar.appendChild(tabs);
    toolbar.appendChild(search);
    const header = card(t('memory-title'), toolbar);
    root.appendChild(header);
    layout.appendChild(sunburstCard);
    layout.appendChild(treeCard);
    root.appendChild(layout);
    draw();
    return root;
}

/* ------------------------------------------------------------------ */
/* Sunburst                                                            */
/* ------------------------------------------------------------------ */

interface SunNode {
    name: string;
    size: number;
    region: 'ram' | 'rom' | 'all';
    children?: SunNode[];
    key: string;
    start: number;
    end: number;
    depth: number;
}

let sharedTooltip: HTMLDivElement | undefined;
function tooltipNode(): HTMLDivElement {
    if (!sharedTooltip) {
        sharedTooltip = element('div', 'ku-tooltip');
        sharedTooltip.style.display = 'none';
        document.body.appendChild(sharedTooltip);
    }
    return sharedTooltip;
}

const ringWidth = 58;
const centerRadius = 54;
const size = 460;

function drawSunburst(roots: { name: string; size: number; region: 'ram' | 'rom'; children?: MemoryNode[] }[],
    colors: string[], selected: string | undefined, onClick: (key: string) => void, onDrill: (key: string) => void): SVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `${-size / 2} ${-size / 2} ${size} ${size}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Memory usage sunburst');
    svg.setAttribute('tabindex', '0');
    svg.classList.add('ku-sunburst');

    // Children are laid out largest first so the bands read clockwise by weight,
    // the same ordering the Zephyr IDE memory page uses.
    const ordered = (nodes: MemoryNode[]): MemoryNode[] => [...nodes].sort((a, b) => b.size - a.size);
    const total = roots.reduce((sum, root) => sum + root.size, 0) || 1;

    interface Arc {
        node: MemoryNode;
        key: string;
        depth: number;
        start: number;
        end: number;
        color: string;
        region: 'ram' | 'rom';
    }
    const arcs: Arc[] = [];
    const walk = (node: MemoryNode, region: 'ram' | 'rom', parentKey: string, depth: number, color: string): void => {
        const key = `${parentKey}/${node.name}`;
        const span = (node.size / total) * Math.PI * 2;
        const start = cursor;
        cursor += span;
        arcs.push({ node, key, depth, start, end: cursor, color, region });
        if (depth < 4) ordered(node.children ?? []).forEach((child, index) =>
            walk(child, region, key, depth + 1, depth === 1 ? colors[index % colors.length] : color));
    };
    let cursor = -Math.PI / 2;
    // Each top-level branch gets its own palette slot, counted across regions so
    // RAM and Flash never collapse onto the same two hues.
    let colorIndex = 0;
    for (const root of roots) {
        for (const child of ordered(root.children ?? [])) {
            walk(child, root.region, '', 1, colors[colorIndex % colors.length]);
            colorIndex++;
        }
    }

    const arcPath = (start: number, end: number, inner: number, outer: number): string => {
        const sweep = end - start;
        if (sweep >= Math.PI * 2 - 0.0001) {
            return `M ${outer} 0 A ${outer} ${outer} 0 1 1 ${-outer} 0 A ${outer} ${outer} 0 1 1 ${outer} 0 Z`
                + ` M ${inner} 0 A ${inner} ${inner} 0 1 0 ${-inner} 0 A ${inner} ${inner} 0 1 0 ${inner} 0 Z`;
        }
        const point = (radius: number, angle: number) => `${radius * Math.cos(angle)} ${radius * Math.sin(angle)}`;
        return [`M ${point(outer, start)}`, `A ${outer} ${outer} 0 ${sweep > Math.PI ? 1 : 0} 1 ${point(outer, end)}`,
            `L ${point(inner, end)}`, `A ${inner} ${inner} 0 ${sweep > Math.PI ? 1 : 0} 0 ${point(inner, start)}`, 'Z'].join(' ');
    };

    const tooltip = tooltipNode();
    for (const arc of arcs) {
        const inner = centerRadius + (arc.depth - 1) * ringWidth;
        const outer = inner + ringWidth;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', arcPath(arc.start, arc.end, inner, outer));
        path.setAttribute('fill', arc.color);
        path.setAttribute('stroke', selected === arc.key ? '#007fd4' : 'var(--vscode-editor-background, #1e1e1e)');
        path.setAttribute('stroke-width', selected === arc.key ? '2' : '1');
        path.setAttribute('opacity', selected && selected !== arc.key && !arc.key.startsWith(selected) ? '0.25' : '0.95');
        path.classList.add('ku-arc');
        path.setAttribute('aria-hidden', 'true');
        path.addEventListener('click', () => onClick(arc.key));
        path.addEventListener('dblclick', () => onDrill(arc.key));
        path.addEventListener('mousemove', (event: MouseEvent) => {
            tooltip.style.display = 'block';
            tooltip.textContent = `${arc.key.replace(/^\//, '')} · ${format.bytes(arc.node.size)} (${format.percent(arc.node.size, total)})`;
            tooltip.style.left = `${event.clientX + 14}px`;
            tooltip.style.top = `${event.clientY + 14}px`;
        });
        path.addEventListener('mouseleave', () => { tooltip.style.display = 'none'; });
        svg.appendChild(path);
    }

    const disc = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    disc.setAttribute('r', String(centerRadius - 1));
    disc.setAttribute('fill', 'var(--ku-surface, #252526)');
    disc.setAttribute('stroke', 'var(--ku-border, #454545)');
    svg.appendChild(disc);
    const caption = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    caption.setAttribute('text-anchor', 'middle');
    caption.setAttribute('y', '-2');
    caption.setAttribute('fill', 'var(--vscode-foreground, #ccc)');
    caption.setAttribute('font-size', '13');
    caption.setAttribute('font-weight', '600');
    caption.textContent = format.bytes(total);
    svg.appendChild(caption);
    const unit = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    unit.setAttribute('text-anchor', 'middle');
    unit.setAttribute('y', '13');
    unit.setAttribute('fill', 'var(--vscode-descriptionForeground, #999)');
    unit.setAttribute('font-size', '9');
    unit.textContent = roots.length > 1 ? 'RAM · Flash' : roots[0]?.name ?? '';
    svg.appendChild(unit);
    return svg;
}

/* ------------------------------------------------------------------ */
/* Tree table                                                          */
/* ------------------------------------------------------------------ */

function drawTree(entries: Entry[], query: string, selected: string | undefined, expanded: Set<string>,
    onSelect: (key: string) => void, t: Translator): HTMLElement {
    const wrap = element('div', 'ku-tree');
    const total = entries.reduce((sum, entry) => sum + entry.node.size, 0) || 1;
    const matches = (node: MemoryNode): boolean => !query || node.name.toLowerCase().includes(query);
    const subtreeMatches = (node: MemoryNode): boolean => matches(node) || (node.children ?? []).some(subtreeMatches);

    // Grid rows, not a <table>: cell contents are flex rows, and flex inside a
    // table cell drops out of table layout (Zephyr hit the same wall and uses
    // a grid table too).
    const header = element('div', 'ku-tree-head');
    append(header, element('span', undefined, t('table-symbol')), element('span', undefined, t('table-size')),
        element('span', 'ku-tree-align-end', t('table-percent')), element('span', undefined, t('table-region')));
    wrap.appendChild(header);

    const body = element('div', 'ku-tree-body');
    const rows: { node: MemoryNode; depth: number; region: 'ram' | 'rom' | 'all'; path: string }[] = [];
    const walk = (node: MemoryNode, depth: number, region: 'ram' | 'rom' | 'all', path: string) => {
        if (!subtreeMatches(node)) return;
        const key = `${path}/${node.name}`;
        rows.push({ node, depth, region, path: key });
        if ((node.children?.length ?? 0) && (expanded.has(key) || depth === 0)) {
            for (const child of node.children!) walk(child, depth + 1, region, key);
        }
    };
    for (const entry of entries) walk(entry.node, 0, entry.region, entry.parent ?? '');
    for (const row of rows) {
        const line = element('div', `ku-tree-row${selected === row.path ? ' ku-tree-selected' : ''}`);
        const nameCell = element('div', 'ku-tree-name');
        nameCell.style.paddingLeft = `${row.depth * 14}px`;
        if (row.node.children?.length) {
            nameCell.appendChild(element('span', 'ku-tree-toggle', expanded.has(row.path) || row.depth === 0 ? '▾' : '▸'));
        } else {
            nameCell.appendChild(element('span', 'ku-tree-toggle', ''));
        }
        const label = element('span', 'ku-tree-label');
        if (query && matches(row.node)) {
            const index = row.node.name.toLowerCase().indexOf(query);
            if (index >= 0) {
                append(label, row.node.name.slice(0, index),
                    element('mark', undefined, row.node.name.slice(index, index + query.length)),
                    row.node.name.slice(index + query.length));
            } else label.textContent = row.node.name;
        } else label.textContent = row.node.name;
        nameCell.appendChild(label);

        const sizeCell = element('div', 'ku-tree-size');
        const bar = element('span', 'ku-mini-bar');
        const fill = element('span', 'ku-mini-bar-fill');
        fill.style.width = `${Math.max(0.4, (row.node.size / total) * 100)}%`;
        bar.appendChild(fill);
        append(sizeCell, bar, element('span', undefined, format.bytes(row.node.size)));
        const delta = format.delta(row.node.delta);
        if (delta) sizeCell.appendChild(element('span', `ku-delta ku-delta-${delta.tone}`, delta.text));

        const percentCell = element('div', 'ku-tree-percent', format.percent(row.node.size, total));
        const regionCell = element('div', 'ku-tree-region');
        regionCell.appendChild(element('span', `ku-pill ku-pill-${row.region}`,
            row.region === 'all' ? '—' : row.region === 'rom' ? 'Flash' : 'RAM'));

        append(line, nameCell, sizeCell, percentCell, regionCell);
        line.setAttribute('tabindex', selected === row.path ? '0' : '-1');
        line.setAttribute('role', 'treeitem');
        line.setAttribute('aria-expanded', String(expanded.has(row.path) || row.depth === 0));
        line.addEventListener('keydown', (event: KeyboardEvent) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            if (row.node.children?.length) {
                if (expanded.has(row.path)) expanded.delete(row.path); else expanded.add(row.path);
            }
            onSelect(row.path);
        });
        line.addEventListener('keydown', (event: KeyboardEvent) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const all = [...body.querySelectorAll<HTMLElement>('.ku-tree-row')];
            all[all.indexOf(line) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
        });
        line.addEventListener('click', (event: MouseEvent) => {
            const target = event.target as HTMLElement;
            if (target.classList.contains('ku-tree-toggle') || target.classList.contains('ku-tree-label')) {
                if (expanded.has(row.path)) expanded.delete(row.path); else expanded.add(row.path);
            }
            onSelect(row.path);
        });
        body.appendChild(line);
    }
    if (!rows.length) body.appendChild(element('div', 'ku-tree-row ku-muted', t('diagnostics-empty')));
    body.setAttribute('role', 'tree');
    wrap.appendChild(body);
    return wrap;
}

function append(parent: Element, ...children: (Node | string)[]): void {
    for (const child of children) parent.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
}
