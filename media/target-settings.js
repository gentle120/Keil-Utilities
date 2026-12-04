(() => {
    const api = acquireVsCodeApi();
    const get = id => document.getElementById(id);
    const form = document.querySelector('form');
    const input = name => form.elements.namedItem(name);
    const tabs = [...form.querySelectorAll('[role="tab"]')];
    const compilerNames = ['includePath', 'define', 'undefine', 'misc'];
    const outputNames = ['directory', 'name', 'hex'];
    const macros = ['define', 'undefine'];
    const pathGroups = {
        assemblerIncludePath: 'search-paths', libraryPath: 'search-paths', listingDirectory: 'output-paths'
    };
    const memorySections = ['internalRom', 'internalRam', 'externalRom', 'externalRam', 'internalMemory', 'externalMemory'];
    const DRAFT_PREFIX = 'keilUtility.targetSettings.draft.';
    const DRAFT_VERSION = 1;
    const MAX_DRAFT_CHARS = 262144;
    const MAX_DRAFT_FIELDS = 256;
    const MAX_DRAFTS = 24;
    const MAX_DRAFT_FIELD_CHARS = 65536;
    const pathLines = value => value.split(/[\r\n;]+/).map(part => part.trim()).filter(Boolean);
    const fieldValue = name => input(name).type === 'checkbox' ? input(name).checked : input(name).value;
    const nativeFields = new Map();
    let settings;
    let baseline;
    let pending;
    let projectState = 'current';
    let activeTab;
    let previewRevision = 0;
    let previewTimer;
    let previewKeys = new Map();

    function normalizeProjectPath(value) {
        const path = String(value ?? '').trim();
        if (/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path)) {
            const unc = /^(?:\\\\|\/\/)/.test(path);
            const collapsed = path.replace(/\//g, '\\').replace(/\\+/g, '\\');
            const normalized = `${unc ? '\\\\' : ''}${unc ? collapsed.replace(/^\\/, '') : collapsed}`;
            return normalized.replace(/\\+$/, '').toLowerCase();
        }
        const absolute = path.startsWith('/');
        const parts = [];
        for (const part of path.split('/')) {
            if (!part || part === '.') continue;
            if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
            else if (part !== '..' || !absolute) parts.push(part);
        }
        return `${absolute ? '/' : ''}${parts.join('/')}` || (absolute ? '/' : '.');
    }

    function draftIdentity(data = settings) {
        return data ? JSON.stringify([normalizeProjectPath(data.path), String(data.name ?? '')]) : '';
    }

    function draftKey(identity = draftIdentity()) {
        return identity ? `${DRAFT_PREFIX}${encodeURIComponent(identity)}` : '';
    }

    function clearDraft(key = draftKey()) {
        if (!key) return;
        try {
            localStorage.removeItem(key);
        } catch {
            // Storage can be unavailable in restricted webview contexts.
        }
    }

    function pruneDrafts(keepKey) {
        try {
            const entries = [];
            for (let index = 0; index < localStorage.length; index++) {
                const key = localStorage.key(index);
                if (!key?.startsWith(DRAFT_PREFIX)) continue;
                let savedAt = 0;
                const raw = localStorage.getItem(key);
                if (raw && raw.length <= MAX_DRAFT_CHARS) {
                    try {
                        const value = JSON.parse(raw);
                        if (value.version === DRAFT_VERSION && Number.isFinite(value.savedAt)) savedAt = value.savedAt;
                    } catch {
                        clearDraft(key);
                        index--;
                        continue;
                    }
                } else {
                    clearDraft(key);
                    index--;
                    continue;
                }
                entries.push({ key, savedAt });
            }
            entries.sort((left, right) => left.savedAt - right.savedAt);
            while (entries.length > MAX_DRAFTS) {
                const oldestIndex = entries.findIndex(entry => entry.key !== keepKey);
                if (oldestIndex < 0) break;
                clearDraft(entries.splice(oldestIndex, 1)[0].key);
            }
        } catch {
            // Storage can be unavailable in restricted webview contexts.
        }
    }

    function readDraft() {
        const identity = draftIdentity();
        const key = draftKey(identity);
        if (!key) return undefined;
        try {
            const raw = localStorage.getItem(key);
            if (!raw) return undefined;
            if (raw.length > MAX_DRAFT_CHARS) {
                clearDraft(key);
                return undefined;
            }
            const entry = JSON.parse(raw);
            const values = entry?.values;
            if (entry?.version !== DRAFT_VERSION || entry.identity !== identity || !values ||
                typeof values !== 'object' || Array.isArray(values)) {
                clearDraft(key);
                return undefined;
            }
            const entries = Object.entries(values);
            if (entries.length > MAX_DRAFT_FIELDS || entries.some(([name, value]) =>
                !name || name.length > 256 || (typeof value !== 'string' && typeof value !== 'boolean') ||
                (typeof value === 'string' && value.length > MAX_DRAFT_FIELD_CHARS))) {
                clearDraft(key);
                return undefined;
            }
            return values;
        } catch {
            clearDraft(key);
            return undefined;
        }
    }

    function restoreDraft() {
        const saved = readDraft();
        if (!saved) return false;
        const current = currentValues();
        let restored = 0;
        for (const [name, value] of Object.entries(saved)) {
            if (!Object.hasOwn(current, name) || typeof value !== typeof current[name]) continue;
            setValue(name, value);
            restored++;
        }
        if (!restored) clearDraft();
        return restored > 0;
    }

    function persistDraft() {
        if (!settings || !baseline) return;
        const values = currentValues();
        if (!Object.entries(values).some(([name, value]) => value !== baseline[name])) {
            clearDraft();
            return;
        }
        const identity = draftIdentity();
        const key = draftKey(identity);
        const serialized = JSON.stringify({ version: DRAFT_VERSION, identity, savedAt: Date.now(), values });
        if (!key || serialized.length > MAX_DRAFT_CHARS ||
            Object.entries(values).some(([, value]) => typeof value === 'string' && value.length > MAX_DRAFT_FIELD_CHARS)) {
            clearDraft(key);
            return;
        }
        try {
            localStorage.setItem(key, serialized);
            pruneDrafts(key);
        } catch {
            clearDraft(key);
        }
    }

    function selectTab(tab, focus = false) {
        if (!tab || tab.hidden) return;
        const changed = activeTab !== tab;
        activeTab = tab;
        for (const item of tabs) {
            const selected = item === tab;
            item.setAttribute('aria-selected', String(selected));
            item.classList.toggle('ku-tab-active', selected);
            item.tabIndex = selected ? 0 : -1;
            get(item.getAttribute('aria-controls')).hidden = !selected;
        }
        if (changed) form.querySelector('.settings-scroll').scrollTop = 0;
        if (focus) tab.focus();
    }

    for (const tab of tabs) tab.addEventListener('click', () => selectTab(tab));
    form.querySelector('[role="tablist"]').addEventListener('keydown', event => {
        const visible = tabs.filter(tab => !tab.hidden);
        const index = visible.indexOf(event.target);
        const offset = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        const next = event.key === 'Home' ? visible[0] : event.key === 'End' ? visible.at(-1)
            : offset && visible[(index + offset + visible.length) % visible.length];
        if (!next) return;
        event.preventDefault();
        selectTab(next, true);
    });

    function fitPaths() {
        const paths = input('includePath');
        paths.rows = Math.min(8, Math.max(3, paths.value.split('\n').length));
    }

    function setValue(name, value) {
        if (input(name).type === 'checkbox') input(name).checked = value;
        else input(name).value = value;
    }

    function currentValues() {
        const values = {};
        const names = [...(settings.compiler ? compilerNames : []), ...(settings.output ? outputNames : []), ...nativeFields.keys()];
        for (const name of names) values[name] = fieldValue(name);
        return values;
    }

    function validateNative() {
        const values = currentValues();
        const issues = [];
        for (const [id, field] of nativeFields) {
            const control = input(id);
            const wrapper = control.closest('[data-field]');
            const changed = values[id] !== baseline[id];
            let reason;
            if (changed) {
                const value = values[id];
                if (typeof value !== typeof field.value) {
                    reason = settings.text.nativeOptionInvalid;
                } else if (typeof value === 'string' && field.kind === 'address' &&
                    (!/^(?:0x[0-9a-f]+|\d+)$/i.test(value.trim()) || !Number.isFinite(Number(value)) || Number(value) > 0xFFFFFFFF)) {
                    reason = settings.text.nativeAddressInvalid;
                } else if (typeof value === 'string' && field.choices &&
                    !field.choices.some(choice => choice.value === value.trim())) {
                    const choices = field.choices.map(choice => choice.label).join(', ');
                    reason = `${settings.text.nativeOptionInvalid}${choices ? ` (${choices})` : ''}`;
                } else if (typeof value === 'string' && (field.kind === 'paths'
                    ? pathLines(value).some(path => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(path))
                    : /[\u0000-\u001f\u007f]/.test(value))) {
                    reason = settings.text.nativeOptionInvalid;
                }
            }
            let error = wrapper.querySelector('.field-error');
            if (reason) {
                if (!error) {
                    error = append(wrapper, 'p', 'field-error');
                    error.id = `${id}-error`;
                    error.setAttribute('role', 'alert');
                }
                const label = [field.region, settings.text[field.label] ?? field.label].filter(Boolean).join(' ');
                error.textContent = `${label}: ${reason}`;
                error.hidden = false;
                control.setAttribute('aria-invalid', 'true');
                const descriptions = new Set((control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean));
                descriptions.add(error.id);
                control.setAttribute('aria-describedby', [...descriptions].join(' '));
                issues.push({ control, message: error.textContent });
            } else {
                if (error) error.hidden = true;
                control.removeAttribute('aria-invalid');
                const descriptions = (control.getAttribute('aria-describedby') ?? '').split(/\s+/)
                    .filter(value => value && value !== error?.id);
                if (descriptions.length) control.setAttribute('aria-describedby', descriptions.join(' '));
                else control.removeAttribute('aria-describedby');
            }
        }
        return issues;
    }

    function focusNativeField(control) {
        const section = control.closest('[role="tabpanel"]');
        const tab = section && get(`${section.id}-tab`);
        if (tab) selectTab(tab);
        (control.disabled && input('useTargetMemory') ? input('useTargetMemory') : control).focus();
    }

    function update() {
        const values = currentValues();
        const diskChanged = projectState === 'changed';
        const unavailable = projectState === 'unavailable';
        let count = 0;
        for (const field of form.querySelectorAll('[data-field]')) {
            const name = field.dataset.field;
            const modified = values[name] !== baseline[name];
            field.toggleAttribute('data-modified', modified);
            field.querySelector('.field-revert').hidden = !modified;
            if (modified) count++;
        }
        if (diskChanged && !count && !pending) {
            pending = { action: 'reload', draftKey: draftKey() };
            api.postMessage({ action: 'reload' });
        }
        form.inert = !!pending;
        get('save').hidden = true;
        get('save').disabled = !!pending || diskChanged || unavailable || !count;
        if (count && !pending && !diskChanged && !unavailable) scheduleAutoSave();
        get('revert-all').disabled = !!pending || !count;
        get('reload').disabled = !!pending;
        get('disk-change').hidden = !unavailable && (!diskChanged || !count);
        const notice = unavailable ? settings.text.settingsChanged : settings.text.settingsDiskChanged;
        const message = get('disk-change-message');
        if (message.textContent !== notice) message.textContent = notice;
        get('dirty').hidden = !count;
        get('dirty').textContent = count ? settings.text.unsavedCount.replace('{0}', String(count)) : '';
        if (settings) {
            const status = get('settings-status');
            status.hidden = false;
            status.className = `status ${pending ? 'status-info' : diskChanged || unavailable || count ? 'status-warning' : 'status-success'}`;
            status.textContent = pending ? settings.text.settingsSaving : diskChanged || unavailable ? settings.text.settingsDiskChanged
                : count ? settings.text.settingsUnsaved : settings.text.settingsReady;
        }
        persistDraft();
    }

    let autoTimer;
    function scheduleAutoSave() {
        if (window.__KU_DISABLE_AUTOSAVE__) return;
        clearTimeout(autoTimer);
        autoTimer = setTimeout(() => {
            if (settings && !get('save').disabled) form.requestSubmit();
        }, 800);
    }

    function edited() {
        if (projectState === 'current') get('result').textContent = '';
        fitPaths();
        const useTargetMemory = renderLinkerSource();
        refreshPathPreviews(useTargetMemory);
        validateNative();
        update();
    }

    function append(parent, tag, className) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        parent.append(element);
        return element;
    }

    function renderLinkerSource() {
        const enabled = settings.product === 'ARM' && nativeFields.has('useTargetMemory');
        const useTargetMemory = enabled ? fieldValue('useTargetMemory') : undefined;
        const scatter = enabled && nativeFields.has('linkerFile') ? fieldValue('linkerFile').trim() : '';
        const mode = useTargetMemory ? 'linkerTargetLayout' : scatter ? 'scatterFile' : 'linkerOptionsNoScatter';
        for (const summary of form.querySelectorAll('[data-linker-summary]')) {
            const onMemoryTab = summary.dataset.linkerSummary === 'paths';
            summary.hidden = !enabled || (onMemoryTab && useTargetMemory);
            const modeLabel = summary.querySelector('[data-linker-mode]');
            const label = enabled ? settings.text[mode] : '';
            if (modeLabel.textContent !== label) modeLabel.textContent = label;
            const file = summary.querySelector('[data-linker-path]');
            if (file) {
                const configured = enabled && useTargetMemory === false ? scatter : '';
                file.hidden = !configured;
                if (file.textContent !== configured) file.textContent = configured;
            }
        }
        if (enabled && nativeFields.has('linkerFile')) {
            const wrapper = input('linkerFile').closest('[data-field]');
            wrapper.toggleAttribute('data-inactive', useTargetMemory);
            wrapper.querySelector('.inactive-note').hidden = !useTargetMemory;
            input('linkerFile').disabled = useTargetMemory;
            wrapper.querySelector('[data-browse]').disabled = useTargetMemory;
        }
        const inactiveMemory = enabled && !useTargetMemory;
        get('target-memory-inactive').hidden = !inactiveMemory;
        get('memory-fields').toggleAttribute('data-inactive', inactiveMemory);
        for (const control of get('memory-fields').querySelectorAll('input, select')) {
            control.disabled = inactiveMemory;
        }
        if (nativeFields.has('memoryStartup')) {
            const startup = input('memoryStartup');
            startup.disabled = inactiveMemory;
            startup.closest('[data-field]').toggleAttribute('data-inactive', inactiveMemory);
        }
        return useTargetMemory;
    }

    function refreshPathPreviews(useTargetMemory) {
        const paths = {};
        const nextKeys = new Map();
        let changed = false;
        for (const node of form.querySelectorAll('[data-path-preview]')) {
            const name = node.dataset.pathPreview;
            const value = fieldValue(name);
            if (node.closest('[data-field]').hidden) continue;
            const key = JSON.stringify([value, name === 'linkerFile' && useTargetMemory === true]);
            nextKeys.set(name, key);
            if (key !== previewKeys.get(name)) {
                node.hidden = true;
                node.replaceChildren();
                changed = true;
            }
            if (value.trim()) paths[name] = value;
        }
        if (!changed && nextKeys.size === previewKeys.size) return;
        previewKeys = nextKeys;
        const revision = ++previewRevision;
        clearTimeout(previewTimer);
        if (Object.keys(paths).length) {
            previewTimer = setTimeout(() => api.postMessage({ action: 'previewPaths', revision, paths, useTargetMemory }), 200);
        }
    }

    function showPathPreviews(fields) {
        for (const node of form.querySelectorAll('[data-path-preview]')) {
            const entries = fields?.[node.dataset.pathPreview];
            const expanded = node.querySelector('details')?.open ?? false;
            node.replaceChildren();
            node.hidden = !entries?.length;
            if (node.hidden) continue;

            const list = input(node.dataset.pathPreview).matches('textarea');
            const problems = entries.filter(entry => entry.status);
            const resolutions = entries.filter(entry => entry.resolved &&
                (list ? !entry.status : entry.resolved !== entry.configured));
            if (problems.length) {
                const notices = append(node, 'ul', 'path-resolutions');
                for (const entry of problems) {
                    const row = append(notices, 'li');
                    if (list) append(row, 'code').textContent = entry.resolved ?? entry.configured;
                    const status = append(row, 'span', `path-status ${entry.status}`);
                    status.textContent = settings.text[entry.status === 'missing' ? 'pathMissing' : 'pathUnchecked'];
                }
            }
            if (resolutions.length) {
                const details = append(node, 'details', 'path-details');
                details.open = expanded;
                append(details, 'summary', 'context-label').textContent = settings.text.pathResolved;
                const resolved = append(details, 'ul', 'path-resolutions');
                for (const entry of resolutions) {
                    append(append(resolved, 'li'), 'code').textContent = entry.resolved;
                }
            }
            node.hidden = !problems.length && !resolutions.length;
        }
    }

    function renderField(parent, field, region) {
        const { id, label, kind, value, choices } = field;
        nativeFields.set(id, { ...field, ...(region && { region }) });
        const wrapper = append(parent, 'div', region ? 'field memory-field' : 'field');
        wrapper.dataset.field = id;
        const heading = append(wrapper, 'div', 'field-heading');
        const boolean = kind === 'boolean';
        const control = document.createElement(choices ? 'select' : kind === 'paths' ? 'textarea' : 'input');
        control.id = control.name = id;
        control.spellcheck = false;
        if (boolean) control.type = 'checkbox';
        const labelParent = boolean && !region ? append(heading, 'div', 'check') : heading;
        if (boolean && !region) labelParent.append(control);
        const name = append(labelParent, 'label');
        name.htmlFor = id;
        name.textContent = settings.text[label];
        if (region) control.setAttribute('aria-label', `${region} ${name.textContent}`);
        const revert = append(heading, 'button', 'icon-button field-revert');
        revert.type = 'button';
        revert.hidden = true;
        revert.dataset.tip = 'revert';
        append(revert, 'i', 'undo-icon').setAttribute('aria-hidden', 'true');
        if (boolean) {
            control.checked = value;
            if (region) wrapper.append(control);
            return;
        }
        const isPath = ['paths', 'directory', 'file'].includes(kind);
        if (kind === 'address') {
            control.setAttribute('aria-describedby', 'memory-hint');
        }
        if (choices) {
            for (const choice of choices) control.add(new Option(choice.label, choice.value));
            if (!choices.some(choice => choice.value === value)) control.add(new Option(value, value));
        }
        if (kind === 'paths') {
            control.rows = 2;
            control.wrap = 'off';
        }
        control.value = kind === 'paths' ? pathLines(value).join('\n') : value;
        const location = isPath ? append(wrapper, 'div', `path-control${kind === 'paths' ? ' path-list' : ''}`) : wrapper;
        location.append(control);
        if (isPath) {
            const button = append(location, 'button', 'icon-button path-browse');
            button.type = 'button';
            button.dataset.browse = id;
            const list = kind === 'paths';
            append(button, 'i', list ? 'folder-plus-icon' : 'folder-open-icon').setAttribute('aria-hidden', 'true');
            const preview = append(wrapper, 'div', 'path-preview');
            preview.id = `${id}-preview`;
            preview.dataset.pathPreview = id;
            preview.hidden = true;
            control.setAttribute('aria-describedby', preview.id);
            if (id === 'linkerFile' && settings.product === 'ARM') {
                const note = append(wrapper, 'p', 'inactive-note');
                note.hidden = true;
                note.textContent = settings.text.linkerInactiveScatter;
            }
        }
    }

    function renderNative(data) {
        const paths = data?.paths ?? [];
        const memory = data?.memory ?? [];
        const commands = data?.commands ?? [];
        const pathGroupsElements = ['search-paths', 'linker-paths'].map(get);
        const memoryFields = get('memory-fields');
        const memoryOptions = get('memory-options');
        for (const group of [...pathGroupsElements, get('output-paths')]) group.replaceChildren();
        memoryFields.replaceChildren();
        memoryOptions.replaceChildren();
        nativeFields.clear();
        for (const field of paths) renderField(get(pathGroups[field.id] ?? 'linker-paths'), field);
        for (const group of pathGroupsElements) {
            const wrapper = group.closest('.settings-group');
            wrapper.hidden = !wrapper.querySelector('[data-field]:not([hidden])');
        }
        const regions = memory.filter(group => group.name);
        for (const group of memory.filter(group => !group.name)) {
            for (const field of group.fields) renderField(memoryOptions, field);
        }
        const commandHost = get('build-commands');
        commandHost.replaceChildren();
        for (const field of commands) renderField(commandHost, field);
        get('memory-hint').hidden = !regions.length;
        if (regions.length) renderMemoryTable(memoryFields, regions);
    }

    function renderMemoryTable(parent, regions) {
        const columns = ['memoryStart', 'memorySize', 'memoryEnabled', 'memoryNoInit', 'memoryType']
            .filter(label => regions.some(region => region.fields.some(field => field.label === label)));
        const table = append(parent, 'table', 'memory-table');
        table.setAttribute('role', 'table');
        table.setAttribute('aria-labelledby', 'memory-tab');
        const header = append(table, 'thead');
        header.setAttribute('role', 'rowgroup');
        const head = append(header, 'tr');
        head.setAttribute('role', 'row');
        for (const label of ['memoryRegion', ...columns]) {
            const heading = append(head, 'th');
            heading.scope = 'col';
            heading.setAttribute('role', 'columnheader');
            if (label === 'memoryEnabled' || label === 'memoryNoInit') heading.className = 'memory-toggle';
            if (label === 'memoryType') heading.className = 'memory-type';
            heading.textContent = settings.text[label];
        }
        for (const section of memorySections) {
            const members = regions.filter(region => region.section === section);
            if (members.length) renderMemorySection(table, section, members, columns);
        }
    }

    function renderMemorySection(parent, section, regions, columns) {
        const body = append(parent, 'tbody');
        body.setAttribute('role', 'rowgroup');
        const sectionRow = append(body, 'tr', 'memory-section');
        sectionRow.setAttribute('role', 'row');
        const sectionName = append(sectionRow, 'th');
        sectionName.colSpan = columns.length + 1;
        sectionName.scope = 'rowgroup';
        sectionName.setAttribute('role', 'rowheader');
        sectionName.textContent = settings.text[section];
        for (const region of regions) {
            const row = append(body, 'tr');
            row.setAttribute('role', 'row');
            const name = append(row, 'th');
            name.scope = 'row';
            name.setAttribute('role', 'rowheader');
            name.textContent = region.name;
            for (const label of columns) {
                const field = region.fields.find(field => field.label === label);
                const cell = append(row, 'td');
                cell.setAttribute('role', 'cell');
                if (field) {
                    if (field.kind === 'address') cell.className = 'memory-address';
                    if (field.kind === 'boolean') cell.className = 'memory-toggle';
                    renderField(cell, field, region.name);
                } else {
                    cell.className = 'memory-empty';
                }
            }
        }
    }

    function load(data) {
        const key = draftKey(draftIdentity(data));
        const discardDraft = data.resetDraft === true ||
            (pending?.action === 'reload' && pending.draftKey === key);
        if (discardDraft) clearDraft(key);
        settings = data;
        previewKeys = new Map();
        clearTimeout(previewTimer);
        previewRevision++;
        document.documentElement.lang = data.language;
        for (const element of document.querySelectorAll('[data-text]')) {
            element.textContent = data.text[element.dataset.text];
        }
        for (const element of document.querySelectorAll('[data-aria]')) {
            element.setAttribute('aria-label', data.text[element.dataset.aria]);
        }
        get('project').textContent = data.project;
        get('project').title = data.path;
        get('target').textContent = data.text.targetSettings;
        get('metadata').textContent = [data.name, data.device, data.toolchain].filter(Boolean).join(' \u00b7 ');
        get('compiler-tab').hidden = !data.compiler;
        get('output-tab').hidden = !data.output;
        get('memory-tab').hidden = !data.native?.memory.length;
        input('includePath').closest('[data-field]').hidden = !data.compiler;
        for (const name of compilerNames) setValue(name, data.compiler?.[name] ?? '');
        for (const name of macros) setValue(name, settingsText.splitDefines(fieldValue(name)).join('\n'));
        setValue('includePath', pathLines(fieldValue('includePath')).join('\n'));
        for (const name of outputNames) setValue(name, data.output?.[name] ?? (name === 'hex' ? false : ''));
        renderNative(data.native);
        get('paths-tab').hidden = !get('paths').querySelector('.settings-group:not([hidden])');
        for (const button of form.querySelectorAll('[data-tip], [data-browse]')) {
            if (button.dataset.tip) {
                button.title = data.text[button.dataset.tip];
            } else {
                const field = input(button.dataset.browse);
                const action = field.matches('textarea') ? 'addFolder' : 'browse';
                button.title = `${data.text[action]} (${field.labels[0].textContent})`;
            }
            button.setAttribute('aria-label', button.title);
        }
        input('name').required = !!data.output;
        baseline = currentValues();
        if (!discardDraft) restoreDraft();
        pending = undefined;
        projectState = 'current';
        document.querySelector('main').hidden = false;
        selectTab(activeTab && !activeTab.hidden ? activeTab : tabs.find(tab => !tab.hidden));
        edited();
    }

    function valuesForSave() {
        const values = currentValues();
        const compiler = settings.compiler ? {
            includePath: values.includePath === baseline.includePath ? settings.compiler.includePath : pathLines(values.includePath).join(';'),
            define: settingsText.serializeDefines(values.define, settings.compiler.define, baseline.define),
            undefine: settingsText.serializeDefines(values.undefine, settings.compiler.undefine, baseline.undefine),
            misc: values.misc
        } : undefined;
        const output = settings.output ? { directory: values.directory, name: values.name, hex: values.hex } : undefined;
        const native = Object.fromEntries([...nativeFields].filter(([name]) => values[name] !== baseline[name])
            .map(([name, field]) => [name, field.kind === 'paths' ? pathLines(values[name]).join(';') : values[name]]));
        return { compiler, output, ...(Object.keys(native).length && { native }) };
    }

    window.addEventListener('message', ({ data }) => {
        if (data?.type === 'settings') {
            load(data);
        } else if (!settings) {
            return;
        } else if (data.type === 'focusSettings') {
            const section = data.section === 'includePath' ? 'paths' : data.section;
            if (section !== 'paths' && section !== 'memory') return;
            const focusIncludes = data.section === 'includePath' && !!settings.compiler;
            selectTab(get(`${section}-tab`), !focusIncludes);
            if (focusIncludes) input('includePath').focus();
        } else if (data.type === 'pathPreviews' && data.revision === previewRevision) {
            showPathPreviews(data.fields);
        } else if (data?.type === 'result') {
            if (data.success) {
                if (pending?.action !== 'save') return;
                const { focusId, draftKey: savedDraftKey } = pending;
                clearDraft(savedDraftKey);
                load({ ...data.settings, resetDraft: true });
                if (focusId) get(focusId)?.focus({ preventScroll: true });
            } else {
                if (data.conflict && projectState !== 'unavailable') projectState = 'changed';
                if (data.unavailable) projectState = 'unavailable';
                pending = undefined;
                update();
                if (typeof data.fieldId === 'string' && nativeFields.has(data.fieldId)) {
                    focusNativeField(input(data.fieldId));
                }
            }
            get('result').textContent = data.unavailable && data.label === settings.text.settingsChanged ? '' : data.label;
            get('result').dataset.state = data.success ? 'success' : 'error';
        } else if (data.type === 'projectState') {
            if (projectState !== data.state && (data.state === 'current' ||
                (data.state === 'unavailable' && get('result').textContent === settings.text.settingsChanged))) {
                get('result').textContent = '';
            }
            projectState = data.state;
            update();
        } else if (data?.type === 'reloadCancelled' && pending?.action === 'reload') {
            pending = undefined;
            update();
        } else if (data?.type === 'picked' && !pending && projectState !== 'unavailable' && typeof data.value === 'string') {
            const kind = nativeFields.get(data.field)?.kind;
            if ((data.field === 'includePath' && settings.compiler) || kind === 'paths') {
                const paths = pathLines(fieldValue(data.field));
                if (paths.includes(data.value)) return;
                const current = fieldValue(data.field);
                setValue(data.field, current && !current.endsWith('\n') ? `${current}\n${data.value}` : current + data.value);
            } else if ((data.field === 'directory' && settings.output) || kind === 'directory' || kind === 'file') {
                setValue(data.field, data.value);
            } else {
                return;
            }
            edited();
        }
    });

    for (const name of macros) {
        const field = input(name);
        field.addEventListener('paste', event => {
            const pasted = settingsText.definesForPaste(event.clipboardData?.getData('text/plain') ?? '');
            if (pasted === undefined) return;
            event.preventDefault();
            field.setRangeText(pasted, field.selectionStart, field.selectionEnd, 'end');
            edited();
        });
    }
    form.addEventListener('click', event => {
        const jump = event.target.closest('[data-settings-section]');
        if (jump) {
            const target = jump.dataset.settingsTarget && get(jump.dataset.settingsTarget);
            selectTab(get(`${jump.dataset.settingsSection}-tab`), !target);
            target?.focus();
        }
        if (event.target.closest('.field-revert')) {
            const name = event.target.closest('[data-field]').dataset.field;
            setValue(name, baseline[name]);
            input(name).focus();
            edited();
        }
        const browse = event.target.closest('[data-browse]');
        if (browse) {
            const field = browse.dataset.browse;
            const list = field === 'includePath' || nativeFields.get(field)?.kind === 'paths';
            api.postMessage({ action: 'browse', field, ...(list && { includePaths: fieldValue(field) }) });
        }
    });
    get('revert-all').addEventListener('click', () => {
        const first = activeTab && get(activeTab.getAttribute('aria-controls')).querySelector('[data-modified]');
        for (const [name, value] of Object.entries(baseline)) setValue(name, value);
        if (first) input(first.dataset.field).focus();
        edited();
    });
    get('reload').addEventListener('click', () => {
        if (pending) return;
        const dirty = !get('dirty').hidden;
        pending = { action: 'reload', dirty, draftKey: draftKey() };
        update();
        api.postMessage({ action: 'reload', dirty });
    });
    form.addEventListener('input', edited);
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (!settings || get('save').disabled) return;
        const invalid = form.querySelector(':invalid:not(form)');
        if (invalid) {
            const section = invalid.closest('section');
            if (section) selectTab(get(`${section.id}-tab`));
            invalid.reportValidity();
            return;
        }
        const nativeErrors = validateNative();
        if (nativeErrors.length) {
            const invalid = nativeErrors[0];
            focusNativeField(invalid.control);
            get('result').textContent = invalid.message;
            get('result').dataset.state = 'error';
            return;
        }
        const message = { action: 'save', ...valuesForSave() };
        pending = { action: 'save', focusId: document.activeElement?.id, draftKey: draftKey() };
        update();
        api.postMessage(message);
    });
    document.addEventListener('keydown', event => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
            event.preventDefault();
            if (settings && !get('save').disabled) form.requestSubmit();
        }
    });
    api.postMessage({ action: 'ready' });
})();
