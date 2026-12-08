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

Keil Utility 是面向 Windows 的 VS Code 扩展，支持 C51、C251 与 ARM。它直接读写现有 Keil µVision 工程（`.uvproj`、`.uvprojx`、`.uvmpw`），调用本机工具链编译，通过 UV4、pyOCD、OpenOCD 或 J-Link 烧录，并使用 Cortex-Debug 调试 Cortex-M 目标。

工程不迁移，也不生成平行构建描述；µVision 仍是工程文件的唯一事实来源。

## 主要功能

| 模块 | 能力 |
| --- | --- |
| 工程与目标 | 导入 `.uvproj` / `.uvprojx` / `.uvmpw`；多工程工作区；目标复制、选择、删除 |
| 编译与报告 | UV4 增量编译、重编译、清理；1–4 工程并行；构建报告、历史与内存环比 |
| 烧录与识别 | UV4、pyOCD、OpenOCD、J-Link；SWD 只读识别芯片系列与候选型号 |
| 调试与源码 | Cortex-Debug launch / attach；SWO；源码树；`compile_commands.json` |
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

如果装过 `keil-utility-local.keil-utility` 或 `gentle120.keil-utility`，请先在当前工作区禁用旧版，再启用新版。旧版的扩展状态和缓存不会自动带过来；需要时重新导入工程、选择目标和烧录后端，并在 C/C++ 配置里重新选择 Keil Utility。

## 快速开始

1. 打开 Keil 工程所在文件夹。
2. 执行 `Keil Utility: 导入 Keil 工程或工作区`，选择工程文件。
3. 在「活动工程」选择目标。
4. 按 `Ctrl+Alt+B` 编译。
5. 配置烧录后端与探针；Cortex-M 目标按 `Ctrl+Alt+D` 调试。

从「烧录与调试 → 调试」一键生成 Cortex-Debug 配置后，先编译目标，
再从「运行和调试」选择提示中的配置名并按 `F5`。启动时使用该目标的 ELF；
Keil 输出为 `.axf` 时，插件从其 ELF 内容准备独立副本。默认在复位后暂停，
也可通过 `keilUtility.debug.runToEntryPoint` 指定启动后运行到的函数。

「环境与工具」会检查 µVision、OpenOCD、pyOCD 和 J-Link Commander。
缺少烧录工具时，可从该面板或烧录页安装 OpenOCD（Windows x64），
或用已有的 Python 3.9+ 在插件专用环境中安装 pyOCD。
J-Link 打开 SEGGER 官方安装包页面，由用户接受条款并运行安装器。
已有工具可继续手动指定路径。安装工具不会自动烧录。

## 命令与快捷键

| 操作 | 快捷键 |
| --- | --- |
| 编译 | `Ctrl+Alt+B` |
| 重新编译 | `Ctrl+Alt+R` |
| 烧录 | `Ctrl+Alt+F` |
| 编译后烧录 | — |
| 启动调试 | `Ctrl+Alt+D` |
| 构建报告 | `Ctrl+Alt+M` |

## 配置

常用设置：`keilUtility.installDirectory`、`pyocdPython`、`openocdPath`、`jlinkPath`、`serial.*`、`workspaceBuild.maxParallel`、`compilationDatabase.mode`、`debug.*`、`outputMirror`。完整列表见 [`package.json`](package.json)。

## 设计边界

- 原始工程是唯一事实来源；不生成平行工程，改动写回 `.uvproj*`。
- 「退出工程」会同步移除该工程独占的 Explorer 根目录；其他工程仍在使用的目录保留。也可从 Explorer 移除或重新添加工程目录。两边操作都不会删除磁盘文件。
- 工程文件受保护：构建、烧录和编辑前检查外部修改。
- 编译交给 Keil：调用 UV4.exe 与 Keil 编译器，不替换工具链。
- 烧录与调试连接不写回 µVision，按工程目标保存在 VS Code 会话。
- 芯片识别只读，不保证唯一型号。
- 调试仅覆盖 Cortex-M；ARM7/9/11 与 Cortex-A/R 使用 µVision。
- 自动测试覆盖工程导入、构建报告和烧录及调试配置。真实烧录、断点调试和探针驱动须按板卡和工具组合验证。

## 开发

使用 Node.js 22（22.13 或更新版本）。执行 `npm ci`，用 VS Code 打开仓库后按 `F5` 启动扩展开发宿主。执行 `npm test` 运行单测，或运行 `npm run package` 生成 Windows x64 正式版 VSIX。架构与优化记录见 [`docs/`](docs/)。

## 关系与许可证

Keil Utility 是独立开源项目，与 Arm、Keil 无隶属、合作或背书关系；Keil、µVision 等商标归其权利人所有。

前端架构参考 [Zephyr IDE](https://github.com/mylonics/zephyr-ide)（Apache-2.0），工程模型参考 [EIDE](https://github.com/github0null/eide)（MIT），调试基于 [Cortex-Debug](https://github.com/Marus25/cortex-debug)。

MIT License，版权归 gentle120；第三方许可证见 [`LICENSES/`](LICENSES/)。问题与建议请提交 [GitHub Issues](https://github.com/gentle120/Keil-Utility/issues)。
