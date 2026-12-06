import { basename } from 'path';
import * as vscode from 'vscode';
import type { CommandHandlerTable } from '../controllers/commandRouter';
import type { KeilProjectDocument, KeilTarget } from '../KeilProjectDocument';
import { isOutputArtifact } from '../outputMirror';
import type { TextKey } from '../strings';

export interface NavigationHost {
    current(): { project: KeilProjectDocument; target: KeilTarget } | undefined;
    sourceRef(value: unknown): { group?: number; file?: number } | undefined;
    t(key: TextKey, value?: string): string;
}

export function createNavigationHandlers(host: NavigationHost): CommandHandlerTable {
    async function openSource(value: unknown, reveal: boolean): Promise<boolean> {
        const selected = host.current();
        const ref = host.sourceRef(value);
        if (!selected || ref?.file === undefined) return false;
        const source = ref.group === undefined ? selected.target.rte?.[ref.file] : selected.target.groups[ref.group]?.files[ref.file];
        if (!source) return false;
        const uri = vscode.Uri.file(source.path);
        const target = reveal ? undefined : { preserveFocus: true, preview: false };
        try {
            await vscode.commands.executeCommand(reveal ? 'revealFileInOS' : 'vscode.open', uri, target);
            return true;
        } catch {
            void vscode.window.showErrorMessage(host.t('sourceFailed', source.name));
            return false;
        }
    }

    async function openArtifact(value: string, reveal: boolean): Promise<boolean> {
        const selected = host.current();
        if (!selected || !isOutputArtifact(selected.project, selected.target, value)) return false;
        const uri = vscode.Uri.file(value);
        try {
            await vscode.commands.executeCommand(reveal ? 'revealFileInOS' : 'vscode.open', uri);
            return true;
        } catch {
            void vscode.window.showErrorMessage(host.t('sourceFailed', basename(value)));
            return false;
        }
    }

    return {
        open: async (message) => openSource(message.value, false),
        revealSource: async (message) => openSource(message.value, true),
        openArtifact: async (message) => typeof message.value === 'string'
            ? openArtifact(message.value, false) : false,
        revealArtifact: async (message) => typeof message.value === 'string'
            ? openArtifact(message.value, true) : false,
        copyArtifactPath: async (message) => {
            if (typeof message.value !== 'string') return false;
            await vscode.env.clipboard.writeText(message.value);
            void vscode.window.showInformationMessage(host.t('artifactPathCopied'));
            return true;
        },
    };
}