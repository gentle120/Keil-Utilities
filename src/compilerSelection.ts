import type { KeilTarget } from './KeilProjectDocument';
import { elements, insertXml, setText, value, XmlEdit, XmlNode, xmlTag } from './keilXml';

export interface KeilCompilerSelection {
    toolchain: 'AC5' | 'AC6';
    compilerFolder: string;
    version: string;
    versionCode: string;
}

export function compilerVersionKey(version: string): string {
    return version.replace(/[ \t]+/g, ' ').trim().toLowerCase();
}

export function isCompilerFolder(folder: unknown): folder is string {
    return typeof folder === 'string' && !!folder && folder.length <= 255 && folder.trim() === folder &&
        !/[\\/:*?"<>|\u0000-\u001f\u007f]|[. ]$/.test(folder) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(folder);
}

export function nativeArmCompilerVersion(text: string): Omit<KeilCompilerSelection, 'compilerFolder'> | undefined {
    const version = text.trim();
    const match = /^V([56])\.(\d{1,2})(?:\.(\d{1,2}))?(?:[ \t]+update[ \t]+(\d{1,2}))?(?:[ \t]+\(build[ \t]+(\d{1,4})\))?$/i.exec(version);
    if (!match) return;
    const patch = Number(match[3] ?? 0);
    const build = Number(match[5] ?? 0);
    if (match[3] && build > 99) return;
    return {
        toolchain: match[1] === '6' ? 'AC6' : 'AC5',
        version,
        versionCode: String(Number(match[1]) * 1000000 + Number(match[2]) * 10000 + patch * 100 + build)
    };
}

function validateSelection(selection: KeilCompilerSelection) {
    if (!selection || (selection.toolchain !== 'AC5' && selection.toolchain !== 'AC6') ||
        typeof selection.version !== 'string' || !isCompilerFolder(selection.compilerFolder)) {
        throw new Error('Invalid native Keil compiler selection or compiler folder.');
    }
    const version = nativeArmCompilerVersion(selection.version);
    if (!version || version.toolchain !== selection.toolchain || version.versionCode !== selection.versionCode ||
        version.version !== selection.version) {
        throw new Error('The native compiler version does not match its family or version code.');
    }
}

export function isSelectedCompiler(target: Pick<KeilTarget, 'toolchain' | 'compilerFolder' | 'compilerVersion' | 'compilerVersionCode'>,
    selection: KeilCompilerSelection): boolean {
    return target.toolchain === selection.toolchain &&
        target.compilerFolder?.toLowerCase() === selection.compilerFolder.toLowerCase() &&
        (!target.compilerVersionCode || target.compilerVersionCode === selection.versionCode) &&
        (!target.compilerVersion || compilerVersionKey(target.compilerVersion) === compilerVersionKey(selection.version));
}

export function compilerSelectionEdits(xml: string, target: XmlNode, selection: KeilCompilerSelection): XmlEdit[] {
    validateSelection(selection);
    const options = elements(target, 'TargetOption');
    const families = options[0]?.children.filter(node => ['TargetArmAds', 'Target51', 'Target251'].includes(node.name)) ?? [];
    const toolset = value(target, 'ToolsetName');
    const number = value(target, 'ToolsetNumber');
    if (target.name !== 'Target' || options.length !== 1 || families.length !== 1 || families[0].name !== 'TargetArmAds' ||
        (toolset && toolset !== 'ARM-ADS') || (number && Number(number) !== 4)) {
        throw new Error('Compiler selection is supported only for native ARM-ADS targets.');
    }
    const descriptors = elements(target, 'pCCUsed');
    const flags = elements(target, 'uAC6');
    if (descriptors.length > 1 || flags.length > 1) {
        throw new Error('The target has duplicated native compiler selection fields.');
    }
    const descriptor = `${selection.versionCode}::${selection.version}::${selection.compilerFolder}`;
    const flag = selection.toolchain === 'AC6' ? '1' : '0';
    const edits: XmlEdit[] = [];
    const fields: [XmlNode | undefined, string][] = [[descriptors[0], descriptor], [flags[0], flag]];
    for (const [node, next] of fields) {
        if (node && value(node) !== next) edits.push(setText(xml, node, next));
    }
    if (!descriptors.length && !flags.length) {
        edits.push(insertXml(xml, target, xmlTag('pCCUsed', descriptor) + xmlTag('uAC6', flag), options[0]));
    } else {
        if (!descriptors.length) edits.push(insertXml(xml, target, xmlTag('pCCUsed', descriptor), flags[0]));
        if (!flags.length) edits.push(insertXml(xml, target, xmlTag('uAC6', flag), options[0]));
    }
    return edits;
}
