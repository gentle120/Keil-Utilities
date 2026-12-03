import { append, element, format, post } from '../shared/webview.js';
import type { ArtifactRow, ReportData } from '../../report/protocol.js';
import { card, emptyState, table, type Translator } from './widgets.js';

export function renderArtifacts(data: ReportData, t: Translator): HTMLElement {
    const root = element('div', 'ku-page ku-artifacts');
    if (!data.artifacts.length) {
        root.appendChild(card(t('artifacts'), emptyState(t('artifacts-empty'))));
        return root;
    }
    const rows = data.artifacts.map(artifact => row(artifact, t));
    root.appendChild(card(t('artifacts'), table([t('size'), t('modified'), t('file')], rows, 'ku-artifacts-table')));
    const footer = element('div', 'ku-footer-note');
    footer.appendChild(element('span', 'ku-muted', `${data.outputDirectory}${data.listingDirectory !== data.outputDirectory ? ` · ${data.listingDirectory}` : ''}`));
    root.appendChild(footer);
    return root;
}

function row(artifact: ArtifactRow, t: Translator): (Node | string)[] {
    const name = element('button', `ku-link${artifact.primary ? ' ku-primary-artifact' : ''}`, artifact.name);
    name.title = artifact.path;
    name.addEventListener('click', () => post({ type: 'open', path: artifact.path }));
    const actions = element('span', 'ku-row-actions');
    const reveal = element('button', 'ku-icon-button', '⌖');
    reveal.title = t('reveal');
    reveal.addEventListener('click', () => post({ type: 'reveal', path: artifact.path }));
    actions.appendChild(reveal);
    if (artifact.kind === 'map' || artifact.kind === 'listing') {
        const openMap = element('button', 'ku-icon-button', '≣');
        openMap.title = t('open-map');
        openMap.addEventListener('click', () => post({ type: 'openMap' }));
        actions.appendChild(openMap);
    }
    const label = artifact.primary ? element('span', 'ku-badge ku-badge-ok', t('artifacts-primary')) : undefined;
    const fileCell = element('span', 'ku-file-cell');
    append(fileCell, name, label, actions);
    return [format.bytes(artifact.size), format.date(artifact.modified), fileCell];
}
