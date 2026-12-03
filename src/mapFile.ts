import { readFile, stat } from 'fs/promises';
import { basename } from 'path';
import type { MapModule, MapReport, MapSection, MemoryNode, MemoryRegion } from './report/protocol';

/** Upper bound for a linker listing we are willing to read; Keil listings are
 *  normally well below 20 MB, this only guards against runaway files. */
const maxBytes = 64 * 1024 * 1024;
/** Ceiling for the number of tree nodes, protects the sunburst layout. */
const maxNodes = 20000;

export interface MapTotals {
    code: number;
    ro: number;
    rw: number;
    zi: number;
}

export interface MapSnapshot {
    modules: Record<string, number>;
    ram?: number;
    rom?: number;
}

export async function readMapReport(path: string): Promise<MapReport | undefined> {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || info.size === 0) return;
    if (info.size > maxBytes) {
        return {
            format: 'unknown', source: path, regions: [], nodes: { ram: [], rom: [] }, modules: [], sections: [],
            warnings: [`map file skipped: ${info.size} bytes exceeds the ${maxBytes} byte limit`]
        };
    }
    const text = await readFile(path, 'utf8').catch(() => undefined);
    return text === undefined ? undefined : parseMapText(path, text);
}

export function parseMapText(path: string, text: string): MapReport {
    const lines = text.split(/\r\n|\r|\n/);
    const isArm = /Image component sizes|Grand Totals|Image Symbol Table/i.test(text);
    const isM51 = /LINK MAP OF MODULE|SEGMENT\s+NAME|OVERLAY MAP/i.test(text);
    if (isArm) return parseArm(path, lines);
    if (isM51) return parseM51(path, lines);
    return {
        format: 'unknown', source: path, regions: [], nodes: { ram: [], rom: [] }, modules: [], sections: [],
        warnings: ['unrecognized map format: no ARM component table and no 8051 segment table found']
    };
}

function emptyReport(path: string, format: MapReport['format']): MapReport {
    return { format, source: path, regions: [], nodes: { ram: [], rom: [] }, modules: [], sections: [], warnings: [] };
}

function parseArm(path: string, lines: string[]): MapReport {
    const report = emptyReport(path, /armclang|LLVM/i.test(lines.join('\n')) ? 'armclang' : 'armlink');
    const modules: MapModule[] = [];
    const sections: MapSection[] = [];
    let totals: MapTotals | undefined;
    let inComponents = false;
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (/Image component sizes/i.test(line)) {
            inComponents = true;
            continue;
        }
        const exec = /^(?:Execution Region|Load Region)\s+(\S+)\s*\(([^)]*)\)\s*$/.exec(line.trim());
        if (exec) {
            const size = /Size:\s*0x([0-9A-Fa-f]+)/.exec(exec[2]);
            const max = /Max:\s*0x([0-9A-Fa-f]+)/.exec(exec[2]);
            const base = /base:\s*0x([0-9A-Fa-f]+)/.exec(exec[2]);
            sections.push({
                name: exec[1], address: base?.[1], size: size ? parseInt(size[1], 16) : 0,
                ...(max ? { max: parseInt(max[1], 16) } : {})
            });
            continue;
        }
        if (!inComponents) continue;
        if (/Code\s+\(inc\.\s*data\)\s+RO\s+Data\s+RW\s+Data\s+ZI\s+Data\s+Debug/i.test(line)) continue;
        if (/^\s*-{4,}/.test(line)) continue;
        const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
        if (!row) {
            if (modules.length && /^\s*$/.test(line)) {
                // A blank line closes the component table; later tables are unrelated.
                if (!/Image component sizes/i.test(lines[index + 1] ?? '')) inComponents = false;
            }
            continue;
        }
        const [, code, ro, rw, zi, , name] = row;
        const numbers = { code: Number(code), ro: Number(ro), rw: Number(rw), zi: Number(zi) };
        if (/^Grand Totals$/i.test(name.trim())) {
            totals = numbers;
            continue;
        }
        if (!/\.(o|obj|lib|a)$/i.test(name.trim())) continue;
        modules.push({
            name: name.trim().replace(/\\/g, '/'),
            ...numbers,
            total: numbers.code + numbers.ro + numbers.rw + numbers.zi
        });
    }
    if (!totals) totals = sumModules(modules);
    if (!modules.length) report.warnings.push('no object rows found in the component table');
    return completeArm(report, modules, totals, sections);
}

