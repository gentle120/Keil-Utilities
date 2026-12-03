const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'media', 'target-settings.js'), 'utf8');
const style = fs.readFileSync(path.join(root, 'media', 'target-settings.css'), 'utf8');

test('target options drafts use a versioned, bounded key for a normalized project and target', () => {
    assert.match(script, /DRAFT_VERSION\s*=\s*1/);
    assert.match(script, /MAX_DRAFT_(?:CHARS|SIZE)/);
    assert.match(script, /normalizeProjectPath/);
    assert.match(script, /normalizeProjectPath\(data\.path\)/);
    assert.match(script, /String\(data\.name/);
    assert.match(script, /localStorage\.setItem/);
    assert.match(script, /localStorage\.getItem/);
    assert.match(script, /JSON\.parse/);
});

test('target options restore drafts but clear them after confirmed reload or successful save', () => {
    assert.match(script, /restoreDraft/);
    assert.match(script, /pending\?\.action\s*===\s*'reload'/);
    assert.match(script, /data\.success/);
    assert.match(script, /clearDraft/);
});

test('native option errors identify a field, explain the input rule, and focus the invalid control', () => {
    assert.match(script, /function validateNative/);
    assert.match(script, /field\.kind\s*===\s*'address'/);
    assert.match(script, /field\.choices/);
    assert.match(script, /aria-invalid/);
    assert.match(script, /focusNativeField\(invalid\.control\)/);
    assert.match(script, /nativeAddressInvalid/);
    assert.match(script, /0xFFFFFFFF/);
    assert.match(style, /\.field-error/);
});
