import { randomUUID } from 'crypto';
import { rename } from 'fs/promises';
import { setTimeout as delay } from 'timers/promises';
import { isDeepStrictEqual } from 'util';
import { applyEdits, createScanner, Edit, findNodeAtLocation, getNodeValue, modify, Node, parseTree, ParseError, SyntaxKind } from 'jsonc-parser';
import * as vscode from 'vscode';

export const cppProfile = 'Keil Utilities';
const runnerInclude = '${workspaceFolder}/**';
export const cppWorkspaceFolderVariable = 'keilUtilityWorkspaceFolder';
const generatedFields = new Set([
    'name', 'configurationProvider', 'includePath', 'defines', 'compilerPath', 'compilerArgs', 'forcedInclude',
    'intelliSenseMode', 'cStandard', 'cppStandard', 'browse', 'customConfigurationVariables'
]);

export type CppProfile = Record<string, unknown>;

export function cppPropertiesUri(folder: vscode.Uri) {
    return vscode.Uri.joinPath(folder, '.vscode', 'c_cpp_properties.json');
}

function readProperties(uri: vscode.Uri) {
    return vscode.workspace.fs.readFile(uri).then(Buffer.from, error => {
        if (error.code === 'FileNotFound') return undefined;
        throw error;
    });
}

function isDirty(uri: vscode.Uri) {
    return vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString());
}

