import { append, clear, element, post, vscode } from '../shared/webview.js';
import { panelHeader, panelTabs } from '../shared/shell.js';
import type { HostToWebview, ReportData, ReportTab } from '../../report/protocol.js';
import { renderArtifacts } from './artifacts.js';
import { renderCompile } from './compile.js';
import { renderDiagnostics } from './diagnostics.js';
import { translator } from './i18n.js';
import { renderLog } from './log.js';
import { renderMemory } from './memory.js';
import { renderOverview } from './overview.js';

interface Persisted {
    tab?: ReportTab;
}

const tabs: ReportTab[] = ['overview', 'compile', 'diagnostics', 'memory', 'artifacts', 'log'];
const saved = vscode.getState() as Persisted | undefined;
const state: { tab: ReportTab; data: ReportData | undefined; notice: string | undefined } = {
    tab: saved?.tab && tabs.includes(saved.tab) ? saved.tab : 'overview',
    data: undefined,
    notice: undefined
};

const root = document.getElementById('root')!;
const shell = element('div', 'ku-shell');
const page = element('div', 'container ku-page');

const refreshButton = element('button', 'ku-button', '');
refreshButton.type = 'button';
refreshButton.addEventListener('click', () => post({ type: 'refresh' }));
const exportButton = element('button', 'ku-button', '');
exportButton.type = 'button';
exportButton.addEventListener('click', () => post({ type: 'export', tab: state.tab }));
const mapButton = element('button', 'ku-button', '');
mapButton.type = 'button';
mapButton.addEventListener('click', () => post({ type: 'openMap' }));

const head = panelHeader({ title: '', actions: [refreshButton, exportButton, mapButton] });
append(page, head.element);

const bar = panelTabs({
    id: 'ku-report',
    panelId: 'ku-report-panel',
    tabs: tabs.map(id => ({ id, label: '' })),
    active: state.tab,
    onSelect: id => {
        const tab = id as ReportTab;
        if (state.tab === tab) return;
        state.tab = tab;
        vscode.setState({ tab } satisfies Persisted);
        render();
        document.getElementById(`ku-report-tab-${tab}`)?.focus();
    }
});
append(page, bar.element);

const content = element('main', 'ku-page');
content.id = 'ku-report-panel';
content.setAttribute('role', 'tabpanel');
append(page, content);
append(shell, page);
append(root, shell);

function render(): void {
    const data = state.data;
    const t = translator(data?.language);
    head.title.textContent = t('title');
    head.subtitle.textContent = data
        ? `${data.project.name} · ${data.project.target}${data.project.device ? ` · ${data.project.device}` : ''}`
        : '';
    const result = data?.build.result;
    const tones: Record<string, string> = { success: 'status-success', warnings: 'status-warning', failed: 'status-error', running: 'status-info' };
    head.status.textContent = result ? t(result as 'success') : '';
    head.status.className = `status ${result ? tones[result] ?? 'status-info' : 'status-info'}`;
    head.status.hidden = !result;

    refreshButton.textContent = t('refresh');
    exportButton.textContent = t('export');
    mapButton.textContent = t('raw-map');
    refreshButton.title = t('refresh');
    exportButton.title = t('export');
    mapButton.title = t('raw-map');
    exportButton.disabled = !data;
    mapButton.disabled = !data?.memory;
    exportButton.setAttribute('aria-disabled', String(!data));
    mapButton.setAttribute('aria-disabled', String(!data?.memory));

    for (const tab of tabs) bar.buttons.get(tab)!.textContent = t(tab);
    bar.select(state.tab);
    content.setAttribute('aria-labelledby', `ku-report-tab-${state.tab}`);

    clear(content);
    if (!data) {
        const empty = element('div', 'empty-state');
        append(empty, element('div', 'empty-state-icon', '◍'));
        append(empty, element('p', 'empty-state-title', state.notice ?? t('no-data')));
        append(content, empty);
        return;
    }
    switch (state.tab) {
        case 'compile': append(content, renderCompile(data, t)); break;
        case 'diagnostics': append(content, renderDiagnostics(data, t)); break;
        case 'memory': append(content, renderMemory(data, t)); break;
        case 'artifacts': append(content, renderArtifacts(data, t)); break;
        case 'log': append(content, renderLog(data, t)); break;
        default: append(content, renderOverview(data, t)); break;
    }
}

window.addEventListener('message', event => {
    const message = event.data as HostToWebview | undefined;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'data') {
        state.data = message.data;
        state.notice = undefined;
        render();
    } else if (message.type === 'tab') {
        state.tab = message.tab;
        vscode.setState({ tab: message.tab } satisfies Persisted);
        render();
    } else if (message.type === 'notice') {
        // The host could not produce a report: drop stale numbers so the panel
        // never shows the previous build under the new message.
        state.data = undefined;
        state.notice = message.message;
        render();
    }
});

post({ type: 'ready' });
render();
