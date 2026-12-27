import { execFile } from 'child_process';
import type { ExecFileException } from 'child_process';
import { open, realpath, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, delimiter, isAbsolute, join, normalize, relative } from 'path';

export type EnvironmentDiagnosticStatus = 'ready' | 'missing' | 'error' | 'unchecked';
export type EnvironmentToolKind = 'uv4' | 'compiler' | 'python' | 'gdb' | 'openocd' | 'jlink' | 'pyocd';
export interface EnvironmentDiagnostic {
    id: string;
    label: string;
    status: EnvironmentDiagnosticStatus;
    kind?: EnvironmentToolKind;
    path?: string;
    source?: string;
    version?: string;
    detail?: string;
}

export interface EnvironmentDebuggerTool {
    id: string;
    label: string;
    kind: 'gdb' | 'openocd' | 'jlink' | 'pyocd';
    path?: string;
    source?: string;
    requireAbsolute?: boolean;
    absolutePathDetail?: string;
}

export interface EnvironmentDiagnosticInput {
    uv4?: string;
    compiler?: string;
    python?: string;
    requireAbsolutePython?: boolean;
    pythonAbsolutePathDetail?: string;
    sources?: Partial<Record<'uv4' | 'compiler' | 'python', string>>;
    debuggerTools?: readonly EnvironmentDebuggerTool[];
    flashTools?: readonly EnvironmentDebuggerTool[];
    workspaceRoots?: readonly string[];
}

type ToolKind = EnvironmentDebuggerTool['kind'] | 'uv4' | 'compiler' | 'python';
interface Tool extends Omit<EnvironmentDebuggerTool, 'kind'> { kind: ToolKind; }
type LocatedTool = Pick<EnvironmentDiagnostic, 'path' | 'status' | 'detail'>;

const timeout = 3000;
const maxBuffer = 16384;
const maxPathEntries = 64;
const maxDebuggerTools = 8;
const networkPath = /^[\\/]{2}/;

// -I -S prevents site hooks; explicit directories are read as metadata, never put on sys.path.
const pyOcdMetadataScript = `import json, os, site, sys, sysconfig
from importlib import metadata
request = json.loads(sys.argv[1])
roots = [os.path.normcase(os.path.realpath(p)) for p in request["roots"]]
def safe_location(value):
    if not isinstance(value, str) or not os.path.isabs(value):
        return False
    location = os.path.normcase(os.path.realpath(value))
    if value[:2] in ("//", chr(92) * 2) or location[:2] in ("//", chr(92) * 2):
        return False
    for root in roots:
        try:
            if os.path.commonpath([root, location]) == root:
                return False
        except ValueError:
            continue
    return True
def emit(status, detail, version=None):
    result = {"status": status, "detail": detail}
    if version is not None:
        result["version"] = version
    print(json.dumps(result))
    raise SystemExit(0)
def prefix_sites(prefix, exec_prefix):
    variables = {"base": prefix, "platbase": exec_prefix,
                 "installed_base": prefix, "installed_platbase": exec_prefix}
    paths = sysconfig.get_paths(vars=variables)
    return [paths.get("purelib"), paths.get("platlib")] + site.getsitepackages([prefix, exec_prefix])
executable = os.path.abspath(request["executable"])
binary_directory = os.path.dirname(executable)
venv = None
include_system = True
for directory in dict.fromkeys([binary_directory, os.path.dirname(binary_directory)]):
    configuration = os.path.join(directory, "pyvenv.cfg")
    try:
        if not safe_location(configuration):
            if os.path.isfile(configuration):
                emit("unchecked", "Virtual environment configuration is outside safe metadata locations.")
            continue
        with open(configuration, encoding="utf-8", errors="replace") as stream:
            text = stream.read(65537)
    except FileNotFoundError:
        continue
    if len(text) > 65536:
        emit("unchecked", "Virtual environment configuration exceeded the metadata inspection limit.")
    values = {}
    for line in text.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key.strip().lower()] = value.strip()
    venv = directory
    include_system = values.get("include-system-site-packages", "false").lower() == "true"
    break
candidates = prefix_sites(venv, venv) if venv else []
if include_system:
    user_sites = site.getusersitepackages()
    candidates.extend([user_sites] if isinstance(user_sites, str) else user_sites)
    if not venv and (sys.prefix != sys.base_prefix or sys.exec_prefix != sys.base_exec_prefix):
        candidates.extend(prefix_sites(sys.prefix, sys.exec_prefix))
    candidates.extend(prefix_sites(sys.base_prefix, sys.base_exec_prefix))
safe_sites = []
excluded = False
for candidate in candidates:
    if not candidate:
        continue
    if not safe_location(candidate):
        excluded = True
        continue
    location = os.path.normcase(os.path.realpath(candidate))
    if os.path.isdir(location) and location not in safe_sites:
        safe_sites.append(location)
for directory in safe_sites:
    try:
        distributions = list(metadata.distributions(path=[directory]))
    except (OSError, ValueError, TypeError):
        continue
    for distribution in distributions:
        metadata_path = getattr(distribution, "_path", None)
        if metadata_path is None or not safe_location(str(metadata_path)):
            continue
        try:
            fields = distribution.metadata
        except (OSError, ValueError, TypeError):
            continue
        name = fields.get("Name")
        if isinstance(name, str) and name.lower().replace("_", "-") == "pyocd":
            raw_version = fields.get("Version")
            version = raw_version.strip() if isinstance(raw_version, str) else ""
            if version:
                emit("ready", "Installed pyOCD package metadata found; module import was not tested.", version)
if not safe_sites and excluded:
    emit("unchecked", "No safe Python site directories were available for metadata inspection.")
emit("missing", "No pyOCD package metadata was found in safe Python site directories; module import was not tested.")`;

