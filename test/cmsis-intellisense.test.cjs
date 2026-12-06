const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { resolveCmsisProjectConfiguration } = require('../out/src/cmsisIntellisense');
const { sourceProjection, targetConfiguration } = require('../out/src/intellisense');
const { planSingleFileCompile } = require('../out/src/buildWorkflows');

function projectXml(target = 'Acme123') {
    return `<Project><Targets><Target><TargetName>Debug</TargetName><TargetOption>
        <TargetCommonOption><Device>${target}</Device></TargetCommonOption><TargetArmAds/>
        </TargetOption><Groups/></Target></Targets><RTE><files>
        <file category="source" name="CMSIS/Core/Source/core.c">
            <instance index="0">RTE/CMSIS/core.c</instance>
            <component Cclass="CMSIS" Cgroup="Core"/>
            <package name="Acme_DFP" vendor="Acme" version="1.0.0"/>
            <targetInfos><targetInfo name="Debug"/></targetInfos>
        </file>
        <file category="header" name="Device/Include/device.h">
            <instance index="0">RTE/Device/Acme123/device.h</instance>
            <component Cclass="Device" Cgroup="Startup"/>
            <package name="Acme_DFP" vendor="Acme" version="1.0.0"/>
            <targetInfos><targetInfo name="Debug"/></targetInfos>
        </file>
        </files></RTE></Project>`;
}

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cmsis-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const projectPath = path.join(root, 'board.uvprojx');
    const packRoot = path.join(root, 'packs');
    const pdscDir = path.join(packRoot, 'Acme', 'Acme_DFP', '1.0.0');
    const rteTarget = path.join(root, 'RTE', '_Debug');
    const rteDevice = path.join(root, 'RTE', 'Device', 'Acme123');
    await fs.mkdir(rteTarget, { recursive: true });
    await fs.mkdir(rteDevice, { recursive: true });
    await fs.mkdir(path.join(pdscDir, 'Device', 'Include'), { recursive: true });
    await fs.mkdir(path.join(pdscDir, 'CMSIS', 'Include'), { recursive: true });
    await fs.writeFile(path.join(rteTarget, 'RTE_Components.h'), '#define RTE_CMSIS_CORE 1\n');
    await fs.writeFile(path.join(rteDevice, 'device.h'), '');
    await fs.writeFile(path.join(pdscDir, 'Device', 'Include', 'device.h'), '');
    await fs.writeFile(path.join(pdscDir, 'CMSIS', 'Include', 'core_cm3.h'), '');
    await fs.writeFile(path.join(pdscDir, 'Acme_DFP.pdsc'), `<?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE package PUBLIC "-//ARM//DTD CMSIS Pack//EN" "PACK.xsd">
        <package vendor="Acme" name="Acme_DFP" version="1.0.0">
        <devices><family Dfamily="Acme">
            <device Dname="Acme123"><compile define="ACME123_DEVICE"/></device>
            <device Dname="Other"><compile define="OTHER_DEVICE"/></device>
        </family></devices>
        <components><component Cclass="CMSIS" Cgroup="Core">
            <compile define="CMSIS_CORE" include="CMSIS/Include" condition="CMSIS_CORE_DEP"/>
            <files><file category="include" name="CMSIS/Include"/></files>
        </component><component Cclass="Device" Cgroup="Startup">
            <files><file category="header" name="Device/Include/device.h"/></files>
        </component><component Cclass="CMSIS" Cgroup="DSP">
            <compile define="CMSIS_DSP"/>
            <files><file category="include" name="CMSIS/Include"/></files>
        </component></components>
        <conditions><condition id="CMSIS_CORE_DEP"><require Cclass="CMSIS" Cgroup="DSP"/></condition></conditions>
    </package>`);
    await fs.writeFile(projectPath, projectXml());
    return { root, projectPath, packRoot, pdscDir };
}

