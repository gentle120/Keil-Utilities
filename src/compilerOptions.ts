import type { KeilControls, KeilTarget } from './KeilProjectDocument';

// Index zero selects the µVision default for that option.
export const armOptimization = ['', '-O0', '-O1', '-O2', '-O3'] as const;
export const ac6Optimization = [...armOptimization, '-Ofast', '-Os', '-Oz'] as const;
export const ac6C = ['', 'c90', 'gnu90', 'c99', 'gnu99', 'c11', 'gnu11'] as const;
export const ac6Cpp = ['', 'c++98', 'gnu++98', 'c++11', 'gnu++11', 'c++03', 'c++14', 'gnu++14', 'c++17', 'gnu++17'] as const;

// The order matches Cads in the µVision project schema. Zero inherits an enum, two inherits a switch.
export const armInheritedSwitches: Readonly<Record<string, string>> = {
    interw: '2', Optim: '0', oTime: '2', SplitLS: '2', OneElfS: '2', Strict: '2', EnumInt: '2', PlainCh: '2',
    Ropi: '2', Rwpi: '2', wLevel: '0', uThumb: '2', uSurpInc: '2', uC99: '2', uGnu: '2', useXO: '2',
    v6Lang: '0', v6LangP: '0', vShortEn: '2', vShortWch: '2', v6Lto: '2', v6WtE: '2', v6Rtti: '2'
};

/** Respect the same group and file inheritance markers as the native compilation command. */
export function editorStandard(target: KeilTarget, cpp: boolean, overrides: (KeilControls | undefined)[] = []): string | undefined {
    const read = (key: string) => {
        let setting = target.controls?.native?.[key];
        for (const controls of overrides) {
            const next = controls?.native?.[key];
            if (next !== undefined && next !== armInheritedSwitches[key]) setting = next;
        }
        return setting;
    };
    if (target.toolchain === 'AC6') {
        const standards = cpp ? ac6Cpp : ac6C;
        const raw = read(cpp ? 'v6LangP' : 'v6Lang');
        if (cpp && raw === '0') return 'gnu++14';
        const standard = standards[Number(raw)];
        // cpptools uses c89/gnu89 for the ISO C90 dialect.
        return standard?.replace(/90$/, '89') || undefined;
    }
    if (target.toolchain === 'AC5') {
        if (cpp) return 'c++03';
        const mode = read('uC99');
        if (mode === '1' || mode === '0') return `${read('uGnu') === '1' ? 'gnu' : 'c'}${mode === '1' ? '99' : '89'}`;
    }
    return;
}

/** Warning groups from the response files produced by µVision 5.43 with Arm Compiler 6.24. */
export function ac6WarningFlags(level: string): string[] | undefined {
    if (level === '0') return [];
    if (level === '1') return ['-w'];
    if (!['2', '3', '4'].includes(level)) return;
    return [
        ...(level === '2' ? ['-Wall', '-Wextra'] : []),
        '-Wno-packed',
        ...(level === '2' ? [] : ['-Wno-missing-variable-declarations', '-Wno-missing-prototypes',
            '-Wno-missing-noreturn', '-Wno-sign-conversion', '-Wno-nonportable-include-path']),
        '-Wno-reserved-id-macro', '-Wno-unused-macros', '-Wno-documentation-unknown-command', '-Wno-documentation',
        '-Wno-license-management', '-Wno-parentheses-equality', '-Wno-reserved-identifier',
        ...(level === '4' ? ['-Wno-covered-switch-default', '-Wno-unreachable-code-break'] : [])
    ];
}
