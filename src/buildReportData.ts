import { createHash, randomUUID } from 'crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'fs/promises';
import { basename, dirname, extname, join, relative } from 'path';
import type { Uri } from 'vscode';
import { buildArtifacts, linkerListingLocations, outputDirectory, readFirmware, sameFirmware, targetFirmware, type FirmwareFile } from './artifacts';
import { unlocatedHeadline, type BuildReport } from './buildLog';
import { parseBuildTranscript } from './buildPhases';
import type { BuildHistoryStore } from './features/buildHistory';
import type { KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import { keilPathKey, keilOutputName, resolveKeilPath } from './KeilProjectDocument';
import { decodeKeilXml, element, elements, parseXml, value, type XmlNode } from './keilXml';
import { applySnapshot, mapTotals, readMapReport, snapshotOf, type MapSnapshot } from './mapFile';
import { armCpuMemory } from './nativeTargetOptions';
import type { ArtifactKind, ArtifactRow, MapReport, ReportBuild, ReportData, ReportDiagnostic, ReportLanguage, ReportToolMessage } from './report/protocol';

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
    projectBytes?: Buffer;
    target: KeilTarget;
    report?: BuildReport;
    log?: string;
    build?: ReportBuildInfo;
    capturedMemory?: CapturedReportMemory;
}

export interface CapturedReportMemory {
    readonly owner: string;
    readonly map: MapReport | undefined;
    readonly previous?: MapSnapshot;
    readonly reused?: boolean;
}

/** Assemble a report without changing the build or the delta baseline. */
export async function collectReportData(input: ReportInput, storage: Uri | undefined, options: {
    memoryDelta?: boolean;
    capacityWarningPercent?: number;
    history?: BuildHistoryStore;
} = {}): Promise<ReportData> {
    const { project, target } = input;
    const output = outputDirectory(project, target);
    const listing = target.listing ? resolveKeilPath(dirname(project.path), target.listing) : output;
    const notes: string[] = [];
    const diagnostics = reportDiagnostics(input.report, dirname(project.path));
    const transcriptLog = input.log && input.log.length > logLimit
        ? input.log.slice(0, Math.round(logLimit / 6)) + '\n[... ' + Math.round((input.log.length - logLimit) / 1024) + ' KB omitted ...]\n' + input.log.slice(-Math.round(logLimit * 5 / 6))
        : input.log;
    if (input.log && transcriptLog !== input.log) notes.push(input.language === 'zh-cn'
        ? `构建日志已裁剪至 ${Math.round(logLimit / 1024)} KB，保留开头和末尾。`
        : `Log trimmed to ${Math.round(logLimit / 1024)} KB (head and tail kept).`);
    const transcript = parseBuildTranscript(input.log, diagnostics, input.build?.elapsedMs, {
        root: dirname(project.path),
        sources: target.groups?.flatMap(group => group.files.map(file => file.path)),
        errors: input.report?.errors,
        failed: input.build?.status === 'failed'
    });
    const capture = input.capturedMemory?.owner === baselineOwner(project, target) ? input.capturedMemory : undefined;
    // Even a rejected or explicitly empty snapshot rules out borrowing another target's listing.
    const diskOnly = !input.build && !input.report && !input.log && !input.capturedMemory;
    const threshold = options.capacityWarningPercent ?? 90;
    const [artifacts, memory, capacity, history] = await Promise.all([
        readArtifacts(project, target, output, storage?.fsPath),
        capture ? capture.map && structuredClone({ ...capture.map, functions: undefined }) : diskOnly ? readMemory(project, target) : undefined,
        readCapacity(project, target, input.projectBytes),
        options.history?.forReport(project.path, target.name, input.language === 'zh-cn' ? 'zh-CN' : 'en', capture)
    ]);
    if (memory) delete memory.functions;
    const memorySource: ReportData['memorySource'] = memory?.regions.length
        ? (capture ? (capture.reused ? 'reused' : 'captured') : 'disk')
        : input.report?.size ? 'log' : 'unavailable';
    if (memory && memorySource === 'captured' && options.memoryDelta !== false) applySnapshot(memory, capture?.previous);
    const size = buildSize(input.report, memory);
    const status = input.build?.status;
    const result: ReportBuild['result'] = status === 'success' || status === 'warnings' || status === 'failed' || status === 'cancelled'
        ? status
        : status === 'running' || status === 'started' || status === 'preparing' || status === 'confirming' ? 'running'
        : input.report && input.report.errors > 0 ? 'failed' : input.report ? 'success' : 'unknown';
    const build = {
        at: input.build?.at ?? input.build?.started,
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
        capacityWarningPercent: Number.isInteger(threshold) && threshold >= 0 && threshold <= 100 ? threshold : 90,
        history,
        diagnostics,
        toolMessages: (input.report?.messages ?? []).map(reportToolMessage),
        ...(input.report?.messagesTruncated ? { toolMessagesTruncated: true } : {}),
        units: transcript.units,
        phases: transcript.phases,
        ...(memory ? { memory } : {}),
        memorySource,
        ...(diskOnly && memorySource === 'unavailable' ? { listingIssue: memory ? 'unreadable' : 'missing' } : {}),
        artifacts,
        ...(transcriptLog ? { log: { text: transcriptLog, truncated: transcriptLog !== input.log } } : {}),
        notes,
        generatedAt: Date.now()
    };
}

