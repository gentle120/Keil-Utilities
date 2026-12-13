const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { compareTargets } = require('../out/src/features/targetComparison');
const { parseKeilProject } = require('../out/src/KeilProjectDocument');
const { translate } = require('../out/src/strings');
const t = key => translate('en', key);
const root = path.resolve('fw');
const controls = { define: 'DEBUG', undefine: '', includePath: 'SDK;App' };
const target = {
    name: 'Debug', product: 'ARM', toolchain: 'AC6', controls,
    native: { paths: [], memory: [], commands: [] },
    groups: [{ name: 'App', files: ['a', 'b'].map(dir => ({ name: 'main.c', path: path.join(root, dir, 'main.c') })) }]
};

test('target diff ignores target names and file ordering, but keeps include search priority', () => {
    const other = { ...target, name: 'Release', groups: [{ name: 'App', files: [...target.groups[0].files].reverse() }] };
    assert.deepEqual(compareTargets(root, target, other, t), []);
    const changed = compareTargets(root, target, { ...other, controls: { ...controls, includePath: 'App;SDK' } }, t);
    assert.equal(changed.length, 1);
    assert.equal(changed[0].left, 'SDK;App');
    assert.equal(changed[0].right, 'App;SDK');
});

test('targets that differ only in native ARM settings do not compare equal', async () => {
    for (const [field, before, after] of [
        ['useUlib', '0', '1'], ['BigEnd', '1', '0'], ['AdsCpuType', 'Cortex-M3', 'Cortex-M4']
    ]) {
        const xml = (name, value) => `<Target><TargetName>${name}</TargetName><TargetOption>
            <TargetCommonOption><Cpu>Same device</Cpu></TargetCommonOption>
            <TargetArmAds><ArmAdsMisc><${field}>${value}</${field}></ArmAdsMisc></TargetArmAds>
            </TargetOption></Target>`;
        const { targets } = await parseKeilProject(path.join(root, 'app.uvprojx'),
            `<Project><Targets>${xml('A', before)}${xml('B', after)}</Targets></Project>`);
        const rows = compareTargets(root, targets[0], targets[1], t);
        assert.equal(rows.length, 1, field);
        assert.deepEqual([rows[0].left, rows[0].right], [before, after]);
    }
});

test('target comparison shows each compiler option once with its language, switch or native level', async () => {
    for (const [tag, compiler, setting, from, to, expected] of [
        ['TargetArmAds', 'Cads', 'Optim', '1', '3', ['-O0', '-O2']],
        ['TargetArmAds', 'Cads', 'v6Lang', '3', '5', ['C99', 'C11']],
        ['TargetArmAds', 'Cads', 'wLevel', '1', '3', ['No warnings', 'AC5-like warnings']],
        ['Target51', 'C51', 'SizeSpeed', '0', '1', ['SIZE', 'SPEED']],
        ['Target251', 'C251', 'wLevel', '1', '3', ['1', '3']]
    ]) {
        const xml = (name, value) => `<Target><TargetName>${name}</TargetName><uAC6>1</uAC6>
            <TargetOption><${tag}><${compiler}><${setting}>${value}</${setting}></${compiler}></${tag}></TargetOption></Target>`;
        const { targets } = await parseKeilProject(path.join(root, 'app.uvprojx'),
            `<Project><Targets>${xml('Debug', from)}${xml('Release', to)}</Targets></Project>`);
        assert.deepEqual(compareTargets(root, targets[0], targets[1], t).map(row => [row.left, row.right]), [expected]);
    }
});

test('target diff identifies exclusions, duplicate basenames, scoped macros and memory changes', () => {
    const other = structuredClone(target);
    other.groups[0].files[0].excluded = true;
    other.groups[0].files[1].controls = { ...controls, define: 'RELEASE' };
    other.native.memory.push({ name: 'IRAM1', fields: [{ id: 'IRAM1-size', label: 'memorySize', value: '0x5000' }] });
    other.output = { name: 'release', directory: 'obj/', hex: false };
    const diff = compareTargets(root, target, other, t);
    assert(diff.some(row => row.label.includes('a/main.c') && row.right === t('excluded')));
    assert(diff.some(row => row.label.includes('b/main.c') && row.right === 'RELEASE'));
    assert(diff.some(row => row.label.includes('IRAM1') && row.right === '0x5000'));
    assert(diff.some(row => row.right === 'obj/'));
    assert(!diff.some(row => row.label.includes('b/main.c') && row.right === t('excluded')));
});
