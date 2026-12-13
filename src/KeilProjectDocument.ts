import { basename, dirname, extname, resolve, sep } from 'path';
import { element, elements, parseXml, sourceDirectoryMarker, value, XmlNode } from './keilXml';
import { NativeTargetOptions, readNativeTargetOptions } from './nativeTargetOptions';
import { isCompilerFolder } from './compilerSelection';

export type KeilProduct = 'ARM' | 'C51' | 'C251';

export interface KeilControls {
    includePath: string;
    define: string;
    undefine: string;
    misc?: string;
    native?: Readonly<Record<string, string>>;
}

export interface KeilOutput { directory: string; name: string; hex: boolean; }

export interface KeilSourceFile {
    name: string;
    path: string;
    excluded?: true;
    controls?: KeilControls;
    assemblerControls?: KeilControls;
}

export interface KeilRteFile extends KeilSourceFile {
    component: string;
}

export interface KeilSourceGroup {
    name: string;
    files: KeilSourceFile[];
    directory?: string;
    excluded?: true;
    controls?: KeilControls;
    assemblerControls?: KeilControls;
}

export interface KeilTarget {
    name: string;
    product: KeilProduct;
    groups: KeilSourceGroup[];
    device?: string;
    vendor?: string;
    registerFilePath?: string;
    cpu?: string;
    armCpu?: string;
    executable?: string;
    executableDisabled?: true;
    externalFlash?: boolean;
    legacyFlashDriver?: string;
    compilerFolder?: string;
    compilerVersion?: string;
    compilerVersionCode?: string;
    projectIncludePath?: string;
    controls?: KeilControls;
    assemblerControls?: KeilControls;
    nativeArmOptions?: Readonly<Record<string, string>>;
    output?: KeilOutput;
    listing?: string;
    native: NativeTargetOptions;
    toolchain: 'AC5' | 'AC6' | 'C51' | 'C251';
    rte?: KeilRteFile[];
}

export interface KeilProjectDocument {
    name: string;
    path: string;
    targets: KeilTarget[];
}

export const armTargetCompilerKeys = ['BigEnd', 'RvdsVP', 'RvdsMve', 'RvdsCdeCp', 'nBranchProt', 'useUlib',
    'uLtcg', 'nSecure', 'mOS', 'OptFeed'] as const;

export const keilCompilerElements = [
    { product: 'ARM', target: 'TargetArmAds', group: 'GroupArmAds', file: 'FileArmAds', compiler: 'Cads', assembler: 'Aads' },
    { product: 'C51', target: 'Target51', group: 'Group51', file: 'File51', compiler: 'C51', assembler: 'Ax51' },
    { product: 'C251', target: 'Target251', group: 'Group251', file: 'File251', compiler: 'C251', assembler: 'Ax51' }
] as const;

function controls(options?: XmlNode): KeilControls | undefined {
    const native = options?.name === 'Cads' ? Object.fromEntries(options.children
        .filter(node => node.name !== 'VariousControls')
        .map(node => [node.name, node.children.length ? '[complex native option]' : node.text.trim()])) : undefined;
    return options ? {
        includePath: value(options, 'VariousControls', 'IncludePath') ?? '',
        define: value(options, 'VariousControls', 'Define') ?? '',
        undefine: value(options, 'VariousControls', 'Undefine') ?? '',
        misc: value(options, 'VariousControls', 'MiscControls') ?? '',
        ...(native && Object.keys(native).length && { native })
    } : undefined;
}

export function resolveKeilPath(root: string, value: string): string {
    return resolve(root, value.replace(/[\\/]/g, sep));
}

export function keilOutputName(output: KeilOutput): string {
    // uVision drops the filename when a non-empty output directory lacks a final separator.
    return !output.directory || /[\\/]$/.test(output.directory) ? output.name : '';
}

