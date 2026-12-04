# 前端架构

四个编辑器面板（构建报告 / 仿真配置 / 环境检查 / Target 设置）的前端实现说明。
迁移方案与分阶段记录见 [`frontend-optimization-plan.md`](frontend-optimization-plan.md)。

## 技术栈

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 组件框架 | Lit 3 | Light DOM 渲染（`createRenderRoot` 返回 `this`），外部 CSS 直接作用于组件内容 |
| 原生控件 | @vscode-elements/elements | 按需 import（如 `vscode-single-select` / `vscode-option`），不做全量引入 |
| 图标 | @vscode/codicons | 构建期拷入 `out/webview/assets/`，CSP `font-src` 放行 |
| 打包 | esbuild | 每入口 IIFE bundle，CSS 一并内联为同名 `.css` |

主参考 [Zephyr IDE](https://github.com/mylonics/zephyr-ide)（Apache-2.0，前端栈与两栏布局），
辅参考 [EIDE](https://github.com/github0null/eide)（MIT，桥接协议与会话状态）。复用文件带 SPDX 头，
许可证文本在 `LICENSES/`。

## 目录结构

```
src/webview/
  shared/
    ku-lit-element.ts      # KuLitElement 基类：light DOM + post/postCommand
    layout.ts              # ku-app-shell（左导航+右内容）、pageHeader、statusPill
    widgets.ts             # card / badge / kv / statTile / memoryBar / phaseStrip / table
    panel-text.ts          # panelText(key, ...values) 读取宿主注入的文案包
    host-bridge.ts         # ready 握手 + 初始化超时 + 错误码
    webview.ts             # vscode API 单例 + format 格式化
    styles/
      layout.css           # 两栏布局、导航、窄屏折叠
      components.css       # 卡片/按钮/徽章/表格/表单等共享组件
    base.css               # 全局令牌与排版
  report/                  # 构建报告：report-app + pages/* + components/memory-{tree,sunburst}
  flash/                   # 仿真配置：flash-app + pages/* + diagnose（纯逻辑）
  environment/             # 环境检查：environment-app（按 kind 分组导航）
  settings/                # Target 设置：settings-app + settings-controller（纯逻辑）+ pages/*
```

## 布局

`ku-app-shell` 提供左侧 200px 固定导航 + 右侧 `flex:1` 独立滚动内容区，`body overflow:hidden`
避免双滚动条。导航语义为 `role=tablist` / `role=tab` / `aria-selected`，支持上下左右键、
Enter/Space、Home/End。窄屏（< 820px）折叠为顶部横向条。

Target 设置用 `flush` 内容模式：自管 `.settings-scroll` 滚动区 + 固定底部保存栏。

## 状态与桥接

- 每个面板 app 持有 `@state` 数据切片，宿主消息只更新对应切片，Lit 增量重渲染。
- 页面组件接收数据属性（report/flash/environment）或控制器引用 + revision（settings）。
  设置面板的四个页面常驻挂载（hidden 切换），保留字段状态与滚动位置。
- `host-bridge.readyHandshake` 统一 ready 握手与 2 秒初始化超时（错误码 `INIT_TIMEOUT`）。
- 消息协议保持不变：report/flash/environment 用 `{type}`，settings 用 `{action}`。

## 国际化

宿主在生成 HTML 时注入合并文案包 `<script type="application/json" id="ku-messages">`（带 CSP nonce）：
`src/strings.ts` 的 `uiStrings` 主表 + `src/webviewText.ts` 的面板补充表（补充表优先）。
webview 用 `panelText(key, ...values)` 读取，支持 `{0}` 占位符，缺失 key 回退到 key 并 warn。
Target 设置的文案随 `settings` 消息下发（`data.text`），控制器直接读取。

## 构建链

```
tsc -p ./                              → out/src/        (宿主, CommonJS)
tsc -p tsconfig.webview.json --noEmit  → 仅类型检查
node scripts/esbuild-webview.cjs       → out/webview/{report,flash,environment,settings}/index.{js,css}
node scripts/stage-assets.cjs          → out/webview/assets/codicon.{css,ttf}
```

依赖（lit / @vscode-elements / @vscode/codicons）在 `dependencies`，产物进 vsix；
`.vscodeignore` 不放大 `node_modules`。

## 测试

- `test/target-settings-draft.test.cjs`：控制器行为（草稿版本/边界/隔离、校验、序列化、磁盘变更）。
- `test/ui/{report,flash,environment}-smoke.cjs`、`test/target-settings-smoke.cjs`：
  Playwright 冒烟，注入真实文案包与 mock VS Code API，断言导航、控件、消息协议与响应式布局。
- `npm run compile && npm run lint && npm run test:unit && npm run test:ui`。