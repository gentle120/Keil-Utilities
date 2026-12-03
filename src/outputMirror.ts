import { copyFile, mkdir, stat } from 'fs/promises';
import { basename, dirname, extname, join, relative } from 'path';
import * as vscode from 'vscode';
import type { KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import { buildArtifacts } from './artifacts';

const mirrored = new Set(['.axf', '.elf', '.hex', '.bin', '.map', '.lst', '.m51', '.m251', '.lib', '.sct']);

function setting<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration('keilUtility').get<T>(key, fallback);
}

/** Folder that receives the EIDE-style copy of the build artifacts. */
export function mirrorDirectory(project: KeilProjectDocument, target: KeilTarget): string {
    const folder = setting('outputMirrorDirectory', 'out').trim() || 'out';
    const name = basename(target.name || 'target').replace(/[\\/:*?"<>|\s]+/g, '_');
    return join(dirname(project.path), folder, name);
}

/**
 * Copies the linked image and its listing into `<project>/out/<target>` so the
 * map/elf files sit next to the sources instead of only in the Keil Objects folder.
 * Never throws: a read-only project folder must not fail an otherwise good build.
 */
export async function mirrorArtifacts(project: KeilProjectDocument, target: KeilTarget,
    known?: readonly string[]): Promise<string[]> {
    if (!setting('outputMirror', true)) return [];
    const directory = mirrorDirectory(project, target);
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
    if (failures.length) {
        throw new Error(`Could not mirror ${failures.length} artifact(s) to ${directory}: ${failures.join('; ')}`);
    }
    return copied;
}

/** Relative folder of the mirror, for user-facing messages. */
export function mirrorLocation(project: KeilProjectDocument, target: KeilTarget): string {
    return relative(dirname(project.path), mirrorDirectory(project, target)).replace(/\\/g, '/');
}
