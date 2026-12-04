// Scratch probe: extract receive() body into a standalone file and list every
// free identifier via tsc, to build the AppCtx interface for M4b. Delete after use.
const fs = require('node:fs');

const all = fs.readFileSync('src/app/activate.ts', 'utf8').split('\n');
const imports = all.slice(0, 62).join('\n'); // module import block (lines 1-62)
const body = fs.readFileSync('.receive-extract.txt', 'utf8');

const header = imports
    .replace(/from '\.\.\//g, "from '../") // activate.ts imports are '../x'; probe is also in src/app so keep? no: activate.ts is IN src/app already
    ;
// NOTE: activate.ts already lives in src/app, so its './x' imports were rewritten to '../x' in M4a.
// The probe file is also in src/app, so the same import paths apply unchanged; take imports verbatim.

const probed = body.replace(
    'async function receive(input: unknown, fromView = true, task?: TaskExecution, architecture?: KeilProduct): Promise<boolean | undefined> {',
    'export async function receiveMessage(ctx: unknown, input: unknown, fromView = true, task?: TaskExecution, architecture?: KeilProduct): Promise<boolean | undefined> {'
);

fs.writeFileSync('src/app/receive-probe.ts', imports + '\n\n' + probed + '\n');
console.log('probe written,', imports.split('\n').length + probed.split('\n').length, 'lines');
