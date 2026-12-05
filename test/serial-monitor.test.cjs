const { test } = require('node:test');
const assert = require('node:assert/strict');
const { serialMonitorCommand, SerialMonitorError, DEFAULT_SERIAL_COMMAND } = require('../out/src/features/serialMonitor');

test('builds the default miniterm command', () => {
    assert.equal(serialMonitorCommand({ port: 'COM3', baud: 115200, command: '' }),
        'python -m serial.tools.miniterm COM3 115200');
});

test('replaces every placeholder in a custom command', () => {
    assert.equal(serialMonitorCommand({ port: '/dev/ttyUSB0', baud: 9600, command: 'monitor --port {port} --baud {baud} --port {port}' }),
        'monitor --port /dev/ttyUSB0 --baud 9600 --port /dev/ttyUSB0');
});

test('rejects unsafe ports, invalid baud rates and templates without placeholders', () => {
    assert.throws(() => serialMonitorCommand({ port: 'COM3; rm -rf /', baud: 115200, command: DEFAULT_SERIAL_COMMAND }), SerialMonitorError);
    assert.throws(() => serialMonitorCommand({ port: 'COM3', baud: 0, command: DEFAULT_SERIAL_COMMAND }), SerialMonitorError);
    assert.throws(() => serialMonitorCommand({ port: 'COM3', baud: 115200, command: 'miniterm' }), SerialMonitorError);
});