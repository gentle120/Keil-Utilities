import type { EnvironmentRow, EnvironmentToHost, EnvironmentToWebview, EnvironmentView } from '../../report/protocol.js';
import { append, element, post } from '../shared/webview.js';
import { panelHeader } from '../shared/shell.js';

const TEXT = {
    en: {
        title: 'Toolchain environment', subtitle: 'Keil, compilers and debugger tools resolved for this workspace.',
        recheck: 'Check again', empty: 'No environment checks yet. Run “Check environment” from the Tools view.', loading: 'Loading environment…',
        ready: 'Ready', missing: 'Missing', error: 'Error', unchecked: 'Not checked',
        locate: 'Locate', fix: 'Open settings', count: (ready: number, total: number) => `${ready}/${total} ready`
    },
    zh: {
        title: '工具链环境', subtitle: '当前工作区解析到的 Keil、编译器与调试器工具。',
        recheck: '重新检查', empty: '还没有环境检查结果。可在「工具」视图运行「检查环境」。', loading: '正在读取环境…',
        ready: '就绪', missing: '缺失', error: '错误', unchecked: '未检查',
        locate: '定位', fix: '打开设置', count: (ready: number, total: number) => `${ready}/${total} 就绪`
    }
};

let state: EnvironmentView | undefined;
let loaded = false;

const root = document.querySelector<HTMLElement>('#root') ?? document.body;
window.addEventListener('message', (event: MessageEvent<EnvironmentToWebview>) => {
    if (event.data?.type !== 'data') return;
    state = event.data.data;
    loaded = true;
    render();
});

function t() {
    return TEXT[state?.language === 'zh-cn' ? 'zh' : 'en'];
}

function send(message: EnvironmentToHost): void {
    post(message);
}

function render(): void {
    const text = t();
    root.textContent = '';
    const shell = element('div', 'ku-shell');
    const page = element('div', 'container ku-page');
    const rows = state?.rows ?? [];
    const ready = rows.filter(row => row.status === 'ready').length;

    const recheck = element('button', 'ku-button', text.recheck) as HTMLButtonElement;
    recheck.type = 'button';
    recheck.id = 'ku-env-recheck';
    recheck.addEventListener('click', () => send({ type: 'refresh' }));
    const head = panelHeader({
        title: text.title,
        subtitle: rows.length ? text.count(ready, rows.length) : text.subtitle,
        status: rows.length
            ? { label: text.count(ready, rows.length), tone: ready === rows.length ? 'ok' : 'warn' }
            : undefined,
        actions: [recheck]
    });
    append(page, head.element);

    if (!rows.length) {
        const empty = element('div', 'ku-card empty-state');
        append(empty, element('p', 'empty-state-title', loaded ? text.empty : text.loading));
        append(page, empty);
    } else {
        const card = element('div', 'ku-card');
        const list = element('div', 'ku-env-list');
        for (const row of rows) append(list, envRow(row));
        append(card, list);
        append(page, card);
    }
    append(shell, page);
    root.appendChild(shell);
}

function envRow(row: EnvironmentRow): HTMLElement {
    const text = t();
    const line = element('div', 'ku-env-row');
    const status = element('span', `ku-env-dot ku-env-${row.status}`, '');
    status.setAttribute('aria-hidden', 'true');
    const body = element('div', 'ku-env-body');
    const title = element('div', 'ku-env-title');
    append(title, element('span', 'ku-env-label', row.label),
        element('span', `ku-env-status ku-env-${row.status}`, text[row.status]));
    append(body, title);
    const detail = [row.version, row.path ?? row.detail].filter(Boolean).join(' · ');
    if (detail) append(body, element('div', 'ku-env-detail', detail));
    if (row.source) append(body, element('div', 'ku-env-source', row.source));
    const tools = element('div', 'ku-env-actions');
    if (row.path) {
        const locate = element('button', 'ku-button ku-button-small', text.locate) as HTMLButtonElement;
        locate.addEventListener('click', () => send({ type: 'open', path: row.path! }));
        append(tools, locate);
    }
    if (row.action) {
        const fix = element('button', 'ku-button ku-button-small', text.fix) as HTMLButtonElement;
        fix.addEventListener('click', () => send({ type: 'command', command: row.action! }));
        append(tools, fix);
    }
    append(line, status, body, tools);
    return line;
}

render();
send({ type: 'ready' });
