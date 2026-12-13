/*
 * SPDX-License-Identifier: Apache-2.0
 * Derived from Zephyr IDE (https://github.com/mylonics/zephyr-ide),
 * src/panels/webview_shared/panel-text.ts, Apache License 2.0.
 * Modified for Keil Utilities: element id renamed to `ku-messages`.
 * Full license text: LICENSES/Zephyr-IDE-Apache-2.0.txt.
 */

/**
 * Reads the message bundle the host injected as
 * `<script type="application/json" id="ku-messages">`. The host merges the
 * common `uiStrings` main table with the panel supplement (supplement wins).
 */
const data = document.getElementById('ku-messages')?.textContent;
let messages: Record<string, string> = data ? JSON.parse(data) as Record<string, string> : {};

/** Update the open document in place so tab, scroll and form state survive a language change. */
export function updatePanelText(language: string, bundle: Record<string, string>): void {
    messages = bundle;
    document.documentElement.lang = language;
    document.title = `Keil Utilities${language.startsWith('zh') ? '：' : ': '}${panelText('title')}`;
}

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
