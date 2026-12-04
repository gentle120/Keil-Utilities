/**
 * 仿真配置 / Simulation panel. Same shell as the build report: a 980px
 * container, a header with a status pill, a tab bar and section cards: overview,
 * build, flash, debug and output, each split into small titled cards.
 */
import type { FlashToHost, FlashView } from '../../report/protocol.js';
import { append, clear, element, post, vscode } from '../shared/webview.js';
import { panelHeader, panelTabs } from '../shared/shell.js';

type Tab = 'overview' | 'build' | 'flash' | 'probe' | 'debug' | 'output';

const TABS: readonly Tab[] = ['overview', 'build', 'flash', 'probe', 'debug', 'output'];

const TAB_LABEL: Record<Tab, 'tabOverview' | 'tabBuild' | 'tabFlash' | 'tabProbe' | 'tabDebug' | 'tabOutput'> = {
    overview: 'tabOverview', build: 'tabBuild', flash: 'tabFlash', probe: 'tabProbe', debug: 'tabDebug', output: 'tabOutput'
};

const TEXT = {
    'zh-cn': {
        title: '仿真配置', subtitle: '固件、烧录连接与调试就绪状态',
        tabOverview: '概览', tabBuild: '编译', tabFlash: '烧录', tabProbe: '探针', tabDebug: '调试', tabOutput: '输出',
        probeTitle: '探针与芯片', probeHint: '独立扫描探针并识别芯片，不会修改工程目标。',
        probeScan: '扫描探针', probeScanning: '正在扫描探针…', probeEmpty: '未检测到探针', probeError: '探针扫描失败',
        chipDetect: '识别芯片', chipDetecting: '正在识别芯片…', chipEmpty: '尚未识别芯片', chipFamily: '芯片', chipCore: '内核', chipId: 'IDCODE',
        quickDebug: '一键调试', quickDebugHint: '使用当前烧录连接直接生成 cortex-debug 配置并启动。',
        compile: '编译', rebuild: '重新编译', clean: '清理', viewReport: '构建报告', noBuild: '还没有构建结果', artifacts: '产物', buildResult: '构建结果',
        status: '状态', firmware: '固件', connection: '连接', profile: '连接参数', actions: '操作',
        debug: '调试', output: '输出', quick: '快捷操作',
        choose: '选择…', probeLabel: '探针', reason: '原因', openArtifact: '打开产物', scan: '扫描探针',
        flashSettings: '烧录设置', toolSettings: '工具设置', detectChip: '识别芯片', installTool: '安装烧录工具', flash: '烧录', buildAndFlash: '编译并烧录',
        stop: '停止', start: '开始调试', attachDebug: '附加到目标', configureLaunch: '配置调试', configureAttach: '配置附加',
        buildLog: '打开构建日志', problems: '问题列表', outputFolder: '打开输出目录', detect: '重新探测',
        blocked: '暂时不能烧录', noFirmware: '还没有可用固件', recent: '最新', old: '较旧', unknown: '未知来源',
        backend: '后端', chip: '芯片', detail: '说明', empty: '打开一个 Keil 工程后可用', idle: '空闲',
        running: '进行中', firmwarePath: '文件', loading: '正在读取状态…', transport: '传输', speed: '速率',
        adapter: '适配器', noDetail: '暂无进行中的烧录任务',
        nextStep: '下一步', openLaunch: '打开 launch.json', blockedHint: '先解决上面的原因，再开始烧录。',
        diagnosisTitle: '诊断', diagnosisNext: '建议', probeMismatch: '探针与后端不兼容',
        probeMismatchHint: '当前后端不支持所选探针，请换一个后端或探针。',
        diagNoProbe: '未找到调试探针', diagNoProbeNext: '检查 USB 数据线并换一个 USB 口，ST-Link / DAPLink 需要 WinUSB 驱动。',
        diagBusy: '探针被占用或驱动异常', diagBusyNext: '关闭 Keil、STM32CubeProgrammer 等占用探针的程序，拔插后重试。',
        diagNoConfig: '找不到调试器配置文件', diagNoConfigNext: '检查 OpenOCD 的 scripts 目录与 target、interface 配置是否存在。',
        diagNoTool: '找不到烧录工具', diagNoToolNext: '在工具设置中指定烧录工具的完整路径，或将其加入 PATH。',
        diagUnknown: '烧录失败', diagUnknownNext: '打开输出查看完整日志，定位第一条错误。'
    },
    en: {
        title: 'Simulation', subtitle: 'Firmware, flash connection and debug readiness',
        tabOverview: 'Overview', tabBuild: 'Build', tabFlash: 'Flash', tabProbe: 'Probe', tabDebug: 'Debug', tabOutput: 'Output',
        probeTitle: 'Probe and chip', probeHint: 'Scan probes and identify a chip without changing the project target.',
        probeScan: 'Scan probes', probeScanning: 'Scanning probes…', probeEmpty: 'No probe detected', probeError: 'Probe scan failed',
        chipDetect: 'Identify chip', chipDetecting: 'Identifying chip…', chipEmpty: 'No chip identified yet', chipFamily: 'Chip', chipCore: 'Core', chipId: 'IDCODE',
        quickDebug: 'One-click debug', quickDebugHint: 'Build a cortex-debug configuration from the current flash connection and start it.',
        compile: 'Build', rebuild: 'Rebuild', clean: 'Clean', viewReport: 'Build report', noBuild: 'No build yet', artifacts: 'Artifacts', buildResult: 'Result',
        status: 'Status', firmware: 'Firmware', connection: 'Connection', profile: 'Connection settings', actions: 'Actions',
        debug: 'Debug', output: 'Output', quick: 'Quick actions',
        choose: 'Choose…', probeLabel: 'Probe', reason: 'Reason', openArtifact: 'Open artifact', scan: 'Scan probes',
        flashSettings: 'Flash settings', toolSettings: 'Tool settings', detectChip: 'Identify chip', installTool: 'Install flash tool', flash: 'Flash', buildAndFlash: 'Build and flash',
        stop: 'Stop', start: 'Start debugging', attachDebug: 'Attach', configureLaunch: 'Configure debug', configureAttach: 'Configure attach',
        buildLog: 'Open build log', problems: 'Problems', outputFolder: 'Open output folder', detect: 'Detect again',
        blocked: 'Flashing is blocked', noFirmware: 'No firmware yet', recent: 'current', old: 'stale', unknown: 'unknown',
        backend: 'Backend', chip: 'Device', detail: 'Detail', empty: 'Open a Keil project first', idle: 'Idle',
        running: 'Running', firmwarePath: 'File', loading: 'Loading state…', transport: 'Transport', speed: 'Speed',
        adapter: 'Adapter', noDetail: 'No flash task in progress',
        nextStep: 'Next step', openLaunch: 'Open launch.json', blockedHint: 'Resolve the reason above before flashing.',
        diagnosisTitle: 'Diagnosis', diagnosisNext: 'Next step', probeMismatch: 'Probe and backend do not match',
        probeMismatchHint: 'The selected backend does not support this probe. Pick another backend or probe.',
        diagNoProbe: 'Debug probe not found', diagNoProbeNext: 'Check the USB cable and try another port. ST-Link and DAPLink need a WinUSB driver.',
        diagBusy: 'Probe busy or driver unavailable', diagBusyNext: 'Close Keil, STM32CubeProgrammer or other programs using the probe, then reconnect it.',
        diagNoConfig: 'Debugger configuration file not found', diagNoConfigNext: 'Check that the OpenOCD scripts directory and the target and interface configs exist.',
        diagNoTool: 'Flash tool not found', diagNoToolNext: 'Set the full path of the flash tool in tool settings, or add it to PATH.',
        diagUnknown: 'Flash failed', diagUnknownNext: 'Open the output and read the first error in the full log.'
    }
};

