import { createHash, randomUUID } from 'crypto';
import { constants, lstatSync, readdirSync, realpathSync, statSync } from 'fs';
import { copyFile, lstat, mkdir, readdir, realpath, rename, rm, stat } from 'fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'path';
import * as vscode from 'vscode';
import { keilPathKey, type KeilProjectDocument, type KeilTarget } from './KeilProjectDocument';
import { buildArtifacts, fingerprintFirmware, readFirmware, sameFirmware, type FirmwareFile } from './artifacts';

const mirrored = new Set(['.axf', '.elf', '.hex', '.bin', '.map', '.lst', '.m51', '.m251', '.lib', '.sct']);

function setting<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration('keilUtility').get<T>(key, fallback);
}

export function outputMirrorEnabled(): boolean {
    return setting('outputMirror', true);
}

/** Name of the folder that receives the EIDE-style copy of the build artifacts. */
export function mirrorFolderName(): string {
    return setting('outputMirrorDirectory', 'out').trim() || 'out';
}

/** Folder that receives the EIDE-style copy of the build artifacts. */
export function mirrorDirectory(project: KeilProjectDocument, target: KeilTarget): string {
    const label = (value: string) => [...value.replace(/[\\/:*?"<>|\s\u0000-\u001f]+/g, '_')].slice(0, 32).join('');
    const name = basename(project.path, extname(project.path));
    const owner = createHash('sha256').update(JSON.stringify([keilPathKey(project.path), target.name])).digest('hex').slice(0, 16);
    return join(dirname(project.path), mirrorFolderName(), `${label(name)}-${label(target.name)}-${owner}`);
}

function mirrorPathParts(root: string, directory: string): string[] | undefined {
    const child = relative(root, directory);
    if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) return;
    return child.split(sep);
}

function isMirrorDirectory(root: string, directory: string): boolean {
    const parts = mirrorPathParts(root, directory);
    if (!parts) return false;
    let parent = root;
    for (const name of parts) {
        parent = join(parent, name);
        if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return false;
    }
    return true;
}

function isConfiguredExecutable(project: KeilProjectDocument, path: string): boolean {
    const key = keilPathKey(path);
    return project.targets.some(candidate => candidate.executable && keilPathKey(candidate.executable) === key);
}

function resolvedPathKey(path: string): Promise<string | undefined> {
    return realpath(path).then(keilPathKey, () => undefined);
}

async function configuredExecutableKeys(project: KeilProjectDocument): Promise<Set<string>> {
    const paths = project.targets.flatMap(target => target.executable ? [target.executable] : []);
    const keys = await Promise.all(paths.map(async path => {
        const parent = await realpath(dirname(path)).catch(() => dirname(path));
        const resolved = await resolvedPathKey(path);
        return [keilPathKey(join(parent, basename(path))), ...(resolved ? [resolved] : [])];
    }));
    return new Set(keys.flat());
}

export function mirroredElfPath(project: KeilProjectDocument, target: KeilTarget): string | undefined {
    const executable = target.executable;
    if (target.product !== 'ARM' || target.executableDisabled || !executable || !/\.axf$/i.test(executable)) return;
    const directory = mirrorDirectory(project, target);
    if (!mirrorPathParts(dirname(project.path), directory)) return;
    const path = join(directory, basename(executable).replace(/\.axf$/i, '.elf'));
    if (isConfiguredExecutable(project, path)) return;
    return path;
}

async function isRegularMirrorFile(project: KeilProjectDocument, path: string): Promise<boolean> {
    try {
        return isMirrorDirectory(dirname(project.path), dirname(path)) && (await lstat(path)).isFile();
    } catch {
        return false;
    }
}

/** Legacy mirror folders can be browsed, but only an exact copy in the owned folder is eligible for Flash. */
export async function readMirroredElf(project: KeilProjectDocument, target: KeilTarget,
    source: FirmwareFile): Promise<FirmwareFile | undefined> {
    if (!target.executable || keilPathKey(target.executable) !== keilPathKey(source.path)) return;
    return readMatchingElf(project, target, source);
}

async function missingNativeImage(path: string): Promise<boolean> {
    return lstat(path).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
}

/** The last mirrored build can survive removal of the native output directory. */
export async function readRetainedMirrorElf(project: KeilProjectDocument, target: KeilTarget): Promise<FirmwareFile | undefined> {
    const path = mirroredElfPath(project, target);
    const executable = target.executable;
    if (!path || !executable || !await missingNativeImage(executable)) return;
    const axf = join(dirname(path), basename(executable));
    if (!await isRegularMirrorFile(project, axf)) return;
    const key = await resolvedPathKey(axf);
    if (!key || (await configuredExecutableKeys(project)).has(key)) return;
    const source = await readFirmware(axf);
    const elf = source && await readMatchingElf(project, target, source);
    if (elf && await missingNativeImage(executable) && await isRegularMirrorFile(project, axf)) return elf;
}

async function readMatchingElf(project: KeilProjectDocument, target: KeilTarget,
    source: FirmwareFile): Promise<FirmwareFile | undefined> {
    const path = mirroredElfPath(project, target);
    if (!path || !await isRegularMirrorFile(project, path)) return;
    const key = await resolvedPathKey(path);
    if (!key || (await configuredExecutableKeys(project)).has(key)) return;
    const elf = await readFirmware(path);
    if (!elf) return;
    const [sourceDigest, mirrorDigest] = await Promise.all([fingerprintFirmware(source), fingerprintFirmware(elf)]);
    if (!sourceDigest || sourceDigest !== mirrorDigest || !await isRegularMirrorFile(project, path)) return;
    if (sameFirmware(elf, await readFirmware(path)) && sameFirmware(source, await readFirmware(source.path))) return elf;
}

function legacyTargetFolder(name: string): string {
    const label = basename(name || 'target').replace(/[\\/:*?"<>|\s]+/g, '_');
    return process.platform === 'win32' ? label.replace(/\.+$/, '') : label;
}

/** Prefer owned build output; keep older mirrors readable without moving or republishing them. */
export function existingMirrorDirectory(project: KeilProjectDocument, target: KeilTarget): string | undefined {
    let current: string | undefined;
    try {
        const root = dirname(project.path);
        const owned = mirrorDirectory(project, target);
        if (isMirrorDirectory(root, owned)) current = owned;

        const name = legacyTargetFolder(target.name);
        // Do not mistake a newer project's owned directory for an old target label.
        if (!name || name === '.' || name === '..' || /-.*-[0-9a-f]{16}$/i.test(name)) return current;
        const output = join(root, mirrorFolderName());
        const legacy = join(output, name);
        if (!isMirrorDirectory(root, legacy)) return current;
        if (current && readdirSync(current, { withFileTypes: true })
            .some(file => file.isFile() && mirrored.has(extname(file.name).toLowerCase()))) return current;
        const resolved = keilPathKey(realpathSync.native(legacy));
        if (resolved !== keilPathKey(join(realpathSync.native(output), name))) return current;

        // Legacy folders were shared by target label, even across unopened projects.
        const projects = readdirSync(root).filter(file => /\.uvprojx?$/i.test(file));
        if (projects.length !== 1 || keilPathKey(join(root, projects[0])) !== keilPathKey(project.path)) return current;
        const key = keilPathKey(legacy);
        const matches = project.targets.filter(candidate => {
            const sibling = join(output, legacyTargetFolder(candidate.name));
            if (keilPathKey(sibling) === key) return true;
            if (process.platform !== 'win32') return false;
            // A short Windows name can address the same legacy directory.
            try { return keilPathKey(realpathSync.native(sibling)) === resolved; }
            catch { return false; }
        });
        return matches.length === 1 ? legacy : current;
    } catch {
        return current;
    }
}

export function isOutputMirrorDirectory(project: KeilProjectDocument, target: KeilTarget, directory: string): boolean {
    const root = existingMirrorDirectory(project, target);
    if (!root) return false;
    try {
        return keilPathKey(root) === keilPathKey(directory) || isMirrorDirectory(root, directory);
    } catch {
        return false;
    }
}

export interface MirrorResult {
    directory: string;
    copied: string[];
    failures: string[];
    warnings?: string[];
    skippedAlias?: true;
}

/** True when `file` is a regular file inside this project/target's output mirror. */
export function isOutputArtifact(project: KeilProjectDocument, target: KeilTarget, file: string): boolean {
    try {
        const directory = existingMirrorDirectory(project, target);
        if (!directory) return false;
        const root = realpathSync.native(directory);
        const resolved = realpathSync.native(file);
        const inside = relative(root, resolved);
        return inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`)
            && !isAbsolute(inside) && statSync(resolved).isFile();
    } catch {
        return false;
    }
}

async function prepareMirrorDirectory(project: KeilProjectDocument, directory: string): Promise<string> {
    const root = dirname(project.path);
    const parts = mirrorPathParts(root, directory);
    if (!parts) {
        throw new Error('The output mirror must stay inside the project directory.');
    }
    let parent = await realpath(root);
    // Check each component before descending: a junction can point at another target's native output.
    for (const name of parts) {
        const next = join(parent, name);
        await mkdir(next).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
        });
        const info = await lstat(next);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Invalid output mirror directory: ${next}`);
        parent = next;
    }
    return parent;
}

/**
 * Copies the linked image and listing into a distinct project/target folder so the
 * map/elf files sit next to the sources instead of only in the Keil Objects folder.
 * A read-only project folder must not fail an otherwise good build, so failures
 * are reported instead of thrown.
 */
export async function mirrorArtifacts(project: KeilProjectDocument, target: KeilTarget,
    known?: readonly string[], verifiedAxf?: FirmwareFile): Promise<MirrorResult> {
    const directory = mirrorDirectory(project, target);
    const result: MirrorResult = { directory, copied: [], failures: [] };
    if (!outputMirrorEnabled()) return result;
    const elf = verifiedAxf && mirroredElfPath(project, target);
    const jobs: { source: string; name: string; verified?: FirmwareFile }[] = (known ?? await buildArtifacts(project, target))
        .filter(file => mirrored.has(extname(file).toLowerCase()))
        .map(file => ({ source: file, name: basename(file) }));
    const executable = target.executable;
    if (elf && verifiedAxf && executable && keilPathKey(executable) === keilPathKey(verifiedAxf.path)) {
        jobs.push({ source: executable, name: basename(elf), verified: verifiedAxf });
    }
    // Several Keil folders can contain the same artifact name (for example a
    // legacy linker listing beside the executable). Pick one deterministic
    // source instead of silently overwriting the first copy.
    const executableDirectory = executable ? keilPathKey(dirname(executable)) : undefined;
    const unique = new Map<string, { source: string; name: string; verified?: FirmwareFile }>();
    for (const job of jobs) {
        const nameKey = process.platform === 'win32' ? job.name.toLowerCase() : job.name;
        const previous = unique.get(nameKey);
        if (!previous) {
            unique.set(nameKey, job);
            continue;
        }
        const score = (candidate: typeof job) => candidate.verified ? 0
            : executableDirectory && keilPathKey(dirname(candidate.source)) === executableDirectory ? 1 : 2;
        const keep = score(job) < score(previous) ? job : previous;
        const drop = keep === job ? previous : job;
        unique.set(nameKey, keep);
        (result.warnings ??= []).push(`${drop.name}: duplicate artifact from ${drop.source} ignored`);
    }
    const selected = [...unique.values()];
    const { copied, failures } = result;
    const kept = new Set<string>();
    let writable: string | undefined;
    let claimed: Set<string> | undefined;
    for (const { source, name, verified } of selected) {
        const destination = join(directory, name);
        const destinationKey = keilPathKey(destination);
        if (keilPathKey(source) === destinationKey) {
            kept.add(destinationKey);
            continue;
        }
        try {
            if (verified) {
                if (!sameFirmware(verified, await readFirmware(source))) throw new Error('The confirmed AXF changed before mirroring.');
            } else {
                await stat(source);
            }
            writable ??= await prepareMirrorDirectory(project, directory);
            const path = join(writable, name);
            const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
            });
            const resolved = existing?.isFile() ? await resolvedPathKey(path) : undefined;
            if (resolved && await resolvedPathKey(source) === resolved) {
                result.skippedAlias = true;
                kept.add(destinationKey);
                continue;
            }
            claimed ??= await configuredExecutableKeys(project);
            if (isConfiguredExecutable(project, destination) || claimed.has(keilPathKey(path)) || (resolved && claimed.has(resolved))) {
                throw new Error('The mirror destination is a configured target executable.');
            }
            const temporary = join(writable, `.${randomUUID()}.tmp`);
            try {
                await copyFile(source, temporary, constants.COPYFILE_EXCL);
                if (verified && !sameFirmware(verified, await readFirmware(source))) {
                    throw new Error('The confirmed AXF changed during mirroring.');
                }
                await rename(temporary, path);
                copied.push(destination);
                kept.add(destinationKey);
            } finally {
                await rm(temporary, { force: true });
            }
        } catch (error) {
            failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // A successful build should not leave a previous output name visible and
    // openable forever. Only prune after every selected artifact copied without alias skips.
    if (writable && copied.length > 0 && failures.length === 0 && !result.skippedAlias) {
        const configured = claimed ?? await configuredExecutableKeys(project);
        const entries = await readdir(writable, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (!entry.isFile() || entry.isSymbolicLink() || !mirrored.has(extname(entry.name).toLowerCase())) continue;
            const path = join(writable, entry.name);
            const key = keilPathKey(path);
            // Reported copies use the project path, which may be an alias of the writable directory.
            if (kept.has(keilPathKey(join(directory, entry.name))) || configured.has(key) || isConfiguredExecutable(project, path)) continue;
            await rm(path, { force: true }).catch(error => {
                (result.warnings ??= []).push(`${entry.name}: stale artifact could not be removed (${error instanceof Error ? error.message : String(error)})`);
            });
        }
    }
    return result;
}
