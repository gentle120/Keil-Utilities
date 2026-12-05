import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { rmSync, statSync } from 'fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { SaxesParser } from 'saxes';
import { decodeKeilXml, XmlNode } from './keilXml';

export interface CmsisPackComponent {
    className?: string;
    group?: string;
    sub?: string;
    vendor?: string;
    version?: string;
}

export interface CmsisPackDevice {
    /** The CMSIS `Dname` value. */
    name: string;
    /** The CMSIS `Dvendor` value (or the owning package vendor when the device inherits it). */
    vendor?: string;
    family?: string;
    /** Absolute SVD path, present only when the file currently exists for an extracted pack. */
    svd?: string;
}

export interface CmsisPack {
    vendor: string;
    name: string;
    version: string;
    /** The PDSC file for extracted packs, or the `.pack` archive when the pack only exists as a zip. */
    path: string;
    /** Directory that owns the PDSC file (or the directory containing the `.pack` archive). */
    root: string;
    components: CmsisPackComponent[];
    devices: CmsisPackDevice[];
    /** Populated instead of throwing when a pack cannot be read. */
    error?: string;
}

export interface PackServiceOptions {
    /** Additional pack roots. Relative paths resolve from the current working directory. */
    configured?: readonly string[];
    /** Keil MDK installation directory (the folder that contains UV4.exe). */
    keilInstall?: string;
    /** Environment used for `CMSIS_PACK_ROOT` and standard per-user Pack directories. */
    environment?: NodeJS.ProcessEnv;
    /** Extension-owned storage for SVD files referenced by long-lived debug profiles. */
    svdCacheDirectory?: string;
}

interface ArchiveDevice {
    name: string;
    vendor?: string;
    relativeSvd: string;
}

interface ArchiveRecord {
    archive: string;
    devices: ArchiveDevice[];
}

interface PackIdentity {
    vendor: string;
    name: string;
    version: string;
}

interface PackFiles {
    pdsc: string[];
    pack: string[];
}

const scanEntryLimit = 20_000;
const pdscSizeLimit = 64 * 1024 * 1024;
const extractionTimeout = 60_000;

const retainedDirectories = new Set<string>();
let exitCleanupRegistered = false;

function retainDirectory(directory: string) {
    retainedDirectories.add(directory);
    if (exitCleanupRegistered) return;
    exitCleanupRegistered = true;
    process.once('exit', () => {
        for (const path of retainedDirectories) {
            try {
                rmSync(path, { recursive: true, force: true });
            } catch {
                // Temporary output is best-effort cleanup only.
            }
        }
    });
}

function releaseDirectory(directory: string) {
    try {
        rmSync(directory, { recursive: true, force: true });
        retainedDirectories.delete(directory);
    } catch {
        // Temporary output is best-effort cleanup only.
    }
}

function pathKey(value: string) {
    const absolute = resolve(value);
    return process.platform === 'win32' || process.platform === 'darwin' ? absolute.toLowerCase() : absolute;
}

/** An extracted pack is authoritative; `.Download` only holds cached pack downloads. */
function packFilePreference(path: string) {
    return path.split(sep).some(segment => segment.toLowerCase() === '.download') ? 1 : 0;
}

function comparePackFiles(left: string, right: string) {
    return packFilePreference(left) - packFilePreference(right) || left.localeCompare(right);
}

function attr(node: XmlNode | undefined, name: string) {
    if (!node) return undefined;
    if (node.attributes[name] !== undefined) return node.attributes[name];
    const key = Object.keys(node.attributes).find(entry => entry.toLowerCase() === name.toLowerCase());
    return key ? node.attributes[key] : undefined;
}

function trimmedAttr(node: XmlNode, name: string) {
    return attr(node, name)?.trim() || undefined;
}

function childNamed(node: XmlNode | undefined, name: string) {
    return node?.children.find(child => child.name.toLowerCase() === name.toLowerCase());
}

function childText(node: XmlNode, name: string) {
    return childNamed(node, name)?.text.trim() || undefined;
}

function packageMetadata(document: XmlNode, name: 'vendor' | 'name' | 'version') {
    return trimmedAttr(document, name) ?? childText(document, name);
}

