const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { translate } = require('../out/src/strings');
const { formatDoctorFindings } = require('../out/src/features/intellisenseDoctor');

const uri = fsPath => ({ fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href });
const vscode = {
    Uri: { file: uri, joinPath: (root, ...parts) => uri(path.join(root.fsPath, ...parts)) },
    window: {}, commands: {}, workspace: {}, extensions: {}
};
const { KeilCppProvider, writeCppProperties } = (() => {
    const load = Module._load;
    try {
        Module._load = function (request, ...args) {
            return request === 'vscode' ? vscode : load.call(this, request, ...args);
        };
        return { ...require('../out/src/cppProvider'), ...require('../out/src/cppProperties') };
    } finally {
        Module._load = load;
    }
})();
const extensionId = 'gentle120.keilutility';
const t = (key, value) => translate('en', key, value);
const a = path.resolve('Boards', 'A');
const b = path.resolve('Boards', 'B');
const source = path.join(b, 'main.c');
const folderId = uri(b).toString();
const managed = {
    name: 'Keil Utilities (2)', configurationProvider: extensionId, compilerPath: '', intelliSenseMode: 'clang-arm',
    includePath: ['${workspaceFolder}/Inc'], defines: [], cStandard: 'c11', cppStandard: 'c++17',
    customConfigurationVariables: { keilUtilityWorkspaceFolder: folderId },
    browse: { path: [b], limitSymbolsToIncludedHeaders: true }
};
const user = { name: 'Keil Utilities', configurationProvider: extensionId, mergeConfigurations: true };
const active = { name: managed.name, folder: folderId };
const codes = report => report.findings.map(f => f.code);

function fixture({
    profiles = [user, managed], file = source, client, defaults, missing = [], raw, readError, tools = {}
} = {}) {
    const folders = [a, b].map(folder => ({ uri: uri(folder) }));
    const calls = [];
    const reads = [];
    const checks = [];
    const getWorkspaceFolder = resource => folders.find(folder => resource.fsPath.startsWith(folder.uri.fsPath + path.sep));
    vscode.window.activeTextEditor = file ? { document: { uri: uri(file) } } : undefined;
    vscode.workspace = {
        isTrusted: true, getWorkspaceFolder, workspaceFolders: folders,
        getConfiguration: (_name, resource) => ({ get: key => {
            assert.equal(key, 'default.configurationProvider');
            assert.equal((resource.uri ?? resource).fsPath, file || a);
            return defaults;
        } }),
        fs: {
            readFile: async item => {
                reads.push(item.fsPath);
                if (readError) throw new Error(readError);
                // FileSystem.readFile can return a plain Uint8Array.
                return new TextEncoder().encode(raw ?? `\uFEFF{// Keil\n"configurations":${JSON.stringify(profiles)},}`);
            },
            stat: async item => {
                checks.push(item.fsPath);
                if (missing.includes(item.fsPath)) throw new Error('missing');
                return {};
            }
        }
    };
    vscode.extensions.getExtension = () => client && { isActive: true };
    vscode.commands.executeCommand = async (...args) => {
        calls.push(args);
        if (client instanceof Error) throw client;
        return args[0] === 'cpptools.activeConfigName' ? client.name : client.folder;
    };
    const targets = [a, b].map(folder => ({
        project: { path: path.join(folder, 'board.uvprojx') },
        target: {
            name: 'Debug', product: 'ARM', toolchain: 'AC6',
            groups: [{
                name: 'Sources', controls: { define: 'GROUP' },
                files: [{ path: path.join(folder, 'main.c'), controls: { define: 'FILE', includePath: 'File Headers' } }]
            }]
        }, tools
    }));
    const provider = new KeilCppProvider(extensionId, '', () => targets);
    return { calls, reads, checks, run: (build = targets[1], text = t) => provider.intellisenseReport(build, text), targets, provider };
}

