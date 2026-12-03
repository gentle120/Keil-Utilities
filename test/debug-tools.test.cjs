const assert = require('node:assert/strict');
const test = require('node:test');
const { debugToolRequirements } = require('../out/src/debugTools');

const extension = process.platform === 'win32' ? '.exe' : '';
const platformKey = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
const configuration = fields => ({ name: 'Board', type: 'cortex-debug', request: 'launch', ...fields });
const paths = requirements => requirements.map(({ id, kind, path, source }) => ({ id, kind, path, source }));

test('no selected profile checks only the default GDB, not every possible server', () => {
    assert.deepEqual(paths(debugToolRequirements(undefined, {}, 'target')), [{
        id: 'target-gdb', kind: 'gdb', path: `arm-none-eabi-gdb${extension}`, source: 'target: PATH'
    }]);
});

for (const [server, kind, setting] of [
    ['openocd', 'openocd', 'openocdPath'],
    ['jlink', 'jlink', 'JLinkGDBServerPath'],
    ['pyocd', 'pyocd', 'pyocdPath']
]) {
    test(`${server} profile executables win over global settings`, () => {
        const profile = configuration({ servertype: server, gdbPath: '/profile/gdb', serverpath: '/profile/server' });
        const requirements = debugToolRequirements(profile, {
            gdbPath: '/global/gdb', [setting]: '/global/server'
        }, 'launch');
        assert.deepEqual(paths(requirements), [
            { id: 'launch-gdb', kind: 'gdb', path: '/profile/gdb', source: 'launch: configuration.gdbPath' },
            { id: 'launch-server', kind, path: '/profile/server', source: 'launch: configuration.serverpath' }
        ]);
    });

    test(`${server} uses only its own global server setting when the profile does not override it`, () => {
        const requirements = debugToolRequirements(configuration({ servertype: server }), {
            openocdPath: '/global/openocd', JLinkGDBServerPath: '/global/jlink', pyocdPath: '/global/pyocd'
        }, 'attach');
        assert.equal(requirements.length, 2);
        assert.deepEqual(paths(requirements).at(-1), {
            id: 'attach-server', kind, path: `/global/${server}`, source: `attach: settings.${setting}`
        });
    });
}

test('the adapter global GDB override wins even when a profile supplies a toolchain directory', () => {
    const requirements = debugToolRequirements(configuration({
        armToolchainPath: '/profile/bin', toolchainPrefix: 'riscv-none-elf'
    }), { gdbPath: '/global/gdb-multiarch' }, 'launch');
    assert.equal(requirements[0].path, '/global/gdb-multiarch');
    assert.equal(requirements[0].source, 'launch: settings.gdbPath');
});

test('profile toolchain directory and prefix override global toolchain defaults', () => {
    const requirements = debugToolRequirements(configuration({
        armToolchainPath: 'C:\\Profile\\bin', toolchainPrefix: 'custom-arm'
    }), { armToolchainPath: 'C:\\Global\\bin', toolchainPrefix: 'global-arm' }, 'launch');
    assert.equal(requirements[0].path, `C:\\Profile\\bin\\custom-arm-gdb${extension}`);
    assert.equal(requirements[0].source, 'launch: configuration.armToolchainPath + configuration.toolchainPrefix');
});

test('global toolchain directory and prefix derive the executable actually used by GDB', () => {
    const requirements = debugToolRequirements(undefined, {
        armToolchainPath: '/opt/arm/bin', toolchainPrefix: 'custom-arm'
    }, 'target');
    assert.equal(requirements[0].path,
        process.platform === 'win32' ? '\\opt\\arm\\bin\\custom-arm-gdb.exe' : '/opt/arm/bin/custom-arm-gdb');
    assert.equal(requirements[0].source, 'target: settings.armToolchainPath + settings.armToolchainPrefix');
});

test('profile prefix also applies when the toolchain directory comes from settings', () => {
    const requirements = debugToolRequirements(configuration({ toolchainPrefix: 'profile-arm' }), {
        armToolchainPath: 'C:\\Global\\bin', toolchainPrefix: 'global-arm'
    }, 'attach');
    assert.equal(requirements[0].path, `C:\\Global\\bin\\profile-arm-gdb${extension}`);
});

