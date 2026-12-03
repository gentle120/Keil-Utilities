import { lstat } from 'fs/promises';
import type { Stats } from 'fs';
import { posix, win32 } from 'path';
import { keilPathKey, resolveKeilPath } from './KeilProjectDocument';

export type DirectoryField = 'includePath' | 'directory' | 'linkerFile';
export type SettingsPathKind = 'paths' | 'directory' | 'file';
export interface SettingsPathPreview {
    configured: string;
    resolved?: string;
    status?: 'missing' | 'unchecked';
}

export function includeDirectoryLines(paths: string): string[] {
    return paths.split(/[\r\n;]+/).map(path => path.trim()).filter(Boolean);
}

export function settingsDirectory(root: string, selected: string, field: DirectoryField): string {
    const relative = win32.relative(root, selected);
    const outside = relative === '..' || relative.startsWith('..\\') || win32.isAbsolute(relative);
    const value = outside ? relative : `.\\${relative}`;
    return field === 'directory' && !value.endsWith('\\') ? `${value}\\` : value;
}

export function hasIncludeDirectory(root: string, paths: string, selected: string): boolean {
    const key = keilPathKey(selected);
    return includeDirectoryLines(paths).some(path =>
        keilPathKey(resolveKeilPath(root, path.replace(/^"(.*)"$/, '$1'))) === key);
}

function previewPathStyle(root: string) {
    return /^[a-z]:[\\/]/i.test(root) ? win32 : posix;
}

function localPreviewLocation(root: string, configured: string): string | undefined {
    const value = configured.replace(/^"(.*)"$/, '$1');
    const network = /^[\\/]{2}/;
    // Keil key sequences and environment macros are interpreted by uVision, not the editor.
    if (!value || network.test(root) || network.test(value) ||
        /[\u0000-\u001f"<>|?*$%]|[#@!~&][a-z]/i.test(value) || /^~(?:[\\/]|$)/.test(value)) return;

    const paths = previewPathStyle(root);
    const explicitDrive = /^[a-z]:[\\/]/i.test(value);
    if (value.includes(':') && (paths !== win32 || !explicitDrive || value.slice(2).includes(':'))) return;
    if (paths.isAbsolute(root)) return paths.resolve(root, value.replace(/[\\/]/g, paths.sep));
}

export async function previewSettingsPath(root: string, value: string, kind: SettingsPathKind,
    check: boolean, trustedRoots: readonly string[] = [root]): Promise<SettingsPathPreview[]> {
    const paths = kind === 'paths' ? includeDirectoryLines(value) : [value.trim()].filter(Boolean);
    const pathStyle = previewPathStyle(root);
    const inspectableRoots = check ? trustedRoots.filter(candidate => pathStyle.isAbsolute(candidate) &&
        !/^[\\/]{2}/.test(candidate) && previewPathStyle(candidate) === pathStyle) : [];
    const stats = new Map<string, Promise<Stats>>();
    function inspect(file: string) {
        const existing = stats.get(file);
        if (existing) return existing;
        const pending = lstat(file);
        stats.set(file, pending);
        return pending;
    }
    return Promise.all(paths.map(async (configured, index): Promise<SettingsPathPreview> => {
        const resolved = localPreviewLocation(root, configured);
        if (!resolved) return { configured, status: 'unchecked' };
        if (!check) return { configured, resolved };
        if (index >= 64 || !inspectableRoots.some(candidate => {
            const relative = pathStyle.relative(candidate, resolved);
            return relative !== '..' && !relative.startsWith(`..${pathStyle.sep}`) && !pathStyle.isAbsolute(relative);
        })) {
            return { configured, resolved, status: 'unchecked' };
        }
        try {
            // Inspect each parent before probing a child so a directory link is not followed.
            const parents: string[] = [];
            for (let folder = pathStyle.dirname(resolved); folder !== resolved;) {
                parents.push(folder);
                const parent = pathStyle.dirname(folder);
                if (parent === folder) break;
                folder = parent;
            }
            for (const folder of parents.reverse()) {
                const info = await inspect(folder);
                if (info.isSymbolicLink()) return { configured, resolved, status: 'unchecked' };
                if (!info.isDirectory()) return { configured, resolved, status: 'missing' };
            }
            const info = await inspect(resolved);
            if (info.isSymbolicLink()) return { configured, resolved, status: 'unchecked' };
            const exists = kind === 'file' ? info.isFile() : info.isDirectory();
            return exists ? { configured, resolved } : { configured, resolved, status: 'missing' };
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            return { configured, resolved, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unchecked' };
        }
    }));
}
