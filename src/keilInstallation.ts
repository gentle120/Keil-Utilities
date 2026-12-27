import { execFile } from 'child_process';
import { readFileSync, realpathSync, statSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, sep, win32 } from 'path';
import { keilPathKey, KeilProduct, KeilTarget, resolveKeilPath } from './KeilProjectDocument';
import { compilerVersionKey, isCompilerFolder, KeilCompilerSelection, nativeArmCompilerVersion } from './compilerSelection';
import type { EditorEnvironment } from './intellisense';
import { decodeKeilXml } from './keilXml';

async function isFile(file: string) {
    return stat(file).then(entry => entry.isFile(), () => false);
}

export function keilOpenCommandExecutable(command: string) {
    const executable = /^\s*"([^"\r\n]+)"(?=\s|$)/.exec(command)?.[1]
        ?? /^\s*([^\s"]+\.exe)(?=\s|$)/i.exec(command)?.[1];
    if (executable && /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)/i.test(executable)
        && win32.basename(executable).toLowerCase() === 'uv4.exe') {
        return executable;
    }
}

async function queryKeilRegistration() {
    const script = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
foreach ($suffix in '.uvprojx', '.uvproj') {
    $extension = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey($suffix)
    if (!$extension) { continue }
    try { $fileClass = $extension.GetValue('') } finally { $extension.Dispose() }
    if (!$fileClass) { continue }
    $handler = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey("$fileClass\\shell\\open\\command")
    if (!$handler) { continue }
    try { $handler.GetValue('') } finally { $handler.Dispose() }
}`;
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const registrations = await new Promise<string>(resolve => {
        execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
            { timeout: 2000, maxBuffer: 8192, windowsHide: true, encoding: 'utf8' },
            (error, stdout) => resolve(error ? '' : stdout));
    });
    for (const line of registrations.split(/\r?\n/)) {
        const candidate = keilOpenCommandExecutable(line);
        if (candidate && await isFile(candidate)) return candidate;
    }
}

let registration: { expires: number; lookup: Promise<string | undefined> } | undefined;
function registeredKeilExecutable() {
    if (process.platform !== 'win32') return Promise.resolve(undefined);
    if (!registration || registration.expires < Date.now()) {
        registration = { expires: Date.now() + 30000, lookup: queryKeilRegistration() };
    }
    return registration.lookup;
}

async function executableIn(root: string | undefined) {
    if (!root || !isAbsolute(root)) return;
    for (const executable of [join(root, 'UV4.exe'), join(root, 'UV4', 'UV4.exe')]) {
        if (await isFile(executable)) return executable;
    }
}

export async function findKeilExecutable(directory: string, environmentRoot: string | undefined,
    defaults: readonly (string | undefined)[], lookupRegistered = registeredKeilExecutable) {
    if (directory) return executableIn(directory);
    const environment = await executableIn(environmentRoot);
    if (environment) return environment;
    const registered = await lookupRegistered().catch(() => undefined);
    if (registered && isAbsolute(registered) && basename(registered).toLowerCase() === 'uv4.exe' && await isFile(registered)) {
        return registered;
    }
    for (const root of defaults) {
        const executable = await executableIn(root);
        if (executable) return executable;
    }
}

interface KeilCompilerRegistration {
    section: string;
    path: string;
    version?: string;
}

export interface KeilInstallation {
    root: string;
    iniDirectory: string;
    sections: Map<string, Map<string, string>>;
    compilerRegistrations: KeilCompilerRegistration[];
}

export interface KeilCompilerCandidate extends KeilCompilerSelection {
    directory: string;
    executable: string;
    source: 'TOOLS.INI' | 'standard';
}

function parseToolsIni(text: string) {
    const sections = new Map<string, Map<string, string>>();
    const compilerRegistrations = new Map<string, KeilCompilerRegistration>();
    let section: Map<string, string> | undefined;
    let sectionName = '';
    for (const line of text.split(/\r?\n/)) {
        const header = /^\s*\[([^\]]+)\]/.exec(line);
        if (header) {
            const name = header[1].trim().toUpperCase();
            sectionName = name;
            section = sections.get(name) ?? new Map();
            sections.set(name, section);
            continue;
        }
        const entry = /^\s*(\w+)\s*=\s*(?:"([^"]*)"|([^;]*))/.exec(line);
        if (!entry) continue;
        const key = entry[1].toUpperCase();
        if (section && ['ARMADS', 'ARM'].includes(sectionName) && /^ARMCCPATH\d+$/.test(key)) {
            const registration = /^\s*(?:"([^"]*)"|(.*?))(?:\s*\(\s*"([^"]*)"\s*\))?\s*(?:[;#].*)?$/
                .exec(line.slice(line.indexOf('=') + 1));
            const path = (registration?.[1] ?? registration?.[2] ?? '').trim();
            const version = registration?.[3]?.trim();
            section.set(key, path);
            const registrationKey = `${sectionName}:${key}`;
            if (path) compilerRegistrations.set(registrationKey, { section: sectionName, path, ...(version && { version }) });
            else compilerRegistrations.delete(registrationKey);
        } else {
            section?.set(key, (entry[2] ?? entry[3]).trim());
        }
    }
    return { sections, compilerRegistrations: [...compilerRegistrations.values()] };
}

const installationCache = new Map<string, { iniPath?: string; iniStamp: string; value: KeilInstallation }>();
async function statStamp(path: string): Promise<string | undefined> {
    const info = await stat(path, { bigint: true }).catch(() => undefined);
    if (info?.isFile()) return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export async function readKeilInstallation(executable: string): Promise<KeilInstallation> {
    const binaryDirectory = dirname(executable);
    const root = basename(binaryDirectory).toLowerCase() === 'uv4' ? dirname(binaryDirectory) : binaryDirectory;
    const localPath = join(binaryDirectory, 'TOOLS.INI');
    const rootPath = root !== binaryDirectory ? join(root, 'TOOLS.INI') : undefined;
    const localStamp = await statStamp(localPath);
    const iniPath = localStamp ? localPath : rootPath;
    const iniStamp = localStamp ?? (rootPath ? await statStamp(rootPath) : undefined) ?? 'missing';
    const normalizedExecutable = normalize(executable);
    const cacheKey = process.platform === 'win32' ? normalizedExecutable.toLowerCase() : normalizedExecutable;
    const cached = installationCache.get(cacheKey);
    const sameIni = cached?.iniPath === iniPath || (!!cached?.iniPath && !!iniPath && keilPathKey(cached.iniPath) === keilPathKey(iniPath));
    if (cached && sameIni && cached.iniStamp === iniStamp) {
        return cached.value;
    }
    let ini = iniPath && iniStamp !== 'missing' ? await readFile(iniPath).catch(() => undefined) : undefined;
    let resolvedIniDirectory = ini && iniPath ? dirname(iniPath) : root;
    let cacheable = !iniPath || iniStamp === 'missing' || !!ini;
    if (!ini && iniPath === localPath && rootPath) {
        ini = await readFile(rootPath).catch(() => undefined);
        if (ini) {
            resolvedIniDirectory = root;
            cacheable = false;
        }
    }
    const value: KeilInstallation = {
        root, iniDirectory: resolvedIniDirectory, ...parseToolsIni(ini ? decodeKeilXml(ini).text : '')
    };
    if (cacheable) {
        if (!installationCache.has(cacheKey) && installationCache.size >= 32) {
            const oldest = installationCache.keys().next().value;
            if (oldest) installationCache.delete(oldest);
        }
        installationCache.set(cacheKey, { iniPath, iniStamp, value });
    }
    return value;
}

function toolchainStat(path: string) {
    try {
        return statSync(path, { throwIfNoEntry: false });
    } catch {
        return undefined;
    }
}

function directoryExists(path: string) {
    return toolchainStat(path)?.isDirectory() ?? false;
}

function legacyDeviceInclude(root: string | undefined, registerFilePath: string | undefined) {
    if (!root || !registerFilePath) return;
    // Some shipped C251 projects prefix their installation-relative path with U+00FF.
    const parts = registerFilePath.replace(/^\u00ff/, '').replace(/[\\/]+$/, '').split(/[\\/]/);
    if (parts[0] === '.') parts.shift();
    if (!parts.length || parts.some(part => !part || /[:*?"<>|$%\u0000-\u001f\u007f]|[. ]$/.test(part))) return;
    const directory = join(root, ...parts);
    if (!directoryExists(directory)) return;
    try {
        const child = relative(realpathSync(root), realpathSync(directory));
        if (child && !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)) return directory;
    } catch {
        // The registered directory is optional; fall back to the vendor include.
    }
}

function toolchainBasePaths(installation: KeilInstallation, product: KeilProduct) {
    const { root, iniDirectory, sections } = installation;
    const toolSections = product === 'ARM' ? ['ARMADS', 'ARM'] : [product];
    const basePaths = toolSections.flatMap(section => {
        const path = sections.get(section)?.get('PATH');
        return path ? [resolveKeilPath(iniDirectory, path)] : [];
    });
    basePaths.push(join(root, product));
    if (iniDirectory !== root) basePaths.push(join(iniDirectory, product));
    return [...new Set(basePaths)];
}

export function legacyFlashDriverPath(installation: KeilInstallation, target: KeilTarget): string | undefined {
    const driver = target.legacyFlashDriver;
    if (target.product === 'ARM' || target.externalFlash || !driver) return;
    // An external program or a free-form command line is not a µVision DLL.
    if (!/^(?:[^\\/:*?"<>|\u0000-\u001f]+[\\/])*[^\\/:*?"<>|\u0000-\u001f]+\.dll$/i.test(driver) ||
        driver.split(/[\\/]/).some(segment => segment === '..')) return;
    return toolchainBasePaths(installation, target.product)
        .map(base => resolveKeilPath(base, driver)).find(file => toolchainStat(file)?.isFile());
}

interface ArmCompilerLocation {
    directory: string;
    version?: string;
    source: 'TOOLS.INI' | 'standard';
    requiresExplicitPath?: boolean;
}

function armCompilerLocations(installation: KeilInstallation): ArmCompilerLocation[] {
    const bases = toolchainBasePaths(installation, 'ARM');
    const locations: ArmCompilerLocation[] = [];
    for (const registration of installation.compilerRegistrations) {
        const configuredBase = installation.sections.get(registration.section)?.get('PATH');
        const registrationBases = configuredBase ? [resolveKeilPath(installation.iniDirectory, configuredBase)] : bases.slice(0, 1);
        for (const base of registrationBases) {
            locations.push({
                directory: resolveKeilPath(base, registration.path),
                version: registration.version,
                source: 'TOOLS.INI',
                requiresExplicitPath: !isCompilerFolder(registration.path.replace(/^\.[\\/]/, ''))
            });
        }
    }
    for (const base of bases) {
        for (const folder of ['ARMCC', 'ARMCLANG']) locations.push({ directory: join(base, folder), source: 'standard' });
    }
    const seen = new Set<string>();
    return locations.filter(location => {
        const key = process.platform === 'win32' ? location.directory.toLowerCase() : location.directory;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function compilerMetadataText(path: string): string | undefined {
    const entry = toolchainStat(path);
    if (!entry?.isFile() || entry.size > 1024 * 1024) return;
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return;
    }
}

function compilerVersion(location: ArmCompilerLocation, toolchain: 'AC5' | 'AC6') {
    const registered = location.version && nativeArmCompilerVersion(location.version);
    if (registered) return registered.toolchain === toolchain ? registered : undefined;
    const text = toolchain === 'AC6'
        ? compilerMetadataText(join(location.directory, 'sw', 'manifest.txt'))
        : compilerMetadataText(join(location.directory, 'sw', 'info', 'releasenotes.html'));
    const version = toolchain === 'AC6'
        ? /^Component:\s*Arm Compiler(?: for Embedded)?\s+([^\r\n]+)$/im.exec(text ?? '')?.[1]
        : /<h1\b[^>]*>\s*Release notes for Arm Compiler\s+([^<]+)<\/h1>/i.exec(text ?? '')?.[1];
    const parsed = version && nativeArmCompilerVersion(`V${version.trim().replace(/^v/i, '')}`);
    return parsed && parsed.toolchain === toolchain ? parsed : undefined;
}

function armCompilerExecutable(directory: string, toolchain: 'AC5' | 'AC6'): string {
    return join(directory, 'bin', toolchain === 'AC6' ? 'armclang.exe' : 'armcc.exe');
}

export function listKeilCompilers(installation: KeilInstallation, product: KeilProduct = 'ARM'): KeilCompilerCandidate[] {
    // Legacy compiler versions belong to the installation, not an individual native target.
    if (product !== 'ARM') return [];
    const candidates: KeilCompilerCandidate[] = [];
    const seen = new Set<string>();
    for (const location of armCompilerLocations(installation)) {
        const compilerFolder = basename(normalize(location.directory));
        if (!isCompilerFolder(compilerFolder)) continue;
        for (const toolchain of ['AC5', 'AC6'] as const) {
            const executable = armCompilerExecutable(location.directory, toolchain);
            if (!toolchainStat(executable)?.isFile()) continue;
            const version = compilerVersion(location, toolchain);
            if (!version) continue;
            const key = `${toolchain}:${version.versionCode}:${compilerVersionKey(version.version)}:${compilerFolder.toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            candidates.push({ ...version, compilerFolder, directory: location.directory, executable, source: location.source });
        }
    }
    return candidates;
}

