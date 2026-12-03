const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const Module = require('node:module');
const { editProject, readProjectSnapshot, ProjectConflict } = require('../out/src/projectFiles');
const { decodeKeilXml, element, parseXml } = require('../out/src/keilXml');

const fields = '<VariousControls><Define>LOCAL</Define><IncludePath>local</IncludePath>' +
    '<Undefine>OLD</Undefine><MiscControls>--old</MiscControls><Vendor>keep</Vendor></VariousControls>';
const families = [
    { product: 'ARM', target: 'TargetArmAds', group: 'GroupArmAds', file: 'FileArmAds', compiler: 'Cads', assembler: 'Aads',
        optimization: ['Optim', '0'], warning: ['wLevel', '0'], compilerSwitch: 'interw', assemblerSwitch: 'interw' },
    { product: 'C51', target: 'Target51', group: 'Group51', file: 'File51', compiler: 'C51', assembler: 'Ax51',
        optimization: ['Optimize', '10'], warning: ['WarningLevel', '3'], compilerSwitch: 'RegisterColoring', assemblerSwitch: 'UseMpl' },
    { product: 'C251', target: 'Target251', group: 'Group251', file: 'File251', compiler: 'C251', assembler: 'Ax51',
        optimization: ['Optim', '10'], warning: ['wLevel', '4'], compilerSwitch: 'RegColor', assemblerSwitch: 'UseMpl' }
];

async function fixture(t, { product = 'ARM', targetOptions = '', options = '', fileOptions = '', encoding = 'utf8' } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-source-options-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const project = path.join(root, 'Board.uvprojx');
    const target = { ARM: 'TargetArmAds', C51: 'Target51', C251: 'Target251' }[product];
    const xml = '<?xml version="1.0" encoding="' + (encoding === 'utf16le' ? 'UTF-16' : 'UTF-8') + '"?>\r\n' +
        `<Project><Targets><Target><TargetName>Debug</TargetName><TargetOption><${target}>${targetOptions}</${target}></TargetOption>` +
        `<Groups><Group><GroupName>Sources</GroupName><!-- untouched -->${options}<Files><File>` +
        `<FileName>main.c</FileName><FilePath>main.c</FilePath>${fileOptions}</File></Files></Group>` +
        '</Groups></Target></Targets><Vendor>preserved</Vendor></Project>';
    await fs.writeFile(project, encoding === 'utf16le' ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, encoding)])
        : Buffer.from(xml));
    return { project, xml, snapshot: await readProjectSnapshot(project) };
}

function projectNode(snapshot, ...tags) {
    const node = element(parseXml(decodeKeilXml(snapshot.projectBytes).text), 'Targets', 'Target', ...tags);
    assert(node, tags.join('/'));
    return node;
}

function assertNativeControls(node, values) {
    // Both native project XSDs require this sequence, even when a value is empty.
    const names = ['MiscControls', 'Define', 'Undefine', 'IncludePath'];
    const controls = element(node, 'VariousControls');
    assert(controls, 'missing VariousControls');
    const known = controls.children.filter(child => names.includes(child.name));
    assert.deepEqual(known.map(child => child.name), names);
    assert.deepEqual(known.map(child => child.text), values);
}

test('updates only requested group controls and preserves unknown XML and encoding', async t => {
    const { project, snapshot } = await fixture(t, { encoding: 'utf16le',
        options: `<GroupOption><GroupArmAds><Cads><Optim>3</Optim>${fields}</Cads></GroupArmAds></GroupOption>` });
    const next = await editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, language: 'compiler', controls: { define: 'UPDATED<&"' }
    });
    assert.equal(next.project.targets[0].groups[0].controls.define, 'UPDATED<&"');
    assert.equal(next.project.targets[0].groups[0].controls.includePath, 'local');
    const bytes = await fs.readFile(project);
    assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
    const xml = bytes.subarray(2).toString('utf16le');
    assert.match(xml, /<Vendor>keep<\/Vendor>/);
    assert.match(xml, /<Vendor>preserved<\/Vendor>/);
    assert.match(xml, /<!-- untouched -->/);
    assert.match(xml, /<Optim>3<\/Optim>/);
    assert.match(xml, /\r\n/);
    assertNativeControls(projectNode(next, 'Groups', 'Group', 'GroupOption', 'GroupArmAds', 'Cads'),
        ['--old', 'UPDATED<&"', 'OLD', 'local']);
});

