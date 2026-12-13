import { basename, dirname } from 'path';
import * as vscode from 'vscode';
import { outputDirectory, readFirmware, targetFirmware, type FirmwareFile } from '../artifacts';
import type { BuildDiagnostic, BuildReport } from '../buildLog';
import { isUnchangedNativeBuild, parseBuildLog } from '../buildLog';
import type { CapturedReportMemory } from '../buildReportData';
import type { TaskExecution } from '../buildTasks';
import type { CppTarget } from '../cppProvider';
import { optionsFingerprint } from '../domain/commandKinds';
import type { Action, BuildAttempt, Status } from '../domain/status';
import { keilOutputName, keilPathKey, KeilProjectDocument, KeilTarget, resolveKeilPath } from '../KeilProjectDocument';
import { disableBuildSound, ProjectConflict, ProjectSnapshot, readProjectSnapshot } from '../projectFiles';
import { planSingleFileCompile, runSingleFileCompile, runWorkspaceBuild, type WorkspaceBuildEntry } from '../buildWorkflows';
import type { RememberedTarget } from '../state/stateStore';
import type { TextKey } from '../strings';
import { runUv4, uv4Succeeded } from '../uv4';

export function revealBuildOutput(output: vscode.OutputChannel, task: TaskExecution | undefined, kind: Status['kind']): void {
    if (task || (kind !== 'running' && kind !== 'failed')) return;
    const mode = vscode.workspace.getConfiguration('keilUtility').get<string>('buildOutput', 'always');
    if ((mode === 'always' && kind === 'running') || (mode === 'onError' && kind === 'failed')) output.show(true);
}

function buildLogWriter(output: vscode.OutputChannel, task?: TaskExecution) {
    const line = (text: string) => {
        output.appendLine(text);
        task?.write(text);
    };
    let streamed = false;
    let trailingNewline = true;
    const chunk = (text: string) => {
        if (!text) return;
        streamed = true;
        trailingNewline = text.endsWith('\n');
        output.append(text);
        if (task?.writeChunk) task.writeChunk(text);
        else task?.write(text);
    };
    const finish = (text: string, emptyMessage?: string) => {
        if (!streamed) {
            const final = text.trimEnd() || emptyMessage;
            if (final) line(final);
        } else if (!trailingNewline) line('');
    };
    return { line, chunk, finish };
}

export interface WorkspaceBuildImages {
    before?: FirmwareFile;
    after?: FirmwareFile;
    confirmed: boolean;
    beforeArtifacts?: readonly FirmwareFile[];
    unchanged?: boolean;
}

export interface WorkspaceBuildPublication {
    paths: ReadonlySet<string>;
    reportListings?: ReadonlyMap<string, FirmwareFile>;
}

/**
 * The build feature owns orchestration, not persistence or UI. The host supplies the
 * mutable workspace state and the two cross-feature gates (preflight/saveSources) so the
 * feature can be tested without booting the extension.
 */
export interface BuildOperationsHost {
    readonly projects: readonly string[];
    readonly projectIndex: ReadonlyMap<string, { snapshot?: ProjectSnapshot }>;
    readonly remembered: ReadonlyMap<string, RememberedTarget | undefined>;
    readonly snapshot: ProjectSnapshot | undefined;
    readonly revision: number;
    readonly disposed: boolean;
    readonly cppSync: Promise<void>;
    readonly cppTargets: readonly CppTarget[];
    readonly output: vscode.OutputChannel;
    current(): { project: KeilProjectDocument; target: KeilTarget } | undefined;
    t(key: TextKey, value?: string): string;
    statusText(status: Status): string;
    findKeil(): Promise<string | undefined>;
    checkDirty(selected: ProjectSnapshot): void;
    preflight(selected: ProjectSnapshot, action: string): Promise<void>;
    saveSources(selected: ProjectSnapshot, target: KeilTarget): Promise<boolean>;
    setSnapshot(next: ProjectSnapshot, preferred?: string, local?: boolean, mutedFrom?: ProjectSnapshot): void;
    advanceRememberedTarget?(before: ProjectSnapshot, after: ProjectSnapshot): PromiseLike<void>;
    update(): void;
    clearBuildReport(): void;
    setBuildAttempt(attempt: BuildAttempt | undefined): void;
    setBuildStatus(status: Status): void;
    withOperation<T>(action: Action, task: TaskExecution | undefined,
        execute: (signal: AbortSignal) => Promise<T>): Promise<T>;
    publishReport(report: BuildReport, log: string): void;
    publishWorkspaceDiagnostics(diagnostics: BuildDiagnostic[]): void;
    readBuildArtifacts(project: KeilProjectDocument, target: KeilTarget): Promise<FirmwareFile[]>;
    publishBuildArtifacts(selected: ProjectSnapshot, target: KeilTarget, images: WorkspaceBuildImages): Promise<WorkspaceBuildPublication>;
    captureReportMemory(project: KeilProjectDocument, target: KeilTarget, published: WorkspaceBuildPublication, unchanged: boolean):
        Promise<CapturedReportMemory | undefined>;
    recordBuildHistory?(attempt: BuildAttempt, report?: BuildReport): void;
}

