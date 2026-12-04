const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const code = process.env.VSCODE_EXECUTABLE || 'D:/vscode_pkg/Code.exe';
const repo = path.resolve(__dirname, '../..');
const result = path.join(__dirname, 'result.json');
const profile = path.join(os.tmpdir(), 'ku-intellisense-profile');
fs.rmSync(result, { force: true });

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // the harness shell exports this; the GUI must not inherit it

const child = spawn(code, [
    '--new-window',
    '--disable-workspace-trust',
    `--extensionDevelopmentPath=${repo}`,
    `--extensionTestsPath=${path.join(__dirname, 'entry.cjs')}`,
    `--user-data-dir=${profile}`,
    `--extensions-dir=${path.join(os.homedir(), '.vscode', 'extensions')}`,
    'D:/Desktop/lab/mcu/car/MDK-ARM'
], { stdio: 'ignore', env, detached: true });

function kill() {
    try {
        execFileSync('taskkill', ['/F', '/FI', `WINDOWTITLE eq *${path.basename(profile)}*`], { stdio: 'ignore' });
    } catch { /* no matching window */ }
    try {
        execFileSync('powershell', ['-NoProfile', '-Command',
            `Get-CimInstance Win32_Process -Filter "Name='Code.exe'" | Where-Object { $_.CommandLine -like '*ku-intellisense-profile*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { stdio: 'ignore' });
    } catch { /* already gone */ }
}

const deadline = Date.now() + 240000;
const timer = setInterval(() => {
    if (fs.existsSync(result)) {
        clearInterval(timer);
        const report = fs.readFileSync(result, 'utf8');
        console.log('--- result ---');
        console.log(report);
        kill();
        let failed = true;
        try { failed = JSON.parse(report).uint32 > 0; } catch { /* keep failed */ }
        process.exit(failed ? 1 : 0);
    }
    if (Date.now() > deadline) {
        clearInterval(timer);
        console.log('--- result ---');
        console.log('(timeout, no result)');
        kill();
        process.exit(2);
    }
}, 2000);
