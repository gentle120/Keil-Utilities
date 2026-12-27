import { createHash, randomUUID } from 'crypto';
import { constants, createReadStream, existsSync } from 'fs';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'fs/promises';
import { basename, dirname, extname, join, resolve } from 'path';
import { KeilProjectDocument, KeilTarget, keilOutputName, keilPathKey, resolveKeilPath } from './KeilProjectDocument';
import type { FlashProfile } from './flashProbes';

export function outputDirectory(project: KeilProjectDocument, target: KeilTarget): string {
    return resolveKeilPath(dirname(project.path), target.output?.directory || '.');
}

/** The report reader and artifact publisher must agree on eligible listings. */
export function linkerListingLocations(project: KeilProjectDocument, target: KeilTarget) {
    const output = outputDirectory(project, target);
    const name = target.output && keilOutputName(target.output);
    const image = name ? resolveKeilPath(output, name) : target.executable;
    if (!image) return;
    const listing = target.listing ? resolveKeilPath(dirname(project.path), target.listing) : output;
    const folders = [listing, output, dirname(image)];
    return {
        stem: basename(image, extname(image)),
        folders: folders.filter((folder, i) => folders.findIndex(value => keilPathKey(value) === keilPathKey(folder)) === i)
    };
}

export function generatedElfPath(project: KeilProjectDocument, target: KeilTarget, storageRoot: string): string | undefined {
    const executable = target.executable;
    if (target.product !== 'ARM' || target.executableDisabled || !executable || !/\.axf$/i.test(executable)) return;
    const owner = createHash('sha256').update(JSON.stringify([
        keilPathKey(project.path), target.name, target.device, target.toolchain, keilPathKey(executable)
    ])).digest('hex');
    return resolve(storageRoot, 'generated-elf', owner, basename(executable).replace(/\.axf$/i, '.elf'));
}

export function targetFirmware(project: KeilProjectDocument, target: KeilTarget,
    backend: FlashProfile['backend'] = 'uv4', storageRoot?: string) {
    if (target.executableDisabled || (backend === 'uv4' && target.externalFlash)) return;
    if (target.product === 'ARM') {
        const elf = backend !== 'uv4' && storageRoot ? generatedElfPath(project, target, storageRoot) : undefined;
        return elf && existsSync(elf) ? elf : target.executable;
    }
    if (backend === 'uv4') return compilerProgramPath(project, target);
}

export function compilerProgramPath(project: KeilProjectDocument, target: KeilTarget): string | undefined {
    if (target.executableDisabled) return;
    if (target.product === 'ARM') return target.executable;
    const name = target.output && keilOutputName(target.output);
    if (name) return resolveKeilPath(outputDirectory(project, target), name);
}

export function targetHexPath(project: KeilProjectDocument, target: KeilTarget): string | undefined {
    if (!target.output?.hex || !keilOutputName(target.output)) return;
    const path = compilerProgramPath(project, target);
    if (!path) return;
    const extension = extname(path);
    return extension.toLowerCase() === '.hex' ? path : `${path.slice(0, path.length - extension.length)}.hex`;
}