async function commitProperties(temporary: vscode.Uri, uri: vscode.Uri, original: Buffer | undefined, isCurrent: () => boolean) {
    const retryDelays = [40, 80, 160, 320, 640];
    for (let attempt = 0; ; attempt++) {
        const latest = await readProperties(uri);
        if (!isCurrent()) return false;
        if (!isDeepStrictEqual(latest, original) || isDirty(uri)) {
            throw new Error(`C/C++ configuration changed: ${uri.fsPath}`);
        }
        if (!original) {
            await vscode.workspace.fs.rename(temporary, uri, { overwrite: false });
            return true;
        }
        try {
            // Keep replacement atomic; VS Code's overwrite path can remove the original first.
            await rename(temporary.fsPath, uri.fsPath);
            return true;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (process.platform !== 'win32' || attempt >= retryDelays.length ||
                (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
            await delay(retryDelays[attempt]);
        }
    }
}

function parseConfigurations(text: string) {
    const errors: ParseError[] = [];
    const root = parseTree(text, errors, { allowTrailingComma: true });
    const array = root && findNodeAtLocation(root, ['configurations']);
    if (errors.length || array?.type !== 'array') return;
    const nodes = array.children ?? [];
    // jsonc-parser builds null-prototype objects; normalize them before comparing generated profiles.
    return { array, nodes, configurations: nodes.map(node => structuredClone(getNodeValue(node)) as CppProfile | null) };
}

export async function readCppProfiles(uri: vscode.Uri) {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const parsed = parseConfigurations(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''));
    if (!parsed || parsed.configurations.some(entry => !entry || typeof entry.name !== 'string')) {
        throw new Error(`Invalid C/C++ configuration file: ${uri.fsPath}`);
    }
    return parsed.configurations as (CppProfile & { name: string })[];
}

// Publisher ids this extension used under earlier names. Their generated profiles are still ours to
// clean up; otherwise a dead provider id lingers and C/C++ falls back to its stale static profile.
const legacyKeilProviders: ReadonlySet<string> = new Set([
    'keil-utility-local.keil-utility',
    'gentle120.keil-utility',
]);

export function isLegacyKeilProvider(value: unknown): boolean {
    return typeof value === 'string' && legacyKeilProviders.has(value);
}

export function cppProfileFolder(entry: CppProfile) {
    const variables = entry.customConfigurationVariables;
    const value = variables && typeof variables === 'object' && !Array.isArray(variables)
        ? (variables as CppProfile)[cppWorkspaceFolderVariable] : undefined;
    return typeof value === 'string' ? value : undefined;
}

export function isKeilProfile(entry: CppProfile | null, provider: string): entry is CppProfile & { name: string } {
    if (!entry || typeof entry.name !== 'string' || !/^Keil Utilit(?:y|ies)(?: \(\d+\))?$/.test(entry.name)) return false;
    if (entry.configurationProvider !== undefined && entry.configurationProvider !== provider
        && !isLegacyKeilProvider(entry.configurationProvider)) return false;
    const variables = entry.customConfigurationVariables;
    if (variables !== undefined && (cppProfileFolder(entry) === undefined || Object.keys(variables ?? {}).length !== 1)) {
        return false;
    }
    // The plural name was introduced after workspace markers. A matching name and
    // ordinary C/C++ fields alone cannot identify a profile we generated.
    if (entry.name.startsWith(cppProfile) && !entry.configurationProvider && !cppProfileFolder(entry)) return false;
    const { includePath, defines, compilerPath, cStandard, cppStandard, browse } = entry;
    const options = browse as Record<string, unknown> | undefined;
    // Only profiles carrying our workspace marker can have project-specific standards.
    const knownStandards = (cStandard === 'c89' || cStandard === 'c11') && cppStandard === 'c++17' ||
        !!cppProfileFolder(entry) && typeof cStandard === 'string' && /^(?:c|gnu)(?:89|99|11)$/.test(cStandard) &&
        typeof cppStandard === 'string' && /^(?:c|gnu)\+\+(?:98|03|11|14|17)$/.test(cppStandard);
    // A user can select this provider on any profile, even one with the same name.
    return Object.keys(entry).every(key => generatedFields.has(key)) && Array.isArray(includePath) &&
        Array.isArray(defines) && typeof compilerPath === 'string' && knownStandards && !!options && Array.isArray(options.path) &&
        options.limitSymbolsToIncludedHeaders === true && Object.keys(options).length === 2;
}

function runnerFields(entry?: CppProfile | null) {
    if (!entry) return;
    const { name, intelliSenseMode, compilerPath, includePath, cStandard, cppStandard } = entry;
    if (typeof name !== 'string' || !/^windows(-cygwin)?-gcc-(x86|x64|arm64)$/.test(name) ||
        intelliSenseMode !== name.replace(/^windows-cygwin/, 'linux') ||
        typeof compilerPath !== 'string' || !compilerPath.toLowerCase().includes('gcc') ||
        !Array.isArray(includePath) || includePath[0] !== runnerInclude || !includePath.every(path => typeof path === 'string') ||
        typeof cStandard !== 'string' || !cStandard || typeof cppStandard !== 'string' || !cppStandard) {
        return;
    }
    return { name, intelliSenseMode, compilerPath, includePath, cStandard, cppStandard };
}

function renamedRunnerFields(entry: CppProfile | null, provider: string, originals: readonly CppProfile[]) {
    if (entry?.configurationProvider !== provider) return;
    // C/C++ Runner rewrites these six fields on the first profile and leaves the rest intact.
    const fields = runnerFields(entry);
    if (fields && originals.some(original => isDeepStrictEqual(entry, { ...original, ...fields, configurationProvider: provider }))) {
        return fields;
    }
}

export async function hasRenamedCppProfile(uri: vscode.Uri, provider: string, originals: readonly CppProfile[]) {
    if (isDirty(uri)) return false;
    const bytes = await readProperties(uri);
    const parsed = bytes && parseConfigurations(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    return !!parsed && parsed.configurations.some(entry => renamedRunnerFields(entry, provider, originals));
}

function removeEntries(text: string, nodes: Node[], removed: Set<number>) {
    if (!removed.size) return text;
    const scanner = createScanner(text, true);
    const after = (node: Node) => {
        scanner.setPosition(node.offset + node.length);
        return scanner.scan();
    };
    const trailingComma = after(nodes[nodes.length - 1]) === SyntaxKind.CommaToken;
    let remaining = nodes.length - removed.size;
    const edits: Edit[] = [];
    nodes.forEach((node, index) => {
        const drop = removed.has(index);
        if (drop) edits.push({ offset: node.offset, length: node.length, content: '' });
        else remaining--;
        // Remove only separators and owned values; comments between entries stay in the file.
        if ((drop || (!remaining && !trailingComma)) && after(node) === SyntaxKind.CommaToken) {
            edits.push({ offset: scanner.getTokenOffset(), length: scanner.getTokenLength(), content: '' });
        }
    });
    return applyEdits(text, edits);
}

function insertEntry(text: string, entry: string | CppProfile, first = false) {
    const { array, nodes } = parseConfigurations(text)!;
    const lineStart = (offset: number) => text.lastIndexOf('\n', offset - 1) + 1;
    const linePrefix = (offset: number) => text.slice(lineStart(offset), offset);
    const arrayIndent = /^[ \t]*/.exec(linePrefix(array.offset))![0];
    const node = first ? nodes[0] : nodes.at(-1);
    const nodeIndent = node && linePrefix(node.offset);
    const indent = nodeIndent && /^[ \t]*$/.test(nodeIndent) ? nodeIndent : `${arrayIndent}    `;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const value = typeof entry === 'string' ? entry : JSON.stringify(entry, null, 4).replace(/\n/g, eol + indent);
    if (first && node) {
        const offset = array.offset + 1;
        const newline = /^[ \t]*\r?\n/.test(text.slice(offset)) ? '' : eol + indent;
        return applyEdits(text, [{ offset, length: 0, content: `${eol}${indent}${value},${newline}` }]);
    }
    const end = array.offset + array.length - 1;
    const atLineStart = /^[ \t]*$/.test(linePrefix(end));
    const offset = atLineStart ? lineStart(end) : end;
    const edits: Edit[] = [];
    const lastEnd = node && node.offset + node.length;
    let content = `${atLineStart ? '' : eol}${indent}${value}${eol}${atLineStart ? '' : arrayIndent}`;
    if (lastEnd !== undefined) {
        const scanner = createScanner(text, true);
        scanner.setPosition(lastEnd);
        if (scanner.scan() === SyntaxKind.CommaToken) {
            const commaAt = content.lastIndexOf(eol);
            content = `${content.slice(0, commaAt)},${content.slice(commaAt)}`;
        } else if (lastEnd === offset) {
            content = ',' + content;
        } else {
            edits.push({ offset: lastEnd, length: 0, content: ',' });
        }
    }
    return applyEdits(text, [...edits, { offset, length: 0, content }]);
}

function promoteManagedConfiguration(text: string, provider: string) {
    const parsed = parseConfigurations(text);
    if (!parsed) return text;
    const index = parsed.configurations.findIndex(entry => isKeilProfile(entry, provider));
    if (index <= 0) return text;
    const node = parsed.nodes[index];
    const raw = text.slice(node.offset, node.offset + node.length);
    return insertEntry(removeEntries(text, parsed.nodes, new Set([index])), raw, true);
}

function updateEntry(text: string, index: number, entry: CppProfile, options: { formattingOptions: { tabSize: number; insertSpaces: boolean; eol: string } }) {
    let updated = text;
    let current = parseConfigurations(updated)?.configurations[index];
    if (!current) return updated;
    for (const key of Object.keys(current)) {
        if (Object.prototype.hasOwnProperty.call(entry, key)) continue;
        updated = applyEdits(updated, modify(updated, ['configurations', index, key], undefined, options));
    }
    for (const [key, value] of Object.entries(entry)) {
        current = parseConfigurations(updated)?.configurations[index];
        if (current && isDeepStrictEqual(current[key], value)) continue;
        updated = applyEdits(updated, modify(updated, ['configurations', index, key], value, options));
    }
    return updated;
}

export async function writeCppProperties(folder: vscode.Uri, provider: string, profile?: CppProfile,
    originals: readonly CppProfile[] = [], {
        onlyIfMissing = false, isCurrent = () => true, embedProvider = true, promoteManagedToFirst = false
    }: { onlyIfMissing?: boolean; isCurrent?: () => boolean; embedProvider?: boolean; promoteManagedToFirst?: boolean } = {}): Promise<string | undefined> {
    const directory = vscode.Uri.joinPath(folder, '.vscode');
    const uri = cppPropertiesUri(folder);
    const bytes = await readProperties(uri);
    if (!isCurrent() || (onlyIfMissing && bytes)) return;
    if (!bytes && !profile) return;
    const original = bytes?.toString('utf8') ?? '{\n    "configurations": [],\n    "version": 4\n}\n';
    const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
    const originalText = bom ? original.slice(1) : original;
    let text = originalText;
    let parsed = parseConfigurations(text);
    if (!parsed) throw new Error(`Invalid C/C++ configuration file: ${uri.fsPath}`);
    const { nodes, configurations } = parsed;
    const managed = configurations.flatMap((entry, index) => isKeilProfile(entry, provider) ? [index] : []);
    const index = managed[0] ?? -1;
    const known = [profile, ...originals, ...managed.map(index => configurations[index])]
        .filter((entry): entry is CppProfile => !!entry);
    const removed = new Set(managed.slice(1));
    let alias: ReturnType<typeof runnerFields>;
    configurations.forEach((entry, index) => {
        const fields = renamedRunnerFields(entry, provider, known);
        if (fields) {
            removed.add(index);
            alias ??= fields;
        }
    });
    if (!profile && index < 0 && !removed.size) return;

    const external = nodes.flatMap((_, position) => position !== index && !removed.has(position) ? [position] : []);
    const firstName = configurations[external[0]]?.name;
    // Runner tests slot zero's name for 'windows', even if another extension owns it.
    const needsGuard = alias && !(typeof firstName === 'string' && firstName.includes('windows'));
    const promote = needsGuard && external.find(position =>
        configurations[position]?.configurationProvider === undefined && runnerFields(configurations[position]));
    const guard = needsGuard && promote === undefined ? { ...alias, compilerArgs: [''] } : undefined;
    if (typeof promote === 'number') removed.add(promote);

    const options = { formattingOptions: { tabSize: 4, insertSpaces: true, eol: text.includes('\r\n') ? '\r\n' : '\n' } };
    let name: string | undefined;
    let entry: CppProfile | undefined;
    if (profile) {
        const existing = configurations[index];
        const names = new Set(configurations.flatMap((config, position) =>
            position === index || removed.has(position) ? [] : [config?.name]));
        if (isKeilProfile(existing, provider) && existing.name.startsWith(cppProfile) && !names.has(existing.name)) {
            name = existing.name;
        } else {
            name = cppProfile;
            for (let suffix = 2; names.has(name); suffix++) name = `${cppProfile} (${suffix})`;
        }
        entry = { name, ...(embedProvider ? { configurationProvider: provider } : {}), ...profile };
        if (!embedProvider && entry.customConfigurationVariables === undefined) {
            entry.customConfigurationVariables = { [cppWorkspaceFolderVariable]: folder.toString() };
        }
    }
    const keep = !!entry && index >= 0 &&
        (promoteManagedToFirst || !external.some(position => position > index && !removed.has(position)));
    const unchanged = !!entry && isDeepStrictEqual(configurations[index], entry);
    if (entry && index >= 0 && !unchanged) {
        text = updateEntry(text, index, entry, options);
        parsed = parseConfigurations(text);
        if (!parsed) throw new Error(`Could not update C/C++ configuration file: ${uri.fsPath}`);
    }
    const rawEntry = (position: number) => text.slice(parsed!.nodes[position].offset,
        parsed!.nodes[position].offset + parsed!.nodes[position].length);
    if (index >= 0 && !keep) removed.add(index);
    let updated = removeEntries(text, parsed.nodes, removed);
    if (typeof promote === 'number') updated = insertEntry(updated, rawEntry(promote), true);
    else if (guard) updated = insertEntry(updated, guard, true);
    if (entry && !keep) updated = insertEntry(updated, index >= 0 ? rawEntry(index) : entry);
    else if (!entry && !external.length && !guard) {
        updated = insertEntry(updated, { name: process.platform === 'win32' ? 'Win32' : process.platform === 'darwin' ? 'Mac' : 'Linux' });
    }
    if (entry && promoteManagedToFirst && !guard) updated = promoteManagedConfiguration(updated, provider);
    if (updated === originalText) return name;
    if (!parseConfigurations(updated)) throw new Error(`Could not update C/C++ configuration file: ${uri.fsPath}`);
    const temporary = vscode.Uri.joinPath(directory, `.keil-utility-${randomUUID()}.tmp`);
    if (isDirty(uri)) throw new Error(`Unsaved C/C++ configuration: ${uri.fsPath}`);
    await vscode.workspace.fs.createDirectory(directory);
    try {
        await vscode.workspace.fs.writeFile(temporary, Buffer.from(bom + updated));
        return await commitProperties(temporary, uri, bytes, isCurrent) ? name : undefined;
    } finally {
        await vscode.workspace.fs.delete(temporary).then(undefined, () => undefined);
    }
}
