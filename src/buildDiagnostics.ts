import * as vscode from 'vscode';
import { BuildDiagnostic, BuildReport } from './buildLog';
import { keilPathKey } from './KeilProjectDocument';

const severities = {
    error: vscode.DiagnosticSeverity.Error,
    warning: vscode.DiagnosticSeverity.Warning,
    information: vscode.DiagnosticSeverity.Information
};

function range(entry: BuildDiagnostic) {
    return new vscode.Range(entry.line, entry.column, entry.line, entry.column + 1);
}

export function publishBuildReport(collection: vscode.DiagnosticCollection, report: BuildReport) {
    publishBuildDiagnostics(collection, report.diagnostics);
}

export function publishBuildDiagnostics(collection: vscode.DiagnosticCollection, entries: readonly BuildDiagnostic[]) {
    const groups = new Map<string, [vscode.Uri, vscode.Diagnostic[]]>();
    for (const entry of entries) {
        const key = keilPathKey(entry.file);
        if (!groups.has(key)) {
            groups.set(key, [vscode.Uri.file(entry.file), []]);
        }
        const diagnostic = new vscode.Diagnostic(range(entry), entry.message, severities[entry.severity]);
        diagnostic.code = entry.code;
        diagnostic.source = 'Keil';
        groups.get(key)![1].push(diagnostic);
    }
    collection.clear();
    collection.set([...groups.values()]);
}
