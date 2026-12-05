import * as vscode from 'vscode';
import { ExtensionHost } from './extensionHost';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    await new ExtensionHost(context).activate();
}