test('the active editor determines the folder, source projection and group even when building a namesake project', async () => {
    const forced = path.join(b, 'device.h');
    const headers = path.join(b, 'File Headers');
    const { run, targets, reads, calls } = fixture({
        client: active, missing: [forced, headers], tools: { cmsis: { forcedInclude: [forced] } }
    });
    const report = await run(targets[0]);
    assert.equal(report.mode, 'active');
    assert.deepEqual(codes(report), ['target-mismatch', 'missing-path', 'missing-path']);
    assert.deepEqual(report.findings.slice(1).map(f => f.path), [headers, forced]);
    assert.deepEqual(reads, [path.join(b, '.vscode', 'c_cpp_properties.json')]);
    assert.deepEqual(calls, [['cpptools.activeConfigName'], ['cpptools.activeConfigCustomVariable', 'keilUtilityWorkspaceFolder']]);
    assert(report.lines.includes(`Active file: ${source}`));
    assert(report.lines.includes(`Build project and target: ${targets[0].project.path} · Debug`));
    assert(report.lines.includes(`File project and target: ${targets[1].project.path} · Debug`));
    assert(report.lines.includes('Keil group: Sources'));
    assert(report.lines.includes('defines: GROUP | FILE'));
    assert(report.lines.includes(t('doctorPreview')));
});

test('offline checks diagnose the single managed profile in either order and deduplicate paths shared with the source', async () => {
    const headers = path.join(b, 'File Headers');
    const forced = path.join(b, 'device.h');
    const local = { name: 'Local', includePath: ['unrelated'] };
    const profile = {
        ...managed, configurationProvider: undefined, includePath: ['${workspaceFolder}/File Headers', '${env:PATH}', '**'],
        forcedInclude: ['device.h']
    };
    for (const profiles of [[local, user, profile], [profile, user, local]]) {
        const { run, checks, calls } = fixture({ profiles, missing: [headers, forced], defaults: extensionId });
        const report = await run();
        assert.equal(report.mode, 'static');
        assert.equal(report.profile, profile.name);
        assert.deepEqual(report.findings.map(f => [f.code, f.path, f.severity]),
            [['missing-path', headers, 'error'], ['missing-path', forced, 'error']]);
        assert.deepEqual(checks, [headers, forced, b]);
        assert.deepEqual(calls, []);
        assert(report.lines.some(line => line.includes('Static check')));
        assert(report.lines.includes('  SKIP ${env:PATH}'));
    }
});

test('matching names in another client, unavailable commands and a changed editor cannot prove active configuration', async () => {
    for (const client of [{ ...active, folder: uri(a).toString() }, { name: active.name }, new Error('missing command')]) {
        const report = await fixture({ client }).run();
        assert.equal(report.mode, 'static');
        assert.deepEqual(codes(report), []);
    }
    const { run } = fixture({ client: active });
    const pending = run();
    vscode.window.activeTextEditor = { document: { uri: uri(path.join(a, 'main.c')) } };
    assert.equal((await pending).mode, 'static');
});

test('confirmed per-file settings require both provider registration and an active matching configuration', async () => {
    const { run, provider } = fixture({ client: active });
    assert.equal((await run()).confirmed, false);
    let registered;
    vscode.extensions.getExtension = () => ({
        isActive: true, exports: { getApi: () => ({ registerCustomConfigurationProvider: item => { registered = item; } }) }
    });
    assert.equal(await provider.registerWithCppTools(), true);
    assert.equal(registered.name, 'Keil Utilities');
    const report = await run();
    assert.equal(report.confirmed, true);
    assert.deepEqual(report.findings, []);
    assert(report.lines.includes('Per-file settings supplied by Keil Utilities'));
    provider.dispose();
});

test('an unconfirmed profile lists candidates without guessing by name, owner ID, foreign marker or order', async () => {
    const second = { ...managed, name: 'Keil Utilities (3)' };
    const foreign = { ...managed, customConfigurationVariables: { keilUtilityWorkspaceFolder: uri(a).toString() } };
    for (const profiles of [[user, foreign], [user, managed, second], [user, { ...managed, mergeConfigurations: true }]]) {
        const report = await fixture({ profiles, defaults: 'other.extension' }).run();
        assert.equal(report.mode, 'unknown');
        assert.deepEqual(codes(report), ['unconfirmed']);
        assert(report.lines.includes(`Configuration candidates: ${profiles.map(item => item.name).join(' | ')}`));
    }
});

