import { reportBuildResult, type ReportBuild } from '../../report/protocol.js';
import type { Tone } from '../shared/widgets.js';

export interface BuildDisplay {
    result: ReportBuild['result'];
    tone: Tone;
}

const tones: Record<ReportBuild['result'], Tone> = {
    running: 'busy', failed: 'err', cancelled: 'muted', warnings: 'warn', success: 'ok', unknown: 'muted'
};

export function buildDisplay(build: ReportBuild): BuildDisplay {
    const result = reportBuildResult(build);
    return { result, tone: tones[result] };
}