test('a complete native control sequence is unchanged apart from the edited value', async t => {
    const ordered = '<VariousControls vendor="yes"><MiscControls> --old </MiscControls><!-- keep position -->' +
        '<Define source="native">LOCAL</Define><Undefine/><IncludePath>local</IncludePath><Vendor/></VariousControls>';
    const { snapshot, xml } = await fixture(t, {
        options: `<GroupOption><GroupArmAds><Cads>${ordered}</Cads></GroupArmAds></GroupOption>`
    });
    const next = await editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, language: 'compiler', controls: { define: 'UPDATED' }
    });
    assert.equal(decodeKeilXml(next.projectBytes).text, xml.replace('>LOCAL</Define>', '>UPDATED</Define>'));
});

test('creates complete ordered native controls and inherited switches for every source scope and language', async t => {
    for (const family of families) {
        let { snapshot } = await fixture(t, family);
        for (const language of ['compiler', 'assembler']) {
            snapshot = await editProject(snapshot, 'Debug', {
                kind: 'sourceControls', group: 0, language, controls: { includePath: 'group;common', define: 'GROUP' }
            });
            snapshot = await editProject(snapshot, 'Debug', {
                kind: 'sourceControls', group: 0, file: 0, language,
                controls: { includePath: 'file;common', misc: '--file' }
            });
            const groupNode = projectNode(snapshot, 'Groups', 'Group', 'GroupOption', family.group, family[language]);
            const fileNode = projectNode(snapshot, 'Groups', 'Group', 'Files', 'File', 'FileOption', family.file, family[language]);
            assertNativeControls(groupNode, ['', 'GROUP', '', 'group;common']);
            assertNativeControls(fileNode, ['--file', '', '', 'file;common']);
            const inheritedSwitch = family[`${language}Switch`];
            assert.equal(element(groupNode, inheritedSwitch).text, '2');
            assert.equal(element(fileNode, inheritedSwitch).text, '2');
            if (language === 'compiler') {
                assert.equal(element(groupNode, family.optimization[0]).text, family.optimization[1]);
                assert.equal(element(fileNode, family.optimization[0]).text, family.optimization[1]);
                assert.equal(element(groupNode, family.warning[0]).text, family.warning[1]);
                assert.equal(element(fileNode, family.warning[0]).text, family.warning[1]);
            }
        }
        const group = snapshot.project.targets[0].groups[0];
        assert.equal(group.controls.define, 'GROUP');
        assert.equal(group.files[0].assemblerControls.includePath, 'file;common');
        assert.equal(group.files[0].assemblerControls.misc, '--file');
        assert.equal(group.excluded, undefined);
        assert.equal(group.files[0].excluded, undefined);
    }
});

test('C251 source controls inherit target warning and optimization levels without copying parent includes', async t => {
    const targetOptions = '<C251><Optim>4</Optim><wLevel>0</wLevel><VariousControls><MiscControls></MiscControls>' +
        '<Define>TARGET</Define><Undefine></Undefine><IncludePath>target</IncludePath></VariousControls></C251>';
    let { snapshot } = await fixture(t, { product: 'C251', targetOptions });
    snapshot = await editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, language: 'compiler', controls: { define: 'GROUP', includePath: 'group' }
    });
    snapshot = await editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { define: 'FILE' }
    });
    for (const node of [
        projectNode(snapshot, 'Groups', 'Group', 'GroupOption', 'Group251', 'C251'),
        projectNode(snapshot, 'Groups', 'Group', 'Files', 'File', 'FileOption', 'File251', 'C251')
    ]) {
        assert.equal(element(node, 'Optim').text, '10');
        assert.equal(element(node, 'wLevel').text, '4');
    }
    assert.equal(element(projectNode(snapshot, 'TargetOption', 'Target251', 'C251'), 'Optim').text, '4');
    assert.equal(element(projectNode(snapshot, 'TargetOption', 'Target251', 'C251'), 'wLevel').text, '0');
    assertNativeControls(projectNode(snapshot, 'Groups', 'Group', 'Files', 'File', 'FileOption', 'File251', 'C251'),
        ['', 'FILE', '', '']);
    snapshot = await editProject(snapshot, 'Debug', {
        kind: 'settings', compiler: { includePath: 'new-target', define: 'TARGET', undefine: '' }
    });
    const target = projectNode(snapshot, 'TargetOption', 'Target251', 'C251');
    assert.equal(element(target, 'Optim').text, '4');
    assert.equal(element(target, 'wLevel').text, '0');
    assertNativeControls(target, ['', 'TARGET', '', 'new-target']);
    assertNativeControls(projectNode(snapshot, 'Groups', 'Group', 'GroupOption', 'Group251', 'C251'),
        ['', 'GROUP', '', 'group']);
    assertNativeControls(projectNode(snapshot, 'Groups', 'Group', 'Files', 'File', 'FileOption', 'File251', 'C251'),
        ['', 'FILE', '', '']);
});

