/**
 * Target settings state machine — extracted from media/target-settings.js
 * (M5.1). Pure logic: no DOM access. The Lit view subscribes to state changes
 * and forwards user actions; host messages go through the `post` callback.
 */

export type NativeValue = string | boolean;
export type FieldKind = 'paths' | 'directory' | 'file' | 'text' | 'address' | 'boolean' | 'choice';

export interface SettingsField {
    id: string;
    label: string;
    kind: FieldKind;
    value: NativeValue;
    choices?: { value: string; label: string }[];
    region?: string;
}

export interface MemoryGroup {
    name?: string;
    section?: string;
    fields: SettingsField[];
}

export function memoryCapacity(raw: NativeValue): string {
    if (typeof raw !== 'string' || !/^(?:0x[\da-f]+|\d+)$/i.test(raw.trim())) return '';
    const bytes = Number(raw);
    if (!bytes || bytes > 0xffffffff) return '';
    if (bytes % 1048576 === 0) return `${bytes / 1048576} MiB`;
    if (bytes % 1024 === 0) return `${bytes / 1024} KiB`;
    return `${bytes} B`;
}

export interface SettingsData {
    type: 'settings';
    language: string;
    text: Record<string, string>;
    project: string;
    path: string;
    name: string;
    device?: string;
    toolchain?: string;
    compilerVersion?: string;
    hasCpp?: boolean;
    product?: string;
    compiler?: { includePath: string; define: string; undefine: string; misc: string };
    output?: { directory: string; name: string; hex: boolean };
    native?: { paths: SettingsField[]; memory: MemoryGroup[]; commands: SettingsField[]; compiler?: SettingsField[] };
    resetDraft?: boolean;
}

export interface PathPreviewEntry {
    configured: string;
    resolved?: string;
    status?: 'missing' | 'unchecked';
}

export interface ValidationIssue {
    name: string;
    message: string;
}

interface ValidationCache {
    issues: ValidationIssue[];
    byName: Map<string, string>;
}

export type ProjectState = 'current' | 'changed' | 'unavailable';
export type SettingsTab = 'overview' | 'compiler' | 'paths' | 'memory' | 'output';
export const tabLabels: Record<SettingsTab, string> = {
    overview: 'overview', compiler: 'compilerOptions', paths: 'pathSettings', memory: 'memorySettings', output: 'outputOptions'
};
const fieldLabels: Record<string, string> = {
    includePath: 'includePath', define: 'defines', undefine: 'undefines', misc: 'compilerArguments',
    directory: 'outputDirectory', name: 'outputName', hex: 'hex'
};
const searchTerms: Record<string, string> = {
    compilerOptimization: 'optimization optimize', compilerWarnings: 'warnings -Wall -Wextra',
    compilerWarningsAsErrors: '-Werror', compilerLanguageC: 'C standard', compilerLanguageCpp: 'C++ standard',
    compilerMicroLib: 'MicroLIB __MICROLIB 微库', defines: 'define -D', undefines: 'undefine -U',
    compilerArguments: 'MiscControls', scatterFile: '.sct', includePath: 'include -I',
    memoryStart: 'start address 起始地址', memorySize: 'size 容量', memoryEnabled: 'enabled',
    generateMap: 'map', libraryPath: 'library', outputDirectory: 'OutputDirectory', outputName: 'OutputName'
};

export interface SettingMatch {
    id: string;
    tab: SettingsTab;
    label: string;
    value: string;
}

interface Pending {
    action: 'save' | 'reload';
    focusId?: string;
    draftKey?: string;
    dirty?: boolean;
    values?: Record<string, NativeValue>;
    undo?: boolean;
}

export interface SavedChange {
    savedAt: number;
    fields: { id: string; before: NativeValue; after: NativeValue }[];
}

export type CompilerPreset = 'debug' | 'speed' | 'size';

const autoSaveDelay = 200;
const maxAutoSaveRetries = 20;

export interface FocusRequest {
    section: SettingsTab;
    field?: string;
    focusTab?: boolean;
}

const COMPILER_NAMES = ['includePath', 'define', 'undefine', 'misc'] as const;
const OUTPUT_NAMES = ['directory', 'name', 'hex'] as const;
const MACROS = ['define', 'undefine'] as const;
const PATH_GROUPS: Record<string, string> = {
    assemblerIncludePath: 'search-paths', libraryPath: 'search-paths', listingDirectory: 'output-paths', generateMap: 'output-paths'
};
const MEMORY_SECTIONS = ['internalRom', 'internalRam', 'externalRom', 'externalRam', 'internalMemory', 'externalMemory'];

const DRAFT_PREFIX = 'keilUtility.targetSettings.draft.';
// Version 1 stored the entire form without a baseline to identify edits.
const DRAFT_VERSION = 2;
const MAX_DRAFT_CHARS = 262144;
const MAX_DRAFT_FIELDS = 256;
const MAX_DRAFTS = 24;
const MAX_DRAFT_FIELD_CHARS = 65536;

export const pathLines = (value: string): string[] => value.split(/[\r\n;]+/).map(part => part.trim()).filter(Boolean);

function pathKey(path: string): string {
    const value = path.replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').toLowerCase();
    return normalizeProjectPath(value);
}

function savedValues(data: SettingsData): Record<string, NativeValue> {
    const native = data.native;
    const fields = [...native?.compiler ?? [], ...native?.paths ?? [], ...native?.commands ?? [],
        ...native?.memory.flatMap(group => group.fields) ?? []];
    return {
        ...(data.compiler && { includePath: data.compiler.includePath, define: data.compiler.define,
            undefine: data.compiler.undefine, misc: data.compiler.misc ?? '' }),
        ...(data.output && { directory: data.output.directory, name: data.output.name, hex: data.output.hex }),
        ...Object.fromEntries(fields.map(field => [field.id, field.value]))
    };
}

/* ------------------------------------------------------- define helpers */
/* Ported from media/settings-text.js (quote/paren-aware comma splitting). */

