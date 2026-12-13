import type { KeilProduct } from './KeilProjectDocument';
import { element, elements, value, XmlNode } from './keilXml';
import { ac6C, ac6Cpp, ac6Optimization, armOptimization } from './compilerOptions';
import type { TextKey } from './strings';

type Architecture = { product: KeilProduct; target: string; assembler: string; ac6?: boolean };
export type NativeValue = string | boolean;
type FieldKind = 'paths' | 'directory' | 'file' | 'text' | 'address' | 'boolean' | 'choice';
export interface NativeField {
    id: string;
    label: TextKey;
    kind: FieldKind;
    value: NativeValue;
    choices?: { value: string; label: string }[];
}
type MemorySection = 'internalRom' | 'internalRam' | 'externalRom' | 'externalRam' | 'internalMemory' | 'externalMemory';
interface MemoryGroup<T> {
    name?: string;
    section?: MemorySection;
    fields: T[];
}
export interface NativeTargetOptions {
    compiler: NativeField[];
    paths: NativeField[];
    memory: MemoryGroup<NativeField>[];
    commands: NativeField[];
}

interface Binding {
    field: NativeField;
    node: XmlNode;
    tag: string;
    enableAlso?: readonly string[];
    inherited?: boolean;
}

interface ArmCpuBank { name: string; start: number; size: number; }

export function armCpuMemory(cpu = ''): ArmCpuBank[] {
    const banks: ArmCpuBank[] = [];
    // Keil records on-chip banks as either (start,size) or (start-end), with an inclusive end.
    const pattern = /\b(IROM|IRAM)(\d*)\s*\(\s*(0x[0-9a-f]+)\s*([,-])\s*(0x[0-9a-f]+)\s*\)/gi;
    for (const [, kind, bank, first, separator, second] of cpu.matchAll(pattern)) {
        const start = Number(first);
        const size = separator === '-' ? Number(second) - start + 1 : Number(second);
        if (size > 0 && start + size <= 0x100000000) {
            banks.push({ name: `${kind.toUpperCase()}${bank || '1'}`, start, size });
        }
    }
    return banks;
}

const armRom = ['ROM1', 'ROM2', 'ROM3', 'IROM1', 'IROM2'];
const armRam = ['RAM1', 'RAM2', 'RAM3', 'IRAM1', 'IRAM2'];
const armEnabled = ['Ro1Chk', 'Ro2Chk', 'Ro3Chk', 'Ir1Chk', 'Ir2Chk', 'Ra1Chk', 'Ra2Chk', 'Ra3Chk', 'Im1Chk', 'Im2Chk'];
const choices = (labels: string[]) => labels.map((label, i) => ({ value: String(i), label }));
const c51Models = ['SMALL', 'COMPACT', 'LARGE'];
const c251Models = ['TINY', 'XTINY', 'SMALL', 'XSMALL', 'LARGE'];
const c251RomModels = ['SMALL', 'MEDIUM', 'COMPACT', 'LARGE', 'HUGE'];
const legacyRegions = new Map([
    ['IRO', 'IROM'], ['IRA', 'IRAM'], ['XRA', 'XRAM'], ['XRA512', 'XRAM2'], ['XRA513', 'XRAM3'],
    ['IROM512', 'IROM2'], ['IROM513', 'IROM3'], ['IROM', 'IROM'], ['IRAM', 'IRAM'], ['XRAM', 'XRAM']
]);

function bind(node: XmlNode | undefined, tag: string, id: string, label: TextKey, kind: FieldKind,
    choices?: NativeField['choices']): Binding[] {
    if (!node) return [];
    const raw = value(node, tag);
    const initial = kind === 'boolean' ? (id === 'useTargetMemory' && node.name === 'LDads' ? raw !== '0' : raw === '1') : raw ?? '';
    return [{ node, tag, field: { id, label, kind, value: initial, ...(choices && { choices }) } }];
}

