/**
 * Settings field renderer — ported from renderField() in media/target-settings.js.
 * Keeps the original class structure (.field / .field-heading / .path-control /
 * .memory-field) so the ported stylesheet applies unchanged. Values use the
 * live() directive so re-renders never reset the caret while typing.
 */
import { html, nothing, type TemplateResult } from 'lit';
import { live } from 'lit/directives/live.js';
import type { SettingsController, SettingsField } from '../settings-controller.js';
import { pathActions, toolsText } from './tools.js';

export interface FieldOptions {
    hint?: string;
    wide?: boolean;
    region?: string;
    required?: boolean;
    inactive?: boolean;
    inactiveNote?: string;
    rows?: number;
}

function describedBy(c: SettingsController, id: string, field: SettingsField, opts: FieldOptions): string | undefined {
    const ids = [
        opts.hint ? `${id}-hint` : '',
        field.kind === 'address' ? 'memory-hint' : '',
        ['paths', 'directory', 'file'].includes(field.kind) ? `${id}-preview` : '',
        c.issueFor(id) ? `${id}-error` : ''
    ].filter(Boolean);
    return ids.length ? ids.join(' ') : undefined;
}

function control(c: SettingsController, field: SettingsField, opts: FieldOptions): TemplateResult {
    const value = c.values[field.id];
    const id = field.id;
    const invalid = c.issueFor(id) ? 'true' : undefined;
    const ariaLabel = opts.region ? `${opts.region} ${c.text[field.label] ?? field.label}` : undefined;
    const onInput = (event: Event): void => {
        if (event instanceof InputEvent && event.isComposing) return;
        const target = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        c.setValue(id, target instanceof HTMLInputElement && target.type === 'checkbox' ? target.checked : target.value);
    };
    if (field.kind === 'boolean') {
        return html`<input type="checkbox" id=${id} name=${id}
            aria-label=${ariaLabel ?? nothing} aria-describedby=${describedBy(c, id, field, opts) ?? nothing}
            aria-invalid=${invalid ?? nothing} ?disabled=${opts.inactive}
            .checked=${live(value as boolean)} @change=${onInput}>`;
    }
    if (field.choices) {
        const current = String(value).trim();
        const known = field.choices.some(choice => choice.value === current);
        const compiler = c.compilerFields.some(entry => entry.id === id);
        return html`
            <select class="ku-select" id=${id} name=${id} aria-label=${ariaLabel ?? nothing}
                aria-describedby=${describedBy(c, id, field, opts) ?? nothing} aria-invalid=${invalid ?? nothing}
                ?disabled=${opts.inactive} @change=${onInput}>
                ${!known ? html`<option value=${current} selected disabled>${compiler ? c.fieldDisplay(field) : current}</option>` : nothing}
                ${field.choices.map(choice => html`<option value=${choice.value} .selected=${live(choice.value === current)}>${
                    compiler ? c.fieldDisplay(field, choice.value) : choice.label
                }</option>`)}
            </select>
        `;
    }
    const onPaste = (event: ClipboardEvent): void => {
        const pasted = c.pasteDefines(id, event.clipboardData?.getData('text/plain') ?? '');
        if (pasted === undefined) return;
        event.preventDefault();
        const target = event.target as HTMLTextAreaElement;
        target.setRangeText(pasted, target.selectionStart, target.selectionEnd, 'end');
        c.setValue(id, target.value);
    };
    if (field.kind === 'paths') {
        const rows = opts.rows ?? Math.min(8, Math.max(2, String(value).split('\n').length));
        return html`<textarea id=${id} name=${id} spellcheck="false" rows=${rows} wrap="off"
            aria-label=${ariaLabel ?? nothing} aria-describedby=${describedBy(c, id, field, opts) ?? nothing}
            aria-invalid=${invalid ?? nothing} ?disabled=${opts.inactive}
            .value=${live(String(value))} @input=${onInput} @compositionend=${onInput}></textarea>`;
    }
    if (id === 'define' || id === 'undefine' || id === 'misc') {
        return html`<textarea id=${id} name=${id} spellcheck="false" rows=${opts.rows ?? 2}
            aria-label=${ariaLabel ?? nothing} aria-describedby=${describedBy(c, id, field, opts) ?? nothing}
            aria-invalid=${invalid ?? nothing} ?disabled=${opts.inactive}
            .value=${live(String(value))} @input=${onInput} @compositionend=${onInput} @paste=${onPaste}></textarea>`;
    }
    return html`<input type="text" id=${id} name=${id} spellcheck="false"
        aria-label=${ariaLabel ?? nothing} aria-describedby=${describedBy(c, id, field, opts) ?? nothing}
        aria-invalid=${invalid ?? nothing} ?disabled=${opts.inactive} ?required=${opts.required}
        .value=${live(String(value))} @input=${onInput} @compositionend=${onInput}>`;
}

