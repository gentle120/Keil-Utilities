# Keil Utilities 前端优化方案（参考 Zephyr IDE 与 EIDE）

> 状态：M0–M6 与 M7 的 UI 部分已实现（2026-12-05）· 实现说明见 `frontend-architecture.md`
> 参考项目：`D:/Desktop/tools/keil plugin/zephyr-ide`（Apache-2.0，主参考）、
> `D:/Desktop/tools/keil plugin/eide`（MIT，辅参考）
> 目标工程：`D:/Desktop/tools/keil plugin/keil utility`
>
> 2026-12-05 收口：四面板统一为顶部 tab；修复 `ku-*-app` 未撑满导致的内容区宽度丢失；
> 烧录页补齐主操作并把“需先编译/探针占用”翻译成可执行原因；输出页更名“工具/日志与工具”；
> 内存页 tab、树、旭日图与报告诊断列表补齐键盘/ARIA；360px 窄窗冒烟通过。
>
> 2026-12-05 三面板收口：仿真配置改为「结论条 + 7:5 驾驶舱」，目标配置新增「概览」首 tab
> 并改为显式保存，构建报告改为「结论条 + 双列仪表盘」并新增重新编译动作；F0–F3 已完成，
> 详见 `frontend-architecture.md` 的「三面板工作台」。

---

## 1. 结论摘要

把 Keil Utilities 的 4 个 webview 面板，从「手写 DOM + 内联字符串 HTML」迁移到 **Lit 3 + @vscode-elements + codicon**，
布局统一为 **顶部导航 + 单列内容区**。Zephyr 的 200px 左侧栏在其 dashboard 里成立，但 Keil 的
烧录/设置页是宽度敏感的表单，侧栏会直接吃掉内容宽度；截图里的裁切正是这一矛盾的极端表现。
因此保留 Zephyr 的卡片、间距和顶部品牌区，把导航改为横向 tab。

设计语言以 **zephyr-ide** 为主参考（前端栈、卡片与内容区组织），**EIDE** 为辅参考（工程树信息分层、
主题映射、桥接协议与工具链交互）。EIDE 的 Vue/Naive UI 栈不引入，只借鉴其设计模式。

| 决策项 | 结论 |
| --- | --- |
| 技术栈 | 引入 `lit`、`@vscode-elements/elements`、`@vscode/codicons`；webview 改用 esbuild 打包 |
| 布局 | 全部 4 个面板改为顶部 tab + 单列内容；原有 tab 一一映射为导航项，窄窗不隐藏页面 |
| 覆盖范围 | 构建报告 / 仿真配置 / 环境检查 / Target 设置（4 个面板全量） |
| 参考项目 | zephyr-ide（主：前端栈 + 两栏布局）、EIDE（辅：信息分层 + 交互模式） |
| 风险控制 | 分 7 个阶段，每阶段独立可验收、可回退；Target 设置用「逻辑抽离 + 视图重写」而非整段重写 |

预计工程量：**7 个阶段。M0–M6 是前端重构主线，M7 是 EIDE 衍生的功能补强（可独立取舍）。**

---

## 2. 现状诊断

### 2.1 Keil Utilities 前端现状

| 文件 | 体量 | 问题 |
| --- | --- | --- |
| `src/webview/flash/index.ts` | 25 KB 单文件 | 6 个 tab 的全部逻辑挤在一个文件；i18n 字典内联；每次状态变化整页 clear(root) 重绘 |
| `src/webview/report/index.ts` + `report/*` | 6 个文件，约 35 KB | 结构尚可，但同样是命令式 DOM；report/memory.ts 手写 SVG 旭日图（与 zephyr 的 d3 实现重复） |
| `src/webview/environment/index.ts` | 4.5 KB | 逻辑简单，但每次渲染 root.textContent = '' 全量重建 |
| `src/targetSettingsHtml.ts` + `media/target-settings.js` | 37 KB JS + 13.7 KB CSS + 1.6 KB 文本表 | 完全独立于其余面板的第二套技术栈：字符串拼 HTML、IIFE 脚本、getElementById 取控件、lucide 图标做 CSS mask |

其他共性问题：

1. **图标体系缺失**：全扩展仅 4 处 codicon 引用（base.css），界面图标靠字符代替。
   Target 设置用 `lucide-static` 的 5 个 SVG 做 mask（scripts/stage-icons.cjs）。
2. **i18n 有 5 套字典**：`src/strings.ts`（57 KB，host 侧）、`report/i18n.ts`、`flash/index.ts` 内联、
   `environment/index.ts` 内联、`media/settings-text.js`。中英 casing 还不统一（zh-CN vs zh-cn）。
