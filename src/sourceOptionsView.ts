import * as vscode from 'vscode';
import type { KeilControls } from './KeilProjectDocument';
import { sourcePanelData, type SourceOptionsInspection } from './sourceOptions';
import type { SourcePanelData } from './sourceOptionsProtocol';
import type { Language, TextKey } from './strings';
import { webviewDocument } from './webviewHtml';

type Text = (key: TextKey, value?: string) => string;

export function formatSourceOptionsInspection({ projectPath, target, group, file, editor }: SourceOptionsInspection, t: Text) {
    const field = (key: TextKey, value?: string) => value ? [`${t(key)}: ${value}`] : [];
    const list = (key: TextKey, items?: string[]) => items?.length ? [`${t(key)}:`, ...items.map(item => `  ${item}`)] : [];
    const controls = (options?: KeilControls, shared?: string, c251File = false) => {
        const include = c251File && options && !options.includePath.trim()
            ? t('sourceOptionsC251EmptyInclude') : options?.includePath;
        const rows = [...field('sourceOptionsCommonInclude', shared), ...field('includePath', include),
            ...field('defines', options?.define), ...field('undefines', options?.undefine),
            ...field('compilerArguments', options?.misc)];
        return rows.length ? rows : [t('sourceOptionsNotDeclared')];
    };
    const assemblerControls = (options?: KeilControls) => {
        const rows = [...field('assemblerIncludePath', options?.includePath), ...field('defines', options?.define),
            ...field('undefines', options?.undefine), ...field('compilerArguments', options?.misc)];
        return rows.length ? ['', t('sourceOptionsAssembler'), ...rows] : [];
    };
    const groupLabel = `${t('sourceOptionsGroup')} #${group.index + 1}: ${group.name}`;
    const rows = [
        `${t('project')}: ${projectPath}`, '',
        `${t('sourceOptionsTarget')}: ${target.name}`, `${t('toolchain')}: ${target.toolchain}`,
        ...controls(target.controls, target.projectIncludePath), ...assemblerControls(target.assemblerControls), '',
        groupLabel, ...controls(group.controls), ...assemblerControls(group.assemblerControls),
        ...(group.excluded ? [t('excluded')] : [])
    ];
    if (file) rows.push('', `${t('sourceOptionsFile')} #${file.index + 1}: ${file.name}`, file.path,
        ...controls(file.controls, undefined, target.product === 'C251'), ...assemblerControls(file.assemblerControls),
        ...(file.excluded ? [t('excluded')] : []));
    rows.push('', t('sourceOptionsProjection'));
    if (!editor) rows.push(t(file ? 'sourceOptionsNoProjection' : 'sourceOptionsPerFile'));
    else {
        rows.push(...field('project', editor.projectPath), ...field('target', editor.targetName));
        if (editor.group) {
            const { index, name, fileIndex } = editor.group;
            rows.push(`${t('sourceOptionsEditorGroup', `#${index + 1}`)}, ${t('sourceOptionsEditorFile', `#${fileIndex + 1}`)}: ${name}`);
        }
        const { configuration } = editor;
        rows.push(...list('includePath', configuration.includePath), ...list('defines', configuration.defines),
            ...field('sourceOptionsEditorCompiler', configuration.compilerPath), ...list('compilerArguments', configuration.compilerArgs),
            ...list('sourceOptionsEditorForced', configuration.forcedInclude), ...field('sourceOptionsEditorMode', configuration.intelliSenseMode),
            ...field('sourceOptionsEditorStandard', configuration.standard));
    }
    return `${rows.join('\n')}\n`;
}

export class SourceOptionsView implements vscode.Disposable {
    static readonly viewType = 'keilUtility.sourceOptions';
    private panel?: vscode.WebviewPanel;
    private current?: { data: SourcePanelData; inspection: SourceOptionsInspection; t: Text };
    private ready = false;
    private readonly scheme = 'keil-source-options';
    private readonly changed = new vscode.EventEmitter<vscode.Uri>();
    private readonly documents = new Map<string, string>();
    private readonly provider = vscode.workspace.registerTextDocumentContentProvider(this.scheme, {
        onDidChange: this.changed.event,
        provideTextDocumentContent: uri => this.documents.get(uri.path)
    });

    constructor(private readonly extensionUri: vscode.Uri) {}

    async show(inspection: SourceOptionsInspection, t: Text, language: Language = 'en') {
        if (!vscode.workspace.isTrusted) return this.showText(inspection, t);
        this.preview(inspection, t, language);
    }

    preview(inspection: SourceOptionsInspection, t: Text, language: Language = 'en') {
        const data = sourcePanelData(inspection, t, language);
        this.current = { data, inspection, t };
        const title = `${data.nav} · ${data.title}`;
        if (this.panel) {
            this.panel.title = title;
            this.panel.reveal();
            if (this.ready) void this.panel.webview.postMessage({ type: 'data', data });
            return;
        }
        const root = vscode.Uri.joinPath(this.extensionUri, 'out', 'webview');
        const panel = this.panel = vscode.window.createWebviewPanel(SourceOptionsView.viewType, title,
            vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [root] });
        panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'res', 'icon', 'keil-utility-muted.svg');
        panel.onDidDispose(() => {
            this.ready = false;
            this.panel = undefined;
            this.current = undefined;
        });
        panel.webview.onDidReceiveMessage(async (message: unknown) => {
            const current = this.current;
            if (!current || panel !== this.panel || !message || typeof message !== 'object') return;
            const { type, value } = message as { type?: unknown; value?: unknown };
            if (type === 'ready') {
                this.ready = true;
                await panel.webview.postMessage({ type: 'data', data: current.data });
                return;
            }
            if (!panel.visible || !this.ready) return;
            try {
                if (type === 'text') return await this.showText(current.inspection, current.t);
                if ((type !== 'copy' && type !== 'reveal') || typeof value !== 'string') return;
                if (!current.data.pages.some(page => page.sections.some(section =>
                    section.rows.some(row => row.value === value && (type === 'copy' || row.path))))) return;
                if (type === 'reveal') {
                    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(value));
                } else {
                    await vscode.env.clipboard.writeText(value);
                    await panel.webview.postMessage({ type: 'feedback', ok: true });
                }
            } catch {
                if (panel === this.panel) await panel.webview.postMessage({ type: 'feedback', ok: false });
            }
        });
        const uri = (...parts: string[]) => panel.webview.asWebviewUri(vscode.Uri.joinPath(root, ...parts)).toString();
        panel.webview.html = webviewDocument({
            cspSource: panel.webview.cspSource, title: data.nav, language,
            script: uri('source', 'index.js'), styles: [uri('source', 'index.css')],
            codicon: uri('assets', 'codicon.css')
        });
    }

    private async showText(inspection: SourceOptionsInspection, t: Text) {
        const uri = vscode.Uri.from({ scheme: this.scheme, path: `/${t('sourceOptionsTitle')}.txt` });
        this.documents.set(uri.path, formatSourceOptionsInspection(inspection, t));
        this.changed.fire(uri);
        const document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document, { preview: true, selection: new vscode.Range(0, 0, 0, 0) });
    }

    dispose() {
        this.panel?.dispose();
        this.provider.dispose();
        this.changed.dispose();
    }
}
