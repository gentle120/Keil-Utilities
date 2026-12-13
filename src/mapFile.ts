import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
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
    nodeSizes?: { ram: Record<string, number>; rom: Record<string, number> };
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
    if (text === undefined) return;
    return { ...parseMapText(path, text), sourceDigest: mapTextDigest(text) };
}

export function mapTextDigest(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

export function parseMapText(path: string, text: string): MapReport {
    const lines = text.split(/\r\n|\r|\n/);
    const isArm = /Image component sizes|Grand Totals|Image Symbol Table|^\s*(?:Execution|Load) Region\s+\S+\s*\(/im.test(text);
    const isM51 = /(?:LINK|MEMORY) MAP OF MODULE|SEGMENT\s+NAME|OVERLAY MAP/i.test(text);
    if (isArm) return parseArm(path, lines);
    if (isM51) return parseM51(path, lines, /\.m251$/i.test(path) || /\bL251\s+LINKER/i.test(text));
    return {
        format: 'unknown', source: path, regions: [], nodes: { ram: [], rom: [] }, modules: [], sections: [],
        warnings: ['unrecognized map format: no ARM component table and no 8051 segment table found']
    };
}

function emptyReport(path: string, format: MapReport['format']): MapReport {
    return { format, source: path, regions: [], nodes: { ram: [], rom: [] }, modules: [], sections: [], warnings: [] };
}

export function* armSymbols(lines: string[]) {
    let inTable = false;
    for (const [index, raw] of lines.entries()) {
        const line = raw.trim();
        if (!inTable) {
            inTable = /^Image Symbol Table$/i.test(line);
            continue;
        }
        if (/^(?:Memory Map of the image|Image component sizes|={8,})/i.test(line)) break;
        const row = /^(.+?)\s+(0x[\da-f]+)\s+((?:(?:Thumb|ARM)\s+)?Code|Data)\s+(\d+)\s+(.+)$/i.exec(line);
        if (!row) continue;
        const [, name, address, type, count, object] = row;
        const bytes = Number(count);
        if (!Number.isSafeInteger(bytes) || bytes <= 0) continue;
        yield { name, address, type, bytes, object, line: index + 1 };
    }
}

function parseArm(path: string, lines: string[]): MapReport {
    const report = emptyReport(path, /armclang|LLVM/i.test(lines.join('\n')) ? 'armclang' : 'armlink');
    const modules: MapModule[] = [];
    const sections: MapSection[] = [];
    let totals: MapTotals | undefined;
    let inComponents = false;
    let librarySummary = false;
    let executing: MapSection | undefined;
    for (const line of lines) {
        if (/Image component sizes/i.test(line)) {
            inComponents = true;
            executing = undefined;
            continue;
        }
        const exec = /^(Execution|Load) Region\s+(\S+)\s*\(([^)]*)\)\s*$/i.exec(line.trim());
        if (exec) {
            const size = /\bSize:\s*0x([0-9A-Fa-f]+)/i.exec(exec[3]);
            const max = /\bMax:\s*0x([0-9A-Fa-f]+)/i.exec(exec[3]);
            const base = /\b(?:Exec\s+)?base:\s*0x([0-9A-Fa-f]+)/i.exec(exec[3]);
            const section: MapSection = {
                name: exec[2], kind: /^load/i.test(exec[1]) ? 'load' : 'execution',
                address: base?.[1], size: size ? parseInt(size[1], 16) : 0,
                ...(max ? { max: parseInt(max[1], 16) } : {})
            };
            sections.push(section);
            executing = section.kind === 'execution' ? section : undefined;
            continue;
        }
        if (executing && /^\s*0x[0-9a-f]+\s+(?:0x[0-9a-f]+|-)\s+0x[0-9a-f]+\s+\w+\s+RW\b/i.test(line)) {
            executing.writable = true;
        }
        if (!inComponents && !/Grand Totals\s*$/i.test(line)) continue;
        const header = /^\s*Code\s+\(inc\.\s*data\)\s+RO\s+Data\s+RW\s+Data\s+ZI\s+Data\s+Debug\b(.*)$/i.exec(line);
        if (header) {
            librarySummary = /^\s*Library Name\s*$/i.test(header[1]);
            continue;
        }
        const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
        if (!row) continue;
        const [, code, , ro, rw, zi, , name] = row;
        const numbers = { code: Number(code), ro: Number(ro), rw: Number(rw), zi: Number(zi) };
        if (/^Grand Totals$/i.test(name)) {
            totals = numbers;
            inComponents = false;
            continue;
        }
        // Library aggregate rows repeat their member bytes.
        if (librarySummary || !/\.(o|obj|lib|a)(?:\([^)]*\))?$/i.test(name)) continue;
        modules.push({
            name: name.replace(/\\/g, '/'),
            ...numbers,
            total: numbers.code + numbers.ro + numbers.rw + numbers.zi
        });
    }
    report.sections = sections;
    report.linkerLimits = armLinkerLimits(sections);
    for (const symbol of armSymbols(lines)) {
        if (!/Code$/i.test(symbol.type)) continue;
        (report.functions ??= []).push({ name: `${symbol.name} · ${symbol.object}`, size: symbol.bytes });
        if (report.functions.length === maxNodes) break;
    }
    if (!modules.length) report.warnings.push('no object rows found in the component table');
    if (!totals && !modules.length) return report;
    return completeArm(report, modules, totals ?? sumModules(modules));
}

