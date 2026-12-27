<p align="center">
  <img src="image/icon.png" alt="Keil Utilities" width="128">
</p>

<h1 align="center">Keil Utilities</h1>

<p align="center">
  <strong>在 VS Code 中编译、烧录和调试现有 Keil 工程。</strong>
</p>

<p align="center">
  <sub>C51 · C251 · ARM ｜ Windows x64 ｜ VS Code 1.89+</sub>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/VS%20Code-1.89%2B-4D6BFE?style=flat-square" alt="VS Code 1.89+">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-4493F8?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/Keil-C51%20%7C%20C251%20%7C%20ARM-2EA44F?style=flat-square" alt="C51, C251, ARM">
  <img src="https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square" alt="MIT License">
</p>

## 简介

Keil Utilities 是面向 Windows 的 VS Code 扩展，支持 C51、C251 与 ARM。它直接读写现有 Keil µVision 工程（`.uvproj`、`.uvprojx`、`.uvmpw`），调用本机工具链编译，通过 UV4、pyOCD、OpenOCD 或 J-Link 烧录，并使用 Cortex-Debug 调试 Cortex-M 目标。

工程不迁移，也不生成平行构建描述；µVision 仍是工程文件的唯一事实来源。

## 主要功能

| 模块 | 能力 |
| --- | --- |
| 工程与目标 | 导入 `.uvproj` / `.uvprojx` / `.uvmpw`，多工程工作区，目标复制、比较、选择、删除 |
| 目标配置 | 查看和编辑编译优化、语言标准、警告、MicroLIB、宏、路径、存储器和输出，收藏常用配置、查看和撤销保存记录 |
| 编译与报告 | UV4 增量编译、重编译、清理，1–4 工程并行，构建诊断、内存来源、历史体积与耗时对比 |
| 烧录与识别 | UV4、pyOCD、OpenOCD、J-Link；SWD 只读识别芯片系列与候选型号 |
| 调试与源码 | Cortex-Debug launch / attach、SWO、源码树、ARM 编译依赖、`compile_commands.json` |
| 环境与工具 | 环境检查、IntelliSense 医生、Cppcheck、RTE、Map 符号、串口监视器 |

## 环境要求

| 项目 | 要求 |
| --- | --- |
| 首发安装包 | Windows x64 |
| Keil µVision | 5.x，含 ARMCC、ARMCLANG、C51 或 C251 |
| VS Code | 1.89+；调试 Cortex-M 需安装 Cortex-Debug |
| 烧录 / 识别 | 按后端安装 pyOCD、OpenOCD 或 J-Link；识别需 OpenOCD 0.12+ 与 CMSIS-DAP / ST-Link 探针 |

## 安装

在 VS Code 扩展视图中搜索 `gentle120.keilutility` 安装。离线安装可在扩展视图菜单里选择 **从 VSIX 安装**。

如果装过 `keil-utility-local.keil-utility` 或 `gentle120.keil-utility`，请先在当前工作区禁用旧版，再启用新版。旧版的扩展状态和缓存不会自动带过来；需要时重新导入工程、选择目标和烧录后端，并在 C/C++ 配置里重新选择 Keil Utilities。

## 快速开始

1. 打开 Keil 工程所在文件夹。
2. 在资源管理器中右键一个或多个 `.uvprojx`、`.uvproj` 或 `.uvmpw` 文件，选择「导入 Keil 工程或工作区」。也可以从命令面板或烧录页导入。扩展会自动识别架构，需要筛选时可用右键菜单中的「按架构导入 Keil 工程」。
3. 点击状态栏的目标名切换目标。列表支持搜索芯片型号、工具链和编译器版本。在受信任的工作区中，只有一个目标时点击会直接打开「目标配置」。
4. 按 `Ctrl+Alt+B` 编译。
5. 配置烧录后端与探针；Cortex-M 目标按 `Ctrl+Alt+D` 调试。

同时选择工作区及其成员工程时，导入清单会合并重复工程。追加导入会保留当前活动工程。如果全部文件都无法导入，提示会列出首个失败文件和原因，可点「输出」查看完整记录。

有多个工程时，状态栏会在目标名旁显示工程名。点击即可切换工程，遇到同名工程可输入目录名筛选。退出活动工程后，仍可通过状态栏的「选择工程」激活其他工程。

点击状态栏的「编译」开始构建，编译期间可在原处停止。编译或烧录开始时，底部会自动切到「输出 → Keil Utilities」，光标仍留在编辑器。「编译并烧录」的两段日志连续显示。随时可以在「烧录与调试 → 编译」或「烧录日志」中点「打开输出」查看记录。

`keilUtility.buildOutput` 默认是 `always`（开始时打开），也可选 `onError`（失败时打开）或 `never`（手动打开）。通过 VS Code 的「运行任务」启动插件提供的编译或重新编译任务时，进度显示在「终端」。自定义任务沿用 `tasks.json` 中的 `presentation` 设置。

