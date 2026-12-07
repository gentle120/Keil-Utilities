import type { InstallableFlashBackend } from '../../report/protocol.js';
import { panelText } from './panel-text.js';

export function flashToolInstallLabel(backend: InstallableFlashBackend, installing = false): string {
    return panelText(`toolInstall-${backend}${installing ? '-busy' : ''}`);
}