function cleanText(value: string, limit = 512): string {
    return value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
        .trim().slice(0, limit);
}

function within(root: string, candidate: string): boolean {
    const result = relative(root, candidate);
    return result !== '..' && !result.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(result);
}

async function localRoots(input: readonly string[]): Promise<string[]> {
    const roots = [...new Set([process.cwd(), ...input])].filter(value =>
        isAbsolute(value) && !networkPath.test(value)).slice(0, maxPathEntries);
    const physical = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
    return [...new Set([...roots.map(normalize), ...physical])];
}

function toolNameAllowed(kind: ToolKind, name: string): boolean {
    const binary = name.toLowerCase().replace(/\.exe$/, '');
    switch (kind) {
        case 'uv4': return binary === 'uv4';
        case 'compiler': return /^(?:armclang|armcc|c51|c251|c166|arm-none-eabi-gcc)$/.test(binary);
        case 'python': return /^python(?:\d+(?:\.\d+)*)?$/.test(binary);
        case 'gdb': return /^(?:arm-none-eabi-)?gdb(?:-multiarch)?$/.test(binary);
        case 'openocd': return binary === 'openocd';
        case 'pyocd': return binary === 'pyocd';
        case 'jlink': return /^(?:jlink|jlinkexe|jlinkgdbserver|jlinkgdbservercl|jlinkgdbserverclexe)$/.test(binary);
    }
}

async function inspectPath(path: string, roots: readonly string[]): Promise<LocatedTool> {
    if (roots.some(root => within(root, path))) {
        return { path, status: 'unchecked', detail: 'Workspace-local executables are not run by environment diagnostics.' };
    }
    if (process.platform === 'win32' && /[\\/]Microsoft[\\/]WindowsApps[\\/][^\\/]+$/i.test(path)) {
        return { path, status: 'unchecked', detail: 'A Windows Store application alias was not launched.' };
    }
    try {
        if (!(await stat(path)).isFile()) return { path, status: 'missing', detail: 'The path is not a file.' };
        const physical = await realpath(path);
        if (networkPath.test(physical) || roots.some(root => within(root, physical))) {
            return { path, status: 'unchecked', detail: 'The executable resolves to a workspace or network location.' };
        }
        // A venv's Python symlink must be invoked by its own path, not its base interpreter's path.
        return { path, status: 'ready' };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { path, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error',
            detail: code === 'ENOENT' || code === 'ENOTDIR' ? 'The executable was not found.' : cleanText(String(error)) };
    }
}

function unquotePath(value: string): string {
    const trimmed = value.trim();
    return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
        ? trimmed.slice(1, -1).trim()
        : trimmed;
}