test('CMSIS pack resolution projects matching device and RTE component controls', async t => {
    const fixtureData = await fixture(t);
    const result = await resolveCmsisProjectConfiguration(fixtureData.projectPath, 'Debug', [fixtureData.packRoot]);
    assert.deepEqual(result.defines.sort(), ['ACME123_DEVICE', 'CMSIS_CORE', 'CMSIS_DSP']);
    assert(result.includePath.includes(path.join(fixtureData.pdscDir, 'CMSIS', 'Include')));
    assert(result.includePath.includes(path.join(fixtureData.pdscDir, 'Device', 'Include')));
    assert(result.includePath.includes(path.join(fixtureData.root, 'RTE', '_Debug')));
    assert.deepEqual(result.forcedInclude, [path.join(fixtureData.root, 'RTE', '_Debug', 'RTE_Components.h')]);
    assert(result.defines.includes('CMSIS_DSP'), 'the PDSC component requirement is projected');
    assert.deepEqual(result.unresolved, []);
});

test('CMSIS fallback scan accepts vendor-prefixed pdsc names in nested pack layouts', async t => {
    const data = await fixture(t);
    const nestedRoot = path.join(data.root, 'nested-packs');
    const nestedDir = path.join(nestedRoot, 'extra', 'Acme', 'Acme_DFP', '1.0.0');
    await fs.mkdir(path.dirname(nestedDir), { recursive: true });
    await fs.rename(data.pdscDir, nestedDir);
    await fs.rename(path.join(nestedDir, 'Acme_DFP.pdsc'), path.join(nestedDir, 'Acme.Acme_DFP.pdsc'));

    const result = await resolveCmsisProjectConfiguration(data.projectPath, 'Debug', [nestedRoot]);
    assert.deepEqual(result.unresolved, []);
    assert(result.includePath.includes(path.join(nestedDir, 'CMSIS', 'Include')));
    assert(result.includePath.includes(path.join(nestedDir, 'Device', 'Include')));
});

test('CMSIS resolution keeps target-scoped RTE entries and reports missing packs', async t => {
    const fixtureData = await fixture(t);
    await fs.writeFile(fixtureData.projectPath, projectXml('Unknown'));
    const result = await resolveCmsisProjectConfiguration(fixtureData.projectPath, 'Debug', []);
    assert.deepEqual(result.defines, []);
    assert(result.includePath.includes(path.join(fixtureData.root, 'RTE', '_Debug')));
    assert(result.unresolved.some(value => value === 'acme/acme_dfp/1.0.0'));
});

test('PDSC compile include paths and device headers retain directories and spaces', async t => {
    const data = await fixture(t);
    const include = path.join(data.pdscDir, 'Vendor SDK', 'Include');
    await fs.mkdir(include, { recursive: true });
    await fs.writeFile(path.join(data.pdscDir, 'Acme_DFP.pdsc'), `<package>
        <devices><family Dfamily="Acme"><compile include="Vendor SDK/Include"/>
            <device Dname="Acme123"><compile header="Device/Include/device.h" define="ACME123"/></device>
        </family></devices>
        <components><component Cclass="CMSIS" Cgroup="Core">
            <compile include="CMSIS/Include;Vendor SDK/Include" define="CORE=1"/>
        </component></components>
    </package>`);
    const result = await resolveCmsisProjectConfiguration(data.projectPath, 'Debug', [data.packRoot]);
    assert(result.includePath.includes(include));
    assert(result.includePath.includes(path.join(data.pdscDir, 'CMSIS', 'Include')));
    assert(result.includePath.includes(path.join(data.pdscDir, 'Device', 'Include')));
    assert.equal(result.includePath.filter(entry => entry === include).length, 1);
    assert.deepEqual(result.defines.sort(), ['ACME123', 'CORE=1']);
});

