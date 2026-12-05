import { createHash } from 'crypto';
import { isAbsolute, relative, sep } from 'path';
import { keilPathKey, KeilTarget } from '../KeilProjectDocument';
import type { Action } from './status';

export const isDebug = (action: string) => action === 'debug' || action === 'attach' || action === 'debugQuick';
export const isRun = (action: string): action is Action => isDebug(action)
    || ['build', 'rebuild', 'clean', 'flash'].includes(action);
export const usesProbe = (action: string) => action === 'flash' || isDebug(action);

export const directoryActions = new Set(['createFolder', 'createFile', 'addFolder', 'addFiles']);
export const physicalSourceActions = new Set(['deleteFile', 'deleteFolder', 'renameFile', 'renameFolder']);
export const editActions = new Set([...directoryActions, ...physicalSourceActions,
    'addGroup', 'renameGroup', 'removeGroup', 'removeFile', 'moveFile', 'includeSource', 'excludeSource', 'editSourceOptions']);

export function optionsFingerprint(bytes?: Buffer): string | null {
    return bytes ? createHash('sha256').update(bytes).digest('hex') : null;
}

export function closedProjects(paths: readonly string[]) {
    return new Map(paths.map(path => [keilPathKey(path), path]));
}

export function isCortexTarget(target: KeilTarget): boolean {
    return target.product === 'ARM'
        && !/\b(?:ARM(?:7|9|11)[\w-]*|Cortex-[AR]\d*)\b/i.test(target.cpu ?? '');
}

export function under(root: string, file: string) {
    const child = relative(root, file);
    return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}