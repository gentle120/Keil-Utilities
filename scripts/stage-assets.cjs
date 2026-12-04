/**
 * Stages the VS Code codicon stylesheet + font into out/webview/assets/ so the
 * webview CSP (font-src / style-src cspSource) can load them. The codicon.css
 * references ./codicon.ttf relatively, so both files must land side by side.
 */
const { cpSync, existsSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const dist = join(root, 'node_modules', '@vscode', 'codicons', 'dist');
const out = join(root, 'out', 'webview', 'assets');
const files = ['codicon.css', 'codicon.ttf'];

mkdirSync(out, { recursive: true });
for (const file of files) {
    const from = join(dist, file);
    if (!existsSync(from)) {
        console.error(`stage-assets: missing ${file} in @vscode/codicons/dist`);
        process.exit(1);
    }
    cpSync(from, join(out, file));
}
console.log(`staged ${files.length} codicon assets`);
