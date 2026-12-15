const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const Module = require('node:module');
const workflows = require('../out/src/buildWorkflows');
const uv4 = require('../out/src/uv4');
const { readFirmware } = require('../out/src/artifacts');
const { keilPathKey } = require('../out/src/KeilProjectDocument');
const { readProjectSnapshot } = require('../out/src/projectFiles');
const { optionsFingerprint } = require('../out/src/domain/commandKinds');
const { clangdCompilationArguments } = require('../out/src/compileCommands');

const {
    planWorkspaceBuild,
    runWorkspaceBuild,
    planSingleFileCompile,
    runSingleFileCompile,
    compileCommandsForTarget,
    writeCompilationDatabase,
    exportCompilationDatabase,
    compilationDatabaseMode
} = workflows;

const buildSettings = {};
const workspaceNotifications = [];
const vscode = {
    workspace: {
        getConfiguration: () => ({ get: (key, fallback) => buildSettings[key] ?? fallback })
    },
    window: {
        showInformationMessage: message => { workspaceNotifications.push(message); },
        showErrorMessage: message => { workspaceNotifications.push(message); }
    }
};
const originalLoad = Module._load;
let BuildOperations;
try {
    Module._load = function (request, parent, isMain) {
        return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    ({ BuildOperations } = require('../out/src/features/buildOperations'));
} finally {
    Module._load = originalLoad;
}

const project = (name, targetName = 'Debug') => ({
    projectPath: path.join('C:\\workspace', `${name}.uvprojx`),
    targetName,
    order: 100
});

test('plans workspace builds with explicit targets and stable order', () => {
    const plan = planWorkspaceBuild([
        { ...project('z'), order: 20 },
        { ...project('a'), order: 10 },
        { ...project('a'), order: 10 }
    ], 'rebuild');
    assert.deepEqual(plan.map(entry => [entry.projectPath, entry.targetName]), [
        ['C:\\workspace\\a.uvprojx', 'Debug'],
        ['C:\\workspace\\z.uvprojx', 'Debug']
    ]);
    assert(plan.every(entry => entry.action === 'rebuild'));
});

test('runs workspace builds serially and stops before the next project on failure', async () => {
    const calls = [];
    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [
            { ...project('a'), order: 1 },
            { ...project('b'), order: 2 }
        ],
        action: 'build',
        run: async (_executable, action, projectPath, targetName) => {
            calls.push([action, projectPath, targetName]);
            return { code: projectPath.includes('a.') ? 2 : 0, signal: null, output: '' };
        }
    });
    assert.deepEqual(calls, [['build', 'C:\\workspace\\a.uvprojx', 'Debug']]);
    assert.equal(result.success, false);
    assert.deepEqual(result.outcomes.map(outcome => outcome.status), ['failed', 'skipped']);
    assert.equal(result.results.length, 1);
    assert.equal(result.failed?.entry.projectPath, 'C:\\workspace\\a.uvprojx');
});

test('continues with remaining projects when continueOnError is enabled', async () => {
    const calls = [];
    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [
            { ...project('a'), order: 1 },
            { ...project('b'), order: 2 },
            { ...project('c'), order: 3 }
        ],
        continueOnError: true,
        run: async (_executable, _action, projectPath) => {
            calls.push(projectPath);
            return { code: projectPath.includes('b.') ? 2 : 0, signal: null, output: '' };
        }
    });
    assert.equal(calls.length, 3);
    assert.equal(result.success, false);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failed?.entry.projectPath, project('b').projectPath);
    assert.deepEqual(result.outcomes.map(outcome => outcome.status), ['success', 'failed', 'success']);
});

test('keeps a parallel build failure as failed when continueOnError is disabled', async () => {
    const failedEntry = project('failed');
    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [failedEntry],
        maxParallel: 2,
        run: async () => ({ code: 2, signal: null, output: '' })
    });

    assert.equal(result.outcomes[0].status, 'failed');
    assert.equal(result.failures.length, 1);
    assert.equal(result.failed?.entry.projectPath, failedEntry.projectPath);
    assert.equal(result.failed?.result?.code, 2);
    assert.equal(result.cancelled, false);
    assert.equal(result.success, false);
});

test('a parallel runner exception stops queued projects and preserves the in-flight cancellation', async () => {
    const failedEntry = project('runner-failed');
    const inFlightEntry = project('runner-in-flight');
    const queuedEntry = project('runner-queued');
    const runnerError = new Error('UV4 runner failed');
    const calls = [];
    let inFlightStartedResolve;
    const inFlightStarted = new Promise(resolve => { inFlightStartedResolve = resolve; });
    let inFlightCancelled = false;

    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [failedEntry, inFlightEntry, queuedEntry],
        maxParallel: 2,
        run: async (_executable, _action, projectPath, _targetName, signal) => {
            calls.push(projectPath);
            if (projectPath === failedEntry.projectPath) {
                await inFlightStarted;
                throw runnerError;
            }
            if (projectPath === inFlightEntry.projectPath) {
                inFlightStartedResolve();
                return new Promise((resolve, reject) => {
                    const timer = setTimeout(() => resolve({ code: 0, signal: null, output: '' }), 100);
                    signal.addEventListener('abort', () => {
                        inFlightCancelled = true;
                        clearTimeout(timer);
                        reject(new Error('in-flight UV4 runner stopped'));
                    }, { once: true });
                });
            }
            return { code: 0, signal: null, output: '' };
        }
    });

    assert.deepEqual(calls, [failedEntry.projectPath, inFlightEntry.projectPath]);
    assert.equal(inFlightCancelled, true);
    assert.equal(result.failed?.entry.projectPath, failedEntry.projectPath);
    assert.equal(result.failed?.error, runnerError);
    assert.deepEqual(result.outcomes.map(outcome => outcome.status), ['failed', 'cancelled', 'skipped']);
    assert.equal(result.cancelled, false, 'internal fail-fast must not mask the original failure');
});

test('a completed workspace build is not cancelled by a stop during final log handling', async () => {
    const controller = new AbortController();
    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [project('completed')],
        signal: controller.signal,
        run: async () => {
            const finished = { code: 0, signal: null, output: '', cancelled: false };
            controller.abort();
            return finished;
        }
    });

    assert.equal(result.outcomes[0].status, 'success');
    assert.equal(result.cancelled, false);
    assert.equal(result.success, true);
});

test('a user stop is not a workspace failure and skips the remaining work in either execution mode', async () => {
    for (const maxParallel of [1, 2]) {
        const controller = new AbortController();
        const result = await runWorkspaceBuild({
            executable: 'UV4.exe', entries: [project('board'), project('board', 'Release')],
            maxParallel, signal: controller.signal,
            run: async () => {
                controller.abort();
                return { code: null, signal: 'SIGTERM', cancelled: true, output: '' };
            }
        });
        assert.equal(result.cancelled, true);
        assert.deepEqual(result.outcomes.map(outcome => outcome.status), ['cancelled', 'cancelled']);
        assert.deepEqual(result.failures, []);
    }
});

