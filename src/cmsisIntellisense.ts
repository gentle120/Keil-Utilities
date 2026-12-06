import { readFile, readdir, stat } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { SaxesParser } from 'saxes';
import { decodeKeilXml, elements, parseXml, XmlNode } from './keilXml';

export interface CmsisPackageReference {
    vendor: string;
    name: string;
    version: string;
    components: CmsisComponentReference[];
}

export interface CmsisComponentReference {
    className?: string;
    group?: string;
    sub?: string;
}

export interface CmsisIntelliSense {
    includePath: string[];
    defines: string[];
    forcedInclude?: string[];
    unresolved: string[];
    packages: CmsisPackageReference[];
}

interface RteEntry {
    path: string;
    category?: string;
    component?: CmsisComponentReference;
    pack?: CmsisPackageReference;
}

interface PackageCandidate {
    root: string;
    pdsc: string;
}

function attr(node: XmlNode | undefined, name: string) {
    if (!node) return;
    if (node.attributes[name] !== undefined) return node.attributes[name];
    const key = Object.keys(node.attributes).find(entry => entry.toLowerCase() === name.toLowerCase());
    return key ? node.attributes[key] : undefined;
}

function textOrAttr(node: XmlNode | undefined, name: string) {
    return attr(node, name) ?? node?.children.find(child => child.name.toLowerCase() === name.toLowerCase())?.text.trim();
}

function descendants(node: XmlNode | undefined, name: string): XmlNode[] {
    if (!node) return [];
    const result: XmlNode[] = [];
    for (const child of node.children) {
        if (child.name.toLowerCase() === name.toLowerCase()) result.push(child);
        result.push(...descendants(child, name));
    }
    return result;
}

function normalizePath(root: string, value: string) {
    return resolve(root, value.replace(/[\\/]/g, sep));
}

function splitValues(value: string | undefined) {
    const values: string[] = [];
    let current = '';
    let quote = '';
    for (let index = 0; index < (value ?? '').length; index++) {
        const char = value![index];
        if (quote) {
            current += char;
            if (char === '\\') current += value![++index] ?? '';
            else if (char === quote) quote = '';
        } else if (char === '"' || char === '\'') {
            quote = char;
            current += char;
        } else if (char === ',' || char === ';' || /\s/.test(char)) {
            if (current.trim()) values.push(current.trim());
            current = '';
        } else {
            current += char;
        }
    }
    if (current.trim()) values.push(current.trim());
    return values.filter(entry => /^[A-Za-z_]\w*(?:=.*)?$/.test(entry)).map(entry => entry.replace(/\s*=\s*/, '='));
}

