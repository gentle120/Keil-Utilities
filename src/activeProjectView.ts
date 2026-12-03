import * as vscode from 'vscode';

export interface ExplorerAction {
    command: string;
    title: string;
}

export interface ExplorerNode {
    id: string;
    parentId?: string;
    label: string;
    description?: string;
    tooltip?: string;
    context: string;
    icon: string;
    collapsible: 'none' | 'collapsed' | 'expanded';
    path?: string;
    ref?: string;
    revision: number;
    action?: string;
    actions: ExplorerAction[];
}

export interface ExplorerToolbar {
    command: string;
    title: string;
    icon: string;
}

export interface ExplorerModel {
    title: string;
    subtitle: string;
    message?: string;
    revision: number;
    nodes: ExplorerNode[];
    toolbar: ExplorerToolbar[];
}

export interface ExplorerDelegate {
    model(): ExplorerModel;
    create(node: ExplorerNode, kind: 'file' | 'folder', name: string): Promise<boolean>;
    action(node: ExplorerNode | undefined, command: string): Promise<boolean | undefined>;
    select(node: ExplorerNode | undefined): void;
}

/**
 * A webview-based replacement for the native active-project TreeView. VS Code's
 * TreeView API has no inline rename/create affordance; a webview is the only way
 * to render the Explorer-style row editor the extension needs.
 */
export class ActiveProjectView implements vscode.WebviewViewProvider, vscode.Disposable {
    private view?: vscode.WebviewView;
    private selected?: ExplorerNode;
    private pendingReveal?: string;

    constructor(private readonly delegate: ExplorerDelegate) {}

    resolveWebviewView(view: vscode.WebviewView): void {
        this.view = view;
        view.webview.options = { enableScripts: true };
        view.webview.html = this.html();
        view.onDidDispose(() => { if (this.view === view) this.view = undefined; });
        view.webview.onDidReceiveMessage(async message => {
            if (!message || typeof message !== 'object') return;
            const type = String((message as { type?: unknown }).type ?? '');
            const node = this.nodeFrom(message);
            if (type === 'ready') {
                this.postModel(this.pendingReveal);
                this.pendingReveal = undefined;
            } else if (type === 'refresh') {
                this.refresh();
            } else if (type === 'select') {
                this.selected = node;
                this.delegate.select(node);
            } else if (type === 'action') {
                const command = typeof (message as { command?: unknown }).command === 'string'
                    ? String((message as { command?: unknown }).command) : '';
                if (command) await this.delegate.action(node, command);
            } else if (type === 'create') {
                const kind = (message as { kind?: unknown }).kind === 'folder' ? 'folder' : 'file';
                const name = typeof (message as { name?: unknown }).name === 'string'
                    ? String((message as { name?: unknown }).name).trim() : '';
                if (node && name && await this.delegate.create(node, kind, name)) this.refresh();
            }
        });
    }

    private nodeFrom(message: unknown): ExplorerNode | undefined {
        const id = (message as { nodeId?: unknown }).nodeId;
        if (typeof id !== 'string') return undefined;
        return this.delegate.model().nodes.find(node => node.id === id);
    }

    refresh(): void {
        this.syncView();
        if (this.view) this.postModel();
    }

    private postModel(revealId?: string): void {
        const model = this.delegate.model();
        this.post({ type: 'model', model, revealId });
    }

    private syncView(): void {
        if (!this.view) return;
        const model = this.delegate.model();
        this.view.description = model.subtitle || undefined;
    }

    selectedNode(): ExplorerNode | undefined {
        return this.selected;
    }

    reveal(path: string): void {
        const model = this.delegate.model();
        const node = model.nodes.find(entry => entry.path && entry.path.toLowerCase() === path.toLowerCase());
        if (!node) return;
        this.pendingReveal = node.id;
        this.selected = node;
        this.post({ type: 'reveal', id: node.id });
    }