test('parallelizes different projects and keeps one project serial', async () => {
    let active = 0;
    let peak = 0;
    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [
            { ...project('a'), targetName: 'Debug', order: 1 },
            { ...project('a'), targetName: 'Release', order: 2 },
            { ...project('b'), order: 3 },
            { ...project('c'), order: 4 }
        ],
        maxParallel: 2,
        run: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise(resolve => setTimeout(resolve, 20));
            active -= 1;
            return { code: 0, signal: null, output: '' };
        }
    });
    assert.equal(result.success, true);
    assert.equal(peak, 2);
    assert.deepEqual(result.outcomes.map(outcome => outcome.status), ['success', 'success', 'success', 'success']);
});

test('does not overlap builds that share an output directory through a junction', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-shared-output-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const physicalOutput = path.join(root, 'shared');
    const alias = path.join(root, 'alias');
    await fs.mkdir(physicalOutput);
    await fs.symlink(physicalOutput, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const running = new Set();
    const result = await runWorkspaceBuild({
        executable: 'UV4.exe',
        entries: [
            { ...project('first'), resourcePaths: [path.join(physicalOutput, 'not-created')] },
            { ...project('second'), resourcePaths: [path.join(alias, 'not-created')] }
        ],
        maxParallel: 2,
        run: async (_executable, _action, projectPath) => {
            assert.equal(running.size, 0, 'shared output work is serialized even before the output exists');
            running.add(projectPath);
            await new Promise(resolve => setImmediate(resolve));
            running.delete(projectPath);
            return { code: 0, signal: null, output: '' };
        }
    });
    assert.equal(result.success, true);
});

test('rejects an empty workspace build instead of reporting a no-op success', async () => {
    await assert.rejects(runWorkspaceBuild({ executable: 'UV4.exe', entries: [] }), /No Keil targets/);
});

async function workspaceFixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-workspace-build-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const projects = [];
    const attempts = [];
    const diagnostics = [];
    const statuses = [];
    const notes = [];
    const host = {
        projects,
        projectIndex: new Map(),
        remembered: new Map(),
        output: { show() {}, append(chunk) { notes.push(chunk); }, appendLine(line) { notes.push(line); } },
        current() {},
        t(key, value) { return `${key}: ${value ?? ''}`; },
        statusText: status => status.kind,
        async findKeil() { return 'UV4.exe'; },
        checkDirty() {},
        async preflight() {},
        async saveSources() { return true; },
        setSnapshot() {},
        update() {},
        clearBuildReport() { diagnostics.length = 0; },
        setBuildAttempt() {},
        setBuildStatus(status) { statuses.push(status.kind); },
        withOperation(_action, _task, execute) { return execute(new AbortController().signal); },
        publishReport() {},
        publishWorkspaceDiagnostics(entries) { diagnostics.push(...entries); },
        async readBuildArtifacts() { return []; },
        async publishBuildArtifacts() { return { paths: new Set() }; },
        async captureReportMemory() {},
        recordBuildHistory(attempt) { attempts.push(attempt); }
    };
    t.after(() => {
        for (const key of Object.keys(buildSettings)) delete buildSettings[key];
        workspaceNotifications.length = 0;
    });
    async function add(name, targets = ['A'], options) {
        const file = path.join(root, `${name}.uvprojx`);
        const xml = `<Project><Targets>${targets.map(target => `<Target><TargetName>${target}</TargetName>
            <TargetOption><TargetArmAds/><TargetCommonOption><OutputDirectory>Objects\\</OutputDirectory>
            <OutputName>app</OutputName><CreateExecutable>1</CreateExecutable></TargetCommonOption></TargetOption>
            </Target>`).join('')}</Targets></Project>`;
        await fs.writeFile(file, xml);
        if (options !== undefined) await fs.writeFile(path.join(root, `${name}.uvoptx`), options);
        projects.push(file);
        return file;
    }
    return { root, host, attempts, diagnostics, statuses, notes, add, operations: new BuildOperations(host) };
}

const buildResult = (target, output = '', errors = 0, warnings = 0) => ({
    code: errors ? 2 : warnings ? 1 : 0, signal: null,
    output: `${output}\n"${target}" - ${errors} Error(s), ${warnings} Warning(s).\n`
});

test('workspace builds reveal output only as requested and leave task presentation to VS Code', async t => {
    const { add, host, operations, notes } = await workspaceFixture(t);
    await add('firmware');
    let result;
    const reveals = [];
    host.output.show = preserveFocus => reveals.push({ preserveFocus, when: notes.length ? 'end' : 'start' });
    t.mock.method(uv4, 'runUv4', async () => result);
    for (const [mode, errors, warnings, withTask, expected] of [
        [undefined, 0, 0, false, 'start'],
        [undefined, 0, 1, false, 'start'],
        [undefined, 1, 0, false, 'start'],
        ['onError', 0, 0, false, undefined],
        ['onError', 0, 1, false, undefined],
        ['onError', 1, 0, false, 'end'],
        ['always', 1, 0, false, 'start'],
        ['never', 1, 0, false, undefined],
        ['always', 1, 0, true, undefined]
    ]) {
        buildSettings.buildOutput = mode;
        result = buildResult('A', 'build log', errors, warnings);
        notes.length = reveals.length = 0;
        const task = withTask ? { signal: new AbortController().signal, write() {} } : undefined;
        assert.equal(await operations.buildWorkspace('rebuild', task), !errors);
        assert.deepEqual(reveals, expected ? [{ preserveFocus: true, when: expected }] : []);
        assert.ok(notes.length, 'quiet builds still write the log');
    }
});

test('workspace builds keep warnings from non-active targets and write a final result', async t => {
    const { add, host, operations, notes, statuses } = await workspaceFixture(t);
    const first = await add('active');
    await add('other');
    const active = host.snapshot = await readProjectSnapshot(first);
    host.current = () => ({ project: active.project, target: active.project.targets[0] });
    t.mock.method(uv4, 'runUv4', async (_tool, _action, file, target, _signal, _before, write) => {
        const result = file === first ? buildResult(target) : buildResult(target, 'warning W123: unused', 0, 1);
        write(result.output);
        return result;
    });
    assert.equal(await operations.buildWorkspace('build'), true);
    assert.equal(statuses.at(-1), 'warnings');
    assert.equal(notes.at(-1), 'warnings');
    assert.equal(notes.join('\n').match(/warning W123/g)?.length, 1);
});

test('a stopped workspace build does not publish partial errors or misleading failure summaries', async t => {
    const { add, host, operations, notes, diagnostics, statuses } = await workspaceFixture(t);
    const file = await add('cancelled');
    const active = host.snapshot = await readProjectSnapshot(file);
    host.current = () => ({ project: active.project, target: active.project.targets[0] });
    const controller = new AbortController();
    host.withOperation = (_action, _task, run) => run(controller.signal);
    let report;
    host.publishReport = parsed => { report = parsed; };
    t.mock.method(uv4, 'runUv4', async () => {
        controller.abort();
        return { ...buildResult('A', 'src\\a.c(3): error E123: partial', 1), cancelled: true };
    });
    assert.equal(await operations.buildWorkspace('build'), false);
    assert.equal(statuses.at(-1), 'cancelled');
    assert.equal(report, undefined);
    assert.deepEqual(diagnostics, []);
    assert.doesNotMatch(notes.join('\n'), /workspaceBuildFailed/);
    assert.equal(notes.at(-1), 'cancelled');
    assert.deepEqual(workspaceNotifications, []);
});