interface State { tab: Tab }

type DiagnosisKey = 'diagNoProbe' | 'diagBusy' | 'diagNoConfig' | 'diagNoTool' | 'diagUnknown';

/** First matching rule wins; order matters because a missing .cfg also reads as "unable to open". */
const DIAGNOSIS_RULES: readonly { key: DiagnosisKey; match: RegExp }[] = [
    { key: 'diagNoConfig', match: /\.cfg.*(unable to open|couldn'?t find|couldn’t find)|(unable to open|couldn'?t find).*\.cfg/i },
    { key: 'diagNoTool', match: /not found|enoent|cannot find the (file|path) specified/i },
    { key: 'diagNoProbe', match: /no (j-?link|st-?link|cmsis-dap|device) found|unable to find a matching|couldn'?t find an st-link/i },
    { key: 'diagBusy', match: /libusb_error|open failed|permission denied|already in use/i }
];

/** Maps raw flasher text to a title and next step; the full log stays in the output. */
const NEXT_KEY: Record<DiagnosisKey, 'diagNoProbeNext' | 'diagBusyNext' | 'diagNoConfigNext' | 'diagNoToolNext' | 'diagUnknownNext'> = {
    diagNoProbe: 'diagNoProbeNext', diagBusy: 'diagBusyNext', diagNoConfig: 'diagNoConfigNext',
    diagNoTool: 'diagNoToolNext', diagUnknown: 'diagUnknownNext'
};

function diagnose(text: string): { title: string; next: string } | undefined {
    if (!text) return undefined;
    const key: DiagnosisKey = DIAGNOSIS_RULES.find(candidate => candidate.match.test(text))?.key ?? 'diagUnknown';
    return { title: t(key), next: t(NEXT_KEY[key]) };
}

/** Mirrors the adapter/backend matrix: pyOCD cannot drive J-Link, J-Link cannot drive a pyOCD-only probe. */
function probeMismatch(backend: string | undefined, probe: string | undefined): boolean {
    if (!backend || !probe) return false;
    const isJlinkProbe = /j-?link/i.test(probe);
    if (backend === 'pyocd' && isJlinkProbe) return true;
    if (backend === 'jlink' && !isJlinkProbe && /st-?link|cmsis-dap|daplink/i.test(probe)) return true;
    return false;
}

let view: FlashView | undefined;
let loaded = false;
const root = document.getElementById('root') ?? (() => { const host = element('div'); host.id = 'root'; return host; })();
const state: State = { tab: (vscode.getState() as State | undefined)?.tab ?? 'overview' };

function t(key: keyof typeof TEXT['en']): string {
    return TEXT[view?.language ?? 'en'][key];
}

function act(action: string, value?: string): void {
    const message = { type: 'action', action, revision: view?.revision ?? 0, ...(value === undefined ? {} : { value }) };
    post(message as unknown as FlashToHost);
}

function button(label: string, action: string, primary = false, disabled = false): HTMLButtonElement {
    const node = element('button', `ku-button${primary ? ' ku-button-primary' : ''}`, label) as HTMLButtonElement;
    node.type = 'button';
    node.id = `ku-act-${action}`;
    node.disabled = disabled;
    node.addEventListener('click', () => act(action));
    return node;
}

function link(label: string, action: string): HTMLButtonElement {
    const node = element('button', 'ku-link', label) as HTMLButtonElement;
    node.type = 'button';
    node.addEventListener('click', () => act(action));
    return node;
}

function card(title?: string): HTMLElement {
    const box = element('section', 'ku-card');
    if (title) append(box, element('h2', 'ku-card-title', title));
    return box;
}

function row(box: HTMLElement, label: string, value: string): void {
    const line = element('div', 'ku-kv');
    append(line, element('span', 'ku-kv-label', label));
    append(line, element('span', 'ku-kv-value', value));
    append(box, line);
}

function detectRow(box: HTMLElement, label: string, value: string, action?: { label: string; action: string }): void {
    const line = element('div', 'ku-detect-row');
    append(line, element('span', 'ku-detect-key', label));
    append(line, element('span', 'ku-detect-value', value || '—'));
    const tail = element('span', 'ku-detect-action');
    if (action) append(tail, link(action.label, action.action));
    append(line, tail);
    append(box, line);
}

function warning(box: HTMLElement, text: string): void {
    append(box, element('div', 'warning-box', text));
}

function provenanceTone(provenance: string): string {
    return provenance === 'recent' ? 'ku-badge-ok' : provenance === 'old' ? 'ku-badge-warn' : 'ku-badge-muted';
}

function header(): HTMLElement {
    const blocked = !!view && !view.connection.canProgram;
    const parts = view ? [view.project?.name, view.project?.target, view.connection.chip ?? view.project?.device].filter(Boolean) : [];
    return panelHeader({
        title: t('title'),
        subtitle: parts.join(' · ') || t('subtitle'),
        status: view
            ? view.operation
                ? { label: t('running'), tone: 'busy' }
                : blocked
                    ? { label: t('blocked'), tone: 'warn' }
                    : { label: t('idle'), tone: 'ok' }
            : undefined,
        actions: [
            (() => {
                const node = button(t('detect'), 'refreshArtifacts');
                return node;
            })(),
            button(t('flashSettings'), 'configureFlash')
        ]
    }).element;
}

function overviewPage(body: HTMLElement): void {
    const verdict = !view ? undefined
        : view.operation ? { tone: 'status-info', text: `${t('running')} · ${view.operation.label}` }
        : !view.connection.canProgram ? { tone: 'status-warning', text: `${t('blocked')}${view.connection.reason ? `：${view.connection.reason}` : ''}` }
        : { tone: 'status-success', text: t('idle') };
    if (verdict) {
        append(body, element('div', `status-banner ${verdict.tone}`, verdict.text));
    }
    const status = card(t('status'));
    if (view?.operation) {
        const running = element('div', 'ku-running');
        append(running, element('span', 'ku-dot'));
        append(running, element('span', 'ku-running-label', view.operation.label));
        append(running, button(t('stop'), 'stop'));
        append(status, running);
    } else if (!view?.connection.canProgram) {
        append(status, element('p', 'ku-muted', t('blockedHint')));
    } else {
        append(status, element('p', 'ku-muted', t('noDetail')));
    }
    const failure = !view?.operation ? diagnose(view?.detail ?? view?.connection.reason ?? '') : undefined;
    if (failure) {
        const box = element('div', 'ku-debug-card');
        append(box, element('h3', 'ku-debug-title', `${t('diagnosisTitle')}：${failure.title}`));
        append(box, element('p', 'ku-muted', `${t('diagnosisNext')}：${failure.next}`));
        append(status, box);
    }
    const actions = element('div', 'ku-actions');
    append(actions, button(t('flash'), 'flash', true, !view?.connection.canProgram || !!view?.operation));
    append(actions, button(t('buildAndFlash'), 'buildAndProgram', false, !view?.connection.canBuildAndProgram || !!view?.operation));
    append(status, actions);
    append(body, status);

    const firmware = card(t('firmware'));
    if (!view?.firmware) {
        append(firmware, element('p', 'ku-muted', t('noFirmware')));
    } else {
        const line = element('div', 'ku-firmware-row');
        append(line, element('span', 'ku-firmware-name', view.firmware.name));
        append(line, element('span', `ku-badge ${provenanceTone(view.firmware.provenance)}`, t(view.firmware.provenance)));
        append(firmware, line);
        row(firmware, t('firmwarePath'), view.firmware.path);
        if (view.firmware.reason) append(firmware, element('p', 'ku-muted', view.firmware.reason));
        const group = element('div', 'ku-actions');
        append(group, button(t('openArtifact'), 'openArtifact'), button(t('detect'), 'refreshArtifacts'));
        append(firmware, group);
    }
    append(body, firmware);

    const quick = card(t('quick'));
    const group = element('div', 'ku-actions');
    append(group, button(t('scan'), 'scanProbes'), button(t('detectChip'), 'detectChip'), button(t('toolSettings'), 'flashToolSettings'));
    append(group, button(t('buildLog'), 'output'), button(t('problems'), 'problems'));
    append(quick, group);
    append(body, quick);
}

function buildTone(result: string): string {
    return result === 'success' ? 'ku-badge-ok' : result === 'warnings' ? 'ku-badge-warn'
        : result === 'failed' ? 'ku-badge-err' : result === 'running' ? 'ku-badge-busy' : 'ku-badge-muted';
}

function buildPage(body: HTMLElement): void {
    const build = view?.build;
    const status = card(t('buildResult'));
    if (!build || !build.result) {
        append(status, element('p', 'ku-muted', t('noBuild')));
    } else {
        const line = element('div', 'ku-firmware-row');
        append(line, element('span', `ku-badge ${buildTone(build.result)}`, build.label));
        if (build.elapsed) append(line, element('span', 'ku-muted', build.elapsed));
        append(status, line);
        if (build.summary) append(status, element('p', 'ku-muted', build.summary));
        for (const metric of build.metrics) row(status, metric.label, metric.value);
    }
    const actions = element('div', 'ku-actions');
    const busy = !!view?.operation;
    append(actions, button(t('compile'), 'build', true, !build?.enabled || busy));
    append(actions, button(t('rebuild'), 'rebuild', false, !build?.enabled || busy));
    append(actions, button(t('clean'), 'clean', false, busy));
    if (view?.operation) append(actions, button(t('stop'), 'stop'));
    append(actions, button(t('viewReport'), 'openReport'));
    append(status, actions);
    append(body, status);

    if (build?.artifacts.length) {
        const box = card(t('artifacts'));
        for (const artifact of build.artifacts) {
            const line = element('div', 'ku-kv');
            append(line, element('span', 'ku-kv-label', artifact.name));
            append(line, element('span', 'ku-kv-value', artifact.path));
            append(box, line);
        }
        append(body, box);
    }
}

function flashPage(body: HTMLElement): void {
    const connection = card(t('connection'));
    const backends = view?.connection.backends ?? [];
    if (backends.length) {
        const line = element('div', 'ku-detect-row');
        append(line, element('span', 'ku-detect-key', t('backend')));
        const cell = element('span', 'ku-detect-value');
        const select = element('select', 'ku-select') as HTMLSelectElement;
        for (const backend of backends) {
            const option = element('option', '', backend.toUpperCase()) as HTMLOptionElement;
            option.value = backend;
            option.selected = backend === view?.connection.backend;
            append(select, option);
        }
        select.addEventListener('change', () => act('setFlashBackend', select.value));
        append(cell, select);
        append(line, cell);
        append(line, element('span', 'ku-detect-action'));
        append(connection, line);
    } else {
        detectRow(connection, t('backend'), view?.connection.backend?.toUpperCase() ?? '—');
    }
    detectRow(connection, t('probeLabel'), view?.connection.probe ?? '—', { label: t('choose'), action: 'setFlashProbe' });
    detectRow(connection, t('chip'), view?.connection.chip ?? '—');
    for (const detail of view?.connection.rows ?? []) detectRow(connection, detail.label, detail.value);
    if (!view?.connection.canProgram && view?.connection.reason) warning(connection, `${t('blocked')}：${view.connection.reason}`);
    if (probeMismatch(view?.connection.backend, view?.connection.probe)) {
        warning(connection, `${t('probeMismatch')}：${t('probeMismatchHint')}`);
    }
    append(connection, (() => {
        const group = element('div', 'ku-actions');
        append(group, button(t('scan'), 'scanProbes'), button(t('flashSettings'), 'configureFlash'), button(t('toolSettings'), 'flashToolSettings'));
        return group;
    })());
    append(body, connection);

    const profileRows = view?.connection.profileRows ?? [];
    if (profileRows.length) {
        const profile = card(t('profile'));
        for (const detail of profileRows) row(profile, detail.label, detail.value);
        append(body, profile);
    }

    if (view?.operation) {
        const progress = card(t('actions'));
        const running = element('div', 'ku-running');
        append(running, element('span', 'ku-dot'));
        append(running, element('span', 'ku-running-label', view.operation.label));
        append(running, button(t('stop'), 'stop'));
        append(progress, running);
        const bar = element('div', 'ku-progress');
        append(bar, element('span', 'ku-progress-fill'));
        append(progress, bar);
        append(body, progress);
    }
}

function probePage(body: HTMLElement): void {
    const probe = view?.probe;
    const probes = card(t('probeTitle'));
    append(probes, element('p', 'ku-muted', t('probeHint')));
    if (probe?.scanning) append(probes, element('p', 'ku-muted', t('probeScanning')));
    else if (probe?.error) warning(probes, `${t('probeError')}：${probe.error}`);
    else if (!probe?.probes.length) append(probes, element('p', 'ku-muted', t('probeEmpty')));
    else for (const item of probe.probes) {
        const line = element('div', 'ku-kv');
        append(line, element('span', 'ku-kv-label', item.name));
        append(line, element('span', 'ku-kv-value', item.id));
        append(probes, line);
    }
    const scan = element('div', 'ku-actions');
    append(scan, button(t('probeScan'), 'scanProbes', false, !!probe?.scanning));
    append(probes, scan);
    append(body, probes);

    const chip = card(t('chipDetect'));
    if (probe?.detecting) append(chip, element('p', 'ku-muted', t('chipDetecting')));
    else if (probe?.chipError) warning(chip, `${t('probeError')}：${probe.chipError}`);
    else if (!probe?.chip) append(chip, element('p', 'ku-muted', t('chipEmpty')));
    else {
        if (probe.chip.family) row(chip, t('chipFamily'), probe.chip.family);
        if (probe.chip.core) row(chip, t('chipCore'), probe.chip.core);
        if (probe.chip.deviceId) row(chip, t('chipId'), probe.chip.deviceId);
    }
    const detect = element('div', 'ku-actions');
    append(detect, button(t('chipDetect'), 'detectAnyChip', true, !!probe?.detecting));
    append(chip, detect);
    append(body, chip);
}

function debugPage(body: HTMLElement): void {
    const quick = card(t('quickDebug'));
    append(quick, element('p', 'ku-muted', t('quickDebugHint')));
    const quickActions = element('div', 'ku-actions');
    append(quickActions, button(t('quickDebug'), 'debugQuick', true,
        view?.connection.backend === 'uv4' || !view?.project));
    append(quick, quickActions);
    append(body, quick);

    const debug = card(t('debug'));
    const cards = [
        ['launch', view?.debug?.launch, t('start'), 'debug', t('configureLaunch'), 'configureLaunch'],
        ['attach', view?.debug?.attach, t('attachDebug'), 'attach', t('configureAttach'), 'configureAttach']
    ] as const;
    for (const [, ready, startLabel, startAction, configLabel, configAction] of cards) {
        if (!ready) continue;
        const box = element('div', 'ku-debug-card');
        append(box, element('h3', 'ku-debug-title', ready.label));
        if (ready.reason) append(box, element('p', 'ku-muted', ready.reason));
        const group = element('div', 'ku-actions');
        append(group, button(startLabel, startAction, true, !ready.enabled));
        append(group, button(configLabel, configAction));
        append(box, group);
        append(debug, box);
    }
    if (!view?.debug) append(debug, element('p', 'ku-muted', t('noDetail')));
    append(body, debug);
}

function outputPage(body: HTMLElement): void {
    const output = card(t('output'));
    if (view?.detail) append(output, element('p', 'ku-muted', view.detail));
    append(output, element('p', 'ku-muted', view?.firmware ? `${t('firmware')}: ${view.firmware.name}` : t('noFirmware')));
    const group = element('div', 'ku-actions');
    append(group, button(t('buildLog'), 'output'), button(t('problems'), 'problems'), button(t('outputFolder'), 'openOutputFolder'));
    append(output, group);
    append(body, output);
}

function render(): void {
    const focus = document.activeElement instanceof HTMLElement ? document.activeElement.id : '';
    clear(root);
    if (!view) {
        const empty = element('div', 'empty-state');
        append(empty, element('p', 'empty-state-title', loaded ? t('empty') : t('loading')));
        append(root, empty);
        return;
    }
    const shell = element('div', 'ku-shell');
    const page = element('div', 'container ku-page');
    page.id = 'ku-flash-page';
    append(page, header());
    const tabs = panelTabs({
        id: 'ku-flash',
        panelId: 'ku-flash-panel',
        tabs: TABS.map(id => ({ id, label: t(TAB_LABEL[id]) })),
        active: state.tab,
        onSelect: id => {
            if (state.tab === id) return;
            state.tab = id as Tab;
            vscode.setState(state);
            render();
            document.getElementById(`ku-flash-tab-${id}`)?.focus();
        }
    });
    append(page, tabs.element);

    const body = element('div', 'ku-page');
    body.id = 'ku-flash-panel';
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('aria-labelledby', `ku-flash-tab-${state.tab}`);
    if (state.tab === 'overview') overviewPage(body);
    else if (state.tab === 'build') buildPage(body);
    else if (state.tab === 'flash') flashPage(body);
    else if (state.tab === 'probe') probePage(body);
    else if (state.tab === 'debug') debugPage(body);
    else outputPage(body);
    append(page, body);
    append(shell, page);
    append(root, shell);
    if (focus) document.getElementById(focus)?.focus();
}

document.body.className = 'ku-flash';
if (!root.isConnected) document.body.appendChild(root);
render();

window.addEventListener('message', event => {
    const message = event.data as { type?: string; data?: FlashView };
    if (message?.type !== 'data' || !message.data) return;
    view = message.data;
    loaded = true;
    render();
});

post({ type: 'ready' });