test('platform overrides select the active server and paths without mutating the launch configuration', () => {
    const profile = configuration({
        servertype: 'jlink', gdbPath: '/base/gdb', serverpath: '/base/server',
        [platformKey]: { servertype: 'pyocd', gdbPath: '/platform/gdb', serverpath: '/platform/pyocd' }
    });
    const original = structuredClone(profile);
    assert.deepEqual(paths(debugToolRequirements(profile, {}, 'attach')), [
        { id: 'attach-gdb', kind: 'gdb', path: '/platform/gdb', source: 'attach: configuration.gdbPath' },
        { id: 'attach-server', kind: 'pyocd', path: '/platform/pyocd', source: 'attach: configuration.serverpath' }
    ]);
    assert.deepEqual(profile, original);
});

test('external and unsupported servers never require an unrelated installed debug server', () => {
    for (const servertype of ['external', 'stlink', 'not-a-server', undefined]) {
        const requirements = debugToolRequirements(configuration({ servertype }), {
            openocdPath: '/missing/openocd', JLinkGDBServerPath: '/missing/jlink', pyocdPath: '/missing/pyocd'
        }, 'launch');
        assert.equal(requirements.length, 1);
        assert.equal(requirements[0].kind, 'gdb');
    }
});

test('explicit variables remain literal for the diagnostic safety check', () => {
    const requirements = debugToolRequirements(configuration({
        servertype: 'openocd', gdbPath: '${command:pickGdb}', serverpath: '${config:debug.openocd}'
    }), {}, 'launch');
    assert.equal(requirements[0].path, '${command:pickGdb}');
    assert.equal(requirements[1].path, '${config:debug.openocd}');
});

test('deriving GDB never normalizes away an unresolved toolchain variable', () => {
    const requirements = debugToolRequirements(configuration({
        armToolchainPath: '${workspaceFolder}/../toolchain/bin'
    }), {}, 'launch');
    assert.equal(requirements[0].path, `\${workspaceFolder}/../toolchain/bin/arm-none-eabi-gdb${extension}`);
});

test('legacy profile aliases consumed by Cortex-Debug retain their precedence over settings', () => {
    for (const [servertype, alias, kind] of [
        ['jlink', 'jlinkpath', 'jlink'],
        ['openocd', 'openOCDPath', 'openocd'],
        ['pyocd', 'pyocdPath', 'pyocd']
    ]) {
        const requirements = debugToolRequirements(configuration({
            servertype, toolchainPath: 'C:\\Legacy\\bin', [alias]: '/legacy/server'
        }), {
            armToolchainPath: 'C:\\Global\\bin', openocdPath: '/global/openocd',
            JLinkGDBServerPath: '/global/jlink', pyocdPath: '/global/pyocd'
        }, 'attach');
        assert.equal(requirements[0].path, `C:\\Legacy\\bin\\arm-none-eabi-gdb${extension}`);
        assert.deepEqual(paths(requirements).at(-1), {
            id: 'attach-server', kind, path: '/legacy/server', source: `attach: configuration.${alias}`
        });
    }
});

test('explicit modern paths win over legacy aliases', () => {
    const requirements = debugToolRequirements(configuration({
        servertype: 'openocd', armToolchainPath: 'C:\\Modern\\bin', toolchainPath: 'C:\\Legacy\\bin',
        serverpath: '/modern/openocd', openOCDPath: '/legacy/openocd'
    }), {}, 'launch');
    assert.equal(requirements[0].path, `C:\\Modern\\bin\\arm-none-eabi-gdb${extension}`);
    assert.equal(requirements[1].path, '/modern/openocd');
});

test('server command fallbacks match the adapter platform without requiring other backends', () => {
    const fallbacks = {
        openocd: `openocd${extension}`,
        jlink: process.platform === 'win32' ? 'JLinkGDBServerCL.exe' : 'JLinkGDBServer',
        pyocd: 'pyocd'
    };
    for (const [servertype, expected] of Object.entries(fallbacks)) {
        const requirements = debugToolRequirements(configuration({ servertype }), {}, 'launch');
        assert.equal(requirements.length, 2);
        assert.equal(requirements[1].path, expected);
        assert.equal(requirements[1].source, 'launch: PATH');
    }
});

