/**
 * Unified host bridge for the editor-area webviews.
 *
 * Pattern borrowed from EIDE (github0null/eide, MIT)
 * src/html/callgraph_view/src/host-bridge.ts: an explicit ready handshake, an
 * initialization timeout and codified errors, replacing the ad-hoc ready
 * handling each panel used to roll on its own. Message routing itself stays in
 * each panel app; this helper only owns the handshake lifecycle.
 */

export const BRIDGE_ERRORS = {
    INVALID_INIT: 'INVALID_INIT',
    INIT_TIMEOUT: 'INIT_TIMEOUT',
    NO_DATA: 'NO_DATA'
} as const;

export type BridgeErrorCode = keyof typeof BRIDGE_ERRORS;

export class HostBridgeError extends Error {
    constructor(readonly code: BridgeErrorCode, message: string) {
        super(message);
        this.name = 'HostBridgeError';
    }
}

export interface ReadyHandshakeOptions {
    /** Posts a message to the host (usually the shared `post`). */
    post: (message: unknown) => void;
    /** Ready message; defaults to the Keil `{type:'ready'}` convention. */
    readyMessage?: unknown;
    /** Init budget before onTimeout fires; EIDE uses 2000 ms. */
    timeoutMs?: number;
    /** Called once if no data arrives within the budget. */
    onTimeout?: (error: HostBridgeError) => void;
}

export interface ReadyHandshake {
    /** Cancel the timeout — call when the first data message arrives. */
    cancel(): void;
}

/**
 * Post `ready` and arm an initialization timeout. The host answers with data;
 * the app calls `cancel()` on first data. If the budget elapses first,
 * `onTimeout` receives a codified `INIT_TIMEOUT` error.
 */
export function readyHandshake(options: ReadyHandshakeOptions): ReadyHandshake {
    options.post(options.readyMessage ?? { type: 'ready' });
    const timer = setTimeout(() => {
        options.onTimeout?.(new HostBridgeError('INIT_TIMEOUT', 'Webview initialization timed out waiting for host data.'));
    }, options.timeoutMs ?? 2000);
    return { cancel: () => clearTimeout(timer) };
}
