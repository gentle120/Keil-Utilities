const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const HEADER = 'D:/Desktop/lab/mcu/car/Drivers/STM32F1xx_HAL_Driver/Inc/stm32f1xx_hal.h';
const OUT = path.join(__dirname, 'result.json');

exports.run = async function run() {
    const uri = vscode.Uri.file(HEADER);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    const deadline = Date.now() + 120000;
    let lastUint32 = -1;
    while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        const diagnostics = vscode.languages.getDiagnostics(uri);
        const uint32 = diagnostics.filter(item => /uint32/i.test(item.message));
        if (uint32.length !== lastUint32) {
            lastUint32 = uint32.length;
            fs.writeFileSync(OUT, JSON.stringify({ phase: 'progress', total: diagnostics.length, uint32: uint32.length, at: new Date().toISOString() }, undefined, 2));
        }
        // Give cpptools time to build the TU before trusting a zero.
        if (uint32.length === 0 && Date.now() > deadline - 110000) break;
    }
    const diagnostics = vscode.languages.getDiagnostics(uri);
    const uint32 = diagnostics.filter(item => /uint32/i.test(item.message));
    fs.writeFileSync(OUT, JSON.stringify({
        total: diagnostics.length,
        uint32: uint32.length,
        sample: uint32.slice(0, 5).map(item => ({ code: item.code, message: item.message, line: item.range.start.line + 1 })),
        all: diagnostics.slice(0, 8).map(item => ({ code: item.code, message: item.message, line: item.range.start.line + 1 }))
    }, undefined, 2));
    if (uint32.length) throw new Error(`uint32 still unresolved: ${uint32.length}`);
};
