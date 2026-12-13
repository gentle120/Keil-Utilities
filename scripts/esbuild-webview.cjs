/**
 * Bundles the editor-area webview entries with esbuild.
 *
 * Each entry imports its CSS (base/panel + panel-specific), so esbuild emits a
 * sibling index.css next to index.js. Output is IIFE for the browser; the host
 * loads it as a classic script under a nonce CSP. outbase is the common
 * ancestor (src/webview), giving out/webview/{report,flash,environment}/index.js.
 */
const esbuild = require('esbuild');
const { join } = require('node:path');

const root = join(__dirname, '..');

esbuild.build({
    absWorkingDir: root,
    entryPoints: [
        'src/webview/report/index.ts',
        'src/webview/flash/index.ts',
        'src/webview/environment/index.ts',
        'src/webview/source/index.ts',
        'src/webview/settings/index.ts'
    ],
    outdir: 'out/webview',
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    tsconfig: 'tsconfig.webview.json',
    logLevel: 'info'
}).catch(() => process.exit(1));
