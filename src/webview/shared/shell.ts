/**
 * One shell for every editor-area panel. The report, the flash/debug panel and
 * the environment panel all render the same header, status pill and tab bar so
 * the three surfaces feel like pages of one product rather than three tools.
 */
import { append, element } from './webview.js';

export type ShellTone = 'ok' | 'warn' | 'err' | 'busy' | 'muted' | 'info';

const TONE_CLASS: Record<ShellTone, string> = {
    ok: 'status-success',
    warn: 'status-warning',
    err: 'status-error',
    busy: 'status-info',
    info: 'status-info',
    muted: 'status-info'
};

export interface PanelHeader {
    element: HTMLElement;
    title: HTMLElement;
    subtitle: HTMLElement;
    status: HTMLElement;
}

export function panelHeader(options: {
    title: string;
    subtitle?: string;
    status?: { label: string; tone: ShellTone };
    actions?: HTMLElement[];
}): PanelHeader {
    const header = element('header', 'page-header ku-panel-header');
    const wrap = element('div', 'ku-title-wrap');
    const title = element('h1', 'page-title', options.title);
    const subtitle = element('p', 'page-subtitle', options.subtitle ?? '');
    append(wrap, title, subtitle);
    append(header, wrap);

    const tail = element('div', 'ku-header-actions');
    const status = element('span', `status ${TONE_CLASS[options.status?.tone ?? 'muted']}`, options.status?.label ?? '');
    if (!options.status) status.hidden = true;
    append(tail, status);
    for (const action of options.actions ?? []) append(tail, action);
    append(header, tail);
    return { element: header, title, subtitle, status };
}

export interface ShellTab {
    id: string;
    label: string;
}

export interface PanelTabs {
    element: HTMLElement;
    select: (id: string) => void;
    buttons: Map<string, HTMLButtonElement>;
}

export function panelTabs(options: {
    id: string;
    panelId: string;
    tabs: readonly ShellTab[];
    active: string;
    label?: string;
    onSelect: (id: string) => void;
}): PanelTabs {
    const bar = element('div', 'ku-tabbar');
    bar.id = `${options.id}-tabbar`;
    bar.setAttribute('role', 'tablist');
    if (options.label) bar.setAttribute('aria-label', options.label);
    const buttons = new Map<string, HTMLButtonElement>();
    const ids = options.tabs.map(tab => tab.id);
    for (const tab of options.tabs) {
        const button = element('button', 'ku-tab', tab.label) as HTMLButtonElement;
        button.type = 'button';
        button.id = `${options.id}-tab-${tab.id}`;
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-controls', options.panelId);
        button.addEventListener('click', () => options.onSelect(tab.id));
        button.addEventListener('keydown', (event: KeyboardEvent) => {
            const index = ids.indexOf(active());
            const move = (next: number) => {
                const target = ids[(next + ids.length) % ids.length];
                options.onSelect(target);
                buttons.get(target)?.focus();
            };
            if (event.key === 'ArrowRight') move(index + 1);
            else if (event.key === 'ArrowLeft') move(index - 1);
            else if (event.key === 'Home') move(0);
            else if (event.key === 'End') move(ids.length - 1);
            else return;
            event.preventDefault();
        });
        buttons.set(tab.id, button);
        append(bar, button);
    }

    function active(): string {
        return bar.dataset.active ?? options.active;
    }

    function select(id: string): void {
        bar.dataset.active = id;
        for (const [tabId, button] of buttons) {
            const selected = tabId === id;
            button.classList.toggle('ku-tab-active', selected);
            button.setAttribute('aria-selected', String(selected));
            button.tabIndex = selected ? 0 : -1;
        }
    }

    select(options.active);
    return { element: bar, select, buttons };
}
