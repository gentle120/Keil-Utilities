// Behaviour freeze for the message-dispatch surface (M1).
//
// receive() in src/extension.ts routes ~111 string actions; panels add their
// own `message.action === '...'` checks. When dispatch logic is split into
// handler modules, these literals move file-to-file — but none may vanish or
// appear without being registered here first. This test scans every file in
// src/ (not one fixed path) so the inventory survives the refactor, and pins
// the named action sets and the commandRegistry mapping verbatim.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const repoRoot = path.join(__dirname, '..');

function sourceFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!['node_modules', 'out', 'dist', '.git'].includes(entry.name)) out.push(...sourceFiles(path.join(dir, entry.name)));
        } else if (entry.name.endsWith('.ts')) {
            out.push(path.join(dir, entry.name));
        }
    }
    return out;
}

const allSources = sourceFiles(path.join(repoRoot, 'src')).map(file => fs.readFileSync(file, 'utf8')).join('\n');

function collectActionLiterals(source) {
    const actions = new Set();
    for (const match of source.matchAll(/action\s*===\s*'([a-zA-Z][a-zA-Z0-9]*)'/g)) actions.add(match[1]);
    for (const match of source.matchAll(/\[((?:\s*'[a-zA-Z][a-zA-Z0-9]*'\s*,?)+)\]\s*\.includes\(action\)/g)) {
        for (const lit of match[1].matchAll(/'([a-zA-Z0-9]+)'/g)) actions.add(lit[1]);
    }
    return [...actions].sort();
}

