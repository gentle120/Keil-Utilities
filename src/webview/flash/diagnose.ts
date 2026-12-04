/**
 * Pure flash-panel logic kept from the original single-file implementation:
 * diagnosis rules for failed flashes and the adapter/backend compatibility
 * matrix. Text comes from the injected panel bundle.
 */
import { panelText } from '../shared/panel-text.js';

type DiagnosisKey = 'diagNoProbe' | 'diagBusy' | 'diagNoConfig' | 'diagNoTool' | 'diagUnknown';

/** First matching rule wins; order matters because a missing .cfg also reads as "unable to open". */
const DIAGNOSIS_RULES: readonly { key: DiagnosisKey; match: RegExp }[] = [
    { key: 'diagNoConfig', match: /\.cfg.*(unable to open|couldn'?t find|couldn’t find)|(unable to open|couldn'?t find).*\.cfg/i },
    { key: 'diagNoTool', match: /not found|enoent|cannot find the (file|path) specified/i },
    { key: 'diagNoProbe', match: /no (j-?link|st-?link|cmsis-dap|device) found|unable to find a matching|couldn'?t find an st-link/i },
    { key: 'diagBusy', match: /libusb_error|open failed|permission denied|already in use/i }
];

const NEXT_KEY: Record<DiagnosisKey, string> = {
    diagNoProbe: 'diagNoProbeNext', diagBusy: 'diagBusyNext', diagNoConfig: 'diagNoConfigNext',
    diagNoTool: 'diagNoToolNext', diagUnknown: 'diagUnknownNext'
};

/** Maps raw flasher text to a title and next step; the full log stays in the output. */
export function diagnose(text: string): { title: string; next: string } | undefined {
    if (!text) return undefined;
    const key: DiagnosisKey = DIAGNOSIS_RULES.find(candidate => candidate.match.test(text))?.key ?? 'diagUnknown';
    return { title: panelText(key), next: panelText(NEXT_KEY[key]) };
}

/** Mirrors the adapter/backend matrix: pyOCD cannot drive J-Link, J-Link cannot drive a pyOCD-only probe. */
export function probeMismatch(backend: string | undefined, probe: string | undefined): boolean {
    if (!backend || !probe) return false;
    const isJlinkProbe = /j-?link/i.test(probe);
    if (backend === 'pyocd' && isJlinkProbe) return true;
    if (backend === 'jlink' && !isJlinkProbe && /st-?link|cmsis-dap|daplink/i.test(probe)) return true;
    return false;
}
