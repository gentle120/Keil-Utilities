# 前端架构

五个编辑器面板（构建报告 / 烧录与调试 / 环境与工具 / 目标配置 / 文件编译参数）的前端实现说明。
迁移方案与分阶段记录见 [`frontend-optimization-plan.md`](frontend-optimization-plan.md)。

## 技术栈

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 组件框架 | Lit 3 | Light DOM 渲染（`createRenderRoot` 返回 `this`），外部 CSS 直接作用于组件内容 |
| 原生控件 | @vscode-elements/elements | 按需 import（如 `vscode-single-select` / `vscode-option`），不做全量引入 |
| 图标 | @vscode/codicons | 构建期拷入 `out/webview/assets/`，CSP `font-src` 放行 |
| 打包 | esbuild | 每入口 IIFE bundle，CSS 一并内联为同名 `.css` |

主参考 [Zephyr IDE](https://github.com/mylonics/zephyr-ide)（Apache-2.0，前端栈、卡片与内容区组织），
辅参考 [EIDE](https://github.com/github0null/eide)（MIT，桥接协议与会话状态）。复用文件带 SPDX 头，
许可证文本在 `LICENSES/`。Zephyr 的 200px 左侧栏只适合其 dashboard；Keil Utilities 的表单和诊断页
更依赖横向空间，因此多页使用顶部 tab，而不是照搬侧栏。

## 目录结构

```
src/webview/
  shared/
    ku-lit-element.ts      # KuLitElement 基类：light DOM + post/postCommand
    layout.ts              # ku-app-shell（顶部导航+内容）、pageHeader、statusPill
    widgets.ts             # card / badge / kv / statTile / memoryBar / phaseStrip / table
    panel-text.ts          # panelText(key, ...values) 读取宿主注入的文案包
    host-bridge.ts         # ready 握手 + 初始化超时 + 错误码
    webview.ts             # vscode API 单例 + format 格式化
    styles/
      layout.css           # 顶部导航、内容区、窄屏自适应
      components.css       # 卡片/按钮/徽章/表格/表单等共享组件
    base.css               # 全局令牌与排版
  report/                  # 构建报告：report-app + pages/* + components/memory-{tree,sunburst}
  flash/                   # 烧录与调试：flash-app + pages/{flash,probe,debug,output,build,connection}
  environment/             # 环境与工具：按用途分组导航
  settings/                # 目标配置：settings-app + settings-controller（纯逻辑）+ pages/*
  source/                  # 文件编译参数：生效选项、原始声明和编辑器配置
```

## 布局

`ku-app-shell` 提供 44px 顶部栏：左侧工程名/目标摘要，右侧横向页面 tab；下方是
`flex:1`、独立滚动的 `.ku-content`。`#root`、五个 `ku-*-app` 与 `.ku-layout` 形成完整
`display:flex; flex:1; min-width:0; min-height:0` 链，确保面板在编辑器任意宽度下真正撑满，
而不是让内容按自身宽度停在左侧。

导航语义为 `role=tablist` / `role=tab` / `aria-selected`，所有 tab 的 `aria-controls`
指向同一个稳定的 `ku-panel-active` 面板，面板的 `aria-labelledby` 跟随当前 tab；每个 tab
使用 roving `tabindex`，支持左右方向键、Home/End、Enter/Space。窄屏（≤ 720px）隐藏工程名
和图标，tab 等分宽度；≤ 560px 时 tab 改为固定 3 列网格并换行（6 个页面为 3×2，5 个页面
为 3+2）。烧录与调试沿用三列布局，≤ 320px 时切为两列；长标签可换行。
`body overflow:hidden` 避免页面外层滚动。

目标配置用 `flush` 内容模式，自管 `.settings-scroll` 滚动区。
2026-12-05 起设置页以「概览」为首 tab，概览中的目标信息、编译/内存/输出摘要可跳转对应页；
字段编辑停顿后自动保存，页首显示状态；输入无效或工程文件变化时保留草稿并说明原因。

### 面板工作台

- **环境与工具**按用途分组，就绪状态仅统计编译必需项。与烧录面板共用 `shared/page-position.ts` 恢复页签和滚动位置。
- **文件编译参数**由 `sourceOptionsPanel.ts` 生成显示数据。受信任工作区内可复制参数、定位路径，未受信任时使用只读文本视图。

- **烧录与调试**：复用构建报告的 `ku-app-shell`，顶部标签依次为「烧录」「芯片识别」「调试」「烧录日志」「编译」「高级连接」。默认的「烧录」（内部 ID `workbench`）显示当前工程目标或手选 ARM ELF 的实际路径、只读的烧录连接摘要和操作进度。探针、后端和连接参数在「高级连接」编辑；宿主按阻塞原因提供相应的配置、探针选择或工具设置入口。运行中切换到「烧录日志」仍可查看输出和停止操作。

  `FlashView.probe` 是烧录后端的探针列表，`FlashView.detector` 单独记录物理探针选择、枚举和读取结果。在受信任的工作区，可用 OpenOCD 和 CMSIS-DAP 或原生 ST-Link DAP，按精确序列号只读获取 SWD 标识，不依赖工程、ELF 或目标配置。枚举探针不等于识别芯片；读取结果区分部分标识与已识别芯片系列，不保证精确型号，也不写入烧录配置。

  固件与烧录连接按工程目标保存在工作区状态中（`flashSessions`），重启后恢复；烧录页、编辑器工具栏和「烧录」「编译后烧录」命令共用同一份配置与固件选择，不继承或写回 µVision 的下载和调试配置。ARM 目标的烧录后端只有 pyOCD、OpenOCD 与 J-Link；µVision 仅用于 C51/C251 烧录与调试。旧版按后端保存的 `flashProfiles` 在激活时迁入会话，之后只更新 `flashSessions`。OpenOCD 只为工程目标 ELF 和已知芯片建议目标脚本（如 `STM32F103C8` 对应 `target/stm32f1x.cfg`），不覆盖显式的板级或目标脚本，也不对手选 ELF 应用建议。安装预设在所选 OpenOCD 的安装中解析，在隔离目录运行；混用显式自定义脚本时，`source [find helper.cfg]` 会先搜索安装，再搜索工程目录。依赖 `source ./helper.cfg` 等工程相对路径的配置可改用显式目标 `.cfg`，保留原有工程工作目录。

  「调试」独立选择后端，只生成 `launch.json`，不启动调试。生成项以 `目标 (后端)` 命名，末尾的 `keilUtility` 绑定块记录工作区、相对工程路径和确切目标，旧绑定格式仍可读取。用户先编译，再按 F5；VS Code 通过 Keil Utilities 读取本次目标输出，直接使用原生 ELF，或从有效的 ARM AXF 准备按内容区分的 `.elf` 副本。使用 OpenOCD 时，生成项保留该 ELF 的调试符号，并由 OpenOCD 按加载段写入和校验，再复位暂停，避免 Keil 初始化数据被 GDB 的按节下载遗漏。显式 `loadFiles`、自定义启动命令及非生成项沿用用户配置；显式 `runToEntryPoint` 仍生效。生成项不支持 `preLaunchTask`，因为 VS Code 会在任务执行前解析命令变量。
- **目标配置**：`overview` 作为首 tab，展示目标身份、编译计数、内存区域和输出摘要；
  `compiler/paths/memory/output` 保留原结构化编辑，使用和概览相同的自动保存流程。保存历史按工程目标隔离，最多保留 20 条。
- **构建报告**：`overview` 是结论条 + 12 列双列仪表盘；结论条包含结果、错误/警告、目标/编译器/
  耗时和“重新编译”主操作。`components/history.ts` 展示同目标的构建历史、趋势和体积比较。

## 状态与桥接

- 每个面板 app 持有 `@state` 数据切片，宿主消息只更新对应切片，Lit 增量重渲染。
- 页面组件接收数据属性（report/flash/environment/source）或控制器引用 + revision（settings）。
  设置面板保留隐藏页面的字段状态与滚动位置，切回页面时刷新。
- `host-bridge.readyHandshake` 统一 ready 握手与 2 秒初始化超时（错误码 `INIT_TIMEOUT`）。
- 消息协议保持不变：report/flash/environment 用 `{type}`，settings 用 `{action}`。

## 国际化

宿主在生成 HTML 时注入合并文案包 `<script type="application/json" id="ku-messages">`（带 CSP nonce）：
`src/strings.ts` 的 `uiStrings` 主表 + `src/webviewText.ts` 的面板补充表（补充表优先）。
webview 用 `panelText(key, ...values)` 读取，支持 `{0}` 占位符，缺失 key 回退到 key 并 warn。
目标配置的文案随 `settings` 消息下发（`data.text`），控制器直接读取。

## 构建链

```
tsc -p ./                              → out/src/        (宿主, CommonJS)
tsc -p tsconfig.webview.json --noEmit  → 仅类型检查
node scripts/esbuild-webview.cjs       → out/webview/{report,flash,environment,settings,source}/index.{js,css}
node scripts/stage-assets.cjs          → out/webview/assets/codicon.{css,ttf}
```

依赖（lit / @vscode-elements / @vscode/codicons）在 `dependencies`，产物进 vsix；
`.vscodeignore` 不放大 `node_modules`。

## 测试

- `test/target-settings-draft.test.cjs`：控制器行为（草稿版本/边界/隔离、校验、序列化、磁盘变更）。
- `test/ui/{report,flash,environment,source}-smoke.cjs`、`test/target-settings-smoke.cjs`：
  Playwright 冒烟，注入真实文案包与 mock VS Code API，断言导航、控件、消息协议与响应式布局。
  flash 冒烟覆盖固件切换与恢复、无工程芯片识别、两类探针的独立选择、日志进度和窄窗标签布局。
  report 冒烟断言唯一结论条、双列网格、内存 region 行、`rebuild` 消息与 360px 窄窗；
  target settings 冒烟覆盖概览首 tab、278px/1030px 布局与自动保存。
- `npm run compile && npm run lint && npm run test:unit && npm run test:ui`。
