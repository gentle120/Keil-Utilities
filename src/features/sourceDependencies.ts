import { readFile, readdir, realpath, stat } from 'fs/promises';
import { basename, dirname, extname, join } from 'path';
import { KeilProjectDocument, KeilTarget, keilPathKey, resolveKeilPath, targetSourceEntry } from '../KeilProjectDocument';
import { outputDirectory } from '../artifacts';
import { decodeUv4Log } from '../uv4';

export type SourceDependencies =
    | { kind: 'ok'; headers: string[]; dependencyFile: string }
    | { kind: 'unsupported' | 'excluded' | 'shared' | 'missing' | 'ambiguous' | 'stale' | 'invalid' };

// armclang escapes make metacharacters, but also uses literal Windows path separators.
function makePaths(text: string): string[] {
    const paths: string[] = [];
    let path = '';
    for (let i = 0; i < text.length; ++i) {
        const c = text[i];
        if ((c === '\\' && /[ \t#]/.test(text[i + 1])) || (c === '$' && text[i + 1] === '$')) {
            path += text[++i];
        } else if (c === ' ' || c === '\t') {
            if (path) paths.push(path);
            path = '';
        } else {
            path += c;
        }
    }
    if (path) paths.push(path);
    return paths;
}

function prerequisites(text: string, target: KeilTarget, root: string, dependencyFile: string): string[] | undefined {
    if (/[\0\ufffd]/.test(text) || /\\\s*$/.test(text)) return;
    const object = dependencyFile.slice(0, -2) + '.o';
    const paths: string[] = [];
    for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
        if (!line.trim()) continue;
        // A drive colon (C:\...) isn't the separator between the object and its prerequisites.
        const rule = /^(.+?):(?:[ \t]+|$)(.*)$/.exec(line.trim());
        if (!rule) return;
        if (target.toolchain === 'AC6') {
            if (!rule[2]) continue; // -MP emits empty rules for headers.
            if (paths.length) return; // A second nonempty rule would give us two possible source files.
        }
        // armcc repeats the object for every prerequisite, with unescaped spaces on both sides.
        const [objects, inputs] = target.toolchain === 'AC5' ? [[rule[1]], [rule[2]]]
            : [makePaths(rule[1]), makePaths(rule[2])];
        if (objects.length !== 1 || !inputs[0]) return;
        const folder = /[\\/]/.test(objects[0]) ? root : dirname(object);
        if (keilPathKey(resolveKeilPath(folder, objects[0])) !== keilPathKey(object)) return;
        for (const input of inputs) paths.push(resolveKeilPath(root, input));
    }
    return paths.length ? paths : undefined;
}

async function outputKey(directory: string) {
    return keilPathKey(await realpath(directory).catch(() => directory));
}

export async function readSourceDependencies(project: KeilProjectDocument, target: KeilTarget, file: string,
    peers: readonly (KeilProjectDocument | undefined)[] = []): Promise<SourceDependencies> {
    if (target.product !== 'ARM' || !/\.(?:c|cc|cpp|cxx|c\+\+)$/i.test(file)) return { kind: 'unsupported' };
    const root = dirname(project.path);
    const source = resolveKeilPath(root, file);
    const key = keilPathKey(source);
    const entry = targetSourceEntry(target, source)?.file ?? target.rte?.find(item => keilPathKey(item.path) === key);
    if (!project.targets.includes(target) || !entry || entry.excluded) return { kind: 'excluded' };

    // A .d has no project or target identifier. Two differently named directories can also be junctions.
    const output = outputDirectory(project, target);
    const competitors = new Set<string>();
    for (const peer of [project, ...peers]) {
        if (!peer) return { kind: 'shared' };
        for (const other of peer.targets) {
            if (peer !== project || other !== target) competitors.add(outputDirectory(peer, other));
        }
    }
    const [directory, ...others] = await Promise.all([output, ...competitors].map(outputKey));
    if (others.includes(directory)) return { kind: 'shared' };

    const stem = basename(source, extname(source)).toLowerCase();
    const names = await readdir(output, { withFileTypes: true }).catch(() => []);
    let failure: 'missing' | 'invalid' | 'ambiguous' = 'missing';
    let match: { dependencyFile: string; mtimeNs: bigint; headers: string[] } | undefined;
    for (const item of names) {
        // µVision renames colliding foo.o files to foo_1.o, foo_2.o, etc. Only the first input identifies the source.
        if (!item.isFile() || !item.name.toLowerCase().startsWith(stem) ||
            !/^(?:_\d+)?\.d$/i.test(item.name.slice(stem.length))) continue;
        const dependencyFile = join(output, item.name);
        const info = await stat(dependencyFile, { bigint: true }).catch(() => undefined);
        const bytes = info?.isFile() && info.size <= 2n * 1024n * 1024n
            ? await readFile(dependencyFile).catch(() => undefined) : undefined;
        const paths = bytes && prerequisites(decodeUv4Log(bytes), target, root, dependencyFile);
        if (!info || !paths) {
            failure = 'invalid';
            continue;
        }
        if (keilPathKey(paths[0]) !== key) {
            failure = 'ambiguous';
            continue;
        }
        if (match) return { kind: 'ambiguous' };
        const headers = new Map<string, string>();
        for (const path of paths) headers.set(keilPathKey(path), path);
        headers.delete(key);
        match = { dependencyFile, mtimeNs: info.mtimeNs, headers: [...headers.values()] };
    }
    if (!match) return { kind: failure };

    const { dependencyFile, mtimeNs, headers } = match;
    const inputs = [project.path, source, ...headers];
    for (let i = 0; i < inputs.length; i += 64) {
        const files = await Promise.all(inputs.slice(i, i + 64).map(path => stat(path, { bigint: true }).catch(() => undefined)));
        if (files.some(file => !file?.isFile())) return { kind: 'missing' };
        if (files.some(file => file && file.mtimeNs > mtimeNs)) return { kind: 'stale' };
    }
    const after = await stat(dependencyFile, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || after.mtimeNs !== mtimeNs) return { kind: 'stale' };
    return { kind: 'ok', headers, dependencyFile };
}