function uniquePaths(values: readonly string[]) {
    const seen = new Set<string>();
    return values.filter(value => {
        const key = process.platform === 'win32' ? value.toLowerCase() : value;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function packageKey(reference: Pick<CmsisPackageReference, 'vendor' | 'name' | 'version'>) {
    return `${reference.vendor}/${reference.name}/${reference.version}`.toLowerCase();
}

function componentKey(reference: CmsisComponentReference) {
    return [reference.className, reference.group, reference.sub].filter(Boolean).join('/');
}

function targetMatches(entry: XmlNode, targetName: string) {
    const infos = descendants(entry, 'targetInfo');
    return !infos.length || infos.some(info => attr(info, 'name') === targetName);
}

function componentReference(node: XmlNode | undefined): CmsisComponentReference | undefined {
    return node && {
        ...(attr(node, 'Cclass') && { className: attr(node, 'Cclass') }),
        ...(attr(node, 'Cgroup') && { group: attr(node, 'Cgroup') }),
        ...(attr(node, 'Csub') && { sub: attr(node, 'Csub') })
    };
}

function packageReference(node: XmlNode | undefined, component?: CmsisComponentReference): CmsisPackageReference | undefined {
    const vendor = attr(node, 'vendor');
    const name = attr(node, 'name');
    const version = attr(node, 'version');
    return vendor && name && version ? { vendor, name, version, components: component ? [component] : [] } : undefined;
}

function readRteEntries(document: XmlNode, root: string, targetName: string): RteEntry[] {
    return descendants(document, 'file').filter(file => targetMatches(file, targetName)).flatMap(file => {
        const componentNode = file.children.find(node => node.name.toLowerCase() === 'component');
        const component = componentReference(componentNode);
        const packageNode = file.children.find(node => node.name.toLowerCase() === 'package');
        const pack = packageReference(packageNode, component);
        const instances = elements(file, 'instance').filter(instance => targetMatches(instance, targetName));
        const paths = instances.length ? instances.map(instance => instance.text.trim()) : [attr(file, 'name') ?? ''];
        return paths.filter(Boolean).map(path => ({
            path: normalizePath(root, path),
            category: attr(file, 'category'),
            ...(component && { component }),
            ...(pack && { pack })
        }));
    });
}

async function isDirectory(path: string) {
    return stat(path).then(value => value.isDirectory(), () => false);
}

async function isFile(path: string) {
    return stat(path).then(value => value.isFile(), () => false);
}

async function scanForPdsc(root: string, packageName: string, vendor: string): Promise<PackageCandidate[]> {
    const result: PackageCandidate[] = [];
    const names = new Set([
        `${packageName.toLowerCase()}.pdsc`,
        `${vendor.toLowerCase()}.${packageName.toLowerCase()}.pdsc`
    ]);
    const queue = [root];
    let visited = 0;
    while (queue.length && visited++ < 2048) {
        const current = queue.shift()!;
        let entries;
        try {
            entries = await readdir(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const path = join(current, entry.name);
            if (entry.isDirectory()) queue.push(path);
            else if (entry.isFile() && names.has(entry.name.toLowerCase())) {
                result.push({ root: dirname(path), pdsc: path });
            }
        }
    }
    return result;
}

async function findPdsc(reference: CmsisPackageReference, roots: readonly string[]) {
    if ([reference.vendor, reference.name, reference.version]
        .some(value => !value || value === '.' || value === '..' || /[\\/:\u0000-\u001f]/.test(value))) return;
    const names = [`${reference.name}.pdsc`, `${reference.vendor}.${reference.name}.pdsc`];
    for (const root of roots) {
        const directories = [
            join(root, `${reference.vendor}.${reference.name}`, reference.version),
            join(root, reference.vendor, reference.name, reference.version),
            join(root, reference.name, reference.version),
            join(root, reference.vendor, reference.name),
            root
        ];
        for (const directory of directories) {
            if (!await isDirectory(directory)) continue;
            for (const name of names) {
                const pdsc = join(directory, name);
                if (await isFile(pdsc)) return { root: directory, pdsc };
            }
        }
        const scanned = await scanForPdsc(root, reference.name, reference.vendor);
        const matchingVersion = scanned.find(candidate => basename(candidate.root) === reference.version);
        if (matchingVersion) return matchingVersion;
    }
}

function parsePdsc(text: string): XmlNode {
    const parser = new SaxesParser();
    const stack: XmlNode[] = [];
    let root: XmlNode | undefined;
    let start = 0;
    parser.on('doctype', value => {
        if (value.includes('[')) throw new Error('CMSIS pack DTD subsets are not supported.');
    });
    parser.on('opentagstart', () => { start = text.lastIndexOf('<', parser.position - 1); });
    parser.on('opentag', tag => {
        const node: XmlNode = {
            name: tag.name, attributes: tag.attributes as Record<string, string>, children: [], text: '',
            start, content: parser.position, close: parser.position, end: parser.position, selfClosing: tag.isSelfClosing
        };
        if (stack.length) stack[stack.length - 1].children.push(node);
        else root = node;
        stack.push(node);
    });
    const append = (value: string) => {
        if (stack.length) stack[stack.length - 1].text += value;
    };
    parser.on('text', append);
    parser.on('cdata', append);
    parser.on('closetag', () => {
        const node = stack.pop()!;
        node.end = parser.position;
        node.close = node.selfClosing ? node.content : text.lastIndexOf('<', node.end - 1);
    });
    parser.write(text).close();
    if (!root) throw new Error('Missing CMSIS pack root element.');
    return root;
}

function packPath(root: string, value: string) {
    if (!value || isAbsolute(value) || /[$%*?\u0000-\u001f]/.test(value)) return;
    const path = resolve(root, value.replace(/[\\/]/g, sep));
    const relativePath = relative(root, path);
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return;
    return path;
}

function packIncludePaths(value: string | undefined) {
    return (value ?? '').split(/[;\r\n]+/).map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
}

function matchesComponent(node: XmlNode, reference: CmsisComponentReference) {
    return (!reference.className || attr(node, 'Cclass') === reference.className) &&
        (!reference.group || attr(node, 'Cgroup') === reference.group) &&
        (!reference.sub || attr(node, 'Csub') === reference.sub);
}

function appendComponent(result: { includePath: string[]; defines: string[] }, root: string, component: XmlNode) {
    const compile = component.children.find(node => node.name.toLowerCase() === 'compile');
    appendCompile(result, root, compile);
    result.defines.push(...splitValues(attr(component, 'RTE_Components_h')));
    for (const file of descendants(component, 'file')) {
        if (!['include', 'header'].includes((attr(file, 'category') ?? '').toLowerCase())) continue;
        const name = attr(file, 'name');
        if (!name) continue;
        const path = packPath(root, name);
        if (!path) continue;
        result.includePath.push((attr(file, 'category') ?? '').toLowerCase() === 'include' ? path : dirname(path));
    }
}

function appendCompile(result: { includePath: string[]; defines: string[] }, root: string, compile?: XmlNode) {
    result.defines.push(...splitValues(textOrAttr(compile, 'define')));
    result.includePath.push(...packIncludePaths(textOrAttr(compile, 'include')).flatMap(value => {
        const path = packPath(root, value);
        return path ? [path] : [];
    }));
    const header = textOrAttr(compile, 'header');
    const headerPath = header && packPath(root, header);
    if (headerPath) result.includePath.push(dirname(headerPath));
}

function appendDevice(result: { includePath: string[]; defines: string[] }, root: string, document: XmlNode,
    deviceName: string) {
    // PDSC compile controls inherit from family/subFamily to the selected device.
    const walk = (node: XmlNode, inherited: readonly XmlNode[]): boolean => {
        const scope = ['family', 'subfamily', 'device'].includes(node.name.toLowerCase())
            ? [...inherited, ...node.children.filter(child => child.name.toLowerCase() === 'compile')]
            : inherited;
        if (node.name.toLowerCase() === 'device' && attr(node, 'Dname') === deviceName) {
            for (const compile of scope) appendCompile(result, root, compile);
            return true;
        }
        return node.children.some(child => walk(child, scope));
    };
    walk(document, []);
}

async function resolvePackage(reference: CmsisPackageReference, entries: readonly RteEntry[],
    deviceName: string, roots: readonly string[]) {
    const candidate = await findPdsc(reference, roots);
    if (!candidate) return { unresolved: packageKey(reference) };
    let document: XmlNode;
    try {
        const metadata = await stat(candidate.pdsc);
        if (metadata.size > 2 * 1024 * 1024) return { unresolved: packageKey(reference) };
        document = parsePdsc(await readFile(candidate.pdsc, 'utf8'));
    } catch {
        return { unresolved: packageKey(reference) };
    }
    const result = { includePath: [] as string[], defines: [] as string[] };
    appendDevice(result, candidate.root, document, deviceName);
    const components = [...reference.components, ...entries
        .filter(entry => entry.pack && packageKey(entry.pack) === packageKey(reference))
        .flatMap(entry => entry.pack?.components ?? [])]
        .filter(component => componentKey(component))
        .filter((component, index, all) => all.findIndex(other => componentKey(other) === componentKey(component)) === index);
    const allComponents = descendants(document, 'component');
    const conditions = new Map(descendants(document, 'condition').flatMap(condition => {
        const id = attr(condition, 'id');
        return id ? [[id, condition] as const] : [];
    }));
    const pending = [...components];
    const visited = new Set<string>();
    while (pending.length) {
        const required = pending.shift()!;
        const key = componentKey(required);
        if (visited.has(key)) continue;
        visited.add(key);
        const matched = allComponents.filter(component => matchesComponent(component, required));
        for (const component of matched) {
            appendComponent(result, candidate.root, component);
            const compile = component.children.find(node => node.name.toLowerCase() === 'compile');
            const conditionsInUse = [attr(component, 'condition'), attr(compile, 'condition')]
                .filter((value): value is string => !!value);
            for (const id of conditionsInUse.flatMap(condition => condition.match(/[A-Za-z_][\w.-]*/g) ?? [])) {
                const entry = conditions.get(id);
                for (const requirement of descendants(entry, 'require')) {
                    const className = attr(requirement, 'Cclass');
                    const group = attr(requirement, 'Cgroup');
                    if (className && group) pending.push({
                        className, group, ...(attr(requirement, 'Csub') && { sub: attr(requirement, 'Csub') })
                    });
                }
            }
        }
    }
    return result;
}

export async function resolveCmsisProjectConfiguration(projectPath: string, targetName: string,
    packRoots: readonly string[] = []): Promise<CmsisIntelliSense> {
    const root = dirname(projectPath);
    const document = parseXml(decodeKeilXml(await readFile(projectPath)).text);
    const target = descendants(document, 'Target').find(entry =>
        entry.children.some(child => child.name === 'TargetName' && child.text.trim() === targetName));
    const targetOptions = target?.children.find(entry => entry.name === 'TargetOption');
    const common = targetOptions?.children.find(entry => entry.name === 'TargetCommonOption');
    const device = common?.children.find(entry => entry.name === 'Device')?.text.trim() ?? '';
    const entries = readRteEntries(document, root, targetName);
    const componentPackages = descendants(document, 'components').flatMap(container => container.children)
        .filter(entry => entry.name.toLowerCase() === 'component' && targetMatches(entry, targetName))
        .flatMap(entry => {
            const pack = packageReference(entry.children.find(node => node.name.toLowerCase() === 'package'),
                componentReference(entry));
            return pack ? [pack] : [];
        });
    const packId = common?.children.find(entry => entry.name === 'PackID')?.text.trim();
    const devicePack = packId && /^([^.]+)\.([^.]+)\.(.+)$/.exec(packId);
    const nativePackages: CmsisPackageReference[] = devicePack
        ? [{ vendor: devicePack[1], name: devicePack[2], version: devicePack[3], components: [] }] : [];
    const packages = [...nativePackages, ...componentPackages, ...entries.flatMap(entry => entry.pack ? [entry.pack] : [])]
        .reduce<CmsisPackageReference[]>((all, entry) => {
        const current = all.find(value => packageKey(value) === packageKey(entry));
        if (current) current.components.push(...entry.components);
        else all.push({ ...entry, components: [...entry.components] });
        return all;
    }, []);
    const results = await Promise.all(packages.map(reference => resolvePackage(reference, entries, device, packRoots)));
    const rteTargetDirectory = join(root, 'RTE', `_${targetName.replace(/[\\/:*?"<>|\s]/g, '_')}`);
    const includeCandidates = [
        rteTargetDirectory,
        ...entries.filter(entry => ['header', 'include'].includes((entry.category ?? '').toLowerCase()))
            .map(entry => dirname(entry.path)),
        ...results.flatMap(result => 'includePath' in result ? result.includePath : [])
    ];
    const validIncludes: string[] = [];
    for (const path of uniquePaths(includeCandidates)) if (await isDirectory(path)) validIncludes.push(path);
    const configuredForced = entries.filter(entry => basename(entry.path).toLowerCase() === 'rte_components.h')
        .map(entry => entry.path);
    const forcedCandidates = configuredForced.length ? configuredForced
        : [join(rteTargetDirectory, 'RTE_Components.h')];
    const forced: string[] = [];
    for (const path of forcedCandidates) if (await isFile(path)) forced.push(path);
    return {
        includePath: uniquePaths(validIncludes),
        defines: [...new Set(results.flatMap(result => 'defines' in result ? result.defines : []))],
        ...(forced.length && { forcedInclude: uniquePaths(forced) }),
        unresolved: results.flatMap(result => 'unresolved' in result ? [result.unresolved] : []),
        packages
    };
}