function mapBinding(misc: XmlNode | undefined): Binding[] {
    if (!misc) return [];
    const enableAlso = ['AdsLmap', 'AdsLszi'];
    return [{
        node: misc, tag: 'AdsLLst', enableAlso,
        field: { id: 'generateMap', label: 'generateMap', kind: 'boolean',
            value: ['AdsLLst', ...enableAlso].every(tag => value(misc, tag) === '1') }
    }];
}

function compilerBindings(own: XmlNode | undefined, { product, ac6 }: Architecture): Binding[] {
    const tool = product === 'ARM' ? ac6 ? 'AC6' : 'AC5' : product;
    const block = product === 'ARM' ? 'Cads' : product;
    const compiler = element(own, block);
    const fields: Binding[] = [];
    // A target may retain the previous compiler's switches. Expose only the current dialect.
    const option = (tag: string, label: TextKey, labels?: readonly string[], parent = compiler) => {
        if (!parent || elements(own, parent.name).length !== 1 || elements(parent, tag).length > 1) return;
        const original = element(parent, tag);
        if (original?.children.length || (!original && parent.selfClosing)) return;
        const raw = value(original);
        if (!labels && raw !== undefined && raw !== '1' && raw !== '0') return;
        const items = labels?.map((text, index) => ({
            value: String(index),
            label: !text ? 'compilerDefault' : /^v6Lang/.test(tag) ? text.replace(/^(gnu|c)/, prefix =>
                prefix === 'gnu' ? 'GNU C' : 'C') : text
        }));
        fields.push(...bind(parent, tag, `${tool}-${tag}`, label, items ? 'choice' : 'boolean', items));
    };
    if (product === 'ARM') {
        option('Optim', 'compilerOptimization', ac6 ? ac6Optimization : armOptimization);
        if (ac6) {
            option('v6Lang', 'compilerLanguageC', ac6C);
            option('v6LangP', 'compilerLanguageCpp', ac6Cpp);
        } else {
            option('oTime', 'compilerPriority', ['-Ospace', '-Otime']);
            option('uC99', 'compilerLanguageC', ['C90', 'C99']);
            option('uGnu', 'compilerGnu');
        }
        option('wLevel', 'compilerWarnings', ['compilerUnspecified', 'compilerNoWarnings', 'compilerAllWarnings',
            ...(ac6 ? ['compilerAc5Warnings', 'compilerMisraWarnings'] : [])]);
        if (ac6) option('v6WtE', 'compilerWarningsAsErrors');
        const misc = element(own, 'ArmAdsMisc');
        if (misc) option('useUlib', 'compilerMicroLib', undefined, misc);
    } else {
        const c51 = product === 'C51';
        option(c51 ? 'Optimize' : 'Optim', 'compilerOptimization', Array.from({ length: 10 }, (_, i) => String(i)));
        option(c51 ? 'SizeSpeed' : 'SizSpd', 'compilerPriority', ['SIZE', 'SPEED']);
        option(c51 ? 'WarningLevel' : 'wLevel', 'compilerWarnings', c51 ? ['0', '1', '2'] : ['0', '1', '2', '3']);
    }
    return fields;
}

function region(node: XmlNode, id: string, bank?: ArmCpuBank) {
    const fields = [
        ...bind(node, 'StartAddress', `${id}-start`, 'memoryStart', 'address'),
        ...bind(node, 'Size', `${id}-size`, 'memorySize', 'address')
    ];
    // A blank or zero pair can inherit the device bank. An address of zero with an explicit size is valid.
    if (!bank || bank.size > 0xFFFFFFFF || !fields.every(({ field }) =>
        field.value === '' || /^(?:0x)?0+$/i.test(String(field.value)))) return fields;
    return fields.map(binding => {
        const inherited = binding.tag === 'StartAddress' ? bank.start : bank.size;
        return { ...binding, inherited: true, field: { ...binding.field, value: `0x${inherited.toString(16)}` } };
    });
}

