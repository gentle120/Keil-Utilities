/*
 * SPDX-License-Identifier: Apache-2.0
 * Derived from Zephyr IDE (https://github.com/mylonics/zephyr-ide),
 * src/panels/webview_shared/panel-text.ts, Apache License 2.0.
 * Modified for Keil Utility: element id renamed to `ku-messages`.
 * Full license text: LICENSES/Zephyr-IDE-Apache-2.0.txt.
 */

/**
 * Reads the message bundle the host injected as
 * `<script type="application/json" id="ku-messages">`. The host merges the
 * common `uiStrings` main table with the panel supplement (supplement wins).
 */
const data = document.getElementById('ku-messages')?.textContent;
const messages: Record<string, string> = data ? JSON.parse(data) as Record<string, string> : {};

/** Look up a localized string; `{0}`-style placeholders are filled from values. */
export function panelText(key: string, ...values: unknown[]): string {
    const template = messages[key];
    if (template === undefined) {
        // Fallback to the key itself so a missing string never blanks the UI.
        // eslint-disable-next-line no-console -- intentional missing-key diagnostic
        console.warn(`[ku] missing webview text key: ${key}`);
        return key;
    }
    return values.length
        ? template.replace(/\{(\d+)\}/g, (token, index: string) =>
            Number(index) < values.length ? String(values[Number(index)]) : token)
        : template;
}

/** Interleave localized text with Lit values, preserving translator word order. */
export function panelParts(template: string, ...values: unknown[]): unknown[] {
    return template.split(/(\{\d+\})/g).map(part => {
        const index = /^\{(\d+)\}$/.exec(part);
        return index ? values[Number(index[1])] : part;
    });
}
