import { execFile } from 'child_process';
import { element, elements, parseXml } from '../keilXml';

export interface CppcheckFinding {
    file: string;
    line: number;
    severity: string;
    id: string;
    message: string;
}

export interface CppcheckResult {
    stdout: string;
    stderr: string;
    code: number;
}

export interface CppcheckInput {
    files: readonly string[];
    includePaths?: readonly string[];
    defines?: readonly string[];
}

export function parseCppcheckXml(input: string | Pick<CppcheckResult, 'stdout' | 'stderr'>): CppcheckFinding[] {
    const report = /<results\b[\s\S]*?<\/results\s*>/;
    const xml = typeof input === 'string' ? input : report.exec(input.stderr)?.[0] ?? report.exec(input.stdout)?.[0];
    try {
        if (!xml) throw new Error('The results element is missing or incomplete.');
        const root = parseXml(xml);
        const errors = root.name === 'results' && element(root, 'errors');
        if (!errors) throw new Error('The errors element is missing.');
        return elements(errors, 'error').map(({ attributes, children }) => {
            const location = children.find(child => child.name === 'location')?.attributes;
            const line = Number(location?.line ?? '0');
            return {
                file: location?.file ?? '',
                line: Number.isFinite(line) ? line : 0,
                severity: attributes.severity ?? 'unknown',
                id: attributes.id ?? '',
                message: attributes.msg ?? attributes.verbose ?? ''
            };
        });
    } catch (error) {
        throw new Error('Cppcheck did not return a valid XML report.', { cause: error });
    }
}

export function cppcheckArguments(input: CppcheckInput): string[] {
    const args = [
        '--xml',
        '--xml-version=2',
        '--enable=warning,style,performance,portability',
        '--inline-suppr',
        '--quiet',
        '--suppress=missingIncludeSystem'
    ];
    for (const includePath of input.includePaths ?? []) {
        if (includePath.trim()) args.push(`-I${includePath}`);
    }
    for (const define of input.defines ?? []) {
        if (define.trim()) args.push(`-D${define}`);
    }
    args.push(...input.files);
    return args;
}

export function runCppcheck(executable: string, args: readonly string[], cwd: string): Promise<CppcheckResult> {
    return new Promise((resolve, reject) => {
        execFile(executable, [...args], {
            cwd,
            windowsHide: true,
            timeout: 120000,
            maxBuffer: 16 * 1024 * 1024
        }, (error, stdout, stderr) => {
            if (error) {
                if (error.code === 'ENOENT') reject(error);
                else {
                    const detail = (stderr.trim() || stdout.trim()).slice(0, 1000);
                    const status = error.signal ?? error.code ?? 'unknown status';
                    reject(new Error(`Cppcheck failed (${status})${detail ? `: ${detail}` : ''}`, { cause: error }));
                }
                return;
            }
            resolve({ stdout, stderr, code: 0 });
        });
    });
}
