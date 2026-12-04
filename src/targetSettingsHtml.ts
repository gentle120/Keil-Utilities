import type { TextKey } from './strings';

export function targetSettingsHtml({ nonce, source, css, panelCss, baseCss, js, textJs, saveIcon, undoIcon, folderOpenIcon, folderPlusIcon, chevronIcon }: {
    nonce: string; source: string; css: string; panelCss: string; baseCss: string; js: string; textJs: string;
    saveIcon: string; undoIcon: string; folderOpenIcon: string; folderPlusIcon: string; chevronIcon: string;
}): string {
    const revert = `<button class="icon-button field-revert" type="button" data-tip="revert" hidden>
                    <i class="undo-icon" aria-hidden="true"></i>
                </button>`;
    const field = (name: string, label: TextKey, hint: TextKey, control: string, wide = false) => `
            <div class="field${wide ? ' wide' : ''}" data-field="${name}">
                <div class="field-heading"><label for="${name}" data-text="${label}"></label>${revert}</div>
                <p class="hint" id="${name}-hint" data-text="${hint}"></p>
                ${control}
            </div>`;
    const textarea = (name: string, rows: number, wrap = '') =>
        `<textarea id="${name}" name="${name}" aria-describedby="${name}-hint" rows="${rows}" spellcheck="false"${wrap}></textarea>`;
    const input = (name: string, required = '') =>
        `<input id="${name}" name="${name}" aria-describedby="${name}-hint" type="text" spellcheck="false"${required}>`;
    const browse = (name: string, icon: string) =>
        `<button type="button" class="icon-button path-browse" data-browse="${name}"><i class="${icon}" aria-hidden="true"></i></button>`;
    const preview = (name: string) => `<div class="path-preview" id="${name}-preview" data-path-preview="${name}" hidden></div>`;
    const pathGroup = (id: string, title: TextKey, content = '') => `
                    <div class="settings-group" role="group" aria-labelledby="${id}-heading">
                        <h2 id="${id}-heading" data-text="${title}"${id === 'linker-paths' ? ' tabindex="-1"' : ''}></h2>
                        ${content}<div id="${id}"></div>
                    </div>`;
    const linkerSummary = (tab: 'paths' | 'memory', label: TextKey) => `
                    <div class="linker-summary" data-linker-summary="${tab}" hidden>
                        <div class="linker-context" aria-live="polite">
                            <span class="context-label" data-text="linkerSource"></span>
                            <strong data-linker-mode></strong>
                            ${tab === 'paths' ? '<code data-linker-path hidden></code>' : ''}
                        </div>
                        <button class="icon-button section-link" type="button" data-settings-section="${tab}" data-tip="${label}"
                            ${tab === 'paths' ? 'data-settings-target="linker-paths-heading"' : ''}>
                            <i class="chevron-icon" aria-hidden="true"></i>
                        </button>
                    </div>`;
    return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${source} data:; style-src ${source} 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">html, body { background: var(--vscode-editor-background); color: var(--vscode-foreground); } body { margin: 0; }</style>
<link rel="stylesheet" href="${baseCss}">
<link rel="stylesheet" href="${panelCss}">
    <link rel="stylesheet" href="${css}">
<style nonce="${nonce}">
    .save-icon { mask: url("${saveIcon}") center / contain no-repeat; }
    .undo-icon { mask: url("${undoIcon}") center / contain no-repeat; }
    .folder-open-icon { mask: url("${folderOpenIcon}") center / contain no-repeat; }
    .folder-plus-icon { mask: url("${folderPlusIcon}") center / contain no-repeat; }
    .chevron-icon { mask: url("${chevronIcon}") center / contain no-repeat; }
</style>
<script nonce="${nonce}" src="${textJs}" defer></script>
<script nonce="${nonce}" src="${js}" defer></script>
</head><body><main hidden class="ku-shell">
    <form novalidate>
        <div class="settings-scroll">
            <div class="container ku-page">
                <header class="page-header ku-panel-header">
                    <div class="ku-title-wrap">
                        <p id="project" class="ku-eyebrow"></p>
                        <h1 id="target" class="page-title"></h1>
                        <p id="metadata" class="page-subtitle"></p>
                    </div>
                    <div class="ku-header-actions">
                        <span id="settings-status" class="status status-info" hidden></span>
                    </div>
                </header>
                <div id="disk-change" hidden>
                    <span id="disk-change-message" role="status"></span>
                    <button id="reload" class="secondary" type="button" data-text="reloadSettings"></button>
                </div>
                <div class="settings-tabs ku-tabbar" role="tablist" aria-label="Target options" data-aria="targetSettings">
                    ${([['compiler', 'compilerOptions'], ['paths', 'pathSettings'], ['memory', 'memorySettings'],
                        ['output', 'outputOptions']] as const).map(([id, label]) =>
                        `<button id="${id}-tab" class="ku-tab" type="button" role="tab" aria-controls="${id}" aria-selected="false" tabindex="-1" data-text="${label}"></button>`).join('')}
                </div>
                <section id="compiler" role="tabpanel" aria-labelledby="compiler-tab" class="ku-card" hidden>
                    <div class="fields">${field('define', 'defines', 'definesHint', textarea('define', 3))
                        }${field('undefine', 'undefines', 'definesHint', textarea('undefine', 3))
                        }${field('misc', 'compilerArguments', 'compilerArgumentsHint', textarea('misc', 2), true)}
                    </div>
                </section>
                <section id="output" role="tabpanel" aria-labelledby="output-tab" class="ku-card" hidden>
                    <div class="fields">${field('directory', 'outputDirectory', 'outputDirectoryHint',
                        `<div class="path-control">${input('directory')}${browse('directory', 'folder-open-icon')}</div>${preview('directory')}`)
                        }${field('name', 'outputName', 'outputNameHint', input('name', ' required'))}
                        <div id="output-paths"></div>
                        <p class="field-note" data-text="outputListingHint"></p>
                        <div id="build-commands"></div>
                        <div class="field" data-field="hex">
                            <div class="field-heading">
                                <div class="check"><input id="hex" name="hex" type="checkbox"><label for="hex" data-text="hex"></label></div>
                                ${revert}
                            </div>
                        </div>
                    </div>
                </section>
                <section id="paths" role="tabpanel" aria-labelledby="paths-tab" class="ku-card" hidden>
                    ${pathGroup('search-paths', 'pathSearchGroup', field('includePath', 'includePath', 'includePathHint',
                        `<div class="path-control path-list">${textarea('includePath', 3, ' wrap="off"')}${browse('includePath', 'folder-plus-icon')}</div>${preview('includePath')}`))}
                    ${pathGroup('linker-paths', 'pathLinkerGroup', linkerSummary('memory', 'memorySettings'))}
                </section>
                <section id="memory" role="tabpanel" aria-labelledby="memory-tab" class="ku-card" hidden>
                    <div id="memory-options" class="fields"></div>
                    ${linkerSummary('paths', 'pathLinkerGroup')}
                    <p class="inactive-note" id="target-memory-inactive" data-text="linkerInactiveMemory" hidden></p>
                    <p class="hint" id="memory-hint" data-text="memoryHint"></p>
                    <div id="memory-fields"></div>
                </section>
            </div>
        </div>
        <footer>
            <div class="save-controls">
                <button id="save" type="submit" title="Ctrl+S" aria-keyshortcuts="Control+S"><i class="save-icon" aria-hidden="true"></i><span data-text="saveOptions"></span><kbd aria-hidden="true">Ctrl+S</kbd></button>
                <button id="revert-all" class="icon-button" type="button" data-tip="revertAll"><i class="undo-icon" aria-hidden="true"></i></button>
                <span id="dirty" aria-live="polite" hidden></span>
                <span id="result" role="status"></span>
            </div>
        </footer>
    </form>
</main></body></html>`;
}