test('workspace output reports an empty or clipped UV4 log and keeps final-only logs', async t => {
    const { add, operations, notes } = await workspaceFixture(t);
    await add('check');
    const run = t.mock.method(uv4, 'runUv4', async () => ({ code: 2, signal: null, output: '' }));
    assert.equal(await operations.buildWorkspace('build'), false);
    assert.match(notes.join('\n'), /noLog/);
    run.mock.mockImplementationOnce(async () => ({ ...buildResult('A', 'error: missing linker file', 1), outputTruncated: true }));
    assert.equal(await operations.buildWorkspace('build'), false);
    assert.match(notes.join('\n'), /missing linker file[\s\S]*buildLogTruncated/);
});

test('an early workspace failure or cancellation retains an attempt instead of reverting to disk', async t => {
    const { host, add, operations } = await workspaceFixture(t);
    const file = await add('active');
    const snapshot = await readProjectSnapshot(file);
    host.snapshot = snapshot;
    host.current = () => ({ project: snapshot.project, target: snapshot.project.targets[0] });
    let shown;
    host.setBuildAttempt = value => { shown = value; };
    host.saveSources = async () => false;
    assert.equal(await operations.buildWorkspace('build'), false);
    assert.equal(shown?.status.kind, 'cancelled');
    host.preflight = async () => { throw new Error('stale'); };
    await assert.rejects(operations.buildWorkspace('rebuild'), /stale/);
    assert.equal(shown?.status.kind, 'failed');
    assert.equal(shown.projectPath, file);
    assert.equal(shown.target, 'A');
});

test('workspace rebuild uses valid remembered inactive targets and ignores obsolete preferences', async t => {
    const { add, host, operations, attempts } = await workspaceFixture(t);
    const options = `<ProjectOpt><Target><TargetName>A</TargetName><TargetOption><OPTFL>
        <IsCurrentTarget>1</IsCurrentTarget></OPTFL></TargetOption></Target></ProjectOpt>`;
    const locallySelected = await add('locally-selected', ['A', 'B'], options);
    const editedExternally = await add('edited-externally', ['A', 'B'], options);
    const targetRemoved = await add('target-removed', ['First', 'A'], options);
    host.remembered.set(keilPathKey(locallySelected), { target: 'B', optionsFingerprint: optionsFingerprint(Buffer.from(options)) });
    host.remembered.set(keilPathKey(editedExternally), { target: 'B', optionsFingerprint: optionsFingerprint(Buffer.from(`${options}\n`)) });
    host.remembered.set(keilPathKey(targetRemoved), { target: 'B', optionsFingerprint: optionsFingerprint(Buffer.from(options)) });
    const targets = [];
    t.mock.method(uv4, 'runUv4', async (_tool, _action, file, target) => {
        targets.push([file, target]);
        return buildResult(target);
    });

    assert.equal(await operations.buildWorkspace('rebuild'), true);
    assert.deepEqual(targets, [[locallySelected, 'B'], [editedExternally, 'A'], [targetRemoved, 'A']]);
    assert.deepEqual(attempts.map(({ target }) => target), ['B', 'A', 'A']);
});

test('silencing a workspace project does not invalidate its remembered target', async t => {
    const { add, host, operations } = await workspaceFixture(t);
    const options = `<ProjectOpt><Target><TargetName>A</TargetName><TargetOption><OPTFL>
        <IsCurrentTarget>1</IsCurrentTarget></OPTFL><OPTTT><BeepAtEnd>1</BeepAtEnd></OPTTT>
        </TargetOption></Target></ProjectOpt>`;
    const file = await add('locally-selected', ['A', 'B'], options);
    const key = keilPathKey(file);
    const fingerprint = optionsFingerprint(Buffer.from(options));
    host.remembered.set(key, { target: 'B', optionsFingerprint: fingerprint });
    host.advanceRememberedTarget = async (before, after) => {
        assert.equal(optionsFingerprint(before.optionsBytes), fingerprint);
        const saved = host.remembered.get(key);
        host.remembered.set(key, { ...saved, optionsFingerprint: optionsFingerprint(after.optionsBytes) });
    };
    const targets = [];
    t.mock.method(uv4, 'runUv4', async (_tool, _action, _file, target) => {
        targets.push(target);
        return buildResult(target);
    });

    assert.equal(await operations.buildWorkspace('rebuild'), true);
    assert.match((await readProjectSnapshot(file)).optionsBytes.toString(), /<BeepAtEnd>0<\/BeepAtEnd>/);
    assert.equal(await operations.buildWorkspace('rebuild'), true);
    assert.deepEqual(targets, ['B', 'B']);
});

test('workspace continueOnError builds other projects after a malformed options file', async t => {
    const { add, operations, statuses, notes } = await workspaceFixture(t);
    const first = await add('first');
    await add('broken', ['A'], '<not-options>');
    const last = await add('last');
    buildSettings['workspaceBuild.continueOnError'] = true;
    const built = [];
    t.mock.method(uv4, 'runUv4', async (_tool, _action, file, target) => {
        built.push(file);
        return buildResult(target);
    });

    assert.equal(await operations.buildWorkspace('build'), false);
    assert.deepEqual(built, [first, last]);
    assert.equal(statuses.at(-1), 'failed');
    assert(notes.some(note => /broken\.uvprojx/.test(note)));
    assert(workspaceNotifications.some(message => /broken\.uvprojx/.test(message)));
});

test('workspace builds aggregate source diagnostics from all attempted projects', async t => {
    const { add, operations, diagnostics, statuses } = await workspaceFixture(t);
    await add('fails');
    await add('warns');
    buildSettings['workspaceBuild.continueOnError'] = true;
    t.mock.method(uv4, 'runUv4', async (_tool, _action, file, target) => file.endsWith('fails.uvprojx')
        ? buildResult(target, 'src\\error.c(3): error E123: Compiler error', 1)
        : buildResult(target, 'src\\warn.c(2): warning W123: Compiler warning', 0, 1));

    assert.equal(await operations.buildWorkspace('build'), false);
    assert.deepEqual(diagnostics.map(({ file, severity }) => [path.basename(file), severity]),
        [['error.c', 'error'], ['warn.c', 'warning']]);
    assert.equal(statuses.at(-1), 'failed');
});

test('workspace builds publish each project artifacts before shared native outputs can change again', async t => {
    const { root, add, host, operations } = await workspaceFixture(t);
    await add('first');
    await add('second');
    const output = path.join(root, 'Objects', 'app.axf');
    await fs.mkdir(path.dirname(output));
    buildSettings['workspaceBuild.maxParallel'] = 2;
    t.mock.method(uv4, 'runUv4', async (_tool, _action, file, target, _signal, beforeSpawn) => {
        await beforeSpawn();
        await fs.writeFile(output, path.basename(file));
        return buildResult(target);
    });
    const published = [];
    host.publishBuildArtifacts = async (snapshot, target, images) => {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(target.executable, output);
        assert.equal(images.confirmed, true);
        assert.equal(images.after.path, output);
        published.push([path.basename(snapshot.project.path), await fs.readFile(output, 'utf8')]);
        return { paths: new Set([keilPathKey(output)]) };
    };

    assert.equal(await operations.buildWorkspace('build'), true);
    assert.deepEqual(published, [['first.uvprojx', 'first.uvprojx'], ['second.uvprojx', 'second.uvprojx']]);
});