在「烧录与调试 → 烧录」中可切换工程和目标。缺少目标固件时可先点「编译」，确认烧录连接后也可点「编译并烧录」。直接点「烧录」使用面板显示的固件。手选 ELF 时只烧录所选文件，切回「恢复目标 ELF」后才能使用联动操作。命令面板和资源管理器里的「烧录」「编译后烧录」与工具栏、面板使用同一份连接和固件选择；配置按工程目标保存在工作区状态中，重启 VS Code 后保留。ARM 目标可用的烧录后端为 pyOCD、OpenOCD 与 J-Link。

「调试」页在面板打开期间按工程和目标记住调试后端。调试符号来自当前目标，手选烧录文件不会替换调试产物。一键生成 Cortex-Debug 配置后，先编译目标，
再从「运行和调试」选择提示中的配置名并按 `F5`。启动时使用该目标的 ELF；
Keil 输出为 `.axf` 时，插件从其 ELF 内容准备独立副本。默认在复位后暂停，
也可通过 `keilUtility.debug.runToEntryPoint` 指定启动后运行到的函数。

想直接打开常用面板，可以在 VS Code 设置里启用 `keilUtility.simpleMode`。开启后，「实用功能」直接列出目标配置、烧录与调试、构建报告和环境与工具。默认保留分组布局。

「环境与工具」按编译必需项、烧录工具、调试工具和可选工具分组。顶部就绪状态只统计编译必需项。可复制已识别的工具路径，或在资源管理器中定位文件。
缺少烧录工具时，可从该面板或烧录页安装 OpenOCD（Windows x64），
或用已有的 Python 3.9+ 在插件专用环境中安装 pyOCD。
J-Link 打开 SEGGER 官方安装包页面，由用户接受条款并运行安装器。
已有工具可继续手动指定路径。安装工具不会自动烧录。

## 查看和调整编译设置

从「实用功能 → 目标配置」打开面板。「概览」会汇总目标编译选项、搜索路径、已启用存储器和输出设置，点选摘要行可直接定位到对应控件。使用顶部搜索框（快捷键 `/`）按名称、Keil XML 字段或参数搜索，例如 `-Oz`、`MicroLIB`、`IROM1`。修改会自动保存到当前目标的 `.uvproj` 或 `.uvprojx`。分组、文件和附加参数仍可覆盖目标默认值。

- **调整优化等级**时，可选「调试」「速度优先」或「体积优先」预设。把经常修改的选项加入「常用配置」，下次可直接定位。
- **整理宏和包含路径**时，可在表格中筛选和编辑宏，批量选择目录，拖动路径调整搜索顺序，并检查重复项。相同文件名出现在多个目录时，先检查路径顺序。
- **撤销修改**时，展开「保存历史」核对修改前后的值。每个工程目标在本地最多保留 20 条记录。只有相关字段仍与保存结果一致、工程未被外部修改且没有待保存的编辑时，才能撤销该次保存。
- **确认单个文件用了哪些设置**时，打开「预览文件编译参数」，选择源文件。可查看宏、路径及其来源，对照目标、分组和文件的原始声明。支持单文件编译的 ARM 源文件还会列出编译器、工作目录和参数。预览不会执行编译。

| 工具链 | 可调整的编译设置 |
| --- | --- |
| AC6 | `-O0` 至 `-O3`、`-Ofast`、`-Os`、`-Oz`，C90 至 C11、C++98 至 C++17 及对应的 GNU 选项，警告模式、将警告视为错误、MicroLIB |
| AC5 | `-O0` 至 `-O3`，体积或速度优先，C90、C99、GNU 扩展，警告模式、MicroLIB |
| C51 / C251 | 优化等级 0–9，体积或速度优先，C51 警告等级 0–2，C251 警告等级 0–3 |

MicroLIB 需要适配的启动代码。目标包含参与编译的 C++ 文件时，面板会提示不兼容。使用 `-Omax` 的工程会显示并保留原值。启用该级别还涉及链接时优化，请在 µVision 中配置。

ARM 单文件编译和下次导出的 `compile_commands.json` 会读取保存后的设置。IntelliSense 会使用所选语言标准和 `__MICROLIB` 宏，并考虑分组及文件覆盖。

## 命令与快捷键

| 操作 | 快捷键 |
| --- | --- |
| 编译 | `Ctrl+Alt+B` |
| 重新编译 | `Ctrl+Alt+R` |
| 烧录 | `Ctrl+Alt+F` |
| 编译后烧录 | — |
| 启动调试 | `Ctrl+Alt+D` |
| 构建报告 | `Ctrl+Alt+M` |

## 排查构建和编辑器问题

