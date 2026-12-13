const { test } = require('node:test');
const assert = require('node:assert/strict');
const { diagnoseFlashFailure } = require('../out/src/features/flashDiagnosis');

test('explains backend failures and preserves the relevant output line', () => {
    for (const [backend, message, code] of [
        ['pyocd', 'Image address 0x08000000 is not in the selected target\'s flash.', 'flashImageRange'],
        ['pyocd', 'ModuleNotFoundError: No module named \'elftools\'', 'flashPythonModule'],
        ['pyocd', 'Target type x1 is not recognized', 'flashUnknownDevice'],
        ['jlink', 'Cannot connect to J-Link via USB.', 'flashProbeConnection'],
        ['jlink', 'Cannot connect to target.', 'flashTargetConnection'],
        ['jlink', 'Error while programming flash: Verification failed', 'flashVerifyFailed'],
        ['jlink', 'Unknown device selected.', 'flashUnknownDevice'],
        ['pyocd', 'USBError: [Errno 16] Resource busy', 'flashProbeBusy']
    ]) {
        const failure = diagnoseFlashFailure(backend, { code: 1, stdout: 'Banner\n', stderr: message + '\nSession closed' });
        assert.equal(failure.key, code, message);
        assert.equal(failure.evidence, message);
    }
});

test('a changed pyOCD probe and unexplained exit retain the right status', () => {
    const result = { code: 3, stdout: '', stderr: '' };
    assert.equal(diagnoseFlashFailure('pyocd', result).key, 'flashProbeUnavailable');
    assert.equal(diagnoseFlashFailure('jlink', result).key, 'flashBackendFailure');
    assert.equal(diagnoseFlashFailure('pyocd', { ...result, code: 1, stdout: 'Connected to target' }).key, 'flashBackendFailure');
});
