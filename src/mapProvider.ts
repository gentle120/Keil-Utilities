import { readFile } from 'fs/promises';
import * as vscode from 'vscode';
import { mapTextDigest } from './mapFile';

/**
 * `.map` / `.m51` / `.m251` listings open read-only through a virtual document so the
 * report panel can link to them without touching the user's file associations.
 */
export const MAP_SCHEME = 'keil-map';

export class MapDocumentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
    static readonly scheme = MAP_SCHEME;
    private readonly registration = vscode.workspace.registerTextDocumentContentProvider(MAP_SCHEME, this);

    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        try {
            const text = await readFile(uri.fsPath, 'utf8');
            if (uri.query && uri.query !== mapTextDigest(text)) {
                return `The linker listing changed since this report was collected.\n\n${uri.fsPath}`;
            }
            return text;
        } catch (error) {
            return `Could not read ${uri.fsPath}\n\n${String(error)}`;
        }
    }

    dispose() {
        this.registration.dispose();
    }
}

export async function openMapDocument(path: string, sourceDigest?: string, line?: number): Promise<void> {
    const uri = vscode.Uri.file(path).with({ scheme: MAP_SCHEME, query: sourceDigest });
    const document = await vscode.workspace.openTextDocument(uri);
    const selection = line && line <= document.lineCount ? document.lineAt(line - 1).range : undefined;
    await vscode.window.showTextDocument(document, { preview: false, ...(selection && { selection }) });
}