test('workspace builds compare spawn-time artifacts and capture only verified listings', async t => {
    const { root, add, host, attempts, operations } = await workspaceFixture(t);
    await add('board');
    const output = path.join(root, 'Objects', 'app.axf');
    const map = path.join(root, 'Objects', 'app.map');
    await fs.mkdir(path.dirname(output));
    let expectedBaseline;
    let actualBaseline;
    const verified = new Set([keilPathKey(map)]);
    const memory = { mapPath: map };
    t.mock.method(uv4, 'runUv4', async (_tool, _action, _file, target, _signal, beforeSpawn) => {
        await fs.writeFile(output, 'existing executable');
        await fs.writeFile(map, 'existing map');
        expectedBaseline = await Promise.all([readFirmware(output), readFirmware(map)]);
        await beforeSpawn();
        await fs.writeFile(output, 'new executable');
        await fs.writeFile(map, 'new map');
        return buildResult(target);
    });
    host.readBuildArtifacts = async () => Promise.all([readFirmware(output), readFirmware(map)]);
    host.publishBuildArtifacts = async (_snapshot, _target, images) => {
        actualBaseline = [images.before, images.beforeArtifacts];
        return { paths: verified };
    };
    host.captureReportMemory = async (_project, _target, { paths }) => paths === verified ? memory : undefined;

    assert.equal(await operations.buildWorkspace('build'), true);
    assert.deepEqual(actualBaseline, [expectedBaseline[0], expectedBaseline]);
    assert.equal(attempts[0].capturedMemory, memory);
});

test('workspace build does not publish a confirmed image after an abort', async t => {
    const { root, add, host, operations } = await workspaceFixture(t);
    await add('board');
    const output = path.join(root, 'Objects', 'app.axf');
    await fs.mkdir(path.dirname(output));
    const controller = new AbortController();
    host.withOperation = (_action, _task, run) => run(controller.signal);
    host.readBuildArtifacts = async () => [];
    t.mock.method(uv4, 'runUv4', async (_tool, _action, _file, target, _signal, beforeSpawn) => {
        await beforeSpawn();
        await fs.writeFile(output, 'new executable');
        controller.abort();
        return buildResult(target);
    });
    const published = [];
    host.publishBuildArtifacts = async (_snapshot, _target, images) => {
        published.push(images.confirmed);
        return { paths: new Set() };
    };

    await operations.buildWorkspace('build');
    assert.deepEqual(published, [false]);
});

test('workspace builds reuse an unchanged active snapshot without activating an inactive project', async t => {
    const { add, host, operations } = await workspaceFixture(t);
    const file = await add('active');
    await add('inactive');
    const active = await readProjectSnapshot(file);
    host.snapshot = active;
    host.current = () => ({ project: active.project, target: active.project.targets[0] });
    const replacements = [];
    host.setSnapshot = next => replacements.push(next.project.path);
    const reports = [];
    host.publishReport = report => reports.push(report);
    t.mock.method(uv4, 'runUv4', async (_tool, _action, _file, target, _signal, beforeSpawn) => {
        await beforeSpawn();
        return buildResult(target);
    });

    assert.equal(await operations.buildWorkspace('build'), true);
    assert.deepEqual(replacements, []);
    assert.equal(reports.length, 1);
});

test('single-file build records its wall-clock start separately from its elapsed time', async t => {
    const { add, host, operations, attempts, notes } = await workspaceFixture(t);
    const file = await add('single');
    const selected = await readProjectSnapshot(file);
    const [initial] = selected.project.targets;
    const source = path.join(path.dirname(file), 'main.c');
    const target = { ...initial, armCpu: 'Cortex-M3', groups: [{ name: 'App', files: [{ name: 'main.c', path: source }] }] };
    Object.assign(host, {
        snapshot: selected, current: () => ({ project: selected.project, target }),
        revision: 1, disposed: false, cppSync: Promise.resolve(),
        cppTargets: [{ target, tools: { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' } }]
    });
    const reveals = [];
    host.output.show = preserveFocus => reveals.push(preserveFocus);
    const compile = t.mock.method(workflows, 'runSingleFileCompile', async () => buildResult('A'));
    const before = Date.now();

    assert.equal(await operations.compileSource(selected, target, source, 1), true);
    assert.equal(attempts.length, 1);
    assert(attempts[0].started >= before && attempts[0].started <= Date.now(), 'stored times are Unix timestamps');
    assert(attempts[0].elapsed >= 0 && attempts[0].elapsed < 10_000);
    assert.deepEqual(reveals.splice(0), [true], 'a single-file build shows the log and leaves the editor focused');
    buildSettings.buildOutput = 'onError';
    compile.mock.mockImplementationOnce(async () => ({ ...buildResult('A'), cancelled: true }));
    assert.equal(await operations.compileSource(selected, target, source, 1), false);
    assert.deepEqual(reveals, []);
    compile.mock.mockImplementationOnce(async () => buildResult('A', 'main.c(4): error: missing value', 1));
    assert.equal(await operations.compileSource(selected, target, source, 1), false);
    assert.deepEqual(reveals, [true]);
    assert.match(notes.join('\n'), /main.c\(4\): error: missing value/);
    compile.mock.mockImplementationOnce(async () => ({ code: null, signal: 'SIGKILL', output: '', timedOut: true }));
    assert.equal(await operations.compileSource(selected, target, source, 1), false);
    assert.match(notes.join('\n'), /singleCompileTimeout/);
});

test('plans an exact ARM single-file compiler invocation', () => {
    const root = path.join(os.tmpdir(), 'keil-workflow');
    const sourcePath = path.join(root, 'src', 'main.c');
    const target = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC6',
        cpu: 'CPUTYPE("Cortex-M4")',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: sourcePath }] }],
        controls: { includePath: '.\\Inc', define: 'DEBUG', undefine: '', misc: '-mthumb' },
        native: { paths: [], memory: [] }
    };
    const plan = planSingleFileCompile({
        projectPath: path.join(root, 'Board.uvprojx'),
        target,
        sourcePath,
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe', compilerExecutable: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe' }
    });
    assert.equal(plan.supported, true);
    assert.equal(plan.executable.toLowerCase(), 'c:\\keil\\arm\\armclang\\bin\\armclang.exe');
    assert(plan.args.includes('-c'));
    assert(plan.args.includes(sourcePath));
    assert(plan.args.some(arg => arg === '-DDEBUG'));
    assert(plan.args.some(arg => arg.endsWith(path.join('Inc'))));
});

test('rejects legacy single-file compile rather than silently changing project semantics', () => {
    const target = {
        name: 'Debug',
        product: 'C51',
        toolchain: 'C51',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: 'C:\\workspace\\main.c' }] }],
        native: { paths: [], memory: [] }
    };
    const plan = planSingleFileCompile({
        projectPath: 'C:\\workspace\\Board.uvproj',
        target,
        sourcePath: 'C:\\workspace\\main.c',
        environment: { compilerExecutable: 'C:\\Keil\\C51\\BIN\\C51.exe' }
    });
    assert.equal(plan.supported, false);
    assert.match(plan.reason, /ARM/i);
});