export function findObservedArmCompiler(installation: KeilInstallation,
    observed: Omit<KeilCompilerSelection, 'compilerFolder'>, bin: string): KeilCompilerCandidate | undefined {
    // Drive-relative and current-drive-rooted paths do not identify one installation.
    const absolute = process.platform === 'win32'
        ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i.test(bin) : isAbsolute(bin);
    if (!absolute || /["<>|*?\u0000-\u001f\u007f]/.test(bin) || /^[\\/]{2}\.[\\/]/.test(bin)) return;
    const binKey = keilPathKey(bin);
    const locations = armCompilerLocations(installation);
    const location = locations.find(candidate => keilPathKey(join(candidate.directory, 'bin')) === binKey);
    if (!location || location.requiresExplicitPath) return;
    const compilerFolder = basename(location.directory);
    if (!isCompilerFolder(compilerFolder)) return;
    const executable = armCompilerExecutable(location.directory, observed.toolchain);
    if (!toolchainStat(executable)?.isFile()) return;
    const version = compilerVersion(location, observed.toolchain);
    if (!version || version.versionCode !== observed.versionCode ||
        compilerVersionKey(version.version) !== compilerVersionKey(observed.version)) return;

    // A bare folder descriptor can also name a compiler under another known ARM root.
    const sameName = new Map(locations.filter(other => basename(other.directory).toLowerCase() === compilerFolder.toLowerCase())
        .map(other => [keilPathKey(other.directory), other]));
    for (const base of toolchainBasePaths(installation, 'ARM')) {
        const directory = join(base, compilerFolder);
        const key = keilPathKey(directory);
        if (!sameName.has(key)) sameName.set(key, { directory, source: 'standard' });
    }
    for (const [key, other] of sameName) {
        if (key === keilPathKey(location.directory)) continue;
        if (!toolchainStat(armCompilerExecutable(other.directory, observed.toolchain))?.isFile()) continue;
        const otherVersion = compilerVersion(other, observed.toolchain);
        if (!otherVersion) return;
        if (otherVersion.versionCode === version.versionCode &&
            compilerVersionKey(otherVersion.version) === compilerVersionKey(version.version)) return;
    }
    return { ...version, compilerFolder, directory: location.directory, executable, source: location.source };
}

export function toolchainEnvironment(installation: KeilInstallation,
    target: Pick<KeilTarget, 'product' | 'toolchain' | 'compilerFolder' | 'compilerVersionCode' | 'vendor' | 'registerFilePath'>): EditorEnvironment {
    const { product, toolchain, compilerFolder, compilerVersionCode } = target;
    const basePaths = toolchainBasePaths(installation, product);
    if (product !== 'ARM') {
        const toolchainInclude = basePaths.map(path => join(path, 'INC')).find(directoryExists);
        const deviceInclude = legacyDeviceInclude(toolchainInclude, target.registerFilePath);
        const compilerExecutable = basePaths.map(path => join(path, 'BIN', `${product}.exe`))
            .find(path => toolchainStat(path)?.isFile());
        const vendor = target.vendor;
        const vendorDirectory = toolchainInclude && vendor && !/[\\/:*?"<>|\u0000-\u001f]|[. ]$/.test(vendor)
            ? join(toolchainInclude, vendor) : undefined;
        const vendorInclude = vendorDirectory && directoryExists(vendorDirectory) ? vendorDirectory : undefined;
        return {
            ...(toolchainInclude && { toolchainInclude }), ...(deviceInclude && { deviceInclude }), ...(vendorInclude && { vendorInclude }),
            ...(compilerExecutable && { compilerExecutable })
        };
    }
    const clang = toolchain === 'AC6';
    const compiler = clang ? 'armclang.exe' : 'armcc.exe';
    if (compilerFolder && !isCompilerFolder(compilerFolder)) return {};
    const preferred = compilerFolder ? basePaths.map(base => ({
        directory: join(base, compilerFolder), source: 'standard' as const
    })) : [];
    const locations = [...armCompilerLocations(installation), ...preferred].filter(location => {
        if (compilerFolder && basename(normalize(location.directory)).toLowerCase() !== compilerFolder.toLowerCase()) return false;
        if (!compilerVersionCode) return true;
        return compilerVersion(location, clang ? 'AC6' : 'AC5')?.versionCode === compilerVersionCode;
    });
    for (const location of locations) {
        const binary = join(location.directory, 'bin', compiler);
        if (!toolchainStat(binary)?.isFile()) continue;
        const include = join(location.directory, 'include');
        return {
            compilerExecutable: binary,
            ...(directoryExists(include) && { toolchainInclude: include }),
            ...(clang && { armclang: binary })
        };
    }
    const headers = compilerFolder ? locations : locations.filter(location => location.source === 'standard' &&
        basename(location.directory).toUpperCase() === (clang ? 'ARMCLANG' : 'ARMCC'));
    // The headers are enough for IntelliSense even when the compiler executable is
    // missing, but only when no compiler was pinned: a pinned compiler that is not
    // installed must stay unresolved so the build keeps reporting it.
    const toolchainInclude = headers.map(location => join(location.directory, 'include')).find(directoryExists) ??
        (compilerFolder ? undefined : basePaths.map(base => join(base, clang ? 'ARMCLANG' : 'ARMCC', 'include')).find(directoryExists));
    return toolchainInclude ? { toolchainInclude } : {};
}
