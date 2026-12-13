const extensionId = require('./extension-id.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');
const uv4 = require('../out/src/uv4');
const { WorkbenchViews } = require('../out/src/workbenchViews');
const { BuildReportPanel } = require('../out/src/reportPanel');
const { FlashPanel } = require('../out/src/flashPanel');
const { mirrorArtifacts, mirroredElfPath } = require('../out/src/outputMirror');
const { readFirmware } = require('../out/src/artifacts');
const { readProjectSnapshot } = require('../out/src/projectFiles');

const acceptAction = 'Keep This Compiler';
const compilerFolder = 'Observed Compiler 6.22';
const descriptor = '<pCCUsed>6220000::V6.22::Observed Compiler 6.22</pCCUsed><uAC6>1</uAC6>';
const targetXml = (name, source, { directory = '.\\Objects\\', output = name, listing } = {}) =>
    `<Target><TargetName>${name}</TargetName><ToolsetNumber>0x4</ToolsetNumber><ToolsetName>ARM-ADS</ToolsetName>` +
    `<TargetOption><TargetCommonOption><OutputDirectory>${directory}</OutputDirectory><OutputName>${output}</OutputName>` +
    (listing ? `<ListingPath>${listing}</ListingPath>` : '') +
    `<CreateExecutable>1</CreateExecutable></TargetCommonOption><TargetArmAds/></TargetOption>` +
    `<Groups><Group><GroupName>App</GroupName><Files><File><FileName>${source}</FileName>` +
    `<FileType>1</FileType><FilePath>.\\${source}</FilePath></File></Files></Group></Groups></Target>`;
const projectWithTargets = (...targets) => '<?xml version="1.0" encoding="UTF-8"?>\r\n<Project><!-- keep this comment --><Targets>\r\n' +
    targets.join('\r\n') + '\r\n</Targets></Project>\r\n';
const projectXml = projectWithTargets(targetXml('Debug', 'debug.c'), targetXml('Release', 'release.c'));
const localOptionsXml = '<ProjectOpt><Target><TargetName>Debug</TargetName><TargetOption>' +
    '<OPTTT><BeepAtEnd>0</BeepAtEnd></OPTTT></TargetOption></Target></ProjectOpt>\r\n';
const optionsXml = localOptionsXml.replace('<OPTTT>', '<OPTFL><IsCurrentTarget>1</IsCurrentTarget></OPTFL><OPTTT>');
const rewrittenOptionsXml = attempt => `${optionsXml}<!-- UV4 options save ${attempt} -->\r\n`;

async function waitFor(read, description) {
    const deadline = Date.now() + 5000;
    do {
        const value = read();
        if (value) return value;
        await delay(20);
    } while (Date.now() < deadline);
    assert.fail(description);
}

