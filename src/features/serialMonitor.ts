export const DEFAULT_SERIAL_COMMAND = 'python -m serial.tools.miniterm {port} {baud}';

export interface SerialMonitorSettings {
    port: string;
    baud: number;
    command: string;
}

export class SerialMonitorError extends Error {
    constructor(readonly key: 'serialPortInvalid' | 'serialBaudInvalid' | 'serialCommandInvalid') {
        super(key);
    }
}

export function serialMonitorCommand(settings: SerialMonitorSettings): string {
    const port = settings.port.trim();
    if (!/^[A-Za-z0-9._:\\/-]+$/.test(port)) throw new SerialMonitorError('serialPortInvalid');
    const baud = Math.trunc(Number(settings.baud));
    if (!Number.isInteger(baud) || baud < 300 || baud > 4_000_000) throw new SerialMonitorError('serialBaudInvalid');
    const template = (settings.command.trim() || DEFAULT_SERIAL_COMMAND);
    if (!template.includes('{port}') || !template.includes('{baud}')) throw new SerialMonitorError('serialCommandInvalid');
    return template.split('{port}').join(port).split('{baud}').join(String(baud));
}