    private post(message: unknown): void {
        void this.view?.webview.postMessage(message);
    }

    dispose(): void {
        this.view = undefined;
    }

    private html(): string {
        const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
        return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
:root { color-scheme: light dark; }
html, body { height: 100%; }
body {
    margin: 0; padding: 0; overflow: hidden; font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size, 13px); color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
}
#shell { display: flex; flex-direction: column; height: 100vh; min-height: 0; }
.header { flex: 0 0 auto; padding: 8px 10px 6px; border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, transparent); }
.heading { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.subtitle { color: var(--vscode-descriptionForeground); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toolbar { display: flex; align-items: center; gap: 2px; margin-top: 6px; }
.tool {
    display: inline-flex; width: 22px; height: 22px; align-items: center; justify-content: center;
    border: 0; background: transparent; color: var(--vscode-icon-foreground); border-radius: 4px; cursor: pointer; padding: 0;
}
.tool:hover { background: var(--vscode-toolbar-hoverBackground); }
.tool svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.2; }
.spacer { flex: 1; }
#tree { flex: 1 1 auto; overflow: auto; padding: 4px 0 9px; min-height: 0; }
.row {
    display: flex; align-items: center; gap: 4px; min-height: 22px; padding: 0 10px 0 0;
    cursor: pointer; position: relative; white-space: nowrap; user-select: none;
}
.row:hover { background: var(--vscode-list-hoverBackground); }
.row.selected { background: var(--vscode-list-inactiveSelectionBackground); }
.row.focused { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.chevron { flex: 0 0 16px; width: 16px; height: 22px; display: inline-flex; align-items: center; justify-content: center; color: var(--vscode-icon-foreground); }
.chevron svg { width: 12px; height: 12px; fill: currentColor; stroke: none; transition: transform 80ms linear; }
.chevron.open svg { transform: rotate(90deg); }
.icon { flex: 0 0 16px; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; color: var(--vscode-symbolIcon-fileForeground, var(--vscode-icon-foreground)); }
.icon svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.15; stroke-linecap: round; stroke-linejoin: round; }
.label { overflow: hidden; text-overflow: ellipsis; }
.description { margin-left: 5px; color: var(--vscode-descriptionForeground); font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
.actions { display: none; position: absolute; right: 6px; top: 2px; height: 18px; align-items: center; gap: 1px; background: inherit; }
.row:hover .actions { display: flex; }
.action {
    display: inline-flex; width: 19px; height: 18px; align-items: center; justify-content: center;
    border: 0; border-radius: 3px; padding: 0; background: transparent; color: var(--vscode-icon-foreground); cursor: pointer;
}
.action:hover { background: var(--vscode-toolbar-hoverBackground); }
.action svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.2; }
.input-row { display: flex; align-items: center; gap: 4px; min-height: 24px; padding-right: 8px; }
.input-row .chevron, .input-row .icon { visibility: hidden; }
.input {
    flex: 1 1 auto; min-width: 40px; height: 20px; padding: 0 4px; font: inherit; color: var(--vscode-input-foreground);
    background: var(--vscode-input-background); border: 1px solid var(--vscode-focusBorder); outline: none; border-radius: 2px;
}
.menu {
    position: fixed; z-index: 10; min-width: 168px; padding: 4px 0; border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border));
    background: var(--vscode-menu-background, var(--vscode-editorWidget-background)); color: var(--vscode-menu-foreground, var(--vscode-foreground));
    box-shadow: 0 2px 8px var(--vscode-widget-shadow); border-radius: 4px; max-height: 70vh; overflow: auto;
}
.menu[hidden] { display: none; }
.menu-item { padding: 4px 12px; cursor: pointer; white-space: nowrap; }
.menu-item:hover { background: var(--vscode-menu-selectionBackground); color: var(--vscode-menu-selectionForeground); }
.menu-sep { height: 1px; margin: 4px 0; background: var(--vscode-menu-separatorBackground, var(--vscode-widget-border)); }
.empty { padding: 12px 14px; color: var(--vscode-descriptionForeground); }
.notice { margin: 6px 10px; color: var(--vscode-errorForeground); white-space: pre-wrap; font-size: 11px; }
</style>
</head>
<body>
<div id="shell">
  <div class="header">
    <div class="heading"><span class="title" id="title"></span><span class="subtitle" id="subtitle"></span></div>
    <div class="toolbar" id="toolbar"></div>
  </div>
  <div id="tree" role="tree" tabindex="0"></div>
  <div id="notice" class="notice" hidden></div>
