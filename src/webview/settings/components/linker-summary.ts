import { html, nothing, type TemplateResult } from 'lit';
import type { SettingsController, SettingsTab } from '../settings-controller.js';

/** Linker source summary strip with a jump button to the other tab.
 *  `location` is where the strip lives: 'paths' (jump to memory) or 'memory'
 *  (jump to paths, shows the scatter file when the target layout is off). */
export function linkerSummary(c: SettingsController, location: 'paths' | 'memory'): TemplateResult {
    const enabled = c.settings?.product === 'ARM' && c.nativeFields.has('useTargetMemory');
    const hidden = !enabled || (location === 'memory' && c.useTargetMemory === true);
    const jumpTo: SettingsTab = location === 'paths' ? 'memory' : 'paths';
    const jumpLabel = c.text[jumpTo === 'memory' ? 'memorySettings' : 'pathLinkerGroup'];
    const scatter = enabled && c.useTargetMemory === false ? c.scatterFile : '';
    return html`
        <div class="linker-summary" data-linker-summary=${location} ?hidden=${hidden}>
            <div class="linker-context" aria-live="polite">
                <span class="context-label">${c.text.linkerSource}</span>
                <strong data-linker-mode>${enabled ? c.text[c.linkerMode] : ''}</strong>
                ${location === 'memory' ? html`<code data-linker-path ?hidden=${!scatter}>${scatter}</code>` : nothing}
            </div>
            <button class="icon-button section-link" type="button" data-settings-section=${jumpTo}
                title=${jumpLabel} aria-label=${jumpLabel}
                @click=${() => {
                    c.selectTab(jumpTo);
                    requestAnimationFrame(() => {
                        const target = document.querySelector<HTMLElement>(
                            jumpTo === 'paths' ? '#linker-paths-heading' : '.ku-nav-item[data-page-id="memory"]');
                        target?.focus();
                    });
                }}>
                <span class="codicon codicon-chevron-right" aria-hidden="true"></span>
            </button>
        </div>
    `;
}