3. **表单控件是原生 select / input**，没有 VS Code 原生观感。
4. **无图标字体**：codicon 字体文件未引入。
5. **构建链是 tsc 双编译 + 手工拷贝 CSS**：`scripts/stage-webview.cjs` 逐个 cpSync 样式表路径，
   路径写死在 `src/reportPanel.ts:131-135`、`src/flashPanel.ts:48-51`、`src/environmentPanel.ts:44-48`。

### 2.2 zephyr-ide 可借鉴点（主参考）

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| **内容区与卡片** | `dashboard-panel.css` 的 .dashboard-content / 卡片间距 | `flex:1` 独立滚动、20/28/32 内容内边距、卡片层级；body overflow:hidden 避免双滚动条。侧栏本身不照搬 |
| **左导航语义化** | `dashboard-app.ts` 的 PAGES + .dashboard-nav-item | role=tablist + role=tab + aria-selected，支持上下键导航、aria-orientation=vertical |
| **细粒度响应式状态** | `dashboard-app.ts` 的 @state 切片 | 每个数据切片独立 @state，只有受影响组件重渲染；内存刷新不会重置用户当前的旭日图焦点 |
| **Light DOM 渲染** | `webview_shared/lit-base.ts` 的 createRenderRoot 返回 this | 外部 CSS 依然作用于组件内容，无需 Shadow DOM 样式注入 |
| **codicon 字体** | `DashboardPanel.ts` 的 codicon.css | @font-face + font-src cspSource，配合 link id=vscode-codicon-stylesheet |
| **VS Code 原生控件** | `@vscode-elements/elements` | vscode-single-select / vscode-table / vscode-badge / vscode-checkbox / vscode-textfield |
| **宿主注入文案包** | `webview_shared/panel-text.ts` + webviewMessages(nonce) | 宿主把 key:text 注入 webview，webview 用 panelText(key) 取；支持 {0} 占位符 |
| **可排序树表** | `memory/memory-tree-table.ts` | 按大小/名称排序、选中时自动展开祖先并滚动进视口 |
| **esbuild 打包** | `package.json` 的 esbuild-webview-base | 一次 bundle 多个入口，--format=iife --platform=browser |
### 2.3 EIDE 可借鉴点

EIDE（github0null/eide，MIT）的主体界面是 VS Code 树视图而非 webview，但它在**工程树的信息架构**与
**主题/协议工程**上积累了大量经验，值得直接借鉴。

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| **树视图的信息分层** | `src/EIDEProjectExplorer.ts`（351 KB） | 「工程 → 配置(Flavor) → 源码树 → 文件」的层级；源码同时支持**物理目录**与**虚拟目录**两种形态（`filesystem_folder_add` / `virtual_folder_add` 系列命令），文件可挂在多个目录下 |
| **配置(Flavor)模型** | `EIDETypeDefine.ts` 的 `ProjectConfiguration` | 一个工程下多个编译配置，每份配置独立持有编译选项；对应 Keil Utilities 的 target 概念，但 EIDE 的配置切换更轻量 |
| **VS Code 主题变量映射** | `src/html/callgraph_view/src/composables/useVscodeNaiveTheme.ts` | 把 `--vscode-*` 变量读出来，映射到 UI 库的 theme overrides；亮/暗主题按背景亮度自动判定（`isDarkBackground` 按亮度公式 0.299/0.587/0.114 计算） |
| **宿主-前端桥接协议** | `src/html/callgraph_view/src/host-bridge.ts` | 显式的 `ready() / loadReport() / onReportUpdated()` 三段式，带 `HostBridgeError` 错误码（NO_INLINE_DATA / WEBVIEW_INIT_TIMEOUT / INVALID_INIT）与 2 秒初始化超时 |
| **页面会话状态** | `src/html/callgraph_view/src/composables/usePageSessionState.ts` | 侧栏切换页面时保留选中项、搜索词、布局方向、滚动位置（模块级 ref，不随组件卸载丢失） |
| **源码级功能操作** | `_cl.eide.project.source.*` 系列命令 | 单文件编译、查看反汇编、复制路径/相对路径、修改单文件附加参数、排除/取消排除、CMSIS 配置向导 |
| **构建产物与工具链操作** | `eide.project.*` / `eide.operation.*` | 编译/重编/清理/构建并烧录、查看构建参数、生成 Makefile、切换工具链与下载器、擦除整片 Flash |

