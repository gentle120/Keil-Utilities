/** Shared types for the build report webview. Imported by the extension host
 *  and compiled into the webview bundle, so this file must stay free of
 *  Node.js and VS Code imports. */

export type ReportLanguage = 'zh-cn' | 'en';
export type DiagnosticSeverity = 'error' | 'warning' | 'information';
export type ArtifactKind = 'axf' | 'hex' | 'bin' | 'map' | 'listing' | 'lib' | 'other';

export interface ReportDiagnostic {
    severity: DiagnosticSeverity;
    file: string;
    displayFile: string;
    line: number;
    column: number;
    code?: string;
    message: string;
}

export interface CompileUnit {
    name: string;
    displayFile: string;
    kind: 'c' | 'cpp' | 'asm' | 'link' | 'other';
    status: 'ok' | 'failed' | 'warning';
    errors: number;
    warnings: number;
    diagnostics: number[];
}

export interface BuildPhase {
    id: 'compile' | 'link' | 'post';
    label: string;
    durationMs?: number;
    status: 'ok' | 'failed' | 'unknown';
}

export interface MemorySegment {
    label: string;
    size: number;
}

export interface MemoryNode {
    name: string;
    size: number;
    delta?: number;
    children?: MemoryNode[];
}

export interface MemoryRegion {
    id: 'ram' | 'rom';
    label: string;
    used: number;
    total?: number;
    delta?: number;
    segments: MemorySegment[];
}

export interface MapModule {
    name: string;
    code: number;
    ro: number;
    rw: number;
    zi: number;
    total: number;
    delta?: number;
}

export interface MapSection {
    name: string;
    address?: string;
    size: number;
    max?: number;
}

export interface MapReport {
    format: 'armlink' | 'armclang' | 'm51' | 'unknown';
    source: string;
    regions: MemoryRegion[];
    nodes: { ram: MemoryNode[]; rom: MemoryNode[] };
    modules: MapModule[];
    sections: MapSection[];
    warnings: string[];
}

export interface ArtifactRow {
    name: string;
    path: string;
    directory: string;
    size: number;
    modified: number;
    kind: ArtifactKind;
    primary: boolean;
}

export type BuildSize = { kind: 'arm'; code: number; ro: number; rw: number; zi: number; flash: number; ram: number }
    | { kind: '8051'; code: number; data: number; xdata: number; constant?: number; extendedData?: number };

export interface ReportBuild {
    at?: number;
    result: 'success' | 'warnings' | 'failed' | 'cancelled' | 'running' | 'unknown';
    elapsedMs?: number;
    errors: number;
    warnings: number;
    compiler?: string;
    hasTotals: boolean;
}

export interface ReportData {
    language: ReportLanguage;
    revision: number;
    project: { name: string; path: string; target: string; device?: string; toolchain: string };
    outputDirectory: string;
    listingDirectory: string;
    build: ReportBuild;
    size?: BuildSize;
    capacity?: { flash?: number; ram?: number };
    diagnostics: ReportDiagnostic[];
    units: CompileUnit[];
    phases: BuildPhase[];
    memory?: MapReport;
    artifacts: ArtifactRow[];
    log?: { text: string; truncated: boolean };
    notes: string[];
    generatedAt: number;
}

export type ReportTab = 'overview' | 'compile' | 'diagnostics' | 'memory' | 'artifacts' | 'log';

export type HostToWebview =
    | { type: 'data'; data: ReportData }
    | { type: 'tab'; tab: ReportTab }
    | { type: 'notice'; message: string }
    | { type: 'exported'; path: string };

export type WebviewToHost =
    | { type: 'ready' }
    | { type: 'refresh' }
    | { type: 'open'; path: string; line?: number; column?: number }
    | { type: 'reveal'; path: string }
    | { type: 'openMap' }
    | { type: 'export'; tab: ReportTab };

/* Environment panel ---------------------------------------------------- */

export interface EnvironmentRow {
    id: string;
    label: string;
    status: 'ready' | 'missing' | 'error' | 'unchecked';
    kind?: string;
    path?: string;
    source?: string;
    version?: string;
    detail?: string;
    action?: string;
}

export interface EnvironmentView {
    language: 'zh-cn' | 'en';
    installation?: string;
    rows: EnvironmentRow[];
}

export type EnvironmentToWebview = { type: 'data'; data: EnvironmentView };

export type EnvironmentToHost =
    | { type: 'ready' }
    | { type: 'refresh' }
    | { type: 'command'; command: string }
    | { type: 'open'; path: string };

/* Flash & debug panel -------------------------------------------------- */

export interface FlashFirmwareView {
    name: string;
    path: string;
    provenance: 'recent' | 'old' | 'unknown';
    reason?: string;
}

export interface FlashConnectionView {
    detail?: string;
    backend: string;
    backends?: string[];
    probe?: string;
    chip?: string;
    rows: { label: string; value: string }[];
    /** Extra connection parameters: transport, speed, adapter, config files. */
    profileRows?: { label: string; value: string }[];
    reason?: string;
    canProgram: boolean;
    canBuildAndProgram: boolean;
}

export interface FlashReadinessView {
    label: string;
    reason?: string;
    enabled: boolean;
}

export interface FlashBuildView {
    enabled: boolean;
    result: string;
    label: string;
    summary?: string;
    elapsed?: string;
    metrics: { label: string; value: string }[];
    artifacts: { name: string; path: string }[];
}

export interface FlashProbeView {
    id: string;
    name: string;
    ambiguous: boolean;
}

export interface FlashChipView {
    family?: string;
    core?: string;
    deviceId?: string;
}

export interface FlashProbePanelView {
    scanning: boolean;
    probes: FlashProbeView[];
    error?: string;
    detecting: boolean;
    chip?: FlashChipView;
    chipError?: string;
}

export interface FlashView {
    detail?: string;
    language: 'zh-cn' | 'en';
    revision: number;
    project?: { name: string; path: string; target: string; device?: string; toolchain: string; multipleTargets: boolean };
    idle: boolean;
    operation?: { label: string; cancelling: boolean };
    build?: FlashBuildView;
    firmware?: FlashFirmwareView;
    connection: FlashConnectionView;
    probe: FlashProbePanelView;
    debug?: { launch: FlashReadinessView; attach: FlashReadinessView };
}

export type FlashToWebview = { type: 'data'; data: FlashView; epoch: string };

export type FlashToHost =
    | { type: 'ready' }
    | { type: 'action'; action: string; revision: number; value?: string };