test('CMSIS definitions retain case-sensitive names and values while exact duplicates collapse', async t => {
    const data = await fixture(t);
    await fs.writeFile(path.join(data.pdscDir, 'Acme_DFP.pdsc'), `<package>
        <devices><family Dfamily="Acme"><device Dname="Acme123">
            <compile define="FOO=1 foo=1 MODE=&quot;Fast&quot; MODE=&quot;fast&quot; SHARED=1"/>
        </device></family></devices>
        <components><component Cclass="CMSIS" Cgroup="Core">
            <compile define="FOO=1 foo=1 SHARED=1"/>
        </component></components>
    </package>`);
    const result = await resolveCmsisProjectConfiguration(data.projectPath, 'Debug', [data.packRoot]);
    assert.deepEqual(result.defines, ['FOO=1', 'foo=1', 'MODE="Fast"', 'MODE="fast"', 'SHARED=1']);
});

test('Windows CMSIS include paths and forced headers collapse case-only duplicates',
    { skip: process.platform !== 'win32' }, async t => {
        const data = await fixture(t);
        await fs.writeFile(data.projectPath, projectXml().replace('</files>', `
            <file category="header" name="RTE/_Debug/RTE_Components.h"/>
            <file category="header" name="rte/_debug/rte_components.h"/>
        </files>`));
        await fs.writeFile(path.join(data.pdscDir, 'Acme_DFP.pdsc'), `<package>
            <components><component Cclass="CMSIS" Cgroup="Core">
                <compile include="CMSIS/Include;cmsis/include;CMSIS/INCLUDE"/>
            </component></components>
        </package>`);
        const result = await resolveCmsisProjectConfiguration(data.projectPath, 'Debug', [data.packRoot]);
        const packInclude = path.join(data.pdscDir, 'CMSIS', 'Include');
        const rteInclude = path.join(data.root, 'RTE', '_Debug');
        assert.deepEqual(result.includePath.filter(entry => entry.toLowerCase() === packInclude.toLowerCase()),
            [packInclude]);
        assert.deepEqual(result.includePath.filter(entry => entry.toLowerCase() === rteInclude.toLowerCase()),
            [rteInclude]);
        assert.deepEqual(result.forcedInclude, [path.join(rteInclude, 'RTE_Components.h')]);
    });

test('header-only RTE components and the native device PackID resolve without copied source files', async t => {
    const data = await fixture(t);
    await fs.writeFile(data.projectPath, `<Project><Targets><Target><TargetName>Debug</TargetName>
        <TargetOption><TargetCommonOption><Device>Acme123</Device>
            <PackID>Acme.Acme_DFP.1.0.0</PackID></TargetCommonOption><TargetArmAds/>
        </TargetOption><Groups/></Target></Targets><RTE><components>
        <component Cclass="CMSIS" Cgroup="Core">
            <package vendor="Acme" name="Acme_DFP" version="1.0.0"/>
            <targetInfos><targetInfo name="Debug"/></targetInfos>
        </component>
        <component Cclass="Device" Cgroup="Other">
            <package vendor="Other" name="Other_DFP" version="2.0.0"/>
            <targetInfos><targetInfo name="Release"/></targetInfos>
        </component>
    </components></RTE></Project>`);
    const result = await resolveCmsisProjectConfiguration(data.projectPath, 'Debug', [data.packRoot]);
    assert.deepEqual(result.defines.sort(), ['ACME123_DEVICE', 'CMSIS_CORE', 'CMSIS_DSP']);
    assert.equal(result.packages.length, 1);
    assert.equal(result.packages[0].vendor, 'Acme');
    assert.deepEqual(result.unresolved, []);
});

