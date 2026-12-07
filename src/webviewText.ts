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
    navLabel: '页面导航',
    title: '构建报告', 'raw-map': '原始 .map', cancelled: '已取消', kind: '类型', notes: '备注', info: '信息',
    overview: '概览', compile: '编译', diagnostics: '诊断', memory: '内存', artifacts: '产物', log: '日志',
    buildAttributes: '构建属性', buildOutputs: '构建与输出', memorySummary: '内存摘要', memoryBreakdown: '内存分布',
    noMemoryBreakdown: '没有可用的内存分段数据。',
    'no-data': '还没有构建数据。编译一次后这里会显示完整报告。',
    'refresh': '刷新', 'rebuild': '重新编译', 'export': '导出', 'open': '打开', 'reveal': '在文件夹中显示', 'open-map': '打开原始 .map',
    result: '结果', errors: '错误', warnings: '警告', elapsed: '耗时', compiler: '编译器', built: '构建时间', target: '目标',
    success: '成功', failed: '失败', unknown: '未知', running: '构建中',
    'flash': 'Flash', 'ram': 'RAM', used: '已用', capacity: '总容量', 'no-capacity': '总容量未知', 'memory-free': '剩余', delta: '变化',
    'linker-limit': '链接上限', 'chip-capacity': '芯片总容量',
    'memory-title': '内存占用', 'memory-all': '总计', 'memory-mode': '视图', 'search': '搜索模块或符号',
    searchListOnly: '仅过滤下方列表',
    sunburstKeyboardHint: '使用方向键浏览内存扇区，按 Enter 选择。',
    'no-map': '当前目标没有可用的链接列表（.map / .m51 / .m251）。', 'enable-listing': 'ARM 工程可在目标设置 → 输出中打开「生成完整 MAP」，然后重建。也可在 Keil 的 Listing 页开启链接列表。',
    'no-map-data': '无法从链接列表读取内存明细。',
    'table-symbol': '符号', 'table-size': '大小', 'table-percent': '占比', 'table-region': '区域', 'table-module': '模块',
    'table-code': 'Code', 'table-ro': 'RO', 'table-rw': 'RW', 'table-zi': 'ZI', 'table-total': '合计',
    'units-title': '编译单元', 'units-empty': '没有逐文件编译记录（日志里没有 compiling 行）。',
    'phase-compile': '编译', 'phase-link': '链接', 'phase-post': '后处理',
    'diagnostics-empty': '没有诊断信息。', 'diagnostics-filter': '全部', 'file': '文件', 'message': '消息',
    'artifacts-empty': '输出目录里还没有产物。', 'artifacts-primary': '固件', 'modified': '修改时间', 'size': '大小',
    'log-empty': '没有构建日志。', 'log-truncated': '日志过长，只显示末尾部分。', 'log-follow': '跟随末尾',
    'copy': '复制', 'copied': '已复制', 'copy-failed': '复制失败',
    'init-timeout': '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
};