function releaseVersion(document: XmlNode) {
    const releases = childNamed(document, 'releases');
    const release = releases?.children.find(child => child.name.toLowerCase() === 'release');
    return release ? trimmedAttr(release, 'version') : undefined;
}

function deviceSvd(node: XmlNode, inherited: string | undefined) {
    const direct = trimmedAttr(node, 'svd');
    if (direct) return direct;
    const debug = node.children.find(child => child.name.toLowerCase() === 'debug' && trimmedAttr(child, 'svd'));
    return debug ? trimmedAttr(debug, 'svd') : inherited;
}

function errorMessage(error: unknown) {
    return error instanceof Error && error.message ? error.message : String(error);
}

function vendorName(value: string | undefined) {
    return value?.split(':')[0].trim().toLowerCase() ?? '';
}

function packKey(reference: Pick<CmsisPack, 'vendor' | 'name' | 'version'>) {
    return `${reference.vendor}/${reference.name}/${reference.version}`.toLowerCase();
}

function seenKey(identity: PackIdentity, fallback: string) {
    return identity.name ? packKey(identity) : `path:${pathKey(fallback)}`;
}

function isDirectory(path: string) {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

function isFileSync(path: string) {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

async function isFile(path: string) {
    return stat(path).then(value => value.isFile(), () => false);
}

async function cacheArchiveSvd(source: string, directory: string): Promise<string> {
    const bytes = await readFile(source);
    const file = join(directory, `${createHash('sha256').update(bytes).digest('hex')}.svd`);
    if (await isFile(file)) return file;
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    try {
        await writeFile(temporary, bytes, { flag: 'wx' });
        if (!await isFile(file)) {
            await rename(temporary, file).catch(async error => {
                // A concurrent writer may have already published these same bytes.
                if (!await isFile(file)) throw error;
            });
        }
        return file;
    } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
    }
}

/** Locates a PDSC relative path without allowing it to escape the pack root. */
function packRelativePath(value: string | undefined) {
    const trimmed = value?.trim();
    if (!trimmed || isAbsolute(trimmed) || /[$%*?<>\u0000-\u001f]/.test(trimmed)) return undefined;
    const parts = trimmed.replace(/[\\/]+/g, sep).split(sep).filter(part => part && part !== '.');
    if (!parts.length || parts.some(part => part === '..')) return undefined;
    return parts.join(sep);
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

async function readPackDocument(path: string) {
    const metadata = await stat(path);
    if (!metadata.isFile()) throw new Error(`Not a CMSIS pack description: ${basename(path)}.`);
    if (metadata.size > pdscSizeLimit) throw new Error(`CMSIS pack description is too large: ${basename(path)}.`);
    const document = parsePdsc(decodeKeilXml(await readFile(path)).text);
    if (document.name.toLowerCase() !== 'package') throw new Error('Missing CMSIS package root element.');
    return document;
}

function readComponents(document: XmlNode): CmsisPackComponent[] {
    const container = childNamed(document, 'components');
    const result: CmsisPackComponent[] = [];
    const seen = new Set<string>();
    for (const node of container?.children ?? []) {
        if (node.name.toLowerCase() !== 'component') continue;
        const component: CmsisPackComponent = {
            ...(trimmedAttr(node, 'Cclass') && { className: trimmedAttr(node, 'Cclass') }),
            ...(trimmedAttr(node, 'Cgroup') && { group: trimmedAttr(node, 'Cgroup') }),
            ...(trimmedAttr(node, 'Csub') && { sub: trimmedAttr(node, 'Csub') }),
            ...(trimmedAttr(node, 'Cvendor') && { vendor: trimmedAttr(node, 'Cvendor') }),
            ...(trimmedAttr(node, 'Cversion') && { version: trimmedAttr(node, 'Cversion') })
        };
        if (!component.className && !component.group && !component.sub && !component.vendor && !component.version) continue;
        const key = [component.className, component.group, component.sub, component.vendor, component.version]
            .map(value => value?.toLowerCase()).join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(component);
    }
    return result;
}

function readDevices(document: XmlNode, root: string, fallbackVendor: string | undefined, archive: boolean) {
    const container = childNamed(document, 'devices');
    const devices: CmsisPackDevice[] = [];
    const archiveDevices: ArchiveDevice[] = [];
    const seen = new Set<string>();
    const walk = (node: XmlNode, scope: { family?: string; vendor?: string; svd?: string }) => {
        const name = node.name.toLowerCase();
        let next = scope;
        if (name === 'family') {
            next = {
                ...scope,
                family: trimmedAttr(node, 'Dfamily') ?? scope.family,
                vendor: trimmedAttr(node, 'Dvendor') ?? scope.vendor,
                svd: trimmedAttr(node, 'svd') ?? scope.svd
            };
        } else if (name === 'subfamily') {
            next = {
                ...scope,
                family: trimmedAttr(node, 'DsubFamily') ?? scope.family,
                vendor: trimmedAttr(node, 'Dvendor') ?? scope.vendor,
                svd: trimmedAttr(node, 'svd') ?? scope.svd
            };
        } else if (name === 'device') {
            const deviceName = trimmedAttr(node, 'Dname');
            if (deviceName) {
                const vendor = trimmedAttr(node, 'Dvendor') ?? scope.vendor ?? fallbackVendor;
                const relativeSvd = packRelativePath(deviceSvd(node, scope.svd));
                const key = `${vendorName(vendor)}::${deviceName.toLowerCase()}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    const device: CmsisPackDevice = {
                        name: deviceName,
                        ...(vendor && { vendor }),
                        ...(scope.family && { family: scope.family })
                    };
                    if (relativeSvd) {
                        const absolute = resolve(root, relativeSvd);
                        if (!archive && isFileSync(absolute)) device.svd = absolute;
                        archiveDevices.push({ name: deviceName, ...(vendor && { vendor }), relativeSvd });
                    }
                    devices.push(device);
                }
            }
        }
        for (const child of node.children) walk(child, next);
    };
    for (const node of container?.children ?? []) walk(node, {});
    return { devices, archiveDevices };
}

function buildPack(document: XmlNode, path: string, root: string, archive: boolean, identity: PackIdentity) {
    const vendor = packageMetadata(document, 'vendor') ?? identity.vendor;
    const name = packageMetadata(document, 'name') ?? identity.name;
    const version = packageMetadata(document, 'version') ?? (identity.version || releaseVersion(document) || '');
    if (!name) throw new Error('The CMSIS pack has no name metadata.');
    const { devices, archiveDevices } = readDevices(document, root, vendor || undefined, archive);
    const pack: CmsisPack = {
        vendor, name, version, path, root,
        components: readComponents(document),
        devices
    };
    return { pack, archiveDevices };
}

function identityFromPath(path: string, extension: string): PackIdentity {
    const filename = basename(path);
    const stem = filename.slice(0, filename.length - extension.length);
    const versioned = /^([^.]+)\.(.+?)\.(\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?)$/.exec(stem);
    if (versioned) return { vendor: versioned[1], name: versioned[2], version: versioned[3] };
    const separator = stem.indexOf('.');
    const vendor = separator > 0 ? stem.slice(0, separator) : '';
    const name = separator > 0 ? stem.slice(separator + 1) : stem;
    let version = '';
    let directory = dirname(path);
    for (let depth = 0; depth < 3; depth++) {
        const candidate = basename(directory);
        if (/^\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/.test(candidate)) {
            version = candidate;
            break;
        }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    return { vendor, name, version };
}

function identityFromPackFilename(path: string): PackIdentity {
    return identityFromPath(path, '.pack');
}

async function findPackFiles(root: string): Promise<PackFiles> {
    const result: PackFiles = { pdsc: [], pack: [] };
    const queue = [root];
    let visited = 0;
    while (queue.length && visited < scanEntryLimit) {
        const current = queue.shift()!;
        let entries;
        try {
            entries = await readdir(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (visited++ >= scanEntryLimit) break;
            const path = join(current, entry.name);
            if (entry.isDirectory()) {
                // `.Web` holds the downloaded pack index, not installed pack contents.
                if (entry.name.toLowerCase() !== '.web') queue.push(path);
            } else if (entry.isFile()) {
                const extension = entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase();
                if (extension === '.pdsc') result.pdsc.push(path);
                else if (extension === '.pack') result.pack.push(path);
            }
        }
    }
    result.pdsc.sort();
    result.pack.sort();
    return result;
}

function runCommand(command: string, args: readonly string[]): Promise<void> {
    return new Promise((resolvePromise, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let stderr = '';
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
            if (error) {
                child.kill();
                reject(error);
            } else {
                resolvePromise();
            }
        };
        const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', chunk => {
            if (stderr.length < 4096) stderr += String(chunk);
        });
        child.once('error', error => finish(error instanceof Error ? error : new Error(String(error))));
        child.once('close', code => finish(code === 0 ? undefined
            : new Error(`${command} exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}.`)));
        timer = setTimeout(() => finish(new Error(`${command} timed out while unpacking a CMSIS pack.`)),
            extractionTimeout);
    });
}

async function extractArchive(archive: string, retainForProcessExit = false) {
    const directory = await mkdtemp(join(tmpdir(), 'keil-utility-pack-'));
    if (retainForProcessExit) retainDirectory(directory);
    const command = process.platform === 'win32' ? 'tar' : 'unzip';
    const args = process.platform === 'win32'
        ? ['-xf', archive, '-C', directory]
        : ['-o', archive, '-d', directory];
    try {
        await runCommand(command, args);
        return directory;
    } catch (error) {
        try {
            await rm(directory, { recursive: true, force: true });
            retainedDirectories.delete(directory);
        } catch {
            // Keep exit cleanup registered if the directory could not be removed.
        }
        throw error;
    }
}

async function findPdscInArchive(directory: string, identity: PackIdentity) {
    const candidates: string[] = [];
    const queue = [directory];
    let visited = 0;
    while (queue.length && visited < scanEntryLimit) {
        const current = queue.shift()!;
        let entries;
        try {
            entries = await readdir(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (visited++ >= scanEntryLimit) break;
            const path = join(current, entry.name);
            if (entry.isDirectory()) queue.push(path);
            else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdsc')) candidates.push(path);
        }
    }
    if (!candidates.length) return undefined;
    const names = [`${identity.name}.pdsc`, `${identity.vendor}.${identity.name}.pdsc`]
        .filter(value => !value.startsWith('.'))
        .map(value => value.toLowerCase());
    candidates.sort((left, right) => {
        const leftPreferred = names.includes(basename(left).toLowerCase()) ? 0 : 1;
        const rightPreferred = names.includes(basename(right).toLowerCase()) ? 0 : 1;
        return leftPreferred - rightPreferred ||
            left.split(sep).length - right.split(sep).length || left.localeCompare(right);
    });
    return candidates[0];
}

async function readPackArchive(archive: string, identity: PackIdentity) {
    const directory = await extractArchive(archive);
    try {
        const pdsc = await findPdscInArchive(directory, identity);
        if (!pdsc) throw new Error('No PDSC file was found inside the CMSIS pack archive.');
        const document = await readPackDocument(pdsc);
        return buildPack(document, archive, dirname(archive), true, identity);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

function splitDeviceQuery(device: string) {
    const separator = device.indexOf('::');
    if (separator < 0) return { name: device.trim() };
    const vendor = device.slice(0, separator).trim();
    const name = device.slice(separator + 2).trim();
    return { ...(vendor && { vendor }), name };
}

function deviceMatches(device: { name: string; vendor?: string }, packVendor: string, query: { name: string; vendor?: string }) {
    if (device.name.toLowerCase() !== query.name.toLowerCase()) return false;
    if (!query.vendor) return true;
    const wanted = vendorName(query.vendor);
    return vendorName(device.vendor ?? packVendor) === wanted;
}

/**
 * Discovers CMSIS packs below the configured roots and resolves device SVD files.
 *
 * Pack discovery is cached until {@link invalidate} is called. `.pack` archives are
 * unpacked with the platform archive tool (`tar` on Windows, `unzip` elsewhere),
 * parsed, and removed again. An archived SVD requested later is unpacked on demand.
 * If `svdCacheDirectory` is set, a copy survives invalidation for saved references;
 * otherwise the result remains valid only until {@link invalidate} or process exit.
 */
export class PackService {
    private readonly configured: readonly string[];
    private readonly keilInstall?: string;
    private readonly environment: NodeJS.ProcessEnv;
    private readonly svdCacheDirectory?: string;
    private cache?: Promise<CmsisPack[]>;
    private archives: ArchiveRecord[] = [];
    private readonly retained = new Set<string>();
    private readonly svdCache = new Map<string, string>();
    private readonly archiveDirectories = new Map<string, { generation: number; directory: string }>();
    private readonly archiveExtractions = new Map<string, { generation: number; promise: Promise<string> }>();
    private generation = 0;
    private disposed = false;

    constructor(options: PackServiceOptions = {}) {
        this.configured = options.configured ?? [];
        this.keilInstall = options.keilInstall;
        this.environment = options.environment ?? process.env;
        this.svdCacheDirectory = options.svdCacheDirectory;
    }

    discoverRoots(configured: readonly string[] = this.configured, keilInstall: string | undefined = this.keilInstall): string[] {
        const candidates: string[] = [];
        const add = (value: string | undefined) => {
            const trimmed = value?.trim().replace(/^"(.*)"$/, '$1').trim();
            if (trimmed) candidates.push(resolve(trimmed));
        };
        for (const value of configured) add(value);
        add(this.environment.CMSIS_PACK_ROOT);
        const local = this.environment.LOCALAPPDATA?.trim()
            ?? (this.environment.USERPROFILE ? join(this.environment.USERPROFILE, 'AppData', 'Local') : undefined);
        if (local) add(join(local, 'Arm', 'Packs'));
        if (this.environment.APPDATA?.trim()) add(join(this.environment.APPDATA.trim(), 'Arm', 'Packs'));
        if (keilInstall?.trim()) add(join(keilInstall, 'ARM', 'PACK'));
        const seen = new Set<string>();
        const roots: string[] = [];
        for (const candidate of candidates) {
            const key = pathKey(candidate);
            if (seen.has(key) || !isDirectory(candidate)) continue;
            seen.add(key);
            roots.push(candidate);
        }
        return roots;
    }

    listPacks(): Promise<CmsisPack[]> {
        if (this.disposed) return Promise.resolve([]);
        if (!this.cache) {
            const generation = this.generation;
            this.cache = this.scan(generation).catch(() => []);
        }
        return this.cache;
    }

    async findSvd(device: string): Promise<string | undefined> {
        if (this.disposed) return undefined;
        const generation = this.generation;
        const query = splitDeviceQuery(device);
        if (!query.name) return undefined;
        const cacheKey = `${query.vendor?.toLowerCase() ?? ''}::${query.name.toLowerCase()}`;
        const cached = this.svdCache.get(cacheKey);
        if (cached && await isFile(cached)) {
            return generation === this.generation && !this.disposed ? cached : undefined;
        }
        try {
            const packs = await this.listPacks();
            if (generation !== this.generation || this.disposed) return undefined;
            for (const pack of packs) {
                for (const entry of pack.devices) {
                    if (!deviceMatches(entry, pack.vendor, query) || !entry.svd) continue;
                    if (await isFile(entry.svd)) {
                        if (generation !== this.generation || this.disposed) return undefined;
                        this.svdCache.set(cacheKey, entry.svd);
                        return entry.svd;
                    }
                }
            }
            for (const archive of this.archives) {
                const matches = archive.devices.filter(entry => deviceMatches(entry, '', query));
                if (!matches.length) continue;
                const directory = await this.archiveDirectory(archive.archive);
                if (generation !== this.generation || this.disposed) return undefined;
                for (const match of matches) {
                    const candidate = resolve(directory, match.relativeSvd);
                    const relativePath = relative(directory, candidate);
                    if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) continue;
                    if (!await isFile(candidate)) continue;
                    if (generation !== this.generation || this.disposed) return undefined;
                    const file = this.svdCacheDirectory ? await cacheArchiveSvd(candidate, this.svdCacheDirectory) : candidate;
                    if (generation !== this.generation || this.disposed) return undefined;
                    this.svdCache.set(cacheKey, file);
                    return file;
                }
            }
        } catch {
            return undefined;
        }
        return undefined;
    }

    invalidate(): void {
        this.generation++;
        this.cache = undefined;
        this.archives = [];
        this.svdCache.clear();
        this.archiveDirectories.clear();
        for (const directory of this.retained) {
            releaseDirectory(directory);
        }
        this.retained.clear();
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.invalidate();
    }

    private async archiveDirectory(archive: string): Promise<string> {
        const key = pathKey(archive);
        for (;;) {
            if (this.disposed) throw new Error('CMSIS pack service has been disposed.');
            const generation = this.generation;
            const retained = this.archiveDirectories.get(key);
            if (retained?.generation === generation) {
                if (isDirectory(retained.directory)) return retained.directory;
                this.archiveDirectories.delete(key);
                this.retained.delete(retained.directory);
                releaseDirectory(retained.directory);
            }

            const active = this.archiveExtractions.get(key);
            if (active) {
                try {
                    const directory = await active.promise;
                    if (this.disposed) throw new Error('CMSIS pack service has been disposed.');
                    if (active.generation !== generation || generation !== this.generation) continue;
                    return directory;
                } catch (error) {
                    if (!this.disposed && (active.generation !== generation || generation !== this.generation)) continue;
                    throw error;
                }
            }

            const promise = extractArchive(archive, true).then(directory => {
                if (this.disposed || generation !== this.generation) {
                    releaseDirectory(directory);
                    throw new Error('CMSIS pack service was invalidated during extraction.');
                }
                this.retained.add(directory);
                this.archiveDirectories.set(key, { generation, directory });
                return directory;
            }).finally(() => {
                if (this.archiveExtractions.get(key)?.promise === promise) this.archiveExtractions.delete(key);
            });
            const extraction = { generation, promise };
            this.archiveExtractions.set(key, extraction);
            try {
                const directory = await promise;
                if (this.disposed) throw new Error('CMSIS pack service has been disposed.');
                if (generation !== this.generation) continue;
                return directory;
            } catch (error) {
                if (!this.disposed && generation !== this.generation) continue;
                throw error;
            }
        }
    }

    private async scan(generation: number): Promise<CmsisPack[]> {
        const roots = this.discoverRoots();
        const packs: CmsisPack[] = [];
        const archives: ArchiveRecord[] = [];
        const seen = new Set<string>();
        const failures = new Map<string, CmsisPack>();
        for (const root of roots) {
            const files = await findPackFiles(root);
            files.pdsc.sort(comparePackFiles);
            files.pack.sort(comparePackFiles);
            for (const pdsc of files.pdsc) {
                const identity = identityFromPath(pdsc, '.pdsc');
                const preKey = seenKey(identity, pdsc);
                if (seen.has(preKey)) continue;
                try {
                    const document = await readPackDocument(pdsc);
                    const { pack, archiveDevices } = buildPack(document, pdsc, dirname(pdsc), false, identity);
                    const key = packKey(pack);
                    if (seen.has(key)) continue;
                    seen.add(key);
                    failures.delete(preKey);
                    failures.delete(key);
                    packs.push(pack);
                    if (archiveDevices.length) {
                        // A downloaded pack keeps its PDSC next to the archive; the devices were parsed
                        // from the PDSC, but their SVD files only exist inside the `.pack`.
                        const sibling = files.pack.find(candidate =>
                            pathKey(candidate) === pathKey(`${pdsc.slice(0, pdsc.length - '.pdsc'.length)}.pack`));
                        if (sibling) archives.push({ archive: sibling, devices: archiveDevices });
                    }
                } catch (error) {
                    if (!failures.has(preKey)) {
                        failures.set(preKey, {
                            ...identity, path: pdsc, root: dirname(pdsc),
                            components: [], devices: [], error: errorMessage(error)
                        });
                    }
                }
            }
            for (const archive of files.pack) {
                const identity = identityFromPackFilename(archive);
                const preKey = seenKey(identity, archive);
                if (identity.name && seen.has(preKey)) continue;
                try {
                    const { pack, archiveDevices } = await readPackArchive(archive, identity);
                    const key = packKey(pack);
                    if (seen.has(key)) continue;
                    seen.add(key);
                    failures.delete(preKey);
                    failures.delete(key);
                    packs.push(pack);
                    if (archiveDevices.length) archives.push({ archive, devices: archiveDevices });
                } catch (error) {
                    if (!failures.has(preKey)) {
                        failures.set(preKey, {
                            ...identity, path: archive, root: dirname(archive),
                            components: [], devices: [], error: errorMessage(error)
                        });
                    }
                }
            }
        }
        for (const [key, failure] of failures) {
            if (!seen.has(key) && !seen.has(packKey(failure))) packs.push(failure);
        }
        if (!this.disposed && generation === this.generation) this.archives = archives;
        return packs.sort((left, right) => packKey(left).localeCompare(packKey(right)));
    }
}
