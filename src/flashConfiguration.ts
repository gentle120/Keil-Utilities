import { basename } from 'path';
import * as vscode from 'vscode';
import type { FlashProbe, FlashProfile } from './flashProbes';
import type { KeilTarget } from './KeilProjectDocument';
import {
    NativeFlashError, isNativeProbeSerial, isOpenOcdBuiltinConfigFile, isOpenOcdConfigFile, nativeFlashConfigurationIssue, openOcdConfigFiles, openOcdTargetCompatible,
    resolveNativeFlashExecutable, suggestOpenOcdTargetConfig
} from './nativeFlash';
import type { TextKey } from './strings';

type Text = (key: TextKey, value?: string) => string;

const openOcdAdapters = [
    { label: 'CMSIS-DAP', adapter: 'cmsis-dap' },
    { label: 'ST-Link', adapter: 'stlink' },
    { label: 'J-Link', adapter: 'jlink' }
] as const;

function adapterLabel(profile: FlashProfile): string {
    if (profile.backend === 'jlink') return 'J-Link';
    if (profile.interfaceConfig) return basename(profile.interfaceConfig);
    return openOcdAdapters.find(item => item.adapter === profile.adapter)?.label ?? 'CMSIS-DAP';
}

export function nativeFlashReason(profile: FlashProfile, t: Text): string | undefined {
    const issue = nativeFlashConfigurationIssue(profile);
    if (!issue) return;
    const labels: Record<string, TextKey> = {
        backend: 'flashBackend', probe: 'flashSerial', target: 'flashMcu', transport: 'flashTransport',
        speed: 'flashSpeed', adapter: 'flashAdapter', interfaceConfig: 'flashInterfaceConfig',
        targetConfig: 'flashTargetConfig', configFiles: 'flashTargetConfig'
    };
    return t('flashNativeConfiguration', t(labels[issue] ?? 'configureFlash'));
}

export async function nativeFlashToolReason(profile: FlashProfile, t: Text, configuredPath?: string,
    environment: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
    if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return;
    const setting = profile.backend === 'openocd' ? 'openocdPath' : 'jlinkPath';
    const path = configuredPath ?? vscode.workspace.getConfiguration('keilUtility').get<string>(setting, '');
    try {
        await resolveNativeFlashExecutable(profile.backend, path, environment);
        return;
    } catch (error) {
        if (error instanceof NativeFlashError && error.issue === 'executable') return t('flashNativeToolPath');
        throw error;
    }
}

export function flashConnectionDetails(profile: FlashProfile, t: Text): { label: string; value: string }[] {
    if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return [];
    return [
        { label: t('flashAdapter'), value: adapterLabel(profile) },
        { label: t('flashSerial'), value: profile.probe ?? t('flashProbeAuto') },
        { label: t('flashTransport'), value: (profile.transport ?? 'swd').toUpperCase() },
        { label: t('flashSpeed'), value: String(profile.speed ?? (profile.backend === 'jlink' ? 4000 : 1000)) },
        ...(profile.backend === 'jlink' ? [{ label: t('flashMcu'), value: profile.target ?? '' }]
            : [{ label: t('flashTargetConfig'), value: openOcdConfigFiles(profile).join('\n') }])
    ];
}

async function browseConfiguration(directory: string, title: string, t: Text) {
    const [file] = await vscode.window.showOpenDialog({
        title, defaultUri: vscode.Uri.file(directory), canSelectFiles: true, canSelectMany: false,
        filters: { [t('cfgFiles')]: ['cfg'] }
    }) ?? [];
    return file?.scheme === 'file' ? file.fsPath : undefined;
}

const openOcdTargetPresets = ['stm32f1x', 'stm32f4x', 'stm32f7x', 'stm32h7x', 'stm32g0x', 'stm32g4x',
    'stm32l0', 'stm32l1', 'stm32l4x', 'stm32u5x', 'nrf52', 'rp2040', 'at91samdXX'].map(name => `target/${name}.cfg`);

