import { extname, isAbsolute } from 'path';
import * as vscode from 'vscode';
import { matchingProbe, parsePyOcdProbes, programExactProbe, runPyOcd } from './flashProbes';
import type { FlashProbe, FlashProfile } from './flashProbes';
import { mergeProbeInventory, scanJLinkInventory } from './features/probeInventory';
import type { ProbeInventoryEntry } from './features/probeInventory';
import type { KeilTarget } from './KeilProjectDocument';
import type { TextKey } from './strings';
import { NativeFlashError, prepareNativeFlash as prepareNative, resolveNativeFlashExecutable } from './nativeFlash';

export { isNativeFlashImage, nativeFlashConfigurationIssue } from './nativeFlash';

type Text = (key: TextKey, value?: string) => string;

export class FlashGuidance extends Error {}

export function stringSetting(config: vscode.WorkspaceConfiguration, key: string): string {
    const raw = config.get<unknown>(key, '');
    return typeof raw === 'string' ? raw.trim() : '';
}

export function pyOcdPython(t: Text) {
    const configured = stringSetting(vscode.workspace.getConfiguration('keilUtility'), 'pyocdPython');
    if (configured && !isAbsolute(configured)) throw new FlashGuidance(t('flashPythonPath'));
    return configured || (process.platform === 'win32' ? 'python' : 'python3');
}

async function connectedProbes(executable: string, cwd: string, t: Text, signal?: AbortSignal) {
    const result = await runPyOcd(executable, ['-m', 'pyocd', 'json', '--probes', '--no-config'], cwd, signal, undefined, 15000)
        .catch(error => {
            if (signal?.aborted) throw error;
            const timedOut = error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT';
            throw new FlashGuidance(t(error.code === 'ENOENT' ? 'flashPythonMissing' : timedOut ? 'flashProbeScanFailed' : 'flashProbeScanFailed'), { cause: error });
        });
    if (/No module named pyocd\b/.test(result.stderr)) throw new FlashGuidance(t('flashPyOcdMissing'));
    try {
        if (result.code) throw new Error(result.stderr.trim() || `pyOCD exited with code ${result.code}`);
        return parsePyOcdProbes(result.stdout);
    } catch (error) {
        throw new FlashGuidance(t('flashProbeScanFailed'), { cause: error });
    }
}

export function scanFlashProbes(cwd: string, t: Text, signal?: AbortSignal) {
    return connectedProbes(pyOcdPython(t), cwd, t, signal);
}

async function jlinkProbes(cwd: string, signal?: AbortSignal): Promise<ProbeInventoryEntry[]> {
    const configured = stringSetting(vscode.workspace.getConfiguration('keilUtility'), 'jlinkPath');
    try {
        const executable = await resolveNativeFlashExecutable('jlink', configured);
        return await scanJLinkInventory(executable, cwd, signal);
    } catch (error) {
        if (signal?.aborted) throw error;
        return [];
    }
}

export async function scanProbeInventory(cwd: string, t: Text,
    options: { preserveAmbiguity?: boolean; signal?: AbortSignal } = {}): Promise<ProbeInventoryEntry[]> {
    let pyocdError: unknown;
    const [pyocd, jlink] = await Promise.all([
        scanFlashProbes(cwd, t, options.signal).then(
            probes => probes.map(probe => ({ ...probe, backend: 'pyocd' as const })),
            error => {
                if (options.signal?.aborted) throw error;
                pyocdError = error;
                return [] as ProbeInventoryEntry[];
            }),
        jlinkProbes(cwd, options.signal)
    ]);
    if (!pyocd.length && !jlink.length && pyocdError) throw pyocdError;
    return options.preserveAmbiguity ? [...pyocd, ...jlink] : mergeProbeInventory(pyocd, jlink);
}

export function pyOcdTargetId(value: unknown) {
    if (typeof value !== 'string') return;
    const id = value.trim().toLowerCase();
    if (/^[a-z\d_-]{1,128}$/.test(id) && id !== 'cortex_m') return id;
}

