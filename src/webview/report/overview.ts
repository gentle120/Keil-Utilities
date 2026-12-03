import { append, element, format, post } from '../shared/webview.js';
import type { ReportData } from '../../report/protocol.js';
import { card, emptyState, kv, memoryBar, phaseStrip, statusBadge, type Translator } from './widgets.js';

export function renderOverview(data: ReportData, t: Translator): HTMLElement {
    const root = element('div', 'ku-page ku-overview');
    const build = data.build;
    const tone = build.result === 'success' ? 'ok' : build.result === 'warnings' ? 'warn' : build.result === 'failed' ? 'err' : 'muted';
    const resultRow = element('div', 'ku-result-row');
    append(resultRow,
        statusBadge(t(build.result), tone),
        element('span', 'ku-muted', `${build.errors} ${t('errors')} · ${build.warnings} ${t('warnings')}`),
        build.elapsedMs ? element('span', 'ku-muted', `${t('elapsed')} ${format.duration(build.elapsedMs)}`) : undefined,
        build.at ? element('span', 'ku-muted', `${t('built')} ${format.date(build.at)}`) : undefined
    );
    const meta = element('div', 'ku-meta-row');
    append(meta,
        element('span', 'ku-meta', `${t('target')} ${data.project.name} / ${data.project.target}`),
        build.compiler ? element('span', 'ku-meta', `${t('compiler')} ${build.compiler}`) : undefined);
    root.appendChild(card(t('result'), resultRow, meta));

    if (data.memory) {
        data.memory.regions.forEach((region, index) => {
            const delta = format.delta(region.delta);
            const facts = element('div', 'ku-meta-row');
            append(facts,
                element('span', 'ku-meta', `${t('used')} ${format.bytes(region.used)}${region.total ? ` (${format.percent(region.used, region.total)})` : ''}`),
                element('span', 'ku-meta', `${t('capacity')} ${region.total ? format.bytes(region.total) : t('no-capacity')}`),
                delta ? element('span', `ku-meta ku-delta-${delta.tone}`, `${t('delta')} ${delta.text}`) : undefined);
            const section = card(`${region.label} · ${format.bytes(region.used)}${region.total ? ` / ${format.bytes(region.total)}` : ''}`,
                memoryBar(data, region.segments, region.total), facts);
            section.classList.add(`ku-region-${region.id}`);
            section.style.setProperty('--ku-region-index', String(index));
            root.appendChild(section);
        });
        const modules = [...data.memory.modules].sort((a, b) => b.total - a.total).slice(0, 10);
        if (modules.length) {
            const chips = element('div', 'ku-chip-row');
            for (const module of modules) chips.appendChild(element('span', 'ku-chip', `${module.name} · ${format.bytes(module.total)}`));
            root.appendChild(card(t('table-module'), chips));
        }
    } else {
        root.appendChild(card(t('memory'), emptyState(t('no-map'), t('enable-listing'))));
    }

    root.appendChild(card(`${t('phase-compile')} · ${t('elapsed')}`, phaseStrip(data, t)));

    const recent = data.diagnostics.slice(0, 4);
    if (recent.length) {
        const list = element('ul', 'ku-list');
        for (const diagnostic of recent) {
            const item = element('li', `ku-list-item ku-sev-${diagnostic.severity}`);
            append(item, element('span', 'ku-diag-loc', `${diagnostic.displayFile}:${diagnostic.line}`),
                element('span', 'ku-diag-msg', diagnostic.message));
            item.addEventListener('click', () => post({ type: 'open', path: diagnostic.file, line: diagnostic.line, column: diagnostic.column }));
            list.appendChild(item);
        }
        root.appendChild(card(t('diagnostics'), list));
    }
    if (data.notes.length) {
        const notes = element('ul', 'ku-list');
        for (const note of data.notes) notes.appendChild(element('li', 'ku-list-item ku-muted', note));
        root.appendChild(card(t('notes'), notes));
    }
    return root;
}
