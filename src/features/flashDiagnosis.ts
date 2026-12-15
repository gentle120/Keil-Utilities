import { probeChangedExitCode } from '../flashProbes';
import type { TextKey } from '../strings';

type Failure = { code: number; stdout: string; stderr: string };
type Rule = readonly [TextKey, RegExp];

const rules: readonly Rule[] = [
    ['flashNativeImageChanged', /firmware changed after confirmation/i],
    ['flashUnsupportedImage', /not an ARM ELF|no loadable data|ELFError:/i],
    ['flashImageRange', /is not in the selected target's (?:flash|memory map)|no data in the selected target's flash|address .*outside .*flash/i],
    ['flashVerifyFailed', /verification failed|verify (?:error|failed)|failed to verify|verification mismatch/i],
    ['flashUnknownDevice', /unknown (?:target|device)|target (?:type )?.*not (?:recognized|supported|found)|device .*not (?:supported|found)|could not find device/i],
    ['flashProbeBusy', /resource busy|already in use|permission denied|access (?:is )?denied|libusb_error_(?:busy|access)/i],
    ['flashProbeConnection', /cannot connect to j-link|no j-?link (?:found|connected)|no (?:debug )?probe|could not open (?:usb|j-link|probe)|unable to find a matching probe/i],
    ['flashTargetConnection', /(?:cannot|could not|failed to|unable to) connect to (?:the )?(?:target|cpu|device)|target connection failed|no device found on swd|target is not responding/i]
];

/** Explain failures without changing the backend's success criteria. */
export function diagnoseFlashFailure(backend: 'pyocd' | 'jlink', result: Failure): { key: TextKey; evidence?: string } {
    const lines = [result.stderr, result.stdout].flatMap(stream =>
        stream.split(/\r\n?|\n/).map(line => line.trim().slice(0, 1024)).filter(Boolean));
    if (backend === 'pyocd') {
        if (result.code === probeChangedExitCode) {
            return { key: 'flashProbeUnavailable', evidence: lines.find(line => line.includes('selected pyOCD probe')) };
        }
        const missing = lines.find(line => /ModuleNotFoundError|No module named/i.test(line));
        if (missing) return { key: 'flashPythonModule', evidence: missing };
    }
    for (const [key, pattern] of rules) {
        const evidence = lines.find(line => pattern.test(line));
        if (evidence) return { key, evidence };
    }
    return { key: 'flashBackendFailure', evidence: lines.find(line => /error|failed|exception/i.test(line)) };
}