function sumModules(modules: MapModule[]): MapTotals {
    return modules.reduce<MapTotals>((total, module) => ({
        code: total.code + module.code, ro: total.ro + module.ro, rw: total.rw + module.rw, zi: total.zi + module.zi
    }), { code: 0, ro: 0, rw: 0, zi: 0 });
}

function completeArm(report: MapReport, modules: MapModule[], totals: MapTotals, sections: MapSection[]): MapReport {
    const romSegments = [
        { label: 'Code', size: totals.code },
        { label: 'RO data', size: totals.ro },
        { label: 'RW data', size: totals.rw }
    ].filter(segment => segment.size > 0);
    const ramSegments = [
        { label: 'RW data', size: totals.rw },
        { label: 'ZI data', size: totals.zi }
    ].filter(segment => segment.size > 0);
    const flashTotal = sectionCapacity(sections, /IROM|ROM/i);
    const ramTotal = sectionCapacity(sections, /IRAM|RAM/i);
    const regions: MemoryRegion[] = [
        { id: 'rom', label: 'Flash', used: totals.code + totals.ro + totals.rw, segments: romSegments, ...(flashTotal ? { total: flashTotal } : {}) },
        { id: 'ram', label: 'RAM', used: totals.rw + totals.zi, segments: ramSegments, ...(ramTotal ? { total: ramTotal } : {}) }
    ];
    report.modules = modules;
    report.sections = sections;
    report.regions = regions;
    report.nodes = {
        rom: buildTree(modules, module => module.code + module.ro + module.rw),
        ram: buildTree(modules, module => module.rw + module.zi)
    };
    return report;
}

function sectionCapacity(sections: MapSection[], pattern: RegExp): number | undefined {
    // armlink lists a Load Region and its Execution Regions separately; counting both
    // doubles the chip capacity. Prefer Execution Regions when they exist, but keep
    // non-ER regions such as RW_IRAM1, which have no execution-region twin.
    const execution = sections.filter(section => /^ER_/i.test(section.name));
    const pool = execution.length ? sections.filter(section => !/^LR_/i.test(section.name)) : sections;
    const total = pool.filter(section => pattern.test(section.name) && section.max)
        .reduce((sum, section) => sum + (section.max ?? 0), 0);
    return total > 0 ? total : undefined;
}

function parseM51(path: string, lines: string[]): MapReport {
    const report = emptyReport(path, 'm51');
    const segments: { label: string; size: number; rom: boolean }[] = [];
    const sections: MapSection[] = [];
    for (const line of lines) {
        const row = /^\s*(CODE|DATA|IDATA|XDATA|BIT|CONST|EDATA|HDATA)\s+([0-9A-Fa-f]{4,8})H\s+([0-9A-Fa-f]{4,8})H\s+\S*\s*(.*)$/.exec(line);
        if (!row) continue;
        const [, type, base, length, name] = row;
        const size = parseInt(length, 16);
        if (!Number.isFinite(size) || size <= 0) continue;
        const label = name.trim() || type;
        segments.push({ label, size, rom: type === 'CODE' || type === 'CONST' });
        sections.push({ name: label, address: base, size });
    }
    if (!segments.length) report.warnings.push('no segment rows found in the 8051 map');
    const code = segments.filter(segment => segment.rom).reduce((sum, segment) => sum + segment.size, 0);
    const ram = segments.filter(segment => !segment.rom).reduce((sum, segment) => sum + segment.size, 0);
    report.regions = [
        { id: 'rom', label: 'CODE', used: code, segments: [{ label: 'CODE', size: code }] },
        { id: 'ram', label: 'DATA', used: ram, segments: [{ label: 'DATA / XDATA', size: ram }] }
    ];
    report.sections = sections;
    report.nodes = { rom: segmentsToTree(segments.filter(s => s.rom)), ram: segmentsToTree(segments.filter(s => !s.rom)) };
    return report;
}