test('plans an AC5 single-file compile and rejects mismatched compiler binaries', () => {
    const base = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC5',
        armCpu: 'Cortex-M3',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: 'C:\\workspace\\main.c' }] }],
        controls: { includePath: '', define: '', undefine: 'LEGACY_API OLD_API', misc: '--fpu=FPV4-SP-D16' },
        native: { paths: [], memory: [] }
    };
    const ac5 = planSingleFileCompile({
        projectPath: 'C:\\workspace\\Board.uvprojx',
        target: base,
        sourcePath: 'C:\\workspace\\main.c',
        environment: { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' }
    });
    assert.equal(ac5.supported, true);
    assert.equal(path.basename(ac5.executable).toLowerCase(), 'armcc.exe');
    assert(ac5.args.includes('--cpu=Cortex-M3'));
    assert(ac5.args.includes('--c99'));
    assert(ac5.args.includes('--fpu=FPV4-SP-D16'));
    assert(ac5.args.includes('-ULEGACY_API'));
    assert(ac5.args.includes('-UOLD_API'));
    assert(ac5.args.includes('-c'));
    assert(ac5.args.some(argument => argument.endsWith('.o')));
    const wrongCompiler = planSingleFileCompile({
        projectPath: 'C:\\workspace\\Board.uvprojx',
        target: { ...base, toolchain: 'AC6' },
        sourcePath: 'C:\\workspace\\main.c',
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armcc.exe' }
    });
    assert.equal(wrongCompiler.supported, false);
    assert.match(wrongCompiler.reason, /compiler executable/i);
});

test('exports target-specific ARM compilation commands and writes JSON', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-compile-db-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'main.c');
    await fs.writeFile(source, 'int main(void) { return 0; }\n');
    const target = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC6',
        armCpu: 'Cortex-M3',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: source }] }],
        controls: { includePath: '', define: 'DEBUG', undefine: '', misc: '' },
        native: { paths: [], memory: [] }
    };
    const records = compileCommandsForTarget({
        projectPath: path.join(root, 'Board.uvprojx'),
        target,
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe', compilerExecutable: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe' }
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].file, source);
    assert(records[0].arguments.includes('-c'));
    const destination = path.join(root, 'compile_commands.json');
    await writeCompilationDatabase(destination, records);
    assert.deepEqual(JSON.parse(await fs.readFile(destination, 'utf8')), records);
});

test('exports ARM AC5 native commands for C and C++ sources', () => {
    const root = path.join(os.tmpdir(), 'keil-ac5-commands');
    const cSource = path.join(root, 'main.c');
    const cppSource = path.join(root, 'main.cpp');
    const target = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC5',
        armCpu: '"Cortex-M3"',
        groups: [{
            name: 'App',
            files: [{ name: 'main.c', path: cSource }, { name: 'main.cpp', path: cppSource }]
        }],
        controls: {
            includePath: '.\\Inc', define: 'DEBUG=1', undefine: '',
            native: { Optim: '2', uC99: '1', interw: '1', OneElfS: '1', vShortEn: '1', vShortWch: '1', wLevel: '2' }
        },
        native: { paths: [], memory: [] }
    };
    const records = compileCommandsForTarget({
        projectPath: path.join(root, 'Board.uvprojx'),
        target,
        environment: { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' }
    });
    assert.equal(records.length, 2);
    const c = records.find(record => record.file === cSource);
    const cpp = records.find(record => record.file === cppSource);
    assert(c && cpp, 'both AC5 source files are exported');
    assert.equal(path.basename(c.arguments[0]).toLowerCase(), 'armcc.exe');
    assert.equal(cpp.arguments[0], c.arguments[0]);
    for (const record of [c, cpp]) {
        assert(record.arguments.includes('--cpu=Cortex-M3'));
        assert(record.arguments.includes('--apcs=interwork'));
        assert(record.arguments.includes('--thumb'));
        assert(record.arguments.includes(`-I${path.join(root, 'Inc')}`));
        assert(record.arguments.includes('-DDEBUG=1'));
        assert(record.arguments.includes('-O1'));
        assert(!record.arguments.some(arg => arg === '--short_enums' || arg === '--short_wchar'));
        assert(record.arguments.includes('-c'));
        assert(record.arguments.includes('-o'));
        assert(record.arguments.some(argument => argument.endsWith('.o')));
    }
    assert(c.arguments.includes('--c99'));
    assert(!c.arguments.includes('--cpp'));
    assert(cpp.arguments.includes('--cpp'));
    assert(!cpp.arguments.includes('--c99'));
});

test('ARM AC5 single-file C++ compilation uses the validated armcc driver', () => {
    const input = armInput();
    input.target.toolchain = 'AC5';
    input.sourcePath = path.join(path.dirname(input.sourcePath), 'main.cpp');
    input.target.groups[0].files[0] = { name: 'main.cpp', path: input.sourcePath };
    const compilerExecutable = 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe';
    input.environment = { compilerExecutable };

    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    assert.equal(plan.executable, compilerExecutable);
    assert(plan.args.includes('--cpp'));
});

test('ARM AC5 keeps a file-level macro definition after a target-level undefine', () => {
    const input = armInput('-UDISABLED_IN_MISC');
    input.target.toolchain = 'AC5';
    input.target.controls.undefine = 'FEATURE STILL_DISABLED';
    input.target.groups[0].controls = { includePath: '', define: 'GROUP_FEATURE=1', undefine: '', misc: '' };
    input.target.groups[0].files[0].controls = { includePath: '', define: 'FEATURE=2', undefine: 'GROUP_FEATURE', misc: '' };
    input.environment = { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' };

    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    assert.deepEqual(plan.args.filter(arg => /^-[DU]/.test(arg)), [
        '-DFEATURE=2', '-USTILL_DISABLED', '-UDISABLED_IN_MISC', '-UGROUP_FEATURE'
    ]);
});

test('rewrites AC5 commands into clangd-compatible arguments', () => {
    const root = path.join(os.tmpdir(), 'keil-ac5-clangd');
    const source = path.join(root, 'main.c');
    const target = {
        name: 'Debug',
        product: 'ARM',
        toolchain: 'AC5',
        armCpu: 'Cortex-M4.fp',
        groups: [{ name: 'App', files: [{ name: 'main.c', path: source }] }],
        controls: { includePath: '', define: '', undefine: '', native: { Optim: '1', uC99: '1', interw: '1' } },
        native: { paths: [], memory: [] }
    };
    const records = compileCommandsForTarget({
        projectPath: path.join(root, 'Board.uvprojx'),
        target,
        mode: 'clangd',
        environment: { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' }
    });
    assert.equal(records.length, 1);
    const args = records[0].arguments;
    assert(args.includes('--target=arm-arm-none-eabi'));
    assert(args.includes('-mcpu=cortex-m4'));
    assert(args.includes('-mfpu=fpv4-sp-d16'));
    assert(args.includes('-mfloat-abi=hard'));
    assert(args.includes('-std=c99'));
    assert(args.includes('-mthumb'));
    assert(!args.includes('-Ospace'));
    assert(!args.some(argument => /^--(?:cpu|apcs|c99|cpp|diag)/.test(argument)));
});

test('normalizes the compilation database output mode', () => {
    assert.equal(compilationDatabaseMode(undefined), 'native');
    assert.equal(compilationDatabaseMode(''), 'native');
    assert.equal(compilationDatabaseMode('native'), 'native');
    assert.equal(compilationDatabaseMode('clangd'), 'clangd');
    assert.equal(compilationDatabaseMode(' CLANGD '), 'clangd');
    assert.equal(compilationDatabaseMode('unsupported'), 'native');
});

test('merges compilation databases by source file and preserves unrelated entries', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-merge-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    const source = path.join(root, 'main.c');
    const other = path.join(root, 'other.c');
    const added = path.join(root, 'added.c');
    await fs.writeFile(destination, `${JSON.stringify([
        { directory: root, file: source, arguments: ['old'] },
        { directory: root, file: other, arguments: ['keep'] },
        { directory: root, file: source, arguments: ['duplicate'] }
    ])}\n`);
    await writeCompilationDatabase(destination, [
        { directory: root, file: source, arguments: ['new'] },
        { directory: root, file: added, arguments: ['added'] }
    ]);
    assert.deepEqual(JSON.parse(await fs.readFile(destination, 'utf8')), [
        { directory: root, file: source, arguments: ['new'] },
        { directory: root, file: other, arguments: ['keep'] },
        { directory: root, file: added, arguments: ['added'] }
    ]);
});

test('merges a relative stored directory against the database directory', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-relative-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, `${JSON.stringify([
        { directory: '.', file: 'src/main.c', arguments: ['old'] }
    ])}\n`);
    await writeCompilationDatabase(destination, [
        { directory: root, file: path.join(root, 'src', 'main.c'), arguments: ['new'] }
    ]);
    assert.deepEqual(JSON.parse(await fs.readFile(destination, 'utf8')), [
        { directory: root, file: path.join(root, 'src', 'main.c'), arguments: ['new'] }
    ]);
});

