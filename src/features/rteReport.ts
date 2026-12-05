import type { CmsisIntelliSense } from '../cmsisIntellisense';

/**
 * Read-only view of the RTE state already used for IntelliSense. It never
 * writes the project: component install/removal stays an explicit µVision job.
 */
export function formatRteReport(result: CmsisIntelliSense): string[] {
    const lines: string[] = [];
    if (!result.packages.length && !result.unresolved.length) {
        lines.push('No RTE components are selected for this target.');
    }
    for (const pack of result.packages) {
        lines.push(`${pack.vendor}::${pack.name} ${pack.version}`);
        if (!pack.components.length) lines.push('  (device pack, no component instances)');
        for (const component of pack.components) {
            const name = [component.className, component.group, component.sub].filter(Boolean).join(' / ');
            lines.push(`  - ${name || '(unnamed component)'}`);
        }
    }
    for (const missing of result.unresolved) lines.push(`UNRESOLVED ${missing}`);
    lines.push(`include paths: ${result.includePath.length}`);
    lines.push(`defines: ${result.defines.length}`);
    lines.push(`forced includes: ${result.forcedInclude?.length ?? 0}`);
    return lines;
}