async function selectOpenOcdTarget(profile: FlashProfile, target: KeilTarget, directory: string, t: Text) {
    const suggestion = suggestOpenOcdTargetConfig(target.device, profile);
    const installed = (path: string) => ({
        label: path, description: t('flashInstalledConfig'), path, mode: 'select', source: 'installation' as const
    });
    const saved = isOpenOcdConfigFile(profile.targetConfig)
        ? { ...installed(profile.targetConfig), source: profile.targetConfigSource,
            description: t(profile.targetConfigSource === 'installation' ? 'flashInstalledConfig' : 'flashSavedConfig') }
        : undefined;
    const installedPath = saved?.source === 'installation' ? saved.path : undefined;
    const suggested = suggestion && suggestion !== installedPath ? installed(suggestion) : undefined;
    const config = await vscode.window.showQuickPick([
        ...(!profile.targetConfig && profile.configFiles?.length
            ? [{ label: profile.configFiles.join(', '), path: '', mode: 'keep', source: undefined }] : []),
        ...(saved ? [saved] : []),
        ...(suggested ? [suggested] : []),
        { label: t('flashCustomConfig'), path: '', mode: 'browse', source: undefined },
        { label: t('flashBuiltinConfig'), path: '', mode: 'input', source: 'installation' as const },
        ...openOcdTargetPresets.filter(path => path !== installedPath && path !== suggestion).map(installed)
    ], { title: t('flashTargetConfig'), placeHolder: target.device, ignoreFocusOut: true });
    if (!config) return;
    if (config.mode === 'keep') return profile;
    const path = config.mode === 'browse' ? await browseConfiguration(directory, t('flashTargetConfig'), t)
        : config.mode === 'input' ? await vscode.window.showInputBox({
            title: t('flashTargetConfig'),
            value: isOpenOcdBuiltinConfigFile(profile.targetConfig) ? profile.targetConfig : suggestion ?? '',
            ignoreFocusOut: true,
            validateInput: value => isOpenOcdBuiltinConfigFile(value.trim()) ? undefined : t('flashInvalidConfig')
        }) : config.path;
    const trimmed = path?.trim();
    if (trimmed) {
        if (!isOpenOcdConfigFile(trimmed) || !openOcdTargetCompatible(trimmed, profile)) {
            void vscode.window.showWarningMessage(t('flashInvalidConfig'));
            return;
        }
        const next = { ...profile, targetConfig: trimmed };
        if (config.source) next.targetConfigSource = config.source;
        else delete next.targetConfigSource;
        return next;
    }
}

async function selectOpenOcdAdapter(profile: FlashProfile, directory: string, t: Text) {
    const current = profile.adapter ?? 'cmsis-dap';
    const adapters = [...openOcdAdapters].sort((a, b) => Number(b.adapter === current) - Number(a.adapter === current));
    const compatible = (options: Pick<FlashProfile, 'adapter' | 'interfaceConfig'>) =>
        [profile.targetConfig, ...profile.configFiles ?? []].every(file => !file || openOcdTargetCompatible(file, options));
    const adapter = await vscode.window.showQuickPick([
        ...(isOpenOcdConfigFile(profile.interfaceConfig) && adapters[0].adapter === current
            && compatible({ adapter: current, interfaceConfig: profile.interfaceConfig })
            ? [{ label: basename(profile.interfaceConfig), description: profile.interfaceConfig, adapter: current,
                interfaceConfig: profile.interfaceConfig }] : []),
        ...adapters.filter(compatible).map(item => ({ ...item, interfaceConfig: undefined })),
        { label: t('flashCustomConfig'), adapter: undefined, interfaceConfig: undefined }
    ], { title: t('flashAdapter'), ignoreFocusOut: true });
    if (!adapter) return;
    if (adapter.adapter) return { adapter: adapter.adapter, interfaceConfig: adapter.interfaceConfig };
    const family = await vscode.window.showQuickPick(adapters, { title: t('flashAdapter'), ignoreFocusOut: true });
    if (!family) return;
    const path = await browseConfiguration(directory, t('flashInterfaceConfig'), t);
    if (path) {
        if (!isOpenOcdConfigFile(path) || !compatible({ adapter: family.adapter, interfaceConfig: path })) {
            void vscode.window.showWarningMessage(t('flashInvalidConfig'));
            return;
        }
        return { adapter: family.adapter, interfaceConfig: path };
    }
}

