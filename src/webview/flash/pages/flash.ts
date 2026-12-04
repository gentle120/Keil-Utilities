import { html, nothing, type TemplateResult } from 'lit';
import { customElement } from 'lit/decorators.js';
import '@vscode-elements/elements/dist/vscode-single-select/index.js';
import '@vscode-elements/elements/dist/vscode-option/index.js';
import { panelText } from '../../shared/panel-text.js';
import { card, kv } from '../../shared/widgets.js';
import { probeMismatch } from '../diagnose.js';
import { FlashPage } from '../flash-page.js';

@customElement('ku-flash-flash')
export class FlashFlashPage extends FlashPage {
    private onBackendChange(event: Event): void {
        const select = event.currentTarget as { value?: string } | null;
        if (typeof select?.value === 'string') this.act('setFlashBackend', select.value);
    }

    override render(): TemplateResult {
        const view = this.view;
        const connection = view?.connection;
        const backends = connection?.backends ?? [];
        const profileRows = connection?.profileRows ?? [];
        return html`
            <div class="ku-page ku-flash-flash-page">
                ${card(panelText('connection'), html`
                    ${backends.length ? html`
                        <div class="ku-detect-row">
                            <span class="ku-detect-key">${panelText('backend')}</span>
                            <span class="ku-detect-value">
                                <vscode-single-select id="ku-backend-select" @change=${(event: Event) => this.onBackendChange(event)}>
                                    ${backends.map(backend => html`
                                        <vscode-option value=${backend} ?selected=${backend === connection?.backend}>${backend.toUpperCase()}</vscode-option>
                                    `)}
                                </vscode-single-select>
                            </span>
                            <span class="ku-detect-action"></span>
                        </div>
                    ` : html`
                        <div class="ku-detect-row">
                            <span class="ku-detect-key">${panelText('backend')}</span>
                            <span class="ku-detect-value">${connection?.backend?.toUpperCase() ?? '—'}</span>
                            <span class="ku-detect-action"></span>
                        </div>
                    `}
                    <div class="ku-detect-row">
                        <span class="ku-detect-key">${panelText('probeLabel')}</span>
                        <span class="ku-detect-value">${connection?.probe ?? '—'}</span>
                        <span class="ku-detect-action">
                            <button type="button" class="ku-link" @click=${() => this.act('setFlashProbe')}>${panelText('choose')}</button>
                        </span>
                    </div>
                    <div class="ku-detect-row">
                        <span class="ku-detect-key">${panelText('chip')}</span>
                        <span class="ku-detect-value">${connection?.chip ?? '—'}</span>
                        <span class="ku-detect-action"></span>
                    </div>
                    ${(connection?.rows ?? []).map(detail => html`
                        <div class="ku-detect-row">
                            <span class="ku-detect-key">${detail.label}</span>
                            <span class="ku-detect-value">${detail.value}</span>
                            <span class="ku-detect-action"></span>
                        </div>
                    `)}
                    ${!connection?.canProgram && connection?.reason ? html`
                        <div class="warning-box"><p>${panelText('blocked')}：${connection.reason}</p></div>
                    ` : nothing}
                    ${probeMismatch(connection?.backend, connection?.probe) ? html`
                        <div class="warning-box"><p>${panelText('probeMismatch')}：${panelText('probeMismatchHint')}</p></div>
                    ` : nothing}
                    <div class="ku-actions">
                        ${this.button(panelText('scan'), 'scanProbes')}
                        ${this.button(panelText('flashSettings'), 'configureFlash')}
                        ${this.button(panelText('toolSettings'), 'flashToolSettings')}
                    </div>
                `)}
                ${profileRows.length ? card(panelText('profile'), html`
                    ${profileRows.map(detail => kv(detail.label, detail.value))}
                `) : nothing}
                ${view?.operation ? card(panelText('actions'), html`
                    <div class="ku-running">
                        <span class="ku-dot"></span>
                        <span class="ku-running-label">${view.operation.label}</span>
                        ${this.button(panelText('stop'), 'stop')}
                    </div>
                    <div class="ku-progress"><span class="ku-progress-fill"></span></div>
                `) : nothing}
            </div>
        `;
    }
}
