import { readFile } from 'fs/promises';
import * as vscode from 'vscode';

/**
 * `.map` / `.m51` listings open read-only through a virtual document so the
 * report panel can link to them without touching the user's file associations.
 */
export const MAP_SCHEME = 'keil-map';

export class MapDocumentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
    static readonly scheme = MAP_SCHEME;
    private readonly registration = vscode.workspace.registerTextDocumentContentProvider(MAP_SCHEME, this);

    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        try {
            return await readFile(uri.fsPath, 'utf8');
        } catch (error) {
            return `Could not read ${uri.fsPath}\n\n${String(error)}`;
        }
    }

    dispose() {
        this.registration.dispose();
    }
}

export async function openMapDocument(path: string): Promise<void> {
    const uri = vscode.Uri.file(path).with({ scheme: MAP_SCHEME });
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
}
