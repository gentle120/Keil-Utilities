/**
 * Shared contract for the flash/debug surface. The sidebar view used to own
 * this; it now lives here so the editor-area panel and the extension host can
 * share one set of shapes without pulling in a webview implementation.
 */
import type { FlashProbe, FlashProfile } from './flashProbes';
import type { FlashConnectionView, FlashDebugConfigurationView, FlashDetectorView, FlashProbePanelView } from './report/protocol';
import type { Language } from './strings';

export type PanelAction =
    | 'import' | 'project' | 'target' | 'build' | 'rebuild' | 'clean'
    | 'flash' | 'buildAndProgram' | 'stop' | 'browseFirmware' | 'useTargetFirmware'
    | 'openArtifact' | 'openOutputFolder' | 'refreshArtifacts' | 'output' | 'problems'
    | 'setFlashBackend' | 'setFlashProbe' | 'setFlashChip' | 'scanProbes' | 'detectChip' | 'detectAnyChip'
    | 'scanDetectionProbes' | 'setDetectionProbe' | 'configureDetectionProbe' | 'probeToolSettings'
    | 'installFlashTool' | 'openKeil' | 'pythonSettings' | 'debug' | 'debugQuick' | 'attach'
    | 'configureInstallation' | 'configureLaunch' | 'configureAttach' | 'configureEditorDebug' | 'debuggerDetails'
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
    multipleProjects?: boolean;
    project?: { name: string; path: string; target: string; device?: string; toolchain: string; multipleTargets: boolean };
    idle: boolean;
    canSelectCompiler: boolean;
    detector?: FlashDetectorView;
    editorDebug?: FlashDebugConfigurationView;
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
        legacy?: boolean;
        detail?: string;
        log?: string;
        profile: FlashProfile;
        backends: FlashProfile['backend'][];
        probeSummary?: string;
        selectedProbe?: string;
        connectionDetails?: BuildDetailRow[];
        connectionRecovery?: FlashConnectionView['recovery'];
        targetConfigSuggested?: boolean;
        firmware?: Artifact & { provenance: 'recent' | 'old' | 'unknown' };
        firmwareSource?: 'target' | 'manual';
        targetFirmwarePath?: string;
        firmwareReason?: string;
        probeReason?: string;
        canProgram: boolean;
        canBuildFirmware: boolean;
        canBuildAndProgram: boolean;
        buildAndProgramReason?: string;
        canConfigure: boolean;
        toolInstall?: FlashConnectionView['toolInstall'];
        canScanProbes?: boolean;
        probes?: (FlashProbe & { ambiguous: boolean })[];
        usbProbes?: FlashProbePanelView['usbProbes'];
        probeNote?: string;
        probeScanning: boolean;
        probeScanError?: string;
        chipDetection?: { family?: string; core?: string; deviceId?: string };
        chipDetecting: boolean;
        chipDetectError?: string;
    };
}
