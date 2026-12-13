const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const commands = new Set(manifest.contributes.commands.map(entry => entry.command));
const menus = manifest.contributes.menus;

const submenus = new Set((manifest.contributes.submenus ?? []).map(entry => entry.id));

test('compiler preview is available from the editor only with an active project', () => {
    const item = menus['editor/context']?.find(entry => entry.command === 'keilUtility.previewFileOptions');
    assert.match(item?.when ?? '', /keilUtility\.hasProject/);
    assert.match(item.when, /editorLangId/);
});

test('every contributed menu entry points at a registered command or submenu', () => {
    const missing = [];
    for (const [location, entries] of Object.entries(menus)) {
        for (const entry of entries) {
            if (entry.submenu) {
                if (!submenus.has(entry.submenu)) missing.push(`${location}: submenu ${entry.submenu}`);
            } else if (!commands.has(entry.command)) {
                missing.push(`${location}: ${entry.command}`);
            }
        }
    }
    assert.deepEqual(missing, []);
});

test('every keybinding points at a registered command', () => {
    const missing = (manifest.contributes.keybindings ?? [])
        .filter(entry => !commands.has(entry.command))
        .map(entry => `${entry.key}: ${entry.command}`);
    assert.deepEqual(missing, []);
});

test('the editor flash button and shortcut both offer direct Flash, not a build command', () => {
    const button = menus['editor/title'].find(entry => entry.group === 'navigation@11');
    const shortcut = manifest.contributes.keybindings.find(entry => entry.key === 'ctrl+alt+f');
    assert.ok(button && shortcut);
    assert.equal(button.command, shortcut.command);
    const flash = manifest.contributes.commands.find(entry => entry.command === button.command);
    for (const [suffix, title] of [['', 'Flash'], ['.zh-CN', '烧录']]) {
        const translations = JSON.parse(fs.readFileSync(path.join(__dirname, '..', `package.nls${suffix}.json`), 'utf8'));
        assert.equal(translations[flash.title.slice(1, -1)], title);
    }
    // The native Flash command keeps the palette label; the toolbar command uses a different profile.
    assert.equal(menus.commandPalette.find(entry => entry.command === button.command)?.when, 'false');
});

test('source-context menus only target the activeProject view', () => {
    const contextEntries = menus['view/item/context'] ?? [];
    const sourceEntries = contextEntries.filter(entry => /viewItem =~ \/\^source|viewItem == source/.test(entry.when ?? ''));
    assert.ok(sourceEntries.length > 0);
    for (const entry of sourceEntries) {
        assert.match(entry.when, /view == keilUtility\.activeProject/);
    }
});

test('dependency lookup uses the clicked tree node even with an unrelated active editor', () => {
    const entry = menus['view/item/context'].find(item => item.command === 'keilUtility.sourceDependencies');
    assert.match(entry.when, /keilUtility\.hasArmTarget/);
    assert.doesNotMatch(entry.when, /resourceExtname|editorLangId/);
    const kind = new RegExp(entry.when.split('/')[1]);
    for (const item of ['sourceFile', 'sourceFileProtected', 'rteFile']) assert(kind.test(item));
    for (const item of ['sourceDirectory', 'sourceFileExcluded', 'sourceFileAmbiguous']) assert(!kind.test(item));
});