test('repairs sparse source controls in native order without losing unknown XML or changing inherited switches', async t => {
    for (const family of families) {
        const sparse = '<VariousControls vendor="yes"><IncludePath flavor="native">old</IncludePath>' +
            '<Define source="native">LOCAL</Define><!-- keep gap -->' +
            '<Vendor flag="keep"><Child/></Vendor></VariousControls>';
        let { snapshot } = await fixture(t, {
            product: family.product,
            options: `<GroupOption><${family.group}><${family.compiler}><${family.optimization[0]}>3</${family.optimization[0]}>` +
                `${sparse}</${family.compiler}></${family.group}></GroupOption>`,
            fileOptions: `<FileOption><${family.file}><${family.assembler}>` +
                `<VariousControls><IncludePath>local</IncludePath><!-- keep asm --></VariousControls>` +
                `</${family.assembler}></${family.file}></FileOption>`
        });
        assert.equal(await editProject(snapshot, 'Debug', {
            kind: 'sourceControls', group: 0, language: 'compiler', controls: { undefine: '', define: 'LOCAL' }
        }), snapshot);
        snapshot = await editProject(snapshot, 'Debug', {
            kind: 'sourceControls', group: 0, language: 'compiler', controls: { includePath: 'group' }
        });
        snapshot = await editProject(snapshot, 'Debug', {
            kind: 'sourceControls', group: 0, file: 0, language: 'assembler', controls: { misc: '--asm' }
        });
        const groupNode = projectNode(snapshot, 'Groups', 'Group', 'GroupOption', family.group, family.compiler);
        assertNativeControls(groupNode, ['', 'LOCAL', '', 'group']);
        assert.equal(element(groupNode, family.optimization[0]).text, '3');
        assertNativeControls(projectNode(snapshot, 'Groups', 'Group', 'Files', 'File', 'FileOption', family.file, family.assembler),
            ['--asm', '', '', 'local']);
        const xml = decodeKeilXml(snapshot.projectBytes).text;
        assert.match(xml, /<VariousControls vendor="yes">/);
        assert.match(xml, /<IncludePath flavor="native">group<\/IncludePath>/);
        assert.match(xml, /<Define source="native">LOCAL<\/Define>/);
        assert.match(xml, /<!-- keep gap --><Vendor flag="keep"><Child\/><\/Vendor>/);
        assert.match(xml, /<!-- keep asm -->/);
    }
});

test('target compiler creation and sparse expansion use the native control sequence for every family', async t => {
    for (const family of families) {
        for (const existing of ['', '<VariousControls><Define>LOCAL</Define><!-- target gap --><Vendor/></VariousControls>']) {
            const { snapshot } = await fixture(t, {
                product: family.product, targetOptions: `<${family.compiler}>${existing}</${family.compiler}>`
            });
            if (existing) {
                assert.equal(await editProject(snapshot, 'Debug', {
                    kind: 'settings', compiler: { includePath: '', define: 'LOCAL', undefine: '' }
                }), snapshot);
            }
            const next = await editProject(snapshot, 'Debug', {
                kind: 'settings', compiler: { includePath: 'target', define: 'LOCAL', undefine: '' }
            });
            assertNativeControls(projectNode(next, 'TargetOption', family.target, family.compiler),
                ['', 'LOCAL', '', 'target']);
            if (existing) assert.match(decodeKeilXml(next.projectBytes).text, /<!-- target gap --><Vendor\/>/);
        }
    }
});