function complete(promise, description) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(description)), 7000);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function run() {
    assert.equal(process.platform, 'win32', 'Keil build commands require Windows');
    const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const installation = path.join(path.dirname(workspace), 'Keil');
    const executable = path.join(installation, 'UV4', 'UV4.exe');
    const compilerBin = path.join(installation, 'ARM', compilerFolder, 'bin');
    const fixtures = new Map();
    for (const name of ['Accept', 'Native Options Rewrite', 'Dismiss', 'No op', 'Explicit Rebuild', 'Stale Target', 'Stale Project',
        'Other Project', 'Stale Project File', 'Stale Options File', 'Trust Lost']) {
        const project = path.join(workspace, `${name}.uvprojx`);
        const options = path.join(workspace, `${name}.uvoptx`);
        fixtures.set(name, { name, project, options });
        await fs.writeFile(project, projectXml);
        await fs.writeFile(options, name === 'Stale Target' ? localOptionsXml : optionsXml);
    }
    for (const [name, shared] of [['Existing Report', false], ['Shared Report', true]]) {
        const project = path.join(workspace, `${name}.uvprojx`);
        const directory = `Objects\\${name}\\`;
        const options = path.join(workspace, `${name}.uvoptx`);
        const image = path.join(workspace, directory, 'Debug.axf');
        const listing = path.join(workspace, directory, 'Debug.map');
        const release = shared ? { directory: 'Objects\\Release\\', output: 'Debug', listing: directory } : { directory: 'Objects\\Release\\' };
        const xml = projectWithTargets(targetXml('Debug', 'debug.c', { directory }), targetXml('Release', 'release.c', release));
        await fs.mkdir(path.dirname(image), { recursive: true });
        await fs.writeFile(project, xml);
        await fs.writeFile(options, optionsXml);
        const elf = Buffer.alloc(88);
        elf.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
        elf.writeUInt16LE(2, 16);
        elf.writeUInt16LE(40, 18);
        elf.writeUInt32LE(1, 20);
        await fs.writeFile(image, elf);
        await fs.writeFile(listing, 'Image component sizes\n  90 0 10 4 12 0 main.o\n  90 0 10 4 12 0 Grand Totals\n');
        const snapshot = await readProjectSnapshot(project);
        const target = snapshot.project.targets[0];
        assert.deepEqual((await mirrorArtifacts(snapshot.project, target, [image, listing], await readFirmware(image))).failures, []);
        fixtures.set(name, { name, project, options, listing, image, output: directory + 'Debug.axf',
            elf: mirroredElfPath(snapshot.project, target) });
    }
    for (const file of [executable, path.join(compilerBin, 'armclang.exe'),
        path.join(installation, 'ARM', 'Decoy Compiler 6.22', 'bin', 'armclang.exe')]) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, '');
    }
    await fs.writeFile(path.join(installation, 'TOOLS.INI'), '[ARMADS]\r\nPATH="ARM"\r\n' +
        'ARMCCPATH0="Decoy Compiler 6.22" ("V6.22")\r\n' +
        'ARMCCPATH1="Observed Compiler 6.22" ("V6.22")\r\n');
    for (const file of ['debug.c', 'release.c']) {
        await fs.writeFile(path.join(workspace, file), 'int main(void) { return 0; }\n');
    }

    const originalRun = uv4.runUv4;
    const createOutput = vscode.window.createOutputChannel;
    const outputReveals = [];
    const originalUpdate = WorkbenchViews.prototype.update;
    const originalFlashUpdate = FlashPanel.prototype.update;
    const notifications = ['showInformationMessage', 'showWarningMessage']
        .map(key => [key, vscode.window[key]]);
    const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
    const prompts = [];
    const invocations = [];
    let nativeOptionsSaves = 0;
    let trusted = true;
    let workbench;
    let expected;
    let flashState;
    const state = () => workbench?.state();
    const commands = (name, ...args) => vscode.commands.executeCommand(`keilUtility.${name}`, ...args);
    const select = async name => {
        const fixture = fixtures.get(name);
        await complete(commands('useProject', fixture.project), `switching to ${name} must not wait for the advisory`);
        await waitFor(() => state()?.snapshot?.project.path === fixture.project && state().target?.name === 'Debug' &&
            !state().busy, `${name} should be the active, idle project`);
        return fixture;
    };
    const build = async (fixture, action = 'build', noOp = false, duringBuild) => {
        const flag = action === 'rebuild' ? '-r' : '-b';
        expected = { fixture, action, noOp, flag, duringBuild };
        const start = invocations.length;
        assert.equal(await complete(commands(action), `${action} should complete before the advisory is answered`), true);
        assert.deepEqual(invocations.slice(start), [[executable, action, fixture.project, 'Debug', flag]],
            `${action} should invoke UV4 exactly once with ${flag}`);
        assert.equal(state().buildKind, 'success');
        assert.equal(state().report?.errors, 0, 'the ordinary build report is still available');
        assert.equal(state().busy, false);
    };
    const promptFor = async name => {
        const fixture = await select(name);
        const prior = prompts.length;
        await build(fixture);
        await delay(100);
        assert.equal(prompts.length, prior, `${name}: a single build does not establish repetition`);
        await build(fixture);
        const prompt = await waitFor(() => prompts[prior], `${name}: two matching builds should offer to keep the observed compiler`);
        assert.equal(prompt.busy, false, 'the compiler advisory must not reserve the build operation');
        assert.equal(prompts.length, prior + 1, `${name}: only one advisory is shown`);
        assert.deepEqual(await fs.readFile(fixture.project), Buffer.from(projectXml), 'the advisory does not itself write XML');
        return { fixture, prompt };
    };
    const accept = async (name, expectedOptions = optionsXml) => {
        const { fixture, prompt } = await promptFor(name);
        const callsBefore = invocations.length;
        assert.deepEqual(state().snapshot.optionsBytes, Buffer.from(expectedOptions),
            'the advisory sees the options snapshot refreshed after the native build');
        prompt.answer(acceptAction);
        await waitFor(() => state().target?.compilerFolder === compilerFolder && !state().busy,
            'accepting the advisory should save the compiler actually observed in the log');
        assert.deepEqual(await fs.readFile(fixture.project), Buffer.from(projectXml
            .replace('<TargetOption>', `${descriptor}<TargetOption>`)), 'only Debug acquires the exact compiler descriptor');
        assert.deepEqual(await fs.readFile(fixture.options), Buffer.from(expectedOptions));
        assert.equal(invocations.length, callsBefore, 'pinning the compiler does not initiate another build');
    };
    const declineOrRejectStale = async (name, alter) => {
        const { fixture, prompt } = await promptFor(name);
        const followUp = alter ? await alter(fixture) : undefined;
        const projectBefore = await fs.readFile(fixture.project);
        const optionsBefore = await fs.readFile(fixture.options);
        const callsBefore = invocations.length;
        prompt.answer(alter ? acceptAction : undefined);
        await delay(200);
        await waitFor(() => !state().busy, `${name}: handling the advisory returns to idle`);
        assert.deepEqual(await fs.readFile(fixture.project), projectBefore, `${name}: project XML must stay unchanged`);
        assert.deepEqual(await fs.readFile(fixture.options), optionsBefore, `${name}: options XML must stay unchanged`);
        assert.equal(invocations.length, callsBefore, `${name}: the advisory never launches another build`);
        await followUp?.();
    };

    try {
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            configurable: true, enumerable: trustDescriptor?.enumerable ?? true, get: () => trusted
        });
        WorkbenchViews.prototype.update = function (...args) {
            workbench = this;
            return originalUpdate.apply(this, args);
        };
        FlashPanel.prototype.update = function (...args) {
            flashState = this.readState();
            return originalFlashUpdate.apply(this, args);
        };
        for (const [key, original] of notifications) {
            vscode.window[key] = (message, ...actions) => {
                if (!actions.includes(acceptAction)) return original.call(vscode.window, message, ...actions);
                return new Promise(answer => prompts.push({ answer, busy: state()?.busy }));
            };
        }
        uv4.runUv4 = async (tool, action, file, target, signal, beforeSpawn, onOutput) => {
            const [flag] = uv4.uv4Arguments(action, file, target, 'fixture.log');
            invocations.push([tool, action, file, target, flag]);
            assert.deepEqual([tool, action, file, target, flag],
                [executable, expected.action, expected.fixture.project, 'Debug', expected.flag]);
            await beforeSpawn();
            signal.throwIfAborted();
            await expected.duringBuild?.();
            if (expected.fixture.name === 'Native Options Rewrite') {
                await fs.writeFile(expected.fixture.options, rewrittenOptionsXml(++nativeOptionsSaves));
            }
            const output = [
                `*** Using Compiler 'V6.22', folder: '${compilerBin}'`,
                `Build target '${target}'`,
                ...(expected.noOp ? [] : ['compiling debug.c...', 'linking...']),
                `"${expected.fixture.output ?? '.\\Objects\\Debug.axf'}" - 0 Error(s), 0 Warning(s).`,
                'Build Time Elapsed:  00:00:01'
            ].join('\r\n') + '\r\n';
            onOutput?.(output);
            return { code: 0, signal: null, output, cancelled: false, outputTruncated: false };
        };
        vscode.window.createOutputChannel = function (name, ...options) {
            const channel = createOutput.call(this, name, ...options);
            if (name === 'Keil Utilities') {
                const show = channel.show.bind(channel);
                channel.show = (...args) => {
                    outputReveals.push(args);
                    show(...args);
                };
            }
            return channel;
        };
        await vscode.workspace.getConfiguration('keilUtility')
            .update('installDirectory', installation, vscode.ConfigurationTarget.Global);
        await vscode.extensions.getExtension(extensionId).activate();
        await commands('language', 'en');
        await commands('discover');
        await commands('detectInstallation');
        await waitFor(() => state()?.installation === executable, 'the fixture UV4 installation should be selected');
        const reportAfterBuild = async () => {
            const show = BuildReportPanel.prototype.show;
            let report;
            try {
                BuildReportPanel.prototype.show = async function () { report = (await this.provider()).data; };
                await commands('buildReport');
            } finally {
                BuildReportPanel.prototype.show = show;
            }
            return report;
        };
        const existing = await select('Existing Report');
        await commands('flashDebug');
        const before = await readFirmware(existing.elf);
        assert(before);
        await build(existing, 'build', true);
        const previousLink = await reportAfterBuild();
        assert.equal(previousLink.memory?.source, existing.listing, 'an unchanged native MAP remains available in a fresh host');
        assert.equal(previousLink.memorySource, 'reused');
        assert.deepEqual(previousLink.memory.regions.map(({ used }) => used), [104, 16]);
        assert.equal(previousLink.memory.regions[0].delta, undefined, 'the no-op does not record a new link comparison');
        assert.equal(flashState.flash.firmware?.path, existing.elf);
        assert.equal(flashState.flash.firmware.provenance, 'unknown', 'a matching ELF remains available without claiming a new build');
        assert.deepEqual(await readFirmware(existing.elf), before, 'the no-op does not rewrite an existing ELF');
        await build(existing);
        assert.equal((await reportAfterBuild()).memory, undefined, 'a reported link cannot borrow an unchanged MAP');
        await build(existing, 'rebuild', false, () => fs.appendFile(existing.listing, '\nNew listing'));
        assert.equal((await reportAfterBuild()).memorySource, 'captured');
        await build(existing, 'rebuild', false, () => fs.appendFile(existing.image, '\nNew firmware'));
        assert.equal((await reportAfterBuild()).memory, undefined, 'a new link cannot reuse even a previously captured MAP');
        const newMap = 'Image Symbol Table\n    Global Symbols\n    main    0x8000001   Thumb Code 24 main.o(.text)\n' +
            'Image component sizes\n  100 0 10 4 12 0 main.o\n  100 0 10 4 12 0 Grand Totals\n';
        await build(existing, 'rebuild', false, () => fs.writeFile(existing.listing, newMap));
        const originalPick = vscode.window.showQuickPick;
        try {
            const sizes = [];
            vscode.window.showQuickPick = async items => {
                const first = (await items)[0];
                sizes.push(first.entry.size.flash);
                return first;
            };
            await commands('compareBuilds');
            assert.deepEqual(sizes, [114, 104], 'comparison skips builds without a valid size');
            vscode.window.showQuickPick = async items => (await items).find(item => item.line === 3);
            await commands('mapSymbols');
            await waitFor(() => vscode.window.activeTextEditor?.document.uri.scheme === 'keil-map', 'symbol opens the original map');
            assert.equal(vscode.window.activeTextEditor.selection.start.line, 2);
            vscode.window.showQuickPick = async items => (await items)[0];
            await commands('compareTargets');
            await waitFor(() => vscode.workspace.textDocuments.some(doc =>
                doc.uri.scheme === 'keil-target-diff' && doc.getText().includes('release.c')), 'read-only target diff opened');
            const header = path.join(workspace, 'config.h');
            await fs.writeFile(header, '#define CFG 1\n');
            await fs.writeFile(path.join(path.dirname(existing.listing), 'debug.d'), 'debug.o: debug.c\ndebug.o: config.h\n');
            const node = () => ({ revision: state().revision, ref: `${state().revision}:0:0`, path: path.join(workspace, 'debug.c') });
            await commands('sourceDependencies', node());
            await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath === header, 'dependency opens the matching header');
            const sourceUri = vscode.Uri.file(node().path);
            await vscode.window.showTextDocument(sourceUri);
            let switched = false;
            vscode.window.showQuickPick = async items => {
                const choice = (await items)[0];
                await commands('selectTarget', 'Release');
                switched = true;
                return choice;
            };
            await commands('sourceDependencies', node());
            assert(switched);
            assert.notEqual(vscode.window.activeTextEditor?.document.uri.fsPath, header, 'stale picker cannot open a header after switching targets');
            await commands('selectTarget', 'Debug');
            console.log('Extension Host: build comparison, symbol navigation, target diff and dependency ownership passed.');
        } finally {
            vscode.window.showQuickPick = originalPick;
        }
        const shared = await select('Shared Report');
        await build(shared, 'build', true);
        assert.equal((await reportAfterBuild()).memory, undefined, 'an unverified MAP shared with another target stays hidden');
        await select('Existing Report');
        await build(existing, 'build', true, () => fs.appendFile(existing.listing, '\nExternal update'));
        assert.equal((await reportAfterBuild()).memory, undefined, 'a MAP rewritten during a no-op was not produced by this build');

        await accept('Accept');
        await accept('Native Options Rewrite', rewrittenOptionsXml(2));
        await declineOrRejectStale('Dismiss');
        await declineOrRejectStale('Stale Target', async () => {
            await complete(commands('selectTarget', 'Release'), 'switching targets must not wait for the advisory');
            assert.equal(state().target?.name, 'Release');
            return () => assert.equal(state().target?.name, 'Release', 'the stale response cannot restore the old target');
        });
        await declineOrRejectStale('Stale Project', async () => {
            const peer = await select('Other Project');
            return async () => {
                assert.equal(state().snapshot.project.path, peer.project);
                assert.deepEqual(await fs.readFile(peer.project), Buffer.from(projectXml));
            };
        });
        await declineOrRejectStale('Stale Project File', ({ project }) => fs.appendFile(project, '<!-- external save -->\r\n'));
        await declineOrRejectStale('Stale Options File', ({ options }) => fs.appendFile(options, '<!-- external options save -->\r\n'));
        await declineOrRejectStale('Trust Lost', () => { trusted = false; });
        trusted = true;

        const noOp = await select('No op');
        const prior = prompts.length;
        await build(noOp, 'build', true);
        await build(noOp, 'build', true);
        const rebuild = await select('Explicit Rebuild');
        await build(rebuild);
        await build(rebuild, 'rebuild');
        await build(rebuild, 'rebuild');
        await delay(200);
        assert.equal(prompts.length, prior, 'a no-op Build or an explicit Rebuild does not trigger the advisory');
        assert.deepEqual(await fs.readFile(noOp.project), Buffer.from(projectXml));
        assert.deepEqual(await fs.readFile(rebuild.project), Buffer.from(projectXml));
        const focusProject = await select('No op');
        const source = vscode.Uri.file(path.join(workspace, 'debug.c'));
        const isReport = tab => tab?.input instanceof vscode.TabInputWebview &&
            tab.input.viewType.includes('keilUtility.buildReport');
        const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;
        const reportTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(isReport);
        const showSource = async () => {
            const editor = await vscode.window.showTextDocument(source, { preview: false });
            editor.selection = new vscode.Selection(0, 4, 0, 4);
        };
        const assertSource = message => {
            const tab = activeTab();
            assert.equal(tab?.input instanceof vscode.TabInputText ? tab.input.uri.fsPath : tab?.label, source.fsPath, message);
            assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, source.fsPath, message);
            assert.equal(vscode.window.activeTextEditor.selection.active.character, 4, 'Build keeps the source cursor');
        };
        await showSource();
        outputReveals.length = 0;
        assert.equal(vscode.workspace.getConfiguration('keilUtility').get('openReportAfterBuild'), true,
            'the test profile contains the old auto-open setting');
        let visibleDuringBuild;
        await build(focusProject, 'build', true, () => { visibleDuringBuild = outputReveals.length; });
        assert.equal(visibleDuringBuild, 1, 'Keil Utilities output must be visible before the first compiler message');
        await delay(200);
        assertSource('Build keeps the source active');
        assert.equal(reportTabs().length, 0, 'Build does not open a report even with the legacy setting enabled');

        await commands('buildReport');
        await waitFor(() => isReport(activeTab()), 'manually opening the report activates its editor');
        await showSource();
        await build(focusProject, 'build', true);
        assert.equal(reportTabs().length, 1, 'Build does not add another report tab');
        assertSource('Build does not reveal an existing report tab');

        assert.equal(await vscode.window.tabGroups.close(reportTabs()), true);
        await build(focusProject, 'rebuild', true);
        await delay(200);
        assertSource('Rebuild keeps the source active');
        assert.equal(reportTabs().length, 0, 'Rebuild does not reopen a closed report');
        assert.deepEqual(outputReveals.splice(0), [[true], [true], [true]], 'each build and rebuild opens the log once without taking focus');
        const config = vscode.workspace.getConfiguration('keilUtility');
        await config.update('buildOutput', 'onError', vscode.ConfigurationTarget.Global);
        await build(focusProject, 'build', true);
        assert.deepEqual(outputReveals, [], 'onError keeps successful builds quiet');
        uv4.runUv4 = async () => ({ code: 2, signal: null, output: 'debug.c(1): error: test\n"Debug" - 1 Error(s), 0 Warning(s).' });
        assert.equal(await commands('build'), false);
        assert.deepEqual(outputReveals.splice(0), [[true]], 'onError reveals the log on failure');
        await config.update('buildOutput', 'never', vscode.ConfigurationTarget.Global);
        assert.equal(await commands('build'), false);
        assert.deepEqual(outputReveals, [], 'manual mode leaves output hidden even on error');
        await commands('output');
        assert.deepEqual(outputReveals.splice(0), [[true]], 'manually revealing the log is always available');
        await config.update('buildOutput', undefined, vscode.ConfigurationTarget.Global);
        assert.equal(await commands('build'), false);
        assert.deepEqual(outputReveals, [[true]], 'a failed build reveals the log once by default');
        assertSource('opening error output keeps the source active');
        console.log('Extension Host: Build retains the editor and cursor while reports open only when requested.');
        console.log('Extension Host: incremental Build advisory is opt-in, nonblocking, and rejects stale confirmation.');
    } finally {
        vscode.window.createOutputChannel = createOutput;
        prompts.forEach(prompt => prompt.answer(undefined));
        for (const [key, original] of notifications) vscode.window[key] = original;
        uv4.runUv4 = originalRun;
        WorkbenchViews.prototype.update = originalUpdate;
        FlashPanel.prototype.update = originalFlashUpdate;
        if (trustDescriptor) Object.defineProperty(vscode.workspace, 'isTrusted', trustDescriptor);
        else delete vscode.workspace.isTrusted;
    }
}

module.exports = { run };