test('only an effective foreign provider warns, with distinct guidance for a legacy ID', async () => {
    const foreign = 'other.extension';
    const legacy = 'gentle120.keil-utility';
    for (const [configurationProvider, defaults, expected] of [
        [extensionId, foreign, []], [extensionId, extensionId, []], [undefined, extensionId, []],
        [undefined, foreign, ['provider-override']], [legacy, extensionId, ['provider-override']],
        [foreign, extensionId, ['provider-override']]
    ]) {
        const report = await fixture({ profiles: [{ ...managed, configurationProvider }], defaults, client: active }).run();
        assert.deepEqual(codes(report), expected);
        if (configurationProvider === legacy) assert.match(report.findings[0].message, /previous Keil provider/);
        if (expected.length) assert.match(formatDoctorFindings(report.findings)[0], /^WARN {2}provider-override/);
    }
});

test('a non-managed active profile with both markers takes precedence over static Keil settings', async () => {
    const explicit = { ...user, customConfigurationVariables: managed.customConfigurationVariables };
    const report = await fixture({ profiles: [managed, explicit], client: { ...active, name: user.name } }).run();
    assert.equal(report.mode, 'active');
    assert.equal(report.profile, user.name);
    assert.deepEqual(codes(report), ['no-includes', 'no-compiler']);
});

test('no active editor uses a static build-folder check, an external file never borrows the build folder', async () => {
    const { run, targets, reads, calls } = fixture({
        file: null, client: active, profiles: [{ ...managed, name: 'Keil Utility', customConfigurationVariables: undefined }]
    });
    const report = await run(targets[0], (key, value) => translate('zh-CN', key, value));
    assert.equal(report.mode, 'static');
    assert(report.lines.some(line => line.includes('静态检查')));
    assert.deepEqual(reads, [path.join(a, '.vscode', 'c_cpp_properties.json')]);
    assert.deepEqual(calls, []);
    const external = fixture({ file: path.resolve('Other', 'main.c') });
    const unknown = await external.run();
    assert.equal(unknown.mode, 'unknown');
    assert.deepEqual(codes(unknown), ['no-projection', 'no-workspace']);
    assert.deepEqual(external.reads, []);
});

test('unreadable, malformed and empty files retain independent findings and the file projection', async () => {
    for (const input of [{ readError: 'FileNotFound' }, { raw: '{' }, { profiles: [null] }, { profiles: [] }]) {
        const report = await fixture(input).run();
        assert.deepEqual(codes(report), [input.profiles?.length === 0 ? 'no-configurations' : 'config-unreadable']);
        assert(report.lines.includes('defines: GROUP | FILE'));
    }
});

async function profileFile(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-cpp-rename-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, '.vscode', 'c_cpp_properties.json');
    await fs.mkdir(path.dirname(file));
    vscode.workspace = {
        textDocuments: [], fs: {
            readFile: item => fs.readFile(item.fsPath),
            createDirectory: item => fs.mkdir(item.fsPath, { recursive: true }),
            writeFile: (item, bytes) => fs.writeFile(item.fsPath, bytes),
            delete: item => fs.unlink(item.fsPath)
        }
    };
    return { root, file };
}

test('sync migrates generated profiles while preserving both old and new user names and JSONC comments', async t => {
    const { root, file } = await profileFile(t);
    const { name: _name, configurationProvider: _id, ...generated } = managed;
    const oldUser = { ...managed, name: 'Keil Utility', mergeConfigurations: true };
    const old = { ...managed, name: 'Keil Utility (2)', configurationProvider: 'gentle120.keil-utility' };
    const text = `{// user profile\n"configurations":${JSON.stringify([oldUser, user, old])}}`;
    await fs.writeFile(file, text);
    assert.equal(await writeCppProperties(uri(root), extensionId, generated), managed.name);
    const migrated = await fs.readFile(file, 'utf8');
    assert.match(migrated, /\/\/ user profile/);
    assert.deepEqual(require('jsonc-parser').parse(migrated).configurations, [oldUser, user, managed]);
    await writeCppProperties(uri(root), extensionId, generated);
    assert.equal(await fs.readFile(file, 'utf8'), migrated);
});

