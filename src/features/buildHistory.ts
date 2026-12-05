import { appendFile, mkdir, readFile, writeFile } from 'fs/promises';
import { basename, dirname } from 'path';

export interface BuildHistoryEntry {
    projectPath: string;
    target: string;
    action: 'build' | 'rebuild';
    started: number;
    elapsedMs?: number;
    status: string;
    errors: number;
    warnings: number;
    code?: number;
    ro?: number;
    rw?: number;
    zi?: number;
}

export interface BuildHistoryItem {
    label: string;
    description: string;
    detail: string;
    entry: BuildHistoryEntry;
}

export function buildHistoryItems(entries: readonly BuildHistoryEntry[]): BuildHistoryItem[] {
    return entries.map(entry => ({
        label: `${basename(entry.projectPath)} · ${entry.target}`,
        description: `${new Date(entry.started).toLocaleString()} · ${entry.status}`,
        detail: `${entry.errors} error(s), ${entry.warnings} warning(s)`,
        entry
    }));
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
                    && typeof value.started === 'number' && typeof value.status === 'string') {
                    entries.push(value as BuildHistoryEntry);
                }
            } catch {
                // A partial final line from a crash must not hide earlier history.
            }
        }
        return entries;
    }
}