test('an unknown no-value clangd switch does not swallow the source path', () => {
    assert.deepEqual(
        clangdCompilationArguments(['armcc', '--unknown', 'src/main.c']),
        ['armcc', 'src/main.c']
    );
    assert.deepEqual(
        clangdCompilationArguments(['armcc', '--device', 'Cortex-M4', 'src/main.c']),
        ['armcc', 'src/main.c']
    );
});

test('replaces a malformed compilation database instead of blocking export', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-malformed-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, 'original');
    await writeCompilationDatabase(destination, [
        { directory: root, file: path.join(root, 'main.c'), arguments: ['armcc.exe'] }
    ]);
    assert.deepEqual(JSON.parse(await fs.readFile(destination, 'utf8')), [
        { directory: root, file: path.join(root, 'main.c'), arguments: ['armcc.exe'] }
    ]);
});

function armInput(misc = '') {
    const root = path.join(os.tmpdir(), 'keil-native-args');
    const sourcePath = path.join(root, 'main.c');
    return {
        projectPath: path.join(root, 'Board.uvprojx'), sourcePath,
        target: {
            name: 'Debug', product: 'ARM', toolchain: 'AC6', armCpu: 'Cortex-M4',
            controls: { includePath: '', define: '', undefine: '', misc },
            groups: [{ name: 'App', files: [{ name: 'main.c', path: sourcePath }] }],
            native: { paths: [], memory: [] }
        },
        environment: { armclang: 'C:\\Keil\\ARM\\ARMCLANG\\bin\\armclang.exe' }
    };
}

async function nativeArmInput(options = {}) {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { parseXml, element, insertXml, setText, applyXmlEdits } = require('../out/src/keilXml');
    const input = armInput();
    const xml = await fs.readFile(path.join(__dirname, '../res/template/ARM.uvprojx'), 'utf8');
    const target = element(parseXml(xml), 'Targets', 'Target');
    const arm = element(target, 'TargetOption', 'TargetArmAds', 'ArmAdsMisc');
    const edits = [
        setText(xml, element(target, 'uAC6'), '1'),
        insertXml(xml, element(target, 'Groups', 'Group'),
            '<Files><File><FileName>main.c</FileName><FileType>1</FileType><FilePath>main.c</FilePath></File></Files>')
    ];
    for (const [name, value] of Object.entries(options)) {
        edits.push(setText(xml, element(arm, name), value));
    }
    input.target = (await parseKeilProject(input.projectPath, applyXmlEdits(xml, edits))).targets[0];
    return input;
}

test('preserves complete non-projected compiler argument pairs and isolates output', () => {
    const input = armInput('-include "Config Files/board.h" -isystem Vendor -imacros macros.h -std c11 -O2 -o old.o');
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true);
    assert.deepEqual(plan.args.slice(-13), [
        '-include', 'Config Files/board.h', '-isystem', 'Vendor', '-imacros', 'macros.h',
        '-std', 'c11', '-O2', '-c', input.sourcePath, '-o', plan.outputPath
    ]);
    assert(!plan.args.includes('old.o'));
});

test('rejects input injection, response files, additional outputs, and unmapped native flags', () => {
    for (const misc of [
        '@options.rsp', 'other.c', '-include @headers.rsp', '-MF dependencies.d', '-MJ compile.json',
        '-save-temps', '-fprofile-generate=outside', '-Xclang -load', '--unknown-option value',
        '-include', '-isystem', '-std', '-E', '-S'
    ]) {
        const plan = planSingleFileCompile(armInput(misc));
        assert.equal(plan.supported, false, misc);
        assert.match(plan.reason, /argument|option|response|output/i, misc);
    }
});

test('requires a precise ARM architecture projection before compiling', () => {
    const input = armInput();
    delete input.target.armCpu;
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, false);
    assert.match(plan.reason, /architecture|CPU/i);
});

test('rejects explicit CPU and architecture arguments that cannot be projected', () => {
    for (const misc of ['-mcpu=not-a-real-cpu', '-mcpu not-a-real-cpu', '--target=host-linux', '-march=invalid',
        '-mfpu=unknown', '-mfloat-abi=maybe']) {
        const plan = planSingleFileCompile(armInput(misc));
        assert.equal(plan.supported, false, misc);
        assert.match(plan.reason, /architecture|CPU|argument|projection/i);
    }
});

test('a file explicitly included in an excluded group remains compilable and exportable', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const input = armInput();
    input.target = (await parseKeilProject(input.projectPath, `<Project><Targets><Target><TargetName>Debug</TargetName><uAC6>1</uAC6>
      <TargetOption><TargetArmAds><ArmAdsMisc><AdsCpuType>Cortex-M4</AdsCpuType></ArmAdsMisc></TargetArmAds></TargetOption><Groups>
      <Group><GroupName>App</GroupName><GroupOption><CommonProperty><IncludeInBuild>0</IncludeInBuild></CommonProperty></GroupOption>
      <Files><File><FilePath>main.c</FilePath><FileOption><CommonProperty><IncludeInBuild>1</IncludeInBuild></CommonProperty></FileOption></File>
      <File><FilePath>excluded.c</FilePath></File></Files></Group></Groups></Target></Targets></Project>`)).targets[0];
    assert.equal(input.target.groups[0].excluded, true);
    assert.equal(input.target.groups[0].files[0].excluded, undefined);
    assert.equal(planSingleFileCompile(input).supported, true);
    assert.deepEqual(compileCommandsForTarget(input).map(record => record.file), [input.sourcePath]);
});

