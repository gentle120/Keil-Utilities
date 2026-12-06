/**
 * Settings field renderer — ported from renderField() in media/target-settings.js.
 * Keeps the original class structure (.field / .field-heading / .path-control /
 * .memory-field) so the ported stylesheet applies unchanged. Values use the
 * live() directive so re-renders never reset the caret while typing.
 */
import { html, nothing, type TemplateResult } from 'lit';
import { live } from 'lit/directives/live.js';
import type { SettingsController, SettingsField } from '../settings-controller.js';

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
        const choices = field.choices.some(choice => choice.value === current)
            ? field.choices
            : [...field.choices, { value: current, label: current }];
        return html`
            <select id=${id} name=${id} aria-label=${ariaLabel ?? nothing}
                aria-describedby=${describedBy(c, id, field, opts) ?? nothing} aria-invalid=${invalid ?? nothing}
                ?disabled=${opts.inactive} @change=${onInput}>
                ${choices.map(choice => html`<option value=${choice.value} ?selected=${choice.value === current}>${choice.label}</option>`)}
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

export function renderField(c: SettingsController, field: SettingsField, opts: FieldOptions = {}): TemplateResult {
    const id = field.id;
    const label = c.text[field.label] ?? field.label;
    const modified = c.isModified(id);
    const issue = c.issueFor(id);
    const inlineCheckbox = field.kind === 'boolean' && !opts.region;
    const isPath = ['paths', 'directory', 'file'].includes(field.kind);
    const revert = html`
        <button type="button" class="icon-button field-revert" data-tip="revert"
            title=${c.text.revert} aria-label=${c.text.revert} ?hidden=${!modified}
            @click=${() => { c.revert(id); focusField(id); }}>
            <span class="codicon codicon-discard" aria-hidden="true"></span>
        </button>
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
        const target = control && (control as HTMLInputElement).disabled && id !== 'useTargetMemory'
            ? root?.querySelector<HTMLElement>('[name="useTargetMemory"]') ?? control
            : control;
        target?.focus();
    });
}
