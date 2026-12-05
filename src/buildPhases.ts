import { isAbsolute, relative } from 'path';
import { findDiagnostic, unlocatedHeadline } from './buildLog';
import { keilPathKey, resolveKeilPath } from './KeilProjectDocument';
import type { BuildPhase, CompileUnit, ReportDiagnostic } from './report/protocol';

export interface ParsedBuild {
    units: CompileUnit[];
    phases: BuildPhase[];
    elapsedMs?: number;
}

const compileLine = /^(?:compiling|assembling|copying|(?:c51|c251) compiling|(?:a51|a251) assembling)\s+(.+?)\s*(?:\.\.\.)?$/i;
const linkLine = /^(?:linking\b|program size:|armlink\s*:|(?:bl51|lx51|l51|l251)\s*(?:linker|:))/i;
const linkFailure = /^(?:\*+\s*)?error\s+L\d+[A-Z]?\s*:|^(?:.+?:\s*)?(?:fatal\s+)?error\s*:\s*L\d+[A-Z]?:/i;
const postLine = /^(?:creating hex file\b|fromelf\b|generating\b)/i;

interface TranscriptOptions {
    root?: string;
    sources?: readonly string[];
    errors?: number;
    failed?: boolean;
}

/** Attribute errors to the phase that emitted them. Keil reports only whole-build elapsed time. */
export function parseBuildTranscript(log: string | undefined, diagnostics: ReportDiagnostic[], elapsedMs?: number,
    options: TranscriptOptions = {}): ParsedBuild {
    const units: CompileUnit[] = [];
    if (!log) return { units, phases: emptyPhases(), elapsedMs };
    const root = options.root ?? process.cwd();
    const seen = new Map<string, CompileUnit>();
    const sourcesByName = new Map<string, Map<string, string>>();
    const pending = new Map<string, Set<CompileUnit>>();
    const pathFor = (file: string) => resolveKeilPath(root, file);
    const keyFor = (file: string) => keilPathKey(pathFor(file));
    for (const name of options.sources ?? []) {
        const file = pathFor(name);
        const base = displayName(file).toLowerCase();
        const sources = sourcesByName.get(base) ?? new Map<string, string>();
        sources.set(keilPathKey(file), file);
        sourcesByName.set(base, sources);
    }
    const addUnit = (name: string, resolved = true): CompileUnit => {
        const file = resolved ? pathFor(name) : undefined;
        const key = file && keilPathKey(file);
        const existing = key ? seen.get(key) : undefined;
        if (existing) return existing;
        const unit: CompileUnit = {
            name, file, displayFile: file ? relativeFile(root, file) : name, kind: kindOf(name),
            status: 'ok', errors: 0, warnings: 0, diagnostics: []
        };
        units.push(unit);
        if (key) {
            seen.set(key, unit);
        } else {
            const base = name.toLowerCase();
            const entries = pending.get(base) ?? new Set<CompileUnit>();
            entries.add(unit);
            pending.set(base, entries);
        }
        return unit;
    };
    const resolveUnit = (unit: CompileUnit, file: string): boolean => {
        const source = pathFor(file);
        const key = keilPathKey(source);
        if (seen.has(key)) return false;
        pending.get(unit.name.toLowerCase())?.delete(unit);
        unit.name = source;
        unit.file = source;
        unit.displayFile = relativeFile(root, source);
        seen.set(key, unit);
        return true;
    };
    let bareCompile: CompileUnit | undefined;
    let current: BuildPhase['id'] | undefined;
    const started = new Set<BuildPhase['id']>();
    const failed = new Set<BuildPhase['id']>();
    const start = (phase: BuildPhase['id']) => { started.add(phase); current = phase; };
    let total: number | undefined;
    let transcriptErrors = 0;
    for (const raw of log.split(/\r\n|\r|\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const elapsed = /^Build Time Elapsed:\s*(\d+):(\d+):(\d+)/i.exec(line);
        if (elapsed) {
            total = (Number(elapsed[1]) * 3600 + Number(elapsed[2]) * 60 + Number(elapsed[3])) * 1000;
            continue;
        }
        const compile = compileLine.exec(line);
        if (compile) {
            const name = cleanName(compile[1]);
            if (!name) continue;
            start('compile');
            const bare = displayName(name) === name;
            const candidates = bare ? sourcesByName.get(name.toLowerCase()) : undefined;
            const source = candidates?.size === 1 ? candidates.values().next().value : undefined;
            const unit = addUnit(source ?? name, !bare || source !== undefined);
            bareCompile = bare && !source ? unit : undefined;
            continue;
        }
        if (linkLine.test(line) || linkFailure.test(line)) { start('link'); bareCompile = undefined; }
        if (postLine.test(line)) { start('post'); bareCompile = undefined; }
        if (!/(?:error|warning|remark|note)\b/i.test(line)) continue;
        const diagnostic = findDiagnostic(root, line);
        if (diagnostic && diagnostic !== 'unlocated') {
            if (diagnostic.severity === 'error') failed.add(current ?? 'compile');
            const base = displayName(diagnostic.file).toLowerCase();
            const candidates = sourcesByName.get(base);
            if (bareCompile && base === bareCompile.name.toLowerCase() &&
                (!candidates || candidates.has(keyFor(diagnostic.file))) && resolveUnit(bareCompile, diagnostic.file)) {
                bareCompile = undefined;
            }
        } else if (/^(?:\*+\s*)?(?:fatal\s+)?error\b/i.test(unlocatedHeadline(line) ?? '') ||
            (diagnostic === 'unlocated' && /\berror\b/i.test(line))) {
            failed.add(current ?? 'compile');
        }
        const counts = /^"[^"]+"\s+-\s+(\d+)\s+error/i.exec(line);
        if (counts) transcriptErrors = Math.max(transcriptErrors, Number(counts[1]));
    }

    // A bare banner may remain ambiguous even after processing every diagnostic.
    for (const [base, entries] of pending) {
        if (entries.size !== 1) continue;
        const candidates = sourcesByName.get(base);
        if (!candidates) continue;
        const remaining = [...candidates].filter(([key]) => !seen.has(key));
        if (remaining.length === 1) {
            const unit = entries.values().next().value;
            if (unit) resolveUnit(unit, remaining[0][1]);
        }
    }
    diagnostics.forEach((diagnostic, index) => {
        const file = diagnostic.file || diagnostic.displayFile;
        const unit = seen.get(keyFor(file)) ?? addUnit(file);
        unit.diagnostics.push(index);
        if (diagnostic.severity === 'error') { unit.errors++; unit.status = 'failed'; }
        else if (diagnostic.severity === 'warning') { unit.warnings++; if (unit.status === 'ok') unit.status = 'warning'; }
    });
    if (!failed.size && (options.failed || (options.errors ?? 0) > 0 || transcriptErrors > 0 ||
        diagnostics.some(diagnostic => diagnostic.severity === 'error'))) {
        failed.add(current ?? 'compile');
    }
    const phases = emptyPhases();
    for (const phase of phases) {
        if (failed.has(phase.id)) phase.status = 'failed';
        else if (started.has(phase.id) || (phase.id === 'compile' && (started.has('link') || started.has('post')))) phase.status = 'ok';
    }
    return { units, phases, elapsedMs: total ?? elapsedMs };
}

function emptyPhases(): BuildPhase[] {
    return [
        { id: 'compile', label: 'compile', status: 'unknown' },
        { id: 'link', label: 'link', status: 'unknown' },
        { id: 'post', label: 'post', status: 'unknown' }
    ];
}

function cleanName(value: string): string {
    return value.trim().replace(/^"|"$/g, '');
}

function displayName(name: string): string {
    return name.replace(/\\/g, '/').split('/').pop() ?? name;
}

function relativeFile(root: string, file: string): string {
    const rel = relative(root, file);
    return (rel && !isAbsolute(rel) && rel !== '..' && !/^\.\.[\\/]/.test(rel) ? rel : file).replace(/\\/g, '/');
}

function kindOf(name: string): CompileUnit['kind'] {
    const lower = name.toLowerCase();
    if (/\.(c|cc)$/.test(lower)) return 'c';
    if (/\.(cpp|cxx|c\+\+)$/.test(lower)) return 'cpp';
    if (/\.(s|asm|a51|s51)$/.test(lower)) return 'asm';
    if (/\.(axf|elf|hex|bin|o|obj)$/.test(lower)) return 'link';
    return 'other';
}
