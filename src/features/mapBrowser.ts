import { readFile, stat } from 'fs/promises';
import { armSymbols, mapTextDigest } from '../mapFile';
import type { MapReport } from '../report/protocol';

export interface MapBrowserItem {
    label: string;
    description: string;
    detail: string;
    kind: 'module' | 'section' | 'symbol';
    line?: number;
}

/** Revalidate the listing before using its line numbers in the picker. */
export async function readMapSymbols(map: MapReport): Promise<MapBrowserItem[] | undefined> {
    if (!map.sourceDigest || (map.format !== 'armclang' && map.format !== 'armlink')) return [];
    const info = await stat(map.source).catch(() => undefined);
    if (!info?.isFile() || info.size > 64 * 1024 * 1024) return;
    const text = await readFile(map.source, 'utf8').catch(() => undefined);
    if (!text || mapTextDigest(text) !== map.sourceDigest) return;
    return mapSymbolItems(text);
}

export function mapSymbolItems(text: string): MapBrowserItem[] {
    const rows: (MapBrowserItem & { bytes: number })[] = [];
    for (const { name, address, type, bytes, object, line } of armSymbols(text.split(/\r\n|\r|\n/))) {
        const icon = /data/i.test(type) ? 'symbol-variable' : 'symbol-function';
        rows.push({ kind: 'symbol', label: `$(${icon}) ${name}`, description: `${size(bytes)} · ${address}`,
            detail: `${type} · ${object}`, bytes, line });
    }
    return rows.sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label));
}

function size(value: number): string {
    return `${value.toLocaleString()} B`;
}

/**
 * Turns the parsed map into a stable, size-ordered list for a Quick Pick.
 * Modules and sections are kept separate because they answer different
 * questions: "what costs space" versus "where does it live".
 */
export function mapBrowserItems(map: MapReport, limit = 200): MapBrowserItem[] {
    const modules = [...map.modules]
        .filter(module => module.total > 0)
        .sort((left, right) => right.total - left.total || left.name.localeCompare(right.name))
        .slice(0, limit)
        .map(module => ({
            label: `$(symbol-module) ${module.name}`,
            description: `${size(module.total)} · code ${module.code} / ro ${module.ro} / rw ${module.rw} / zi ${module.zi}`,
            detail: `total 0x${module.total.toString(16)}`,
            kind: 'module' as const
        }));
    const sections = [...map.sections]
        .filter(section => section.size > 0)
        .sort((left, right) => right.size - left.size || left.name.localeCompare(right.name))
        .slice(0, limit)
        .map(section => ({
            label: `$(symbol-array) ${section.name}`,
            description: `${size(section.size)}${section.address ? ` · ${section.address}` : ''}`,
            detail: section.max === undefined ? 'section' : `section · max ${size(section.max)}`,
            kind: 'section' as const
        }));
    return [...modules, ...sections];
}
