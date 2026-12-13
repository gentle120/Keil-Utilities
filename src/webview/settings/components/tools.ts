import { html, nothing } from 'lit';
import type { NativeValue, SettingsController } from '../settings-controller.js';

const en = {
    compareTargets: 'Compare targets', previewFileOptions: 'Preview file options', history: 'Saved changes',
    empty: 'No saved changes', undo: 'Undo this save', unavailable: 'The saved values must match and the form must be clean.',
    favorites: 'Favorites', pin: 'Add to favorites', unpin: 'Remove from favorites',
    copyPath: 'Copy path', revealPath: 'Reveal in file manager', duplicate: 'Duplicate', up: 'Move up', down: 'Move down',
    remove: 'Remove', debug: 'Debug', speed: 'Speed', size: 'Size', presets: 'Optimization presets',
    table: 'Macro table', filter: 'Filter macros', name: 'Macro name', value: 'Value', paste: 'Paste definitions', add: 'Add macros'
};

const zh: typeof en = {
    compareTargets: '对比目标', previewFileOptions: '预览文件编译选项', history: '保存历史',
    empty: '暂无保存记录', undo: '撤销这次保存', unavailable: '当前值与保存记录一致且无未保存的修改时可撤销。',
    favorites: '常用配置', pin: '加入常用配置', unpin: '移出常用配置',
    copyPath: '复制路径', revealPath: '在文件管理器中显示', duplicate: '重复', up: '上移', down: '下移',
    remove: '移除', debug: '调试', speed: '速度优先', size: '体积优先', presets: '优化预设',
    table: '宏定义表', filter: '筛选宏定义', name: '宏名称', value: '值', paste: '粘贴宏定义', add: '添加宏'
};

export const toolsText = (c: SettingsController) => c.settings?.language === 'zh-CN' ? zh : en;

export function pathActions(c: SettingsController, field: string, index = 0) {
    const t = toolsText(c);
    const preview = c.previews[field]?.[index];
    if (field !== 'project' && !preview) return nothing;
    return html`<span class="path-actions">
        ${(['copyPath', 'revealPath'] as const).map(action => html`
            <button type="button" class="icon-button" data-action=${action} title=${t[action]} aria-label=${t[action]}
                ?disabled=${c.projectState !== 'current' || (action === 'revealPath' && !!preview && (!preview.resolved || !!preview.status))}
                @click=${() => c.pathAction(action, field, index)}>
                <span class="codicon codicon-${action === 'copyPath' ? 'copy' : 'folder-opened'}" aria-hidden="true"></span>
            </button>`)}
    </span>`;
}

export function changeHistory(c: SettingsController) {
    const t = toolsText(c);
    const display = (id: string, value: NativeValue) => {
        const field = c.nativeFields.get(id);
        if (field?.choices) return c.fieldDisplay(field, value);
        if (typeof value === 'boolean') return c.text[value ? 'yes' : 'no'];
        return value || '—';
    };
    return html`<section class="settings-history" aria-label=${t.history}>
        ${!c.history.length ? html`<p class="hint">${t.empty}</p>` : nothing}
        ${c.history.map(change => html`<div class="history-entry">
            <div class="history-heading">
                <time>${new Date(change.savedAt).toLocaleString(c.settings?.language)}</time>
                <button class="secondary" type="button" ?disabled=${!c.canUndo(change)}
                    title=${c.canUndo(change) ? t.undo : t.unavailable} @click=${() => c.undo(change)}>
                    <span class="codicon codicon-discard" aria-hidden="true"></span>${t.undo}
                </button>
            </div>
            ${change.fields.map(({ id, before, after }) => html`
                <div class="history-field">
                    <span>${c.fieldLabel(id)}</span><del>${display(id, before)}</del>
                    <span class="codicon codicon-arrow-right" aria-hidden="true"></span><ins>${display(id, after)}</ins>
                </div>`)}
        </div>`)}
    </section>`;
}
