# Keil Utilities 下一轮改进方案

**建议先让构建报告回答两个问题。构建为什么失败？屏幕上的内存占用是哪一次构建的？** 这两处在本地都能复现，改进直接覆盖 ARM、C51、C251 的日常工作。接着让 IntelliSense 医生检查当前文件，再增加头文件依赖查询。

本方案以本地 `0.0.2`（`8aa0389`）为基线。优先级按问题能否复现、影响多少工作流、能否沿用现有数据和测试来排。下表中的工期是单人开发和本地验证的粗估，未计真实板卡适配和发布等待。

| 顺序 | 用户能得到什么 | 成本 | 建议 |
| --- | --- | --- | --- |
| A1 | 诊断页看见无行号的链接错误、原始上下文和日志入口 | 0.5–1 天 | 首批 |
| A2 | 区分本次构建、已验证的增量复用、磁盘旧文件，显示构建开始时间 | 1–1.5 天 | 首批 |
| A3 | 现有五组界面冒烟测试随 Windows CI 自动运行 | 0.5 天 | 随 A1、A2 合入 |
| B | IntelliSense 医生能说明当前检查的文件、工程、Target、配置及其依据 | 1–2 天 | 下一批，可独立交付 |
| C | 查看某个 ARM 源文件上次编译实际引用的头文件，按完整路径打开 | 2–3 天 | 首选新增功能，先用 AC5、AC6 样本验证 |
| D | 对比同一工程和 Target 两次有效构建的体积与耗时 | 1–2 天 | 依赖 A2 对构建来源的区分 |