const reportEn: Record<string, string> = {
    navLabel: 'Panel pages',
    title: 'Build Report', 'raw-map': 'Raw .map', cancelled: 'Cancelled', kind: 'Kind', notes: 'Notes', info: 'Info',
    overview: 'Overview', compile: 'Compile', diagnostics: 'Diagnostics', memory: 'Memory', artifacts: 'Artifacts', log: 'Log',
    buildAttributes: 'Build attributes', buildOutputs: 'Build and outputs', memorySummary: 'Memory summary', memoryBreakdown: 'Memory breakdown',
    noMemoryBreakdown: 'No memory section data available.',
    'no-data': 'No build data yet. Build the target once to populate the report.',
    refresh: 'Refresh', rebuild: 'Rebuild', export: 'Export', open: 'Open', reveal: 'Reveal in File Explorer', 'open-map': 'Open raw .map',
    result: 'Result', errors: 'Errors', warnings: 'Warnings', elapsed: 'Elapsed', compiler: 'Compiler', built: 'Built', target: 'Target',
    success: 'Succeeded', failed: 'Failed', unknown: 'Unknown', running: 'Building',
    flash: 'Flash', ram: 'RAM', used: 'Used', capacity: 'Total capacity', 'no-capacity': 'Total capacity unknown', 'memory-free': 'Free', delta: 'Delta',
    'linker-limit': 'Linker limit', 'chip-capacity': 'Total chip capacity',
    'memory-title': 'Memory usage', 'memory-all': 'Total', 'memory-mode': 'View', search: 'Filter modules or symbols',
    searchListOnly: 'Filters the list below only',
    sunburstKeyboardHint: 'Use the arrow keys to inspect memory regions and Enter to select.',
    'no-map': 'No linker listing (.map / .m51 / .m251) is available for this target.', 'enable-listing': 'For ARM, enable “Generate full MAP” under Target Settings → Output, then rebuild. You can also enable linker listings on the Keil Listing tab.',
    'no-map-data': 'No memory details could be read from the linker listing.',
    'table-symbol': 'Symbol', 'table-size': 'Size', 'table-percent': '%', 'table-region': 'Region', 'table-module': 'Module',
    'table-code': 'Code', 'table-ro': 'RO', 'table-rw': 'RW', 'table-zi': 'ZI', 'table-total': 'Total',
    'units-title': 'Compile units', 'units-empty': 'No per-file compile records (no “compiling” lines in the log).',
    'phase-compile': 'Compile', 'phase-link': 'Link', 'phase-post': 'Post-process',
    'diagnostics-empty': 'No diagnostics.', 'diagnostics-filter': 'All', file: 'File', message: 'Message',
    'artifacts-empty': 'No artifacts in the output directory yet.', 'artifacts-primary': 'Firmware', modified: 'Modified', size: 'Size',
    'log-empty': 'No build log.', 'log-truncated': 'Log is long; only the tail is shown.', 'log-follow': 'Follow tail',
    copy: 'Copy', copied: 'Copied', 'copy-failed': 'Copy failed',
    'init-timeout': 'Panel initialization timed out waiting for extension data. Close and reopen the panel.'
};

const flashZh: Record<string, string> = {
    title: '烧录与调试', loading: '正在读取状态…', empty: '未打开 Keil 工程',
    navLabel: '烧录与调试页面', tabProbe: '芯片识别',
    connection: '烧录连接', backend: '后端', probeLabel: '探针', chooseProbe: '选择探针',
    probeScan: '刷新探针', probeScanning: '正在扫描探针…', probeAmbiguous: '编号不唯一',
    usbProbePresent: 'USB 已连接：',
    physicalProbe: '物理探针', manualDetectionProbe: '手动选择', probeToolSettings: 'OpenOCD 设置',
    detectionProbesListed: '已列出 {0} 个探针', detectionNoProbes: '未列出探针',
    detectionResult: 'SWD 识别结果', detectionRead: '只读识别（SWD）', detectionReading: '正在读取 SWD 标识…',
    detectionNoResult: '暂无识别结果', detectionUnavailable: '芯片识别不可用',
    detectionIdentified: '已识别芯片系列', detectionPartial: '部分识别', deviceFamily: '芯片系列', deviceCore: '内核', deviceId: '设备 ID',
    deviceModel: '芯片型号', deviceModelCandidates: '候选：{0}', deviceModelUnknown: '未识别', detectionProjectDevice: '工程目标',
    firmwareAndTarget: '固件', chip: '芯片', targetConfig: '目标配置', targetConfigSuggested: '建议目标配置',
    targetElf: '目标 ELF', manualElf: '手选 ELF', browseElf: '浏览 ELF…', useTargetElf: '恢复目标 ELF',
    targetHex: '目标 HEX', noHex: '没有可用的 HEX', openHex: '打开 HEX',
    noFirmware: '没有可用的 ELF', recent: '最新', old: '较旧', unknown: '未验证来源', unavailableFirmware: '不可用', unavailableValue: '—',
    actions: '操作', ready: '已就绪', blocked: '未就绪', blockedHint: '当前配置不能执行烧录',
    running: '进行中', stop: '停止', flash: '烧录', debug: '调试',
    debugBackend: '调试后端', debugSymbols: '调试产物来源', debugLaunchFile: '配置文件', configureDebug: '一键配置 Cortex-Debug',
    output: '烧录日志', emptyLog: '暂无烧录日志', openOutput: '打开输出',
    advancedConnection: '高级连接', flashSettings: '连接参数', toolSettings: '工具设置',
    tabBuild: '编译', compile: '编译', rebuild: '重新编译', clean: '清理', viewReport: '构建报告',
    buildAndFlash: '编译并烧录', buildAndFlashTargetOnly: '编译并烧录仅用于目标 ELF',
    buildUnavailable: '当前没有可编译的活动目标', noBuild: '还没有构建结果', artifacts: '产物',
    problems: '问题列表', outputFolder: '打开输出目录', refreshArtifacts: '刷新产物',
    'init-timeout': '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
};