function sumModules(modules: MapModule[]): MapTotals {
    return modules.reduce<MapTotals>((total, module) => ({
        code: total.code + module.code, ro: total.ro + module.ro, rw: total.rw + module.rw, zi: total.zi + module.zi
    }), { code: 0, ro: 0, rw: 0, zi: 0 });
}

function completeArm(report: MapReport, modules: MapModule[], totals: MapTotals): MapReport {
    const romSegments = [
        { label: 'Code', size: totals.code },
        { label: 'RO data', size: totals.ro },
        { label: 'RW data', size: totals.rw }
    ].filter(segment => segment.size > 0);
    const ramSegments = [
        { label: 'RW data', size: totals.rw },
        { label: 'ZI data', size: totals.zi }
    ].filter(segment => segment.size > 0);
    const { flash: flashTotal, ram: ramTotal } = report.linkerLimits ?? {};
    const regions: MemoryRegion[] = [
        { id: 'rom', label: 'Flash', used: totals.code + totals.ro + totals.rw, segments: romSegments, ...(flashTotal ? { total: flashTotal } : {}) },
        { id: 'ram', label: 'RAM', used: totals.rw + totals.zi, segments: ramSegments, ...(ramTotal ? { total: ramTotal } : {}) }
    ];
    report.modules = modules;
    report.regions = regions;
    report.nodes = {
        rom: buildTree(modules, module => module.code + module.ro + module.rw),
        ram: buildTree(modules, module => module.rw + module.zi)
    };
    return report;
}

function armLinkerLimits(sections: MapSection[]): MapReport['linkerLimits'] {
    const flashName = /(?:^|[_.-])(?:I?ROM|FLASH)\d*(?:[_.-]|$)/i;
    const ramName = /^(?:RW|ZI)(?:[_.-]|$)|(?:^|[_.-])(?:I?RAM|S(?:D)?RAM|[DI]TCM)\d*(?:[_.-]|$)/i;
    const address = (section: MapSection) => parseInt(section.address ?? '', 16);
    const isRam = (section: MapSection) => !flashName.test(section.name) &&
        (ramName.test(section.name) || section.writable || (address(section) >= 0x20000000 && address(section) < 0x40000000));
    const sum = (items: MapSection[]) => items.reduce((total, section) =>
        total + (section.max === 0xffffffff ? 0 : section.max ?? 0), 0);
    const execution = sections.filter(section => section.kind === 'execution');
    const ram = execution.filter(isRam);
    const ramBases = new Set(ram.filter(section => section.address).map(address));
    const flashLoads = sections.filter(section => section.kind === 'load' && !isRam(section) && !ramBases.has(address(section)));
    // Use load regions for flash (including initialized RAM bytes), not their duplicate execution regions.
    const flash = sum(flashLoads) || sum(execution.filter(section =>
        !isRam(section) && (flashName.test(section.name) || address(section) < 0x20000000)));
    const ramTotal = sum(ram);
    return flash || ramTotal ? { ...(flash ? { flash } : {}), ...(ramTotal ? { ram: ramTotal } : {}) } : undefined;
}

/** L251 segment names are compiler-internal ("?PR?main?demo"). Show the
 *  symbol/module spelling in the memory report instead of the raw name. */
function displayM51SegmentName(name: string): string {
    const raw = name.trim().replace(/^"(.*)"$/, '$1');
    if (!raw) return raw;
    if (/^\?STACK\b/i.test(raw)) return 'STACK';
    const prefix = /^\?(PR|CO|XD|ED|BI|HC|HD|NC|EC|PD|ID|C)\?/i.exec(raw);
    if (prefix) {
        const parts = raw.slice(prefix[0].length).split('?');
        const symbol = parts[0] ?? '';
        const module = parts.slice(1).join('?');
        if (!module) return symbol;
        // Interrupt-vector segments use a numeric module ("?PR?IV?0").
        return /^\d+$/.test(module) ? `${symbol} ${module}` : `${symbol} (${module})`;
    }
    // Compiler-generated constants start with "?C_" (for example ?C_INITHDATA).
    if (/^\?C_/.test(raw)) return raw.slice(3);
    return raw;
}