function artifactResources(project: KeilProjectDocument, target: KeilTarget): string[] {
    const directory = outputDirectory(project, target);
    const name = target.output && keilOutputName(target.output);
    const firmware = target.executable ?? targetFirmware(project, target);
    return [directory, target.listing ?? directory,
        ...(name ? [dirname(resolveKeilPath(directory, name))] : []),
        ...(firmware ? [dirname(firmware), firmware] : [])];
}

export class BuildOperations {
    constructor(private readonly host: BuildOperationsHost) {}

    async buildWorkspace(action: 'build' | 'rebuild', task?: TaskExecution): Promise<boolean> {
        const host = this.host;
        const executable = await host.findKeil();
        if (!executable) return false;
        const projects = [...host.projects];
        if (!projects.length) {
            void vscode.window.showInformationMessage(host.t('workspaceBuildEmpty'));
            return false;
        }
        let operationSignal: AbortSignal | undefined;
        const configuration = vscode.workspace.getConfiguration('keilUtility');
        const continueOnError = configuration.get<boolean>('workspaceBuild.continueOnError', false);
        const maxParallel = Math.max(1, Math.min(4, Math.trunc(configuration.get<number>('workspaceBuild.maxParallel', 1)) || 1));
        const { line: write } = buildLogWriter(host.output, task);
        let pending: BuildAttempt | undefined;
        const setStatus = (kind: Status['kind']) => {
            if (pending && kind !== 'running') {
                // No parsed report was published for this target (cancelled, skipped or failed early).
                pending.status = { kind: kind === 'failed' ? 'failed' : 'cancelled', action };
            }
            host.setBuildStatus({ kind, action });
            if (kind !== 'running') write(host.statusText({ kind, action }));
            revealBuildOutput(host.output, task, kind);
            host.update();
        };
        const stillOpen = (key: string) => host.projects.some(candidate => keilPathKey(candidate) === key);
        return host.withOperation(action, task, async signal => {
            operationSignal = signal;
            if (signal.aborted) {
                setStatus('cancelled');
                return false;
            }
            host.clearBuildReport();
            const activeAtStart = host.current();
            pending = activeAtStart && {
                projectPath: activeAtStart.project.path, target: activeAtStart.target.name, scope: 'target',
                action, started: Date.now(), status: { kind: 'running', action }
            };
            host.setBuildAttempt(pending);
            setStatus('running');
            write(`\n${host.statusText({ kind: 'running', action })}`);
            const entries: WorkspaceBuildEntry[] = [];
            const snapshots = new Map<string, ProjectSnapshot>();
            const preparationFailures: { projectPath: string; targetName?: string; order: number }[] = [];
            const activeSnapshot = host.snapshot;
            for (const [order, path] of projects.entries()) {
                if (signal.aborted) break;
                const key = keilPathKey(path);
                const indexed = host.projectIndex.get(key);
                const indexedSnapshot = indexed?.snapshot;
                let targetName: string | undefined;
                const started = Date.now();
                try {
                    const loaded = await readProjectSnapshot(path, activeSnapshot && keilPathKey(activeSnapshot.project.path) === key
                        ? activeSnapshot : indexedSnapshot);
                    if (!stillOpen(key)) throw new ProjectConflict();
                    if (indexed && host.projectIndex.get(key) === indexed && indexed.snapshot === indexedSnapshot) indexed.snapshot = loaded;
                    const saved = host.remembered.get(key);
                    const local = typeof saved === 'object' && saved.optionsFingerprint === optionsFingerprint(loaded.optionsBytes)
                        ? saved.target : undefined;
                    const active = activeAtStart && keilPathKey(activeAtStart.project.path) === key
                        ? activeAtStart.target.name : undefined;
                    const target = [active, local, loaded.activeTarget, typeof saved === 'string' ? saved : undefined]
                        .map(name => loaded.project.targets.find(candidate => candidate.name === name))
                        .find(candidate => candidate) ?? loaded.project.targets[0];
                    targetName = target.name;
                    await host.preflight(loaded, action);
                    if (signal.aborted || !await host.saveSources(loaded, target)) {
                        setStatus('cancelled');
                        return false;
                    }
                    await host.preflight(loaded, action);
                    snapshots.set(key, loaded);
                    entries.push({ projectPath: path, targetName, order, resourcePaths: artifactResources(loaded.project, target) });
                } catch (error) {
                    if (signal.aborted) break;
                    write(`${basename(path)}: ${String(error)}`);
                    host.recordBuildHistory?.({ projectPath: path, target: targetName ?? '-', action, scope: 'target', started,
                        status: { kind: 'failed', action } });
                    if (!continueOnError) throw error;
                    preparationFailures.push({ projectPath: path, targetName, order });
                }
            }
            if (signal.aborted) {
                setStatus('cancelled');
                return false;
            }

            const reports = new Map<string, { project: KeilProjectDocument; attempt: BuildAttempt; report?: BuildReport; log: string }>();
            const result = entries.length ? await runWorkspaceBuild({
                executable, entries, action, signal, continueOnError, maxParallel,
                run: async (tool, runAction, projectPath, targetName, runSignal) => {
                    const key = keilPathKey(projectPath);
                    const attempt: BuildAttempt = { projectPath, target: targetName, action, scope: 'target', started: Date.now(),
                        executable: tool, status: { kind: 'running', action } };
                    const clock = performance.now();
                    let parsed: BuildReport | undefined;
                    try {
                        runSignal?.throwIfAborted();
                        const indexed = host.projectIndex.get(key);
                        const indexedSnapshot = indexed?.snapshot;
                        const activeSnapshot = host.snapshot;
                        const planned = snapshots.get(key);
                        const loaded = await readProjectSnapshot(projectPath, planned);
                        const target = loaded.project.targets.find(candidate => candidate.name === targetName);
                        if (!stillOpen(key) || loaded !== planned || !target) throw new ProjectConflict();
                        await host.preflight(loaded, runAction);
                        runSignal?.throwIfAborted();
                        const quiet = await disableBuildSound(loaded, () => {
                            runSignal?.throwIfAborted();
                            host.checkDirty(loaded);
                        });
                        if (indexed && host.projectIndex.get(key) === indexed && indexed.snapshot === indexedSnapshot) indexed.snapshot = quiet;
                        if (activeSnapshot && activeSnapshot === host.snapshot && quiet !== activeSnapshot &&
                            keilPathKey(activeSnapshot.project.path) === key) {
                            host.setSnapshot(quiet, targetName, true, loaded);
                        }
                        if (quiet !== loaded) {
                            try {
                                await host.advanceRememberedTarget?.(loaded, quiet);
                            } catch (error) {
                                write(String(error));
                            }
                        }
                        await host.preflight(quiet, runAction);
                        runSignal?.throwIfAborted();
                        const entryLabel = host.t('workspaceBuildEntry', basename(projectPath)).replace('{1}', () => targetName);
                        write(`\n${entryLabel}`);
                        const image = target.executable ?? targetFirmware(quiet.project, target);
                        let baseline: Pick<WorkspaceBuildImages, 'before' | 'beforeArtifacts'> | undefined;
                        let confirmed = false;
                        let unchanged = false;
                        try {
                            const log = buildLogWriter(host.output, task);
                            const compiled = await runUv4(tool, runAction, projectPath, targetName, runSignal, async () => {
                                await host.preflight(quiet, runAction);
                                if (!stillOpen(key)) throw new ProjectConflict();
                                runSignal?.throwIfAborted();
                                const [before, beforeArtifacts] = await Promise.all([
                                    readFirmware(image),
                                    host.readBuildArtifacts(quiet.project, target).catch(error => { write(String(error)); return undefined; })
                                ]);
                                await host.preflight(quiet, runAction);
                                if (!stillOpen(key)) throw new ProjectConflict();
                                runSignal?.throwIfAborted();
                                baseline = { before, beforeArtifacts };
                            }, log.chunk);
                            log.finish(compiled.output, compiled.cancelled ? undefined : host.t('noLog'));
                            if (compiled.outputTruncated) write(host.t('buildLogTruncated'));
                            attempt.exit = compiled.code === null ? compiled.signal ?? undefined : String(compiled.code);
                            if (compiled.cancelled) {
                                attempt.status = { kind: 'cancelled', action };
                                reports.set(key, { project: quiet.project, attempt, log: '' });
                                return compiled;
                            }
                            parsed = parseBuildLog(dirname(projectPath), compiled.output);
                            const success = uv4Succeeded(runAction, compiled) && parsed.errors === 0;
                            attempt.status = { kind: !success ? 'failed'
                                : parsed.warnings || compiled.code === 1 ? 'warnings' : 'success', action };
                            confirmed = success && parsed.hasTotals && !compiled.outputTruncated;
                            unchanged = confirmed && compiled.code === 0 && runAction === 'build' && target.product === 'ARM' &&
                                !!image && isUnchangedNativeBuild(compiled.output, dirname(projectPath), targetName, image);
                            reports.set(key, { project: quiet.project, attempt, report: parsed, log: compiled.output });
                            return compiled;
                        } finally {
                            const after = baseline && await readFirmware(image);
                            const publishConfirmed = !!baseline && confirmed && !runSignal?.aborted;
                            const published = await host.publishBuildArtifacts(quiet, target,
                                { ...baseline, after, confirmed: publishConfirmed, ...(unchanged && { unchanged }) })
                                .catch(error => { write(String(error)); return undefined; });
                            if (publishConfirmed && !runSignal?.aborted && published) {
                                attempt.capturedMemory = await host.captureReportMemory(quiet.project, target, published, unchanged)
                                    .catch(error => { write(String(error)); return undefined; });
                            }
                            attempt.confirmed = publishConfirmed && !runSignal?.aborted;
                            attempt.unchanged = unchanged;
                        }
                    } catch (error) {
                        attempt.status = { kind: runSignal?.aborted ? 'cancelled' : 'failed', action };
                        if (!runSignal?.aborted) write(`${basename(projectPath)} / ${targetName}: ${String(error)}`);
                        throw error;
                    } finally {
                        attempt.elapsed = performance.now() - clock;
                        host.recordBuildHistory?.(attempt, parsed);
                    }
                }
            }) : undefined;
            const active = host.current();
            const selectedReport = active && reports.get(keilPathKey(active.project.path));
            if (active && selectedReport?.project === active.project && selectedReport.attempt.target === active.target.name) {
                pending = undefined;
                host.setBuildAttempt(selectedReport.attempt);
                if (selectedReport.report) host.publishReport(selectedReport.report, selectedReport.log);
            }
            host.publishWorkspaceDiagnostics(entries.flatMap(entry =>
                reports.get(keilPathKey(entry.projectPath))?.report?.diagnostics ?? []));
            const failed = [...preparationFailures, ...(result?.failures.map(failure => failure.entry) ?? [])]
                .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
            const success = !!result?.success && !failed.length;
            const conflict = result?.failures.find(failure => failure.error instanceof ProjectConflict)?.error;
            if (conflict && !continueOnError && !result?.cancelled) throw conflict;
            if (failed.length) {
                const first = failed[0];
                const label = `${basename(first.projectPath)}${first.targetName ? ` / ${first.targetName}` : ''}`;
                const message = host.t(continueOnError ? 'workspaceBuildFailedMany' : 'workspaceBuildFailed', label);
                write(message);
                if (!result?.cancelled) void vscode.window.showErrorMessage(message);
            }
            const warnings = [...reports.values()].some(({ attempt }) => attempt.status.kind === 'warnings');
            setStatus(result?.cancelled ? 'cancelled' : !success ? 'failed' : warnings ? 'warnings' : 'success');
            return success;
        }).catch(error => {
            setStatus(operationSignal?.aborted || task?.signal?.aborted ? 'cancelled' : 'failed');
            throw error;
        });
    }