**EIDE 的技术栈不直接照搬**：其 `callgraph_view` 用的是 Vue 3 + Naive UI + Vue Flow + Vite，
依赖体积和构建复杂度都远高于 Keil Utilities 的实际需求。本方案只借鉴其**设计模式**（主题映射、
桥接协议、会话状态、信息分层），前端框架仍采用与 zephyr-ide 一致的 Lit，以保持两个参考项目的
设计语言统一。

### 2.4 功能缺口对照（Keil Utilities 已有 / 可借鉴补强）

Keil Utilities 现有 85 个命令，功能面已相当完整。下表只列**前端呈现层面**值得借鉴补强的项，
不涉及新增后端能力。

| 能力 | zephyr-ide | EIDE | Keil Utilities 现状 | 建议 |
| --- | --- | --- | --- | --- |
| 构建摘要（属性/命令/内存） | ✅ Summary 页 | ✅ 构建参数展示 | ✅ 报告概览页 | 补充：内存占比条按 region 分组（已有），加「ROM/RAM 容量上限」对比条 |
| 内存占用可视化 | ✅ 旭日图 + 可排序树表 + d3 | ✅ mem_layout_view | ✅ 旭日图 + 树表 | 补 EIDE 的**按 section 布局视图**（Keil 的 IROM/IRAM 分段），与旭日图并列 |
| 符号/调用图 | ❌ | ✅ Callgraph + Stack Usage | ❌（仅有 map 符号浏览 `mapSymbols`） | **高价值缺口**：可基于现有 map 解析数据做栈用量/调用图前端（M6+ 可选） |
| 源码树操作 | ✅ 树视图 | ✅ 虚拟/物理目录双形态 | ✅ 树视图 + 增删改 | 借鉴 EIDE：文件右键补「复制相对路径」「查看反汇编」 |
| 工具链配置向导 | ✅ Setup/SDK 面板 | ✅ install_toolchain 引导 | ✅ 环境检查 + 工具设置 | 借鉴 EIDE：缺失工具给出**一键下载页 + 手动指定路径**双入口（keil 已有，改为 vscode-elements 控件） |
| 串口监视器 | ❌ | ✅ 串口监视 | ✅ serialMonitor（独立命令） | 借鉴：并入仿真配置面板做一个「串口」页，与固件/探针并列 |
| 实时构建状态 | ✅ buildActionStatus 事件 | ✅ 状态栏 + Operation Explorer | ✅ ku-running / ku-progress | 借鉴 zephyr：操作状态用**事件推送**而非全量重绘 |
| 配置(Flavor)切换 | ✅ project/build 下拉 | ✅ 多配置轻量切换 | ✅ selectTarget 命令 | 借鉴 EIDE：在页头加 target 下拉可直接切换，不必回侧栏 |
## 3. 目标架构

### 3.1 依赖变更

```jsonc
// package.json
"dependencies": {
    "lit": "^3.3.2",
    "@vscode-elements/elements": "^2.5.1",
    "@vscode/codicons": "^0.0.45"
},
"devDependencies": {
    "esbuild": "^0.28.0"
}
```

- `lucide-static` 在 M5 完成后从 devDependencies 移除。
- `@vscode-elements` 逐个组件按需 import（同 zephyr 做法），不做全量引入，避免包体膨胀。

### 3.2 构建链变更

**现状**

```
tsc -p tsconfig.json            → out/          (宿主, CommonJS)
tsc -p tsconfig.webview.json    → out/webview/  (webview, ESM, 保留目录结构)
node scripts/stage-icons.cjs    → out/icons/
node scripts/stage-webview.cjs  → 手工 cp 4 个 CSS
```

**目标**

```
tsc -p tsconfig.json                                   → out/         (宿主, 不变)
tsc -p tsconfig.webview.json --noEmit                 → 仅类型检查 (webview)
esbuild src/webview/*/index.ts --bundle --outdir=out/webview --format=iife
    --platform=browser --tsconfig=tsconfig.webview.json
node scripts/stage-assets.cjs                         → codicon.css/.ttf → out/webview/assets/
```

要点：

- esbuild 把 CSS 一并内联进各入口产物（每个入口生成同名 .css），**stage-webview.cjs 手工拷 CSS 的机制随之废弃**，
  样式与脚本同名同目录，宿主只需引用两个文件。
- `tsconfig.webview.json` 保留但改为 --noEmit，只做类型检查。
- esbuild 需要能解析 `lit` 与 `@vscode-elements` 的裸导入，依赖必须是 **dependencies**（不是 devDependencies），
  因为产物要进 vsix。
