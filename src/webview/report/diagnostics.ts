import { element, post } from '../shared/webview.js';
import type { ReportData, ReportDiagnostic } from '../../report/protocol.js';
import { card, emptyState, statusBadge, table, type Translator } from './widgets.js';

type Filter = 'all' | 'error' | 'warning' | 'information';

export function renderDiagnostics(data: ReportData, t: Translator): HTMLElement {
    const root = element('div', 'ku-page ku-diagnostics');
    let filter: Filter = 'all';
    const counts = {
        error: data.diagnostics.filter(entry => entry.severity === 'error').length,
        warning: data.diagnostics.filter(entry => entry.severity === 'warning').length,
        information: data.diagnostics.filter(entry => entry.severity === 'information').length
    };
    const chips = element('div', 'ku-chip-row ku-filter-chips');
    const body = element('div', 'ku-diagnostics-body');
    const renderChips = () => {
        while (chips.firstChild) chips.removeChild(chips.firstChild);
        const options: [Filter, string][] = [['all', `${t('diagnostics-filter')} ${data.diagnostics.length}`],
            ['error', `${t('errors')} ${counts.error}`], ['warning', `${t('warnings')} ${counts.warning}`]];
        if (counts.information) options.push(['information', `${t('info')} ${counts.information}`]);
        for (const [value, label] of options) {
            const chip = element('button', `ku-chip ku-chip-button${filter === value ? ' ku-chip-active' : ''}`, label);
            chip.setAttribute('aria-pressed', String(filter === value));
            chip.addEventListener('click', () => {
                filter = value;
                for (const other of chips.querySelectorAll<HTMLElement>('.ku-chip-button')) {
                    const on = other === chip;
                    other.classList.toggle('ku-chip-active', on);
                    other.setAttribute('aria-pressed', String(on));
                }
                renderBody();
            });
            chips.appendChild(chip);
        }
    };
    const renderBody = () => {
        while (body.firstChild) body.removeChild(body.firstChild);
        const rows = data.diagnostics.filter(entry => filter === 'all' || entry.severity === filter);
        if (!rows.length) {
            body.appendChild(emptyState(t('diagnostics-empty')));
            return;
        }
        body.appendChild(table(['', t('file'), t('message')], rows.map(entry => diagnosticRow(entry, t))));
    };
    renderChips();
    renderBody();
    root.appendChild(card(t('diagnostics'), chips, body));
    return root;
}

function diagnosticRow(entry: ReportDiagnostic, t: Translator): (Node | string)[] {
    const tone = entry.severity === 'error' ? 'err' : entry.severity === 'warning' ? 'warn' : 'muted';
    const location = element('button', 'ku-link', `${entry.displayFile}:${entry.line}:${entry.column}`);
    location.title = entry.file;
    location.addEventListener('click', () => post({ type: 'open', path: entry.file, line: entry.line, column: entry.column }));
    const message = element('div', 'ku-diag-cell');
    message.appendChild(element('span', 'ku-diag-message', entry.message));
    if (entry.code) message.appendChild(element('code', 'ku-code', entry.code));
    return [statusBadge(entry.severity === 'error' ? t('errors') : entry.severity === 'warning' ? t('warnings') : t('info'), tone), location, message];
}

