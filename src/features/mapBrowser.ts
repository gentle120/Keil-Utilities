import type { MapReport } from '../report/protocol';

export interface MapBrowserItem {
    label: string;
    description: string;
    detail: string;
    kind: 'module' | 'section';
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