function pathPreview(c: SettingsController, id: string): TemplateResult {
    const entries = c.previews[id];
    const list = c.nativeFields.get(id)?.kind === 'paths' || id === 'includePath';
    const problems = (entries ?? []).filter(entry => entry.status);
    const resolutions = (entries ?? []).filter(entry => entry.resolved && (list ? !entry.status : entry.resolved !== entry.configured));
    if (!problems.length && !resolutions.length) {
        return html`<div class="path-preview" id="${id}-preview" data-path-preview=${id} hidden></div>`;
    }
    return html`
        <div class="path-preview" id="${id}-preview" data-path-preview=${id}>
            ${problems.length ? html`
                <ul class="path-resolutions">
                    ${problems.map(entry => html`
                        <li>
                            ${list ? html`<code>${entry.resolved ?? entry.configured}</code>` : nothing}
                            <span class="path-status ${entry.status}">${c.text[entry.status === 'missing' ? 'pathMissing' : 'pathUnchecked']}</span>
                        </li>
                    `)}
                </ul>
            ` : nothing}
            ${resolutions.length ? html`
                <details class="path-details">
                    <summary class="context-label">${c.text.pathResolved}</summary>
                    <ul class="path-resolutions">
                        ${resolutions.map(entry => html`<li><code>${entry.resolved}</code></li>`)}
                    </ul>
                </details>
            ` : nothing}
        </div>
    `;
}

function pathList(c: SettingsController, id: string) {
    const t = toolsText(c);
    const rows = c.pathRows(id);
    if (!rows.length) return nothing;
    const dragKey = `application/x-keil-${id.toLowerCase()}`;
    return html`<ol class="ordered-paths">
        ${rows.map(({ path, index, duplicate, preview }) => html`
            <li class="path-row" draggable="true" ?data-duplicate=${duplicate} ?data-missing=${preview?.status === 'missing'}
                @dragstart=${(e: DragEvent) => e.dataTransfer?.setData(dragKey, String(index))}
                @dragover=${(e: DragEvent) => { if (e.dataTransfer?.types.includes(dragKey)) e.preventDefault(); }}
                @drop=${(e: DragEvent) => {
                    const from = e.dataTransfer?.getData(dragKey);
                    if (!from) return;
                    e.preventDefault();
                    c.movePath(id, Number(from), index);
                }}>
                <span class="codicon codicon-gripper" aria-hidden="true"></span>
                <code title=${preview?.resolved ?? path}>${path}</code>
                ${duplicate ? html`<span class="path-status missing">${t.duplicate}</span>` : nothing}
                ${pathActions(c, id, index)}
                ${(['up', 'down', 'remove'] as const).map(action => html`
                    <button type="button" class="icon-button" title=${t[action]} aria-label="${t[action]} ${path}"
                        ?disabled=${action === 'up' ? !index : action === 'down' && index === rows.length - 1}
                        @click=${() => action === 'remove' ? c.removePath(id, index) :
                            c.movePath(id, index, index + (action === 'up' ? -1 : 1))}>
                        <span class="codicon codicon-${action === 'remove' ? 'trash' : `arrow-${action}`}" aria-hidden="true"></span>
                    </button>`)}
            </li>`)}
    </ol>`;
}