const flashEn: Record<string, string> = {
    title: 'Flash & Debug', loading: 'Loading state…', empty: 'No Keil project open',
    navLabel: 'Flash & Debug pages', tabProbe: 'Chip identification',
    connection: 'Programming connection', backend: 'Backend', probeLabel: 'Probe', chooseProbe: 'Select a probe',
    probeScan: 'Refresh probes', probeScanning: 'Scanning probes…', probeAmbiguous: 'Duplicate ID',
    usbProbePresent: 'Connected via USB:',
    physicalProbe: 'Physical probe', manualDetectionProbe: 'Set manually', probeToolSettings: 'OpenOCD settings',
    detectionProbesListed: 'Probes listed: {0}', detectionNoProbes: 'No probes listed',
    detectionResult: 'SWD identification result', detectionRead: 'Read chip (SWD)', detectionReading: 'Reading SWD identifiers…',
    detectionNoResult: 'No identification result', detectionUnavailable: 'Chip identification unavailable',
    detectionIdentified: 'Family identified', detectionPartial: 'Partial identification', deviceFamily: 'Device family', deviceCore: 'Core', deviceId: 'Device ID',
    deviceModel: 'Chip model', deviceModelCandidates: 'Candidates: {0}', deviceModelUnknown: 'Unidentified', detectionProjectDevice: 'Project device',
    firmwareAndTarget: 'Firmware', chip: 'Device', targetConfig: 'Target config', targetConfigSuggested: 'Suggested target config',
    targetElf: 'Target ELF', manualElf: 'Custom ELF', browseElf: 'Browse ELF…', useTargetElf: 'Use target ELF',
    targetHex: 'Target HEX', noHex: 'No HEX available', openHex: 'Open HEX',
    noFirmware: 'No ELF available', recent: 'Current', old: 'Stale', unknown: 'Unverified', unavailableFirmware: 'Unavailable', unavailableValue: '—',
    actions: 'Actions', ready: 'Ready', blocked: 'Not ready', blockedHint: 'The current configuration cannot flash',
    running: 'Running', stop: 'Stop', flash: 'Flash', debug: 'Debug',
    debugBackend: 'Debug server', debugSymbols: 'Debug artifact source', debugLaunchFile: 'Configuration file', configureDebug: 'Configure Cortex-Debug',
    output: 'Flash log', emptyLog: 'No flash log yet', openOutput: 'Open output',
    advancedConnection: 'Advanced connection', flashSettings: 'Connection settings', toolSettings: 'Tool settings',
    tabBuild: 'Build', compile: 'Build', rebuild: 'Rebuild', clean: 'Clean', viewReport: 'Build report',
    buildAndFlash: 'Build and flash', buildAndFlashTargetOnly: 'Build and flash requires the target ELF',
    buildUnavailable: 'No active target is available to build', noBuild: 'No build yet', artifacts: 'Artifacts',
    problems: 'Problems', outputFolder: 'Open output folder', refreshArtifacts: 'Refresh artifacts',
    'init-timeout': 'Panel initialization timed out waiting for extension data. Close and reopen the panel.'
};

