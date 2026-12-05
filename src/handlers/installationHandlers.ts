import type { HandlerTable } from './types';

export interface InstallationHandlerHost {
    configure(fromView: boolean, revision: number | undefined): Promise<void>;
    detect(): Promise<void>;
    openSettings(): Promise<void>;
}

/* Installation and extension-settings actions extracted from receive(). The host keeps the
 * revision check and the Windows/Keil-missing errors so the router stays a pure dispatcher. */
export function createInstallationHandlers(host: InstallationHandlerHost): HandlerTable {
    return {
        configureInstallation: async (message, fromView) => {
            await host.configure(fromView, message.revision);
            return true;
        },
        detectInstallation: async () => {
            await host.detect();
            return true;
        },
        settings: async () => {
            await host.openSettings();
            return true;
        },
    };
}