export function isPyOcdImage(image?: string): image is string {
    return !!image && ['.axf', '.elf', '.out'].includes(extname(image).toLowerCase());
}

export async function selectFlashProbe(profile: FlashProfile, target: KeilTarget, cwd: string, t: Text): Promise<FlashProfile | undefined> {
    const probes = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('flashScanningProbes') },
        () => scanProbeInventory(cwd, t));
    const picked = await vscode.window.showQuickPick([
        { label: t('flashProbeAuto'), description: t('flashProbeAutoDetail'), id: undefined, target: undefined, backend: undefined },
        ...probes.map(probe => ({
            label: probe.name, description: `${probe.id} · ${probe.backend}`, id: probe.id, target: probe.target, backend: probe.backend
        }))
    ], { title: t('flashProbeTitle'), placeHolder: probes.length ? profile.probe : t('flashNoProbes') });
    if (!picked) return;
    if (picked.backend === 'jlink') {
        const device = target.device ?? profile.target;
        if (!device) {
            void vscode.window.showWarningMessage(t('flashTargetRequired'));
            return;
        }
        return { backend: 'jlink', probe: picked.id, target: device };
    }
    const targetId = await vscode.window.showInputBox({
        title: t('pyocdTarget'), value: profile.target ?? picked.target ?? target.device?.toLowerCase() ?? '',
        validateInput: value => pyOcdTargetId(value) ? undefined : t('flashInvalidChip')
    });
    if (targetId === undefined) return;
    return { backend: 'pyocd', probe: picked.id, target: pyOcdTargetId(targetId) };
}

export async function preparePyOcdFlash(profile: FlashProfile, image: { path: string; digest: string }, cwd: string, t: Text,
    observeInventory: (probes: FlashProbe[] | undefined) => void, signal?: AbortSignal) {
    const device = pyOcdTargetId(profile.target);
    if (!device) throw new FlashGuidance(t('flashTargetRequired'));
    if (!isPyOcdImage(image.path)) throw new FlashGuidance(t('flashUnsupportedImage'));
    const { executable, probes } = await (async () => {
        const executable = pyOcdPython(t);
        return { executable, probes: await connectedProbes(executable, cwd, t, signal) };
    })().catch(error => {
        observeInventory(undefined);
        throw error;
    });
    observeInventory(probes);
    const probe = matchingProbe(probes, profile.probe);
    if (!probe) throw new FlashGuidance(t(profile.probe ? 'flashProbeUnavailable' : probes.length ? 'flashChooseProbe' : 'flashNoProbes'));
    return {
        connection: `pyOCD · ${device} · ${probe.name} (${probe.id})`,
        run: (log: (line: string) => void) => runPyOcd(executable,
            ['-c', programExactProbe, probe.id, device, image.path, image.digest], cwd, signal, log)
    };
}

export async function prepareNativeFlash(profile: FlashProfile, image: { path: string; digest: string }, cwd: string,
    t: Text, signal?: AbortSignal) {
    const explain = (error: unknown): never => {
        if (!(error instanceof NativeFlashError)) throw error;
        const key = error.issue === 'imageChanged' ? 'flashNativeImageChanged'
            : error.issue === 'configChanged' ? 'flashNativeConfigChanged'
                : error.issue === 'installationScripts' ? 'openOcdFlashScriptsMissing'
                : error.issue === 'executable' ? 'flashNativeToolPath' : 'flashNativeConfiguration';
        throw new FlashGuidance(t(key, error.message), { cause: error });
    };
    try {
        const config = vscode.workspace.getConfiguration('keilUtility');
        const prepared = await prepareNative(profile, image, cwd, {
            openocdPath: stringSetting(config, 'openocdPath'),
            jlinkPath: stringSetting(config, 'jlinkPath')
        }, signal);
        return Object.freeze({
            connection: prepared.connection,
            run: async (log: (line: string) => void) => {
                try { return await prepared.run(log); }
                catch (error) { return explain(error); }
            }
        });
    } catch (error) { return explain(error); }
}