test('project dialect changes update one managed profile and preserve a matching user profile', async t => {
    const { root, file } = await profileFile(t);
    const { name: _name, configurationProvider: _id, ...generated } = managed;
    const { customConfigurationVariables: _folder, ...unmarked } = managed;
    const manual = { ...unmarked, name: 'Keil Utilities', cStandard: 'gnu99', cppStandard: 'c++11' };
    await fs.writeFile(file, JSON.stringify({ configurations: [manual] }));
    for (const [cStandard, cppStandard] of [['gnu99', 'c++11'], ['c89', 'c++03'], ['gnu11', 'gnu++17']]) {
        const profile = { ...generated, cStandard, cppStandard };
        assert.equal(await writeCppProperties(uri(root), extensionId, profile), managed.name);
        assert.deepEqual(JSON.parse(await fs.readFile(file)).configurations, [manual, { ...managed, cStandard, cppStandard }]);
    }
});

test('generic C/C++ fields do not give the extension ownership of a matching user name', async t => {
    const manual = {
        name: 'Keil Utilities', includePath: ['my-inc'], defines: ['MY_USER_DEFINE'], compilerPath: 'D:/gcc.exe',
        cStandard: 'c11', cppStandard: 'c++17', browse: { path: ['my-inc'], limitSymbolsToIncludedHeaders: true }
    };
    const legacy = { ...managed, name: 'Keil Utility' };
    const { name: _name, configurationProvider: _id, ...generated } = managed;
    const diagnosis = await fixture({ profiles: [manual, legacy] }).run();
    assert.equal(diagnosis.profile, legacy.name);
    const { root, file } = await profileFile(t);
    for (const profiles of [[manual, legacy], [legacy, manual]]) {
        await fs.writeFile(file, JSON.stringify({ configurations: profiles }));
        const options = { promoteManagedToFirst: true };
        assert.equal(await writeCppProperties(uri(root), extensionId, generated, [], options), 'Keil Utilities (2)');
        assert.deepEqual(JSON.parse(await fs.readFile(file)).configurations, [managed, manual]);
        await writeCppProperties(uri(root), extensionId, generated, [], options);
        await writeCppProperties(uri(root), extensionId, undefined, [generated]);
        assert.deepEqual(JSON.parse(await fs.readFile(file)).configurations, [manual]);
    }
    const { customConfigurationVariables: _variables, ...unmarked } = generated;
    const offline = { embedProvider: false };
    for (let i = 0; i < 2; i++) {
        assert.equal(await writeCppProperties(uri(root), extensionId, unmarked, [], offline), managed.name);
    }
    const entries = JSON.parse(await fs.readFile(file)).configurations;
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0], manual);
    assert.equal(entries[1].configurationProvider, undefined);
    assert.equal(entries[1].customConfigurationVariables.keilUtilityWorkspaceFolder, uri(root).toString());
    await writeCppProperties(uri(root), extensionId, undefined, [unmarked]);
    assert.deepEqual(JSON.parse(await fs.readFile(file)).configurations, [manual]);
});

