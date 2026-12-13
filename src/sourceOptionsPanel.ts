import { isAbsolute } from 'node:path';
import { ac6C, ac6Cpp, ac6Optimization, armOptimization } from './compilerOptions';
import type { SourceOptionsInspection } from './sourceOptions';
import type { SourceOptionPage, SourceOptionRow, SourcePanelData } from './sourceOptionsProtocol';
import type { Language, TextKey } from './strings';

type Text = (key: TextKey, value?: string) => string;

export function sourcePanelData(inspection: SourceOptionsInspection, t: Text, language: Language): SourcePanelData {
    const { projectPath, target, group, file, preview, editor } = inspection;
    const zh = language === 'zh-CN';
    const origins = {
        target: `${t('sourceOptionsTarget')} · ${target.name}`,
        group: `${t('sourceOptionsGroup')} #${group.index + 1} · ${group.name}`,
        file: file ? `${t('sourceOptionsFile')} #${file.index + 1} · ${file.name}` : '',
        environment: zh ? '工程与工具环境' : 'Project & tools'
    };
    const pages: SourceOptionPage[] = [];
    const page = (id: SourceOptionPage['id'], label: string): SourceOptionPage => {
        const result: SourceOptionPage = { id, label, sections: [], notes: [] };
        pages.push(result);
        return result;
    };
    const field = (key: TextKey, value?: string, path = false): SourceOptionRow[] =>
        value ? [{ label: t(key), value, path }] : [];
    const location = [
        ...field('sourceOptionsFile', file?.path, true), ...field('project', projectPath, true)
    ];
    if (preview && file) {
        const effective = page('effective', zh ? '生效选项' : 'Effective options');
        const { plan, unavailable, options } = preview;
        const cpp = /\.(?:cc|cpp|cxx|hpp|hh|hxx)$/i.test(file.path);
        if (unavailable) {
            effective.notes.push({
                duplicate: zh ? '该路径有多个条目，单文件编译会选用另一条目。' : 'Single-file compilation selects another entry for this path.',
                excluded: zh ? '此文件或分组已从构建中排除。' : 'This file or group is excluded from the build.',
                toolchain: zh ? '此工具链仅提供预处理配置预览。' : 'Only preprocessor settings are projected for this toolchain.',
                extension: zh ? '仅 C 和 C++ 源文件支持生成编译参数。' : 'Compiler arguments are available for C and C++ sources only.'
            }[unavailable]);
        } else if (plan && !plan.supported) {
            effective.notes.push((zh ? '无法生成单文件编译参数。' : 'No single-file compiler arguments. ') +
                (zh && cpp && options.useUlib?.value === '1' ? t('microLibCpp') : plan.reason));
        }
        if (preview.hasMisc) effective.notes.push(zh ? '附加参数可能覆盖下列设置。请对照原始声明与生成的参数。'
            : 'Additional arguments may override these settings. Check the declarations and generated arguments.');
        if (target.product === 'ARM' && /\.(?:c|cc|cpp|cxx|hpp|hh|hxx|h)$/i.test(file.path)) {
            const ac6 = target.toolchain === 'AC6';
            const rows: SourceOptionRow[] = [];
            const option = (key: string, label: TextKey, choices: readonly string[], fallback = t('compilerNotSet')) => {
                const entry = options[key];
                const value = !entry ? fallback : /^\d+$/.test(entry.value) && choices[Number(entry.value)] ||
                    t('compilerUnknownValue', entry.value);
                rows.push({ label: t(label), value, origin: entry ? origins[entry.origin] : undefined });
            };
            const toggle = [t('no'), t('yes'), t('compilerDefault')];
            const optimization = ac6 ? ac6Optimization : armOptimization;
            option('Optim', 'compilerOptimization', [ac6 ? t('compilerDefault') : '-O2', ...optimization.slice(1)]);
            if (ac6) {
                if (cpp) option('v6LangP', 'compilerLanguageCpp', ['gnu++14', ...ac6Cpp.slice(1)]);
                else option('v6Lang', 'compilerLanguageC', [t('compilerDefault'), ...ac6C.slice(1)]);
            } else {
                option('oTime', 'compilerPriority', ['-Ospace', '-Otime', t('compilerDefault')]);
                if (cpp) rows.push({ label: t('compilerLanguageCpp'), value: '--cpp' });
                else {
                    option('uC99', 'compilerLanguageC', ['C90', 'C99', t('compilerDefault')], 'C99');
                    option('uGnu', 'compilerGnu', toggle);
                }
            }
            option('wLevel', 'compilerWarnings', [t('compilerUnspecified'), t('compilerNoWarnings'), t('compilerAllWarnings'),
                ...(ac6 ? [t('compilerAc5Warnings'), t('compilerMisraWarnings')] : [])]);
            if (ac6) option('v6WtE', 'compilerWarningsAsErrors', toggle);
            option('useUlib', 'compilerMicroLib', toggle);
            effective.sections.push({ title: t('sourceOptionsCompiler'), rows });
        }
        effective.sections.push({ title: zh ? '文件与工程' : 'File & project', rows: location });
        const entries = (label: TextKey, values: typeof preview.includes, path = false) => {
            if (values.length) effective.sections.push({ title: `${t(label)} · ${values.length}`,
                rows: values.map(({ value, origin }) => ({ value, origin: origins[origin], path })) });
        };
        entries('defines', preview.defines);
        entries('undefines', preview.undefines);
        entries('includePath', preview.includes, true);
        if (plan?.supported) effective.sections.push({
            title: zh ? '单文件编译参数预览' : 'Single-file compilation preview',
            rows: [...field('sourceOptionsEditorCompiler', plan.executable, true),
                { label: zh ? '工作目录' : 'Working directory', value: plan.cwd, path: true },
                ...field('compilerArguments', plan.args.join('\n'))]
        });
    }
    const declarations = page('declarations', zh ? '原始声明' : 'Declarations');
    declarations.sections.push({ title: zh ? '文件与工程' : 'File & project', rows: location });
    for (const scope of ['target', 'group', 'file'] as const) {
        const source = inspection[scope];
        if (!source) continue;
        const controls = source.controls;
        const assembler = source.assemblerControls;
        const include = scope === 'file' && target.product === 'C251' && controls && !controls.includePath.trim()
            ? t('sourceOptionsC251EmptyInclude') : controls?.includePath;
        const rows = [
            ...field('sourceOptionsCommonInclude', scope === 'target' ? target.projectIncludePath : undefined),
            ...field('includePath', include), ...field('defines', controls?.define),
            ...field('undefines', controls?.undefine), ...field('compilerArguments', controls?.misc),
            ...Object.entries(controls?.native ?? {}).map(([label, value]) => ({ label, value }))
        ];
        if (scope === 'target' && preview?.options.useUlib) rows.push({ label: 'useUlib', value: preview.options.useUlib.value });
        if (!rows.length) rows.push({ value: t('sourceOptionsNotDeclared') });
        if ('excluded' in source && source.excluded) rows.push({ value: t('excluded') });
        declarations.sections.push({ title: origins[scope], rows });
        if (assembler) {
            const rows = [...field('assemblerIncludePath', assembler.includePath), ...field('defines', assembler.define),
                ...field('undefines', assembler.undefine), ...field('compilerArguments', assembler.misc)];
            if (rows.length) declarations.sections.push({ title: `${origins[scope]} · ${t('sourceOptionsAssembler')}`, rows });
        }
    }
    const projection = page('editor', 'IntelliSense');
    if (!editor) projection.notes.push(t(file ? 'sourceOptionsNoProjection' : 'sourceOptionsPerFile'));
    else {
        const { configuration: config, group: owner } = editor;
        const rows = [...field('project', editor.projectPath, true), ...field('target', editor.targetName),
            ...field('sourceOptionsGroup', owner && `#${owner.index + 1} ${owner.name} · ${t('sourceOptionsEditorFile', `#${owner.fileIndex + 1}`)}`),
            ...field('sourceOptionsEditorCompiler', config.compilerPath, true),
            ...field('sourceOptionsEditorMode', config.intelliSenseMode), ...field('sourceOptionsEditorStandard', config.standard),
            ...field('compilerArguments', config.compilerArgs?.join('\n'))];
        projection.sections.push({ title: t('sourceOptionsProjection'), rows });
        for (const [key, entries, path] of [['includePath', config.includePath, true], ['defines', config.defines, false],
            ['sourceOptionsEditorForced', config.forcedInclude, true]] as const) {
            if (entries?.length) projection.sections.push({ title: t(key), rows: entries.map(value => ({ value, path })) });
        }
    }
    for (const { sections } of pages) for (const { rows } of sections) for (const row of rows) {
        if (row.path && (!isAbsolute(row.value) || /^[\\/]{2}|[\u0000-\u001f"<>|?*$%]/.test(row.value))) row.path = false;
    }
    return {
        title: file?.name ?? group.name, subtitle: [origins.target, origins.group].join(' / '), toolchain: target.toolchain, pages,
        copy: zh ? '复制' : 'Copy', reveal: zh ? '在文件管理器中显示' : 'Reveal in file manager',
        copied: zh ? '已复制' : 'Copied', failure: zh ? '操作失败' : 'Action failed',
        nav: t('sourceOptionsTitle'), text: zh ? '打开文本报告' : 'Open text report'
    };
}
