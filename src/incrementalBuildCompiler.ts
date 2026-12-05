import type { BuildReport } from './buildLog';
import { nativeArmCompilerVersion } from './compilerSelection';
import type { KeilTarget } from './KeilProjectDocument';
import { findObservedArmCompiler, type KeilCompilerCandidate, type KeilInstallation } from './keilInstallation';
import { elements, parseXml, value, type XmlNode } from './keilXml';

function isUnpinnedTarget(xml: string, name: string, toolchain: 'AC5' | 'AC6'): boolean {
    let root: XmlNode;
    try {
        root = parseXml(xml);
    } catch {
        return false;
    }
    // Use the parsed field's source range so replacing a value will not remove embedded markup.
    function scalar(node: XmlNode | undefined, name: string): string | undefined | null {
        const fields = elements(node, name);
        if (!fields.length) return;
        const [field] = fields;
        if (fields.length !== 1 || Object.keys(field.attributes).length || xml.slice(field.content, field.close).includes('<')) {
            return null;
        }
        return value(field);
    }
    const targetLists = elements(root, 'Targets');
    if (root.name !== 'Project' || targetLists.length !== 1) return false;
    const matches = elements(targetLists[0], 'Target')
        .filter(target => elements(target, 'TargetName').some(field => value(field) === name));
    const [target] = matches;
    if (matches.length !== 1 || scalar(target, 'TargetName') !== name) return false;
    const toolset = scalar(target, 'ToolsetName');
    const number = scalar(target, 'ToolsetNumber');
    if ((toolset !== undefined && toolset !== 'ARM-ADS') || (number !== undefined && Number(number) !== 4)) return false;
    const options = elements(target, 'TargetOption');
    if (options.length !== 1) return false;
    const families = options[0].children.filter(node => ['TargetArmAds', 'Target51', 'Target251'].includes(node.name));
    if (families.length !== 1 || families[0].name !== 'TargetArmAds') return false;

    // The projected compiler folder can be missing even when Keil has an explicit relative descriptor.
    const empty = (field: string | undefined | null) => field === undefined || field === '';
    if (!empty(scalar(target, 'pCCUsed')) || !empty(scalar(target, 'pArmCC'))) return false;
    const family = scalar(target, 'uAC6');
    if (family !== undefined && family !== (toolchain === 'AC6' ? '1' : '0')) return false;

    const common = elements(options[0], 'TargetCommonOption');
    if (common.length > 1 || !empty(scalar(common[0], 'BinPath'))) return false;
    return ['UseEnv', 'CreateBatchFile'].every(name => {
        const flag = scalar(common[0], name);
        return flag === undefined || flag === '0';
    });
}

export function incrementalBuildCompiler(installation: KeilInstallation, xml: string,
    target: Pick<KeilTarget, 'name' | 'product'>, compiler: NonNullable<BuildReport['compiler']>): KeilCompilerCandidate | undefined {
    if (target.product !== 'ARM' || !compiler.path) return;
    const observed = nativeArmCompilerVersion(compiler.version);
    if (!observed || !isUnpinnedTarget(xml, target.name, observed.toolchain)) return;
    return findObservedArmCompiler(installation, observed, compiler.path);
}
