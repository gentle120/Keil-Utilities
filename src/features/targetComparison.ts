import { relative } from 'path';
import { armTargetCompilerKeys, type KeilControls, type KeilTarget } from '../KeilProjectDocument';
import type { TextKey } from '../strings';

type Text = (key: TextKey) => string;
type Field = { label: string; value: string };
export interface TargetDifference { label: string; left?: string; right?: string; }

/** The declaration order inside a search path or macro list matters. File order does not. */
function settings(root: string, target: KeilTarget, t: Text): Map<string, Field> {
    const fields = new Map<string, Field>();
    const compilerFields = target.native.compiler ?? [];
    const compilerKeys = new Set(compilerFields.map(field => field.id.slice(target.toolchain.length + 1)));
    const add = (scope: string, key: TextKey, value?: string | boolean, id: string = key) => {
        if (value === undefined) return;
        const label = [scope, t(key)].filter(Boolean).join(' / ');
        fields.set(JSON.stringify([scope, id]), {
            label, value: typeof value === 'boolean' ? t(value ? 'yes' : 'no') : value
        });
    };
    const controls = (scope: string, options?: KeilControls) => {
        if (!options) return;
        add(scope, 'defines', options.define);
        add(scope, 'undefines', options.undefine);
        add(scope, 'includePath', options.includePath);
        add(scope, 'compilerArguments', options.misc);
        for (const [key, value] of Object.entries(options.native ?? {})) {
            if (options === target.controls && compilerKeys.has(key)) continue;
            add(`${scope} / ${key}`, 'compilerOptions', value);
        }
    };
    add('', 'device', target.device);
    add('', 'toolchain', [target.toolchain, target.compilerVersion, target.compilerFolder].filter(Boolean).join(' · '));
    add('', 'targetCpu', target.cpu);
    add('AdsCpuType', 'targetCpu', target.armCpu);
    for (const key of armTargetCompilerKeys) {
        add(key === 'useUlib' ? 'MicroLIB (useUlib)' : key, 'compilerOptions', target.nativeArmOptions?.[key]);
    }
    add('', 'outputDirectory', target.output?.directory);
    add('', 'outputName', target.output?.name);
    add('', 'hex', target.output?.hex);
    add('', 'targetExecutable', !target.executableDisabled);
    add('', 'sourceOptionsCommonInclude', target.projectIncludePath);
    controls(t('compilerOptions'), target.controls);
    controls(t('sourceOptionsAssembler'), target.assemblerControls);
    const native = target.native;
    for (const field of compilerFields) {
        // useUlib already has a target-level row, even when Cads is missing.
        if (field.label === 'compilerMicroLib' || field.value === '') continue;
        const choice = field.choices?.find(item => item.value === field.value)?.label;
        const value = choice?.startsWith('compiler') ? t(choice as TextKey)
            : field.id === 'AC6-Optim' && field.value === '8' ? '-Omax' : choice ?? field.value;
        add(t('compilerOptions'), field.label, value);
    }
    for (const field of [...native.paths, ...native.commands]) {
        add('', field.label, field.value, field.id);
    }
    for (const bank of native.memory) {
        for (const field of bank.fields) {
            add(bank.name ?? t('memorySettings'), field.label,
                field.choices?.find(choice => choice.value === field.value)?.label ?? field.value, field.id);
        }
    }
    const occurrences = new Map<string, number>();
    function unique(scope: string) {
        const n = (occurrences.get(scope) ?? 0) + 1;
        occurrences.set(scope, n);
        return n === 1 ? scope : `${scope} (#${n})`;
    }
    const groups: KeilTarget['groups'] = [...target.groups, ...(target.rte?.length ? [{ name: 'RTE', files: target.rte }] : [])];
    for (const group of groups) {
        const scope = unique(`${t('sourceOptionsGroup')} / ${group.name}`);
        add(scope, 'build', t(group.excluded ? 'excluded' : 'targetIncluded'));
        controls(scope, group.controls);
        controls(`${scope} / ${t('sourceOptionsAssembler')}`, group.assemblerControls);
        for (const file of group.files) {
            const path = relative(root, file.path).replaceAll('\\', '/');
            const name = unique(`${scope} / ${path}`);
            add(name, 'build', t(file.excluded ? 'excluded' : 'targetIncluded'));
            controls(name, file.controls);
            controls(`${name} / ${t('sourceOptionsAssembler')}`, file.assemblerControls);
        }
    }
    return fields;
}

export function compareTargets(root: string, left: KeilTarget, right: KeilTarget, t: Text): TargetDifference[] {
    const before = settings(root, left, t);
    const after = settings(root, right, t);
    const diff: TargetDifference[] = [];
    for (const key of new Set([...before.keys(), ...after.keys()])) {
        const a = before.get(key);
        const b = after.get(key);
        if (a?.value !== b?.value) diff.push({ label: (a ?? b)!.label, left: a?.value, right: b?.value });
    }
    return diff;
}