export function renderField(c: SettingsController, field: SettingsField, opts: FieldOptions = {}): TemplateResult {
    const id = field.id;
    const label = c.text[field.label] ?? field.label;
    const modified = c.isModified(id);
    const issue = c.issueFor(id);
    const inlineCheckbox = field.kind === 'boolean' && !opts.region;
    const isPath = ['paths', 'directory', 'file'].includes(field.kind);
    const pinned = c.favorites.includes(id);
    const pinLabel = `${toolsText(c)[pinned ? 'unpin' : 'pin']} · ${c.fieldLabel(id)}`;
    const revert = html`<span class="field-actions">
        ${isPath && field.kind !== 'paths' ? pathActions(c, id) : nothing}
        ${opts.region ? nothing : html`<button type="button" class="icon-button favorite-button" data-favorite=${id}
            title=${pinLabel} aria-label=${pinLabel} aria-pressed=${String(pinned)} @click=${() => c.toggleFavorite(id)}>
            <span class="codicon codicon-star-${pinned ? 'full' : 'empty'}" aria-hidden="true"></span>
        </button>`}
        <button type="button" class="icon-button field-revert" data-tip="revert"
            title=${c.text.revert} aria-label=${c.text.revert} ?hidden=${!modified}
            @click=${() => { c.revert(id); focusField(id); }}>
            <span class="codicon codicon-discard" aria-hidden="true"></span>
        </button></span>
    `;
    const inner = control(c, field, opts);
    const heading = inlineCheckbox
        ? html`<div class="field-heading"><div class="check">${inner}<label for=${id}>${label}</label></div>${revert}</div>`
        : html`<div class="field-heading"><label for=${id}>${label}</label>${revert}</div>`;
    const body = inlineCheckbox ? nothing : isPath ? html`
        <div class="path-control${field.kind === 'paths' ? ' path-list' : ''}">
            ${inner}
            <button type="button" class="icon-button path-browse" data-browse=${id}
                title="${c.text[field.kind === 'paths' ? 'addFolder' : 'browse']} (${label})"
                aria-label="${c.text[field.kind === 'paths' ? 'addFolder' : 'browse']} (${label})"
                ?disabled=${opts.inactive}
                @click=${() => c.browse(id)}>
                <span class="codicon ${field.kind === 'paths' ? 'codicon-new-folder' : 'codicon-folder-opened'}" aria-hidden="true"></span>
            </button>
        </div>
        ${field.kind === 'paths' ? pathList(c, id) : nothing}
        ${pathPreview(c, id)}
        ${opts.inactiveNote ? html`<p class="inactive-note" ?hidden=${!opts.inactive}>${opts.inactiveNote}</p>` : nothing}
    ` : inner;
    return html`
        <div class="field${opts.region ? ' memory-field' : ''}${opts.wide ? ' wide' : ''}" data-field=${id}
            ?data-modified=${modified} ?data-inactive=${opts.inactive}>
            ${heading}
            ${opts.hint ? html`<p class="hint" id="${id}-hint">${c.text[opts.hint]}</p>` : nothing}
            ${body}
            <p class="field-error" id="${id}-error" role="alert" ?hidden=${!issue}>${issue ?? ''}</p>
        </div>
    `;
}

/** Focus a field's control; memory controls disabled by the linker mode focus
 *  the useTargetMemory checkbox instead (matches focusNativeField). */
export function focusField(id: string): void {
    requestAnimationFrame(() => {
        const root = document.querySelector('ku-settings-app');
        const control = root?.querySelector<HTMLElement>(`[name="${id}"]`);
        const target = control?.matches(':disabled') && id !== 'useTargetMemory'
            ? root?.querySelector<HTMLElement>(id === 'linkerFile' ? '[data-settings-section="memory"]' : '[name="useTargetMemory"]')
            : control;
        target?.focus();
        target?.scrollIntoView({ block: 'nearest' });
    });
}
