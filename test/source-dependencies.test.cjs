const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { encode } = require('iconv-lite');
const { readSourceDependencies } = require('../out/src/features/sourceDependencies');

async function fixture(t, toolchain = 'AC6', source = 'src/main.c') {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keil deps '));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = (...parts) => path.join(root, ...parts);
    const write = async (name, text = '') => {
        const full = file(name);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, text);
        return full;
    };
    const add = async name => ({ name: path.basename(name), path: await write(name) });
    const files = [await add(source)];
    const target = { name: 'Debug', product: 'ARM', toolchain, groups: [{ name: 'Code', files }],
        output: { directory: '.\\objects\\', name: 'demo' } };
    const project = { path: await write('demo.uvprojx'), targets: [target] };
    const read = (source = files[0].path, peers) => readSourceDependencies(project, target, source, peers);
    return { project, target, files, file, write, add, read };
}

// Shapes captured from µVision with armcc 5.06u6 and armclang 6.24, including duplicate object names.
test('AC5 keeps spaces in each repeated rule and resolves Chinese and absolute headers by full path', async t => {
    const { file, write, read } = await fixture(t, 'AC5', 'user src/driver alpha.c');
    const local = await write('user src/config file.h');
    const sdk = await write('库目录/config file.h');
    const dependencyFile = await write('objects/driver alpha.d', encode([
        '.\\objects\\driver alpha.o: user src\\driver alpha.c',
        '.\\objects\\driver alpha.o: user src\\config file.h',
        `.\\objects\\driver alpha.o: ${sdk}`,
        '.\\objects\\driver alpha.o: .\\user src\\..\\user src\\config file.h'
    ].join('\r\n'), 'gb18030'));
    const before = await fs.readFile(dependencyFile);
    assert.deepEqual(await read(file('user src', 'driver alpha.c')), { kind: 'ok', headers: [local, sdk], dependencyFile });
    assert.deepEqual(await fs.readFile(dependencyFile), before);
});

test('AC6 handles make escapes, drive letters, continuations, optional -MP rules and C++', async t => {
    const { file, write, read } = await fixture(t, 'AC6', 'user src/driver alpha.cpp');
    const local = await write('user src/config file.h');
    const sdk = await write('库目录 #$test/config file.h');
    const object = file('objects/driver alpha.o').replaceAll(' ', '\\ ');
    const source = file('user src/driver alpha.cpp').replaceAll(' ', '\\ ');
    const dependencyFile = await write('objects/driver alpha.d', [
        `${object}: \\`,
        `  ${source} user\\ src\\config\\ file.h \\`,
        '  库目录\\ \\#$$test\\config\\ file.h',
        'user\\ src\\config\\ file.h:',
        '库目录\\ \\#$$test\\config\\ file.h:'
    ].join('\r\n'));
    assert.deepEqual(await read(), { kind: 'ok', headers: [local, sdk], dependencyFile });
});

test('same-name sources match only the first prerequisite, never a suffix or an included file', async t => {
    const { files, write, add, read } = await fixture(t, 'AC6', 'user src/driver alpha.c');
    files.push(await add('sdk path/driver alpha.c'));
    const sdk = await write('sdk path/config file.h');
    await write('objects/driver alpha.d', './objects/driver\\ alpha.o: user\\ src\\driver\\ alpha.c sdk\\ path\\driver\\ alpha.c\n');
    assert.deepEqual(await read(files[1].path), { kind: 'ambiguous' });
    const dependencyFile = await write('objects/driver alpha_1.d',
        './objects/driver\\ alpha_1.o: sdk\\ path\\driver\\ alpha.c \\\r\n  sdk\\ path\\config\\ file.h\r\n');
    assert.deepEqual(await read(files[1].path), { kind: 'ok', headers: [sdk], dependencyFile });
    await write('objects/driver alpha_2.d', './objects/driver\\ alpha_2.o: sdk\\ path\\driver\\ alpha.c\n');
    assert.deepEqual(await read(files[1].path), { kind: 'ambiguous' });
});

