// Verifies the c_cpp_properties.json that the extension generates is self-sufficient:
// feed exactly its includePath/defines/forcedInclude to clang and parse a HAL header.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = process.argv[2] || 'D:/Desktop/lab/mcu/car/MDK-ARM/.vscode/c_cpp_properties.json';
const header = process.argv[3] || 'D:/Desktop/lab/mcu/car/Drivers/STM32F1xx_HAL_Driver/Inc/stm32f1xx_hal.h';
const clang = process.env.CLANG || 'D:/Desktop/tools/toolchain/llvm/bin/clang.exe';

const parsed = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^\uFEFF/, ''));
const entry = parsed.configurations?.[0];
if (!entry) throw new Error('no configuration in ' + config);

const probe = path.join(os.tmpdir(), 'ku-intellisense-probe.c');
fs.writeFileSync(probe, `#include "${header.replace(/\\/g, '/')}"\nuint32_t ku_probe;\n`);

const args = ['-fsyntax-only', '--target=arm-none-eabi', `-std=${entry.cStandard || 'c11'}`];
for (const dir of entry.includePath || []) args.push('-I', dir);
for (const define of entry.defines || []) args.push('-D', define);
for (const forced of entry.forcedInclude || []) args.push('-include', forced);
args.push(probe);

console.log('config:', config);
console.log('name:', entry.name, '| includes:', (entry.includePath || []).length, '| forced:', (entry.forcedInclude || []).length);
try {
    execFileSync(clang, args, { stdio: 'pipe' });
    console.log('verify-config OK: clang parsed the header with this exact configuration');
} catch (error) {
    console.error('verify-config FAILED');
    console.error(String(error.stderr || error.message).split('\n').slice(0, 12).join('\n'));
    process.exit(1);
}
