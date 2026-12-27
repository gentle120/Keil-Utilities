import { spawn } from 'child_process';
import { mkdtemp, open, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { TextDecoder } from 'util';
import { BoundedText, terminateProcessTree, truncatedOutputMarker } from './processControl';

export type Uv4Action = 'build' | 'rebuild' | 'flash' | 'clean';

export interface Uv4Result {
    code: number | null;
    signal: NodeJS.Signals | null;
    output: string;
    cancelled?: boolean;
    outputTruncated?: boolean;
}

const flags = { build: '-b', rebuild: '-r', flash: '-f', clean: '-c' };

function quote(value: string) {
    if (!value || /["\u0000-\u001f]|\\$/.test(value)) {
        throw new Error('Invalid uVision command-line argument.');
    }
    return `"${value}"`;
}

export function uv4Arguments(action: Uv4Action, projectPath: string, target: string, logPath: string): string[] {
    // uVision expects -t and -o adjacent to their quoted values.
    return [flags[action], quote(projectPath), `-t${quote(target)}`, `-o${quote(logPath)}`, '-j0'];
}

export async function openUv4(executable: string, projectPath: string, target: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(executable, [quote(projectPath), `-t${quote(target)}`], {
            cwd: dirname(projectPath), argv0: quote(executable), windowsVerbatimArguments: true, detached: true, stdio: 'ignore'
        });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
}

export function uv4Succeeded(action: Uv4Action, { code, signal, output, cancelled, outputTruncated }: Uv4Result): boolean {
    if (cancelled || signal || (code !== 0 && code !== 1)) {
        return false;
    }
    if (action === 'flash' && outputTruncated) {
        return false;
    }
    if (action !== 'flash') {
        return true;
    }
    return !/\b(?:error|failed|failure|aborted)\b/i.test(output.replace(/\b0\s+errors?(?:\(s\))?/gi, ''))
        && /\bflash\s+load\s+finished\b/i.test(output);
}

export function decodeUv4Log(data: Buffer): string {
    let text: string;
    if (data[0] === 0xff && data[1] === 0xfe) {
        text = new TextDecoder('utf-16le').decode(data);
    } else if (data[0] === 0xfe && data[1] === 0xff) {
        text = new TextDecoder('utf-16be').decode(data);
    } else {
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(data);
        } catch {
            text = new TextDecoder('gb18030').decode(data);
        }
    }
    return text.replaceAll('\x07', '');
}

class Uv4LogDecoder {
    private pending = Buffer.alloc(0);
    private decoder?: TextDecoder;

    write(data: Buffer, final = false): string {
        if (this.decoder) return this.decoder.decode(data, { stream: !final }).replaceAll('\x07', '');
        this.pending = Buffer.concat([this.pending, data]);
        if (!this.pending.length) return '';
        const bytes = this.pending;
        if (!final && ((bytes[0] === 0xff || bytes[0] === 0xfe) && bytes.length < 2
            || bytes[0] === 0xef && bytes.length < 3)) return '';
        if (bytes[0] === 0xff && bytes[1] === 0xfe) return this.select('utf-16le', final);
        if (bytes[0] === 0xfe && bytes[1] === 0xff) return this.select('utf-16be', final);
        if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return this.select('utf-8', final);

        const highByte = bytes.findIndex(byte => byte >= 0x80);
        if (highByte < 0) {
            this.pending = Buffer.alloc(0);
            return bytes.toString('ascii').replaceAll('\x07', '');
        }
        const ascii = bytes.subarray(0, highByte).toString('ascii').replaceAll('\x07', '');
        this.pending = bytes.subarray(highByte);
        try {
            // A partial UTF-8 character is valid while streaming; do not misclassify it as GB18030.
            new TextDecoder('utf-8', { fatal: true }).decode(this.pending, { stream: !final });
        } catch {
            return ascii + this.select('gb18030', final);
        }
        if (final || this.pending.length >= 4096 || this.pending.includes(10) || this.pending.includes(13)) {
            return ascii + this.select('utf-8', final);
        }
        return ascii;
    }

    private select(encoding: string, final: boolean): string {
        this.decoder = new TextDecoder(encoding);
        const text = this.decoder.decode(this.pending, { stream: !final });
        this.pending = Buffer.alloc(0);
        return text.replaceAll('\x07', '');
    }
}

class Uv4LogCapture {
    private offset = 0;
    private decoder = new Uv4LogDecoder();
    private retained = new BoundedText(4 * 1024 * 1024, 256 * 1024);
    private bytes: Buffer[] = [];
    private byteLength = 0;
    private rawTruncated = false;
    private unavailableError?: NodeJS.ErrnoException;

    constructor(private readonly logPath: string, private readonly output?: (text: string) => void) {}

    async poll(): Promise<boolean> {
        let file;
        try {
            file = await open(this.logPath, 'r');
        } catch (error) {
            if (this.retryable(error)) return false;
            throw error;
        }
        try {
            const size = (await file.stat()).size;
            if (size < this.offset) {
                this.offset = 0;
                this.decoder = new Uv4LogDecoder();
                this.retained = new BoundedText(4 * 1024 * 1024, 256 * 1024);
                this.bytes = [];
                this.byteLength = 0;
                this.rawTruncated = false;
                this.output?.('\n[uVision log restarted]\n');
            }
            while (this.offset < size) {
                const buffer = Buffer.allocUnsafe(Math.min(65536, size - this.offset));
                const { bytesRead } = await file.read(buffer, 0, buffer.length, this.offset);
                if (!bytesRead) break;
                this.offset += bytesRead;
                const data = buffer.subarray(0, bytesRead);
                this.byteLength += bytesRead;
                if (!this.rawTruncated) {
                    if (this.byteLength <= 8 * 1024 * 1024) this.bytes.push(data);
                    else {
                        this.bytes = [];
                        this.rawTruncated = true;
                    }
                }
                this.append(this.decoder.write(data));
            }
            this.unavailableError = undefined;
            return true;
        } catch (error) {
            if (this.retryable(error)) return false;
            throw error;
        } finally {
            await file.close();
        }
    }

    finish(): { output: string; outputTruncated: boolean } {
        if (this.unavailableError) throw this.unavailableError;
        this.append(this.decoder.write(Buffer.alloc(0), true));
        const outputTruncated = this.rawTruncated || this.retained.truncated;
        // Normal logs use the original whole-log detection, preserving existing diagnostic parsing.
        const output = outputTruncated
            ? this.retained.toString() + (this.retained.truncated ? '' : truncatedOutputMarker)
            : decodeUv4Log(Buffer.concat(this.bytes, this.byteLength));
        return { output, outputTruncated };
    }

    private retryable(error: unknown): boolean {
        const failure = error as NodeJS.ErrnoException;
        if (!['ENOENT', 'EACCES', 'EPERM', 'EBUSY'].includes(failure.code ?? '')) return false;
        this.unavailableError = failure.code === 'ENOENT' ? undefined : failure;
        return true;
    }

    private append(text: string): void {
        if (!text) return;
        this.retained.append(text);
        this.output?.(text);
    }
}

export async function runUv4(executable: string, action: Uv4Action, projectPath: string, target: string, signal?: AbortSignal,
    beforeSpawn?: () => Promise<void>, onOutput?: (text: string) => void,
    terminationGraceMs = 15000): Promise<Uv4Result> {
    const grace = Number.isFinite(terminationGraceMs) && terminationGraceMs > 0 ? terminationGraceMs : 15000;
    const directory = await mkdtemp(join(tmpdir(), 'keil-utility-'));
    const logPath = join(directory, 'uvision.log');
    const capture = new Uv4LogCapture(logPath, onOutput);
    let polling: Promise<boolean> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let logError: unknown;
    let cancelled = false;
    const poll = () => {
        if (!polling) {
            polling = capture.poll().catch(error => {
                logError ??= error;
                clearInterval(pollTimer);
                pollTimer = undefined;
                return false;
            }).finally(() => { polling = undefined; });
        }
        return polling;
    };
    try {
        if (beforeSpawn) await beforeSpawn();
        signal?.throwIfAborted();
        pollTimer = setInterval(() => { void poll(); }, 100);
        const status = await new Promise<Omit<Uv4Result, 'output'>>((resolve, reject) => {
            const child = spawn(executable, uv4Arguments(action, projectPath, target, logPath), {
                cwd: dirname(projectPath),
                argv0: quote(executable),
                windowsVerbatimArguments: true,
                windowsHide: true,
                stdio: 'ignore'
            });
            let cancellation: Promise<void> | undefined;
            let processError: Error | undefined;
            let completed = false;
            let graceTimer: ReturnType<typeof setTimeout> | undefined;
            const stop = () => {
                if (completed) return;
                cancellation ??= terminateProcessTree(child);
                graceTimer ??= setTimeout(() => {
                    if (completed) return;
                    completed = true;
                    signal?.removeEventListener('abort', abort);
                    // taskkill can fail against an elevated or protected child.
                    // Release the operation queue rather than waiting forever
                    // for a close event that may never arrive.
                    if (processError) reject(processError);
                    else resolve({ code: null, signal: 'SIGKILL' });
                }, grace);
            };
            const abort = () => {
                if (completed) return;
                cancelled = true;
                stop();
            };
            signal?.addEventListener('abort', abort, { once: true });
            child.once('error', error => {
                if (child.pid) {
                    processError = error;
                    stop();
                } else {
                    completed = true;
                    if (graceTimer) clearTimeout(graceTimer);
                    signal?.removeEventListener('abort', abort);
                    reject(error);
                }
            });
            child.once('close', async (code, exitSignal) => {
                completed = true;
                if (graceTimer) clearTimeout(graceTimer);
                signal?.removeEventListener('abort', abort);
                await cancellation;
                if (processError) reject(processError);
                else resolve({ code, signal: exitSignal });
            });
            if (signal?.aborted) abort();
        });
        clearInterval(pollTimer);
        await polling;
        for (let attempt = 0; attempt < 5; attempt++) {
            if (await poll()) break;
            if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (logError) throw logError;
        return { ...status, ...capture.finish(), cancelled };
    } finally {
        clearInterval(pollTimer);
        await polling;
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
}