test('a native device pack supplies device headers when the project has no RTE entries', async t => {
    const data = await fixture(t);
    await fs.writeFile(data.projectPath, `<Project><Targets><Target><TargetName>Debug</TargetName>
        <TargetOption><TargetCommonOption><Device>Acme123</Device>
            <PackID>Acme.Acme_DFP.1.0.0</PackID></TargetCommonOption><TargetArmAds/>
        </TargetOption><Groups/></Target></Targets></Project>`);
    const result = await resolveCmsisProjectConfiguration(data.projectPath, 'Debug', [data.packRoot]);
    assert.deepEqual(result.defines, ['ACME123_DEVICE']);
    assert.equal(result.packages.length, 1);
    assert.deepEqual(result.unresolved, []);
});

test('IntelliSense merges CMSIS include paths, defines and forced headers', () => {
    const root = path.join(os.tmpdir(), 'cmsis-projection');
    const target = {
        product: 'ARM',
        toolchain: 'AC6',
        name: 'Debug',
        groups: [],
        native: {},
        controls: { includePath: '', define: '', undefine: '', misc: '' },
        rte: []
    };
    const config = targetConfiguration(root, target, {
        cmsis: {
            includePath: [path.join(root, 'pack', 'Include')],
            defines: ['CMSIS_CORE'],
            forcedInclude: [path.join(root, 'RTE', 'RTE_Components.h')]
        }
    });
    assert(config.includePath.includes(path.join(root, 'pack', 'Include')));
    assert(config.defines.includes('CMSIS_CORE'));
    assert.deepEqual(config.forcedInclude, [path.join(root, 'RTE', 'RTE_Components.h')]);
});

test('AC5 clang profiles omit ARMCC5 identity macros from compiler, project, file and CMSIS defines', () => {
    const root = path.join(os.tmpdir(), 'ac5-clang-projection');
    const sourcePath = path.join(root, 'Core', 'main.c');
    const source = {
        name: 'main.c',
        path: sourcePath,
        controls: { define: 'FILE_FEATURE=1,__CC_ARM=0', undefine: '', includePath: '', misc: '' }
    };
    const target = {
        product: 'ARM',
        toolchain: 'AC5',
        name: 'Debug',
        cpu: 'Cortex-M3',
        compilerVersionCode: '5060750',
        controls: {
            define: 'BOARD_FEATURE=1,__ARMCC_VERSION=5060750',
            undefine: '',
            includePath: '',
            misc: ''
        },
        groups: [{ name: 'Source', files: [source] }],
        native: {}
    };
    const environment = {
        compilerDefines: [
            '__CC_ARM=1', '__ARMCC_VERSION=5060750', '__TARGET_CPU_CORTEX_M3=1'
        ],
        cmsis: { defines: ['USE_HAL_DRIVER', 'STM32F103xB', '__ARMCC_VERSION=5000000'] }
    };
    const configurations = [
        targetConfiguration(root, target, environment),
        sourceProjection(root, target, sourcePath, environment, true)?.configuration
    ];

    assert(configurations[1], 'the project source has a provider projection');
    for (const config of configurations) {
        assert.equal(config.intelliSenseMode, 'clang-arm');
        assert(!config.defines.some(value => /^__(?:CC_ARM|ARMCC_VERSION)(?:=|$)/.test(value)));
        assert(config.defines.includes('__TARGET_CPU_CORTEX_M3=1'));
        assert(config.defines.includes('USE_HAL_DRIVER'));
        assert(config.defines.includes('STM32F103xB'));
        assert(config.defines.includes('BOARD_FEATURE=1'));
    }
    assert(configurations[1].defines.includes('FILE_FEATURE=1'));
});

