import { createHash } from 'node:crypto';
import { keilPathKey, resolveKeilPath } from './KeilProjectDocument';

type Severity = 'error' | 'warning' | 'information';

export interface BuildDiagnostic {
    file: string;
    line: number;
    column: number;
    severity: Severity;
    code?: string;
    message: string;
}

export type BuildSize = { kind: 'arm'; code: number; ro: number; rw: number; zi: number; flash: number; ram: number }
    | { kind: '8051'; data: string; xdata: number; code: number; extendedData?: number; constant?: number };

export interface BuildReport {
    diagnostics: BuildDiagnostic[];
    messages: string[];
    messagesTruncated?: boolean;
    compiler?: { version: string; path?: string };
    errors: number;
    warnings: number;
    hasTotals: boolean;
    size?: BuildSize;
}

const messageLimit = 12;
const messageLength = 512;
const diagnosticPrefix = /^(?:"?(?:[a-z]:)?[^:\r\n]+\.[a-z][a-z\d]*"?|arm(?:link|clang|cc)|clang|fromelf|(?:A|C|BL|LX|L|OH)51|(?:A|C|L)251)\s*:\s*/i;
const unlocatedPattern = /^(?:\*+\s*)?(?:fatal error|error|warning)(?:\s+[a-z]+\d+[a-z]?)?\s*:\s*\S/i;
const nativeStopPattern = /^\*+\s*(?:Target .{1,240} uses ARM-Compiler .{1,120} which is not available\.|Build aborted\.)$/i;
const legacyLinkerPattern = /^(?:\*+\s*)?(?:error|warning)\s+L\d+\s*:/i;
const legacyContinuation = /^\s+(?:ADDRESS|FILE|FUNCTION|LENGTH|MODULE|SECTION|SEGMENT|SIZE|SPACE|SYMBOL)\s*:/i;
const buildTotals = /^"[^"]+"\s+-\s+(\d+)\s+error(?:\(s\)|s)?,\s*(\d+)\s+warning(?:\(s\)|s)?\.?$/i;

export function unlocatedHeadline(line: string) {
    const headline = line.replace(diagnosticPrefix, '');
    return unlocatedPattern.test(headline) || nativeStopPattern.test(headline) ? headline : undefined;
}

