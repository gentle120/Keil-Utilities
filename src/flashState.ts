/**
 * Shared contract for the flash/debug surface. The sidebar view used to own
 * this; it now lives here so the editor-area panel and the extension host can
 * share one set of shapes without pulling in a webview implementation.
 */
import type { FlashProbe, FlashProfile } from './flashProbes';
import type { Language } from './strings';

/** Icons staged by scripts/stage-icons.cjs; packaging whitelist covers them. */
export const operationIcons = ['save','undo-2','folder-open','folder-plus','chevron-right'];

export type PanelAction =
    | 'project' | 'target' | 'build' | 'rebuild' | 'clean'
    | 'flash' | 'buildAndProgram' | 'stop'
    | 'openArtifact' | 'openOutputFolder' | 'refreshArtifacts' | 'output' | 'problems'
    | 'setFlashBackend' | 'setFlashProbe' | 'setFlashChip' | 'scanProbes' | 'detectChip' | 'detectAnyChip'
    | 'installFlashTool' | 'openKeil' | 'pythonSettings' | 'debug' | 'debugQuick' | 'attach'
    | 'configureInstallation' | 'configureLaunch' | 'configureAttach' | 'debuggerDetails'
    | 'configureFlash' | 'flashToolSettings' | 'selectCompiler' | 'recoverLaunch' | 'recoverAttach';
export interface BuildFlashMessage { action: PanelAction; revision: number; value?: unknown; requestId?: number; viewEpoch?: number; }

export interface OperationRecovery { action: PanelAction | 'flashDetails'; label: string; value?: string; }
export interface OperationResult { kind: string; label: string; reason?: string; recovery?: OperationRecovery; }
export interface BuildDetailRow { label: string; value: string; }
export interface DebugReadiness extends OperationResult { profile?: string; source?: string; canConfigure: boolean; }
export interface Artifact { name: string; path: string; }

export interface BuildFlashState {
    language: Language;
    revision: number;
    project?: { name: string; path: string; target: string; device?: string; toolchain: string; multipleTargets: boolean };
    idle: boolean;
    canSelectCompiler: boolean;
    operation?: { label: string; cancelling: boolean };
    build: OperationResult & {
        enabled: boolean;
        summary?: string;
        elapsed?: string;
        metrics: BuildDetailRow[];
        attempt?: BuildDetailRow[];
        messages?: string[];
        report: boolean;
        badge?: { value: number; tooltip: string };
        artifacts: Artifact[];
        hasOutput: boolean;
    };
    debug?: OperationResult & {
        launch: DebugReadiness;
        attach: DebugReadiness;
        canStart: boolean;
        canAttach: boolean;
    };
    flash: OperationResult & {
        detail?: string;
        profile: FlashProfile;
        backends: FlashProfile['backend'][];
        probeSummary?: string;
        connectionDetails?: BuildDetailRow[];
        firmware?: Artifact & { provenance: 'recent' | 'old' | 'unknown' };
        firmwareReason?: string;
        probeReason?: string;
        canProgram: boolean;
        canBuildAndProgram: boolean;
        canConfigure: boolean;
        probes?: (FlashProbe & { ambiguous: boolean })[];
        probeNote?: string;
        probeScanning: boolean;
        probeScanError?: string;
        chipDetection?: { family?: string; core?: string; deviceId?: string };
        chipDetecting: boolean;
        chipDetectError?: string;
    };
}
