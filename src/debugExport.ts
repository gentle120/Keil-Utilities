import { randomUUID } from 'crypto';
import { rename } from 'fs/promises';
import { setTimeout as delay } from 'timers/promises';
import { isDeepStrictEqual } from 'util';
import { applyEdits, createScanner, Edit, findNodeAtLocation, getNodeValue, modify, parseTree, ParseError, SyntaxKind } from 'jsonc-parser';
import * as vscode from 'vscode';
import { keilPathKey } from './KeilProjectDocument';

type ExportProblem = 'invalid' | 'dirty' | 'changed' | 'duplicate';

export class DebugExportError extends Error {
    constructor(readonly problem: ExportProblem, readonly value = '') {
        super(`Debug export ${problem}${value ? `: ${value}` : ''}`);
    }
}

export interface DebugExportDocument {
    directory: vscode.Uri;
    uri: vscode.Uri;
    bytes: Buffer | undefined;
    names: readonly string[];
    configurations: readonly { name: string }[];
}

function isDirty(uri: vscode.Uri) {
    return vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file' &&
        keilPathKey(document.uri.fsPath) === keilPathKey(uri.fsPath));
}

async function readLaunch(uri: vscode.Uri): Promise<Buffer | undefined> {
    try {
        return Buffer.from(await vscode.workspace.fs.readFile(uri));
    } catch (error) {
        if ((error as { code?: string }).code === 'FileNotFound') return undefined;
        throw error;
    }
}

function launchText(bytes: Buffer | undefined) {
    const original = bytes?.toString('utf8') ?? '';
    const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
    return { bom, text: bom ? original.slice(1) : original };
}

function parseLaunch(text: string, uri: vscode.Uri) {
    const errors: ParseError[] = [];
    const root = parseTree(text, errors, { allowEmptyContent: true, allowTrailingComma: true });
    const array = root && findNodeAtLocation(root, ['configurations']);
    const properties = root?.children?.filter(property => property.children?.[0].value === 'configurations') ?? [];
    if (errors.length || (root && root.type !== 'object') || (array && array.type !== 'array') || properties.length > 1) {
        throw new DebugExportError('invalid', uri.fsPath);
    }
    const nodes = array?.children ?? [];
    const configurations = nodes.flatMap(node => {
        const entry: unknown = getNodeValue(node);
        return entry && typeof entry === 'object' && 'name' in entry && typeof entry.name === 'string'
            ? [entry as { name: string }] : [];
    });
    return { empty: !root, array, nodes, configurations, names: configurations.map(entry => entry.name) };
}

export async function readDebugExport(folder: vscode.Uri): Promise<DebugExportDocument> {
    const directory = vscode.Uri.joinPath(folder, '.vscode');
    const uri = vscode.Uri.joinPath(directory, 'launch.json');
    if (isDirty(uri)) throw new DebugExportError('dirty');
    const bytes = await readLaunch(uri);
    if (isDirty(uri)) throw new DebugExportError('dirty');
    const { names, configurations } = parseLaunch(launchText(bytes).text, uri);
    return { directory, uri, bytes, names, configurations };
}

function appendConfiguration(text: string, configuration: vscode.DebugConfiguration, uri: vscode.Uri) {
    const { empty, array, nodes } = parseLaunch(text, uri);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    if (empty) {
        const initial = JSON.stringify({ version: '0.2.0', configurations: [configuration] }, null, 4).replace(/\n/g, eol);
        // A final line comment with no newline must not swallow the new root.
        const separator = text && !/[\r\n]$/.test(text) ? eol : '';
        return `${text}${separator}${initial}${eol}`;
    }
    if (!array) {
        return applyEdits(text, modify(text, ['configurations'], [configuration], {
            formattingOptions: { tabSize: 4, insertSpaces: true, eol }
        }));
    }
    const lineStart = (offset: number) => text.lastIndexOf('\n', offset - 1) + 1;
    const linePrefix = (offset: number) => text.slice(lineStart(offset), offset);
    const arrayIndent = /^[ \t]*/.exec(linePrefix(array.offset))![0];
    const last = nodes.at(-1);
    const nodeIndent = last && linePrefix(last.offset);
    const indent = nodeIndent && /^[ \t]*$/.test(nodeIndent) ? nodeIndent : `${arrayIndent}    `;
    const value = JSON.stringify(configuration, null, 4).replace(/\n/g, eol + indent);
    const end = array.offset + array.length - 1;
    const atLineStart = /^[ \t]*$/.test(linePrefix(end));
    const offset = atLineStart ? lineStart(end) : end;
    let content = `${atLineStart ? '' : eol}${indent}${value}${eol}${atLineStart ? '' : arrayIndent}`;
    const edits: Edit[] = [];
    if (last) {
        const lastEnd = last.offset + last.length;
        const scanner = createScanner(text, true);
        scanner.setPosition(lastEnd);
        // Preserve comments and existing entry text; only add the required separators.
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

async function assertUnchanged(document: DebugExportDocument) {
    if (isDirty(document.uri)) throw new DebugExportError('dirty');
    const latest = await readLaunch(document.uri);
    if (isDirty(document.uri)) throw new DebugExportError('dirty');
    if (!isDeepStrictEqual(latest, document.bytes)) throw new DebugExportError('changed');
}

export async function writeDebugExport(document: DebugExportDocument, configuration: vscode.DebugConfiguration,
    beforeWrite: () => Promise<void>, beforeCommit?: () => void): Promise<void> {
    const { bom, text } = launchText(document.bytes);
    if (parseLaunch(text, document.uri).names.includes(configuration.name)) {
        throw new DebugExportError('duplicate', configuration.name);
    }
    const updated = appendConfiguration(text, configuration, document.uri);
    parseLaunch(updated, document.uri);
    const check = async () => {
        await beforeWrite();
        await assertUnchanged(document);
    };
    await check();
    const temporary = vscode.Uri.joinPath(document.directory, `.keil-utility-debug-${randomUUID()}.tmp`);
    let staged = false;
    try {
        await vscode.workspace.fs.createDirectory(document.directory);
        await check();
        staged = true;
        await vscode.workspace.fs.writeFile(temporary, Buffer.from(bom + updated));
        const retryDelays = [40, 80, 160, 320, 640];
        for (let attempt = 0; ; attempt++) {
            await check();
            beforeCommit?.();
            if (!document.bytes) {
                try {
                    await vscode.workspace.fs.rename(temporary, document.uri, { overwrite: false });
                } catch (error) {
                    const code = (error as { code?: string }).code;
                    if (code === 'FileExists' || code === 'EEXIST') throw new DebugExportError('changed');
                    throw error;
                }
                return;
            }
            try {
                // Use the same atomic replacement as C/C++ exports; VS Code may delete first.
                await rename(temporary.fsPath, document.uri.fsPath);
                return;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (process.platform !== 'win32' || attempt >= retryDelays.length ||
                    (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
                await delay(retryDelays[attempt]);
            }
        }
    } finally {
        if (staged) await vscode.workspace.fs.delete(temporary).then(undefined, () => undefined);
    }
}
