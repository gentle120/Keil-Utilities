import { TextDecoder } from 'util';
import { decode, encode, encodingExists } from 'iconv-lite';
import { SaxesParser } from 'saxes';

export interface XmlNode {
    name: string;
    attributes: Record<string, string>;
    children: XmlNode[];
    comments?: string[];
    text: string;
    start: number;
    content: number;
    close: number;
    end: number;
    selfClosing: boolean;
}

export interface XmlEdit { start: number; end: number; value: string; }

export function decodeKeilXml(bytes: Buffer): { text: string; encode: (text: string) => Buffer } {
    let bom = 0;
    let encoding: string | undefined;
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        bom = 2;
        encoding = 'utf16le';
    } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        bom = 2;
        encoding = 'utf16be';
    } else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        bom = 3;
        encoding = 'utf8';
    } else if (bytes[0] === 0x3c && bytes[1] === 0) {
        encoding = 'utf16le';
    } else if (bytes[0] === 0 && bytes[1] === 0x3c) {
        encoding = 'utf16be';
    }

    const body = bytes.subarray(bom);
    if (!encoding) {
        encoding = /^<\?xml\s+[^?]*\bencoding\s*=\s*['"]([\w-]+)['"]/i.exec(body.subarray(0, 256).toString('ascii'))?.[1];
        if (!encoding || /^utf-?8$/i.test(encoding)) {
            try {
                new TextDecoder('utf-8', { fatal: true }).decode(body);
                encoding = 'utf8';
            } catch {
                // Older µVision projects can contain ANSI Chinese paths even with a UTF-8 declaration.
                encoding = 'gb18030';
            }
        }
    }
    if (!encodingExists(encoding)) {
        throw new Error(`Unsupported Keil XML encoding: ${encoding}.`);
    }
    const codec = encoding;
    const text = decode(body, codec, { stripBOM: false });
    return {
        text,
        encode(updated) {
            const result = encode(updated, codec);
            if (!encode(text, codec).equals(body) || decode(result, codec, { stripBOM: false }) !== updated) {
                throw new Error('The Keil XML encoding cannot round-trip this edit.');
            }
            return Buffer.concat([bytes.subarray(0, bom), result]);
        }
    };
}

export function parseXml(xml: string): XmlNode {
    const parser = new SaxesParser();
    const stack: XmlNode[] = [];
    let root: XmlNode | undefined;
    let start = 0;
    parser.on('doctype', () => { throw new Error('Document types are not supported in Keil XML.'); });
    parser.on('opentagstart', () => { start = xml.lastIndexOf('<', parser.position - 1); });
    parser.on('opentag', tag => {
        const node: XmlNode = {
            name: tag.name, attributes: tag.attributes, children: [], text: '',
            start, content: parser.position, close: parser.position, end: parser.position, selfClosing: tag.isSelfClosing
        };
        if (stack.length) {
            stack[stack.length - 1].children.push(node);
        } else {
            root = node;
        }
        stack.push(node);
    });
    const append = (value: string) => {
        if (stack.length) {
            stack[stack.length - 1].text += value;
        }
    };
    parser.on('text', append);
    parser.on('cdata', append);
    parser.on('comment', comment => {
        const node = stack[stack.length - 1];
        if (node && comment.startsWith(sourceDirectoryPrefix)) (node.comments ??= []).push(comment);
    });
    parser.on('closetag', () => {
        const node = stack.pop()!;
        node.end = parser.position;
        node.close = node.selfClosing ? node.content : xml.lastIndexOf('<', node.end - 1);
    });
    parser.write(xml).close();
    if (!root) {
        throw new Error('Missing Keil XML root element.');
    }
    return root;
}

export function elements(node: XmlNode | undefined, name: string): XmlNode[] {
    return node?.children.filter(entry => entry.name === name) ?? [];
}

export function element(node: XmlNode | undefined, ...names: string[]): XmlNode | undefined {
    return names.reduce((parent, name) => parent?.children.find(entry => entry.name === name), node);
}

export function value(node: XmlNode | undefined, ...names: string[]): string | undefined {
    return element(node, ...names)?.text.trim();
}

export function escapeXml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function xmlTag(name: string, text: string): string {
    return `<${name}>${escapeXml(text)}</${name}>`;
}

const sourceDirectoryPrefix = 'keil-utility-source-directory:';

export function xmlSourceDirectory(path: string): string {
    return `<!--${sourceDirectoryPrefix}${Buffer.from(path, 'utf8').toString('base64')}-->`;
}

export function sourceDirectoryMarker(group: XmlNode): string | undefined {
    if (group.comments?.length !== 1) return;
    const encoded = group.comments[0].slice(sourceDirectoryPrefix.length);
    const path = Buffer.from(encoded, 'base64').toString('utf8');
    if (!path || Buffer.from(path, 'utf8').toString('base64') !== encoded || /[\\<>"|?*\u0000-\u001f]/.test(path)) return;
    if (/^[a-z]:\/[^:]+$/i.test(path) || /^\/\/[^/:]+\/[^/:]+\/[^:]+$/.test(path)) return path;
    if (!path.startsWith('/') && !path.includes(':')) return path;
}

function expand(xml: string, node: XmlNode, inner: string): XmlEdit {
    return {
        start: node.start, end: node.end,
        value: `${xml.slice(node.start, node.end).replace(/\s*\/>$/, '>')}${inner}</${node.name}>`
    };
}

export function setText(xml: string, node: XmlNode, text: string): XmlEdit {
    const escaped = escapeXml(text);
    if (node.selfClosing) {
        return expand(xml, node, escaped);
    }
    if (node.children.length) {
        throw new Error(`Expected a text element for ${node.name}.`);
    }
    return { start: node.content, end: node.close, value: escaped };
}

export function insertXml(xml: string, parent: XmlNode, inner: string, before?: XmlNode): XmlEdit {
    if (parent.selfClosing) {
        return expand(xml, parent, inner);
    }
    const end = before?.start ?? parent.close;
    const lineStart = xml.lastIndexOf('\n', end - 1) + 1;
    const prefix = xml.slice(lineStart, end);
    if (lineStart <= parent.content || /\S/.test(prefix)) {
        return { start: end, end, value: inner };
    }
    const indent = before || !parent.children.length
        ? prefix + (before ? '' : '  ')
        : /^[ \t]*/.exec(xml.slice(xml.lastIndexOf('\n', parent.children[0].start - 1) + 1, parent.children[0].start))![0];
    return { start: lineStart, end: lineStart, value: `${indent}${inner}${xml.includes('\r\n') ? '\r\n' : '\n'}` };
}

export function applyXmlEdits(xml: string, edits: XmlEdit[]): string {
    let limit = xml.length;
    for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
        if (edit.start > edit.end || edit.end > limit) {
            throw new Error('Overlapping Keil XML edits.');
        }
        xml = xml.slice(0, edit.start) + edit.value + xml.slice(edit.end);
        limit = edit.start;
    }
    return xml;
}