test('C251 edits existing Group51 and File51 fallback blocks without shadowing them', async t => {
    const { project, snapshot } = await fixture(t, {
        product: 'C251',
        options: `<GroupOption><Group51><C251>${fields}</C251><Ax51>${fields}</Ax51></Group51></GroupOption>`,
        fileOptions: `<FileOption><File51><C251>${fields}</C251></File51></FileOption>`
    });
    const group = await editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, language: 'assembler', controls: { misc: 'ASM' }
    });
    const next = await editProject(group, 'Debug', {
        kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { define: 'FILE' }
    });
    assert.equal(next.project.targets[0].groups[0].assemblerControls.misc, 'ASM');
    assert.equal(next.project.targets[0].groups[0].files[0].controls.define, 'FILE');
    const xml = await fs.readFile(project, 'utf8');
    assert.doesNotMatch(xml, /<(?:Group251|File251)>/);
    assert.equal((xml.match(/<C251>/g) || []).length, 2);
});

test('reset clears only the selected scope and an absent reset is a byte-preserving no-op', async t => {
    const { snapshot } = await fixture(t, {
        options: `<GroupOption><GroupArmAds><Cads>${fields}</Cads></GroupArmAds></GroupOption>`,
        fileOptions: `<FileOption><FileArmAds><Cads>${fields}</Cads></FileArmAds></FileOption>`
    });
    assert.equal(await editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, language: 'compiler', controls: { define: 'LOCAL' }
    }), snapshot);
    const next = await editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { define: '' }
    });
    assert.equal(next.project.targets[0].groups[0].controls.define, 'LOCAL');
    assert.equal(next.project.targets[0].groups[0].files[0].controls.define, '');
    assert.equal(next.project.targets[0].groups[0].files[0].controls.misc, '--old');
    const plain = await fixture(t);
    assert.equal(await editProject(plain.snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, language: 'compiler', controls: { define: '', includePath: '' }
    }), plain.snapshot);
});

test('explicitly clearing C251 file includes creates an empty compiler scope without freezing group paths', async t => {
    for (const [wrapper, fileOptions] of [
        ['File251', ''],
        ['File251', '<FileOption><File251/></FileOption>'],
        ['File51', '<FileOption><File51><Ax51><VariousControls><MiscControls></MiscControls>' +
            '<Define>ASM</Define><Undefine></Undefine><IncludePath>asm</IncludePath>' +
            '</VariousControls></Ax51></File51></FileOption>']
    ]) {
        const { snapshot } = await fixture(t, {
            product: 'C251', fileOptions,
            options: '<GroupOption><Group251><C251><VariousControls><MiscControls></MiscControls>' +
                '<Define>GROUP</Define><Undefine></Undefine><IncludePath>group;shared</IncludePath>' +
                '</VariousControls></C251></Group251></GroupOption>'
        });
        const resets = [['compiler', { define: '' }], ['compiler', { misc: '' }]];
        if (wrapper !== 'File51') resets.push(['assembler', { includePath: '' }]);
        for (const [language, controls] of resets) {
            assert.equal(await editProject(snapshot, 'Debug', {
                kind: 'sourceControls', group: 0, file: 0, language, controls
            }), snapshot, 'unrelated absent resets must not create a source scope');
        }
        const next = await editProject(snapshot, 'Debug', {
            kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { includePath: '' }
        });
        const group = next.project.targets[0].groups[0];
        assert.equal(group.controls.includePath, 'group;shared');
        assert.equal(group.controls.define, 'GROUP');
        assert.equal(group.files[0].controls.includePath, '');
        assert.equal(group.files[0].controls.define, '');
        assert.equal(group.files[0].assemblerControls?.includePath, wrapper === 'File51' ? 'asm' : undefined);
        const compiler = projectNode(next, 'Groups', 'Group', 'Files', 'File', 'FileOption', wrapper, 'C251');
        assertNativeControls(compiler, ['', '', '', '']);
        assert.equal(element(compiler, 'Optim').text, '10');
        assert.equal(element(compiler, 'wLevel').text, '4');
        assert.equal(await editProject(next, 'Debug', {
            kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { includePath: '' }
        }), next, 'clearing an already empty file path must preserve bytes');
    }
});

