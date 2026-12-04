export interface OperationHandle {
    readonly key: string;
    readonly action: string;
    readonly controller: AbortController;
}

export interface OperationRunOptions {
    parent?: AbortSignal;
    parents?: readonly AbortSignal[];
    onStart?: (handle: OperationHandle) => void;
}

export class OperationBusyError extends Error {
    constructor(readonly key: string, readonly action: string) {
        super(`Another operation is already running for ${key}.`);
        this.name = 'OperationBusyError';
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
        const existing = this.active.get(key);
        if (existing) throw new OperationBusyError(key, existing.action);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        const parents = [...(options.parents ?? []), ...(options.parent ? [options.parent] : [])]
            .filter((signal): signal is AbortSignal => !!signal);
        for (const signal of parents) {
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted) cancel();
        }
        const handle: OperationHandle = { key, action, controller };
        const promise = Promise.resolve().then(() => execute(controller.signal));
        this.active.set(key, { ...handle, promise });
        options.onStart?.(handle);
        try {
            return await promise;
        } finally {
            for (const signal of parents) signal.removeEventListener('abort', cancel);
            if (this.active.get(key)?.promise === promise) this.active.delete(key);
        }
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