export function isFullyQualifiedLocalPath(path: string): boolean {
    return isAbsolute(path) && !networkPath.test(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
}

async function locate(tool: Tool, roots: readonly string[]): Promise<LocatedTool> {
    const value = tool.path?.trim();
    if (!value) return { status: 'missing', detail: 'No executable path was resolved.' };
    if (tool.requireAbsolute && !isFullyQualifiedLocalPath(value)) {
        return {
            path: cleanText(value, 4096),
            status: 'error',
            detail: tool.absolutePathDetail ?? 'Configure an absolute executable path, or leave this setting empty to search PATH.'
        };
    }
    if (value.length > 4096 || /[\u0000-\u001f"<>|?*$%]/.test(value) || networkPath.test(value)) {
        return { path: cleanText(value, 4096), status: 'unchecked', detail: 'The path is not a literal local executable.' };
    }
    const name = basename(value);
    if (/\.(?:bat|cmd|ps1|py|sh|js|cjs|mjs)$/i.test(name) || !toolNameAllowed(tool.kind, name)) {
        return { path: value, status: 'unchecked', detail: 'This executable type is not run by environment diagnostics.' };
    }
    if (isAbsolute(value)) return inspectPath(normalize(value), roots);
    if (name !== value || /[\\/]/.test(value)) {
        return { path: value, status: 'unchecked', detail: 'Use an absolute executable path or a tool name on PATH.' };
    }
    // Never resolve a PATH entry through the project or the current working directory.
    const entries = (process.env.PATH ?? '').split(delimiter).slice(0, maxPathEntries);
    const suffix = process.platform === 'win32' && !/\.exe$/i.test(value) ? '.exe' : '';
    let firstError: LocatedTool | undefined;
    for (const entry of entries) {
        const directory = unquotePath(entry);
        if (!isAbsolute(directory) || networkPath.test(directory) || roots.some(root => within(root, directory))) continue;
        const candidate = await inspectPath(join(directory, `${value}${suffix}`), roots);
        if (candidate.status === 'ready') return candidate;
        if (candidate.status === 'error' && !firstError) firstError = candidate;
    }
    return firstError ?? { path: value, status: 'missing', detail: 'The executable was not found in the inspected local PATH entries.' };
}

/** Resolve a safe local Python path without launching it. */
export async function resolveEnvironmentPythonPath(candidates: readonly string[],
    workspaceRoots: readonly string[] = []): Promise<string | undefined> {
    const roots = await localRoots(workspaceRoots);
    for (const path of candidates) {
        const result = await locate({ id: 'python', label: 'Python', kind: 'python', path }, roots);
        if (result.status === 'ready' && result.path && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(result.path))) {
            return result.path;
        }
    }
    return undefined;
}

function versionArguments(tool: Tool, path: string): string[] | undefined {
    if (tool.kind === 'python') return ['-I', '-S', '--version'];
    if (tool.kind === 'gdb') return ['--nx', '--nh', '--version'];
    if (tool.kind === 'openocd') return ['--version'];
    if (tool.kind === 'compiler') {
        const name = basename(path).toLowerCase().replace(/\.exe$/, '');
        if (name === 'armcc') return ['--vsn'];
        if (name === 'armclang' || name === 'arm-none-eabi-gcc') return ['--version'];
    }
    // pyOCD console scripts run Python startup hooks; the other tools may open a UI or probe.
    return undefined;
}

interface CheckOutput {
    error: ExecFileException | null;
    stdout: string;
    stderr: string;
}

function runCheck(path: string, args: string[]): Promise<CheckOutput> {
    return new Promise(resolve => {
        execFile(path, args, {
            timeout, maxBuffer, windowsHide: true, shell: false, killSignal: 'SIGKILL', encoding: 'utf8', cwd: tmpdir()
        }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    });
}

function commandFailure(diagnostic: EnvironmentDiagnostic, output: CheckOutput): EnvironmentDiagnostic | undefined {
    if (!output.error) return;
    const { code, killed, message } = output.error;
    const missing = code === 'ENOENT' || code === 'ENOTDIR';
    const timedOut = code === 'ETIMEDOUT' || killed && code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    const detail = timedOut ? 'The tool check timed out.'
        : cleanText(output.stdout || output.stderr || message) || 'The tool check failed.';
    return { ...diagnostic, status: missing ? 'missing' : 'error', detail };
}

async function readVersion(diagnostic: EnvironmentDiagnostic, args: string[]): Promise<EnvironmentDiagnostic> {
    const output = await runCheck(diagnostic.path!, args);
    const failure = commandFailure(diagnostic, output);
    if (failure) return failure;
    const lines = cleanText(output.stdout || output.stderr).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const version = (lines.find(line => /\d+\.\d+/.test(line)) ?? lines[0])?.slice(0, 256);
    return { ...diagnostic, status: 'ready', ...(version ? { version } : { detail: 'The version check completed.' }) };
}

async function readPyOcdMetadata(diagnostic: EnvironmentDiagnostic, roots: readonly string[]): Promise<EnvironmentDiagnostic> {
    const output = await runCheck(diagnostic.path!, [
        '-I', '-S', '-c', pyOcdMetadataScript, JSON.stringify({ roots, executable: diagnostic.path })
    ]);
    const failure = commandFailure(diagnostic, output);
    if (failure) return failure;
    try {
        const data: unknown = JSON.parse(output.stdout);
        if (data && typeof data === 'object') {
            const { status, version, detail } = data as Partial<EnvironmentDiagnostic>;
            if ((status === 'ready' || status === 'missing' || status === 'unchecked') && typeof detail === 'string' &&
                (status !== 'ready' || typeof version === 'string' && !!version.trim())) {
                return { ...diagnostic, status, detail: cleanText(detail),
                    ...(typeof version === 'string' && { version: cleanText(version, 256) }) };
            }
        }
    } catch {
        // A successful process must still return the metadata-only protocol.
    }
    return { ...diagnostic, status: 'error', detail: 'The Python metadata check returned an invalid result.' };
}

async function inspectTool(tool: Tool, roots: readonly string[]): Promise<EnvironmentDiagnostic> {
    const location = await locate(tool, roots);
    const diagnostic: EnvironmentDiagnostic = {
        id: tool.id, label: tool.label, kind: tool.kind,
        source: tool.source ?? (tool.path && !isAbsolute(tool.path) ? 'PATH' : undefined),
        ...location
    };
    if (diagnostic.status !== 'ready' || !diagnostic.path) return diagnostic;
    const args = versionArguments(tool, diagnostic.path);
    if (args) return readVersion(diagnostic, args);
    // Tools that must not be launched are still checked for a real Windows executable image, so a
    // renamed file or a broken install cannot pass as ready.
    const executable = await checkWindowsExecutable(diagnostic);
    return executable ?? { ...diagnostic, detail: 'Executable found; not launched by environment diagnostics.' };
}

async function checkWindowsExecutable(diagnostic: EnvironmentDiagnostic): Promise<EnvironmentDiagnostic | undefined> {
    if (process.platform !== 'win32') return undefined;
    let header: Buffer;
    try {
        const handle = await open(diagnostic.path!, 'r');
        try {
            const size = (await handle.stat()).size;
            header = Buffer.alloc(Math.min(64, size));
            const { bytesRead } = await handle.read(header, 0, header.length, 0);
            if (bytesRead < header.length || header.length < 64) {
                return { ...diagnostic, status: 'error', detail: 'The file is not a complete Windows executable.' };
            }
        } finally {
            await handle.close();
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { ...diagnostic, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error',
            detail: code === 'ENOENT' || code === 'ENOTDIR' ? 'The executable was not found.' : 'The executable could not be read.' };
    }
    if (header.toString('latin1', 0, 2) !== 'MZ') {
        return { ...diagnostic, status: 'error', detail: 'The file is not a Windows executable.' };
    }
    // The DOS header alone is not proof: the PE signature must be where e_lfanew points.
    const peOffset = header.readUInt32LE(0x3c);
    try {
        const handle = await open(diagnostic.path!, 'r');
        try {
            const signature = Buffer.alloc(4);
            const { bytesRead } = await handle.read(signature, 0, 4, peOffset);
            if (bytesRead < 4 || signature.toString('latin1') !== 'PE\u0000\u0000') {
                return { ...diagnostic, status: 'error', detail: 'The file is not a Windows executable.' };
            }
        } finally {
            await handle.close();
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { ...diagnostic, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error',
            detail: code === 'ENOENT' || code === 'ENOTDIR' ? 'The executable was not found.' : 'The executable could not be read.' };
    }
    return undefined;
}

export async function diagnoseEnvironment(input: EnvironmentDiagnosticInput): Promise<EnvironmentDiagnostic[]> {
    const roots = await localRoots(input.workspaceRoots ?? []);
    const python = input.python?.trim() || (process.platform === 'win32' ? 'python' : 'python3');
    const tools: Tool[] = [
        { id: 'uv4', label: 'Keil uVision', kind: 'uv4', path: input.uv4, source: input.sources?.uv4 },
        { id: 'compiler', label: 'Compiler', kind: 'compiler', path: input.compiler, source: input.sources?.compiler },
        { id: 'python', label: 'Python', kind: 'python', path: python, source: input.sources?.python,
            requireAbsolute: input.requireAbsolutePython, absolutePathDetail: input.pythonAbsolutePathDetail },
        ...(input.flashTools ?? []).slice(0, 2),
        ...(input.debuggerTools ?? []).slice(0, maxDebuggerTools)
    ];
    const diagnostics = await Promise.all(tools.map(tool => inspectTool(tool, roots)));
    const interpreter = diagnostics[2];
    const nonAbsolutePython = !!input.requireAbsolutePython && !!input.python?.trim() && !isFullyQualifiedLocalPath(input.python.trim());
    const pyocd: EnvironmentDiagnostic = {
        id: 'pyocd', label: 'pyOCD', status: 'unchecked', kind: 'pyocd', path: interpreter.path, source: interpreter.source,
        detail: nonAbsolutePython
            ? input.pythonAbsolutePathDetail ?? 'Configure an absolute Python executable path, or leave this setting empty to search PATH.'
            : 'pyOCD was not checked because Python is unavailable or not safe to execute.'
    };
    const metadata = interpreter.status === 'ready' && interpreter.path
        ? await readPyOcdMetadata(pyocd, roots) : pyocd;
    diagnostics.splice(3, 0, metadata);
    return diagnostics;
}
