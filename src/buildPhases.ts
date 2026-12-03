import { basename } from 'path';
import type { BuildPhase, CompileUnit, ReportDiagnostic } from './report/protocol';

export interface ParsedBuild {
    units: CompileUnit[];
    phases: BuildPhase[];
    elapsedMs?: number;
}

const compileLine = /^(?:compiling|assembling|copying|c51 compiling|a51 assembling)\s+(.+?)\s*\.{0,3}\s*$/i;
const linkLine = /^(?:linking|program size:|lx51 linker|l51 linker|c51 linker|c251 linker)/i;
const postLine = /^(?:creating hex file|fromelf|generating|build time elapsed)/i;

/** Split the compiler transcript into per-file units and coarse phases.
 *
 *  Keil does not timestamp individual lines, so phases only carry a duration
 *  when the transcript reports `Build Time Elapsed`, and per-file timings are
 *  deliberately absent (they would be estimates, not measurements). */
export function parseBuildTranscript(log: string | undefined, diagnostics: ReportDiagnostic[], elapsedMs?: number): ParsedBuild {
    const units: CompileUnit[] = [];
    if (!log) return { units, phases: emptyPhases(), elapsedMs };
    const lines = log.split(/\r\n|\r|\n/);
    const seen = new Map<string, CompileUnit>();
    let linkSeen = false;
    let postSeen = false;
    let total: number | undefined;
    for (const raw of lines) {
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
            const key = name.toLowerCase();
            if (!name || seen.has(key)) continue;
            const unit: CompileUnit = {
                name, displayFile: display(name), kind: kindOf(name), status: 'ok', errors: 0, warnings: 0, diagnostics: []
            };
            seen.set(key, unit);
            units.push(unit);
            continue;
        }
        if (linkLine.test(line)) linkSeen = true;
        if (postLine.test(line)) postSeen = true;
    }
    // Attach diagnostics to their unit by file name; unknown files keep an
    // implicit unit so the table still shows where the error came from.
    diagnostics.forEach((diagnostic, index) => {
        const name = diagnostic.file || diagnostic.displayFile;
        const key = basename(name).toLowerCase();
        let unit = seen.get(key) ?? seen.get(display(name).toLowerCase());
        if (!unit) {
            unit = { name, displayFile: display(name), kind: kindOf(name), status: 'ok', errors: 0, warnings: 0, diagnostics: [] };
            seen.set(key, unit);
            units.push(unit);
        }
        unit.diagnostics.push(index);
        if (diagnostic.severity === 'error') { unit.errors++; unit.status = 'failed'; }
        else if (diagnostic.severity === 'warning') { unit.warnings++; if (unit.status === 'ok') unit.status = 'warning'; }
    });
    const failed = diagnostics.some(diagnostic => diagnostic.severity === 'error');
    // With a linker phase in the transcript, errors belong to whichever phase lost
    // the build: compilation ended once linking started.
    const compileFailed = failed && !linkSeen;
    const linkFailed = failed && linkSeen;
    const phases: BuildPhase[] = [
        { id: 'compile', label: 'compile', status: compileFailed ? 'failed' : 'ok', ...(total ? { durationMs: total } : {}) },
        { id: 'link', label: 'link', status: linkSeen ? (linkFailed ? 'failed' : 'ok') : failed ? 'failed' : 'unknown' },
        { id: 'post', label: 'post', status: postSeen ? 'ok' : 'unknown' }
    ];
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

function display(name: string): string {
    return name.replace(/\\/g, '/').split('/').pop() ?? name;
}

function kindOf(name: string): CompileUnit['kind'] {
    const lower = name.toLowerCase();
    if (/\.(c|cc)$/.test(lower)) return 'c';
    if (/\.(cpp|cxx|c\+\+)$/.test(lower)) return 'cpp';
    if (/\.(s|asm|a51|s51)$/.test(lower)) return 'asm';
    if (/\.(axf|elf|hex|bin|o|obj)$/.test(lower)) return 'link';
    return 'other';
}
