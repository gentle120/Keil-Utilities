import type { CapturedReportMemory } from '../buildReportData';
import type { Uv4Action } from '../uv4';

export type Action = Uv4Action | 'debug' | 'attach' | 'debugQuick';

export type Status = {
    kind: 'ready' | 'preparing' | 'confirming' | 'running' | 'cancelling'
        | 'success' | 'warnings' | 'failed' | 'cancelled' | 'started';
    action?: Action;
};

export interface BuildAttempt {
    projectPath: string;
    target: string;
    action: 'build' | 'rebuild';
    scope: 'target' | 'file';
    confirmed?: boolean;
    unchanged?: boolean;
    started: number;
    status: Status;
    elapsed?: number;
    executable?: string;
    exit?: string;
    capturedMemory?: CapturedReportMemory;
}