test('an earlier excluded source entry does not shadow the included entry in editor and build settings', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const { sourceProjection } = require('../out/src/intellisense');
    const input = armInput();
    const group = (name, included, macro) => `<Group><GroupName>${name}</GroupName><GroupOption>
      <CommonProperty><IncludeInBuild>${included}</IncludeInBuild></CommonProperty>
      <GroupArmAds><Cads><VariousControls><Define>${macro}</Define></VariousControls></Cads></GroupArmAds>
      </GroupOption><Files><File><FilePath>main.c</FilePath></File></Files></Group>`;
    input.target = (await parseKeilProject(input.projectPath, `<Project><Targets><Target><TargetName>Debug</TargetName><uAC6>1</uAC6>
      <TargetOption><TargetArmAds><ArmAdsMisc><AdsCpuType>Cortex-M4</AdsCpuType></ArmAdsMisc></TargetArmAds></TargetOption>
      <Groups>${group('Unused', 0, 'WRONG')}${group('Active', 1, 'RIGHT')}</Groups></Target></Targets></Project>`)).targets[0];
    const projection = sourceProjection(path.dirname(input.projectPath), input.target, input.sourcePath);
    assert.equal(projection.group.name, 'Active');
    assert(projection.configuration.defines.includes('RIGHT'));
    assert(!projection.configuration.defines.includes('WRONG'));
    const commands = compileCommandsForTarget(input);
    assert.deepEqual(commands.map(command => command.file), [input.sourcePath]);
    assert(commands[0].arguments.includes('-DRIGHT'));
    assert(!commands[0].arguments.includes('-DWRONG'));
});

test('maps native AC6 compiler switches with group and file inheritance', async () => {
    const { parseKeilProject } = require('../out/src/KeilProjectDocument');
    const input = armInput();
    input.target = (await parseKeilProject(input.projectPath, `<Project><Targets><Target><TargetName>Debug</TargetName><uAC6>1</uAC6>
      <TargetOption><TargetArmAds><ArmAdsMisc><AdsCpuType>Cortex-M4</AdsCpuType></ArmAdsMisc><Cads>
      <Optim>3</Optim><oTime>0</oTime><OneElfS>1</OneElfS><v6Lang>3</v6Lang><uC99>1</uC99><v6LangP>3</v6LangP>
      <vShortEn>1</vShortEn><vShortWch>1</vShortWch><v6Lto>1</v6Lto><v6Rtti>0</v6Rtti><v6WtE>0</v6WtE>
      </Cads></TargetArmAds></TargetOption><Groups><Group><GroupName>App</GroupName><GroupOption><GroupArmAds><Cads>
      <Optim>0</Optim><vShortEn>0</vShortEn><vShortWch>2</vShortWch><v6Lto>2</v6Lto>
      </Cads></GroupArmAds></GroupOption><Files><File><FilePath>main.c</FilePath><FileOption><FileArmAds><Cads>
      <Optim>2</Optim><vShortEn>2</vShortEn><v6WtE>1</v6WtE>
      </Cads></FileArmAds></FileOption></File><File><FilePath>main.cpp</FilePath></File></Files></Group></Groups></Target></Targets></Project>`)).targets[0];
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    for (const flag of ['-O1', '-std=c99', '-fno-short-enums', '-fshort-wchar', '-flto', '-Werror',
        '-ffunction-sections', '-fdata-sections']) assert(plan.args.includes(flag), flag);
    assert(!plan.args.includes('-O2'));
    const cpp = planSingleFileCompile({ ...input, sourcePath: path.join(path.dirname(input.sourcePath), 'main.cpp') });
    assert.equal(cpp.supported, true, cpp.reason);
    assert(cpp.args.includes('-std=c++11'));
    assert(cpp.args.includes('-fno-rtti'));
});

test('AC6 warning modes match the µVision 5.43 response files and preserve warnings as errors', () => {
    const input = armInput();
    input.target.controls.native = { wLevel: '2', v6WtE: '1' };
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    assert.deepEqual(plan.args.filter(arg => arg.startsWith('-W')), [
        '-Werror', '-Wall', '-Wextra', '-Wno-packed', '-Wno-reserved-id-macro', '-Wno-unused-macros',
        '-Wno-documentation-unknown-command', '-Wno-documentation', '-Wno-license-management',
        '-Wno-parentheses-equality', '-Wno-reserved-identifier'
    ]);
    for (const level of ['0', '1', '3', '4']) {
        input.target.controls.native.wLevel = level;
        const args = compileCommandsForTarget(input)[0].arguments;
        assert(args.includes('-Werror'));
        assert(!args.includes('-Wall'));
        assert.equal(args.includes('-w'), level === '1');
        assert.equal(args.includes('-Wno-missing-prototypes'), level === '3' || level === '4');
        assert.equal(args.includes('-Wno-covered-switch-default'), level === '4');
    }
});

test('AC6 language and optimization indices are independent of stale AC5 switches and respect overrides', () => {
    const { sourceConfiguration } = require('../out/src/intellisense');
    const input = armInput();
    const group = input.target.groups[0];
    for (const [Optim, flag, v6Lang, language] of [
        ['5', '-Ofast', '3', 'c99'], ['6', '-Os', '4', 'gnu99'], ['7', '-Oz', '6', 'gnu11']
    ]) {
        input.target.controls.native = { Optim, v6Lang, uC99: '0', uGnu: '0', oTime: '1' };
        const args = compileCommandsForTarget(input)[0].arguments;
        assert(args.includes(flag));
        assert(args.includes(`-std=${language}`));
        assert.equal(sourceConfiguration(path.dirname(input.sourcePath), input.target, input.sourcePath).standard, language);
    }
    group.controls = { native: { v6Lang: '1', Optim: '2' } };
    group.files[0].controls = { native: { v6Lang: '0', Optim: '0' } };
    const plan = planSingleFileCompile(input);
    assert(plan.args.includes('-O1') && plan.args.includes('-std=c90'));
    assert.equal(sourceConfiguration(path.dirname(input.sourcePath), input.target, input.sourcePath).standard, 'c89');
});

