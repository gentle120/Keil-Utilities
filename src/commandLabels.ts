import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';

/**
 * Resolves the localized title of a contributed command. Context menus in the
 * native tree are rendered by VS Code, which substitutes `%key%` from the
 * package NLS files; the webview tree has to do the same substitution itself.
 */
export class CommandLabels {
    private readonly titles = new Map<string, string>();

    constructor(extensionPath: string) {
        let packageJson: { contributes?: { commands?: { command?: string; title?: string }[] } } | undefined;
        let nls: Record<string, string> = {};
        try {
            packageJson = JSON.parse(readFileSync(join(extensionPath, 'package.json'), 'utf8'));
            const chinese = vscode.env.language.toLowerCase().startsWith('zh');
            nls = JSON.parse(readFileSync(join(extensionPath, chinese ? 'package.nls.zh-cn.json' : 'package.nls.json'), 'utf8'));
        } catch {
            return;
        }
        for (const command of packageJson?.contributes?.commands ?? []) {
            if (!command.command || !command.title) continue;
            const key = command.title.startsWith('%') && command.title.endsWith('%') ? command.title.slice(1, -1) : undefined;
            this.titles.set(command.command, key ? nls[key] ?? command.title : command.title);
        }
    }

    label(command: string): string {
        return this.titles.get(command) ?? command.replace(/^keilUtility\./, '').replace(/([a-z])([A-Z])/g, '$1 $2');
    }
}