function bindings(settings: XmlNode | undefined, architecture: Architecture) {
    const { product, target, assembler } = architecture;
    const arm = product === 'ARM';
    const c251 = product === 'C251';
    const own = element(settings, target);
    const misc = element(own, arm ? 'ArmAdsMisc' : `${target}Misc`);
    const store = element(misc, 'OnChipMemories');
    const linker = element(own, arm ? 'LDads' : 'Lx51');
    const paths = [
        ...bind(element(own, assembler, 'VariousControls'), 'IncludePath', 'assemblerIncludePath', 'assemblerIncludePath', 'paths'),
        ...bind(element(settings, 'TargetCommonOption'), 'ListingPath', 'listingDirectory', 'listingDirectory', 'directory'),
        ...(arm ? mapBinding(misc) : []),
        ...bind(linker, arm ? 'Misc' : 'MiscControls', 'linkerArguments', 'linkerArguments', 'text'),
        ...bind(linker, arm ? 'ScatterFile' : 'LinkerCmdFile', 'linkerFile', arm ? 'scatterFile' : 'linkerCommandFile', 'file'),
        ...(arm ? bind(linker, 'IncludeLibsPath', 'libraryPath', 'libraryPath', 'paths')
            : bind(linker, 'useFile', 'useLinkerFile', 'useLinkerFile', 'boolean'))
    ];
    // µVision BeforeMake / AfterMake each expose two user programs. Surface the first of each as a
    // build command pair (enabled flag + command text); the second stays untouched.
    const commands = (['BeforeMake', 'AfterMake'] as const).flatMap(block => {
        const node = element(element(settings, 'TargetCommonOption'), block);
        const before = block === 'BeforeMake';
        return [
            ...bind(node, 'RunUserProg1', before ? 'beforeBuildEnabled' : 'afterBuildEnabled',
                before ? 'beforeBuildEnabled' : 'afterBuildEnabled', 'boolean'),
            ...bind(node, 'UserProg1Name', before ? 'beforeBuildCommand' : 'afterBuildCommand',
                before ? 'beforeBuildCommand' : 'afterBuildCommand', 'text')
        ];
    });
    const memory: MemoryGroup<Binding>[] = [];
    const globalOptions = [
        ...bind(linker, arm ? 'umfTarg' : 'UseMemoryFromTarget', 'useTargetMemory', 'useTargetMemory', 'boolean'),
        ...(arm && element(misc, 'StupSel') ? bind(misc, 'StupSel', 'memoryStartup', 'memoryStartup', 'choice',
            armRom.map((label, i) => ({ value: String(2 ** i), label }))) : [])
    ];
    if (!arm) {
        const rom = c251 ? 'uocRom' : 'UseOnchipRom';
        const xram = c251 ? 'uocXRAM' : 'UseOnchipXram';
        globalOptions.push(
            ...bind(element(misc, 'MemoryModel') && misc, 'MemoryModel', 'memoryModel', 'memoryModel', 'choice',
                choices(c251 ? c251Models : c51Models)),
            ...bind(element(misc, 'RomSize') && misc, 'RomSize', 'romMode', 'romMode', 'choice',
                choices(c251 ? c251RomModels : [...c51Models, 'D512K', 'D16M'])),
            ...bind(element(misc, rom) && misc, rom, 'useOnChipRom', 'useOnChipRom', 'boolean'),
            ...bind(element(misc, xram) && misc, xram, 'useOnChipXram', 'useOnChipXram', 'boolean')
        );
    }
    if (globalOptions.length) memory.push({ fields: globalOptions });
    if (arm) {
        const banks = armCpuMemory(value(settings, 'TargetCommonOption', 'Cpu'));
        [...armRom, ...armRam].forEach((name, index) => {
            const node = element(store, `OCR_RVCT${index + 1}`);
            if (!node) return;
            const ram = index >= armRom.length;
            const internal = name.startsWith('I');
            const bank = internal && value(misc, armEnabled[index]) === '1'
                ? banks.find(bank => bank.name === name) : undefined;
            const section = ram ? (internal ? 'internalRam' : 'externalRam') : (internal ? 'internalRom' : 'externalRom');
            memory.push({ name, section, fields: [
                ...region(node, name, bank),
                ...bind(misc, armEnabled[index], `${name}-enabled`, 'memoryEnabled', 'boolean'),
                ...(ram ? bind(misc, `NoZi${index - armRom.length + 1}`, `${name}-noInit`, 'memoryNoInit', 'boolean') : [])
            ] });
        });
    } else {
        for (const node of store?.children ?? []) {
            const internal = legacyRegions.get(node.name);
            if (!internal && !(c251 ? /^Ocm[1-6]$/ : /^Oc[rm][1-3]$/).test(node.name)) continue;
            const index = node.name.slice(-1);
            const name = internal ?? (c251 ? node.name : `${node.name.startsWith('Ocr') ? 'CODE' : 'XDATA'} ${index}`);
            memory.push({ name, section: internal ? 'internalMemory' : 'externalMemory', fields: [
                ...region(node, node.name),
                ...(c251 && !internal ? bind(node, 'Type', `${node.name}-type`, 'memoryType', 'choice',
                    [{ value: '0', label: 'RAM' }, { value: '1', label: 'ROM' }]) : [])
            ] });
        }
    }
    return { paths, memory, commands, compiler: compilerBindings(own, architecture) };
}

