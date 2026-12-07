import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import type { EnvironmentRow, EnvironmentToWebview, EnvironmentView } from '../../report/protocol.js';
import { flashToolInstallLabel } from '../shared/flash-tool-text.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, pagePanel, type NavItem } from '../shared/layout.js';
import { panelText } from '../shared/panel-text.js';
import { badge, emptyState } from '../shared/widgets.js';
import { vscode } from '../shared/webview.js';

type GroupId = 'overview' | 'keil' | 'compiler' | 'python' | 'debugger' | 'flash' | 'other';

const GROUP_ORDER: readonly GroupId[] = ['keil', 'compiler', 'python', 'debugger', 'flash', 'other'];

/** Group by the diagnostic `kind` (host-provided); rows without a kind fall
 *  back to id inference so older payloads still land in a sensible group. */
function groupOf(row: EnvironmentRow): GroupId {
    switch (row.kind) {
        case 'uv4': return 'keil';
        case 'compiler': return 'compiler';
        case 'python': return 'python';
        case 'gdb': return 'debugger';
        case 'openocd':
        case 'jlink':
        case 'pyocd': return 'flash';
        default: break;
    }
    if (row.id === 'cortex-debug' || row.id.endsWith('-gdb')) return 'debugger';
    if (row.id === 'pyocd' || row.id.endsWith('-server')) return 'flash';
    if (row.id === 'uv4') return 'keil';
    if (row.id === 'compiler') return 'compiler';
    if (row.id === 'python') return 'python';
    return 'other';
}

@customElement('ku-environment-app')
export class EnvironmentApp extends KuLitElement {
    @state() private view?: EnvironmentView;
    @state() private loaded = false;
    @state() private initError?: string;
    @state() private group: GroupId = 'overview';

    private handshake?: ReadyHandshake;

    constructor() {
        super();
        const saved = vscode.getState() as { group?: GroupId } | undefined;
        if (saved?.group && (saved.group === 'overview' || GROUP_ORDER.includes(saved.group))) this.group = saved.group;
    }

    override connectedCallback(): void {
        super.connectedCallback();
        window.addEventListener('message', this.onMessage);
        this.handshake = readyHandshake({
            post: message => this.post(message),
            onTimeout: () => { this.initError = panelText('init-timeout'); }
        });
    }

    override disconnectedCallback(): void {
        super.disconnectedCallback();
        window.removeEventListener('message', this.onMessage);
        this.handshake?.cancel();
    }

    private onMessage = (event: MessageEvent): void => {
        const message = event.data as EnvironmentToWebview | undefined;
        if (message?.type !== 'data') return;
        this.handshake?.cancel();
        this.view = message.data;
        if (this.group !== 'overview' && !this.view?.checking && !this.view?.rows?.some(row => groupOf(row) === this.group)) {
            this.selectGroup('overview');
        }
        this.loaded = true;
        this.initError = undefined;
    };

    private selectGroup(id: string): void {
        const group = id as GroupId;
        if (group !== 'overview' && !GROUP_ORDER.includes(group)) return;
        if (this.group === group) return;
        this.group = group;
        vscode.setState({ group });
    }

    private rows(): EnvironmentRow[] {
        const rows = this.view?.rows ?? [];
        return this.group === 'overview' ? rows : rows.filter(row => groupOf(row) === this.group);
    }

    private renderRow(row: EnvironmentRow): TemplateResult {
        const detail = [row.version, row.path, row.detail].filter(Boolean).join(' · ');
        const tone = row.status === 'ready' ? 'ok' : row.status === 'missing' ? 'warn' : row.status === 'error' ? 'err' : 'muted';
        const { installBackend, installing } = row;
        return html`
            <div class="ku-env-row">
                <span class="ku-env-dot ku-env-${row.status}" aria-hidden="true"></span>
                <div class="ku-env-body">
                    <div class="ku-env-title">
                        <span class="ku-env-label">${row.label}</span>
                        ${badge(panelText(row.status), tone)}
                    </div>
                    ${detail ? html`<div class="ku-env-detail">${detail}</div>` : nothing}
                    ${row.source ? html`<div class="ku-env-source">${row.source}</div>` : nothing}
                </div>
                <div class="ku-env-actions">
                    ${installBackend ? html`
                        <button type="button" class="ku-button ku-button-primary ku-button-small" ?disabled=${installing}
                            @click=${() => this.postCommand('install', { backend: installBackend })}>
                            <span class="codicon ${installing ? 'codicon-loading codicon-modifier-spin' : 'codicon-cloud-download'}" aria-hidden="true"></span>
                            ${flashToolInstallLabel(installBackend, installing)}
                        </button>
                    ` : nothing}
                    ${row.path ? html`
                        <button type="button" class="ku-button ku-button-small"
                            @click=${() => this.postCommand('open', { path: row.path })}>
                            <span class="codicon codicon-folder-opened" aria-hidden="true"></span> ${panelText('locate')}
                        </button>
                    ` : nothing}
                    ${row.action ? html`
                        <button type="button" class="ku-button ku-button-small"
                            @click=${() => this.postCommand('command', { command: row.action })}>
                            <span class="codicon codicon-settings-gear" aria-hidden="true"></span> ${panelText('fix')}
                        </button>
                    ` : nothing}
                </div>
            </div>
        `;
    }

    override render(): TemplateResult {
        const rows = this.view?.rows ?? [];
        const ready = rows.filter(row => row.status === 'ready').length;
        const groups = GROUP_ORDER.filter(group => rows.some(row => groupOf(row) === group));
        const activeGroup = this.group !== 'overview' && groups.includes(this.group) ? this.group : 'overview';
        const pages: NavItem[] = [
            { id: 'overview', label: panelText('group-overview') },
            ...groups.map(group => {
                const groupRows = rows.filter(row => groupOf(row) === group);
                const groupReady = groupRows.filter(row => row.status === 'ready').length;
                return {
                    id: group, label: panelText(`group-${group}`),
                    count: `${groupReady}/${groupRows.length}`
                };
            })
        ];
        const visible = this.rows();
        const header = pageHeader({
            title: panelText('title'),
            subtitle: panelText('subtitle'),
            status: rows.length
                ? { label: panelText('count', ready, rows.length), tone: ready === rows.length ? 'ok' : 'warn' }
                : undefined,
            actions: html`
                <button type="button" class="ku-button" id="ku-env-recheck" @click=${() => this.postCommand('refresh')}>
                    <span class="codicon codicon-refresh" aria-hidden="true"></span> ${panelText('recheck')}
                </button>
            `
        });
        const body = !rows.length
            ? emptyState(this.initError ?? (this.loaded && !this.view?.checking ? panelText('empty') : panelText('loading')))
            : visible.length
                ? html`
                    <section class="ku-env-card">
                        <h2 class="ku-env-card-title">${panelText(this.group === 'overview' ? 'group-overview' : `group-${this.group}`)}</h2>
                        <div class="ku-env-list">${visible.map(row => this.renderRow(row))}</div>
                    </section>
                `
                : emptyState(panelText('empty'));
        return html`
            <ku-app-shell inline workbench .content=${html`
                ${header}
                <ku-page-tabs navLabel=${panelText('navLabel')} .pages=${pages} active=${activeGroup}
                    @nav-select=${(event: CustomEvent<{ id: string }>) => this.selectGroup(event.detail.id)}
                ></ku-page-tabs>
                ${pagePanel(body, activeGroup)}
            `}></ku-app-shell>
        `;
    }
}