function parseM51(path: string, lines: string[], c251: boolean): MapReport {
    const report = emptyReport(path, c251 ? 'm251' : 'm51');
    const segments: { label: string; size: number; rom: boolean; type: string }[] = [];
    const sections: MapSection[] = [];
    const nativeRow = /^\s*(CODE|REG|DATA|IDATA|XDATA|PDATA|BIT|CONST|EDATA|HDATA)\s+([0-9A-Fa-f]{4,8})H(?:\.[0-7])?\s+([0-9A-Fa-f]{4,8})H(?:\.([0-7]))?\s+\S+\s*(.*)$/i;
    const addressRow = /^\s*([0-9A-Fa-f]{4,8})H(?:\.[0-7])?\s+[0-9A-Fa-f]{4,8}H(?:\.[0-7])?\s+([0-9A-Fa-f]{4,8})H(?:\.([0-7]))?\s+\S+\s+\S+\s+(CODE|DATA|IDATA|XDATA|PDATA|BIT|EBIT|CONST|NCONST|HCONST|ECODE|EDATA|HDATA)\b\s*(.*)$/i;
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (/^\s*OVERLAY MAP OF MODULE/i.test(line)) break;
        const legacy = nativeRow.exec(line);
        const address = c251 ? addressRow.exec(line) : undefined;
        const row = legacy ?? (address && [address[0], address[4], address[1], address[2], address[3], address[5]]);
        if (!row) continue;
        const [, memoryClass, base, length, bits, name] = row;
        const size = parseInt(length, 16) + Number(bits ?? 0) / 8;
        if (!Number.isFinite(size) || size <= 0) continue;
        let nativeName = name.trim();
        // L251 wraps a long segment name onto a follow-up line, prefixing the rest with '-'.
        while (index + 1 < lines.length) {
            const continuation = /^\s+-(\S+)\s*$/.exec(lines[index + 1]);
            if (!continuation) break;
            nativeName += continuation[1];
            index++;
        }
        const type = memoryClass.toUpperCase();
        const label = displayM51SegmentName(nativeName) || type;
        segments.push({ label, size, rom: /CODE|CONST/.test(type), type });
        sections.push({ name: label, address: base, size });
    }
    if (!segments.length) report.warnings.push('no segment rows found in the 8051 map');
    const grouped = (rom: boolean): MemoryRegion => {
        const classes = new Map<string, number>();
        for (const segment of segments.filter(item => item.rom === rom)) {
            classes.set(segment.type, (classes.get(segment.type) ?? 0) + segment.size);
        }
        return {
            id: rom ? 'rom' : 'ram', label: rom ? 'CODE' : 'DATA',
            used: [...classes.values()].reduce((sum, size) => sum + size, 0),
            segments: Array.from(classes, ([label, size]) => ({ label, size }))
        };
    };
    if (segments.length) report.regions = [grouped(true), grouped(false)];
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
    const modules = Object.fromEntries(report.modules.map(module => [module.name, module.total]));
    return { modules, ...(report.regions.length ? {
        rom: report.regions.find(region => region.id === 'rom')?.used,
        ram: report.regions.find(region => region.id === 'ram')?.used,
        nodeSizes: { rom: treeSizes(report.nodes.rom), ram: treeSizes(report.nodes.ram) }
    } : {}) };
}

function treeSizes(nodes: MemoryNode[]): Record<string, number> {
    const sizes: Record<string, number> = Object.create(null);
    visitNodes(nodes, '', (node, key) => { sizes[key] = node.size; });
    return sizes;
}

function visitNodes(nodes: MemoryNode[], prefix: string, visit: (node: MemoryNode, key: string) => void): void {
    for (const node of nodes) {
        const key = `${prefix}/${node.name}`;
        visit(node, key);
        if (node.children) visitNodes(node.children, key, visit);
    }
}

/** Attach per-module and per-region deltas relative to a previous build. */
export function applySnapshot(report: MapReport, previous: MapSnapshot | undefined): void {
    if (!previous) return;
    for (const module of report.modules) {
        const before = previous.modules[module.name];
        if (typeof before === 'number' && Number.isFinite(before)) module.delta = module.total - before;
    }
    for (const region of report.regions) {
        const before = region.id === 'rom' ? previous.rom : previous.ram;
        if (typeof before === 'number' && Number.isFinite(before)) region.delta = region.used - before;
    }
    for (const id of ['rom', 'ram'] as const) {
        visitNodes(report.nodes[id], '', (node, key) => {
            const before = previous.nodeSizes?.[id]?.[key];
            if (typeof before === 'number' && Number.isFinite(before)) node.delta = node.size - before;
        });
    }
}
