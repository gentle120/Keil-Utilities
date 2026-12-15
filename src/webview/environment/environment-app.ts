import { html, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import type { EnvironmentRow, EnvironmentToWebview, EnvironmentView } from '../../report/protocol.js';
import { flashToolInstallLabel } from '../shared/flash-tool-text.js';
import { readyHandshake, type ReadyHandshake } from '../shared/host-bridge.js';
import { KuLitElement } from '../shared/ku-lit-element.js';
import { pageHeader, pagePanel, type NavItem } from '../shared/layout.js';
import { panelText, updatePanelText } from '../shared/panel-text.js';
import { badge, emptyState } from '../shared/widgets.js';
import { PagePosition } from '../shared/page-position.js';

type GroupId = 'overview' | 'build' | 'debugger' | 'flash' | 'optional';

const GROUP_ORDER: readonly GroupId[] = ['build', 'flash', 'debugger', 'optional'];

function groupOf(row: EnvironmentRow): GroupId {
    const kind = row.kind ?? row.id;
    if (kind === 'uv4' || kind === 'compiler') return 'build';
    if (row.id.startsWith('flash-')) return 'flash';
    if (kind === 'gdb' || row.id === 'cortex-debug' || /-(gdb|server)$/.test(row.id)) return 'debugger';
    if (['openocd', 'jlink', 'pyocd'].includes(kind)) return 'flash';
    return 'optional';
}

@customElement('ku-environment-app')
export class EnvironmentApp extends KuLitElement {
    @state() private view?: EnvironmentView;
    @state() private loaded = false;
    @state() private initError?: string;
    @state() private group: GroupId = 'overview';

    private handshake?: ReadyHandshake;
    private readonly position = new PagePosition(this);

    constructor() {
        super();
        const group = this.position.initial as GroupId;
        if (GROUP_ORDER.includes(group)) this.group = group;
    }

    override connectedCallback(): void {
        super.connectedCallback();
        this.position.connect();
        window.addEventListener('message', this.onMessage);
        this.handshake = readyHandshake({
            post: message => this.post(message),
            onTimeout: () => { this.initError = panelText('init-timeout'); }
        });
    }

    override disconnectedCallback(): void {
        super.disconnectedCallback();
        this.position.disconnect();
        window.removeEventListener('message', this.onMessage);
        this.handshake?.cancel();
    }

    private onMessage = (event: MessageEvent): void => {
        const message = event.data as EnvironmentToWebview | undefined;
        if (message?.type !== 'data' || !message.data) return;
        this.handshake?.cancel();
        if (message.messages) updatePanelText(message.data.language, message.messages);
        const first = !this.view?.rows.length;
        this.view = message.data;
        if (this.group !== 'overview' && !this.view?.checking && !this.view?.rows?.some(row => groupOf(row) === this.group)) {
            this.selectGroup('overview');
        } else if (first && this.view.rows.length) this.position.select(this.group);
        this.loaded = true;
        this.initError = undefined;
    };

    private selectGroup(id: string): void {
        const group = id as GroupId;
        if (group !== 'overview' && !GROUP_ORDER.includes(group)) return;
        if (this.group === group) return;
        this.group = group;
        this.position.select(group);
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
                    ${detail ? html`<div class="ku-env-detail" title=${detail}>${detail}</div>` : nothing}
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
                        <button type="button" class="ku-button ku-button-small" title=${panelText('copyPath')}
                            aria-label=${panelText('copyPath')} @click=${() => this.postCommand('copy', { path: row.path })}>
                            <span class="codicon codicon-copy" aria-hidden="true"></span>
                        </button>
                        <button type="button" class="ku-button ku-button-small"
                            @click=${() => this.postCommand('open', { path: row.path })}>
                            <span class="codicon codicon-folder-opened" aria-hidden="true"></span> ${panelText('locate')}
                        </button>
                    ` : nothing}
                    ${row.action && row.status !== 'ready' ? html`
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
        const required = rows.filter(row => groupOf(row) === 'build');
        const ready = required.filter(row => row.status === 'ready').length;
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
        const visible = groups.filter(id => activeGroup === 'overview' || id === activeGroup);
        const header = pageHeader({
            title: panelText('title'),
            subtitle: this.view?.identity,
            status: required.length
                ? { label: panelText('count', ready, required.length), tone: ready === required.length ? 'ok' : 'warn' }
                : undefined,
            actions: html`
                <button type="button" class="ku-button" id="ku-env-recheck" @click=${() => this.postCommand('refresh')}>
                    <span class="codicon codicon-refresh" aria-hidden="true"></span> ${panelText('recheck')}
                </button>
            `
        });
        const checking = this.loaded && this.view?.checking && rows.length > 0;
        const body = !rows.length
            ? emptyState(this.initError ?? (this.loaded && !this.view?.checking ? panelText('empty') : panelText('loading')))
            : visible.length
                ? html`${checking ? html`<div class="ku-env-checking" role="status" aria-live="polite">
                        <span class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span> ${panelText('checking')}
                    </div>` : nothing}${visible.map(group => html`
                    <section class="ku-env-card ku-workbench-section">
                        <h2 class="ku-workbench-section-title">${panelText(`group-${group}`)}</h2>
                        <div class="ku-env-list">${rows.filter(row => groupOf(row) === group).map(row => this.renderRow(row))}</div>
                    </section>`)}`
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