function reportToolMessage(message: string): ReportToolMessage {
    const first = message.trimStart().split(/\r?\n/, 1)[0];
    const headline = unlocatedHeadline(first) ?? first;
    const level = /(?:^\**\s*|:\s*)(?:fatal\s+)?(error|warning)(?=[:\s]|$)/i.exec(headline)?.[1].toLowerCase();
    return { severity: level === 'warning' ? 'warning' : 'error', message };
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

export function buildSize(report: BuildReport | undefined, memory: MapReport | undefined): ReportData['size'] {
    const parsed = report?.size;
    if (parsed?.kind === 'arm') return parsed;
    if (parsed?.kind === '8051') {
        // BL51/LX51 report bytes.bits, so 12.3 occupies 12 bytes and 3 bits.
        const [bytes, bits = '0'] = parsed.data.split('.');
        return {
            kind: '8051', code: parsed.code, data: Number(bytes) + Number(bits) / 8, xdata: parsed.xdata,
            ...(parsed.constant !== undefined ? { constant: parsed.constant } : {}),
            ...(parsed.extendedData !== undefined ? { extendedData: parsed.extendedData } : {})
        };
    }
    if (memory?.regions.length) {
        if (memory.format === 'm51' || memory.format === 'm251') {
            const size = (id: 'rom' | 'ram', pattern: RegExp) =>
                memory.regions.find(region => region.id === id)?.segments
                    .filter(segment => pattern.test(segment.label)).reduce((sum, segment) => sum + segment.size, 0) ?? 0;
            return {
                kind: '8051', code: size('rom', /CODE/), constant: size('rom', /CONST/),
                data: size('ram', /^(?:REG|DATA|IDATA|BIT)$/), xdata: size('ram', /^(?:XDATA|PDATA)$/),
                ...(memory.format === 'm251' ? { extendedData: size('ram', /^(?:EDATA|HDATA)$/) } : {})
            };
        }
        const totals = mapTotals(memory);
        return { kind: 'arm', code: totals.code, ro: totals.ro, rw: totals.rw, zi: totals.zi, flash: totals.flash, ram: totals.ram };
    }
}

async function readArtifacts(project: KeilProjectDocument, target: KeilTarget, output: string, storageRoot?: string): Promise<ArtifactRow[]> {
    const files = await buildArtifacts(project, target, storageRoot).catch(() => []);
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

async function readMemory(project: KeilProjectDocument, target: KeilTarget, allowListing?: ReadonlySet<string>,
    existingListings?: ReadonlyMap<string, FirmwareFile>): Promise<MapReport | undefined> {
    if (allowListing?.size === 0 && !existingListings?.size) return;
    const location = linkerListingLocations(project, target);
    if (!location) return;
    const stem = location.stem.toLowerCase();
    const extensions = target.product === 'C251' ? ['.m251', '.map', '.m51']
        : target.product === 'C51' ? ['.m51', '.map'] : ['.map'];
    let partial: MapReport | undefined;
    const score = (map: MapReport) => map.format === 'unknown' ? 0 : map.regions.length ? 2 : 1;
    const listings = await Promise.all(location.folders.map(async directory => {
        const names = await readdir(directory, { withFileTypes: true }).catch(() => []);
        return new Map(names.filter(entry => entry.isFile()).map(entry => [entry.name.toLowerCase(), join(directory, entry.name)]));
    }));
    for (const extension of extensions) {
        for (const entries of listings) {
            const candidate = entries.get(`${stem}${extension}`);
            if (!candidate) continue;
            const key = keilPathKey(candidate);
            const existing = existingListings?.get(key);
            if (allowListing && !allowListing.has(key) && !existing) continue;
            if (existing && !sameFirmware(existing, await readFirmware(candidate))) continue;
            const report = await readMapReport(candidate);
            if (existing && !sameFirmware(existing, await readFirmware(candidate))) continue;
            if (!report) continue;
            if (report.modules.length || ((report.format === 'm51' || report.format === 'm251') && report.regions.length)) return report;
            if (!partial || score(report) > score(partial)) partial = report;
        }
    }
    return partial;
}

export function memoryCapacity(text: string, targetName: string): ReportData['capacity'] {
    let targets: XmlNode[];
    try {
        targets = elements(element(parseXml(text), 'Targets'), 'Target');
    } catch {
        return;
    }
    const scoped = targets.find(target => value(target, 'TargetName') === targetName);
    if (!scoped) return;
    const banks = armCpuMemory(value(scoped, 'TargetOption', 'TargetCommonOption', 'Cpu') ?? value(scoped, 'Cpu'));
    // Chip capacity is independent of how the target or scatter file allocates it.
    const sizes = (prefix: 'IRAM' | 'IROM') => {
        let total = banks.reduce((sum, bank) => bank.name.startsWith(prefix) ? sum + bank.size : sum, 0);
        if (total) return total;
        const bank = new RegExp(`^${prefix}\\d*$`, 'i');
        const walk = (node: XmlNode): void => {
            if (bank.test(node.name)) {
                const size = value(node, 'Size');
                if (size && /^0x[0-9A-F]+$/i.test(size)) total += parseInt(size, 16);
            }
            for (const child of node.children) walk(child);
        };
        walk(scoped);
        return total || undefined;
    };
    const flash = sizes('IROM');
    const ram = sizes('IRAM');
    return flash || ram ? { ...(flash ? { flash } : {}), ...(ram ? { ram } : {}) } : undefined;
}

async function readCapacity(project: KeilProjectDocument, target: KeilTarget, projectBytes?: Buffer): Promise<ReportData['capacity']> {
    if (target.product !== 'ARM') return;
    const bytes = projectBytes ?? await readFile(project.path).catch(() => undefined);
    try {
        return bytes && memoryCapacity(decodeKeilXml(bytes).text, target.name);
    } catch {
        return;
    }
}

/** Call once while the completed full build still owns its linker output. */
export async function captureReportMemory(project: KeilProjectDocument, target: KeilTarget,
    storage: Uri | undefined, allowListing?: ReadonlySet<string>,
    existingListings?: ReadonlyMap<string, FirmwareFile>): Promise<CapturedReportMemory> {
    const map = await readMemory(project, target, allowListing, existingListings);
    const owner = baselineOwner(project, target);
    if (!map?.regions.length || !storage) return { owner, map };
    const directory = join(storage.fsPath, 'builds');
    const { file } = baselineFiles(directory, project, target);
    const previous = await readFile(file, 'utf8').then(text => {
        try {
            const parsed = JSON.parse(text) as Partial<MapSnapshot> | undefined;
            return parsed && typeof parsed === 'object' && parsed.modules && typeof parsed.modules === 'object' && !Array.isArray(parsed.modules)
                ? parsed as MapSnapshot : undefined;
        } catch { return undefined; }
    }, () => undefined);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await mkdir(directory, { recursive: true });
        await writeFile(temporary, JSON.stringify(snapshotOf(map)), 'utf8');
        await rename(temporary, file);
    } catch {
        // Reports still work when optional workspace storage is unavailable.
        await rm(temporary, { force: true }).catch(() => undefined);
    }
    return { owner, map, previous };
}

function safe(value: string): string {
    return value.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'target';
}

export function baselineOwner(project: Pick<KeilProjectDocument, 'path'>, target: Pick<KeilTarget, 'name'>): string {
    return JSON.stringify([keilPathKey(project.path), target.name]);
}

/** Hash the exact project and raw target name; the filename's prefix is only for readability. */
export function baselineFiles(directory: string, project: KeilProjectDocument, target: KeilTarget): { file: string; legacy: string } {
    const stem = `${basename(project.path, extname(project.path))}-${safe(target.name)}`;
    const pathHash = createHash('sha256').update(baselineOwner(project, target)).digest('hex').slice(0, 16);
    return { file: join(directory, `${stem}-${pathHash}.json`), legacy: join(directory, `${stem}.json`) };
}
