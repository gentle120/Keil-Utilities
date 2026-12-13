import { createHash } from 'crypto';
import { appendFile, mkdir, readFile, writeFile } from 'fs/promises';
import { basename, dirname } from 'path';
import type { BuildReport } from '../buildLog';
import { baselineOwner, buildSize, type CapturedReportMemory } from '../buildReportData';
import type { BuildAttempt } from '../domain/status';
import { keilPathKey } from '../KeilProjectDocument';
import type { BuildSize, MapReport, ReportHistoryRow } from '../report/protocol';
import { translate, type Language } from '../strings';

export interface BuildHistoryEntry {
    projectPath: string;
    target: string;
    action: 'build' | 'rebuild';
    started: number;
    elapsedMs?: number;
    status: string;
    errors?: number;
    warnings?: number;
    scope?: BuildAttempt['scope'];
    confirmed?: boolean;
    unchanged?: boolean;
    exitCode?: number;
    size?: BuildSize;
    sizeSource?: 'log' | 'captured';
    modules?: Record<string, number>;
    functions?: Record<string, number>;
    // Older rows used `code` for the exit code. Never infer sizes from flat fields.
    code?: number;
    ro?: number;
    rw?: number;
    zi?: number;
}

// Persist bounded measurements by identity only. Resolve names from a verified
// capture for this target; never guess that a missing symbol measured zero.
function measurements(map: MapReport, kind: 'modules' | 'functions') {
    const unique = new Map<string, number | undefined>();
    for (const row of map[kind] ?? []) {
        const bytes = 'total' in row ? row.total : row.size;
        unique.set(row.name, unique.has(row.name) ? undefined : bytes);
    }
    return [...unique].filter((row): row is [string, number] => validNumber(row[1]))
        .sort((a, b) => b[1] - a[1]).slice(0, 128)
        .map(([name, bytes]) => ({ name, bytes, key: createHash('sha256').update(name).digest('hex').slice(0, 24) }));
}

function confirmedTarget(entry: BuildHistoryEntry): boolean {
    return entry.scope === 'target' && entry.confirmed === true && entry.unchanged === false
        && (entry.status === 'success' || entry.status === 'warnings') && entry.errors === 0
        && (entry.exitCode === undefined || entry.exitCode === 0 || entry.exitCode === 1);
}

export function buildHistoryEntry(attempt: BuildAttempt, report?: BuildReport): BuildHistoryEntry {
    const capture = attempt.capturedMemory;
    const entry: BuildHistoryEntry = {
        projectPath: attempt.projectPath, target: attempt.target, action: attempt.action, scope: attempt.scope,
        started: attempt.started, elapsedMs: attempt.elapsed, status: attempt.status.kind,
        errors: report?.errors, warnings: report?.warnings,
        confirmed: attempt.confirmed === true, unchanged: !!(attempt.unchanged || capture?.reused)
    };
    if (attempt.exit && Number.isSafeInteger(Number(attempt.exit))) entry.exitCode = Number(attempt.exit);
    if (!confirmedTarget(entry)) return entry;

    const log = report?.hasTotals && report.size ? report : undefined;
    const owner = baselineOwner({ path: attempt.projectPath }, { name: attempt.target });
    const map = capture?.owner === owner && capture.map?.format !== 'unknown' ? capture.map : undefined;
    const size = buildSize(log, map);
    if (size) {
        entry.size = size;
        entry.sizeSource = log ? 'log' : 'captured';
        if (map && size.kind === 'arm') {
            for (const key of ['modules', 'functions'] as const) {
                const rows = measurements(map, key);
                if (rows.length) entry[key] = Object.fromEntries(rows.map(row => [row.key, row.bytes]));
            }
        }
    }
    return entry;
}

function validNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

/** Intersect only measured fields. Missing values (including elapsed time) are not zero. */
function sizes(entry: BuildHistoryEntry): Map<string, number> {
    const result = new Map<string, number>();
    if (!confirmedTarget(entry) || (entry.sizeSource !== 'log' && entry.sizeSource !== 'captured')) return result;
    const size = entry.size;
    const add = (name: string, value?: number) => {
        if (validNumber(value)) result.set(name, value);
    };
    if (size?.kind === 'arm') {
        add('Flash', size.flash);
        add('RAM', size.ram);
    } else if (size?.kind === '8051') {
        add('CODE', size.code);
        add('DATA', size.data);
        add('XDATA', size.xdata);
        add('EDATA + HDATA', size.extendedData);
        add('CONST', size.constant);
    }
    return result;
}

