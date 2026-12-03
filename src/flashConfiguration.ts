import { basename } from 'path';
import * as vscode from 'vscode';
import type { FlashProbe, FlashProfile } from './flashProbes';
import type { KeilTarget } from './KeilProjectDocument';
import { NativeFlashError, nativeFlashConfigurationIssue, openOcdConfigFiles, resolveNativeFlashExecutable } from './nativeFlash';
import type { TextKey } from './strings';

type Text = (key: TextKey, value?: string) => string;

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
        { label: t('flashAdapter'), value: profile.backend === 'jlink' ? 'J-Link' : profile.interfaceConfig
            ? basename(profile.interfaceConfig) : ({ 'cmsis-dap': 'CMSIS-DAP', stlink: 'ST-Link', jlink: 'J-Link' }[profile.adapter ?? 'cmsis-dap']) },
        { label: t('flashSerial'), value: profile.probe ?? '' },
        { label: t('flashTransport'), value: (profile.transport ?? 'swd').toUpperCase() },
        { label: t('flashSpeed'), value: String(profile.speed ?? 4000) },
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

export async function selectNativeFlashProfile(profile: FlashProfile, target: KeilTarget, directory: string,
    t: Text, probes: readonly FlashProbe[] = []): Promise<FlashProfile | undefined> {
    if (profile.backend !== 'openocd' && profile.backend !== 'jlink') return;
    const next: FlashProfile = { ...profile };
    if (next.backend === 'openocd') {
        const adapter = await vscode.window.showQuickPick([
            { label: 'CMSIS-DAP', adapter: 'cmsis-dap' as const },
            { label: 'ST-Link', adapter: 'stlink' as const },
            { label: 'J-Link', adapter: 'jlink' as const },
            { label: t('flashCustomConfig'), adapter: undefined }
        ], { title: t('flashAdapter'), ignoreFocusOut: true });
        if (!adapter) return;
        if (adapter.adapter) {
            next.adapter = adapter.adapter;
            delete next.interfaceConfig;
        } else {
            const family = await vscode.window.showQuickPick([
                { label: 'CMSIS-DAP', adapter: 'cmsis-dap' as const },
                { label: 'ST-Link', adapter: 'stlink' as const },
                { label: 'J-Link', adapter: 'jlink' as const }
            ], { title: t('flashAdapter'), ignoreFocusOut: true });
            if (!family) return;
            const path = await browseConfiguration(directory, t('flashInterfaceConfig'), t);
            if (!path) return;
            next.adapter = family.adapter;
            next.interfaceConfig = path;
        }
        const candidates = [
            ...(profile.targetConfig ? [{ label: profile.targetConfig, path: profile.targetConfig, action: '' }] : []),
            { label: t('flashCustomConfig'), path: '', action: 'browse' },
            { label: t('flashBuiltinConfig'), path: '', action: 'input' },
            ...['stm32f1x', 'stm32f4x', 'stm32f7x', 'stm32h7x', 'stm32g0x', 'stm32g4x',
                'stm32l0', 'stm32l1', 'stm32l4x', 'stm32u5x', 'nrf52', 'rp2040', 'at91samd']
                .map(name => ({ label: `target/${name}.cfg`, path: `target/${name}.cfg`, action: '' }))
        ];
        const config = await vscode.window.showQuickPick(candidates, {
            title: t('flashTargetConfig'), placeHolder: target.device, ignoreFocusOut: true
        });
        if (!config) return;
        const path = config.action === 'browse' ? await browseConfiguration(directory, t('flashTargetConfig'), t)
            : config.action === 'input' ? await vscode.window.showInputBox({
                title: t('flashTargetConfig'), value: next.targetConfig ?? '', ignoreFocusOut: true,
                validateInput: value => nativeFlashConfigurationIssue({ ...next, probe: '123', targetConfig: value.trim() }) === 'targetConfig'
                    ? t('flashInvalidConfig') : undefined
            }) : config.path;
        if (!path) return;
        next.targetConfig = path.trim();
    } else {
        const device = await vscode.window.showInputBox({
            title: t('probeDevice'), value: next.target ?? target.device ?? '', ignoreFocusOut: true,
            validateInput: value => nativeFlashConfigurationIssue({ ...next, probe: '123', target: value.trim() }) === 'target'
                ? t('flashInvalidDevice') : undefined
        });
        if (!device) return;
        next.target = device.trim();
    }
    const serials = [...new Map(probes.filter(probe => next.backend !== 'jlink' || /^\d+$/.test(probe.id))
        .map(probe => [probe.id, { label: probe.name, description: probe.id, serial: probe.id }])).values()];
    const choice = await vscode.window.showQuickPick([
        { label: t('flashEnterSerial'), description: next.probe, serial: undefined },
        ...serials
    ], { title: t('flashSerial'), ignoreFocusOut: true });
    if (!choice) return;
    const serial = choice.serial ?? await vscode.window.showInputBox({
        title: t('flashSerial'), value: next.probe ?? '', ignoreFocusOut: true,
        validateInput: value => nativeFlashConfigurationIssue({ ...next, probe: value.trim() }) === 'probe'
            ? t('flashInvalidSerial') : undefined
    });
    if (!serial) return;
    next.probe = serial.trim();
    const transport = await vscode.window.showQuickPick([
        { label: 'SWD', value: 'swd' as const }, { label: 'JTAG', value: 'jtag' as const }
    ], { title: t('flashTransport'), placeHolder: (next.transport ?? 'swd').toUpperCase(), ignoreFocusOut: true });
    if (!transport) return;
    next.transport = transport.value;
    const speed = await vscode.window.showInputBox({
        title: t('flashSpeed'), value: String(next.speed ?? 4000), ignoreFocusOut: true,
        validateInput: value => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100000
            ? undefined : t('flashInvalidSpeed')
    });
    if (speed === undefined) return;
    next.speed = Number(speed);
    const issue = nativeFlashReason(next, t);
    if (issue) throw new Error(issue);
    return next;
}
