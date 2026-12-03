import * as vscode from 'vscode';
import type { KeilControls } from './KeilProjectDocument';
import type { SourceOptionsInspection } from './sourceOptions';
import type { TextKey } from './strings';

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
    private readonly scheme = 'keil-source-options';
    private readonly changed = new vscode.EventEmitter<vscode.Uri>();
    private readonly documents = new Map<string, string>();
    private readonly provider = vscode.workspace.registerTextDocumentContentProvider(this.scheme, {
        onDidChange: this.changed.event,
        provideTextDocumentContent: uri => this.documents.get(uri.path)
    });

    async show(inspection: SourceOptionsInspection, t: Text) {
        const uri = vscode.Uri.from({ scheme: this.scheme, path: `/${t('sourceOptionsTitle')}.txt` });
        this.documents.set(uri.path, formatSourceOptionsInspection(inspection, t));
        this.changed.fire(uri);
        const document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document, { preview: true, selection: new vscode.Range(0, 0, 0, 0) });
    }

    dispose() {
        this.provider.dispose();
        this.changed.dispose();
    }
}