- `scripts/stage-icons.cjs` 改造为 `scripts/stage-assets.cjs`：拷 codicon.css + codicon.ttf 到 out/webview/assets/。
  .vscodeignore 放行 out/webview/assets/**，不放行 node_modules/**，避免整包进 vsix。

### 3.3 目录结构（目标）

```
src/webview/
  shared/
    ku-lit-element.ts      # KuLitElement 基类：light DOM + vscode API + postCommand
    panel-text.ts          # panelText(key, ...values) 文案查找
    layout.ts              # app-shell / side-nav / page-header / status-pill 布局组件
    widgets.ts             # 通用小组件：status-badge、kv-row、empty-state、memory-bar
    format.ts              # bytes/percent/duration 格式化（从 webview.ts 抽出）
    styles/
      base.css             # 全局令牌与排版（承接现有 base.css）
      layout.css           # 两栏布局 + 导航 + 卡片
      components.css       # 按钮/徽章/表格/表单
  report/
    index.ts               # 入口：注册组件
    report-app.ts          # 左导航 + 页面切换
    pages/
      overview.ts  compile.ts  diagnostics.ts  memory.ts  artifacts.ts  log.ts
    components/
      memory-tree.ts       # 可排序树表（参考 zephyr memory-tree-table）
      memory-sunburst.ts   # 保留现有手写 SVG 版（已被验证）
  flash/
    index.ts  flash-app.ts
    pages/ overview.ts  build.ts  flash.ts  probe.ts  debug.ts  output.ts
  environment/
    index.ts  environment-app.ts
  settings/                # 新增：Target 设置面板迁入
    index.ts  settings-app.ts
    settings-controller.ts # 从 media/target-settings.js 抽离的纯逻辑（无 DOM）
    pages/ compiler.ts  paths.ts  memory.ts  output.ts
    components/ field.ts  path-control.ts  memory-section.ts
src/report/protocol.ts     # 保持不变：宿主与 webview 共享的类型协议
```

### 3.4 关键设计决策

**D1 — Light DOM，不使用 Shadow DOM**

```ts
export class KuLitElement extends LitElement {
  protected createRenderRoot(): this { return this; }   // 必须
}
```

代价：样式不隔离。收益：base.css / layout.css 直接作用于组件内容，迁移期不用重写全部样式；
与 zephyr 一致，后续对齐上游成本低。

**D2 — 左导航承载原有 tab，信息架构不变**

| 面板 | 现状 tab | 目标左导航项 |
| --- | --- | --- |
| 构建报告 | overview / compile / diagnostics / memory / artifacts / log | 同名 6 项（加 codicon） |
| 仿真配置 | overview / build / flash / probe / debug / output | 同名 6 项（加 codicon） |
| 环境检查 | 无 tab（单列表） | 概览 + 按工具类别分组 |
| Target 设置 | compiler / paths / memory / output | 同名 4 项（加 codicon） |

用户已有的操作路径（命令面板 → 面板 → 点 tab）保持等价，不引入学习成本。

**D3 — i18n 收敛为「宿主主表 + webview 补充表」双层合并**

> **实测结论（本次已核对）**：webview 侧三个面板共 **145 个文案 key**（report 44 / flash 92 / environment 15），
> 其中只有约 **12%**（17 个，且含子串误匹配）在 `src/strings.ts` 的 `uiStrings` 中存在。
> 因此**不能**直接宣称 `uiStrings` 是唯一文案源——直接收敛会导致约 130 个 key 变成裸 key 显示。

改造方式：

1. **宿主主表**：`src/strings.ts` 的 `uiStrings(language)` 保留，作为工程通用文案（命令、提示、错误）。
2. **webview 补充表**：把 `report/i18n.ts`、`flash/index.ts` 内联 TEXT、`environment/index.ts` 内联 TEXT 三张表
   合并为一张 `src/webview/shared/text/webview-text.ts`（zh + en 双语），**只做位置搬迁，不改 key**。
3. **合并注入**：宿主在生成 webview HTML 时把「主表 + 补充表」合并成一个 JSON 注入，补充表优先（webview 专用措辞优先）。
4. **CSP 注意**：现有 `webviewDocument()` 的 CSP 是 `script-src 'nonce-${nonce}'`，
   注入的 `<script type="application/json">` **必须带同一 nonce**，否则被 CSP 拦掉。
   参考 zephyr 的 `webviewMessages(nonce)` 写法；也可改用 `<meta name="ku-messages" content="...">` 规避 script-src。
5. webview 侧 `panelText(key, ...values)` 读取合并后的 JSON，支持 `{0}` 占位符。
6. 语言标识统一为小写 `zh-cn` / `en`（`protocol.ts` 已是小写；`strings.ts` 的 `zh-CN` 在注入时归一）。
7. **兜底**：文案缺失时回退到 key 本身并 console.warn，不出现空白 UI。

**M2 验收新增一条**：合并后逐一比对 145 个 key，确认全部命中，无裸 key 泄漏到界面。

**D4 — 迁移期双轨：老 DOM 与新 Lit 并存**

迁移按面板逐个进行。每个面板完成迁移并通过验收后，删除该面板的旧 DOM 实现。
`shared/webview.ts` / `shared/shell.ts` 在 4 个面板全部迁完前保留。

**D5 — Target 设置采取「逻辑抽离 + 视图重写」**

`media/target-settings.js` 37 KB 的核心价值在**状态机与校验逻辑**（draft 持久化、字段脏标记、路径预览、防抖、批量撤销），
而非 DOM 写法。因此：

1. 先把逻辑搬进 settings-controller.ts（纯 TS，无 DOM 依赖，可单测），
   DOM 操作全部改为「读状态 → 发事件 → 渲染层订阅」。
2. 再用 Lit 组件重写视图（fields / path-control / memory-section）。
3. media/target-settings.js、media/target-settings.css、media/settings-text.js、
   src/targetSettingsHtml.ts 最终删除。

这一步比整段重写风险低得多，且现有 target-settings-draft.test.cjs 的行为断言可平移到 controller 层。

---

## 4. 分阶段实施

每阶段独立可验收、可回退。阶段之间以 git commit 分界。

### M0 — 基础设施（无用户可见变化）

**目标**：打通 Lit + esbuild + codicon，让一个最小页面能在 webview 里正常渲染。

| 动作 | 文件 |
| --- | --- |
| 加依赖 | package.json |
| 新增 esbuild 脚本 | package.json scripts.esbuild-webview、scripts.compile 调整 |
| webview tsconfig 改 --noEmit | package.json scripts、tsconfig.webview.json |
| 新增共享基类 | src/webview/shared/ku-lit-element.ts |
| 新增文案机制 | src/webview/shared/panel-text.ts、src/webview/shared/text/webview-text.ts（合并 report/flash/environment 三张表）、src/webviewHtml.ts 增加 messages 注入（带 CSP nonce） |
| 统一桥接协议 | src/webview/shared/host-bridge.ts：参照 EIDE host-bridge 的 ready 握手 + 错误码 + 初始化超时 |
| 拷贝 codicon 资源 | scripts/stage-assets.cjs（替换 stage-icons.cjs）、.vscodeignore |
| 令牌与基础样式 | src/webview/shared/styles/base.css（从现有 base.css 迁移） |

**验收**：`npm run compile` 通过；构建报告面板仍能打开（老路径未动），
人工确认 codicon 字体在 webview 中可见。

---

### M1 — 共享设计系统与两栏布局

**目标**：把 zephyr 的两栏布局 + 导航语义 + 通用控件搬成 keil 自有的共享层。

| 动作 | 文件 |
| --- | --- |
| 布局组件 | src/webview/shared/layout.ts：app-shell（左导航 + 右内容）、side-nav、page-header、status-pill |
| 通用控件 | src/webview/shared/widgets.ts：badge / kv-row / empty-state / memory-bar / stat-tile |
| 样式 | styles/layout.css（移植 dashboard-layout 等）、styles/components.css |
| 文案注入 | src/webviewHtml.ts 扩展 WebviewAssets.messages |

参照实现（按 keil 令牌重写，保留 Apache-2.0 署名）：

- `zephyr-ide/src/panels/dashboard_view/dashboard-panel.css` → layout.css
- `zephyr-ide/src/panels/dashboard_view/components/dashboard-app.ts` → layout.ts
- `zephyr-ide/src/panels/webview_shared/webview-base.css` → base.css

**验收**：用临时测试页面验证左导航的鼠标 / 键盘（上下键、Enter、Space）行为与
aria-selected / role=tab 正确；滚动时侧栏与内容区独立滚动，页面无横向溢出。

---

### M2 — 构建报告面板迁移（先行试点）

**目标**：第一个完整迁移的面板，用来验证整套模式。风险最高的面板（6 个 tab + 内存图表）先做。

| 动作 | 文件 |
| --- | --- |
| 应用外壳 | src/webview/report/report-app.ts |
| 6 个页面组件 | src/webview/report/pages/*.ts |
| 内存树表 | src/webview/report/components/memory-tree.ts（可排序、选中自动展开祖先、滚动进视口） |
| 旭日图 | src/webview/report/components/memory-sunburst.ts（**保留现有手写 SVG 实现**，不引入 d3） |
| 宿主对接 | src/reportPanel.ts（脚本路径改为 esbuild 产物）；src/report/protocol.ts 不变 |
| 删除旧实现 | src/webview/report/ 下的 index.ts、overview.ts、compile.ts、diagnostics.ts、memory.ts、artifacts.ts、log.ts、widgets.ts、i18n.ts、report.css |

**注意**：`protocol.ts` 的 ReportTab 枚举与宿主命令 keilUtility.buildReport 行为不变；
导出 Markdown 的 renderMarkdown 留在宿主侧不动。

**验收**：

- `test/ui/report-smoke.cjs` 适配新 DOM 后仍通过（需更新选择器）。
- 6 个导航项均可切换，内容与迁移前一致（人工对照明细）。
- 内存页：排序生效、选中自动展开、旭日图点击联动树表正常。
- 主题切换（暗色/亮色/高对比）下无色彩错位。

---

### M3 — 仿真配置面板迁移

**目标**：迁移 src/webview/flash/index.ts（25 KB 单文件），同时把 6 个 tab 拆成 6 个组件。

| 动作 | 文件 |
| --- | --- |
| 应用外壳 | src/webview/flash/flash-app.ts |
| 6 个页面组件 | src/webview/flash/pages/*.ts |
| 原生 select 替换 | 烧录后端选择改用 vscode-single-select + vscode-option |
| 诊断卡强化 | diagnose() 逻辑保留；诊断标题/建议加 codicon 图标 |
| 宿主对接 | src/flashPanel.ts 脚本路径更新 |
| 删除旧实现 | src/webview/flash/index.ts |

**验收**：

- `test/ui/flash-smoke.cjs` 适配后通过。
- 后端切换、探针扫描、芯片识别、一键调试的按钮均能正确 post 消息，宿主行为不变。
- 烧录被阻断时，「原因 + 建议下一步」提示保持可见（probeMismatch / DIAGNOSIS_RULES 行为不变）。

---

### M4 — 环境检查面板迁移

**目标**：迁移 src/webview/environment/index.ts，并首次引入「分组左导航」形态。

| 动作 | 文件 |
| --- | --- |
| 应用外壳 | src/webview/environment/environment-app.ts |
| 分组导航 | 概览 + 按工具类别分组（分类以 `environmentDiagnostics.ts` 现有的 `kind` 为准，见下）；右侧显示该组的行 |
| 行组件 | 状态点 + 标签 + 版本 + 路径 + 定位/修复按钮 |
| 宿主对接 | src/environmentPanel.ts 脚本路径更新 |
| 删除旧实现 | src/webview/environment/index.ts、environment.css |

**注意**：宿主侧 EnvironmentPanel 的 COMMANDS 白名单（只允许执行指定命令）是安全边界，**必须原样保留**。

**分组维度（已核实 `src/environmentDiagnostics.ts`）**：现有 `kind` 取值为
`uv4` / `compiler` / `python` / `gdb` / `openocd` / `jlink` / `pyocd`，对应左导航分组：

| 分组 | 包含 kind |
| --- | --- |
| Keil | uv4 |
| 编译器 | compiler |
| Python | python |
| 调试器 | gdb |
| 烧录工具 | openocd、jlink、pyocd |


**验收**：

- `test/environment-panel.test.cjs` 适配后通过。
- 「定位」「打开设置」按钮仍只触发白名单内的命令。
- ready/total 就绪状态胶囊在页头正确显示。

---

### M5 — Target 设置面板迁移（工作量最大）

**目标**：把第三套技术栈（字符串 HTML + IIFE + lucide mask）并入 Lit。

分三步，每步可独立验收：

**M5.1 逻辑抽离**

- `src/webview/settings/settings-controller.ts`：从 media/target-settings.js 抽出
  draft 持久化（DRAFT_PREFIX / DRAFT_VERSION / 容量上限）、脏标记、撤销、路径预览、防抖、字段序列化。
- 控制器不触碰 DOM，通过事件回调输出状态。
- 把现有 `test/target-settings-draft.test.cjs` 的断言平移到 controller 层并先行跑通。

**M5.2 视图重写**

- `src/webview/settings/settings-app.ts` + pages/*.ts + components/field.ts。
- 原生 input/textarea/select → vscode-textfield / vscode-checkbox / vscode-single-select。
- lucide mask 图标（save / undo-2 / folder-open / folder-plus / chevron-right）→ codicon
  （codicon-save / codicon-discard / codicon-folder-opened / codicon-new-folder / codicon-chevron-right）。
- 底部固定操作条（保存 / 全部撤销 / 脏标记 / 结果提示）保留，改为 Lit 渲染。

**M5.3 收尾**

- 删除 src/targetSettingsHtml.ts、media/target-settings.js、media/target-settings.css、media/settings-text.js。
- scripts/stage-icons.cjs 与 lucide-static 依赖一并移除。
- src/targetSettings.ts 改为注入新 bundle 与文案包。

**验收**：

- `test/target-settings-smoke.cjs` 适配后通过。
- 关键行为逐项对拍：draft 恢复、Ctrl+S 保存、字段级撤销、全部撤销、路径预览存在性检查、
  「工程文件被外部修改」提示与重新加载、磁盘变更横幅。
- `npm run test:unit` 全绿。
- **文案合并验收**：145 个 webview key 全部命中，界面无裸 key 泄漏（见 D3）。

---

### M6 — 统一收尾

| 动作 | 说明 |
| --- | --- |
| 图标统一 | 全扩展替换字符图标为 codicon；补齐 res/icon 下的扩展图标 |
| 响应式 | 窄侧栏（< 820px）时左导航折叠为顶部横向条，与现有 ku-memory-layout 断点策略一致 |
| 可访问性 | 导航 role=tablist、图标按钮 aria-label、状态变更 aria-live |
| 主题 | 暗色 / 亮色 / 高对比三档走查 |
| 文档 | 更新 README.md 的界面说明；新增 docs/frontend-architecture.md |

### M7 — EIDE 衍生的功能补强（前端呈现层）

**目标**：吸收 EIDE 在工程树与工具链交互上的成熟做法，补齐 Keil Utilities 前端的表达力。
本阶段**不新增后端能力**，只做现有能力的呈现升级。

| 动作 | 来源 | 说明 |
| --- | --- | --- |
| **页头 target 下拉** | EIDE 的多配置轻量切换 | 报告与仿真配置面板页头加 target 下拉，可直接切换目标，不必回侧栏。切换后复用现有 `keilUtility.selectTarget` 通路 |
| **源码树快捷操作** | `_cl.eide.project.source.copyPath` / `copyRelativePath` / `show_disassembly` | 文件右键菜单补「复制路径」「复制相对路径」「查看反汇编」；反汇编可先用 map/axf 已有数据做入口占位，无数据时给出明确提示 |
| **串口监视页** | EIDE 的串口监视 | 把现有 `keilUtility.serialMonitor` 并入仿真配置面板做一个「串口」页，与固件/探针并列；独立命令保留 |
| **内存分段布局视图** | EIDE 的 `mem_layout_view` | 在报告内存页增加「按 section 布局」视图（Keil 的 IROM/IRAM/ER_IROM1 等），与旭日图、树表三者并列切换 |
| **工具链安装向导** | `eide.operation.install_toolchain` | 环境检查缺失项的「修复」按钮升级为向导：下载页 + 手动指定路径双入口，统一用 vscode-elements 控件 |
| **深/浅色自动判定** | EIDE `useVscodeNaiveTheme.isDarkBackground` | 主题跟随 VS Code 变量；自定义绘制的图元（旭日图、分段条）按背景亮度选描边与文字色，保证亮色主题下的对比度 |
| **桥接协议与错误码** | EIDE `host-bridge.ts` | 四个面板统一消息协议：显式 ready 握手、初始化超时、错误码化（INVALID_INIT / INIT_TIMEOUT / NO_DATA），替换现有各自为政的 ready 处理 |
| **页面会话状态保留** | EIDE `usePageSessionState` | 左导航切页时保留每页的选中项、搜索词、滚动位置（内存页的树展开状态目前已有，需扩展到报告各页） |

**可选高价值项（需单独评估后决定是否做）**：

| 能力 | 来源 | 评估要点 |
| --- | --- | --- |
| **栈用量 / 调用图视图** | EIDE `callgraph_view`（Vue Flow + dagre） | Keil Utilities 已有 `.map` / `.m51` 解析（`src/mapFile.ts`）与 `mapSymbols` 命令，但**没有调用关系数据**。需先确认 Keil map 能否提供调用栈信息；若不能，则需要 `.lst`/axf 符号解析，属独立子系统，不应混入前端优化主线 |
| **虚拟目录源码组织** | EIDE `virtual_folder_*` | Keil 的 `uvprojx` 用 `<Group>` 表达分组，语义上接近虚拟目录；Keil Utilities 已有 `addGroup` / `removeGroup`，需确认是否已覆盖 EIDE 的使用场景 |

---

## 5. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| **esbuild 改变产物路径** | reportPanel.ts、flashPanel.ts、environmentPanel.ts、targetSettings.ts 的脚本/样式 URI 全部失效；test/ui/*.cjs、target-settings-smoke.cjs 读取的 out/webview 路径失效 | 与宿主面板改动同阶段提交；每个面板迁移后立即跑 npm run compile 与 npm run test:ui |
| **Light DOM 样式冲突** | 新旧样式表同时存在时选择器互相污染 | ku- 前缀强制；M2 完成后立即删除旧 report.css；共享样式只保留一份 |
| **codicon 字体 404** | 图标全部不显示 | 字体与 CSS 放同一目录 out/webview/assets/；CSP 已有 font-src cspSource；.vscodeignore 放行该目录；localResourceRoots 覆盖 out/webview |
| **i18n 收敛遗漏文案** | 新旧面板措辞不一致 | 注入前做 key 全量比对；缺失 key 回退到 key 并 warn，不留空白 |
| **Target 设置重写丢行为** | 草稿、撤销、路径预览回归 | M5.1 先抽逻辑并让原有 draft 测试平移通过，再动视图；不一次性重写 |
| **迁移期新旧实现并存导致体积膨胀** | webview 包体变大 | 每个面板迁移完立刻删旧实现；M6 结束时 src/webview 不得残留旧 DOM 代码 |
| **性能回退** | 大内存树 / 长日志卡顿 | 内存页沿用现有「结构相同则跳过更新」策略；树表用 Lit 增量更新替代整表重建 |

---

## 6. 验收标准

### 6.1 自动化

```powershell
npm run compile      # tsc(宿主) + tsc --noEmit(webview) + esbuild
npm run lint         # eslint
npm run test:unit    # node --test 用例集
npm run test:ui      # report / flash / target 三组 playwright 冒烟
```

- 全部通过，零新增忽略用例。
- `test/ui/*.cjs` 需随 DOM 结构调整更新选择器；更新后断言强度不得降低。

### 6.2 人工走查

- 4 个面板在暗色 / 亮色 / 高对比三种主题下均无错位、无不可读文字。
- 顶部栏固定、内容区独立滚动，页面无横向溢出条。
- 顶部 tab 支持鼠标点击与左右方向键 / Home / End / Enter / Space，选中态有 aria-selected，
  tab 与 tabpanel 通过 aria-controls / aria-labelledby 关联。
- ≤ 720px 隐藏工程名和图标、tab 等分；360px 下全部页面仍可见，不靠横向滚动藏页面。
- 全屏 / 窄窗来回切换 3 次，面板无错乱（保留 retainContextWhenHidden 行为）。

### 6.3 许可证合规

- 复用 zephyr-ide 代码的文件需带 SPDX-License-Identifier: Apache-2.0 头。
- `LICENSES/Zephyr-IDE-Apache-2.0.txt` 已存在，保持更新。
- 新增依赖（`lit` / `@vscode-elements/elements` / `@vscode/codicons`）的授权类型**以安装后包内 LICENSE 为准**，核对后归档到 LICENSES/。
- `lucide-static` 移除后，其 LICENSE 条目一并清理。

---

## 7. 实施顺序与依赖

```
M0 基础设施
 └─> M1 共享设计系统
      └─> M2 构建报告（试点）
           ├─> M3 仿真配置
           ├─> M4 环境检查
           └─> M5 Target 设置（M5.1 → M5.2 → M5.3）
                └─> M6 统一收尾
                     └─> M7 EIDE 衍生功能补强（可取舍）
```

M2 是模式验证点：若 M2 暴露出布局或状态方案的根本问题，应在 M2 验收前修正，
而不是带着问题推广到 M3–M5。

---

## 8. 待确认事项

1. ~~**codicon 引入方式**~~：**已确认**。构建期拷进 `out/webview/assets/`，`@vscode/codicons` 的 LICENSE
   已归档；vsix 不携带整个 `node_modules`。
2. ~~**内存旭日图**~~：**已确认**。保留手写 SVG，不引入 d3；已补 `role=group`、数据摘要
   `aria-label` 与方向键 / Home / End / Enter / Space 的扇区切换。
3. ~~**环境检查的分组维度**~~：**已确认**。按 `environmentDiagnostics.ts` 现有的 `kind` 分组：
   Keil(uv4) / 编译器(compiler) / Python(python) / 调试器(gdb) / 烧录工具(openocd、jlink、pyocd)。
4. **M7 栈用量 / 调用图**：是否投入做这一块。它依赖 Keil 是否能导出调用栈数据，
   与本次前端优化主线正交，建议**单独立项**，不阻塞 M0–M6。
5. **M7 虚拟目录源码组织**：需要确认 Keil Utilities 现有的 `addGroup` / `removeGroup`
   是否已覆盖 EIDE 虚拟目录的使用场景，避免重复实现。