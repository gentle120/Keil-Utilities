import { dirname } from 'path';
import * as vscode from 'vscode';
import { detectChip } from '../chipDetect';
import type { FlashProfile } from '../flashProbes';
import type { TextKey } from '../strings';
import type { HandlerTable } from './types';

function stringSetting(config: vscode.WorkspaceConfiguration, key: string): string {
    const raw = config.get<unknown>(key, '');
    return typeof raw === 'string' ? raw.trim() : '';
}

export interface ChipProbeState {
    detecting?: boolean;
    detection?: { family?: string; core?: string; deviceId?: string };
    error?: string;
}

export interface EnvironmentHost {
    t(key: TextKey, value?: string): string;
    extensionRoot: string;
    flashProfile(): FlashProfile;
    selectedTarget(): { projectPath: string; device?: string } | undefined;
    tryBeginChipDetection(): (() => void) | undefined;
    patchChipState(state: ChipProbeState): void;
    logError(error: unknown): void;
    autoDetectFlashTools(): Promise<void>;
}

/* Flash/chip environment actions extracted from receive() (plan P0-1 step 3). Behaviour is
 * a line-for-line mirror of the old branches; shared mutable chip state reaches the panel
 * through host.patchChipState so the handler never closes over extension internals. */
export function createEnvironmentHandlers(host: EnvironmentHost): HandlerTable {
    return {
        installFlashTool: async () => {
            const backend = host.flashProfile().backend;
            const guide = backend === 'jlink' ? 'https://www.segger.com/downloads/jlink/'
                : backend === 'openocd' ? 'https://github.com/openocd-org/openocd/releases'
                    : 'https://pyocd.io/docs/installing';
            const copy = backend === 'pyocd' ? host.t('flashInstallCopyCommand') : undefined;
            const choose = backend === 'openocd' || backend === 'jlink' ? host.t('flashInstallChoose') : undefined;
            const picked = await vscode.window.showInformationMessage(host.t('flashInstallHint'), host.t('flashInstallOpen'),
                ...(choose ? [choose] : []), ...(copy ? [copy] : []));
            if (picked === host.t('flashInstallOpen')) await vscode.env.openExternal(vscode.Uri.parse(guide));
            else if (choose && picked === choose) {
                const files = await vscode.window.showOpenDialog({
                    title: choose, canSelectFiles: true, canSelectMany: false,
                    filters: backend === 'openocd' ? { OpenOCD: ['exe'] } : { 'J-Link': ['exe'] }
                });
                const file = files?.[0];
                if (file?.scheme === 'file') {
                    const setting = backend === 'openocd' ? 'openocdPath' : 'jlinkPath';
                    await vscode.workspace.getConfiguration('keilUtility').update(setting, file.fsPath, vscode.ConfigurationTarget.Global);
                    void vscode.window.showInformationMessage(host.t('flashInstallChosen', file.fsPath));
                }
            } else if (copy && picked === copy) {
                await vscode.env.clipboard.writeText('python -m pip install --upgrade pyocd');
                void vscode.window.showInformationMessage(host.t('flashInstallCopied'));
            }
        },
        flashToolSettings: async () => {
            await host.autoDetectFlashTools();
            const backend = host.flashProfile().backend;
            const setting = backend === 'pyocd' ? 'pyocdPython' : backend === 'jlink' ? 'jlinkPath' : 'openocdPath';
            await vscode.commands.executeCommand('workbench.action.openSettings', `keilUtility.${setting}`);
        },
        detectAnyChip: async () => {
            const release = host.tryBeginChipDetection();
            if (!release) return false;
            try {
                host.patchChipState({ detecting: true, error: undefined });
                const stored = host.flashProfile();
                const selected = host.selectedTarget();
                const profile: FlashProfile = stored.backend === 'openocd' ? stored : {
                    backend: 'openocd', adapter: stored.adapter, probe: stored.probe
                };
                const configured = stringSetting(vscode.workspace.getConfiguration('keilUtility'), 'openocdPath');
                const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: host.t('chipDetecting') },
                    () => detectChip({
                        backend: 'openocd', profile, cwd: selected ? dirname(selected.projectPath) : host.extensionRoot,
                        device: undefined, configuredPath: configured
                    }));
                const attempts = found.attempts ?? [];
                const detail = !found.family && attempts.length ? `\n${attempts.join('\n').slice(0, 400)}` : '';
                if (attempts.length) host.logError(new Error(attempts.join('\n')));
                host.patchChipState({
                    detection: { family: found.family, core: found.core, deviceId: found.deviceId },
                    error: found.family ? undefined : `${host.t('chipDetectFailed')}${detail}`
                });
            } catch (error) {
                host.logError(error);
                host.patchChipState({ error: error instanceof Error ? error.message : host.t('chipDetectFailed') });
            } finally {
                try {
                    host.patchChipState({ detecting: false });
                } finally {
                    release();
                }
            }
            return true;
        },
        detectChip: async () => {
            const selected = host.selectedTarget();
            const profile = selected ? host.flashProfile() : undefined;
            if (!selected || !profile) return false;
            if (profile.backend !== 'openocd') { void vscode.window.showWarningMessage(host.t('chipDetectOpenOcdOnly')); return false; }
            const release = host.tryBeginChipDetection();
            if (!release) return false;
            try {
                host.patchChipState({ detecting: true, error: undefined });
                const configured = stringSetting(vscode.workspace.getConfiguration('keilUtility'), 'openocdPath');
                const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: host.t('chipDetecting') },
                    () => detectChip({ backend: 'openocd', profile, cwd: dirname(selected.projectPath), device: selected.device, configuredPath: configured }));
                const attempts = found.attempts ?? [];
                if (attempts.length) host.logError(new Error(attempts.join('\n')));
                if (found.family) void vscode.window.showInformationMessage(host.t('chipDetected', found.family));
                else void vscode.window.showWarningMessage(`${host.t('chipDetectFailed')}${attempts.length ? ` ${attempts[0].slice(0, 240)}` : ''}`);
                return true;
            } catch (error) {
                void vscode.window.showErrorMessage(host.t('chipDetectFailed') + ' ' + (error instanceof Error ? error.message : ''));
                return false;
            } finally {
                try {
                    host.patchChipState({ detecting: false });
                } finally {
                    release();
                }
            }
        },
    };
}