test('selectConfigurationFor honors autoSwitch disabled and respects user-selected non-managed profiles', async t => {
    const { root, file } = await profileFile(t);
    const sourceFile = path.join(root, 'main.c');
    const folderUri = uri(root);
    const folderKey = folderUri.toString();
    const customProfile = {
        name: 'Keil Utilities', configurationProvider: extensionId, mergeConfigurations: true,
        defines: ['__GNUC__=4', '__GNUC_MINOR__=2', '__ARM_ARCH_7M__=1']
    };
    const defaultProfile = { name: 'Win32', includePath: ['${workspaceFolder}/**'] };
    await fs.writeFile(file, JSON.stringify({ configurations: [defaultProfile, customProfile] }));

    const folders = [{ uri: folderUri }];
    const commands = [];
    let activeClient = { name: customProfile.name, folder: undefined };
    let autoSwitch = false;
    vscode.window.activeTextEditor = { document: { uri: uri(sourceFile) } };
    vscode.workspace = {
        isTrusted: true,
        workspaceFolders: folders,
        textDocuments: [],
        getWorkspaceFolder: resource => resource.fsPath.startsWith(root + path.sep) ? folders[0] : undefined,
        fs: {
            readFile: async item => fs.readFile(item.fsPath),
            createDirectory: async item => { await fs.mkdir(item.fsPath, { recursive: true }); },
            rename: async (from, to) => { await fs.rename(from.fsPath, to.fsPath); },
            writeFile: async (item, bytes) => { await fs.writeFile(item.fsPath, bytes); },
            delete: async item => { await fs.unlink(item.fsPath); }
        }
    };
    vscode.extensions.getExtension = () => ({
        isActive: true,
        exports: { getApi: () => ({ registerCustomConfigurationProvider: () => undefined }) }
    });
    vscode.commands.executeCommand = async (...args) => {
        commands.push(args);
        if (args[0] === 'cpptools.activeConfigName') return activeClient.name;
        if (args[0] === 'cpptools.activeConfigCustomVariable') return activeClient.folder;
        if (args[0] === 'cpptools.setActiveConfigName') activeClient = { name: args[1], folder: folderKey };
    };
    const targets = [{
        project: { path: path.join(root, 'board.uvprojx'), targets: [{ name: 'Debug', product: 'ARM', toolchain: 'AC5', groups: [] }] },
        target: {
            name: 'Debug', product: 'ARM', toolchain: 'AC5',
            groups: [{ name: 'Src', files: [{ path: sourceFile }] }]
        },
        tools: {}
    }];
    const provider = new KeilCppProvider(extensionId, '', () => targets, undefined, () => autoSwitch);
    try {
        await provider.registerWithCppTools();
        await provider.syncProperties();
        assert.deepEqual(commands, [], 'autoSwitch disabled does not query or switch cpptools');
        assert.equal(JSON.parse(await fs.readFile(file)).configurations[0].name, 'Win32',
            'autoSwitch disabled does not promote the managed profile ahead of user configs');

        autoSwitch = true;
        provider.resetUserSelectedConfigurations();
        // Calling while cpptools is inactive must not consume the initial custom-profile check.
        const inactiveExtension = vscode.extensions.getExtension;
        vscode.extensions.getExtension = () => ({ isActive: false });
        assert.equal(await provider.selectConfigurationFor(uri(sourceFile)), false);
        vscode.extensions.getExtension = inactiveExtension;
        activeClient = { name: customProfile.name, folder: undefined };
        assert.equal(await provider.selectConfigurationFor(uri(sourceFile)), false,
            'a non-default user profile is respected without calling setActiveConfigName');
        assert.equal(commands.some(call => call[0] === 'cpptools.setActiveConfigName'), false);

        // Switching back to the managed profile explicitly re-enables tracking, and switching
        // from a cpptools default Win32 entry still switches to Keil Utilities.
        provider.resetUserSelectedConfigurations();
        const provider2 = new KeilCppProvider(extensionId, '', () => targets, undefined, () => autoSwitch);
        try {
            await provider2.registerWithCppTools();
            activeClient = { name: 'Win32', folder: undefined };
            await provider2.syncProperties();
            assert.equal(commands.some(call => call[0] === 'cpptools.setActiveConfigName' && call[1] === 'Keil Utilities (2)'), true);
            commands.length = 0;
            activeClient = { name: customProfile.name, folder: undefined };
            assert.equal(await provider2.selectConfigurationFor(uri(sourceFile)), false,
                'manually switching away from Keil Utilities in the same folder is respected');
            assert.equal(commands.some(call => call[0] === 'cpptools.setActiveConfigName'), false);
        } finally {
            provider2.dispose();
        }
    } finally {
        provider.dispose();
    }
});