export interface BuildMetric {
    label: string;
    before: number;
    after: number;
    delta: number;
}

export function compareBuilds(before: BuildHistoryEntry, after: BuildHistoryEntry, language: Language = 'en'): BuildMetric[] {
    if (before.started >= after.started || before.target !== after.target ||
        keilPathKey(before.projectPath) !== keilPathKey(after.projectPath) || before.size?.kind !== after.size?.kind) return [];
    const rows: BuildMetric[] = [];
    const add = (label: string, a: number, b: number) => {
        rows.push({ label, before: a, after: b, delta: b - a });
    };
    const next = sizes(after);
    for (const [name, value] of sizes(before)) {
        const result = next.get(name);
        if (result !== undefined) add(`${name} (B)`, value, result);
    }
    if (rows.length && validNumber(before.elapsedMs) && validNumber(after.elapsedMs)) {
        add(translate(language, 'buildHistoryElapsed'), Math.round(before.elapsedMs), Math.round(after.elapsedMs));
    }
    return rows;
}

export interface BuildHistoryItem {
    label: string;
    description: string;
    detail: string;
    entry: BuildHistoryEntry;
}

export function buildHistoryItems(entries: readonly BuildHistoryEntry[], language: Language = 'en'): BuildHistoryItem[] {
    const date = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'medium' });
    const count = (value?: number) => validNumber(value) ? String(value) : '–';
    return entries.map(entry => {
        const action = translate(language, entry.scope === 'file' ? 'compileFile' : entry.action);
        const status = entry.status === 'success' || entry.status === 'warnings' || entry.status === 'cancelled' || entry.status === 'failed'
            ? translate(language, entry.status, action) : entry.status;
        const info = [translate(language, 'buildHistoryCounts', count(entry.errors)).replace('{1}', count(entry.warnings))];
        if (entry.unchanged) info.push(translate(language, 'buildHistoryUnchanged'));
        else if (entry.scope === 'target' && !entry.confirmed && (entry.status === 'success' || entry.status === 'warnings')) {
            info.push(translate(language, 'buildHistoryUnconfirmed'));
        }
        if (validNumber(entry.elapsedMs)) info.push(`${Math.round(entry.elapsedMs)} ms`);
        const metrics = sizes(entry);
        if (metrics.size) {
            info.push(translate(language, entry.sizeSource === 'log' ? 'buildHistoryLog' : 'buildHistoryCaptured'));
            for (const [name, value] of metrics) info.push(`${name} ${value} B`);
        }
        if (Number.isSafeInteger(entry.exitCode)) info.push(translate(language, 'exitCode', String(entry.exitCode)));
        return {
            label: `${basename(entry.projectPath)} · ${entry.target}`,
            description: `${date.format(entry.started)} · ${status}`,
            detail: info.join(' · '),
            entry
        };
    });
}

export function formatBuildComparison(before: BuildHistoryItem, after: BuildHistoryItem, language: Language): string {
    const metrics = compareBuilds(before.entry, after.entry, language);
    if (!metrics.length) return '';
    const baseline = translate(language, 'buildHistoryBaseline');
    const newer = translate(language, 'buildHistoryNew');
    const source = (item: BuildHistoryItem) => translate(language,
        item.entry.sizeSource === 'log' ? 'buildHistoryLog' : 'buildHistoryCaptured');
    const rows = [
        [translate(language, 'buildHistoryMetric'), baseline, newer, translate(language, 'buildHistoryDelta')],
        ...metrics.map(row => [row.label, String(row.before), String(row.after), `${row.delta > 0 ? '+' : ''}${row.delta}`])
    ];
    // The translated headings use double-width Han characters in the output channel.
    const width = (value: string) => value.replace(/\p{Script=Han}/gu, '  ').length;
    const widths = rows[0].map((_, index) => Math.max(...rows.map(row => width(row[index]))));
    return [
        translate(language, 'buildHistoryCompare'),
        `${after.entry.projectPath} · ${after.entry.target}`,
        `${baseline} · ${before.description} · ${source(before)}`,
        `${newer} · ${after.description} · ${source(after)}`,
        '',
        ...rows.map(row => row.map((text, index) => {
            const space = ' '.repeat(widths[index] - width(text));
            return index ? space + text : text + space;
        }).join('   '))
    ].join('\n');
}

