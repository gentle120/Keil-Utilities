/**
 * Webview text supplement (host side).
 *
 * The three editor-area panels each carried their own inline dictionary
 * (report/i18n.ts, flash/index.ts TEXT, environment/index.ts TEXT). Those tables
 * are relocated here verbatim — keys unchanged — so the host can inject one
 * merged bundle per panel: the common `uiStrings` main table plus the panel's
 * own supplement (supplement wins). The webview reads the injected JSON through
 * `panelText`; it never imports this module.
 *
 * NOTE: this lives on the host side (src/, not src/webview/) because
 * tsconfig.json excludes src/webview/** from the host compilation. The plan's
 * suggested path src/webview/shared/text/webview-text.ts is webview-side and
 * cannot be imported by the host; the injected-JSON mechanism makes a webview
 * copy unnecessary.
 *
 * Per-panel tables are kept separate (not flattened across panels) because the
 * panels reuse keys such as `title`, `empty`, `loading` with different wording.
 */
import { uiStrings, type Language } from './strings';

export type WebviewPanelId = 'report' | 'flash' | 'environment';

const reportZh: Record<string, string> = {
    title: '构建报告', 'raw-map': '原始 .map', cancelled: '已取消', kind: '类型', notes: '备注', info: '信息',
    overview: '概览', compile: '编译', diagnostics: '诊断', memory: '内存', artifacts: '产物', log: '日志',
    'no-data': '还没有构建数据。编译一次后这里会显示完整报告。',
    'refresh': '刷新', 'export': '导出', 'open': '打开', 'reveal': '在文件夹中显示', 'open-map': '打开原始 .map',
    result: '结果', errors: '错误', warnings: '警告', elapsed: '耗时', compiler: '编译器', built: '构建时间', target: '目标',
    success: '成功', failed: '失败', unknown: '未知', running: '构建中',
    'flash': 'Flash', 'ram': 'RAM', used: '已用', capacity: '容量', 'no-capacity': '未配置容量', delta: '变化',
    'memory-title': '内存占用', 'memory-all': '总计', 'memory-mode': '视图', 'search': '搜索模块或符号',
    'no-map': '没有找到链接列表文件（.map / .m51）。', 'enable-listing': '在 Keil 目标选项的 Linker 页勾选 “Linker Listing / Memory Map” 后重新构建即可。',
    'table-symbol': '符号', 'table-size': '大小', 'table-percent': '占比', 'table-region': '区域', 'table-module': '模块',
    'table-code': 'Code', 'table-ro': 'RO', 'table-rw': 'RW', 'table-zi': 'ZI', 'table-total': '合计',
    'units-title': '编译单元', 'units-empty': '没有逐文件编译记录（日志里没有 compiling 行）。',
    'phase-compile': '编译', 'phase-link': '链接', 'phase-post': '后处理',
    'diagnostics-empty': '没有诊断信息。', 'diagnostics-filter': '全部', 'file': '文件', 'message': '消息',
    'artifacts-empty': '输出目录里还没有产物。', 'artifacts-primary': '固件', 'modified': '修改时间', 'size': '大小',
    'log-empty': '没有构建日志。', 'log-truncated': '日志过长，只显示末尾部分。', 'log-follow': '跟随末尾',
    'copy': '复制', 'copied': '已复制',
    'init-timeout': '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
};