function collectSwitchCases(source, expression) {
    const file = ts.createSourceFile('inventory.ts', source, ts.ScriptTarget.Latest, true);
    const actions = new Set();
    const visit = node => {
        if (ts.isSwitchStatement(node) && node.expression.getText(file) === expression) {
            for (const clause of node.caseBlock.clauses) {
                if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
                    actions.add(clause.expression.text);
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return [...actions];
}

// Handler tables (src/handlers/*.ts) declare actions as object keys at the first
// nesting level inside create*Handlers(); the 8-space anchor keeps option literals
// such as showOpenDialog's filters out of the inventory.
function collectHandlerTableKeys(source) {
    const actions = new Set();
    for (const match of source.matchAll(/^ {8}([a-zA-Z][a-zA-Z0-9]*): (?:async )?[({]/gm)) actions.add(match[1]);
    return [...actions];
}

// Frozen snapshot of every action literal compared against a message action,
// across receive() and all webview panel dispatchers. Edit deliberately when
// adding/removing behaviour — a silent diff here means dispatch was lost.
const HANDLED_ACTIONS = [
    'addFiles', 'addFolder', 'addGroup', 'attach', 'browse', 'browseFirmware', 'build', 'buildAndProgram',
    'buildFlash', 'checkEnvironment', 'clean', 'compareTargets', 'compileFile', 'configureAttach', 'configureDetectionProbe',
    'configureEditorDebug', 'configureFlash',
    'configureInstallation', 'configureLaunch', 'copyArtifactPath', 'copyPath', 'createFile', 'createFolder',
    'createTarget', 'debug', 'debugQuick', 'debuggerDetails', 'debuggerSettings', 'deleteSelection',
    'deleteTarget', 'detectAnyChip', 'detectChip', 'detectInstallation', 'discover', 'down',
    'draftState', 'editSourceOptions', 'excludeSource', 'exitProject', 'export', 'exportAttach',
    'exportCompilationDatabase', 'exportLaunch', 'flash', 'flashToolSettings',
    'import', 'includePaths', 'includeSource', 'inspectSourceOptions', 'installFlashTool',
    'language', 'memorySettings', 'moveFile', 'new', 'open', 'openArtifact', 'openKeil',
    'openMap', 'openOutputFolder', 'openProject', 'openReport', 'output', 'previewFileOptions', 'previewPaths',
    'probeToolSettings', 'problems', 'project', 'pythonSettings',
    'ready', 'rebuild', 'recoverAttach', 'recoverLaunch', 'refresh', 'refreshArtifacts',
    'refreshOutput', 'reload', 'remove', 'removeExternalSources', 'removeFile', 'removeGroup', 'renameGroup', 'renameSelection',
    'reset', 'restoreProject', 'reveal', 'revealArtifact', 'revealPath', 'revealProjectFolder', 'revealSource',
    'save', 'scanDetectionProbes', 'scanProbes', 'select', 'selectCompiler', 'selectFlashBackend', 'selectFlashProbe',
    'setDetectionProbe', 'setFlashBackend', 'setFlashChip', 'setFlashProbe', 'settings', 'setupCpp', 'stop', 'target',
    'targetPaths', 'targetSettings', 'up', 'useProject', 'useTargetFirmware', 'workspaceBuild', 'workspaceRebuild',
];

test('action literal inventory matches the frozen snapshot', () => {
    const tableKeys = sourceFiles(path.join(repoRoot, 'src/handlers'))
        .map(file => fs.readFileSync(file, 'utf8')).flatMap(collectHandlerTableKeys);
    // The report panel's WebviewToHost protocol uses `message.type` for
    // commands. Other `message.type` switches handle host-to-webview data,
    // and switches on event.key or tabs are UI state, not dispatch actions.
    const reportPanel = fs.readFileSync(path.join(repoRoot, 'src', 'reportPanel.ts'), 'utf8');
    const combined = [...new Set([
        ...collectActionLiterals(allSources),
        ...collectSwitchCases(reportPanel, 'message.type'),
        ...tableKeys,
    ])].sort();
    assert.deepEqual(combined, HANDLED_ACTIONS);
});

test('every unit test file is included in both standard test commands', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const collect = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) return collect(file);
        return entry.name.endsWith('.test.cjs') ? [path.relative(repoRoot, file).replaceAll(path.sep, '/')] : [];
    });
    for (const file of collect(path.join(repoRoot, 'test'))) {
        assert.ok(manifest.scripts.test.includes(file), `test script omits ${file}`);
        assert.ok(manifest.scripts['test:unit'].includes(file), `test:unit script omits ${file}`);
    }
});

function setMembers(name) {
    const match = allSources.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
    assert.ok(match, `dispatch anchor missing: const ${name} = new Set([...])`);
    return [...match[1].matchAll(/'([a-zA-Z0-9]+)'|\.\.\.([a-zA-Z0-9]+)/g)]
        .map(m => m[1] ? m[1] : `...${m[2]}`);
}

test('named action sets keep their exact membership', () => {
    assert.deepEqual(setMembers('directoryActions'), ['createFolder', 'createFile', 'addFolder', 'addFiles']);
    assert.deepEqual(setMembers('physicalSourceActions'), ['deleteFile', 'deleteFolder', 'renameFile', 'renameFolder']);
    assert.deepEqual(setMembers('editActions'), [
        '...directoryActions', '...physicalSourceActions',
        'addGroup', 'renameGroup', 'removeGroup', 'removeFile', 'moveFile',
        'includeSource', 'excludeSource', 'editSourceOptions',
    ]);
});

// commandActions: [commandSuffix, action] tuples in src/controllers/commandRegistry.ts.
const registrySource = fs.readFileSync(path.join(repoRoot, 'src', 'controllers', 'commandRegistry.ts'), 'utf8');
const arrayLiteral = registrySource.match(/export const commandActions = \[([\s\S]*?)\n\] as const;/);
assert.ok(arrayLiteral, 'commandRegistry.ts must keep export const commandActions = [...]');
const commandTuples = [...arrayLiteral[1].matchAll(/\['([a-zA-Z0-9]+)',\s*'([a-zA-Z0-9]+)'\]/g)]
    .map(m => [m[1], m[2]]);

test('commandMessage whitelist covers only known actions and matches its snapshot', () => {
    const protocol = fs.readFileSync(path.join(repoRoot, 'src', 'protocol', 'commandMessage.ts'), 'utf8');
    const list = protocol.match(/export const commandMessageActions = \[([\s\S]*?)\] as const;/);
    assert.ok(list, 'src/protocol/commandMessage.ts must keep export const commandMessageActions = [...] as const');
    const whitelist = [...list[1].matchAll(/'([a-zA-Z0-9]+)'/g)].map(m => m[1]);
    assert.deepEqual([...whitelist].sort(), [
        'addFiles', 'addFolder', 'addGroup', 'attach', 'build', 'buildAndProgram', 'buildFlash',
        'checkEnvironment', 'clean', 'compileFile', 'configureAttach', 'configureFlash',
        'configureInstallation', 'configureLaunch', 'copyArtifactPath', 'createFile', 'createFolder',
        'createTarget', 'debug', 'debugQuick', 'debuggerDetails', 'debuggerSettings', 'deleteFile',
        'deleteFolder', 'deleteSelection', 'deleteTarget', 'detectAnyChip', 'detectChip',
        'detectInstallation', 'discover', 'editSourceOptions', 'excludeSource', 'exitProject',
        'exportAttach', 'exportCompilationDatabase', 'exportLaunch', 'flash', 'flashToolSettings',
        'import', 'includePaths', 'includeSource', 'inspectSourceOptions', 'installFlashTool',
        'language', 'memorySettings', 'moveFile', 'open', 'openArtifact', 'openKeil',
        'openOutputFolder', 'openProject', 'output', 'problems', 'project', 'pythonSettings',
        'rebuild', 'recoverAttach', 'recoverLaunch', 'refresh', 'refreshArtifacts', 'refreshOutput',
        'removeExternalSources', 'removeFile', 'removeGroup', 'renameFile', 'renameFolder', 'renameGroup', 'renameSelection',
        'restoreProject', 'revealArtifact', 'revealProjectFolder', 'revealSource', 'scanProbes',
        'selectCompiler', 'selectFlashBackend', 'selectFlashProbe', 'setFlashBackend', 'setFlashChip',
        'setFlashProbe', 'settings', 'setupCpp', 'stop', 'target', 'targetPaths', 'targetSettings',
        'useProject', 'workspaceBuild', 'workspaceRebuild',
    ]);
    assert.equal(new Set(whitelist).size, whitelist.length, 'whitelist must not contain duplicates');
    const universe = new Set([
        ...HANDLED_ACTIONS,
        ...setMembers('directoryActions'), ...setMembers('physicalSourceActions'), ...setMembers('editActions'),
    ]);
    for (const action of whitelist) {
        assert.ok(universe.has(action), `whitelisted action '${action}' is absent from the dispatch snapshot`);
    }
    for (const [, action] of commandTuples) {
        assert.ok(whitelist.includes(action), `command action '${action}' must be whitelisted in commandMessage.ts`);
    }
});

test('commandRegistry mapping matches the frozen snapshot', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const contributed = new Set(manifest.contributes.commands.map(entry => entry.command));
    // Known historical exception: these four are registered at runtime via
    // registerProjectCommands but never contributed in package.json.
    const uncontributed = new Set(['openSource', 'includePaths', 'targetPaths', 'memorySettings']);
    for (const [command] of commandTuples) {
        if (uncontributed.has(command)) continue;
        assert.ok(contributed.has(`keilUtility.${command}`), `command keilUtility.${command} is mapped but not contributed`);
    }
    const actionUniverse = new Set([
        ...HANDLED_ACTIONS,
        ...setMembers('directoryActions'), ...setMembers('physicalSourceActions'), ...setMembers('editActions'),
    ]);
    for (const [, action] of commandTuples) {
        assert.ok(actionUniverse.has(action), `command keilUtility maps to unknown action '${action}'`);
    }
    assert.deepEqual([...commandTuples].sort(), [
        ['addFiles', 'addFiles'], ['addFolder', 'addFolder'], ['addGroup', 'addGroup'], ['attach', 'attach'],
        ['build', 'build'], ['buildAndProgram', 'buildAndProgram'], ['buildFlash', 'buildFlash'],
        ['checkEnvironment', 'checkEnvironment'], ['clean', 'clean'], ['compileFile', 'compileFile'],
        ['configureAttach', 'configureAttach'], ['configureFlash', 'configureFlash'],
        ['configureInstallation', 'configureInstallation'], ['configureLaunch', 'configureLaunch'],
        ['copyArtifactPath', 'copyArtifactPath'], ['createFile', 'createFile'], ['createFolder', 'createFolder'],
        ['createTarget', 'createTarget'], ['debug', 'debug'], ['debuggerDetails', 'debuggerDetails'],
        ['debuggerSettings', 'debuggerSettings'], ['deleteFile', 'deleteFile'], ['deleteFolder', 'deleteFolder'],
        ['deleteSelection', 'deleteSelection'], ['deleteTarget', 'deleteTarget'],
        ['detectInstallation', 'detectInstallation'], ['discover', 'discover'],
        ['editSourceOptions', 'editSourceOptions'], ['excludeSource', 'excludeSource'], ['exitProject', 'exitProject'],
        ['exportAttach', 'exportAttach'], ['exportCompilationDatabase', 'exportCompilationDatabase'],
        ['exportLaunch', 'exportLaunch'], ['flash', 'flash'], ['flashToolSettings', 'flashToolSettings'],
        ['import', 'import'], ['includePaths', 'includePaths'], ['includeSource', 'includeSource'],
        ['inspectSourceOptions', 'inspectSourceOptions'], ['language', 'language'],
        ['memorySettings', 'memorySettings'], ['moveFile', 'moveFile'], ['openArtifact', 'openArtifact'],
        ['openKeil', 'openKeil'], ['openOutputFolder', 'openOutputFolder'], ['openProject', 'openProject'],
        ['openSource', 'open'], ['output', 'output'], ['problems', 'problems'], ['pythonSettings', 'pythonSettings'],
        ['rebuild', 'rebuild'], ['refresh', 'refresh'], ['refreshOutput', 'refreshOutput'],
        ['removeExternalSources', 'removeExternalSources'],
        ['removeFile', 'removeFile'], ['removeGroup', 'removeGroup'], ['renameFile', 'renameFile'],
        ['renameFolder', 'renameFolder'], ['renameGroup', 'renameGroup'], ['renameSelection', 'renameSelection'],
        ['restoreProject', 'restoreProject'], ['revealArtifact', 'revealArtifact'],
        ['revealProjectFolder', 'revealProjectFolder'], ['revealSource', 'revealSource'],
        ['selectCompiler', 'selectCompiler'], ['selectFlashBackend', 'selectFlashBackend'],
        ['selectFlashProbe', 'selectFlashProbe'], ['selectTarget', 'target'], ['settings', 'settings'],
        ['setupCpp', 'setupCpp'], ['stop', 'stop'], ['targetPaths', 'targetPaths'],
        ['targetSettings', 'targetSettings'], ['useProject', 'useProject'],
        ['workspaceBuild', 'workspaceBuild'], ['workspaceRebuild', 'workspaceRebuild'],
    ]);
    assert.equal(commandTuples.length, 76);
});