const maxEntries = 500;

/** Append-only JSONL history with a bounded file size; corrupt lines are ignored. */
export class BuildHistoryStore {
    private pendingWrite = Promise.resolve();

    constructor(private readonly file: string) {}

    record(entry: BuildHistoryEntry): Promise<void> {
        return this.write(async () => {
            await mkdir(dirname(this.file), { recursive: true });
            await appendFile(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
            const entries = await this.readAll();
            if (entries.length > maxEntries) {
                const kept = entries.slice(-maxEntries);
                await writeFile(this.file, kept.map(value => `${JSON.stringify(value)}\n`).join(''), 'utf8');
            }
        });
    }

    async recent(limit = 20): Promise<BuildHistoryEntry[]> {
        await this.pendingWrite;
        const entries = await this.readAll();
        return entries.slice(-Math.max(1, limit));
    }

    async comparisonChoices(projectPath: string, target: string) {
        const projectKey = keilPathKey(projectPath);
        const entries = (await this.recent(maxEntries))
            .filter(entry => entry.target === target && keilPathKey(entry.projectPath) === projectKey && sizes(entry).size)
            .sort((a, b) => b.started - a.started);
        const newer = entries.filter((after, index) =>
            entries.some((before, other) => other > index && compareBuilds(before, after).length));
        return { newer, baselines: (after: BuildHistoryEntry) => entries.filter(before => compareBuilds(before, after).length) };
    }

    async forReport(projectPath: string, target: string, language: Language, capture?: CapturedReportMemory): Promise<ReportHistoryRow[]> {
        const projectKey = keilPathKey(projectPath);
        const rows = (await this.recent(maxEntries))
            .filter(row => row.target === target && keilPathKey(row.projectPath) === projectKey)
            .sort((a, b) => b.started - a.started).slice(0, 50);
        const map = capture?.owner === baselineOwner({ path: projectPath }, { name: target }) ? capture.map : undefined;
        const names = map && map.format !== 'unknown' ? {
            modules: measurements(map, 'modules'), functions: measurements(map, 'functions')
        } : undefined;
        return buildHistoryItems(rows, language).map(({ description, detail, entry }) => {
            const metrics = sizes(entry);
            const row: ReportHistoryRow = { started: entry.started, description, detail, metrics: Object.fromEntries(metrics) };
            if (!metrics.size) return row;
            if (validNumber(entry.elapsedMs)) row.elapsedMs = Math.round(entry.elapsedMs);
            if (names && entry.size?.kind === 'arm') {
                for (const key of ['modules', 'functions'] as const) {
                    const values = entry[key];
                    if (!values || typeof values !== 'object') continue;
                    const matched = names[key].filter(item => validNumber(values[item.key]));
                    if (matched.length) row[key] = Object.fromEntries(matched.map(item => [item.name, values[item.key]]));
                }
            }
            return row;
        });
    }

    clear(): Promise<void> {
        return this.write(() => writeFile(this.file, '', 'utf8'));
    }

    private write(update: () => Promise<void>): Promise<void> {
        const result = this.pendingWrite.then(update);
        this.pendingWrite = result.catch(() => { /* Keep later writes runnable after an I/O error. */ });
        return result;
    }

    private async readAll(): Promise<BuildHistoryEntry[]> {
        let text: string;
        try {
            text = await readFile(this.file, 'utf8');
        } catch {
            return [];
        }
        const entries: BuildHistoryEntry[] = [];
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            try {
                const value = JSON.parse(line) as Partial<BuildHistoryEntry>;
                if (typeof value.projectPath === 'string' && typeof value.target === 'string'
                    && (value.action === 'build' || value.action === 'rebuild')
                    && validNumber(value.started) && value.started <= 8.64e15 && typeof value.status === 'string') {
                    entries.push(value as BuildHistoryEntry);
                }
            } catch {
                // A partial final line from a crash must not hide earlier history.
            }
        }
        return entries;
    }
}
