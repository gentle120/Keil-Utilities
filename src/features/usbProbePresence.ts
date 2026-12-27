import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

export interface UsbProbePresence {
    adapter: 'cmsis-dap' | 'stlink' | 'jlink';
    name: string;
    /** USB descriptor identity when available; a tool may still represent it differently. */
    serial?: string;
}

interface PnpDevice {
    instanceId: string;
    parent?: string | null;
    name?: string | null;
    description?: string | null;
    capabilities?: number | null;
}

// Only read Windows' existing Plug and Play records; no USB interface is opened.
const queryPresentDevices = String.raw`
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Import-Module (Join-Path $PSHOME 'Modules\PnpDevice\PnpDevice.psd1')
$devices = @(PnpDevice\Get-PnpDevice -PresentOnly -InstanceId 'USB\VID_*','HID\VID_*' -ErrorAction SilentlyContinue)
# Query optional properties only for plausible probes. Keep every interface
# for a matching VID/PID so generic composite parents are still represented.
$probeProducts = @{}
foreach ($item in $devices) {
    if ($item.InstanceId -match '^(?:USB|HID)\\(VID_[0-9A-F]{4}&PID_[0-9A-F]{4})') {
        $product = $Matches[1]
        if ($product -match '^VID_(0483|1366|0D28|2E8A)&' -or
            $item.FriendlyName -match 'CMSIS[- ]?DAP|DAPLink|Picoprobe|Raspberry Pi Debug Probe|ST[- ]?Link|J[- ]?Link') {
            $probeProducts[$product] = $true
        }
    }
}
$probeDevices = @($devices | Where-Object {
    $_.InstanceId -match '^(?:USB|HID)\\(VID_[0-9A-F]{4}&PID_[0-9A-F]{4})' -and $probeProducts.ContainsKey($Matches[1])
})
$properties = @{}
if ($probeDevices.Count -gt 0) {
    $keys = @('DEVPKEY_Device_Parent', 'DEVPKEY_Device_BusReportedDeviceDesc', 'DEVPKEY_Device_Capabilities')
    PnpDevice\Get-PnpDeviceProperty -InstanceId @($probeDevices.InstanceId) -KeyName $keys -ErrorAction SilentlyContinue |
        ForEach-Object {
            $id = $_.InstanceId
            if (!$id) { $id = $_.Device }
            if ($id -and $_.KeyName) {
                if (!$properties.ContainsKey($id)) { $properties[$id] = @{} }
                $properties[$id][$_.KeyName] = $_.Data
            }
        }
}
$snapshot = @($devices | ForEach-Object {
    $details = $properties[$_.InstanceId]
    @{
        instanceId = $_.InstanceId
        name = $_.FriendlyName
        parent = $details.DEVPKEY_Device_Parent
        description = $details.DEVPKEY_Device_BusReportedDeviceDesc
        capabilities = $details.DEVPKEY_Device_Capabilities
    }
})
ConvertTo-Json -InputObject $snapshot -Compress
`;

const usbNode = /^(usb|hid)\\vid_([\da-f]{4})&pid_([\da-f]{4})(?:&[^\\]+)?\\([^\\]+)$/i;
const physicalUsb = /^usb\\vid_[\da-f]{4}&pid_[\da-f]{4}(?:&rev_[\da-f]{4})?\\([^\\]+)$/i;
const uniqueInstanceId = 0x10; // CM_DEVCAP_UNIQUEID, from Cfgmgr32.h
const stlinkProducts = new Set(['3744', '3748', '374a', '374b', '374e', '374f', '3752', '3753', '3754', '3755', '3757']);
const cmsisDapProducts = new Set(['0d28:0204', '2e8a:000c']);
const adapterNames = { 'cmsis-dap': 'CMSIS-DAP', stlink: 'ST-Link', jlink: 'J-Link' };

function adapterFromName(name: string): UsbProbePresence['adapter'] | undefined {
    if (/\b(?:cmsis[- ]?dap|daplink|picoprobe|raspberry pi debug probe)\b/i.test(name)) return 'cmsis-dap';
    if (/\bst[- ]?link\b/i.test(name)) return 'stlink';
    if (/\bj[- ]?link\b/i.test(name)) return 'jlink';
}

function adapterFromIds(vendor: string, product: string): UsbProbePresence['adapter'] | undefined {
    if (vendor === '0483' && stlinkProducts.has(product)) return 'stlink';
    if (vendor === '1366') {
        // Modern probe IDs include a bit for the SEGGER or WinUSB debug driver.
        // CDC-only and CMSIS-DAP modes do not set either bit.
        const id = Number.parseInt(product, 16);
        if (/^010[1-578]$/.test(product) || ((id & 0xf000) === 0x1000 && (id & 0x30))) return 'jlink';
    }
    if (cmsisDapProducts.has(`${vendor}:${product}`)) return 'cmsis-dap';
}