function segmentsToTree(segments: { label: string; size: number }[]): MemoryNode[] {
    const nodes: MemoryNode[] = segments
        .map(segment => ({ name: segment.label, size: segment.size }))
        .filter(node => node.size > 0)
        .sort((a, b) => b.size - a.size);
    return nodes.slice(0, maxNodes);
}

function buildTree(modules: MapModule[], weight: (module: MapModule) => number): MemoryNode[] {
    interface Builder { name: string; size: number; children: Map<string, Builder> }
    const root: Builder = { name: '', size: 0, children: new Map() };
    let count = 0;
    for (const module of modules) {
        const size = weight(module);
        if (size <= 0) continue;
        const parts = module.name.split('/').filter(Boolean);
        let current = root;
        root.size += size;
        for (const part of parts) {
            let next = current.children.get(part);
            if (!next) {
                next = { name: part, size: 0, children: new Map() };
                current.children.set(part, next);
            }
            next.size += size;
            current = next;
        }
        if (++count > maxNodes) break;
    }
    const convert = (builder: Builder): MemoryNode => {
        const children = [...builder.children.values()]
            .filter(child => child.size > 0)
            .sort((a, b) => b.size - a.size)
            .map(convert);
        return children.length ? { name: builder.name, size: builder.size, children } : { name: builder.name, size: builder.size };
    };
    return [...root.children.values()].sort((a, b) => b.size - a.size).map(convert);
}

export function mapTotals(report: MapReport): MapTotals & { flash: number; ram: number } {
    const rom = report.regions.find(region => region.id === 'rom');
    const ram = report.regions.find(region => region.id === 'ram');
    const code = rom?.segments.find(segment => segment.label === 'Code')?.size ?? 0;
    const ro = rom?.segments.find(segment => segment.label === 'RO data')?.size ?? 0;
    const rw = rom?.segments.find(segment => segment.label === 'RW data')?.size ?? 0;
    const zi = ram?.segments.find(segment => segment.label === 'ZI data')?.size ?? 0;
    return { code, ro, rw, zi, flash: rom?.used ?? 0, ram: ram?.used ?? 0 };
}

export function snapshotOf(report: MapReport): MapSnapshot {
    const modules: Record<string, number> = {};
    for (const module of report.modules) modules[module.name] = module.total;
    return { modules, ...(report.regions.length ? {
        rom: report.regions.find(region => region.id === 'rom')?.used,
        ram: report.regions.find(region => region.id === 'ram')?.used
    } : {}) };
}

/** Attach per-module and per-region deltas relative to a previous build. */
export function applySnapshot(report: MapReport, previous: MapSnapshot | undefined): void {
    if (!previous) return;
    for (const module of report.modules) {
        const before = previous.modules[module.name];
        if (before !== undefined) module.delta = module.total - before;
    }
    for (const region of report.regions) {
        const before = region.id === 'rom' ? previous.rom : previous.ram;
        if (before !== undefined) region.delta = region.used - before;
    }
    const walk = (nodes: MemoryNode[]): void => {
        for (const node of nodes) {
            const key = keyOf(node, report.modules);
            if (key !== undefined && previous.modules[key] !== undefined) node.delta = node.size - previous.modules[key];
            if (node.children) walk(node.children);
        }
    };
    walk(report.nodes.rom);
    walk(report.nodes.ram);
}

/** Memory nodes only carry a basename; match them back to module paths. */
function keyOf(node: MemoryNode, modules: MapModule[]): string | undefined {
    const direct = modules.find(module => module.name === node.name || basename(module.name) === node.name);
    return direct?.name;
}
