import { resolve } from 'path';
import { keilPathKey } from '../KeilProjectDocument';
import type { CppProfile } from '../cppProperties';
import type { SourceFileConfiguration } from '../intellisense';
import type { EditorSourceProjection } from '../sourceOptions';
import type { TextKey } from '../strings';

export type DoctorText = (key: TextKey, value?: string) => string;
export type DoctorSeverity = 'error' | 'warning';

export interface DoctorFinding {
    readonly severity: DoctorSeverity;
    readonly code: 'config-unreadable' | 'no-configurations' | 'no-includes' | 'missing-path' | 'no-compiler'
        | 'provider-override' | 'no-workspace' | 'unconfirmed' | 'no-projection' | 'target-mismatch';
    readonly message: string;
    readonly path?: string;
}

type Profile = CppProfile & { name: string; folder?: string; managed: boolean };
interface DoctorInput {
    file?: string;
    folder?: string;
    folderId?: string;
    configurationFile?: string;
    projection?: EditorSourceProjection;
    build?: Pick<EditorSourceProjection, 'projectPath' | 'targetName'>;
    profiles: Profile[];
    active?: { name?: string; folder?: string };
    readError?: string;
    defaultProvider?: string;
    extensionId: string;
    registered: boolean;
}

function selectProfile({ profiles, active, folderId }: DoctorInput) {
    if (active?.name && folderId && active.folder === folderId) {
        const matching = profiles.filter(profile => profile.name === active.name && profile.folder === folderId);
        if (matching.length === 1) return { mode: 'active' as const, profile: matching[0] };
    }
    // Profiles generated before workspace markers existed can still be checked offline.
    const managed = profiles.filter(profile => profile.managed && (!profile.folder || profile.folder === folderId));
    if (managed.length === 1) return { mode: 'static' as const, profile: managed[0] };
    return { mode: 'unknown' as const };
}

const values = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string') : [];

export async function diagnoseIntellisense(input: DoctorInput, exists: (path: string) => PromiseLike<boolean>,
    legacyProvider: (value: string) => boolean, t: DoctorText) {
    const { file, folder, projection, build, profiles, active, extensionId } = input;
    const { mode, profile } = selectProfile(input);
    const findings: DoctorFinding[] = [];
    const add = (code: DoctorFinding['code'], message: string, severity: DoctorSeverity = 'warning', path?: string) => {
        findings.push({ code, message, severity, ...(path && { path }) });
    };
    const none = t('doctorNone');
    const target = (owner?: typeof build) => owner ? `${owner.projectPath} · ${owner.targetName}` : none;
    const lines = [
        `${t('doctorFile')}: ${file ?? none}`,
        `${t('doctorWorkspace')}: ${folder ?? none}`,
        `${t('doctorBuild')}: ${target(build)}`,
        `${t('doctorOwner')}: ${target(projection)}`
    ];
    if (projection?.group) lines.push(`${t('sourceOptionsGroup')}: ${projection.group.name}`);
    if (file && !projection) add('no-projection', t('sourceOptionsNoProjection'));
    if (projection && build && (keilPathKey(projection.projectPath) !== keilPathKey(build.projectPath) ||
        projection.targetName !== build.targetName)) add('target-mismatch', t('doctorMismatch'));

    if (!folder) add('no-workspace', t('doctorNoWorkspace'));
    else {
        lines.push('', `c_cpp_properties.json: ${input.configurationFile}`,
            `${t('doctorCandidates')}: ${profiles.map(entry => entry.name).join(' | ') || none}`,
            active ? `cpptools: ${active.name || none} · ${active.folder || none}` : t('doctorNoClient'));
        if (input.readError) add('config-unreadable', input.readError, 'error');
        else if (!profiles.length) add('no-configurations', t('doctorEmpty'), 'error');
        else if (!profile) add('unconfirmed', t('doctorUnknown'));
        else lines.push(t(mode === 'active' ? 'doctorActive' : 'doctorStatic', profile.name));
    }

    const configured = typeof profile?.configurationProvider === 'string' ? profile.configurationProvider.trim() : undefined;
    const fallback = typeof input.defaultProvider === 'string' ? input.defaultProvider.trim() : undefined;
    const inherited = configured === undefined || configured === '${default}';
    const provider = profile && (inherited ? fallback : configured);
    const ownProvider = provider?.toLowerCase() === extensionId.toLowerCase();
    if (folder) {
        lines.push(`Keil: ${extensionId}`, `C_Cpp.default.configurationProvider: ${fallback || none}`);
        if (profile) {
            lines.push(`configurationProvider: ${configured || none}`,
                `${t(inherited ? 'doctorInherited' : 'doctorExplicit')}: ${provider || none}`);
            if (provider && !ownProvider) {
                add('provider-override', t(legacyProvider(provider) ? 'doctorOldProvider' : 'doctorOtherProvider', provider));
            }
        }
    }

    const checked = new Map<string, boolean>();
    const paths = async (key: string, entries: string[]) => {
        lines.push(`${key}: ${entries.length}`);
        for (const entry of entries) {
            const expanded = folder ? entry.replace(/\$\{workspaceFolder\}/gi, () => folder) : entry;
            if (/\$\{|[*?[\]]/.test(expanded)) {
                lines.push(`  SKIP ${entry}`);
                continue;
            }
            const path = resolve(folder ?? '', expanded);
            const id = keilPathKey(path);
            if (!checked.has(id)) {
                const found = await exists(path);
                checked.set(id, found);
                if (!found) add('missing-path', `${key}: ${path}`, 'error', path);
            }
            lines.push(`  ${checked.get(id) ? 'ok  ' : 'MISS'} ${entry}`);
        }
    };
    const configuration = async (data: CppProfile | SourceFileConfiguration) => {
        await paths('includePath', values(data.includePath));
        await paths('forcedInclude', values(data.forcedInclude));
        lines.push(`defines: ${values(data.defines).join(' | ') || none}`,
            `compilerPath: ${String(data.compilerPath ?? none)}`, `intelliSenseMode: ${String(data.intelliSenseMode ?? none)}`);
    };
    if (profile) {
        lines.push('', `c_cpp_properties.json · ${profile.name}`);
        await configuration(profile);
        if (!values(profile.includePath).length) add('no-includes', 'includePath: 0');
        // An explicit empty compilerPath disables probing on AC5 and legacy targets.
        if (profile.compilerPath == null) add('no-compiler', `compilerPath: ${none}`);
    }
    const confirmed = !!projection && mode === 'active' && !!ownProvider && input.registered;
    if (projection) {
        lines.push('', t(confirmed ? 'doctorProjection' : 'doctorPreview'));
        await configuration(projection.configuration);
    }
    return { mode, confirmed, findings, lines, profile: profile?.name };
}

export function formatDoctorFindings(findings: readonly DoctorFinding[]): string[] {
    return findings.map(finding => {
        const marker = finding.severity === 'error' ? 'ERROR' : 'WARN ';
        return `${marker} ${finding.code}: ${finding.message}`;
    });
}
