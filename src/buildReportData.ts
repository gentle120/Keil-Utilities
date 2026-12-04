import { createHash } from 'crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'fs/promises';
import { basename, dirname, extname, join, relative } from 'path';
import type { Uri } from 'vscode';
import { buildArtifacts, outputDirectory, targetFirmware } from './artifacts';
import type { BuildReport } from './buildLog';
import { parseBuildTranscript } from './buildPhases';
import type { KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import { keilPathKey, keilOutputName, resolveKeilPath } from './KeilProjectDocument';
import { applySnapshot, mapTotals, readMapReport, snapshotOf, type MapSnapshot } from './mapFile';
import type { ArtifactKind, ArtifactRow, ReportBuild, ReportData, ReportDiagnostic, ReportLanguage } from './report/protocol';

const logLimit = 400 * 1024;

export interface ReportBuildInfo {
    at?: number;
    action?: 'build' | 'rebuild';
    started?: number;
    elapsedMs?: number;
    status?: 'ready' | 'preparing' | 'confirming' | 'running' | 'cancelling' | 'success' | 'warnings' | 'failed' | 'cancelled' | 'started';
}

export interface ReportInput {
    language: ReportLanguage;
    revision: number;
    project: KeilProjectDocument;
    target: KeilTarget;
    report?: BuildReport;
    log?: string;
    build?: ReportBuildInfo;
}

/** Assemble everything the report webview renders. Read-only: the only write
 *  is the memory snapshot used for the delta column. */
export async function collectReportData(input: ReportInput, storage: Uri | undefined, options: { memoryDelta?: boolean } = {}): Promise<ReportData> {
    const { project, target } = input;
    const output = outputDirectory(project, target);
    const listing = target.listing ? resolveKeilPath(dirname(project.path), target.listing) : output;
    const notes: string[] = [];
    const diagnostics = reportDiagnostics(input.report, dirname(project.path));
    const transcriptLog = input.log && input.log.length > logLimit
        ? input.log.slice(0, Math.round(logLimit / 6)) + '\n[... ' + Math.round((input.log.length - logLimit) / 1024) + ' KB omitted ...]\n' + input.log.slice(-Math.round(logLimit * 5 / 6))
        : input.log;
    if (input.log && transcriptLog !== input.log) notes.push(`log trimmed to ${Math.round(logLimit / 1024)} KB (head and tail kept)`);
    const transcript = parseBuildTranscript(transcriptLog, diagnostics, input.build?.elapsedMs);
    const artifacts = await readArtifacts(project, target, output);
    const firmware = targetFirmware(project, target);
    const memory = await readMemory(project, target, output, listing, firmPath => artifacts.find(entry => keilPathKey(entry.path) === keilPathKey(firmPath))?.path);
    const capacity = await readCapacity(project, target);
    if (memory && capacity) {
        // The map can omit the execution-region ceiling; fall back to the
        // target's configured IRAM/IROM size so the report still shows capacity.
        for (const region of memory.regions) {
            const total = region.id === 'ram' ? capacity.ram : capacity.flash;
            if (total && (!region.total || total > region.total)) region.total = total;
        }
    }
    if (memory) {
        if (options.memoryDelta !== false) await applyDelta(memory, storage, project, target);
    } else {
        notes.push('no linker listing found: enable "Linker Listing" in the target options to get the memory view');
    }
    const size = buildSize(input.report, memory);
    const status = input.build?.status;
    const result: ReportBuild['result'] = status === 'success' || status === 'warnings' || status === 'failed' || status === 'cancelled'
        ? status
        : status === 'running' || status === 'started' || status === 'preparing' || status === 'confirming' ? 'running'
        : input.report && input.report.errors > 0 ? 'failed' : input.report ? 'success' : 'unknown';
    const build = {
        ...(input.build?.at ? { at: input.build.at } : {}),
        result,
        ...(transcript.elapsedMs ? { elapsedMs: transcript.elapsedMs } : {}),
        errors: input.report?.errors ?? diagnostics.filter(entry => entry.severity === 'error').length,
        warnings: input.report?.warnings ?? diagnostics.filter(entry => entry.severity === 'warning').length,
        ...(input.report?.compiler ? { compiler: [input.report.compiler.version, input.report.compiler.path].filter(Boolean).join(' · ') } : {}),
        hasTotals: input.report?.hasTotals ?? false
    };
    return {
        language: input.language,
        revision: input.revision,
        project: {
            name: project.name, path: project.path, target: target.name,
            ...(target.device ? { device: target.device } : {}), toolchain: target.toolchain
        },
        outputDirectory: output,
        listingDirectory: listing,
        build,
        ...(size ? { size } : {}),
        capacity,
        diagnostics,
        units: transcript.units,
        phases: transcript.phases,
        ...(memory ? { memory } : {}),
        artifacts,
        ...(transcriptLog ? { log: { text: transcriptLog, truncated: transcriptLog !== input.log } } : {}),
        notes,
        generatedAt: Date.now()
    };
}

function reportDiagnostics(report: BuildReport | undefined, root: string): ReportDiagnostic[] {
    if (!report) return [];
    return report.diagnostics.map(diagnostic => ({
        severity: diagnostic.severity,
        file: diagnostic.file,
        displayFile: relativeDisplay(root, diagnostic.file),
        line: diagnostic.line + 1,
        column: diagnostic.column + 1,
        ...(diagnostic.code ? { code: diagnostic.code } : {}),
        message: diagnostic.message
    }));
}

function relativeDisplay(root: string, file: string): string {
    const rel = relative(root, file);
    return (rel && !rel.startsWith('..') ? rel : file).replace(/\\/g, '/');
}

function buildSize(report: BuildReport | undefined, memory: Awaited<ReturnType<typeof readMapReport>>): ReportData['size'] {
    const parsed = report?.size;
    if (parsed?.kind === 'arm') {
        return { kind: 'arm', code: 0, ro: 0, rw: 0, zi: 0, flash: parsed.flash, ram: parsed.ram };
    }
    if (parsed?.kind === '8051') {
        return {
            kind: '8051', code: parsed.code, data: Number(parsed.data) || 0, xdata: parsed.xdata,
            ...(parsed.constant !== undefined ? { constant: parsed.constant } : {}),
            ...(parsed.extendedData !== undefined ? { extendedData: parsed.extendedData } : {})
        };
    }
    if (memory) {
        const totals = mapTotals(memory);
        return { kind: 'arm', code: totals.code, ro: totals.ro, rw: totals.rw, zi: totals.zi, flash: totals.flash, ram: totals.ram };
    }
}

async function readArtifacts(project: KeilProjectDocument, target: KeilTarget, output: string): Promise<ArtifactRow[]> {
    const files = await buildArtifacts(project, target).catch(() => []);
    const firmware = targetFirmware(project, target);
    const rows: ArtifactRow[] = [];
    for (const file of files) {
        const info = await stat(file).catch(() => undefined);
        if (!info?.isFile()) continue;
        rows.push({
            name: basename(file), path: file, directory: dirname(file), size: info.size, modified: info.mtimeMs,
            kind: artifactKind(file), primary: !!firmware && keilPathKey(file) === keilPathKey(firmware)
        });
    }
    if (!target.output?.name) return rows;
    const expected = keilOutputName(target.output);
    if (expected && !rows.some(row => row.primary)) {
        const candidate = join(output, basename(expected));
        const info = await stat(candidate).catch(() => undefined);
        if (info?.isFile()) {
            rows.push({
                name: basename(candidate), path: candidate, directory: dirname(candidate), size: info.size,
                modified: info.mtimeMs, kind: artifactKind(candidate), primary: true
            });
        }
    }
    return rows.sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
}

function artifactKind(file: string): ArtifactKind {
    switch (extname(file).toLowerCase()) {
        case '.axf': case '.elf': case '.out': return 'axf';
        case '.hex': return 'hex';
        case '.bin': return 'bin';
        case '.map': return 'map';
        case '.m51': case '.m251': case '.lst': return 'listing';
        case '.lib': return 'lib';
        default: return 'other';
    }
}

async function readMemory(project: KeilProjectDocument, target: KeilTarget, output: string, listing: string,
    fallback: (path: string) => string | undefined): Promise<Awaited<ReturnType<typeof readMapReport>>> {
    const candidates: string[] = [];
    const firmware = targetFirmware(project, target);
    if (firmware) {
        const stem = basename(firmware, extname(firmware));
        candidates.push(join(listing, `${stem}.map`), join(output, `${stem}.map`), join(listing, `${stem}.m51`), join(output, `${stem}.m51`));
    }
    const chosen = candidates.find(Boolean);
    for (const candidate of candidates) {
        const report = await readMapReport(candidate);
        if (report) return report;
    }
    const fallbackPath = chosen && fallback(chosen);
    return fallbackPath ? readMapReport(fallbackPath) : undefined;
}

export function memoryCapacity(text: string, targetName: string): ReportData['capacity'] {
    // Every <Target> block carries its own copy, so scope the scan to this target.
    const blocks = text.match(/<Target>[\s\S]*?<\/Target>/g) ?? [];
    const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const scoped = blocks.find(block => new RegExp('<TargetName>\\s*' + escaped + '\\s*</TargetName>').test(block))
        ?? (blocks.length === 1 ? blocks[0] : undefined);
    if (!scoped) return;
    // uVision writes either IRAM(0x20000000,0x00005000) or the range form
    // IRAM(0x20000000-0x20004FFF). Some projects only carry the per-bank
    // <IRAM><Size> elements, so fall back to those as well.
    const sizes = (prefix: 'IRAM' | 'IROM') => {
        let total = 0;
        const range = new RegExp(`${prefix}\\d*\\(0x([0-9A-Fa-f]+)\\s*-\\s*0x([0-9A-Fa-f]+)\\)`, 'g');
        const pair = new RegExp(`${prefix}\\d*\\(0x[0-9A-Fa-f]+\\s*,\\s*0x([0-9A-Fa-f]+)\\)`, 'g');
        let match: RegExpExecArray | null;
        while ((match = range.exec(scoped))) total += Math.max(0, parseInt(match[2], 16) - parseInt(match[1], 16) + 1);
        while ((match = pair.exec(scoped))) total += parseInt(match[1], 16);
        if (total) return total;
        const bank = new RegExp(`<${prefix}\\d*>[\\s\\S]*?<\\/\\s*${prefix}\\d*>`, 'g');
        while ((match = bank.exec(scoped))) total += parseInt(/<Size>\s*0x([0-9A-Fa-f]+)\s*<\/Size>/i.exec(match[0])?.[1] ?? '', 16) || 0;
        return total || undefined;
    };
    const flash = sizes('IROM');
    const ram = sizes('IRAM');
    return flash || ram ? { ...(flash ? { flash } : {}), ...(ram ? { ram } : {}) } : undefined;
}

async function readCapacity(project: KeilProjectDocument, target: KeilTarget): Promise<ReportData['capacity']> {
    if (target.product !== 'ARM') return;
    const text = await readFile(project.path, 'utf8').catch(() => undefined);
    if (!text) return;
    return memoryCapacity(text, target.name);
}

async function applyDelta(memory: NonNullable<ReportData['memory']>, storage: Uri | undefined,
    project: KeilProjectDocument, target: KeilTarget): Promise<void> {
    const snapshot = snapshotOf(memory);
    if (!storage) return;
    const directory = join(storage.fsPath, 'builds');
    const { file, legacy } = baselineFiles(directory, project, target);
    const previous = await readFile(file, 'utf8').catch(() => readFile(legacy, 'utf8')).then(text => {
        try {
            const parsed = JSON.parse(text) as Partial<MapSnapshot> | undefined;
            return parsed && typeof parsed === 'object' && parsed.modules && typeof parsed.modules === 'object'
                ? parsed as MapSnapshot : undefined;
        } catch { return undefined; }
    }, () => undefined);
    if (previous) applySnapshot(memory, previous);
    await mkdir(directory, { recursive: true }).catch(() => undefined);
    await writeFile(file, JSON.stringify(snapshot), 'utf8').catch(() => undefined);
}

function safe(value: string): string {
    return value.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'target';
}

/** Baseline snapshot location; the path hash keeps same-named projects in different folders apart. */
export function baselineFiles(directory: string, project: KeilProjectDocument, target: KeilTarget): { file: string; legacy: string } {
    const stem = `${basename(project.path, extname(project.path))}-${safe(target.name)}`;
    const pathHash = createHash('sha256').update(keilPathKey(project.path)).digest('hex').slice(0, 12);
    return { file: join(directory, `${stem}-${pathHash}.json`), legacy: join(directory, `${stem}.json`) };
}