test('rejects duplicated controls, invalid memberships and stale snapshots without changing disk', async t => {
    for (const controls of [`<Cads>${fields}${fields}</Cads>`, `<Cads>${fields}</Cads><Cads>${fields}</Cads>`]) {
        const { project, xml, snapshot } = await fixture(t, {
            options: `<GroupOption><GroupArmAds>${controls}</GroupArmAds></GroupOption>`
        });
        await assert.rejects(editProject(snapshot, 'Debug', {
            kind: 'sourceControls', group: 0, language: 'compiler', controls: { define: 'NEW' }
        }), /ambiguous|duplicat/i);
        assert.equal(await fs.readFile(project, 'utf8'), xml);
    }
    const { project, snapshot } = await fixture(t);
    await assert.rejects(editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 99, language: 'compiler', controls: { define: 'NEW' }
    }), ProjectConflict);
    await fs.appendFile(project, '\n<!-- changed -->');
    await assert.rejects(editProject(snapshot, 'Debug', {
        kind: 'sourceControls', group: 0, language: 'compiler', controls: { define: 'NEW' }
    }), ProjectConflict);
});

test('source option prompts cancel atomically and return only explicitly edited fields', async () => {
    const originalLoad = Module._load;
    let picks = [];
    let inputs = [];
    const inputOptions = [];
    const pickLabels = [];
    const vscode = { window: {
        showQuickPick: async items => {
            pickLabels.push(items.map(item => item.label));
            const pick = picks.shift();
            return typeof pick === 'function' ? pick(items) : undefined;
        },
        showInputBox: async options => {
            inputOptions.push(options);
            return inputs.shift();
        }
    } };
    let promptSourceControls;
    try {
        Module._load = function (request, parent, isMain) {
            return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
        };
        ({ promptSourceControls } = require('../out/src/projectCommands'));
    } finally {
        Module._load = originalLoad;
    }
    const target = { groups: [{ name: 'Sources', files: [{ name: 'main.c' }] }] };
    const choose = id => items => items.find(item => item.id === id);
    picks = [choose('compiler'), choose('define'), choose('edit'), undefined];
    inputs = ['DRAFT'];
    assert.equal(await promptSourceControls(target, 0, 0, key => key), undefined);
    picks = [choose('assembler'), choose('includePath'), choose('edit'), choose('define'), choose('reset'), choose('save')];
    inputs = ['asm;shared'];
    assert.deepEqual(await promptSourceControls(target, 0, undefined, key => key), {
        kind: 'sourceControls', group: 0, language: 'assembler', controls: { includePath: 'asm;shared', define: '' }
    });
    const c251 = { product: 'C251', groups: [{ name: 'Sources', controls: { includePath: 'Group;Shared' },
        files: [{ name: 'main.c' }] }] };
    picks = [choose('compiler'), choose('define'), choose('edit'), choose('save')];
    inputs = ['FILE', undefined];
    assert.equal(await promptSourceControls(c251, 0, 0, key => key), undefined,
        'cancelling the C251 file include decision discards the complete draft');
    assert.equal(inputOptions.at(-1).value, 'Group;Shared');
    assert.equal(inputOptions.at(-1).prompt, 'sourceOptionsC251FileIncludes');
    picks = [choose('compiler'), choose('define'), choose('edit'), choose('save')];
    inputs = ['FILE', 'File;Shared'];
    assert.deepEqual(await promptSourceControls(c251, 0, 0, key => key), {
        kind: 'sourceControls', group: 0, file: 0, language: 'compiler',
        controls: { define: 'FILE', includePath: 'File;Shared' }
    });
    const promptsBeforeReset = inputOptions.length;
    picks = [choose('compiler'), choose('define'), choose('reset'), choose('save')];
    assert.deepEqual(await promptSourceControls(c251, 0, 0, key => key), {
        kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { define: '' }
    });
    assert.equal(inputOptions.length, promptsBeforeReset, 'an absent-value reset creates no file scope or path prompt');
    picks = [choose('compiler'), choose('includePath'), choose('reset'), choose('save')];
    assert.deepEqual(await promptSourceControls(c251, 0, 0, key => key), {
        kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { includePath: '' }
    });
    assert.equal(inputOptions.length, promptsBeforeReset, 'explicitly clearing includes must not prompt to restore group paths');
    assert(pickLabels.at(-2).includes('sourceOptionsClearInclude'),
        'the clear action also applies before a C251 file has a compiler scope');
    c251.groups[0].files[0].controls = { includePath: 'Local' };
    picks = [choose('compiler'), choose('includePath'), choose('reset'), choose('save')];
    assert.deepEqual(await promptSourceControls(c251, 0, 0, key => key), {
        kind: 'sourceControls', group: 0, file: 0, language: 'compiler', controls: { includePath: '' }
    });
    assert(pickLabels.some(labels => labels.includes('sourceOptionsClearInclude')),
        'C251 file include reset never promises unsupported group inheritance');
});