首批约 2–3 人日。[首批实施清单](../plans/2026-12-13-keil-build-report.md)给出代码入口、回归样例与验收步骤。以下是 0.0.2 阶段的原始评估。0.0.3 的完成情况见[实施结果](#实施结果)。

## 同目录项目里值得采用的做法

以下路径从 `keil plugin/` 起算，版本与提交指本地检出的代码。最后一列是对 Keil Utilities 的设计建议。

| 项目 | 可核对的实现 | 应用到 Keil Utilities |
| --- | --- | --- |
| CMake Forge `1.0.4` · `e739351` | `cmake-forge/src/flash/flashDiagnostics.ts:118` 保留命中日志行，给出诊断与下一步 | A1 保留工具原文，让用户从诊断页进入同次日志。以后可为 pyOCD、J-Link 失败复用这种呈现方式 |
| Zephyr IDE `4.2.0` · `8ce846b` | `zephyr-ide/src/build_data/build-artifact-reader.ts:751` 按构建目录读报告。`zephyr-ide/src/extension.ts:1140` 可跟随编辑器选择工程 | A2 让报告跟随构建记录。B 借用当前文件上下文，只提示编辑目标与编译目标的差异，避免打开共享头文件就切换编译目标 |
| EmberProbe `0.9.5` · `ec53f14` | `EmberProbe-MCU-Flash-Debug/src/memoryAnalysis.js:40` 单独处理无法归属的节。`EmberProbe-MCU-Flash-Debug/.github/workflows/ci.yml:136`、`:230` 分层检查构建、打包和宿主行为 | A2 明示无法归属的数据。A3 先用现成的 Edge 脚本，宿主和安装包验证另行分层 |
| EIDE `3.27.2` · `7e16b50` | `eide/src/EIDEProjectExplorer.ts:3417` 按文件和工程选择配置。`eide/src/EIDEProject.ts:3686` 使用源文件映射定位依赖，区分 AC5 与其他格式 | B 复用现有文件投影。C 校验依赖文件对应的源文件，不引入 EIDE 的 `ref.json` |
| Keil Assistant `1.9.27` · `375a4a5` | `keil-assistant/src/target/PTarget.ts:513` 从编译输出的 `.d` 读取引用。`keil-assistant/src/ResourceManager.ts:112` 支持按产品选安装目录 | C 先做按需查看依赖。同名源文件和共享输出目录需要额外校验。分开安装路径留作兼容性候选 |

## A · 构建报告

### A1 · 失败时保留能解释原因的信息

`src/buildLog.ts:123` 已将无位置的消息放进 `BuildReport.messages`，还会合并传统链接器的 `SPACE`、`LENGTH` 等续行。`src/buildReportData.ts:44` 只把带位置的 `diagnostics` 送进报告，`src/webview/report/pages/diagnostics.ts:35` 和 `src/reportPanel.ts:239` 只消费这组数据。

用仓库的 ARM 样例和补充的 8051 日志驱动现有报告面板，在无头 Edge 中看到下列结果。

| 输入 | 当前结果 | 验收结果 |
| --- | --- | --- |
| `L6218E`，`Undefined symbol missing (referred from main.o)` | 概览 1 错误，诊断页显示“没有诊断信息。” | 显示 1 条错误，能看到缺失符号、引用模块和查看日志按钮 |
| `L107`，`ADDRESS SPACE OVERFLOW` | 同上 | `SPACE: DATA` 和 `LENGTH: 0008H` 与主行合为一条，可复制 |
| `main.c:3:4: error: bad expression` | 能定位源码 | 点击仍跳转到第 3 行、第 4 列 |

工具消息保留原文，先提供确定有效的“查看日志”。概览、诊断页与 Markdown 导出采用同一份数据。保留原有源码跳转与 VS Code 问题列表语义。工具汇总数和可展示条数分开，超过现有 12 条摘要上限或没有可解析内容时给出说明。

### A2 · 报告里的数字属于哪一次构建

在临时目录预放一个包含 `previous.o` 的旧 `demo.map`，再分别传入失败和取消的构建记录。两次 `collectReportData` 都返回了 100 B Flash，`notes` 为空。`src/buildReportData.ts:60` 在没有匹配快照时直接读取磁盘，`src/webview/report/memory-display.ts:9` 优先展示这份 Map。此结论限于报告展示，未发现由此导致固件被烧录的证据。

| 场景 | 报告呈现 | 环比 |
| --- | --- | --- |
| 已确认构建且有同一工程、同一目标的快照 | 展示这次捕获的 Map | 沿用 `memoryDelta` |
| 已验证未发生重新链接 | 标注“未重新链接，沿用已验证结果” | 不推进基线 |
| 已有构建记录但没有可用快照 | 仅采用本次日志的 `Program Size`，缺失时说明原因。失败、取消和单文件编译均不从目录补旧数字 | 不计算 |
| 打开工程后尚无构建记录 | 保留从磁盘查看的能力，标记“磁盘记录，未核验构建来源” | 不计算 |

产物页保留文件浏览能力并标注目录来源。报告、导出和 Map 浏览命令采用相同的来源规则。用 `build.started` 展示“开始时间”，避免把刷新时间当作编译时间。复用 `src/app/extensionHost.ts:2196` 和 `:2219` 已有的增量判定及快照逻辑，避免根据时间戳推断归属。

### A3 · 把已经能跑的界面检查放入 CI

`.github/workflows/ci.yml` 的注释提到 Edge，实际执行到 `npm test` 为止。`package.json` 中 UI、宿主、真实 UV4 是三个独立入口。首批将五个 UI 脚本接在现有 Windows 单测后，复用编译产物。后续可在发版前用 `test/run-installed-vsix.cjs` 做隔离安装验证，再按失败率和耗时决定是否将宿主导入、重启、增量测试放进每次 PR。

## B · 让 IntelliSense 医生解释当前文件

`src/cppProvider.ts:543` 检查 `configurations[0]`。把 `Local` 放在 `Keil Utilities (2)` 前面，缺失的 Keil 头文件目录就会漏报。交换两项后才会报错。两种顺序下，`src/features/intellisenseDoctor.ts` 都把 `gentle120.keilutility` 自身判为 `provider-override`。这是模拟 VS Code 配置与文件系统得到的结果。`test/host-tests.cjs:1963`、`:2051` 已有用户配置在前和配置重名的场景。

1. 让 `keilUtility.doctor` 和 `keilUtility.intellisenseReport` 共用只读入口。根据活动文件取工作区根目录，复用 `KeilCppProvider.sourceProjection()` 说明文件归属和实际提供给编辑器的 include、宏及强制包含。将当前编译目标单列，文件与编译工程不一致时明确指出。
2. 复用 `src/cppProvider.ts:304` 的配置名和 `cppWorkspaceFolderVariable` 查询，确认同一根目录后再标记活动配置。命令不可用时优先检查唯一可识别的本插件托管配置，标注“静态检查”。无法确定时列出候选，避免提示“配置正常”。检查过程不切换配置。
3. 比较当前扩展 ID、所选配置的 provider 和默认 provider。区分有效覆盖与仅配置了默认值。把结构化检查结果交给输出和修复菜单，逐步移除从英语输出反推诊断的逻辑。

用 `test/intellisense-doctor.test.cjs` 和 `test/host-tests.cjs` 覆盖两种顺序、同名用户配置、多根同名工程、旧 provider、缺失路径及无 cpptools。通过条件是交换数组顺序不会改变同一配置的诊断，当前扩展不会报自身冲突，无法确认时能看见判定依据。

## C · 查询实际引用的头文件

右键 ARM 源文件选择“查看编译依赖”，用 Quick Pick 列出完整路径并支持打开。例如工程内和 SDK 各有一个 `config.h`，用户可直接看到这次编译依赖的是哪一份。现有 `src/sourceOptionsView.ts` 已能列出头文件搜索路径，这一项补充上次编译的实际记录。

- 先收集 AC5 与 AC6 输出样本，验证盘符、转义空格、中文路径、换行和同名 `.c`。新增 `src/features/sourceDependencies.ts` 解析两种格式，复用 `src/artifacts.ts` 的输出目录和 `src/KeilProjectDocument.ts` 的路径比较。
- 按需读取 `.d`，通过源路径和目标归属核对。输出目录共享、同名冲突、文件缺失或过期时解释限制。只有确认归属的结果才标作该目标依赖。首版不改 µVision 参数，不承诺 C51/C251 支持。
- 在 `package.json` 为 `src/workbenchViews.ts` 对应的源文件上下文菜单添加入口。新增 `test/source-dependencies.test.cjs` 校验同名文件不会串用，切换 Target 后旧结果不能直接打开。新测试同步登记 `package.json` 中两个单测脚本。

## D · 从最近构建中挑两次比较

现有内存页已有环比。`src/features/buildHistory.ts` 保留 500 条记录，`src/app/extensionHost.ts:4341` 显示最近 20 条摘要。当前写入器 `:4014` 用 `code` 保存进程退出码，不能把它当作代码段字节数。`src/features/buildOperations.ts:305` 还会把单文件编译记成 `build`。

建议新增可选的 `scope`、`exitCode`、`size` 与 `sizeSource`，旧记录保留原值，仅展示可信字段。先按规范化工程路径和原始 Target 名匹配，再选最近的有效记录。ARM 比较 Flash、RAM 和耗时，C51/C251 分列 CODE、DATA、XDATA 及可用的扩展字段。单文件、失败、取消和未重新链接的记录可查看，默认不参与体积比较。只保留数值摘要。用 `test/build-history.test.cjs` 验证跨工程同名、历史版本、并发裁剪和缺失字段。

## 有条件再排的方向

| 方向 | 何时值得做 |
| --- | --- |
| Debug 与 Release 配置差异 | 用户常遇到只在某个 Target 失败时，可用 `KeilProjectDocument.targets` 做只读差异，先展示宏、包含路径顺序、文件排除与输出目录 |
| pyOCD、J-Link 失败解释 | 有代表性失败日志时扩展 `src/app/extensionHost.ts:2562` 已有的 OpenOCD 分类体验，保留日志证据，失败时不自动重试 |
| ARM 真实符号浏览 | `src/features/mapBrowser.ts` 当前列出模块与段。先把名称和范围说清楚，若需要定位单个函数占用，再用真实 Map 样本验证符号表覆盖度 |
| 独立调试器、实时波形、整套 Pack 商店 | 会引入独立调试和适配工作。现有定位是直接使用 µVision 工程和 Cortex-Debug，优先保留与专用工具的互操作能力 |

## 调研时的验证范围

2026-12-13 在 Windows、Node.js `24.13.1` 上对照现有 `out/` 和源码，检查了 9 个相关宿主模块的编译结果。报告、Map、历史与 IntelliSense 医生相关的 42 项现有单测通过，`test:ui` 列出的五个脚本使用已有产物运行通过。上文问题通过独立样例复现。这次没有执行完整 CI、真实 µVision 构建、探针或板卡测试。

## 实施结果

2026-12-13 完成 Windows x64 版 `0.0.3` 的本地验证。界面、命令、面板与托管配置使用 Keil Utilities，扩展 ID 仍为 `gentle120.keilutility`。命令入口见 [README](../../../README.md)。

| 范围 | 实际行为 |
| --- | --- |
| A1、A2 | 保留无行号的消息、续行和日志入口。按当前构建的链接列表文件状态验证来源，单独处理未重新链接的增量检查。失败、取消和单文件编译均不借用旧 Map |
| A3 | Windows CI 在单测后复用编译结果运行五组界面测试。已在本机运行，远程作业尚未触发 |
| B | 医生区分静态配置和已确认的活动配置，标出文件所属目标与编译目标。旧托管配置同步时改名，遇到用户同名配置时保留用户项 |
| C | 确认 AC5、AC6 的实际 `.d` 记录和同名源文件映射。共享目录、过期输入和目标切换会阻止打开不确定的依赖 |
| D | 支持同一目标的两次构建对比。历史只保存数值摘要，旧记录仍能查看 |
| 其他三项 | 原生差异视图比较目标选项和文件。pyOCD 和 J-Link 失败时给出日志依据及建议。ARM Map 支持按符号、地址或对象搜索并跳转至原始行 |

单测 724 项通过，0 项失败，1 项因 Windows 无创建文件符号链接权限跳过。ESLint、五组 Edge 界面测试、扩展宿主和模拟探针回归均通过。µVision 使用临时工程验证了 C51、C251 及 ARM 编译。VSIX 在 VS Code 1.89.0 和 1.149.0 中完成隔离安装与激活测试，后者加载了 Microsoft C/C++ 1.35.6。硬件烧录、断点和驱动组合未做实板验证。
