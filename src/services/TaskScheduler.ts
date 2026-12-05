/**
 * Dependency-aware build scheduler.
 *
 * Tasks declare the resources they touch through `keys` (for example
 * `project:<path>`, `target:<path>\0<name>` or `output:<path>`). Tasks that
 * name a common key are never in flight at the same time and run in input
 * order; tasks with disjoint keys may overlap, up to `maxParallel`.
 */

export type ScheduledTaskStatus = 'success' | 'failed' | 'cancelled' | 'skipped';

export interface ScheduledTask<T> {
    /** Stable identity reported in the per-task result. */
    readonly id: string;
    /** Resource keys; sharing any key serializes tasks in input order. */
    readonly keys: readonly string[];
    /** Executes the task. The signal aborts when the schedule is cancelled. */
    run(signal: AbortSignal): Promise<T>;
}

export interface ScheduledResult<T> {
    readonly id: string;
    readonly status: ScheduledTaskStatus;
    /** Present when the task resolved successfully. */
    readonly value?: T;
    /** Present when the task threw or rejected (also kept for cancellation). */
    readonly error?: unknown;
}

export interface ScheduleOptions {
    /** Cancels queued tasks and asks in-flight tasks to stop. */
    readonly signal?: AbortSignal;
    /** Keep scheduling after a failure instead of skipping tasks that touch failed keys. */
    readonly continueOnError?: boolean;
}

export interface TaskSchedulerOptions {
    /** Maximum number of tasks in flight at once. Defaults to 1. */
    readonly maxParallel?: number;
}

interface PendingEntry<T> {
    readonly task: ScheduledTask<T>;
    readonly index: number;
}

interface RunningEntry {
    readonly controller: AbortController;
    readonly promise: Promise<void>;
}

export class TaskScheduler {
    readonly maxParallel: number;

    constructor(options: TaskSchedulerOptions = {}) {
        const maxParallel = options.maxParallel ?? 1;
        if (!Number.isSafeInteger(maxParallel) || maxParallel < 1) {
            throw new RangeError(`maxParallel must be a positive integer (received ${maxParallel}).`);
        }
        this.maxParallel = maxParallel;
    }

    async schedule<T>(tasks: readonly ScheduledTask<T>[],
        options: ScheduleOptions = {}): Promise<ScheduledResult<T>[]> {
        if (!tasks.length) return [];

        const results: (ScheduledResult<T> | undefined)[] = new Array(tasks.length);
        let pending: PendingEntry<T>[] = tasks.map((task, index) => ({ task, index }));
        const running = new Map<number, RunningEntry>();
        // Keys of tasks that failed. Later tasks touching one of them are the
        // "dependent" tasks that `continueOnError: false` skips. Keys of merely
        // skipped tasks are not added: a task only depends on a task that
        // actually failed, not on one that never ran.
        const blockedKeys = new Set<string>();
        const external = options.signal;
        const continueOnError = options.continueOnError === true;

        let abortRequested = external?.aborted === true;
        let notify: (() => void) | undefined;

        const wake = () => {
            const resolve = notify;
            notify = undefined;
            resolve?.();
        };

        const record = (index: number, result: ScheduledResult<T>) => {
            results[index] = result;
        };

        const start = (entry: PendingEntry<T>) => {
            const controller = new AbortController();
            const promise = Promise.resolve()
                .then(() => entry.task.run(controller.signal))
                .then(value => {
                    record(entry.index, { id: entry.task.id, status: 'success', value });
                }, error => {
                    if (abortRequested) {
                        // Cancellation wins over the failure a stopped task may
                        // report; the error is kept for diagnostics only.
                        record(entry.index, { id: entry.task.id, status: 'cancelled', error });
                        return;
                    }
                    record(entry.index, { id: entry.task.id, status: 'failed', error });
                    if (!continueOnError) {
                        for (const key of entry.task.keys) blockedKeys.add(key);
                    }
                })
                .finally(() => {
                    running.delete(entry.index);
                    wake();
                });
            running.set(entry.index, { controller, promise });
        };

        const onAbort = () => {
            abortRequested = true;
            for (const active of running.values()) active.controller.abort();
            wake();
        };

        if (external) {
            if (external.aborted) {
                abortRequested = true;
            } else {
                external.addEventListener('abort', onAbort, { once: true });
            }
        }

        try {
            while (pending.length > 0 || running.size > 0) {
                if (abortRequested && pending.length > 0) {
                    for (const entry of pending) {
                        record(entry.index, { id: entry.task.id, status: 'cancelled' });
                    }
                    pending = [];
                }

                if (!continueOnError && blockedKeys.size > 0 && pending.length > 0) {
                    const waiting: PendingEntry<T>[] = [];
                    for (const entry of pending) {
                        if (entry.task.keys.some(key => blockedKeys.has(key))) {
                            record(entry.index, { id: entry.task.id, status: 'skipped' });
                        } else {
                            waiting.push(entry);
                        }
                    }
                    pending = waiting;
                }

                if (!abortRequested && pending.length > 0 && running.size < this.maxParallel) {
                    // A pending task may start only when no earlier unfinished
                    // task (running or waiting) holds one of its keys. Keys of
                    // blocked entries are claimed too, because every later task
                    // sharing them must run after that blocked entry as well.
                    const claimed = new Set<string>();
                    for (const index of running.keys()) {
                        for (const key of tasks[index].keys) claimed.add(key);
                    }
                    const waiting: PendingEntry<T>[] = [];
                    for (const entry of pending) {
                        const overlaps = entry.task.keys.some(key => claimed.has(key));
                        for (const key of entry.task.keys) claimed.add(key);
                        if (!overlaps && running.size < this.maxParallel) {
                            start(entry);
                        } else {
                            waiting.push(entry);
                        }
                    }
                    pending = waiting;
                }

                if (running.size === 0) {
                    // With maxParallel >= 1 the head of a non-empty pending list
                    // is always startable, so this only guards a future
                    // regression from turning into a hang.
                    for (const entry of pending) {
                        record(entry.index, { id: entry.task.id, status: 'cancelled' });
                    }
                    break;
                }

                await new Promise<void>(resolve => { notify = resolve; });
            }
        } finally {
            external?.removeEventListener('abort', onAbort);
        }

        return tasks.map((task, index): ScheduledResult<T> =>
            results[index] ?? { id: task.id, status: 'cancelled' });
    }
}
