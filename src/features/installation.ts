import { dirname, isAbsolute } from 'path';
import * as vscode from 'vscode';
import { UserError } from '../errors/userError';
import { findKeilExecutable } from '../keilInstallation';
import { resolveNativeFlashExecutable } from '../nativeFlash';
import type { TextKey } from '../strings';

export interface InstallationHost {
    readonly windows: boolean;
    readonly output: vscode.OutputChannel;
    readonly extensionId: string;
    readonly installSetting: string;
    isDisposed(): boolean;
    uv4(): string | undefined;
    setUv4(value: string | undefined): void;
    syncCpp(): Promise<void>;
    t(key: TextKey, value?: string): string;
}

/**
 * Owns Keil installation discovery and the tool paths derived from it. The
 * probe cache stays here so a configuration change can invalidate it without
 * leaking another mutable variable into activate().
 */
export class Installation {
    private probe: { directory: string; result: Promise<string | undefined> } | undefined;

    constructor(private readonly host: InstallationHost) {}

    configuredDirectory(): string {
        const path = vscode.workspace.getConfiguration('keilUtility').get<unknown>(this.host.installSetting);
        return typeof path === 'string' ? path.trim() : '';
    }

    pending(): Promise<string | undefined> | undefined {
        return this.probe?.result;
    }

    async locate(directory: string) {
        if (!this.host.windows) return;
        const roots = ['C:', 'D:'].flatMap(drive => ['Keil_v5', 'Keil'].map(name => `${drive}\\${name}`));
        return findKeilExecutable(directory, process.env.Keil_Root, roots);
    }

    refresh(): Promise<string | undefined> {
        const directory = this.configuredDirectory();
        if (this.probe?.directory === directory) return this.probe.result;
        const result: Promise<string | undefined> = this.locate(directory).then(async executable => {
            if (this.probe?.result !== result || directory !== this.configuredDirectory() || this.host.isDisposed()) return;
            this.host.setUv4(executable);
            await this.host.syncCpp();
            return executable;
        }).finally(() => {
            if (this.probe?.result === result) this.probe = undefined;
        });
        this.probe = { directory, result };
        return result;
    }

    async configure(): Promise<string | undefined> {
        if (!this.host.windows) throw new UserError('windowsOnly');
        const configured = this.configuredDirectory();
        const uv4 = this.host.uv4();
        const picked = (await vscode.window.showOpenDialog({
            title: this.host.t('keilChooseDirectory'),
            defaultUri: uv4 ? vscode.Uri.file(dirname(uv4)) : isAbsolute(configured) ? vscode.Uri.file(configured) : undefined,
            canSelectFolders: true, canSelectFiles: false, canSelectMany: false
        }))?.[0];
        if (picked?.scheme !== 'file') return;
        if (!await findKeilExecutable(picked.fsPath, undefined, [])) throw new UserError('keilInvalidDirectory');
        await vscode.workspace.getConfiguration('keilUtility')
            .update(this.host.installSetting, picked.fsPath, vscode.ConfigurationTarget.Global);
        return this.refresh();
    }

    async find(): Promise<string | undefined> {
        const executable = await this.locate(this.configuredDirectory());
        if (executable) {
            if (this.host.uv4() !== executable) {
                this.host.setUv4(executable);
                await this.host.syncCpp();
            }
            return executable;
        }
        const message = this.host.t('keilMissing');
        this.host.setUv4(undefined);
        void this.host.syncCpp();
        this.host.output.appendLine(message);
        const action = this.host.t('keilSelectDirectory');
        if (await vscode.window.showWarningMessage(message, action) === action) return this.configure();
    }

    /** Fills empty tool settings from PATH and the usual Windows install folders. */
    async autoDetectFlashTools(): Promise<void> {
        const config = vscode.workspace.getConfiguration('keilUtility');
        for (const [key, backend] of [['openocdPath', 'openocd'], ['jlinkPath', 'jlink']] as const) {
            const configured = config.get<unknown>(key, '');
            if (typeof configured === 'string' && configured.trim()) continue;
            try {
                const found = await resolveNativeFlashExecutable(backend);
                if (found) await config.update(key, found, vscode.ConfigurationTarget.Global);
            } catch {
                // Missing tools are reported by the flash panel when they are needed.
            }
        }
    }

    async openSettings(): Promise<void> {
        if (!this.host.windows) throw new UserError('windowsOnly');
        await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${this.host.extensionId}`);
    }

    async initialize(): Promise<void> {
        this.host.setUv4(await this.locate(this.configuredDirectory()));
    }
}
