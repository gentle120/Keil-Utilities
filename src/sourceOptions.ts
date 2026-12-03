import type { KeilControls, KeilProjectDocument, KeilTarget } from './KeilProjectDocument';
import type { SourceConfigurationProjection } from './intellisense';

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
    resolveEditor: (path: string) => EditorSourceProjection | undefined): SourceOptionsInspection | undefined {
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
        ...(editor && { editor })
    };
}
