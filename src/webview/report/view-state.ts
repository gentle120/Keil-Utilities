import type { DiagnosticSeverity, ReportData, ReportTab } from '../../report/protocol.js';
import { vscode } from '../shared/webview.js';

interface ViewState {
    tab?: ReportTab;
    owner?: string;
    filter?: DiagnosticSeverity | 'all';
    diagnosticBuild?: number;
    diagnosticQuery?: string;
    mode?: 'all' | 'ram' | 'rom';
    query?: string;
    scroll?: Partial<Record<ReportTab, { page: number; inner: number }>>;
}

export function reportOwner(data: ReportData): string {
    return JSON.stringify([data.project.path, data.project.target]);
}

export function viewState(): ViewState {
    return (vscode.getState() ?? {}) as ViewState;
}

export function remember(changes: ViewState): void {
    vscode.setState({ ...viewState(), ...changes });
}
