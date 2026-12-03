import { append, element, format, post } from '../shared/webview.js';
import type { ReportData } from '../../report/protocol.js';
import { card, emptyState, kv, phaseStrip, statusBadge, table, type Translator } from './widgets.js';

export function renderCompile(data: ReportData, t: Translator): HTMLElement {
    const root = element('div', 'ku-page ku-compile');
    const compiled = data.units.length;
    const failed = data.units.filter(unit => unit.status === 'failed').length;
    const warned = data.units.filter(unit => unit.status === 'warning').length;
    const stats = element('div', 'ku-stat-row');
    append(stats,
        stat(String(compiled), t('units-title')),
        stat(String(failed), t('failed'), failed ? 'err' : 'ok'),
        stat(String(warned), t('warnings'), warned ? 'warn' : 'ok'),
        stat(format.duration(data.build.elapsedMs), t('elapsed'))
    );
    root.appendChild(card(t('compile'), stats, phaseStrip(data, t)));

    if (!data.units.length) {
        root.appendChild(card(t('units-title'), emptyState(t('units-empty'))));
        return root;
    }
    const rows = data.units.map(unit => {
        const tone = unit.status === 'failed' ? 'err' : unit.status === 'warning' ? 'warn' : 'ok';
        const status = statusBadge(unit.status === 'ok' ? '✓' : unit.status === 'warning' ? '!' : '×', tone);
        const file = element('button', 'ku-link', unit.displayFile);
        file.title = unit.name;
        file.addEventListener('click', () => {
            const first = unit.diagnostics.length ? data.diagnostics[unit.diagnostics[0]] : undefined;
            post({ type: 'open', path: first?.file ?? unit.name, ...(first ? { line: first.line, column: first.column } : {}) });
        });
        return [status, file, unit.kind, String(unit.errors), String(unit.warnings)];
    });
    root.appendChild(card(t('units-title'), table(['', t('file'), t('kind'), t('errors'), t('warnings')], rows, 'ku-units')));
    return root;
}

function stat(value: string, label: string, tone?: 'ok' | 'warn' | 'err'): HTMLElement {
    const node = element('div', `ku-stat${tone ? ` ku-stat-${tone}` : ''}`);
    node.appendChild(element('span', 'ku-stat-value', value));
    node.appendChild(element('span', 'ku-stat-label', label));
    return node;
}