function nativeCompiler(line: string): BuildReport['compiler'] {
    const banner = /^(?:\*+\s*)?Using Compiler\s+(['"])(.{1,80}?)\1/i.exec(line);
    if (banner) {
        const folder = /^\s*,\s*folder:\s*(['"])(.{1,512})\1\s*$/i.exec(line.slice(banner[0].length));
        return folder ? { version: banner[2], path: folder[2] } : { version: banner[2] };
    }
    const legacy = /^(?:C51|C251)\s+COMPILER\s+(V?\d+(?:\.\d+){1,3})\b/i.exec(line);
    return legacy ? { version: legacy[1] } : undefined;
}

/** Recognize µVision's successful check that did not compile or link the selected image. */
export function isUnchangedNativeBuild(log: string, root: string, target: string, image: string): boolean {
    const lines = log.split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length === 4 && nativeCompiler(lines[0])?.path) lines.shift();
    if (lines.length !== 3) return false;
    const header = /^Build target (['"])(.+)\1$/i.exec(lines[0]);
    const summary = /^"([^"]+)"\s+-\s+0\s+Error\(s\),\s*0\s+Warning\(s\)\.?$/i.exec(lines[1]);
    return header?.[2] === target && !!summary && /^Build Time Elapsed:\s+\d+:\d{2}:\d{2}$/i.test(lines[2])
        && keilPathKey(resolveKeilPath(root, summary[1])) === keilPathKey(image);
}

export function nativeCompilationSignature(log: string, target: string): string | undefined {
    let compilerSeen = false;
    let targetSeen = false;
    let finished = false;
    const units: string[] = [];
    for (const raw of log.split(/\r\n|\r|\n/)) {
        const line = raw.trim();
        const compiler = nativeCompiler(line);
        if (compiler) {
            if (compilerSeen || !compiler.path) return;
            compilerSeen = true;
        }
        const header = /^(build|rebuild)\s+target\s+(['"])(.+)\2$/i.exec(line);
        if (header) {
            if (targetSeen || finished || header[1].toLowerCase() !== 'build' || header[3] !== target) return;
            targetSeen = true;
        }
        if (buildTotals.test(line)) finished = true;
        if (!targetSeen || !compilerSeen || finished) continue;
        const unit = /^(compiling|assembling)\s+(.+?)\s*\.{3}$/i.exec(line);
        const name = unit?.[2].trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/');
        if (unit && name) units.push(`${unit[1].toLowerCase()}:${name}`);
    }
    if (units.length) return createHash('sha256').update(JSON.stringify(units.sort())).digest('hex');
}

export function findDiagnostic(root: string, line: string): BuildDiagnostic | 'unlocated' | undefined {
    let file, location, column, severity, code, message;
    const armcc = /^"([^"]+)",\s*line\s+(\d+):\s*(error|warning|remark|note):\s*(?:#([^\s:]+):\s*)?(.+)$/i.exec(line);
    const clang = /^(.+?):(\d+)(?::(\d+))?:\s*(fatal error|error|warning|note):\s*(.+?)(?:\s+\[(-W[^\]]+)\])?$/i.exec(line);
    const classic = /^(?:\*+\s*)?(error|warning)\s+(\w+)\s+in line\s+(\d+)\s+of\s+(.+?):\s+(.+)$/i.exec(line);
    const parenthesis = /^(.+?)\((\d+)(?:,\s*(\d+))?\):\s*(error|warning|note)\s*(\w+)?\s*:\s*(.+)$/i.exec(line);
    if (armcc) {
        [, file, location, severity, code, message] = armcc;
    } else if (clang) {
        [, file, location, column, severity, message, code] = clang;
    } else if (classic) {
        [, severity, code, location, file, message] = classic;
    } else if (parenthesis) {
        [, file, location, column, severity, code, message] = parenthesis;
    } else {
        return;
    }
    const name = file.trim().replace(/^"(.*)"$/, '$1');
    const row = Number(location);
    const col = Number(column ?? 1);
    const level = /error/i.test(severity) ? 'error' : /warning/i.test(severity) ? 'warning' : 'information';
    if (!name || name.startsWith('<') || !Number.isSafeInteger(row) || !Number.isSafeInteger(col) || row < 1 || col < 1) {
        return level === 'information' ? undefined : 'unlocated';
    }
    return {
        file: resolveKeilPath(root, name), line: row - 1, column: col - 1,
        severity: level, code, message: message.trim()
    };
}

export function parseBuildLog(root: string, log: string): BuildReport {
    const diagnostics: BuildDiagnostic[] = [];
    const messages: string[] = [];
    let messagesTruncated = false;
    function boundedMessage(message: string) {
        if (message.length <= messageLength) return message;
        messagesTruncated = true;
        return `${message.slice(0, messageLength - 3)}...`;
    }
    let compiler: BuildReport['compiler'];
    let continuationIndex: number | undefined;
    let size: BuildSize | undefined;
    let totals: RegExpExecArray | null = null;
    for (const raw of log.split(/\r\n|\r|\n/)) {
        const message = raw.trimEnd();
        const line = message.trimStart();
        if (continuationIndex !== undefined && legacyContinuation.test(message)) {
            const previous = messages[continuationIndex];
            if (previous.length < messageLength) messages[continuationIndex] = boundedMessage(`${previous}\n${message}`);
            else messagesTruncated = true;
            continue;
        }
        continuationIndex = undefined;
        const diagnostic = findDiagnostic(root, line);
        if (diagnostic && diagnostic !== 'unlocated') {
            diagnostics.push(diagnostic);
        } else if (messages.length < messageLimit || !messagesTruncated) {
            const headline = diagnostic === 'unlocated' ? line : unlocatedHeadline(line);
            if (headline && messages.length === messageLimit) {
                messagesTruncated = true;
            } else if (headline) {
                if (legacyLinkerPattern.test(headline)) continuationIndex = messages.length;
                messages.push(boundedMessage(message));
            }
        }
        compiler ??= nativeCompiler(line);
        totals = buildTotals.exec(line) ?? totals;
        const arm = /^\s*Program Size:\s*Code=(\d+)\s+RO-data=(\d+)\s+RW-data=(\d+)\s+ZI-data=(\d+)/i.exec(line);
        const legacy = /^Program Size:\s*data=(\d+(?:\.\d+)?)(?:\s+edata\+hdata=(\d+))?\s+xdata=(\d+)(?:\s+const=(\d+))?\s+code=(\d+)/i.exec(line);
        if (arm) {
            const [, code, ro, rw, zi] = arm.map(Number);
            size = { kind: 'arm', code, ro, rw, zi, flash: code + ro + rw, ram: rw + zi };
        } else if (legacy) {
            const [, data, extendedData, xdata, constant, code] = legacy;
            size = { kind: '8051', data, xdata: Number(xdata), code: Number(code) };
            if (extendedData !== undefined) size.extendedData = Number(extendedData);
            if (constant !== undefined) size.constant = Number(constant);
        }
    }
    return {
        diagnostics, messages, compiler, size, hasTotals: totals !== null,
        ...(messagesTruncated ? { messagesTruncated } : {}),
        errors: Math.max(Number(totals?.[1] ?? 0), diagnostics.filter(entry => entry.severity === 'error').length),
        warnings: Math.max(Number(totals?.[2] ?? 0), diagnostics.filter(entry => entry.severity === 'warning').length)
    };
}