</div>
<div id="menu" class="menu" role="menu" hidden></div>
<script nonce="${nonce}">
(function () {
    const vscode = acquireVsCodeApi();
    const tree = document.getElementById('tree');
    const title = document.getElementById('title');
    const subtitle = document.getElementById('subtitle');
    const toolbar = document.getElementById('toolbar');
    const menu = document.getElementById('menu');
    const notice = document.getElementById('notice');
    let nodes = [];
    let byId = new Map();
    let children = new Map();
    let expanded = new Set();
    let selectedId;
    let focusedId;
    let editing;
    let initialised = false;
    let modelRevision = -1;

    const chevron = '<svg viewBox="0 0 16 16"><path d="M6 4l4 4-4 4z"/></svg>';
    const icons = {
        folder: '<svg viewBox="0 0 16 16"><path d="M1.5 3.5h4l1.2 1.4h7.8v7.6h-13z"/></svg>',
        group: '<svg viewBox="0 0 16 16"><path d="M2 2.5h12v11H2z"/><path d="M5 2.5v11M11 2.5v11M2 6.2h12M2 9.8h12"/></svg>',
        file: '<svg viewBox="0 0 16 16"><path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/></svg>',
        chip: '<svg viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1"/><path d="M6 1.5v2M10 1.5v2M6 12.5v2M10 12.5v2M1.5 6h2M1.5 10h2M12.5 6h2M12.5 10h2"/></svg>',
        library: '<svg viewBox="0 0 16 16"><path d="M2 2.5h4v11H2zM6.5 2.5h4v11h-4zM11 3l3 10.2"/></svg>',
        output: '<svg viewBox="0 0 16 16"><path d="M2 5.5l6-3 6 3v5l-6 3-6-3z"/><path d="M2 5.5l6 3 6-3M8 8.5v5"/></svg>',
        warning: '<svg viewBox="0 0 16 16"><path d="M8 1.8l6.2 11.4H1.8z"/><path d="M8 5.5v4M8 11.5v.2"/></svg>',
        check: '<svg viewBox="0 0 16 16"><path d="M2.5 8.5l3.5 3.5 7.5-8"/></svg>',
        slash: '<svg viewBox="0 0 16 16"><path d="M3 13L13 3"/><circle cx="8" cy="8" r="6"/></svg>',
        plus: '<svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></svg>',
        folderPlus: '<svg viewBox="0 0 16 16"><path d="M1.5 3.5h4l1.2 1.4h7.8v7.6h-13z"/><path d="M8 7v4M6 9h4"/></svg>',
        pencil: '<svg viewBox="0 0 16 16"><path d="M3 13l1-3 7-7 3 3-7 7z"/><path d="M9.5 4.5l2 2"/></svg>',
        trash: '<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6 4.5V2.8h4v1.7M4.5 4.5l.7 9h5.6l.7-9"/></svg>',
        refresh: '<svg viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v3h-3"/></svg>',
        build: '<svg viewBox="0 0 16 16"><path d="M4 1.5h8v13H4z"/><path d="M6 4.5h4M6 7h4M6 9.5h4"/></svg>',
        flash: '<svg viewBox="0 0 16 16"><path d="M8 1.5v8M5 6l3 3.5L11 6M2.5 11v2.5h11V11"/></svg>',
        debug: '<svg viewBox="0 0 16 16"><rect x="5" y="4" width="6" height="8" rx="3"/><path d="M8 2v2M3 6h2M11 6h2M3 10h2M11 10h2M5.5 13l1-1.5M10.5 13l-1-1.5"/></svg>',
        settings: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4"/></svg>'
    };

    function icon(name) { return icons[name] || icons.file; }
    function rowIndent(level) { return 8 + level * 12; }

    function applyModel(model) {
        nodes = Array.isArray(model.nodes) ? model.nodes : [];
        byId = new Map(nodes.map(node => [node.id, node]));
        children = new Map();
        for (const node of nodes) {
            const list = children.get(node.parentId) || [];
            list.push(node);
            children.set(node.parentId, list);
        }
        if (!initialised) {
            initialised = true;
            for (const node of nodes) if (node.collapsible === 'expanded') expanded.add(node.id);
        }
        if (selectedId && !byId.has(selectedId)) selectedId = undefined;
        modelRevision = model.revision;
        title.textContent = model.title || '';
        subtitle.textContent = model.subtitle || '';
        renderToolbar(model.toolbar || []);
        showNotice(model.message || '');
        render();
    }

    function renderToolbar(items) {
        toolbar.textContent = '';
        for (const item of items) {
            const button = document.createElement('button');
            button.className = 'tool';
            button.title = item.title;
            button.setAttribute('aria-label', item.title);
            button.innerHTML = icon(item.icon);
            button.addEventListener('click', event => {
                event.stopPropagation();
                vscode.postMessage({ type: 'action', command: item.command });
            });
            toolbar.appendChild(button);
        }
        const spacer = document.createElement('span');
        spacer.className = 'spacer';
        toolbar.appendChild(spacer);
        const refresh = document.createElement('button');
        refresh.className = 'tool';
        refresh.title = 'Refresh';
        refresh.setAttribute('aria-label', 'Refresh');
        refresh.innerHTML = icon('refresh');
        refresh.addEventListener('click', event => {
            event.stopPropagation();
            vscode.postMessage({ type: 'refresh' });
        });
        toolbar.appendChild(refresh);
        const collapse = document.createElement('button');
        collapse.className = 'tool';
        collapse.title = 'Collapse all';
        collapse.setAttribute('aria-label', 'Collapse all');
        collapse.textContent = '⌃';
        collapse.addEventListener('click', event => {
            event.stopPropagation();
            expanded.clear();
            render();
        });
        toolbar.appendChild(collapse);
    }

    function showNotice(text) {
        notice.textContent = text || '';
        notice.hidden = !text;
    }

    function render() {
        tree.textContent = '';
        const roots = children.get(undefined) || [];
        if (!roots.length) {
            const empty = document.createElement('div');
            empty.className = 'empty';
            empty.textContent = 'No active target';
            tree.appendChild(empty);
            return;
        }
        renderChildren(undefined, 0);
    }

    function renderChildren(parentId, level) {
        if (editing && editing.parentId === parentId) renderInput(parentId, level);
        for (const node of children.get(parentId) || []) {
            tree.appendChild(renderRow(node, level));
            if (node.collapsible !== 'none' && expanded.has(node.id)) renderChildren(node.id, level + 1);
        }
    }

    function renderRow(node, level) {
        const row = document.createElement('div');
        row.className = 'row' + (node.id === selectedId ? ' selected' : '') + (node.id === focusedId ? ' focused' : '');
        row.dataset.id = node.id;
        row.style.paddingLeft = rowIndent(level) + 'px';
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-level', String(level + 1));
        if (node.collapsible !== 'none') row.setAttribute('aria-expanded', expanded.has(node.id) ? 'true' : 'false');

        const twisty = document.createElement('span');
        twisty.className = 'chevron' + (expanded.has(node.id) ? ' open' : '');
        twisty.innerHTML = node.collapsible === 'none' ? '' : chevron;
        row.appendChild(twisty);

        const iconSpan = document.createElement('span');
        iconSpan.className = 'icon';
        iconSpan.innerHTML = icon(node.icon);
        row.appendChild(iconSpan);

        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = node.label;
        row.appendChild(label);
        if (node.description) {
            const description = document.createElement('span');
            description.className = 'description';
            description.textContent = node.description;
            row.appendChild(description);
        }
        if (node.tooltip) row.title = node.tooltip;

        const actions = document.createElement('span');
        actions.className = 'actions';
        if (/^source(Directory|Group)/.test(node.context)) {
            actions.appendChild(actionButton('plus', 'New File', () => startCreate(node.id, 'file')));
            actions.appendChild(actionButton('folderPlus', 'New Folder', () => startCreate(node.id, 'folder')));
        } else if (/^sourceFile/.test(node.context)) {
            actions.appendChild(actionButton('pencil', 'Rename', () => sendAction('renameFile', node)));
            actions.appendChild(actionButton('trash', 'Delete', () => sendAction('deleteFile', node)));
        }
        if (actions.childElementCount) row.appendChild(actions);

        twisty.addEventListener('click', event => {
            event.stopPropagation();
            toggle(node);
        });
        row.addEventListener('click', event => {
            event.stopPropagation();
            selectedId = node.id;
            focusedId = node.id;
            tree.focus();
            vscode.postMessage({ type: 'select', nodeId: node.id });
            if (node.collapsible === 'none' && node.action) sendAction(node.action, node);
            else render();
        });
        row.addEventListener('dblclick', event => {
            event.stopPropagation();
            if (node.collapsible !== 'none') toggle(node, true);
        });
        row.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            selectedId = node.id;
            vscode.postMessage({ type: 'select', nodeId: node.id });
            showMenu(event.clientX, event.clientY, node);
        });
        return row;
    }

    function actionButton(name, title, handler) {
        const button = document.createElement('button');
        button.className = 'action';
        button.title = title;
        button.setAttribute('aria-label', title);
        button.innerHTML = icons[name];
        button.addEventListener('click', event => {
            event.stopPropagation();
            handler();
        });
        return button;
    }

    function toggle(node, forceOpen) {
        if (node.collapsible === 'none') return;
        if (forceOpen === true) expanded.add(node.id);
        else if (forceOpen === false) expanded.delete(node.id);
        else if (expanded.has(node.id)) expanded.delete(node.id);
        else expanded.add(node.id);
        render();
    }

    function renderInput(parentId, level) {
        const row = document.createElement('div');
        row.className = 'input-row';
        row.style.paddingLeft = rowIndent(level) + 'px';
        const twisty = document.createElement('span');
        twisty.className = 'chevron';
        row.appendChild(twisty);
        const iconSpan = document.createElement('span');
        iconSpan.className = 'icon';
        iconSpan.innerHTML = icon('file');
        row.appendChild(iconSpan);
        const input = document.createElement('input');
        input.className = 'input';
        input.type = 'text';
        input.value = editing.kind === 'file' ? 'new.c' : 'NewFolder';
        input.setAttribute('aria-label', editing.kind === 'file' ? 'New file name' : 'New folder name');
        input.placeholder = editing.kind === 'file' ? 'new.c' : 'NewFolder';
        input.addEventListener('click', event => event.stopPropagation());
        input.addEventListener('keydown', event => {
            event.stopPropagation();
            if (event.key === 'Enter') {
                const name = input.value.trim();
                if (name) vscode.postMessage({ type: 'create', nodeId: parentId, kind: editing.kind, name });
                editing = undefined;
                render();
            } else if (event.key === 'Escape') {
                editing = undefined;
                render();
            }
        });
        input.addEventListener('blur', () => {
            if (!editing) return;
            const name = input.value.trim();
            if (name) vscode.postMessage({ type: 'create', nodeId: parentId, kind: editing.kind, name });
            editing = undefined;
            render();
        });
        row.appendChild(input);
        tree.appendChild(row);
        queueMicrotask(() => {
            input.focus();
            const dot = input.value.lastIndexOf('.');
            if (dot > 0) input.setSelectionRange(0, dot);
            else input.select();
        });
    }

    function startCreate(nodeId, kind) {
        const node = byId.get(nodeId);
        if (!node) return;
        expanded.add(nodeId);
        editing = { parentId: nodeId, kind };
        selectedId = nodeId;
        render();
        const row = tree.querySelector('[data-id="' + CSS.escape(nodeId) + '"]');
        if (row) row.scrollIntoView({ block: 'nearest' });
    }

    function sendAction(command, node) {
        hideMenu();
        vscode.postMessage({ type: 'action', command, nodeId: node ? node.id : undefined });
    }

    function showMenu(x, y, node) {
        menu.textContent = '';
        const items = [];
        for (const action of node.actions || []) {
            if (action.command === 'createFile' || action.command === 'createFolder') {
                items.push({ label: action.title, handler: () => startCreate(node.id, action.command === 'createFile' ? 'file' : 'folder') });
            } else {
                items.push({ label: action.title, handler: () => sendAction(action.command, node) });
            }
        }
        if (!items.length) {
            items.push({ label: 'No actions', handler: hideMenu });
        }
        for (const item of items) {
            if (item.separator) {
                const separator = document.createElement('div');
                separator.className = 'menu-sep';
                menu.appendChild(separator);
                continue;
            }
            const entry = document.createElement('div');
            entry.className = 'menu-item';
            entry.textContent = item.label;
            entry.addEventListener('click', event => {
                event.stopPropagation();
                hideMenu();
                item.handler();
            });
            menu.appendChild(entry);
        }
        menu.hidden = false;
        const bounds = menu.getBoundingClientRect();
        menu.style.left = Math.max(4, Math.min(x, window.innerWidth - bounds.width - 4)) + 'px';
        menu.style.top = Math.max(4, Math.min(y, window.innerHeight - bounds.height - 4)) + 'px';
    }

    function hideMenu() { menu.hidden = true; }

    function expandAncestors(node) {
        let current = node;
        while (current && current.parentId) {
            expanded.add(current.parentId);
            current = byId.get(current.parentId);
        }
    }

    tree.addEventListener('keydown', event => {
        if (!selectedId) return;
        const node = byId.get(selectedId);
        if (!node) return;
        if (event.key === 'ArrowRight' && node.collapsible !== 'none') {
            expanded.add(node.id); render(); event.preventDefault();
        } else if (event.key === 'ArrowLeft' && node.collapsible !== 'none') {
            expanded.delete(node.id); render(); event.preventDefault();
        } else if (event.key === 'Delete') {
            sendAction('deleteSelection', node); event.preventDefault();
        } else if (event.key === 'F2') {
            sendAction('renameSelection', node); event.preventDefault();
        } else if (event.key === 'Enter' && node.action) {
            sendAction(node.action, node); event.preventDefault();
        }
    });

    document.addEventListener('click', () => hideMenu());
    window.addEventListener('message', event => {
        const message = event.data;
        if (!message) return;
        if (message.type === 'model') {
            applyModel(message.model);
            if (message.revealId) reveal(message.revealId);
        } else if (message.type === 'reveal') {
            reveal(message.id);
        } else if (message.type === 'error') {
            showNotice(String(message.message || ''));
        }
    });

    function reveal(id) {
        const node = byId.get(id);
        if (!node) return;
        expandAncestors(node);
        expanded.add(id);
        selectedId = id;
        focusedId = id;
        render();
        const row = tree.querySelector('[data-id="' + CSS.escape(id) + '"]');
        if (row) row.scrollIntoView({ block: 'nearest' });
        tree.focus();
    }

    vscode.postMessage({ type: 'ready' });
}());
</script>
</body>
</html>`;
    }
}