function defineParts(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (quote) {
            if (character === '\\') index++;
            else if (character === quote) quote = '';
        } else if (character === '"' || character === "'") {
            quote = character;
        } else if (character === '(') {
            depth++;
        } else if (character === ')' && depth > 0) {
            depth--;
        } else if (character === ',' && depth === 0) {
            parts.push(text.slice(start, index));
            start = index + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

const trimParts = (parts: string[]): string[] => parts.map(part => part.trim()).filter(Boolean);
export const splitDefines = (text: string): string[] => trimParts(defineParts(text));
export const joinDefines = (lines: string[]): string => trimParts(lines).join(',');
export function serializeDefines(text: string, original: string, baseline = splitDefines(original).join('\n')): string {
    return text === baseline ? original : joinDefines(text.split(/\r?\n/));
}
export function definesForPaste(text: string): string | undefined {
    if (/[\r\n]/.test(text)) return undefined;
    const parts = defineParts(text);
    if (parts.length > 1) return trimParts(parts).join('\n');
    return undefined;
}

/* --------------------------------------------------------- path helpers */

export function normalizeProjectPath(value: unknown): string {
    const path = String(value ?? '').trim();
    if (/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path)) {
        const unc = /^(?:\\\\|\/\/)/.test(path);
        const collapsed = path.replace(/\//g, '\\').replace(/\\+/g, '\\');
        const normalized = `${unc ? '\\\\' : ''}${unc ? collapsed.replace(/^\\/, '') : collapsed}`;
        return normalized.replace(/\\+$/, '').toLowerCase();
    }
    const absolute = path.startsWith('/');
    const parts: string[] = [];
    for (const part of path.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
        else if (part !== '..' || !absolute) parts.push(part);
    }
    return `${absolute ? '/' : ''}${parts.join('/')}` || (absolute ? '/' : '.');
}

export type LinkerMode = 'linkerTargetLayout' | 'scatterFile' | 'linkerOptionsNoScatter';

export interface SettingsControllerOptions {
    post: (message: Record<string, unknown>) => void;
    /** Notified after every state change so the view can re-render. */
    onChange: () => void;
    storage?: Storage;
}

export class SettingsController {
    settings?: SettingsData;
    baseline: Record<string, NativeValue> = {};
    values: Record<string, NativeValue> = {};
    nativeFields = new Map<string, SettingsField>();
    projectState: ProjectState = 'current';
    pending?: Pending;
    result?: { label: string; state: 'success' | 'error' };
    previews: Record<string, PathPreviewEntry[]> = {};
    focusRequest?: FocusRequest;
    activeTab: SettingsTab = 'overview';
    enabledRegionsOnly = false;
    favorites: string[] = [];
    history: SavedChange[] = [];
    macroFilter = '';
    private scroll: Partial<Record<SettingsTab, number>> = {};
    private saved: Record<string, NativeValue> = {};

    private previewRevision = 0;
    private previewTimer?: ReturnType<typeof setTimeout>;
    private saveTimer?: ReturnType<typeof setTimeout>;
    private saveRetries = 0;
    private readonly draftReview = new Map<string, NativeValue | undefined>();
    private validationCache?: ValidationCache;
    private previewKeys = new Map<string, string>();
    private draftReportedDirty: boolean | undefined = false;
    private readonly storage: Storage;
    private readonly post: (message: Record<string, unknown>) => void;
    private readonly onChange: () => void;

    constructor(options: SettingsControllerOptions) {
        this.post = options.post;
        this.onChange = options.onChange;
        this.storage = options.storage ?? localStorage;
    }

    get text(): Record<string, string> {
        return this.settings?.text ?? {};
    }

    private localKey(kind: 'view' | 'history'): string {
        const scope = JSON.stringify([this.draftIdentity(), this.settings?.toolchain]);
        return `keilUtility.targetSettings.${kind}.v1.${encodeURIComponent(scope)}`;
    }

    private restoreView(): void {
        this.favorites = [];
        this.history = [];
        this.macroFilter = '';
        this.scroll = {};
        this.enabledRegionsOnly = false;
        try {
            const raw = this.storage.getItem(this.localKey('view'));
            const view = raw && raw.length <= MAX_DRAFT_CHARS ? JSON.parse(raw) : undefined;
            if (this.visibleTabs().includes(view?.tab)) this.activeTab = view.tab;
            if (Array.isArray(view?.favorites)) this.favorites = view.favorites.filter((id: unknown) =>
                typeof id === 'string' && Object.hasOwn(this.values, id));
            this.enabledRegionsOnly = view?.enabled === true;
            this.macroFilter = typeof view?.macroFilter === 'string' ? view.macroFilter : '';
            for (const tab of this.visibleTabs()) {
                const top = view?.scroll?.[tab];
                if (Number.isFinite(top) && top >= 0) this.scroll[tab] = top;
            }
        } catch { /* A corrupt preference must not prevent opening the editor. */ }
        try {
            const raw = this.storage.getItem(this.localKey('history'));
            const entries = raw && raw.length <= MAX_DRAFT_CHARS ? JSON.parse(raw) : [];
            if (Array.isArray(entries)) this.history = entries.slice(0, 20).filter((entry: SavedChange) =>
                Number.isFinite(entry?.savedAt) && Array.isArray(entry.fields) && entry.fields.length &&
                entry.fields.every(field => typeof field?.id === 'string' && Object.hasOwn(this.saved, field.id)
                    && typeof field.before === typeof this.saved[field.id] && typeof field.after === typeof field.before));
        } catch { /* History is optional when storage is unavailable. */ }
    }

    private persistView(): void {
        try {
            this.storage.setItem(this.localKey('view'), JSON.stringify({
                tab: this.activeTab, enabled: this.enabledRegionsOnly, favorites: this.favorites,
                scroll: this.scroll, macroFilter: this.macroFilter
            }));
        } catch { /* Keep in-memory preferences in restricted webviews. */ }
    }

    rememberScroll(tab: SettingsTab, top: number): void {
        if (this.scrollFor(tab) === top) return;
        this.scroll[tab] = top;
        this.persistView();
    }

    scrollFor(tab: SettingsTab): number { return this.scroll[tab] ?? 0; }

    toggleFavorite(id: string): void {
        if (!Object.hasOwn(this.values, id)) return;
        this.favorites = this.favorites.includes(id) ? this.favorites.filter(item => item !== id) : [...this.favorites, id];
        this.persistView();
        this.onChange();
    }

    fieldLabel(id: string): string {
        const field = this.nativeFields.get(id);
        const key = field?.label ?? fieldLabels[id] ?? id;
        return [field?.region, this.text[key] ?? key].filter(Boolean).join(' · ');
    }

    private recordChange(next: SettingsData): void {
        if (this.draftIdentity(next) !== this.draftIdentity() || next.toolchain !== this.settings?.toolchain) return;
        const current = savedValues(next);
        const fields = Object.entries(this.saved).flatMap(([id, before]) =>
            typeof current[id] === typeof before && current[id] !== before ? [{ id, before, after: current[id] }] : []);
        if (!fields.length) return;
        this.history = [{ savedAt: Date.now(), fields }, ...this.history].slice(0, 20);
        while (JSON.stringify(this.history).length > MAX_DRAFT_CHARS) this.history.pop();
        try {
            this.storage.setItem(this.localKey('history'), JSON.stringify(this.history));
        } catch { /* Saved changes still remain available until the editor closes. */ }
    }

    canUndo(change: SavedChange): boolean {
        return !this.pending && !this.dirtyCount && this.projectState === 'current' && this.history.includes(change) &&
            change.fields.every(({ id, before, after }) => {
                const choices = this.nativeFields.get(id)?.choices;
                return this.saved[id] === after && (!choices || choices.some(choice => choice.value === before));
            });
    }

    undo(change: SavedChange): boolean {
        if (!this.settings || !this.canUndo(change)) return false;
        // Keep the form untouched until the host's normal snapshot-checked write succeeds.
        const { compiler, output } = this.valuesForSave();
        const native: Record<string, NativeValue> = {};
        for (const { id, before } of change.fields) {
            if (this.nativeFields.has(id)) native[id] = before;
            else if (compiler && Object.hasOwn(compiler, id)) (compiler as Record<string, NativeValue>)[id] = before;
            else if (output && Object.hasOwn(output, id)) (output as Record<string, NativeValue>)[id] = before;
            else return false;
        }
        this.pending = { action: 'save', undo: true, draftKey: this.draftKey(), values: { ...this.values } };
        this.post({ action: 'save', compiler, output, ...(Object.keys(native).length && { native }) });
        this.onChange();
        return true;
    }

    /* ----------------------------------------------------------- drafts */

    draftIdentity(data = this.settings): string {
        return data ? JSON.stringify([normalizeProjectPath(data.path), String(data.name ?? '')]) : '';
    }

    draftKey(identity = this.draftIdentity()): string {
        return identity ? `${DRAFT_PREFIX}${encodeURIComponent(identity)}` : '';
    }

    clearDraft(key = this.draftKey()): void {
        if (!key) return;
        try {
            this.storage.removeItem(key);
        } catch {
            // Storage can be unavailable in restricted webview contexts.
        }
    }

    private pruneDrafts(keepKey: string): void {
        try {
            const entries: { key: string; savedAt: number }[] = [];
            for (let index = 0; index < this.storage.length; index++) {
                const key = this.storage.key(index);
                if (!key?.startsWith(DRAFT_PREFIX)) continue;
                let savedAt = 0;
                const raw = this.storage.getItem(key);
                if (raw && raw.length <= MAX_DRAFT_CHARS) {
                    try {
                        const value = JSON.parse(raw);
                        if (value.version === DRAFT_VERSION && Number.isFinite(value.savedAt)) savedAt = value.savedAt;
                    } catch {
                        this.clearDraft(key);
                        index--;
                        continue;
                    }
                } else {
                    this.clearDraft(key);
                    index--;
                    continue;
                }
                entries.push({ key, savedAt });
            }
            entries.sort((left, right) => left.savedAt - right.savedAt);
            while (entries.length > MAX_DRAFTS) {
                const oldestIndex = entries.findIndex(entry => entry.key !== keepKey);
                if (oldestIndex < 0) break;
                this.clearDraft(entries.splice(oldestIndex, 1)[0].key);
            }
        } catch {
            // Storage can be unavailable in restricted webview contexts.
        }
    }

    private readDraft(): { values: Record<string, NativeValue>; baseline?: Record<string, unknown> } | undefined {
        const identity = this.draftIdentity();
        const key = this.draftKey(identity);
        if (!key) return undefined;
        try {
            const raw = this.storage.getItem(key);
            if (!raw) return undefined;
            if (raw.length > MAX_DRAFT_CHARS) {
                this.clearDraft(key);
                return undefined;
            }
            const entry = JSON.parse(raw);
            const values = entry?.values;
            if (entry?.version !== DRAFT_VERSION || entry.identity !== identity || !values ||
                typeof values !== 'object' || Array.isArray(values)) {
                this.clearDraft(key);
                return undefined;
            }
            const entries = Object.entries(values);
            if (entries.length > MAX_DRAFT_FIELDS || entries.some(([name, value]) =>
                !name || name.length > 256 || (typeof value !== 'string' && typeof value !== 'boolean') ||
                (typeof value === 'string' && value.length > MAX_DRAFT_FIELD_CHARS))) {
                this.clearDraft(key);
                return undefined;
            }
            const baseline: unknown = entry.baseline;
            return { values: values as Record<string, NativeValue>,
                baseline: baseline && typeof baseline === 'object' && !Array.isArray(baseline)
                    ? baseline as Record<string, unknown> : undefined };
        } catch {
            this.clearDraft(key);
            return undefined;
        }
    }

    private restoreDraft(): boolean {
        const saved = this.readDraft();
        if (!saved) return false;
        let restored = 0;
        for (const [name, value] of Object.entries(saved.values)) {
            if (!Object.hasOwn(this.values, name) || typeof value !== typeof this.values[name]) continue;
            this.values[name] = value;
            const original = saved.baseline && Object.hasOwn(saved.baseline, name) ? saved.baseline[name] : undefined;
            if (value !== this.baseline[name] && original !== this.baseline[name]) {
                this.draftReview.set(name, typeof original === 'string' || typeof original === 'boolean' ? original : undefined);
            }
            restored++;
        }
        if (!restored) this.clearDraft();
        return restored > 0;
    }

    private persistDraft(): void {
        if (!this.settings || !Object.keys(this.baseline).length) return;
        const edits = Object.entries(this.values).filter(([name]) => this.isModified(name));
        if (!edits.length) {
            this.clearDraft();
            return;
        }
        const identity = this.draftIdentity();
        const key = this.draftKey(identity);
        const baseline = Object.fromEntries(edits.map(([name]) => [name,
            this.draftReview.has(name) ? this.draftReview.get(name) : this.baseline[name]]));
        const serialized = JSON.stringify({ version: DRAFT_VERSION, identity, savedAt: Date.now(),
            values: Object.fromEntries(edits), baseline });
        if (!key || serialized.length > MAX_DRAFT_CHARS || edits.length > MAX_DRAFT_FIELDS ||
            edits.some(([, value]) => typeof value === 'string' && value.length > MAX_DRAFT_FIELD_CHARS)) {
            this.clearDraft(key);
            return;
        }
        try {
            this.storage.setItem(key, serialized);
            this.pruneDrafts(key);
        } catch {
            this.clearDraft(key);
        }
    }

    /* ------------------------------------------------------ field model */

    private buildValues(): Record<string, NativeValue> {
        const data = this.settings!;
        const values: Record<string, NativeValue> = {};
        if (data.compiler) {
            values.includePath = pathLines(data.compiler.includePath).join('\n');
            values.define = splitDefines(data.compiler.define).join('\n');
            values.undefine = splitDefines(data.compiler.undefine).join('\n');
            values.misc = data.compiler.misc;
        }
        if (data.output) {
            values.directory = data.output.directory;
            values.name = data.output.name;
            values.hex = data.output.hex;
        }
        for (const field of this.nativeFields.values()) {
            values[field.id] = field.kind === 'paths' ? pathLines(String(field.value)).join('\n') : field.value;
        }
        return values;
    }

    /* --------------------------------------------------------- lifecycle */

    load(data: SettingsData, subsequentEdits?: Record<string, NativeValue>): void {
        this.validationCache = undefined;
        const switched = this.draftIdentity(data) !== this.draftIdentity() || data.toolchain !== this.settings?.toolchain;
        const key = this.draftKey(this.draftIdentity(data));
        const discardDraft = data.resetDraft === true ||
            (this.pending?.action === 'reload' && this.pending.draftKey === key);
        if (discardDraft) this.clearDraft(key);
        this.settings = data;
        this.previewKeys = new Map();
        clearTimeout(this.previewTimer);
        this.previewRevision++;
        this.previews = {};
        this.nativeFields.clear();
        for (const field of data.native?.compiler ?? []) this.nativeFields.set(field.id, { ...field });
        for (const field of data.native?.paths ?? []) this.nativeFields.set(field.id, { ...field });
        for (const group of data.native?.memory ?? []) {
            for (const field of group.fields) {
                this.nativeFields.set(field.id, { ...field, ...(group.name && { region: group.name }) });
            }
        }
        for (const field of data.native?.commands ?? []) this.nativeFields.set(field.id, { ...field });
        this.baseline = this.buildValues();
        this.values = { ...this.baseline };
        this.saved = savedValues(data);
        if (switched) this.restoreView();
        this.draftReview.clear();
        const restored = !discardDraft && this.restoreDraft();
        for (const [name, value] of Object.entries(subsequentEdits ?? {})) {
            if (Object.hasOwn(this.baseline, name) && typeof this.baseline[name] === typeof value) this.values[name] = value;
        }
        this.pending = undefined;
        this.saveRetries = 0;
        this.projectState = 'current';
        this.result = undefined;
        const tabs = this.visibleTabs();
        if (!tabs.includes(this.activeTab)) this.activeTab = tabs[0] ?? 'compiler';
        this.edited(restored || subsequentEdits !== undefined);
    }

    visibleTabs(): SettingsTab[] {
        const data = this.settings;
        if (!data) return [];
        const tabs: SettingsTab[] = ['overview'];
        if (data.compiler || data.native?.compiler?.length) tabs.push('compiler');
        if (this.pathGroupVisible('search-paths') || this.pathGroupVisible('linker-paths')) tabs.push('paths');
        if (data.native?.memory.length) tabs.push('memory');
        if (data.output) tabs.push('output');
        return tabs;
    }

    pathGroupVisible(group: string): boolean {
        const data = this.settings;
        if (!data) return false;
        if (group === 'search-paths') {
            return !!data.compiler || (data.native?.paths ?? []).some(field => PATH_GROUPS[field.id] === 'search-paths');
        }
        if (group === 'linker-paths') {
            return (data.native?.paths ?? []).some(field => (PATH_GROUPS[field.id] ?? 'linker-paths') === 'linker-paths');
        }
        return (data.native?.paths ?? []).some(field => PATH_GROUPS[field.id] === group);
    }

    get compilerFields(): SettingsField[] {
        return this.settings?.native?.compiler ?? [];
    }

    fieldDisplay(field: SettingsField, value = this.values[field.id]): string {
        if (typeof value === 'boolean') return this.text[value ? 'yes' : 'no'];
        const label = field.choices?.find(choice => choice.value === value)?.label;
        if (label && field.label === 'compilerPriority') {
            const priority = value === '0' ? this.text.compilerCodeSize : this.text.compilerCodeSpeed;
            return `${priority} (${label})`;
        }
        if (label) return this.text[label] ?? label;
        if (!value) return this.text.compilerNotSet;
        if (field.id === 'AC6-Optim' && value === '8') return '-Omax';
        return this.text.compilerUnknownValue.replace('{0}', () => value);
    }

    findSettings(query: string): SettingMatch[] {
        const words = query.toLowerCase().trim().split(/\s+/);
        if (!words[0]) return [];
        const tabs = this.visibleTabs();
        const matches: (SettingMatch & { rank: number })[] = [];
        for (const [id, raw] of Object.entries(this.values)) {
            const tab = this.tabOfField(id);
            if (!tabs.includes(tab)) continue;
            const field = this.nativeFields.get(id);
            const key = field?.label ?? fieldLabels[id];
            const label = this.fieldLabel(id);
            const value = field && (field.choices || field.kind === 'boolean') ? this.fieldDisplay(field)
                : typeof raw === 'boolean' ? this.text[raw ? 'yes' : 'no'] : raw;
            const names = `${label} ${id} ${searchTerms[key] ?? ''}`.toLowerCase();
            const options = field?.choices?.map(item => this.text[item.label] ?? item.label).join(' ') ?? '';
            const all = `${names} ${this.text[tabLabels[tab]]} ${value} ${options}`.toLowerCase();
            if (!words.every(word => all.includes(word))) continue;
            const rank = words.every(word => names.includes(word)) ? 0 : 1;
            matches.push({ id, tab, label, value, rank });
        }
        return matches.sort((a, b) => a.rank - b.rank).slice(0, 40);
    }

    revealField(id: string): void {
        if (!Object.hasOwn(this.values, id)) return;
        const section = this.tabOfField(id);
        if (!this.visibleTabs().includes(section)) return;
        if (section === 'memory' && this.nativeFields.get(id)?.region) this.enabledRegionsOnly = false;
        this.activeTab = section;
        this.persistView();
        this.focusRequest = { section, field: id };
        this.onChange();
    }

    fieldsForGroup(group: string): SettingsField[] {
        return (this.settings?.native?.paths ?? []).filter(field => (PATH_GROUPS[field.id] ?? 'linker-paths') === group);
    }

    memoryRegions(): MemoryGroup[] {
        return (this.settings?.native?.memory ?? []).filter(group => group.name);
    }

    regionEnabled(group: MemoryGroup): boolean {
        const enabled = group.fields.find(field => field.label === 'memoryEnabled');
        return !enabled || this.values[enabled.id] === true;
    }

    setRegionFilter(checked: boolean): void {
        this.enabledRegionsOnly = checked;
        this.persistView();
        this.onChange();
    }

    memoryOptions(): SettingsField[] {
        return (this.settings?.native?.memory ?? []).filter(group => !group.name).flatMap(group => group.fields);
    }

    memoryColumns(): string[] {
        const regions = this.memoryRegions();
        return ['memoryStart', 'memorySize', 'memoryEnabled', 'memoryNoInit', 'memoryType']
            .filter(label => regions.some(region => region.fields.some(field => field.label === label)));
    }

    memorySections(): { section: string; regions: MemoryGroup[] }[] {
        const regions = this.memoryRegions().filter(region => !this.enabledRegionsOnly || this.regionEnabled(region)
            || region.fields.some(field => this.isModified(field.id) && this.issueFor(field.id)));
        return MEMORY_SECTIONS
            .map(section => ({ section, regions: regions.filter(region => region.section === section) }))
            .filter(entry => entry.regions.length);
    }

    /* ------------------------------------------------------- linker mode */

    get useTargetMemory(): boolean | undefined {
        const enabled = this.settings?.product === 'ARM' && this.nativeFields.has('useTargetMemory');
        return enabled ? this.values.useTargetMemory as boolean : undefined;
    }

    get scatterFile(): string {
        const enabled = this.settings?.product === 'ARM' && this.nativeFields.has('linkerFile');
        return enabled ? String(this.values.linkerFile ?? '').trim() : '';
    }

    get linkerMode(): LinkerMode {
        return this.useTargetMemory ? 'linkerTargetLayout' : this.scatterFile ? 'scatterFile' : 'linkerOptionsNoScatter';
    }

    get memoryInactive(): boolean {
        return this.settings?.product === 'ARM' && this.nativeFields.has('useTargetMemory') && this.useTargetMemory === false;
    }

    /* -------------------------------------------------------- validation */

    private validationResults(): ValidationCache {
        if (this.validationCache) return this.validationCache;
        const issues = this.computeValidationIssues();
        this.validationCache = { issues, byName: new Map(issues.map(issue => [issue.name, issue.message])) };
        return this.validationCache;
    }

    private computeValidationIssues(): ValidationIssue[] {
        const issues: ValidationIssue[] = [];
        for (const name of [...COMPILER_NAMES, ...OUTPUT_NAMES]) {
            const value = this.values[name];
            if (typeof value !== 'string' || value === this.baseline[name]) continue;
            // Reject characters that cannot be written to XML.
            // eslint-disable-next-line no-control-regex
            if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
                issues.push({ name, message: this.text.invalidSettings ?? this.text.nativeOptionInvalid });
            }
        }
        for (const [id, field] of this.nativeFields) {
            const value = this.values[id];
            if (value === this.baseline[id]) continue;
            let reason: string | undefined;
            if (typeof value !== typeof field.value) {
                reason = this.text.nativeOptionInvalid;
            } else if (typeof value === 'string' && field.kind === 'address' &&
                (!/^(?:0x[0-9a-f]+|\d+)$/i.test(value.trim()) || !Number.isFinite(Number(value)) || Number(value) > 0xFFFFFFFF)) {
                reason = this.text.nativeAddressInvalid;
            } else if (typeof value === 'string' && field.choices &&
                !field.choices.some(choice => choice.value === value.trim())) {
                const choices = field.choices.map(choice => this.text[choice.label] ?? choice.label).join(', ');
                reason = `${this.text.nativeOptionInvalid}${choices ? ` (${choices})` : ''}`;
            } else if (typeof value === 'string' && (field.kind === 'paths'
                ? pathLines(value).some(path =>
                    // Native settings must reject control characters before
                    // they are projected into XML or filesystem paths.
                    // eslint-disable-next-line no-control-regex
                    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(path))
                : (
                    // eslint-disable-next-line no-control-regex
                    /[\u0000-\u001f\u007f]/.test(value)))) {
                reason = this.text.nativeOptionInvalid;
            }
            if (reason) {
                const label = [field.region, this.text[field.label] ?? field.label].filter(Boolean).join(' ');
                issues.push({ name: id, message: `${label}: ${reason}` });
            }
        }
        return issues;
    }

    validate(): ValidationIssue[] {
        // Preserve the public API's ability to mutate its result without corrupting
        // the cached form state used by per-control error lookups.
        return this.validationResults().issues.slice();
    }

    issueFor(name: string): string | undefined {
        return this.validationResults().byName.get(name);
    }

    /* ------------------------------------------------------ derived state */

    get dirtyCount(): number {
        return Object.entries(this.values).filter(([name, value]) => value !== this.baseline[name]).length;
    }

    isModified(name: string): boolean {
        return this.values[name] !== this.baseline[name];
    }

    get diskChanged(): boolean {
        return this.projectState === 'changed';
    }

    get unavailable(): boolean {
        return this.projectState === 'unavailable';
    }

    get saveDisabled(): boolean {
        return !!this.pending || this.diskChanged || this.unavailable || !this.dirtyCount;
    }

    get revertAllDisabled(): boolean {
        return !!this.pending || !this.dirtyCount;
    }

    get reloadDisabled(): boolean {
        return !!this.pending;
    }

    get diskChangeVisible(): boolean {
        // The banner must also be visible when the project changed on disk but
        // the draft has no local edits: that is exactly when reload is needed.
        return !this.unavailable && this.diskChanged;
    }

    get statusLabel(): string {
        if (this.pending) {
            return this.pending.action === 'reload'
                ? this.text.settingsReloading
                : this.text.settingsSaving;
        }
        if (this.diskChanged || this.unavailable) return this.text.settingsDiskChanged;
        if (this.draftReview.size) return this.text.settingsDraftReview ?? this.text.settingsUnsaved;
        if (this.dirtyCount) return this.text.unsavedCount?.replace('{0}', String(this.dirtyCount)) ?? this.text.settingsUnsaved;
        return this.result?.state === 'success' ? this.result.label : this.text.settingsReady;
    }

    get statusTone(): 'info' | 'warning' | 'success' {
        if (this.pending) return 'info';
        if (this.diskChanged || this.unavailable || this.dirtyCount) return 'warning';
        return 'success';
    }

    /* ----------------------------------------------------------- editing */

    presetValues(preset: CompilerPreset): Record<string, string> {
        const tool = this.settings?.toolchain;
        if (!tool || !['AC5', 'AC6', 'C51', 'C251'].includes(tool)) return {};
        const arm = tool === 'AC5' || tool === 'AC6';
        const level = preset === 'debug' ? (arm ? '1' : '0') :
            !arm ? '9' : preset === 'size' && tool === 'AC6' ? '7' : '4';
        const result: Record<string, string> = {};
        for (const field of this.compilerFields) {
            if (!field.id.startsWith(`${tool}-`)) continue;
            const value = field.label === 'compilerOptimization' ? level :
                field.label === 'compilerPriority' && preset !== 'debug' ? (preset === 'speed' ? '1' : '0') : undefined;
            if (value && field.choices?.some(choice => choice.value === value)) result[field.id] = value;
        }
        return result;
    }

    applyPreset(preset: CompilerPreset): void {
        for (const [id, value] of Object.entries(this.presetValues(preset))) this.setValue(id, value);
    }

    pathRows(id: string) {
        const seen = new Set<string>();
        return pathLines(String(this.values[id] ?? '')).map((path, index) => {
            const key = pathKey(path);
            const duplicate = seen.has(key);
            seen.add(key);
            return { path, index, duplicate, preview: this.previews[id]?.[index] };
        });
    }

    movePath(id: string, source: number, destination: number): void {
        const paths = pathLines(String(this.values[id] ?? ''));
        if (!paths[source] || !paths[destination] || source === destination) return;
        paths.splice(destination, 0, ...paths.splice(source, 1));
        this.setValue(id, paths.join('\n'));
    }

    removePath(id: string, index: number): void {
        const paths = pathLines(String(this.values[id] ?? ''));
        if (!paths[index]) return;
        paths.splice(index, 1);
        this.setValue(id, paths.join('\n'));
    }

    setMacroFilter(query: string): void {
        this.macroFilter = query;
        this.persistView();
        this.onChange();
    }

    private definitions(): string[] {
        return String(this.values.define ?? '').split(/\r?\n/).flatMap(splitDefines);
    }

    macroRows() {
        const query = this.macroFilter.trim().toLowerCase();
        return this.definitions().flatMap((line, index) => {
            if (!line.toLowerCase().includes(query)) return [];
            const equals = line.indexOf('=');
            return [{ index, name: equals < 0 ? line : line.slice(0, equals), value: equals < 0 ? '' : line.slice(equals + 1) }];
        });
    }

    addMacros(text: string): void {
        const lines = text.split(/\r?\n/).flatMap(splitDefines);
        if (lines.length) this.setValue('define', [...this.definitions(), ...lines].join('\n'));
    }

    updateMacro(index: number, name: string, value: string): void {
        const lines = this.definitions();
        if (!lines[index] || !name.trim()) return;
        lines[index] = name.trim() + (value ? `=${value}` : '');
        this.setValue('define', lines.join('\n'));
    }

    removeMacro(index: number): void {
        const lines = this.definitions();
        if (!lines[index]) return;
        lines.splice(index, 1);
        this.setValue('define', lines.join('\n'));
    }

    setValue(name: string, value: NativeValue): void {
        if (value === this.values[name]) return;
        this.draftReview.delete(name);
        this.values[name] = value;
        this.saveRetries = 0;
        this.edited();
    }

    revert(name: string): void {
        this.draftReview.delete(name);
        this.values[name] = this.baseline[name];
        this.edited();
    }

    revertAll(): void {
        this.draftReview.clear();
        this.values = { ...this.baseline };
        this.edited();
    }

    pasteDefines(name: string, pasted: string): string | undefined {
        if (!MACROS.includes(name as typeof MACROS[number])) return undefined;
        return definesForPaste(pasted);
    }

    /** Recompute derived state, persist the draft and schedule path previews. */
    private edited(autoSave = true): void {
        this.validationCache = undefined;
        if (this.projectState === 'current') this.result = undefined;
        this.refreshPathPreviews();
        // A changed project must stay editable.  Reloading automatically here
        // used to set the whole form inert before the host had confirmed the
        // reload, which left the page permanently locked when the host was busy
        // or the message was lost.  The banner now offers an explicit reload.
        this.persistDraft();
        const dirty = this.dirtyCount > 0 || this.pending?.action === 'save';
        if (dirty !== this.draftReportedDirty || this.pending?.action === 'save') {
            this.draftReportedDirty = dirty;
            this.post({ action: 'draftState', dirty });
        }
        this.scheduleSave(autoSave);
        this.onChange();
    }

    private scheduleSave(enabled: boolean, delay = autoSaveDelay): void {
        clearTimeout(this.saveTimer);
        if (enabled && this.settings && !this.saveDisabled && !this.draftReview.size) {
            this.saveTimer = setTimeout(() => { this.flushAutoSave(); }, delay);
        }
    }

    flushAutoSave(): boolean {
        return this.save(undefined, true);
    }

    /* ---------------------------------------------------- path previews */

    private refreshPathPreviews(): void {
        const paths: Record<string, string> = {};
        const nextKeys = new Map<string, string>();
        let changed = false;
        const previewNames = ['includePath', 'directory', ...[...this.nativeFields.values()]
            .filter(field => ['paths', 'directory', 'file'].includes(field.kind)).map(field => field.id)];
        for (const name of previewNames) {
            if (!Object.hasOwn(this.values, name)) continue;
            if (name === 'includePath' && !this.settings?.compiler) continue;
            if (name === 'directory' && !this.settings?.output) continue;
            const value = String(this.values[name] ?? '');
            const key = JSON.stringify([value, name === 'linkerFile' && this.useTargetMemory === true]);
            nextKeys.set(name, key);
            if (key !== this.previewKeys.get(name)) {
                delete this.previews[name];
                changed = true;
            }
            if (value.trim()) paths[name] = value;
        }
        if (!changed && nextKeys.size === this.previewKeys.size) return;
        this.previewKeys = nextKeys;
        const revision = ++this.previewRevision;
        clearTimeout(this.previewTimer);
        if (Object.keys(paths).length) {
            this.previewTimer = setTimeout(() =>
                this.post({ action: 'previewPaths', revision, paths, useTargetMemory: this.useTargetMemory }), 200);
        }
    }

    showPathPreviews(revision: number, fields: Record<string, PathPreviewEntry[]>): void {
        if (revision !== this.previewRevision) return;
        this.previews = fields ?? {};
        this.onChange();
    }

    /* -------------------------------------------------------------- save */

    valuesForSave(): Record<string, unknown> {
        const settings = this.settings!;
        const values = this.values;
        const compiler = settings.compiler ? {
            includePath: values.includePath === this.baseline.includePath ? settings.compiler.includePath : pathLines(String(values.includePath)).join(';'),
            define: serializeDefines(String(values.define), settings.compiler.define, String(this.baseline.define)),
            undefine: serializeDefines(String(values.undefine), settings.compiler.undefine, String(this.baseline.undefine)),
            misc: values.misc
        } : undefined;
        const output = settings.output ? { directory: values.directory, name: values.name, hex: values.hex } : undefined;
        const native = Object.fromEntries([...this.nativeFields].filter(([name]) => values[name] !== this.baseline[name])
            .map(([name, field]) => [name, field.kind === 'paths' ? pathLines(String(values[name])).join(';') : values[name]]));
        return { compiler, output, ...(Object.keys(native).length && { native }) };
    }

    save(focusId?: string, automatic = false): boolean {
        clearTimeout(this.saveTimer);
        if (!this.settings || this.saveDisabled || (automatic && this.draftReview.size)) return false;
        if (!automatic) this.saveRetries = 0;
        const issues = this.validate();
        if (issues.length) {
            const invalid = issues[0];
            // Jump to the offending field's tab before focusing it (the field
            // may live on a page that is not currently active).
            if (!automatic) {
                this.activeTab = this.tabOfField(invalid.name);
                this.focusRequest = { section: this.activeTab, field: invalid.name, focusTab: false };
            }
            this.result = { label: invalid.message, state: 'error' };
            this.onChange();
            return false;
        }
        this.pending = { action: 'save', focusId, draftKey: this.draftKey(), values: { ...this.values } };
        this.post({ action: 'save', ...this.valuesForSave() });
        this.onChange();
        return true;
    }

    tabOfField(name: string): SettingsTab {
        if (name === 'includePath') return 'paths';
        if (PATH_GROUPS[name] === 'output-paths') return 'output';
        if (COMPILER_NAMES.includes(name as typeof COMPILER_NAMES[number])) return 'compiler';
        if (this.compilerFields.some(field => field.id === name)) return 'compiler';
        if (OUTPUT_NAMES.includes(name as typeof OUTPUT_NAMES[number])) return 'output';
        const field = this.nativeFields.get(name);
        if (field && (this.settings?.native?.memory ?? []).some(group => group.fields.some(candidate => candidate.id === name))) return 'memory';
        if (field && (this.settings?.native?.commands ?? []).some(candidate => candidate.id === name)) return 'output';
        return 'paths';
    }

    reload(): void {
        if (this.pending) return;
        clearTimeout(this.saveTimer);
        this.pending = { action: 'reload', dirty: !!this.dirtyCount, draftKey: this.draftKey() };
        this.post({ action: 'reload', dirty: !!this.dirtyCount });
        this.onChange();
    }

    browse(name: string): void {
        const field = this.nativeFields.get(name);
        const list = name === 'includePath' ? !!this.settings?.compiler : field?.kind === 'paths';
        this.post({ action: 'browse', field: name, ...(list && { includePaths: String(this.values[name] ?? '') }) });
    }

    pathAction(action: 'copyPath' | 'revealPath', field: string, index: number): void {
        this.post({ action, field, index, revision: this.previewRevision });
    }

    /* -------------------------------------------------- host messages */

    handleMessage(data: Record<string, unknown>): void {
        switch (data.type) {
            case 'settings':
                this.load(data as unknown as SettingsData);
                return;
            case 'focusSettings': {
                if (!this.settings) return;
                const section = data.section === 'includePath' ? 'paths' : data.section as SettingsTab;
                if (section !== 'paths' && section !== 'memory') return;
                const focusIncludes = data.section === 'includePath' && !!this.settings.compiler;
                this.focusRequest = { section, field: focusIncludes ? 'includePath' : undefined, focusTab: !focusIncludes };
                this.activeTab = section;
                this.onChange();
                return;
            }
            case 'pathPreviews':
                if (this.settings) this.showPathPreviews(data.revision as number, data.fields as Record<string, PathPreviewEntry[]>);
                return;
            case 'result':
                this.handleResult(data);
                return;
            case 'projectState': {
                if (!this.settings) return;
                const state = data.state as ProjectState;
                if (this.projectState === state) return;
                const resumed = this.projectState === 'unavailable' && state === 'current';
                if (state === 'current' || (state === 'unavailable' && this.result?.label === this.text.settingsChanged)) {
                    this.result = undefined;
                }
                this.projectState = state;
                this.edited(resumed);
                return;
            }
            case 'reloadCancelled':
                if (this.pending?.action === 'reload') {
                    this.pending = undefined;
                    this.onChange();
                }
                return;
            case 'picked':
                this.handlePicked(data);
                return;
            default:
                return;
        }
    }

    private handleResult(data: Record<string, unknown>): void {
        if (!this.settings) return;
        if (data.success) {
            if (this.pending?.action !== 'save') return;
            const { focusId, draftKey: savedDraftKey, values: written } = this.pending;
            this.recordChange(data.settings as SettingsData);
            const subsequentEdits = Object.fromEntries(Object.entries(this.values).filter(([key, value]) => value !== written?.[key]));
            this.clearDraft(savedDraftKey);
            // Publish the rebased state even if the edits made during the save netted to zero.
            this.draftReportedDirty = undefined;
            this.load({ ...(data.settings as SettingsData), resetDraft: true }, subsequentEdits);
            if (focusId && this.activeTab === this.tabOfField(focusId)) this.focusRequest = { section: this.activeTab, field: focusId };
        } else {
            const retry = this.pending?.action === 'save' && !this.pending.undo && data.retry === true;
            if (data.conflict && this.projectState !== 'unavailable') this.projectState = 'changed';
            if (data.unavailable) this.projectState = 'unavailable';
            this.pending = undefined;
            if (typeof data.fieldId === 'string' && this.nativeFields.has(data.fieldId)) {
                this.activeTab = this.tabOfField(data.fieldId);
                this.focusRequest = { section: this.activeTab, field: data.fieldId };
            }
            this.edited(false);
            if (retry && this.saveRetries++ < maxAutoSaveRetries) this.scheduleSave(true, 1250);
        }
        const label = data.unavailable && data.label === this.text.settingsChanged ? '' : String(data.label ?? '');
        this.result = label ? { label, state: data.success ? 'success' : 'error' } : undefined;
        this.onChange();
    }

    private handlePicked(data: Record<string, unknown>): void {
        if (!this.settings || this.pending?.action === 'reload' || this.projectState === 'unavailable') return;
        const name = String(data.field ?? '');
        const kind = this.nativeFields.get(name)?.kind;
        if ((name === 'includePath' && this.settings.compiler) || kind === 'paths') {
            const current = String(this.values[name] ?? '');
            const paths = new Set(pathLines(current).map(pathKey));
            const additions: string[] = [];
            for (const path of Array.isArray(data.values) ? data.values : [data.value]) {
                if (typeof path !== 'string' || !path.trim() || paths.has(pathKey(path))) continue;
                paths.add(pathKey(path));
                additions.push(path);
            }
            if (!additions.length) return;
            this.values[name] = [current.replace(/\n+$/, ''), ...additions].filter(Boolean).join('\n');
        } else if ((name === 'directory' && this.settings.output) || kind === 'directory' || kind === 'file') {
            if (typeof data.value !== 'string' || this.values[name] === data.value) return;
            this.values[name] = data.value;
        } else {
            return;
        }
        this.draftReview.delete(name);
        this.saveRetries = 0;
        this.edited(false);
        this.flushAutoSave();
    }

    selectTab(tab: SettingsTab): void {
        if (!this.visibleTabs().includes(tab) || this.activeTab === tab) return;
        this.activeTab = tab;
        this.persistView();
        this.onChange();
    }

    dispose(): void {
        clearTimeout(this.previewTimer);
        clearTimeout(this.saveTimer);
    }
}