test('AC6 clang profiles drop legacy AC5 identity while retaining the ArmClang version', () => {
    const root = path.join(os.tmpdir(), 'ac6-clang-projection');
    const sourcePath = path.join(root, 'Core', 'main.c');
    const source = {
        name: 'main.c',
        path: sourcePath,
        controls: { define: '', undefine: '', includePath: '', misc: '' }
    };
    const target = {
        product: 'ARM',
        toolchain: 'AC6',
        name: 'Debug',
        cpu: 'Cortex-M3',
        controls: {
            define: 'BOARD_FEATURE=1,__CC_ARM=1,__ARMCC_VERSION=6240002',
            undefine: '',
            includePath: '',
            misc: '-mcpu=cortex-m3'
        },
        groups: [{ name: 'Source', files: [source] }],
        native: {}
    };
    const environment = {
        armclang: path.join(root, 'ARMCLANG', 'bin', 'armclang.exe'),
        cmsis: { defines: ['USE_HAL_DRIVER', '__CC_ARM=1', '__ARMCC_VERSION=6240002'] }
    };
    const configurations = [
        targetConfiguration(root, target, environment),
        sourceProjection(root, target, sourcePath, environment, true)?.configuration
    ];

    assert(configurations[1], 'the project source has a provider projection');
    for (const config of configurations) {
        assert.equal(config.intelliSenseMode, 'clang-arm');
        assert.equal(config.compilerPath, environment.armclang);
        assert(!config.defines.some(value => /^__CC_ARM(?:=|$)/.test(value)));
        assert(config.defines.includes('__ARMCC_VERSION=6240002'));
        assert(config.defines.includes('BOARD_FEATURE=1'));
        assert(config.defines.includes('USE_HAL_DRIVER'));
    }
});

for (const scope of ['target', 'group', 'file']) {
    test(`native ${scope} controls override CMSIS defaults without folding macro case`, () => {
        const root = path.join(os.tmpdir(), 'cmsis-native-precedence');
        const sourcePath = path.join(root, 'main.c');
        const source = { name: 'main.c', path: sourcePath };
        const group = { name: 'Source', files: [source] };
        const target = {
            product: 'ARM', toolchain: 'AC6', name: 'Debug', cpu: 'Cortex-M3',
            groups: [group], native: {}
        };
        const controls = {
            define: 'NATIVE="Fast",FEATURE=Native', undefine: 'REMOVED',
            misc: '-DMISC=Native -UMISC_REMOVED'
        };
        if (scope === 'target') target.controls = controls;
        else if (scope === 'group') group.controls = controls;
        else source.controls = controls;
        const defaults = [
            'NATIVE="fast"', 'native="fast"', 'FEATURE=Pack', 'REMOVED=1', 'removed=1',
            'MISC=Pack', 'MISC_REMOVED=1', 'MODE="Fast"', 'MODE="fast"'
        ];
        const environment = {
            armclang: path.join(root, 'ARMCLANG', 'bin', 'armclang.exe'),
            cmsis: { defines: defaults }
        };
        const expected = [
            'NATIVE="Fast"', 'FEATURE=Native', 'MISC=Native', 'native="fast"',
            'removed=1', 'MODE="Fast"', 'MODE="fast"'
        ];
        const targetConfig = targetConfiguration(root, target, environment);
        assert.deepEqual(targetConfig.defines, scope === 'target' ? expected : defaults,
            'group and file controls must not leak into target-wide defaults');
        const projection = sourceProjection(root, target, sourcePath, environment, true);
        assert(projection, 'the native source has an explicit compiler projection');
        assert.deepEqual(projection.configuration.defines, expected);
        assert.deepEqual(projection.configuration.compilerArgs.filter(arg => arg.startsWith('-U')),
            ['-UREMOVED', '-UMISC_REMOVED']);
        const plan = planSingleFileCompile({
            projectPath: path.join(root, 'board.uvprojx'), target, sourcePath, environment
        });
        assert.equal(plan.supported, true, plan.reason);
        assert.deepEqual(plan.args.filter(arg => arg.startsWith('-D')), [
            '-DNATIVE="Fast"', '-DFEATURE=Native', '-DMISC=Native', '-Dnative="fast"',
            '-Dremoved=1', '-DMODE="Fast"', '-DMODE="fast"'
        ]);
        assert.deepEqual(plan.args.filter(arg => arg.startsWith('-U')), ['-UREMOVED', '-UMISC_REMOVED']);
    });
}
