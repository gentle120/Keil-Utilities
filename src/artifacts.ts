import { createHash } from 'crypto';
import { createReadStream, existsSync } from 'fs';
import { copyFile, readdir, stat } from 'fs/promises';
import { basename, dirname, extname, join } from 'path';
import { KeilProjectDocument, KeilTarget, keilOutputName, keilPathKey, resolveKeilPath } from './KeilProjectDocument';
import type { FlashProfile } from './flashProbes';

export function outputDirectory(project: KeilProjectDocument, target: KeilTarget): string {
    return resolveKeilPath(dirname(project.path), target.output?.directory || '.');
}

export function targetFirmware(project: KeilProjectDocument, target: KeilTarget, backend: FlashProfile['backend'] = 'uv4') {
    if (target.executableDisabled || (backend === 'uv4' && target.externalFlash)) return;
    if (target.product === 'ARM') {
        const executable = target.executable;
        // uVision flashes .axf itself. External probes work best with the ELF
        // sibling published by ensureElfArtifact; fall back when it is absent.
        if (backend !== 'uv4' && executable && /\.axf$/i.test(executable)) {
            const elf = executable.slice(0, -4) + '.elf';
            if (existsSync(elf)) return elf;
        }
        return executable;
    }
    if (backend !== 'uv4' || !target.output) return;
    const name = keilOutputName(target.output);
    if (name) return resolveKeilPath(outputDirectory(project, target), name);
}

export interface FirmwareFile { path: string; stamp: string; }
export type FirmwareProvenance = 'recent' | 'old' | 'unknown';

export async function readFirmware(path?: string): Promise<FirmwareFile | undefined> {
    if (!path) return;
    const info = await stat(path, { bigint: true }).catch(() => undefined);
    if (info?.isFile() && info.size > 0n) {
        return { path, stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') };
    }
}

export function sameFirmware(a?: FirmwareFile, b?: FirmwareFile) {
    return !!a && !!b && a.stamp === b.stamp && keilPathKey(a.path) === keilPathKey(b.path);
}

/** uVision writes .axf; publish a same-named .elf alongside it for tools that
 *  expect ELF by extension, without changing the image Keil flashes/debugs. */
export async function ensureElfArtifact(file?: string): Promise<string | undefined> {
    if (!file || extname(file).toLowerCase() !== '.axf') return;
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) return;
    const elf = file.slice(0, -extname(file).length) + '.elf';
    await copyFile(file, elf);
    return elf;
}

export async function fingerprintFirmware(file: FirmwareFile): Promise<string | undefined> {
    try {
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(file.path)) hash.update(bytes);
        if (sameFirmware(file, await readFirmware(file.path))) return hash.digest('hex');
    } catch {
        return;
    }
}

export class FirmwareHistory {
    private readonly outputs = new Map<string, { owner: string; file: FirmwareFile } | null>();

    recordBuild(owner: string, before: FirmwareFile | undefined, after: FirmwareFile | undefined, confirmed: boolean) {
        const observed = after ?? before;
        if (!observed) return;
        const key = keilPathKey(observed.path);
        // An unconfirmed build means "this image is not known to match the current
        // sources": keep the warning by forgetting the record, and only record a
        // fresh stamp when both the build was confirmed and the image is known.
        if (!confirmed || !after) this.outputs.set(key, null);
        else if (!sameFirmware(before, after)) this.outputs.set(key, { owner, file: after });
    }

    provenance(owner: string, file: FirmwareFile): FirmwareProvenance {
        const output = this.outputs.get(keilPathKey(file.path));
        return output === undefined ? 'unknown'
            : output?.owner === owner && sameFirmware(output.file, file) ? 'recent' : 'old';
    }
}

export async function buildArtifacts(project: KeilProjectDocument, target: KeilTarget): Promise<string[]> {
    if (!target.output?.name) return [];
    const directory = outputDirectory(project, target);
    const name = basename(keilOutputName(target.output)).toLowerCase();
    const stem = basename(name, extname(name));
    const suffixes = ['', '.axf', '.elf', '.out', '.hex', '.bin', '.lib', '.map', '.m51', '.m251', '.lst'];
    const names = new Set([name, ...suffixes.map(suffix => stem + suffix)]);
    const folders = new Set([directory, target.listing ?? directory]);
    const files = new Map<string, string>();
    for (const folder of folders) {
        const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
            throw error;
        });
        for (const item of entries) {
            if (!item.isFile() || !names.has(item.name.toLowerCase())) continue;
            const file = join(folder, item.name);
            files.set(keilPathKey(file), file);
        }
    }
    return [...files.values()].sort((a, b) => basename(a).localeCompare(basename(b)));
}
