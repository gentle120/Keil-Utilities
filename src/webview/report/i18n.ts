import { localize } from '../shared/webview.js';

const zh: Record<string, string> = {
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
};

const en: Record<string, string> = {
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
};

export function translator(language: string | undefined) {
    return (key: string): string => zh[key] !== undefined || en[key] !== undefined
        ? localize(language, zh[key] ?? key, en[key] ?? key)
        : key;
}
