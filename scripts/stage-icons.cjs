const fs = require('node:fs');
const path = require('node:path');

const source = path.dirname(require.resolve('lucide-static/package.json'));
const output = path.join(__dirname, '..', 'out', 'icons');
fs.mkdirSync(output, { recursive: true });
for (const icon of ['save','undo-2','folder-open','folder-plus','chevron-right']) {
    fs.copyFileSync(path.join(source, 'icons', `${icon}.svg`), path.join(output, `${icon}.svg`));
}