function deviceNames(device: PnpDevice): string[] {
    return [device.description, device.name].flatMap(value =>
        typeof value === 'string' && value.trim() ? [value.trim().slice(0, 160)] : []);
}

function probeSerial(device: PnpDevice, adapter: UsbProbePresence['adapter'], product: string): string | undefined {
    if (typeof device.capabilities !== 'number' || !(device.capabilities & uniqueInstanceId)) return;
    const serial = physicalUsb.exec(device.instanceId)?.[1];
    if (!serial || !/^[a-z\d._-]{1,128}$/i.test(serial)) return;
    if (adapter === 'jlink') {
        if (!/^\d+$/.test(serial) || /^010[2-4]$/.test(product)) return;
        const value = Number(serial);
        // Address 0 shares PID 0101 with real serial mode; 123456 is its placeholder.
        if (value > 0 && value <= 0xffffffff && !(product === '0101' && value === 123456)) return String(value);
    } else if (adapter === 'stlink') {
        // Older probes can present USB serials that probe tools re-encode.
        if (product !== '3744' && product !== '3748' && /^[\da-f]{24}$/i.test(serial)) return serial;
    } else {
        return serial;
    }
}

export function parseUsbProbePresence(text: string): UsbProbePresence[] {
    const rows: unknown = JSON.parse(text);
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.instanceId !== 'string' || !row.instanceId)) {
        throw new Error('Invalid Windows Plug and Play snapshot.');
    }
    const devices = new Map<string, PnpDevice>((rows as PnpDevice[]).map(row => [row.instanceId.toUpperCase(), row]));
    const physical = new Map<string, { device: PnpDevice; vendor: string; product: string; names: string[] }>();
    for (const device of devices.values()) {
        const ids = usbNode.exec(device.instanceId);
        if (!ids) continue;
        const vendor = ids[2].toLowerCase();
        const product = ids[3].toLowerCase();
        let root: PnpDevice | undefined = device;
        let remaining = 4;
        while (root && !physicalUsb.test(root.instanceId) && remaining-- > 0) {
            root = typeof root.parent === 'string' ? devices.get(root.parent.toUpperCase()) : undefined;
            const parentIds = root && usbNode.exec(root.instanceId);
            if (parentIds?.[2].toLowerCase() !== vendor || parentIds[3].toLowerCase() !== product) root = undefined;
        }
        if (!root || !physicalUsb.test(root.instanceId)) continue;
        const key = root.instanceId.toUpperCase();
        const group = physical.get(key) ?? { device: root, vendor, product, names: deviceNames(root) };
        if (root !== device) group.names.push(...deviceNames(device));
        physical.set(key, group);
    }
    const entries = [...physical.values()].flatMap(({ device, vendor, product, names }): UsbProbePresence[] => {
        // The ST-Link V3 bootloader is not a usable debug probe.
        if (vendor === '0483' && product === '374d') return [];
        const adapter = adapterFromIds(vendor, product) ?? names.map(adapterFromName).find(kind => kind !== undefined);
        if (!adapter) return [];
        const name = names.find(label => adapterFromName(label) === adapter) ?? adapterNames[adapter];
        const serial = probeSerial(device, adapter, product);
        return [{ adapter, name, ...(serial !== undefined && { serial }) }];
    });
    const identities = new Map<string, number>();
    for (const { adapter, serial } of entries) {
        if (serial) {
            const identity = `${adapter}:${serial.toUpperCase()}`;
            identities.set(identity, (identities.get(identity) ?? 0) + 1);
        }
    }
    return entries.map(({ adapter, name, serial }) =>
        serial && identities.get(`${adapter}:${serial.toUpperCase()}`) === 1 ? { adapter, name, serial } : { adapter, name });
}

export async function scanUsbProbePresence(signal?: AbortSignal): Promise<UsbProbePresence[]> {
    signal?.throwIfAborted();
    if (process.platform !== 'win32' || !process.env.SystemRoot) {
        throw new Error('Windows Plug and Play is unavailable.');
    }
    const executable = win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = Buffer.from(queryPresentDevices, 'utf16le').toString('base64');
    const output = await new Promise<string>((resolve, reject) => {
        execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
            { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024, signal },
            (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    return parseUsbProbePresence(output);
}