test('the inspector distinguishes an empty C251 file include override from an absent scope', () => {
    const originalLoad = Module._load;
    let formatSourceOptionsInspection;
    try {
        Module._load = function (request, parent, isMain) {
            return request === 'vscode' ? {} : originalLoad.call(this, request, parent, isMain);
        };
        ({ formatSourceOptionsInspection } = require('../out/src/sourceOptionsView'));
    } finally {
        Module._load = originalLoad;
    }
    const { uiStrings } = require('../out/src/strings');
    const inspection = {
        projectPath: 'Board.uvproj',
        target: { name: 'Debug', product: 'C251', toolchain: 'C251', controls: { includePath: 'target' } },
        group: { index: 0, name: 'Sources', controls: { includePath: 'group' } },
        file: { index: 0, name: 'main.c', path: 'main.c' }
    };
    for (const language of ['en', 'zh-CN']) {
        const text = uiStrings(language);
        const format = () => formatSourceOptionsInspection(inspection, key => text[key]);
        assert.doesNotMatch(format(), new RegExp(text.sourceOptionsC251EmptyInclude));
        inspection.file.controls = { includePath: '', define: '', undefine: '', misc: '' };
        assert(format().includes(`${text.includePath}: ${text.sourceOptionsC251EmptyInclude}`));
        assert(!format().includes(text.sourceOptionsNotDeclared));
        inspection.file.controls.includePath = 'local';
        assert(!format().includes(text.sourceOptionsC251EmptyInclude));
        assert(format().includes(`${text.includePath}: local`));
        inspection.file.controls.includePath = '';
        inspection.target.product = 'C51';
        assert(!format().includes(text.sourceOptionsC251EmptyInclude));
        assert(format().includes(text.sourceOptionsNotDeclared));
        inspection.target.product = 'C251';
        delete inspection.file.controls;
    }
});

test('source edit command is contextual, localized and leaves the inspector available', () => {
    const manifest = require('../package.json');
    const id = 'keilUtility.editSourceOptions';
    assert.equal(manifest.contributes.commands.find(command => command.command === id)?.enablement, 'keilUtility.canEdit');
    const contextual = manifest.contributes.menus['view/item/context'].find(entry => entry.command === id);
    const accepted = new RegExp(contextual.when.split('/')[1]);
    for (const kind of ['sourceGroup', 'sourceGroupExcluded', 'sourceFile', 'sourceFileExcluded', 'sourceFileProtected']) {
        assert(accepted.test(kind), kind);
    }
    for (const kind of ['sourceFileAmbiguous', 'sourceDirectory', 'rteFile']) assert(!accepted.test(kind), kind);
    assert(manifest.contributes.commands.some(command => command.command === 'keilUtility.inspectSourceOptions'));
    for (const file of ['../package.nls.json', '../package.nls.zh-CN.json']) {
        assert(require(file)['command.editSourceOptions']);
    }
});