const reportEn: Record<string, string> = {
    title: 'Build Report', 'raw-map': 'Raw .map', cancelled: 'Cancelled', kind: 'Kind', notes: 'Notes', info: 'Info',
    overview: 'Overview', compile: 'Compile', diagnostics: 'Diagnostics', memory: 'Memory', artifacts: 'Artifacts', log: 'Log',
    'no-data': 'No build data yet. Build the target once to populate the report.',
    refresh: 'Refresh', export: 'Export', open: 'Open', reveal: 'Reveal in File Explorer', 'open-map': 'Open raw .map',
    result: 'Result', errors: 'Errors', warnings: 'Warnings', elapsed: 'Elapsed', compiler: 'Compiler', built: 'Built', target: 'Target',
    success: 'Succeeded', failed: 'Failed', unknown: 'Unknown', running: 'Building',
    flash: 'Flash', ram: 'RAM', used: 'Used', capacity: 'Capacity', 'no-capacity': 'No capacity configured', delta: 'Delta',
    'memory-title': 'Memory usage', 'memory-all': 'Total', 'memory-mode': 'View', search: 'Filter modules or symbols',
    'no-map': 'No linker listing (.map / .m51) was found.', 'enable-listing': 'Enable “Linker Listing / Memory Map” in the Keil target options, then rebuild.',
    'table-symbol': 'Symbol', 'table-size': 'Size', 'table-percent': '%', 'table-region': 'Region', 'table-module': 'Module',
    'table-code': 'Code', 'table-ro': 'RO', 'table-rw': 'RW', 'table-zi': 'ZI', 'table-total': 'Total',
    'units-title': 'Compile units', 'units-empty': 'No per-file compile records (no “compiling” lines in the log).',
    'phase-compile': 'Compile', 'phase-link': 'Link', 'phase-post': 'Post-process',
    'diagnostics-empty': 'No diagnostics.', 'diagnostics-filter': 'All', file: 'File', message: 'Message',
    'artifacts-empty': 'No artifacts in the output directory yet.', 'artifacts-primary': 'Firmware', modified: 'Modified', size: 'Size',
    'log-empty': 'No build log.', 'log-truncated': 'Log is long; only the tail is shown.', 'log-follow': 'Follow tail',
    copy: 'Copy', copied: 'Copied',
    'init-timeout': 'Panel initialization timed out waiting for extension data. Close and reopen the panel.'
};

const flashZh: Record<string, string> = {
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
    diagUnknown: '烧录失败', diagUnknownNext: '打开输出查看完整日志，定位第一条错误。',
    'init-timeout': '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
};

const flashEn: Record<string, string> = {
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
    diagUnknown: 'Flash failed', diagUnknownNext: 'Open the output and read the first error in the full log.',
    'init-timeout': 'Panel initialization timed out waiting for extension data. Close and reopen the panel.'
};

const environmentZh: Record<string, string> = {
    title: '工具链环境', subtitle: '当前工作区解析到的 Keil、编译器与调试器工具。',
    recheck: '重新检查', empty: '还没有环境检查结果。可在「工具」视图运行「检查环境」。', loading: '正在读取环境…',
    ready: '就绪', missing: '缺失', error: '错误', unchecked: '未检查',
    locate: '定位', fix: '打开设置', count: '{0}/{1} 就绪',
    'group-overview': '概览', 'group-keil': 'Keil', 'group-compiler': '编译器', 'group-python': 'Python',
    'group-debugger': '调试器', 'group-flash': '烧录工具', 'group-other': '其他',
    'init-timeout': '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
};

const environmentEn: Record<string, string> = {
    title: 'Toolchain environment', subtitle: 'Keil, compilers and debugger tools resolved for this workspace.',
    recheck: 'Check again', empty: 'No environment checks yet. Run “Check environment” from the Tools view.', loading: 'Loading environment…',
    ready: 'Ready', missing: 'Missing', error: 'Error', unchecked: 'Not checked',
    locate: 'Locate', fix: 'Open settings', count: '{0}/{1} ready',
    'group-overview': 'Overview', 'group-keil': 'Keil', 'group-compiler': 'Compilers', 'group-python': 'Python',
    'group-debugger': 'Debuggers', 'group-flash': 'Flash tools', 'group-other': 'Other',
    'init-timeout': 'Panel initialization timed out waiting for extension data. Close and reopen the panel.'
};

const supplement: Record<WebviewPanelId, { zh: Record<string, string>; en: Record<string, string> }> = {
    report: { zh: reportZh, en: reportEn },
    flash: { zh: flashZh, en: flashEn },
    environment: { zh: environmentZh, en: environmentEn }
};

/** The panel's own supplement table for a language (keys unchanged). */
export function webviewSupplement(panel: WebviewPanelId, language: string): Record<string, string> {
    return language.toLowerCase().startsWith('zh') ? supplement[panel].zh : supplement[panel].en;
}

/**
 * Merged bundle injected into a panel's webview: the common host main table plus
 * the panel supplement (supplement wins). `language` is the VS Code display
 * language (e.g. `zh-cn`, `en`); it is normalized to the host `Language` form.
 */
export function webviewMessages(panel: WebviewPanelId, language: string): Record<string, string> {
    const lang: Language = language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    return { ...uiStrings(lang), ...supplement[panel][lang === 'zh-CN' ? 'zh' : 'en'] };
}