export function legacyTargetHex(project: KeilProjectDocument, target: KeilTarget): string | undefined {
    if (target.product !== 'ARM') return targetHexPath(project, target);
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

/** Publish the compiler image in extension storage; an ELF next to the AXF may belong to another target. */
export async function ensureElfArtifact(project: KeilProjectDocument, target: KeilTarget, storageRoot: string,
    source?: FirmwareFile): Promise<string | undefined> {
    const file = target.executable;
    const elf = generatedElfPath(project, target, storageRoot);
    if (!file || !elf) return;
    const before = await readFirmware(file);
    if (!before || (source && !sameFirmware(source, before))) return;
    return publishFirmwareCopy(before, elf);
}

/** Stage a new copy without replacing the destination if the source changed. */
export async function publishFirmwareCopy(source: FirmwareFile, elf: string): Promise<string | undefined> {
    await mkdir(dirname(elf), { recursive: true });
    const temporary = join(dirname(elf), `${randomUUID()}.tmp`);
    try {
        await copyFile(source.path, temporary, constants.COPYFILE_EXCL);
        if (!sameFirmware(source, await readFirmware(source.path))) return;
        await rename(temporary, elf);
        return elf;
    } finally {
        await rm(temporary, { force: true });
    }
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

    constructor(private readonly changed?: (entries: FirmwareHistoryEntry[]) => void) {}

    recordBuild(owner: string, before: FirmwareFile | undefined, after: FirmwareFile | undefined, confirmed: boolean) {
        const observed = after ?? before;
        if (!observed) return;
        const key = keilPathKey(observed.path);
        if (!confirmed || !after) this.outputs.set(key, null);
        else if (!sameFirmware(before, after)) this.outputs.set(key, { owner, file: after });
        while (this.outputs.size > 1024) {
            const oldest = this.outputs.keys().next().value;
            if (oldest === undefined) break;
            this.outputs.delete(oldest);
        }
        this.changed?.(this.snapshot());
    }

    provenance(owner: string, file: FirmwareFile): FirmwareProvenance {
        const output = this.outputs.get(keilPathKey(file.path));
        return output === undefined ? 'unknown'
            : output?.owner === owner && sameFirmware(output.file, file) ? 'recent' : 'old';
    }

    snapshot(): FirmwareHistoryEntry[] {
        // Keeping only the most recent entries bounds workspace state across removed projects.
        return [...this.outputs.entries()].slice(-256).map(([key, value]) => value
            ? [key, { owner: value.owner, path: value.file.path, stamp: value.file.stamp }]
            : [key, null]);
    }

    restore(entries: readonly FirmwareHistoryEntry[] | undefined) {
        this.outputs.clear();
        for (const [key, value] of entries ?? []) {
            if (typeof key !== 'string') continue;
            if (value === null) {
                this.outputs.set(key, null);
                continue;
            }
            if (!value || typeof value.owner !== 'string' || typeof value.path !== 'string'
                || typeof value.stamp !== 'string') continue;
            this.outputs.set(key, { owner: value.owner, file: { path: value.path, stamp: value.stamp } });
        }
    }
}

export type FirmwareHistoryEntry = [string, { owner: string; path: string; stamp: string } | null];

export async function buildArtifacts(project: KeilProjectDocument, target: KeilTarget, storageRoot?: string): Promise<string[]> {
    const elf = storageRoot ? generatedElfPath(project, target, storageRoot) : undefined;
    const files = new Map<string, string>();
    if (elf && await readFirmware(elf)) files.set(keilPathKey(elf), elf);
    const directory = outputDirectory(project, target);
    const name = target.output && keilOutputName(target.output);
    const namedOutput = name ? resolveKeilPath(directory, name) : undefined;
    const executable = target.executable ?? (target.product !== 'ARM' && !target.executableDisabled ? namedOutput : undefined);
    const folders = new Map<string, { path: string; names: Set<string> }>();
    const include = (path: string, names: readonly string[]) => {
        const key = keilPathKey(path);
        const folder = folders.get(key) ?? { path, names: new Set<string>() };
        for (const name of names) folder.names.add(name.toLowerCase());
        folders.set(key, folder);
    };
    if (executable) include(dirname(executable), [basename(executable)]);
    if (namedOutput) {
        const stem = basename(namedOutput, extname(namedOutput));
        for (const folder of new Set([directory, dirname(namedOutput)])) {
            include(folder, ['.hex', '.bin', '.lib'].map(suffix => stem + suffix));
        }
    }
    const listing = linkerListingLocations(project, target);
    if (listing) {
        const names = ['.map', '.m51', '.m251', '.lst'].map(suffix => listing.stem + suffix);
        for (const folder of listing.folders) include(folder, names);
    }
    for (const { path: folder, names } of folders.values()) {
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
