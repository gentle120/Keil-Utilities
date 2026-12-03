/**
 * Copies the webview stylesheets next to their compiled modules. The webview
 * TypeScript is emitted by tsconfig.webview.json and references CSS by
 * relative path, so the two must land in the same tree.
 */
const { cpSync, existsSync, mkdirSync } = require('node:fs');
const { dirname, join } = require('node:path');

const root = join(__dirname, '..');
const out = join(root, 'out', 'webview');
const styles = [
    'src/webview/shared/base.css',
    'src/webview/shared/panel.css',
    'src/webview/report/report.css',
    'src/webview/environment/environment.css'
];

for (const style of styles) {
    const from = join(root, style);
    if (!existsSync(from)) {
        console.error(`stage-webview: missing ${style}`);
        process.exit(1);
    }
    const to = join(out, style);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
}
console.log(`staged ${styles.length} webview stylesheets`);
