// Typed gateway over the extension's Memento storage. Every persisted key is
// declared once with its value type, so reads/writes in extension.ts no longer
// hand-couple a magic string to a generic parameter. The workspace memento is
// optional: without a folder/workspace the extension keeps state in memory.
import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { keilPathKey } from '../KeilProjectDocument';
import type { PreparedWorkspace } from '../importPreview';
import type { KeilImport, KeilImportMembership } from '../workspaceProjects';
import type { FlashProfile } from '../flashProbes';
import type { FirmwareHistoryEntry } from '../artifacts';

export interface SavedSelection { path: string; target: string; }
export type RememberedTarget = string | { target: string; optionsFingerprint: string | null };
export interface SavedFlashSession {
    identity: string;
    backend: string;
    profiles: Record<string, FlashProfile>;
    manualPath?: string;
}
export interface WorkspaceHandoff {
    imports: KeilImport[];
    detachedImports?: string[];
    membership?: KeilImportMembership;
    preparedWorkspaces?: readonly PreparedWorkspace[];
    closed?: string[];
    addedFolders?: string[];
    detachedFolders?: string[];
    selection?: SavedSelection | null;
    targets: [string, RememberedTarget][];
    focus?: string;
    expires: number;
}

export interface StateValues {
    selection: SavedSelection | null;
    imports: KeilImport[];
    detachedImports: string[];
    membership: KeilImportMembership;
    closedProjects: string[];
    addedFolders: string[];
    detachedFolders: string[];
    explorerFolders: string[];
    rememberedTargets: [string, RememberedTarget][];
    flashProfiles: [string, FlashProfile & { targetIdentity?: string }][];
    flashSessions: [string, SavedFlashSession][];
    firmwareHistory: FirmwareHistoryEntry[];
    userSelectedCppFolders: string[];
}

const KEY_PREFIX = 'keilUtility.';
const workspaceKeys: { [K in keyof StateValues]: string } = {
    selection: `${KEY_PREFIX}projectSelection`,
    imports: `${KEY_PREFIX}projectImports`,
    detachedImports: `${KEY_PREFIX}detachedImports`,
    membership: `${KEY_PREFIX}importMembership`,
    closedProjects: `${KEY_PREFIX}closedProjects`,
    addedFolders: `${KEY_PREFIX}addedFolders`,
    detachedFolders: `${KEY_PREFIX}detachedFolders`,
    explorerFolders: `${KEY_PREFIX}explorerFolders`,
    rememberedTargets: `${KEY_PREFIX}projectTargets`,
    flashProfiles: `${KEY_PREFIX}flashProfiles`,
    flashSessions: `${KEY_PREFIX}flashSessions`,
    firmwareHistory: `${KEY_PREFIX}firmwareHistory`,
    userSelectedCppFolders: `${KEY_PREFIX}userSelectedCppFolders`,
};

const languageKey = `${KEY_PREFIX}language`;
const handoffPrefix = `${KEY_PREFIX}openFolders.`;

export class StateStore {
    constructor(private readonly workspace: vscode.Memento | undefined,
        private readonly global: vscode.Memento) { }

    get<K extends keyof StateValues>(key: K): StateValues[K] | undefined {
        return this.workspace?.get<StateValues[K]>(workspaceKeys[key]);
    }

    update<K extends keyof StateValues>(key: K, value: StateValues[K] | undefined): Thenable<void> {
        return this.workspace ? this.workspace.update(workspaceKeys[key], value) : Promise.resolve();
    }

    getLanguage(): string | undefined {
        return this.global.get<string>(languageKey);
    }

    setLanguage(language: string): Thenable<void> {
        return this.global.update(languageKey, language);
    }

    handoffKey(folders: vscode.Uri[], workspace?: vscode.Uri): string {
        const folderKey = (folder: vscode.Uri) => folder.scheme === 'file' ? keilPathKey(folder.fsPath) : folder.toString();
        return `${handoffPrefix}${createHash('sha256')
            .update(JSON.stringify([workspace?.toString(), ...folders.map(folderKey)])).digest('hex')}`;
    }

    readHandoff(key: string): WorkspaceHandoff | undefined {
        return this.global.get<WorkspaceHandoff>(key);
    }

    writeHandoff(key: string, handoff: WorkspaceHandoff): Thenable<void> {
        return this.global.update(key, handoff);
    }

    clearHandoff(key: string): Thenable<void> {
        return this.global.update(key, undefined);
    }
}