test('AC5 C90, GNU extensions, speed and warnings reach both ARMCC and clangd', () => {
    const input = armInput();
    input.target.toolchain = 'AC5';
    input.environment = { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' };
    input.target.controls.native = { Optim: '4', wLevel: '1', oTime: '1', uC99: '0', uGnu: '1' };
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    for (const flag of ['--c90', '--gnu', '-W', '-O3', '-Otime']) assert(plan.args.includes(flag));
    const clang = compileCommandsForTarget({ ...input, mode: 'clangd' })[0].arguments;
    assert(clang.includes('-std=gnu90') && clang.includes('-w') && clang.includes('-O3'));
    assert(!clang.includes('-W') && !clang.includes('-Otime'));
});

test('MicroLIB projects define __MICROLIB on C compilation and reject incompatible C++ compilation', async () => {
    const { sourceConfiguration } = require('../out/src/intellisense');
    const input = await nativeArmInput({ useUlib: '1' });
    const file = input.target.groups[0].files[0];
    const root = path.dirname(input.sourcePath);
    assert(sourceConfiguration(root, input.target, file.path).defines.includes('__MICROLIB'));
    for (const toolchain of ['AC6', 'AC5']) {
        input.target.toolchain = toolchain;
        if (toolchain === 'AC5') input.environment = { compilerExecutable: 'C:\\Keil\\ARM\\ARMCC\\bin\\armcc.exe' };
        const args = compileCommandsForTarget(input)[0].arguments;
        assert.equal(args.filter(arg => arg === '-D__MICROLIB').length, 1);
        assert(!args.some(arg => arg.startsWith('--library_type')));
        file.controls = { undefine: '__MICROLIB' };
        assert(!planSingleFileCompile(input).args.includes('-D__MICROLIB'));
        delete file.controls;
        file.path = path.join(root, 'main.cpp');
        assert.match(planSingleFileCompile({ ...input, sourcePath: file.path }).reason, /MicroLIB.*C\+\+/);
        file.path = input.sourcePath;
    }
});

test('native target options with zero values do not disable an already projected CPU', async () => {
    const input = await nativeArmInput({ EndSel: '1' });
    const plan = planSingleFileCompile(input);
    assert.equal(plan.supported, true, plan.reason);
    assert(plan.args.includes('-mcpu=cortex-m3'));
});

test('real native target fields cannot silently change FPU, ABI, library or security semantics', async () => {
    for (const [name, value] of [
        ['RvdsVP', '2'], ['RvdsMve', '2'], ['RvdsCdeCp', '1'], ['nBranchProt', '1'],
        ['useUlib', '2'], ['BigEnd', '1'], ['uLtcg', '1'], ['nSecure', '1'], ['mOS', '1'], ['OptFeed', '1']
    ]) {
        const input = await nativeArmInput({ [name]: value });
        const plan = planSingleFileCompile(input);
        assert.equal(plan.supported, false, name);
        assert.match(plan.reason, new RegExp(name));
        assert.throws(() => compileCommandsForTarget(input), new RegExp(name));
    }
});

test('rejects unsupported or malformed structured compiler settings', () => {
    for (const native of [{ Ropi: '1' }, { FutureCompilerSwitch: '0' }, { Optim: '999' }, { v6Lang: '999' }]) {
        const input = armInput();
        input.target.controls.native = native;
        const plan = planSingleFileCompile(input);
        assert.equal(plan.supported, false, JSON.stringify(native));
        assert.match(plan.reason, /native|compiler|option/i);
    }
});

test('rejects output overrides outside the isolated object directory', () => {
    const input = armInput();
    for (const outputPath of ['main.c', 'other/main.o', '../main.o', '.keil-utility/objects/main.c']) {
        const plan = planSingleFileCompile({ ...input, outputPath });
        assert.equal(plan.supported, false, outputPath);
        assert.match(plan.reason, /output/i);
    }
    assert.equal(planSingleFileCompile({ ...input, outputPath: '.keil-utility/objects/custom.o' }).supported, true);
});

test('retains quoted Windows include paths without collapsing UNC prefixes', () => {
    const plan = planSingleFileCompile(armInput('-include "\\\\server\\headers\\board.h"'));
    assert.equal(plan.supported, true);
    const index = plan.args.indexOf('-include');
    assert.equal(plan.args[index + 1], '\\\\server\\headers\\board.h');
});

test('single-file runner preserves executable argument boundaries', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-argv-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const args = ['-include', 'Config Files/board.h', '-isystem', 'Vendor headers', '-std', 'c11'];
    const script = path.join(root, 'compiler.cjs');
    await fs.writeFile(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const result = await runSingleFileCompile({
        executable: process.execPath, args: [script, ...args], cwd: root,
        projectPath: path.join(root, 'Board.uvprojx'),
        outputPath: path.join(root, '.keil-utility', 'objects', 'main.o')
    });
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.output), args);
});

for (const partial of [false, true]) {
    test(`single-file runner reaps the process when the ${partial ? 'final' : 'streaming'} output callback throws`, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-callback-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const script = path.join(root, 'compiler.cjs');
        await fs.writeFile(script, partial
            ? 'process.stdout.write(String(process.pid));'
            : 'process.stdout.write(String(process.pid) + "\\n"); setInterval(() => {}, 1000);');
        const failure = new Error('consumer failed');
        let pid;
        await assert.rejects(runSingleFileCompile({
            executable: process.execPath, args: [script], cwd: root,
            projectPath: path.join(root, 'Board.uvprojx'),
            outputPath: path.join(root, '.keil-utility', 'objects', 'main.o')
        }, undefined, line => { pid = Number(line.trim()); throw failure; }, 5000), error => error === failure);
        assert(Number.isInteger(pid) && pid > 0);
        // On Windows taskkill can exit just before the process handle is gone;
        // wait briefly for ESRCH instead of racing the OS cleanup.
        let reaped = false;
        for (let attempt = 0; attempt < 40 && !reaped; attempt++) {
            try {
                process.kill(pid, 0);
            } catch (error) {
                if (error.code === 'ESRCH') reaped = true;
                else throw error;
            }
            if (!reaped) await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.equal(reaped, true, `single-file runner did not reap process ${pid}`);
    });
}

test('single-file runner honors the final admission hook without spawning on rejection', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-admission-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const marker = path.join(root, 'spawned.txt');
    const failure = new Error('snapshot changed');
    await assert.rejects(runSingleFileCompile({
        executable: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
        cwd: root, projectPath: path.join(root, 'Board.uvprojx'),
        outputPath: path.join(root, '.keil-utility', 'objects', 'main.o')
    }, undefined, undefined, 5000, async () => { throw failure; }), error => error === failure);
    await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
});

test('compilation database final admission and concurrent edits preserve the destination', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, 'original');
    let calls = 0;
    await assert.rejects(writeCompilationDatabase(destination, [], async () => {
        if (++calls === 2) throw new Error('trust changed');
    }), /trust changed/);
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
    calls = 0;
    await assert.rejects(writeCompilationDatabase(destination, [], async () => {
        if (++calls === 2) await fs.writeFile(destination, 'external edit');
    }), /changed/i);
    assert.equal(await fs.readFile(destination, 'utf8'), 'external edit');
    await assert.rejects(writeCompilationDatabase(root, []), /regular file|directory/i);
});

test('compilation database checks synchronous admission after its final asynchronous read', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-commit-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, 'original');
    const originalRead = fs.readFile;
    const failure = new Error('trust changed during final read');
    let admitted = true;
    let reads = 0;
    fs.readFile = async (...args) => {
        const bytes = await originalRead(...args);
        if (args[0] === destination && ++reads === 2) admitted = false;
        return bytes;
    };
    try {
        await assert.rejects(writeCompilationDatabase(destination, [], async () => {
            admitted = true;
        }, () => {
            if (!admitted) throw failure;
        }), error => error === failure);
    } finally {
        fs.readFile = originalRead;
    }
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
    assert.deepEqual(await fs.readdir(root), ['compile_commands.json']);
});

test('compilation database export forwards final synchronous admission', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil-database-export-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'compile_commands.json');
    await fs.writeFile(destination, 'original');
    const failure = new Error('export admission revoked');
    await assert.rejects(exportCompilationDatabase(destination, armInput(), undefined, () => {
        throw failure;
    }), error => error === failure);
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
});