const environmentZh: Record<string, string> = {
    navLabel: '页面导航',
    title: '环境与工具', subtitle: '当前工作区解析到的 Keil、编译器与调试器工具。',
    recheck: '重新检查', empty: '还没有环境检查结果。可在「工具」视图运行「检查环境」。', loading: '正在读取环境…',
    ready: '就绪', missing: '缺失', error: '错误', unchecked: '未检查',
    locate: '定位', fix: '打开设置', count: '{0}/{1} 就绪',
    'group-overview': '概览', 'group-keil': 'Keil', 'group-compiler': '编译器', 'group-python': 'Python',
    'group-debugger': '调试器', 'group-flash': '烧录工具', 'group-other': '其他',
    'init-timeout': '面板初始化超时：未收到扩展数据。请关闭后重新打开面板。'
};

const environmentEn: Record<string, string> = {
    navLabel: 'Panel pages',
    title: 'Environment & tools', subtitle: 'Keil, compilers and debugger tools resolved for this workspace.',
    recheck: 'Check again', empty: 'No environment checks yet. Run “Check environment” from the Tools view.', loading: 'Loading environment…',
    ready: 'Ready', missing: 'Missing', error: 'Error', unchecked: 'Not checked',
    locate: 'Locate', fix: 'Open settings', count: '{0}/{1} ready',
    'group-overview': 'Overview', 'group-keil': 'Keil', 'group-compiler': 'Compilers', 'group-python': 'Python',
    'group-debugger': 'Debuggers', 'group-flash': 'Flash tools', 'group-other': 'Other',
    'init-timeout': 'Panel initialization timed out waiting for extension data. Close and reopen the panel.'
};

const toolInstallZh = {
    'toolInstall-openocd': '安装 OpenOCD', 'toolInstall-openocd-busy': '正在安装 OpenOCD…',
    'toolInstall-pyocd': '安装 pyOCD', 'toolInstall-pyocd-busy': '正在安装 pyOCD…',
    'toolInstall-jlink': '下载 J-Link', 'toolInstall-jlink-busy': '正在打开 J-Link 下载页…'
};

const toolInstallEn = {
    'toolInstall-openocd': 'Install OpenOCD', 'toolInstall-openocd-busy': 'Installing OpenOCD…',
    'toolInstall-pyocd': 'Install pyOCD', 'toolInstall-pyocd-busy': 'Installing pyOCD…',
    'toolInstall-jlink': 'Download J-Link', 'toolInstall-jlink-busy': 'Opening the J-Link download page…'
};

const supplement: Record<WebviewPanelId, { zh: Record<string, string>; en: Record<string, string> }> = {
    report: { zh: reportZh, en: reportEn },
    flash: { zh: { ...flashZh, ...toolInstallZh }, en: { ...flashEn, ...toolInstallEn } },
    environment: { zh: { ...environmentZh, ...toolInstallZh }, en: { ...environmentEn, ...toolInstallEn } }
};

/**
 * Merged bundle injected into a panel's webview: the common host main table plus
 * the panel supplement (supplement wins). `language` is the VS Code display
 * language (e.g. `zh-cn`, `en`); it is normalized to the host `Language` form.
 */
export function webviewMessages(panel: WebviewPanelId, language: string): Record<string, string> {
    const lang: Language = language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    return { ...uiStrings(lang), ...supplement[panel][lang === 'zh-CN' ? 'zh' : 'en'] };
}
