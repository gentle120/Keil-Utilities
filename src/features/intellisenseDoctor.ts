export type DoctorSeverity = 'error' | 'warning';

export interface DoctorFinding {
    readonly severity: DoctorSeverity;
    readonly code: 'config-unreadable' | 'no-configurations' | 'no-includes' | 'missing-path' | 'no-compiler' | 'provider-override';
    readonly message: string;
    readonly path?: string;
}

/**
 * Turns the human-readable cpptools report into stable findings. The report is
 * intentionally parsed rather than re-read so the doctor always describes the
 * exact file cpptools will load, including a stale or missing configuration.
 */
export function diagnoseIntellisense(lines: readonly string[]): DoctorFinding[] {
    const findings: DoctorFinding[] = [];
    const seen = new Set<string>();
    const add = (finding: DoctorFinding) => {
        const key = `${finding.code}\u0000${finding.path ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        findings.push(finding);
    };

    for (const line of lines) {
        if (line.startsWith('cannot read ')) {
            add({ severity: 'error', code: 'config-unreadable', message: line });
        } else if (line === 'configurations: (none)') {
            add({ severity: 'error', code: 'no-configurations', message: line });
        } else if (/^includePath: 0$/.test(line)) {
            add({ severity: 'warning', code: 'no-includes', message: line });
        } else if (line.startsWith('  MISS ')) {
            const path = line.slice('  MISS '.length);
            add({ severity: 'error', code: 'missing-path', message: line, path });
        } else if (line === 'compilerPath: (none)') {
            add({ severity: 'warning', code: 'no-compiler', message: line });
        } else if (line.startsWith('C_Cpp.default.configurationProvider:')) {
            const value = line.slice('C_Cpp.default.configurationProvider:'.length).trim();
            if (value && value !== 'null') {
                add({ severity: 'warning', code: 'provider-override', message: line });
            }
        }
    }
    return findings;
}

export function formatDoctorFindings(findings: readonly DoctorFinding[]): string[] {
    return findings.map(finding => {
        const marker = finding.severity === 'error' ? 'ERROR' : 'WARN ';
        return `${marker} ${finding.code}: ${finding.message}`;
    });
}