export async function selectNativeFlashProfile(profile: FlashProfile, target: KeilTarget, directory: string,
    t: Text, probes: readonly FlashProbe[] = []): Promise<FlashProfile | undefined> {
    if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return;
    let next: FlashProfile;
    if (profile.backend === 'openocd') {
        const configured = await selectOpenOcdTarget(profile, target, directory, t);
        if (!configured) return;
        next = { ...configured };
    } else {
        const validDevice = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(value);
        const device = await vscode.window.showInputBox({
            title: t('probeDevice'), value: profile.target ?? target.device ?? '', ignoreFocusOut: true,
            validateInput: value => validDevice(value.trim()) ? undefined : t('flashInvalidDevice')
        });
        if (!device) return;
        next = { ...profile, target: device.trim() };
    }
    if (!nativeFlashConfigurationIssue(next)) {
        const connection = await vscode.window.showQuickPick([
            { label: t('flashKeepConnection'), edit: false, detail: `${adapterLabel(next)}, ${next.probe ?? t('flashProbeAuto')}, `
                + `${(next.transport ?? 'swd').toUpperCase()}, `
                + `${next.speed ?? (next.backend === 'jlink' ? 4000 : 1000)} kHz` },
            { label: t('flashEditConnection'), edit: true }
        ], { title: t('flashProbeTitle'), ignoreFocusOut: true });
        if (!connection) return;
        if (!connection.edit) return next;
    }
    if (next.backend === 'openocd') {
        const adapter = await selectOpenOcdAdapter(next, directory, t);
        if (!adapter) return;
        next.adapter = adapter.adapter;
        if (adapter.interfaceConfig) next.interfaceConfig = adapter.interfaceConfig;
        else delete next.interfaceConfig;
    }
    const adapter = next.backend === 'jlink' ? 'jlink' : next.adapter;
    // OpenOCD can select the only connected ST-Link; clones often expose no stable serial.
    const automatic = next.backend === 'openocd' && next.adapter === 'stlink';
    const serials = new Map(probes.filter(probe => isNativeProbeSerial(probe.id, adapter))
        .map(probe => [probe.id, { label: probe.name, description: probe.id, serial: probe.id }]));
    const saved = isNativeProbeSerial(next.probe, adapter) ? next.probe : undefined;
    const choice = await vscode.window.showQuickPick([
        ...(automatic ? [{ label: t('flashProbeAuto'), description: t('flashProbeAutoDetail'),
            serial: undefined, automatic: true }] : []),
        ...(saved ? [serials.get(saved) ?? { label: saved, serial: saved }] : []),
        { label: t('flashEnterSerial'), description: next.probe, serial: undefined },
        ...[...serials.values()].filter(probe => probe.serial !== saved)
    ], { title: t('flashSerial'), ignoreFocusOut: true });
    if (!choice) return;
    if ('automatic' in choice && choice.automatic) {
        delete next.probe;
    } else {
        const serial = choice.serial ?? await vscode.window.showInputBox({
            title: t('flashSerial'), value: next.probe ?? '', ignoreFocusOut: true,
            validateInput: value => (!value.trim() && automatic) || isNativeProbeSerial(value.trim(), adapter)
                ? undefined : t('flashInvalidSerial')
        });
        if (serial === undefined) return;
        if (serial.trim()) next.probe = serial.trim();
        else delete next.probe;
    }
    const transports = [
        { label: 'SWD', value: 'swd' as const }, { label: 'JTAG', value: 'jtag' as const }
    ];
    if (next.transport === 'jtag') transports.reverse();
    const transport = await vscode.window.showQuickPick(transports, { title: t('flashTransport'), ignoreFocusOut: true });
    if (!transport) return;
    next.transport = transport.value;
    const speed = await vscode.window.showInputBox({
        title: t('flashSpeed'), value: String(next.speed ?? (next.backend === 'jlink' ? 4000 : 1000)), ignoreFocusOut: true,
        validateInput: value => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100000
            ? undefined : t('flashInvalidSpeed')
    });
    if (speed === undefined) return;
    next.speed = Number(speed);
    const issue = nativeFlashReason(next, t);
    if (issue) throw new Error(issue);
    return next;
}