    async compileSource(selected: ProjectSnapshot, target: KeilTarget, sourcePath: string,
        expectedRevision: number, task?: TaskExecution): Promise<boolean> {
        const host = this.host;
        await host.preflight(selected, 'build');
        if (!await host.saveSources(selected, target)) return false;
        await host.cppSync;
        await host.preflight(selected, 'build');
        if (selected !== host.snapshot || target !== host.current()?.target
            || host.revision !== expectedRevision || host.disposed) throw new ProjectConflict();
        const toolchain = host.cppTargets.find(entry => entry.target === target)?.tools ?? {};
        const plan = planSingleFileCompile({ projectPath: selected.project.path, target, sourcePath, environment: toolchain });
        if (!plan.supported) {
            const message = host.t('singleCompileUnsupported', plan.reason);
            host.output.appendLine(message);
            void vscode.window.showWarningMessage(message);
            return false;
        }
        host.clearBuildReport();
        const clock = performance.now();
        const attempt: BuildAttempt = {
            projectPath: selected.project.path, target: target.name, action: 'build', scope: 'file', started: Date.now(),
            executable: plan.executable, status: { kind: 'running', action: 'build' }
        };
        host.setBuildAttempt(attempt);
        host.setBuildStatus(attempt.status);
        revealBuildOutput(host.output, task, 'running');
        const log = buildLogWriter(host.output, task);
        log.line(`\n${host.t('singleCompileStart', basename(sourcePath)).replace('{1}', () => target.name)}`);
        host.update();
        return await host.withOperation('build', task, async signal => {
            const operationRevision = host.revision;
            let report: BuildReport | undefined;
            try {
                await host.preflight(selected, 'build');
                signal.throwIfAborted();
                const result = await runSingleFileCompile(plan, signal, log.chunk, undefined, async () => {
                    await host.preflight(selected, 'build');
                    if (selected !== host.snapshot || target !== host.current()?.target
                        || host.revision !== operationRevision || host.disposed) {
                        throw new ProjectConflict();
                    }
                    signal.throwIfAborted();
                });
                log.finish(result.output);
                if (signal.aborted || result.cancelled) {
                    attempt.status = { kind: 'cancelled', action: 'build' };
                    host.setBuildStatus(attempt.status);
                    return false;
                }
                if (result.timedOut) log.line(host.t('singleCompileTimeout', basename(sourcePath)));
                if (result.outputTruncated) log.line(host.t('buildLogTruncated'));
                report = parseBuildLog(dirname(selected.project.path), result.output);
                host.publishReport(report, result.output);
                attempt.exit = result.code === null ? result.signal ?? undefined : String(result.code);
                const failed = result.timedOut || result.outputTruncated || result.code !== 0 || !!report.errors;
                attempt.status = { kind: failed ? 'failed' : report.warnings ? 'warnings' : 'success', action: 'build' };
                host.setBuildStatus(attempt.status);
                log.line(host.t('exitCode', String(result.code ?? result.signal ?? '-')));
                return !failed;
            } catch (error) {
                if (signal.aborted) {
                    attempt.status = { kind: 'cancelled', action: 'build' };
                    host.setBuildStatus(attempt.status);
                    return false;
                }
                attempt.status = { kind: 'failed', action: 'build' };
                host.setBuildStatus(attempt.status);
                throw error;
            } finally {
                attempt.elapsed = performance.now() - clock;
                log.line(host.statusText(attempt.status));
                revealBuildOutput(host.output, task, attempt.status.kind);
                host.recordBuildHistory?.(attempt, report);
                host.update();
            }
        });
    }
}