export function readNativeTargetOptions(settings: XmlNode | undefined, architecture: Architecture): NativeTargetOptions {
    const { paths, memory, commands, compiler } = bindings(settings, architecture);
    return {
        compiler: compiler.map(({ field }) => field),
        paths: paths.map(({ field }) => field),
        memory: memory.map(({ fields, ...group }) => ({ ...group, fields: fields.map(({ field }) => field) })),
        commands: commands.map(({ field }) => field)
    };
}

export class InvalidNativeOption extends Error {}

export function nativeTargetChanges(settings: XmlNode, architecture: Architecture, input: Partial<Record<string, NativeValue>>) {
    const { paths, memory, commands, compiler } = bindings(settings, architecture);
    const byId = new Map([...paths, ...memory.flatMap(item => item.fields), ...commands, ...compiler]
        .map(binding => [binding.field.id, binding]));
    const result = new Map<XmlNode, Record<string, string>>();
    for (const [id, next] of Object.entries(input)) {
        const binding = byId.get(id);
        if (!binding || next === undefined || typeof next !== typeof binding.field.value) {
            throw new InvalidNativeOption('Invalid native Keil option.');
        }
        const { node, tag, field } = binding;
        if (field.value === next) continue;
        let raw: string;
        if (typeof next === 'boolean') {
            raw = next ? '1' : '0';
        } else {
            raw = next.trim();
            if (field.kind === 'address') {
                if (!/^(?:0x[0-9a-f]+|\d+)$/i.test(raw) || Number(raw) > 0xFFFFFFFF) {
                    throw new InvalidNativeOption('Invalid Keil memory address or size.');
                }
                if (binding.inherited && Number(raw) === Number(field.value)) continue;
                raw = /^0x/i.test(raw) ? `0x${raw.slice(2)}` : `0x${Number(raw).toString(16)}`;
            }
            if (field.choices && !field.choices.some(choice => choice.value === raw)) {
                throw new InvalidNativeOption('Invalid native Keil option.');
            }
            if (/[\u0000-\u001f]/.test(raw)) throw new InvalidNativeOption('Invalid native Keil option.');
            if (field.kind === 'directory' && raw && !/[\\/]$/.test(raw)) raw += '\\';
        }
        const fields = result.get(node) ?? {};
        fields[tag] = raw;
        if (next === true) {
            for (const related of binding.enableAlso ?? []) fields[related] = '1';
        }
        result.set(node, fields);
    }
    // Once a bank has an explicit geometry edit, keep its other coordinate rather than leaving half a placeholder.
    for (const { node, tag, field, inherited } of byId.values()) {
        if (!inherited) continue;
        const fields = result.get(node);
        if (fields && fields[tag] === undefined) fields[tag] = String(field.value);
    }
    return result;
}
