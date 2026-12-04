/* Structured error envelopes: one shape for every failure that reaches the output log.
 * Pure module — no vscode imports, so webviews and node tests can reuse it. */

export type ErrorCategory =
    | 'project' | 'source' | 'build' | 'flash' | 'debug' | 'environment' | 'user' | 'unknown';

export interface ErrorEnvelope {
    code: string;
    category: ErrorCategory;
    message: string;
    retryable: boolean;
    suggestedActions: string[];
    cause?: string;
    redacted: boolean;
}

// Constructor-name map keeps this module free of imports from the modules that declare
// the error classes (extension.ts keeps UserError private); names are stable contracts
// asserted by test/error-envelope.test.cjs.
const CATEGORY_BY_NAME: Readonly<Record<string, ErrorCategory>> = {
    ProjectConflict: 'project',
    TargetSettingsConflict: 'project',
    SourceCreationError: 'source',
    SourceOperationError: 'source',
    UnsupportedSingleFileCompile: 'build',
    FlashGuidance: 'flash',
    NativeFlashError: 'flash',
    NativeFlashExecutionError: 'flash',
    PyOcdExecutionError: 'flash',
    DebugExportError: 'debug',
    DebugExportStateError: 'debug',
    UserError: 'user',
};

const SUGGESTED_ACTIONS: Readonly<Record<ErrorCategory, readonly string[]>> = {
    project: ['refresh', 'openKeil'],
    source: ['refreshArtifacts'],
    build: ['output'],
    flash: ['flashToolSettings', 'scanProbes'],
    debug: ['debuggerSettings'],
    environment: ['checkEnvironment'],
    user: [],
    unknown: ['output'],
};

const NOT_RETRYABLE: Readonly<Set<ErrorCategory>> = new Set(['source', 'user']);

const MAX_DETAILS = 8000;
const SECRET_PATTERN = /\b(token|password|secret|authorization)\b(\s*[:=]\s*)(\S+)/gi;
const TRUNCATED_MARK = '…[truncated]';

export function redact(text: string): { value: string; changed: boolean } {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    let value = text;
    let changed = false;
    if (home && value.includes(home)) {
        value = value.split(home).join('<home>');
        changed = true;
    }
    if (SECRET_PATTERN.test(value)) {
        SECRET_PATTERN.lastIndex = 0;
        value = value.replace(SECRET_PATTERN, (_all, name: string, sep: string) => {
            changed = true;
            return `${name}${sep}<redacted>`;
        });
    }
    SECRET_PATTERN.lastIndex = 0;
    if (value.length > MAX_DETAILS) {
        value = value.slice(0, MAX_DETAILS) + TRUNCATED_MARK;
        changed = true;
    }
    return { value, changed };
}

function categoryOf(error: unknown): ErrorCategory {
    const name = error instanceof Error ? error.constructor.name : '';
    return CATEGORY_BY_NAME[name] ?? 'unknown';
}

export function buildEnvelope(error: unknown): ErrorEnvelope {
    if (error instanceof Error) {
        const category = categoryOf(error);
        const cause = error instanceof Error && error.cause ? redact(String(error.cause)).value : undefined;
        return {
            code: error.constructor.name || 'Error',
            category,
            message: redact(error.message).value,
            retryable: !NOT_RETRYABLE.has(category),
            suggestedActions: [...(SUGGESTED_ACTIONS[category] ?? [])],
            cause,
            redacted: redact(error.message).changed || (cause !== undefined && cause !== String(error.cause)),
        };
    }
    const value = redact(String(error));
    return {
        code: typeof error,
        category: 'unknown',
        message: value.value,
        retryable: true,
        suggestedActions: [...SUGGESTED_ACTIONS.unknown],
        redacted: value.changed,
    };
}

export function formatEnvelope(envelope: ErrorEnvelope): string {
    const parts = [`[${envelope.category}] ${envelope.code}: ${envelope.message}`];
    if (envelope.cause) parts.push(`cause: ${envelope.cause}`);
    if (envelope.suggestedActions.length) parts.push(`actions: ${envelope.suggestedActions.join(', ')}`);
    parts.push(`retryable=${envelope.retryable}`);
    if (envelope.redacted) parts.push('redacted');
    return parts.join(' | ');
}
