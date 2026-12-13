/*
 * SPDX-License-Identifier: Apache-2.0
 * Derived from Zephyr IDE (https://github.com/mylonics/zephyr-ide),
 * src/panels/webview_shared/lit-base.ts, Apache License 2.0.
 * Modified for Keil Utilities: class renamed KuLitElement, reuses the shared
 * webview API singleton, postCommand follows the Keil `{type}` protocol.
 * Full license text: LICENSES/Zephyr-IDE-Apache-2.0.txt.
 */
import { LitElement } from 'lit';
import { vscode } from './webview.js';

/**
 * Base class for all Keil Utilities webview Lit components.
 *
 * Renders into light DOM so the external panel CSS and codicon stylesheet apply
 * to component content (no Shadow DOM style injection needed). Reuses the single
 * `acquireVsCodeApi()` singleton from shared/webview.ts — the API may only be
 * acquired once per webview.
 */
export class KuLitElement extends LitElement {
    /** Render into light DOM — external CSS applies to component content. */
    protected override createRenderRoot(): this {
        return this;
    }

    /** Send a raw message to the extension host. */
    protected post(message: unknown): void {
        vscode.postMessage(message);
    }

    /** Send a command message using the Keil `{type, ...data}` protocol. */
    protected postCommand(type: string, data: Record<string, unknown> = {}): void {
        vscode.postMessage({ type, ...data });
    }
}
