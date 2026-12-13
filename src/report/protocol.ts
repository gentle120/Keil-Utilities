/** Shared types for the build report webview. Imported by the extension host
 *  and compiled into the webview bundle, so this file must stay free of
 *  Node.js and VS Code imports. */

export type ReportLanguage = 'zh-cn' | 'en';
export type DiagnosticSeverity = 'error' | 'warning' | 'information';
export type ArtifactKind = 'axf' | 'hex' | 'bin' | 'map' | 'listing' | 'lib' | 'other';

export interface ReportToolMessage {
    severity: DiagnosticSeverity;
    message: string;
}

export interface ReportDiagnostic extends ReportToolMessage {
    file: string;
    displayFile: string;
    line: number;
    column: number;
    code?: string;
}

export interface CompileUnit {
    name: string;
    file?: string;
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
    kind?: 'load' | 'execution';
    writable?: true;
}

export interface MapReport {
    format: 'armlink' | 'armclang' | 'm51' | 'm251' | 'unknown';
    source: string;
    sourceDigest?: string;
    linkerLimits?: { flash?: number; ram?: number };
    regions: MemoryRegion[];
    nodes: { ram: MemoryNode[]; rom: MemoryNode[] };
    modules: MapModule[];
    functions?: { name: string; size: number }[];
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

export function reportBuildResult({ result, errors, warnings }: ReportBuild): ReportBuild['result'] {
    if (result === 'running') return 'running';
    if (result === 'failed' || errors > 0) return 'failed';
    if (result === 'cancelled') return 'cancelled';
    if (result === 'warnings' || warnings > 0) return 'warnings';
    return result;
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
    capacityWarningPercent?: number;
    history?: ReportHistoryRow[];
    diagnostics: ReportDiagnostic[];
    toolMessages?: ReportToolMessage[];
    toolMessagesTruncated?: boolean;
    units: CompileUnit[];
    phases: BuildPhase[];
    memory?: MapReport;
    /** Provenance of the displayed usage. A listing with limits alone is not a source of usage. */
    memorySource?: 'captured' | 'reused' | 'disk' | 'log' | 'unavailable';
    /** Only set when inspecting the output directory before any build attempt. */
    listingIssue?: 'missing' | 'unreadable';
    artifacts: ArtifactRow[];
    log?: { text: string; truncated: boolean };
    notes: string[];
    generatedAt: number;
}

export type ReportEntry = ReportDiagnostic | ReportToolMessage;

export interface ReportHistoryRow {
    started: number;
    description: string;
    detail: string;
    elapsedMs?: number;
    metrics: Record<string, number>;
    modules?: Record<string, number>;
    functions?: Record<string, number>;
}

export function reportComparable(before: ReportHistoryRow, after: ReportHistoryRow): boolean {
    return before.started < after.started && Object.keys(before.metrics).some(key => after.metrics[key] !== undefined);
}

export function reportGrowth(before: ReportHistoryRow, after: ReportHistoryRow) {
    const changes = (key: 'modules' | 'functions') => {
        const previous = before[key];
        const current = after[key];
        if (!previous || !current || !reportComparable(before, after)) return;
        const matched = Object.keys(current).filter(name => Object.hasOwn(previous, name));
        if (!matched.length) return;
        return matched.map(name => ({ name, before: previous[name], after: current[name], delta: current[name] - previous[name] }))
            .filter(row => row.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 5);
    };
    return { modules: changes('modules'), functions: changes('functions') };
}

export function capacityWarning(used: number, total: number | undefined, threshold = 90): boolean {
    return !!total && total > 0 && threshold > 0 && used * 100 >= threshold * total;
}

export function diagnosticHint(entry: ReportEntry): string | undefined {
    if (entry.severity === 'information') return;
    const message = `${'code' in entry ? entry.code ?? '' : ''} ${entry.message}`;
    if (/\b(?:L6218E|L127)\b|undefined symbol|unresolved external/i.test(message)) return 'hint-symbol';
    if (/\b(?:L6200E|L104)\b|multiply defined|multiple definition/i.test(message)) return 'hint-duplicate';
    if (/\bL107\b|address space overflow/i.test(message)) return 'hint-space';
    if (/\b(?:L6406E|L6407E|L6220E)\b|no space in execution regions/i.test(message)) return 'hint-region';
    if (/#5\b|cannot open source input file|file not found|no such file or directory/i.test(message)) return 'hint-include';
    if (/#20\b|\bC202\b|undeclared identifier|identifier .+ is undefined/i.test(message)) return 'hint-identifier';
    if (/#65\b|expected ['"]?;/i.test(message)) return 'hint-semicolon';
    if (/#223\b|implicit declaration of function/i.test(message)) return 'hint-prototype';
}

export function reportMemorySourceKey(data: ReportData): string | undefined {
    if (data.listingIssue) return data.listingIssue === 'missing' ? 'no-map' : 'no-map-data';
    return data.memorySource ? `memory-source-${data.memorySource}` : undefined;
}

/** Compile units index diagnostics only. Merge the bounded tool summary for display, never for source lookups. */
export function reportEntries(data: ReportData): ReportEntry[] {
    const priority = { error: 0, warning: 1, information: 2 };
    return [...(data.toolMessages ?? []), ...data.diagnostics].sort((a, b) => priority[a.severity] - priority[b.severity]);
}

export function reportEntrySummary(data: ReportData) {
    const entries = reportEntries(data);
    const counts = { error: 0, warning: 0, information: 0 };
    for (const entry of entries) counts[entry.severity]++;
    const incomplete = data.toolMessagesTruncated || data.build.errors > counts.error || data.build.warnings > counts.warning ||
        (data.build.result === 'failed' && !counts.error);
    return { entries, counts, incomplete };
}

export const reportTabs = ['overview', 'compile', 'diagnostics', 'memory', 'artifacts', 'log'] as const;
export type ReportTab = typeof reportTabs[number];

export type DisplayedReport = ReportData & { reportId: number };

export type HostToWebview =
    | { type: 'data'; data: ReportData; reportId: number }
    | { type: 'tab'; tab: ReportTab }
    | { type: 'notice'; message: string }
    | { type: 'updating' }
    | { type: 'rebuild-state'; rebuilding: boolean }
    | { type: 'exported'; path: string };

export type WebviewToHost =
    | { type: 'ready' }
    | { type: 'refresh' }
    | ({ reportId: number } & (
        | { type: 'rebuild' }
        | { type: 'open'; path: string; line?: number; column?: number }
        | { type: 'reveal'; path: string }
        | { type: 'openMap'; path?: string }
        | { type: 'export'; tab: ReportTab }
    ));

/* Environment panel ---------------------------------------------------- */

export type InstallableFlashBackend = 'openocd' | 'pyocd' | 'jlink';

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
    installBackend?: InstallableFlashBackend;
    installing?: boolean;
}

export interface EnvironmentView {
    identity?: string;
    language: 'zh-cn' | 'en';
    installation?: string;
    checking?: boolean;
    rows: EnvironmentRow[];
}

export type EnvironmentToWebview = { type: 'data'; data: EnvironmentView; messages?: Record<string, string> };

export type EnvironmentToHost =
    | { type: 'ready' }
    | { type: 'refresh' }
    | { type: 'command'; command: string }
    | { type: 'install'; backend: InstallableFlashBackend }
    | { type: 'open' | 'copy'; path: string };

/* Flash & debug panel -------------------------------------------------- */

export interface FlashFirmwareView {
    name: string;
    path: string;
    provenance: 'recent' | 'old' | 'unknown';
}

export interface FlashConnectionView {
    backend: string;
    backends?: string[];
    probe?: string;
    chip?: string;
    rows: { label: string; value: string }[];
    /** Extra connection parameters: transport, speed, adapter, config files. */
    profileRows?: { label: string; value: string }[];
    reason?: string;
    recovery?: 'probe' | 'configuration' | 'tool';
    recoveryAction?: { action: 'openKeil' | 'configureInstallation'; label: string };
    toolInstall?: { backend: InstallableFlashBackend; installing: boolean };
    targetConfigSuggested?: boolean;
    canConfigure: boolean;
    canProgram: boolean;
    canBuildAndProgram: boolean;
    buildAndProgramReason?: string;
}

export interface FlashDebugConfigurationView {
    launchFile?: string;
    executable?: string;
    canConfigure: boolean;
    reason?: string;
}

export interface FlashBuildView {
    enabled: boolean;
    reason?: string;
    recoveryAction?: { action: 'configureInstallation'; label: string };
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

export interface FlashProbePanelView {
    scanning: boolean;
    probes: FlashProbeView[];
    usbProbes?: { name: string; serial?: string; value?: string }[];
    selected?: string;
    canScan: boolean;
    error?: string;
}

export interface FlashDetectorView extends FlashProbePanelView {
    detecting: boolean;
    canDetect: boolean;
    detection?: { family?: string; models?: readonly string[]; core?: string; deviceId?: string; cpuid?: string; dpId?: string };
    detectionError?: string;
    reason?: string;
}

export interface FlashView {
    multipleProjects?: boolean;
    legacy?: boolean;
    detail?: string;
    log?: string;
    language: 'zh-cn' | 'en';
    revision: number;
    project?: { name: string; path: string; target: string; device?: string; toolchain: string; multipleTargets: boolean };
    idle: boolean;
    operation?: { label: string; cancelling: boolean };
    build?: FlashBuildView;
    firmwareSource: 'target' | 'manual';
    firmware?: FlashFirmwareView;
    targetFirmwarePath?: string;
    firmwareIssue?: string;
    canBuildFirmware: boolean;
    connection: FlashConnectionView;
    probe: FlashProbePanelView;
    detector?: FlashDetectorView;
    result?: { kind: 'success' | 'failed' | 'cancelled'; label: string };
    debug?: FlashDebugConfigurationView;
}

export type FlashToWebview = { type: 'data'; data: FlashView; epoch: string; messages?: Record<string, string> };

export type FlashToHost =
    | { type: 'firmwarePath'; mode: 'copy' | 'reveal'; revision: number; path: string }
    | { type: 'ready' }
    | { type: 'page'; id: string }
    | { type: 'action'; action: string; revision: number; value?: string };

