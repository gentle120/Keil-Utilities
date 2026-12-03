import { realpathSync, statSync } from 'fs';
import { copyFile, mkdir, stat } from 'fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'path';
import * as vscode from 'vscode';
import type { KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import { buildArtifacts } from './artifacts';

const mirrored = new Set(['.axf', '.elf', '.hex', '.bin', '.map', '.lst', '.m51', '.m251', '.lib', '.sct']);

function setting<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration('keilUtility').get<T>(key, fallback);
}

/** Name of the folder that receives the EIDE-style copy of the build artifacts. */
export function mirrorFolderName(): string {
    return setting('outputMirrorDirectory', 'out').trim() || 'out';
}

/** Folder that receives the EIDE-style copy of the build artifacts. */
export function mirrorDirectory(project: KeilProjectDocument, target: KeilTarget): string {
    const name = basename(target.name || 'target').replace(/[\\/:*?"<>|\s]+/g, '_');
    return join(dirname(project.path), mirrorFolderName(), name);
}

export interface MirrorResult {
    directory: string;
    copied: string[];
    failures: string[];
}

/** True when `file` is a regular file inside this project/target's output mirror. */
export function isOutputArtifact(project: KeilProjectDocument, target: KeilTarget, file: string): boolean {
    try {
        const root = realpathSync.native(mirrorDirectory(project, target));
        const resolved = realpathSync.native(file);
        const inside = relative(root, resolved);
        return inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`)
            && !isAbsolute(inside) && statSync(resolved).isFile();
    } catch {
        return false;
    }
}

/**
 * Copies the linked image and its listing into `<project>/out/<target>` so the
 * map/elf files sit next to the sources instead of only in the Keil Objects folder.
 * A read-only project folder must not fail an otherwise good build, so failures
 * are reported instead of thrown.
 */
export async function mirrorArtifacts(project: KeilProjectDocument, target: KeilTarget,
    known?: readonly string[]): Promise<MirrorResult> {
    const directory = mirrorDirectory(project, target);
    if (!setting('outputMirror', true)) return { directory, copied: [], failures: [] };
    const files = (known?.length ? [...known] : await buildArtifacts(project, target))
        .filter(file => mirrored.has(extname(file).toLowerCase()));
    const copied: string[] = [];
    const failures: string[] = [];
    for (const file of files) {
        try {
            await stat(file);
            await mkdir(directory, { recursive: true });
            const destination = join(directory, basename(file));
            await copyFile(file, destination);
            copied.push(destination);
        } catch (error) {
            failures.push(`${basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return { directory, copied, failures };
}

/** Relative folder of the mirror, for user-facing messages. */
export function mirrorLocation(project: KeilProjectDocument, target: KeilTarget): string {
    return relative(dirname(project.path), mirrorDirectory(project, target)).replace(/\\/g, '/');
}