test('cannot attribute a shared output to one target, including another project and unresolved peers', async t => {
    const { target, project, file, write, read } = await fixture(t);
    await write('objects/main.d', 'main.o: src/main.c');
    const release = { ...target, name: 'Release', output: { directory: './build/../objects/' } };
    project.targets.push(release);
    assert.deepEqual(await read(), { kind: 'shared' });
    project.targets.pop();
    const peer = { path: file('sub/peer.uvprojx'), targets: [{ ...target, output: { directory: '../objects/' } }] };
    assert.deepEqual(await read(undefined, [peer]), { kind: 'shared' });
    await fs.symlink(file('objects'), file('alias'), process.platform === 'win32' ? 'junction' : 'dir');
    peer.targets[0].output.directory = '../alias/';
    assert.deepEqual(await read(undefined, [peer]), { kind: 'shared' });
    assert.deepEqual(await read(undefined, [undefined]), { kind: 'shared' });
    assert.equal((await read(undefined, [project])).kind, 'ok');
});

test('switching target or reloading the project never reuses the previous dependency list', async t => {
    const { project, target, file, write, read } = await fixture(t);
    const release = { ...target, name: 'Release', output: { directory: 'release/' } };
    project.targets.push(release);
    const debugHeader = await write('debug.h');
    await write('objects/main.d', 'main.o: src/main.c debug.h');
    assert.deepEqual((await read()).headers, [debugHeader]);
    const releaseRead = () => readSourceDependencies(project, release, file('src/main.c'));
    assert.deepEqual(await releaseRead(), { kind: 'missing' });
    const releaseHeader = await write('release.h');
    await write('release/main.d', 'main.o: src/main.c release.h');
    assert.deepEqual((await releaseRead()).headers, [releaseHeader]);
    project.targets = [release];
    assert.deepEqual(await read(), { kind: 'excluded' });
});

test('missing or newer inputs disable old results even after a successful lookup', async t => {
    const { project, files, write, read } = await fixture(t);
    assert.deepEqual(await read(), { kind: 'missing' });
    const header = await write('config.h');
    const dependency = await write('objects/main.d', 'main.o: src/main.c config.h');
    assert.equal((await read()).kind, 'ok');
    const time = (await fs.stat(dependency)).mtimeMs / 1000;
    for (const input of [files[0].path, header, project.path]) {
        await fs.utimes(input, time, time + 30);
        assert.deepEqual(await read(), { kind: 'stale' });
        await fs.utimes(input, time, time - 30);
    }
    await fs.unlink(header);
    assert.deepEqual(await read(), { kind: 'missing' });
    await write('objects/main.d', 'main.o: src/main.c');
    await fs.unlink(files[0].path);
    assert.deepEqual(await read(), { kind: 'missing' });
});

test('rejects unrelated objects, mixed rules and incomplete dependency files', async t => {
    const { write, read, target } = await fixture(t, 'AC5');
    for (const text of ['', 'not a rule', 'wrong.o: src/main.c', 'elsewhere/main.o: src/main.c',
        'main.o: src/main.c\nother.o: config.h', 'main.o: src/main.c \\\n']) {
        await write('objects/main.d', text);
        assert.deepEqual(await read(), { kind: 'invalid' }, text);
    }
    target.toolchain = 'AC6';
    await write('objects/main.d', 'main.o: src/main.c\nmain.o: other/main.c');
    assert.deepEqual(await read(), { kind: 'invalid' });
});

test('only included ARM sources and RTE sources are eligible; an empty list is valid', async t => {
    const { file, target, files, write, read } = await fixture(t);
    const dependencyFile = await write('objects/main.d', 'main.o: src/main.c');
    assert.deepEqual(await read(file('src/main.h')), { kind: 'unsupported' });
    assert.deepEqual(await read(file('other/main.c')), { kind: 'excluded' });
    for (const product of ['C51', 'C251']) {
        target.product = product;
        assert.deepEqual(await read(), { kind: 'unsupported' });
    }
    target.product = 'ARM';
    files[0].excluded = true;
    assert.deepEqual(await read(), { kind: 'excluded' });
    target.groups = [];
    target.rte = [{ path: files[0].path, component: 'Device' }];
    assert.deepEqual(await read(), { kind: 'ok', headers: [], dependencyFile });
});