test('global platform GDB overrides a profile toolchain without selecting another OS branch', () => {
    const requirements = debugToolRequirements(configuration({ armToolchainPath: 'C:\\Profile\\bin' }), {
        gdbPath: { windows: '/windows/gdb', linux: '/linux/gdb', osx: '/osx/gdb', [platformKey]: '/platform/gdb' }
    }, 'launch');
    assert.equal(requirements[0].path, '/platform/gdb');
    assert.equal(requirements[0].source, `launch: settings.gdbPath.${platformKey}`);
});

test('global platform toolchain directory combines with the supported string prefix', () => {
    const requirements = debugToolRequirements(undefined, {
        armToolchainPath: { windows: '/windows/bin', linux: '/linux/bin', osx: '/osx/bin', [platformKey]: 'C:\\Platform\\bin' },
        toolchainPrefix: 'custom-arm'
    }, 'target');
    assert.equal(requirements[0].path, `C:\\Platform\\bin\\custom-arm-gdb${extension}`);
    assert.equal(requirements[0].source,
        `target: settings.armToolchainPath.${platformKey} + settings.armToolchainPrefix`);
});

for (const [servertype, setting] of [
    ['openocd', 'openocdPath'], ['jlink', 'JLinkGDBServerPath'], ['pyocd', 'pyocdPath']
]) {
    test(`${servertype} resolves its global platform server path`, () => {
        const requirements = debugToolRequirements(configuration({ servertype }), {
            [setting]: {
                windows: '/windows/server', linux: '/linux/server', osx: '/osx/server',
                [platformKey]: '/platform/server'
            }
        }, 'attach');
        assert.equal(requirements[1].path, '/platform/server');
        assert.equal(requirements[1].source, `attach: settings.${setting}.${platformKey}`);
    });
}

test('a global GDB map without the current platform falls back to the selected toolchain', () => {
    const otherPlatform = platformKey === 'windows' ? 'linux' : 'windows';
    const requirements = debugToolRequirements(configuration({ armToolchainPath: 'C:\\Profile\\bin' }), {
        gdbPath: { [otherPlatform]: '/other/gdb' }
    }, 'launch');
    assert.equal(requirements[0].path, `C:\\Profile\\bin\\arm-none-eabi-gdb${extension}`);
    assert.equal(requirements[0].source, 'launch: configuration.armToolchainPath');
});

test('missing or empty current-OS paths use command fallbacks, not another OS', () => {
    const otherPlatform = platformKey === 'windows' ? 'linux' : 'windows';
    for (const current of [undefined, '']) {
        const value = { [otherPlatform]: '/other/tool', ...(current === undefined ? {} : { [platformKey]: current }) };
        const requirements = debugToolRequirements(configuration({ servertype: 'openocd' }), {
            gdbPath: value, armToolchainPath: value, openocdPath: value
        }, 'launch');
        assert.equal(requirements[0].path, `arm-none-eabi-gdb${extension}`);
        assert.equal(requirements[1].path, `openocd${extension}`);
        assert.equal(requirements[0].source, 'launch: PATH');
        assert.equal(requirements[1].source, 'launch: PATH');
    }
});

test('unsupported platform maps never become a toolchain prefix', () => {
    const requirements = debugToolRequirements(undefined, {
        toolchainPrefix: { [platformKey]: 'not-a-supported-prefix-map' }
    }, 'target');
    assert.equal(requirements[0].path, `arm-none-eabi-gdb${extension}`);
    assert.equal(requirements[0].source, 'target: PATH');
});

test('explicit profile paths still win over global platform maps', () => {
    const requirements = debugToolRequirements(configuration({
        servertype: 'pyocd', gdbPath: '/profile/gdb', serverpath: '/profile/pyocd'
    }), {
        gdbPath: { [platformKey]: '/global/gdb' }, pyocdPath: { [platformKey]: '/global/pyocd' }
    }, 'launch');
    assert.equal(requirements[0].path, '/profile/gdb');
    assert.equal(requirements[1].path, '/profile/pyocd');
});

test('selected platform paths preserve unresolved variables for the safety check', () => {
    const requirements = debugToolRequirements(configuration({ servertype: 'openocd' }), {
        armToolchainPath: { [platformKey]: '${workspaceFolder}/../tools' },
        openocdPath: { [platformKey]: '${config:debug.openocd}' }
    }, 'launch');
    assert.equal(requirements[0].path, `\${workspaceFolder}/../tools/arm-none-eabi-gdb${extension}`);
    assert.equal(requirements[1].path, '${config:debug.openocd}');
});