- **定位诊断**时，在「构建报告 → 诊断」按 `/` 搜索文件、错误码和消息。用空格组合关键词，例如 `motor.c #20`，也可配合错误或警告筛选。按 `Enter` 跳到首个匹配的源码位置，按 `Esc` 清空搜索。切去看日志再返回会保留筛选，新一轮构建或点击状态栏诊断计数时会显示全部消息。
- **构建失败**时，点击状态栏的错误和警告计数直达「诊断」。报告优先展示错误和常见问题的排查建议。没有行号的链接错误会带上工具原文和续行，点击「查看日志」核对本次输出。内存页会说明数字来自本次链接、已核验的增量结果、日志或磁盘。单独打开工程时，磁盘上的旧列表仅供参考。
- **检查容量和趋势**时，报告可查看同一目标最近 50 条构建摘要，趋势图显示最近 10 次有体积数据的记录。Flash 或 RAM 占用达到 90% 时默认提醒，可用 `keilUtility.capacityWarningPercent` 调整，设为 `0` 关闭。
- **定位体积增长**时，在报告中选择两次可比较的构建。ARM 模块和函数每类每次最多记录 128 项，只比较两次都有测量值且能从当前已核验链接列表中识别的项目。缺少记录不代表体积为零。
- **比较目标配置**时，在「活动工程」右键当前目标，再选择同一工程里的另一个目标。VS Code 会并排显示两份已保存配置的差异，包括宏、包含路径顺序、文件排除、输出目录及存储器选项。
- **比较构建体积与耗时**时，右键当前目标，先选较新的构建，再选基准构建，结果显示在「输出 → Keil Utilities」。需要同一工程、同一目标下两次有体积记录的有效构建。旧版历史可查看，单文件编译和未重新链接的增量检查不参与比较。
- **查看编译依赖**时，在源码树中右键 ARM C/C++ 源文件。AC5 或 AC6 输出的 `.d` 会列出编译时使用的头文件，选择一项即可打开。若多目标共用输出目录、输入文件已变化或记录无法匹配，请先分开输出目录，保存并重新编译。
- **浏览 Map 符号**时，右键当前目标，按名称、地址或对象搜索。选择 ARM 函数或数据符号可定位到原始列表行。缺少带大小的符号表时仍可查看模块和段。C51 和 C251 使用原有的段视图。
- **排查 IntelliSense** 时，先打开有问题的文件，再运行「Keil Utilities: 运行 IntelliSense 医生」。对照当前编译目标、文件归属和 C/C++ 配置。无法确认活动配置时会标明静态检查或列出候选。

升级后，扩展 ID、快捷键和设置前缀保持兼容。插件同步 C/C++ 配置时会更新旧托管配置的名称。若新名称已被用户配置占用，会为托管配置加上编号。

## 配置

常用设置：`keilUtility.installDirectory`、`pyocdPython`、`openocdPath`、`jlinkPath`、`serial.*`、`workspaceBuild.maxParallel`、`compilationDatabase.mode`、`debug.*`、`outputMirror`。完整列表见 [`package.json`](package.json)。

## 设计边界

- 原始工程是唯一事实来源；不生成平行工程，改动写回 `.uvproj*`。
- 「退出工程」会同步移除该工程独占的 Explorer 根目录；其他工程仍在使用的目录保留。也可从 Explorer 移除或重新添加工程目录。两边操作都不会删除磁盘文件。
- 工程文件受保护：构建、烧录和编辑前检查外部修改。
- 编译交给 Keil：调用 UV4.exe 与 Keil 编译器，不替换工具链。
- 烧录与调试连接不写回 µVision，按工程目标保存在当前 VS Code 工作区中，重启后保留；烧录页、工具栏与命令共用同一份配置。
- pyOCD、OpenOCD、J-Link 烧录后都会校验写入内容；pyOCD 会跳过 ELF 中不位于 Flash 的加载段（例如 RAM 初始化数据）。
- 芯片识别只读，不保证唯一型号。
- 调试仅覆盖 Cortex-M；ARM7/9/11 与 Cortex-A/R 使用 µVision。
- 自动测试覆盖工程导入、构建报告和烧录及调试配置。真实烧录、断点调试和探针驱动须按板卡和工具组合验证。

## 开发

使用 Node.js 22（22.13 或更新版本）。执行 `npm ci`，用 VS Code 打开仓库后按 `F5` 启动扩展开发宿主。执行 `npm test` 运行单测，随后用 `npm run test:ui:compiled` 运行六组 Edge 界面测试。运行 `npm run package` 生成 Windows x64 VSIX。架构与优化记录见 [`docs/`](docs/)。

在 Windows 的 VS Code 1.148.0 中，F5 调试时切换工作区可能导致新扩展宿主以代码 134 退出。本仓库在 `.vscode/settings.json` 中关闭了 JavaScript 调试器的网络视图，保留断点调试。该设置只对源码工作区生效，不随 VSIX 安装。运行 `npm run test:host:import` 可验证工程导入、退出和恢复。

## 关系与许可证

Keil Utilities 是独立开源项目，与 Arm、Keil 无隶属、合作或背书关系；Keil、µVision 等商标归其权利人所有。

前端架构参考 [Zephyr IDE](https://github.com/mylonics/zephyr-ide)（Apache-2.0），工程模型参考 [EIDE](https://github.com/github0null/eide)（MIT），调试基于 [Cortex-Debug](https://github.com/Marus25/cortex-debug)。

MIT License，版权归 gentle120；第三方许可证见 [`LICENSES/`](LICENSES/)。问题与建议请提交 [GitHub Issues](https://github.com/gentle120/Keil-Utilities/issues)。
