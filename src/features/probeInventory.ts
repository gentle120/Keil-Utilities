import { execFile } from 'child_process';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

export type ProbeBackend = 'pyocd' | 'jlink';

export interface ProbeInventoryEntry {
    id: string;
    name: string;
    target?: string;
    backend: ProbeBackend;
}

const SERIAL = /(?:Serial number|S\/N|SN)\s*[:=]?\s*(\d{4,10})\b/i;
const PRODUCT = /ProductName\s*:\s*([^,]+)/i;
const MODEL = /^(?:J-Link|J-Trace|Flasher)\b/i;

/**
 * Parse the output of J-Link Commander's `ShowEmuList` command.
 *
 * The text format differs between J-Link releases, so this intentionally
 * accepts both the "Serial number: 123" and "S/N: 123" spellings and keeps
 * the most recent model line as the display name.
 */
export function parseJLinkEmuList(text: string): ProbeInventoryEntry[] {
    const entries: ProbeInventoryEntry[] = [];
    let model = '';
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (MODEL.test(line) && !SERIAL.test(line)) model = line.replace(/\s+/g, ' ');
        const serial = SERIAL.exec(line)?.[1];
        if (!serial) continue;
        const product = PRODUCT.exec(line)?.[1]?.trim();
        entries.push({
            id: serial,
            name: product || model || 'J-Link',
            backend: 'jlink'
        });
    }
    return dedupe(entries);
}

export function mergeProbeInventory(...groups: readonly ProbeInventoryEntry[][]): ProbeInventoryEntry[] {
    return dedupe(groups.flat());
}

export async function scanJLinkInventory(executable: string, cwd: string): Promise<ProbeInventoryEntry[]> {
    const temporary = await mkdtemp(join(tmpdir(), 'keil-utility-probes-'));
    try {
        const script = join(temporary, 'probes.jlink');
        await writeFile(script, 'ShowEmuList\nexit\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        const output = await new Promise<string>((resolve, reject) => {
            execFile(executable, ['-NoGui', '1', '-ExitOnError', '1', '-CommandFile', script],
                { cwd, timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
                (error, stdout, stderr) => {
                    if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
                        reject(error);
                        return;
                    }
                    resolve(`${stdout}\n${stderr}`);
                });
        });
        return parseJLinkEmuList(output);
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}

function dedupe(entries: readonly ProbeInventoryEntry[]): ProbeInventoryEntry[] {
    const seen = new Set<string>();
    const result: ProbeInventoryEntry[] = [];
    for (const entry of entries) {
        const key = `${entry.backend}:${entry.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(entry);
    }
    return result;
}