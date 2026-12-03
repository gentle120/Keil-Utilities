import { element, format } from '../shared/webview.js';
import type { ReportData } from '../../report/protocol.js';
import { card, emptyState, type Translator } from './widgets.js';

export function renderLog(data: ReportData, t: Translator): HTMLElement {
    const root = element('div', 'ku-page ku-log');
    if (!data.log) {
        root.appendChild(card(t('log'), emptyState(t('log-empty'))));
        return root;
    }
    const tools = element('div', 'ku-log-tools');
    const copy = element('button', 'ku-button', t('copy'));
    const pre = element('pre', 'ku-log-pre', data.log.text);
    copy.addEventListener('click', () => {
        void navigator.clipboard.writeText(data.log?.text ?? '');
        copy.textContent = t('copied');
        setTimeout(() => { copy.textContent = t('copy'); }, 1500);
    });
    tools.appendChild(copy);
    if (data.log.truncated) tools.appendChild(element('span', 'ku-muted', t('log-truncated')));
    root.appendChild(card(t('log'), tools, pre));
    return root;
}