export function keilPathKey(file: string): string {
    const absolute = resolve(file);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/** Multiple groups can refer to the same file; use the entry Keil builds. */
export function targetSourceEntry(target: KeilTarget, path: string) {
    const key = keilPathKey(path);
    type Entry = { group: KeilSourceGroup; file: KeilSourceFile; groupIndex: number; fileIndex: number };
    let excluded: Entry | undefined;
    for (const [groupIndex, group] of target.groups.entries()) {
        for (const [fileIndex, file] of group.files.entries()) {
            if (keilPathKey(file.path) !== key) continue;
            const entry = { group, file, groupIndex, fileIndex };
            if (!file.excluded) return entry;
            excluded ??= entry;
        }
    }
    return excluded;
}

function sourceGroups(target: XmlNode, root: string, tags: typeof keilCompilerElements[number]): KeilSourceGroup[] {
    const scopedControls = (options: XmlNode | undefined, scope: 'group' | 'file', compiler: string) => controls(
        element(options, tags[scope], compiler) ?? (tags.product === 'C251'
            ? element(options, scope === 'group' ? 'Group51' : 'File51', compiler) : undefined)
    );
    return elements(element(target, 'Groups'), 'Group').map(group => {
        const name = value(group, 'GroupName');
        if (!name) {
            throw new Error('Unnamed Keil source group.');
        }
        const options = element(group, 'GroupOption');
        const excluded = value(options, 'CommonProperty', 'IncludeInBuild') === '0';
        const configuration = scopedControls(options, 'group', tags.compiler);
        const assembler = scopedControls(options, 'group', tags.assembler);
        const files = elements(group, 'Files').flatMap(block => elements(block, 'File')).flatMap(file => {
            const rawPath = value(file, 'FilePath');
            if (!rawPath) {
                return [];
            }
            const path = resolveKeilPath(root, rawPath);
            const options = element(file, 'FileOption');
            const configuration = scopedControls(options, 'file', tags.compiler);
            const assembler = scopedControls(options, 'file', tags.assembler);
            const source: KeilSourceFile = { name: value(file, 'FileName') || basename(path), path };
            const inclusion = value(options, 'CommonProperty', 'IncludeInBuild');
            if (inclusion === '0' || (excluded && inclusion !== '1')) {
                source.excluded = true;
            }
            if (configuration) {
                source.controls = configuration;
            }
            if (assembler) source.assemblerControls = assembler;
            return [source];
        });
        const directory = sourceDirectoryMarker(group);
        return { name, files, ...(directory && { directory: resolveKeilPath(root, directory) }),
            ...(excluded && { excluded: true }), ...(configuration && { controls: configuration }),
            ...(assembler && { assemblerControls: assembler }) };
    });
}

function rteFiles(document: XmlNode, target: string, root: string): KeilRteFile[] {
    const enabled = (entry: XmlNode) => {
        const names = elements(element(entry, 'targetInfos'), 'targetInfo').map(node => node.attributes.name);
        return !names.length || names.includes(target);
    };
    const seen = new Set<string>();
    return elements(element(document, 'RTE'), 'files').flatMap(block => elements(block, 'file')).flatMap(file => {
        const component = element(file, 'component')?.attributes.Cclass ?? 'RTE';
        return enabled(file) ? elements(file, 'instance').filter(enabled).flatMap(instance => {
            const raw = value(instance);
            if (!raw) {
                return [];
            }
            const path = resolveKeilPath(root, raw);
            const key = keilPathKey(path);
            if (seen.has(key)) {
                return [];
            }
            seen.add(key);
            return [{ name: basename(path), path, component }];
        }) : [];
    });
}

export async function parseKeilProject(filePath: string, text: string): Promise<KeilProjectDocument> {
    if (!/\.uvprojx?$/i.test(filePath)) {
        throw new Error('Unsupported Keil project file extension.');
    }

    const document = parseXml(text);
    const targets = elements(element(document, 'Targets'), 'Target');
    if (document.name !== 'Project' || !targets.length) {
        throw new Error('No Keil project targets found.');
    }
    const root = dirname(filePath);
    const names = new Set<string>();
    return {
        name: basename(filePath, extname(filePath)),
        path: filePath,
        targets: targets.map(target => {
            const name = value(target, 'TargetName');
            const options = element(target, 'TargetOption');
            const tags = keilCompilerElements.filter(tags => element(options, tags.target));
            if (!name || names.has(name) || tags.length !== 1) {
                throw new Error('Unsupported, unnamed or duplicated Keil target.');
            }
            names.add(name);
            const [type] = tags;
            const { product } = type;
            const common = element(options, 'TargetCommonOption');
            const output = common ? {
                directory: value(common, 'OutputDirectory') ?? '',
                name: value(common, 'OutputName') ?? '',
                hex: value(common, 'CreateHexFile') === '1'
            } : undefined;
            const compilerDescriptor = value(target, 'pCCUsed')?.split('::');
            const [compilerVersionCode, compilerVersion, compilerFolder] = compilerDescriptor ?? [];
            const selectedCompiler = product === 'ARM' && compilerDescriptor?.length === 3 && isCompilerFolder(compilerFolder);
            const outputName = output ? keilOutputName(output) : '';
            const executableDisabled = value(common, 'CreateExecutable') === '0' || value(common, 'CreateLib') === '1';
            const externalFlash = value(options, 'Utilities', 'Flash1', 'UseExternalTool') === '1';
            const legacyFlashDriver = product !== 'ARM' && !externalFlash
                && value(options, 'Utilities', 'Flash1', 'UseTargetDll') === '1'
                ? value(options, 'Utilities', 'Flash2')?.trim() : undefined;
            const executable = product === 'ARM' && output?.name && !executableDisabled
                ? resolveKeilPath(resolveKeilPath(root, output.directory),
                    extname(outputName) ? outputName : `${outputName}.axf`)
                : undefined;
            const listing = value(common, 'ListingPath');
            const projectIncludePath = value(common, 'IncludePath');
            const vendor = value(common, 'Vendor');
            const registerFilePath = product === 'ARM' ? undefined : value(common, 'RegisterFilePath');
            const armCpu = value(options, 'TargetArmAds', 'ArmAdsMisc', 'AdsCpuType');
            const armOptions = element(options, 'TargetArmAds', 'ArmAdsMisc');
            const nativeArmOptions = armOptions && Object.fromEntries(armOptions.children
                .map(node => [node.name, node.children.length ? '[complex native option]' : node.text.trim()]));
            const rte = product === 'ARM' ? rteFiles(document, name, root) : [];
            return {
                name, product, groups: sourceGroups(target, root, type), executable, output,
                ...(executableDisabled && { executableDisabled: true }),
                ...(externalFlash && { externalFlash }),
                ...(legacyFlashDriver && { legacyFlashDriver }),
                device: value(common, 'Device') || undefined,
                ...(vendor && { vendor }),
                ...(registerFilePath && { registerFilePath }),
                cpu: value(common, 'Cpu') || armCpu || undefined,
                ...(armCpu && { armCpu }),
                ...(selectedCompiler && { compilerFolder }),
                ...(selectedCompiler && compilerVersion && { compilerVersion }),
                ...(selectedCompiler && /^\d{7}$/.test(compilerVersionCode) && { compilerVersionCode }),
                listing: listing ? resolveKeilPath(root, listing) : undefined,
                ...(projectIncludePath && { projectIncludePath }),
                ...(nativeArmOptions && { nativeArmOptions }),
                native: readNativeTargetOptions(options, { ...type, ac6: value(target, 'uAC6') === '1' }),
                toolchain: product === 'ARM' ? value(target, 'uAC6') === '1' ? 'AC6' : 'AC5' : product,
                controls: controls(element(options, type.target, type.compiler)),
                assemblerControls: controls(element(options, type.target, type.assembler)),
                ...(rte.length && { rte })
            };
        })
    };
}
