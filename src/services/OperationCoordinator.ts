export interface OperationHandle {
    readonly key: string;
    readonly action: string;
    readonly controller: AbortController;
}

export interface OperationRunOptions {
    parent?: AbortSignal;
    parents?: readonly AbortSignal[];
    onStart?: (handle: OperationHandle) => void;
    /** Wait for the key to become free instead of failing with OperationBusyError. */
    queue?: boolean;
    onQueued?: () => void;
}

export type NestedOperationOptions = Pick<OperationRunOptions, 'parent' | 'parents'>;

export class OperationBusyError extends Error {
    constructor(readonly key: string, readonly action: string) {
        super(`Another operation is already running for ${key}.`);
        this.name = 'OperationBusyError';
    }
}

export class OperationCancelledError extends Error {
    constructor(readonly key: string) {
        super(`Operation for ${key} was cancelled while waiting.`);
        this.name = 'OperationCancelledError';
    }
}

interface ActiveOperation extends OperationHandle {
    promise: Promise<unknown>;
}

/** Serializes operations per project/target while allowing independent targets to run. */
export class OperationCoordinator {
    private readonly active = new Map<string, ActiveOperation>();

    async run<T>(key: string, action: string, execute: (signal: AbortSignal) => Promise<T>,
        options: OperationRunOptions = {}): Promise<T> {
        const parents = [...(options.parents ?? []), ...(options.parent ? [options.parent] : [])]
            .filter((signal): signal is AbortSignal => !!signal);
        for (;;) {
            if (parents.some(signal => signal.aborted)) throw new OperationCancelledError(key);
            const existing = this.active.get(key);
            if (existing) {
                if (!options.queue) throw new OperationBusyError(key, existing.action);
                options.onQueued?.();
                await this.waitForSlot(key, existing.promise, parents);
                continue;
            }
            const controller = new AbortController();
            const cancel = () => controller.abort();
            for (const signal of parents) {
                signal.addEventListener('abort', cancel, { once: true });
                if (signal.aborted) cancel();
            }
            const handle: OperationHandle = { key, action, controller };
            let startFailure: { error: unknown } | undefined;
            const promise = Promise.resolve().then(() => {
                if (startFailure) throw startFailure.error;
                return execute(controller.signal);
            });
            this.active.set(key, { ...handle, promise });
            try {
                try {
                    options.onStart?.(handle);
                } catch (error) {
                    startFailure = { error };
                    controller.abort();
                }
                return await promise;
            } finally {
                for (const signal of parents) signal.removeEventListener('abort', cancel);
                if (this.active.get(key)?.promise === promise) this.active.delete(key);
            }
        }
    }

    /**
     * Runs work owned by an already active operation without releasing its key.
     * The nested work is cancelled by either the parent operation or its own
     * task signal, while the parent remains visible as the active operation.
     */
    async runNested<T>(key: string, action: string, parent: OperationHandle,
        execute: (signal: AbortSignal) => Promise<T>, options: NestedOperationOptions = {}): Promise<T> {
        const active = this.active.get(key);
        if (!active || active.controller.signal !== parent.controller.signal) {
            throw new OperationBusyError(key, active?.action ?? (parent.action || action));
        }
        const parents = [...(options.parents ?? []), ...(options.parent ? [options.parent] : []), parent.controller.signal];
        if (parents.some(signal => signal.aborted)) throw new OperationCancelledError(key);

        const controller = new AbortController();
        const cancel = () => controller.abort();
        for (const signal of parents) signal.addEventListener('abort', cancel, { once: true });
        try {
            if (parents.some(signal => signal.aborted)) throw new OperationCancelledError(key);
            return await execute(controller.signal);
        } finally {
            for (const signal of parents) signal.removeEventListener('abort', cancel);
        }
    }

    /** Resolves when the key is free again, or rejects early if a parent aborts. */
    private waitForSlot(key: string, active: Promise<unknown>, parents: readonly AbortSignal[]): Promise<void> {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (error?: Error) => {
                if (settled) return;
                settled = true;
                for (const signal of parents) signal.removeEventListener('abort', abort);
                if (error) reject(error);
                else resolve();
            };
            const abort = () => finish(new OperationCancelledError(key));
            for (const signal of parents) signal.addEventListener('abort', abort, { once: true });
            void active.then(() => finish(), () => finish());
        });
    }

    cancel(key?: string): void {
        if (key !== undefined) {
            this.active.get(key)?.controller.abort();
            return;
        }
        for (const operation of this.active.values()) operation.controller.abort();
    }

    isBusy(key?: string): boolean {
        return key === undefined ? this.active.size > 0 : this.active.has(key);
    }

    get(key: string): OperationHandle | undefined {
        const operation = this.active.get(key);
        return operation && { key: operation.key, action: operation.action, controller: operation.controller };
    }

    snapshot(): readonly OperationHandle[] {
        return [...this.active.values()].map(({ key, action, controller }) => ({ key, action, controller }));
    }
}
