import { dirname } from 'node:path';
import { keilPathKey, targetSourceEntry, type KeilControls, type KeilProjectDocument, type KeilTarget } from './KeilProjectDocument';
import { nativeSourceProjection, projectedControls, type EditorEnvironment, type SourceConfigurationProjection } from './intellisense';
import { planSingleFileCompile, type SingleFileCompilePlan } from './buildWorkflows';
import { armInheritedSwitches } from './compilerOptions';
export { sourcePanelData } from './sourceOptionsPanel';

export interface SourceOptionsReference {
    group: number;
    file?: number;
}

export interface EditorSourceProjection extends SourceConfigurationProjection {
    projectPath: string;
    targetName: string;
}

interface Declaration {
    name: string;
    controls?: Readonly<KeilControls>;
}

type SourceDeclaration = Declaration & { assemblerControls?: Readonly<KeilControls> };
type NativeRow = SourceDeclaration & { index: number; excluded?: true };

export interface SourceOptionsInspection {
    projectPath: string;
    target: Declaration & Pick<KeilTarget, 'product' | 'toolchain' | 'projectIncludePath'> & {
        assemblerControls?: Readonly<KeilControls>;
    };
    group: NativeRow;
    file?: NativeRow & { path: string };
    editor?: EditorSourceProjection;
    preview?: FilePreview;
}

type Origin = 'target' | 'group' | 'file' | 'environment';
interface OptionValue { origin: Origin; value: string }
interface FilePreview {
    options: Record<string, OptionValue>;
    includes: OptionValue[];
    defines: OptionValue[];
    undefines: OptionValue[];
    hasMisc: boolean;
    plan?: SingleFileCompilePlan;
    unavailable?: 'duplicate' | 'excluded' | 'toolchain' | 'extension';
}

function previewFile(projectPath: string, target: KeilTarget, group: KeilTarget['groups'][number],
    file: typeof group.files[number], environment: EditorEnvironment): FilePreview {
    const root = dirname(projectPath);
    const arm = target.product === 'ARM';
    const options: FilePreview['options'] = {};
    const paths = new Map<string, Origin>([[keilPathKey(root), 'environment']]);
    const macros = new Map<string, Origin>();
    const macroName = (value: string) => /^[A-Za-z_]\w*/.exec(value)?.[0] ?? value;
    const microLib = target.nativeArmOptions?.useUlib;
    if (arm && microLib !== undefined) {
        options.useUlib = { origin: 'target', value: microLib };
        if (microLib === '1') macros.set('__MICROLIB', 'target');
    }
    const scopes = { target, group, file };
    for (const origin of ['target', 'group', 'file'] as const) {
        const { controls } = scopes[origin];
        if (arm) for (const [key, value] of Object.entries(controls?.native ?? {})) {
            if (!Object.hasOwn(armInheritedSwitches, key)) continue;
            if (origin !== 'target' && value === armInheritedSwitches[key]) continue;
            options[key] = { origin, value };
        }
        const projected = projectedControls(root, controls, arm);
        for (const { value } of projected.defines) macros.set(macroName(value), origin);
        const replaced = target.product === 'C251' && origin === 'group' && file.controls;
        for (const path of replaced ? projected.argumentPaths : projected.paths) {
            const key = keilPathKey(path);
            if (!paths.has(key)) paths.set(key, origin);
        }
    }
    if (target.projectIncludePath) {
        const common = projectedControls(root, { includePath: target.projectIncludePath, define: '', undefine: '' }, arm);
        for (const path of common.paths) if (!paths.has(keilPathKey(path))) paths.set(keilPathKey(path), 'target');
    }
    // Native compilation resolves a path to the first enabled row. Keep a
    // different selected row inspectable without promising its build command.
    const selected = targetSourceEntry(target, file.path);
    const duplicate = selected?.file !== file || selected.group !== group;
    const scoped = duplicate ? { ...target, groups: [{ ...group, files: [file] }] } : target;
    const projected = nativeSourceProjection(root, scoped, file.path, environment);
    const macro = (value: string): OptionValue => ({ value, origin: macros.get(macroName(value)) ?? 'environment' });
    const preview: FilePreview = {
        options,
        includes: (projected?.configuration.includePath ?? []).map(value => ({
            value, origin: paths.get(keilPathKey(value)) ?? 'environment'
        })),
        defines: (projected?.configuration.defines ?? []).map(macro),
        undefines: [...projected?.undefinedNames ?? []].map(macro),
        hasMisc: Object.values(scopes).some(scope => !!scope.controls?.misc?.trim())
    };
    if (group.excluded || file.excluded) preview.unavailable = 'excluded';
    else if (duplicate) preview.unavailable = 'duplicate';
    else if (!arm) preview.unavailable = 'toolchain';
    else if (!/\.(?:c|cc|cpp|cxx)$/i.test(file.path)) preview.unavailable = 'extension';
    else preview.plan = planSingleFileCompile({ projectPath, target, sourcePath: file.path, environment });
    return preview;
}

function nativeRow<T>(rows: readonly T[], index: number): T | undefined {
    return Number.isSafeInteger(index) && index >= 0 ? rows[index] : undefined;
}

function declaration(row: Declaration): Declaration {
    return { name: row.name, ...(row.controls && { controls: { ...row.controls } }) };
}

function sourceDeclaration(row: KeilTarget['groups'][number] | KeilTarget['groups'][number]['files'][number]): SourceDeclaration {
    return {
        ...declaration(row),
        ...(row.assemblerControls && { assemblerControls: { ...row.assemblerControls } })
    };
}

export function inspectSourceOptions(project: KeilProjectDocument, target: KeilTarget, reference: SourceOptionsReference,
    resolveEditor: (path: string) => EditorSourceProjection | undefined,
    environment?: EditorEnvironment): SourceOptionsInspection | undefined {
    const group = nativeRow(target.groups, reference.group);
    if (!group) return;
    const { product, toolchain, projectIncludePath } = target;
    const scoped: SourceOptionsInspection = {
        projectPath: project.path,
        target: {
            ...declaration(target), product, toolchain,
            ...(projectIncludePath !== undefined && { projectIncludePath }),
            ...(target.assemblerControls && { assemblerControls: { ...target.assemblerControls } })
        },
        group: {
            ...sourceDeclaration(group), index: reference.group,
            ...(group.excluded && { excluded: group.excluded })
        }
    };
    if (reference.file === undefined) return scoped;
    const file = nativeRow(group.files, reference.file);
    if (!file) return;
    const editor = resolveEditor(file.path);
    return {
        ...scoped,
        file: {
            ...sourceDeclaration(file), index: reference.file, path: file.path,
            ...(file.excluded && { excluded: file.excluded })
        },
        ...(editor && { editor }),
        ...(environment && { preview: previewFile(project.path, target, group, file, environment) })
    };
}
