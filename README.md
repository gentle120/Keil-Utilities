# Keil Utility

在 VS Code 中打开、构建、烧录和调试原生 Keil µVision 工程，支持 ARM 与 8051。

扩展直接读取并同步 `.uvprojx` / `.uvproj` / `.uvmpw`，不要求把工程迁移到其他构建系统。Keil 工程仍是源码分组、target 和 RTE 配置的唯一来源。

## 功能

- **工程**：自动发现并导入工程，切换 target，管理源码分组与文件；解析 RTE 与 CMSIS 组件并投影到 IntelliSense。
- **构建**：调用 µVision 构建，输出实时日志；构建报告包含诊断、内存、`.map` / `.m51` 与产物列表。
- **烧录**：支持 UV4、pyOCD、OpenOCD、J-Link；烧录芯片固定为当前工程 target 的芯片。
- **探针**：探针检测与烧录分离，可独立扫描探针并识别芯片，不修改工程 target。
- **调试**：一键根据当前烧录连接生成 cortex-debug 配置并启动，同时保留手动 launch / attach。
- **工具链**：自动识别 Keil、OpenOCD、J-Link 路径；工具缺失时提供下载与手动选择入口。
- **IntelliSense**：按当前 target 生成 C/C++ 配置，包含 Keil 头文件、宏和编译器设置。
- **产物镜像**：可选将构建产物复制到 `out/<target>`，便于版本管理或外部工具使用。

## 环境要求

- Windows
- Keil µVision 5（ARMCC、ARMCLANG 或 C51）
- VS Code 1.89 或更高版本
- 调试需安装 [Cortex-Debug](https://marketplace.visualstudio.com/items?itemName=marus25.cortex-debug)
- 使用 pyOCD、OpenOCD 或 J-Link 时，需安装对应工具和探针驱动

## 快速开始

1. 安装 Keil µVision 和所需编译器。
2. 在 VS Code 中打开包含 Keil 工程的文件夹，扩展会自动导入。
3. 打开 **Keil Utility → 实用功能 → 检查开发环境**，确认编译器、烧录工具和调试器路径。
4. 使用侧边栏或编辑器标题栏执行构建、烧录、调试。

## 烧录与调试

- **烧录页**：芯片只读，来自当前工程 target；选择后端、探针和连接参数后执行烧录。
- **探针页**：独立扫描探针、识别芯片，结果不写回工程。
- **调试页**：使用当前烧录连接一键生成 cortex-debug 配置并启动；UV4 后端需先切换到 OpenOCD、J-Link 或 pyOCD。
- **固件**：UV4 使用 `.axf`；外部探针优先使用同名 `.elf`，不存在时回退 `.axf`。
- **工具缺失**：缺少 OpenOCD / J-Link 时，可从提示中打开官方下载页，或选择已安装的程序；路径会写入设置。

## 面板界面

四个编辑器面板（构建报告、仿真配置、环境检查、Target 设置）共用同一套设计语言：
左侧固定导航 + 右侧独立滚动的内容区，VS Code 原生控件与 codicon 图标，自动跟随明暗 / 高对比主题。
窄窗口（< 820px）下左导航折叠为顶部横向条。

- **构建报告**：概览 / 编译 / 诊断 / 内存 / 产物 / 日志六页；内存页含旭日图与可排序树表，点击联动。
- **仿真配置**：概览 / 编译 / 烧录 / 探针 / 调试 / 输出六页；烧录后端用原生下拉切换。
- **环境检查**：概览 + 按工具类别（Keil / 编译器 / Python / 调试器 / 烧录工具）分组，每组显示就绪计数。
- **Target 设置**：编译 / 路径 / 内存 / 输出四页；草稿自动保存、字段级撤销、路径存在性预览、磁盘变更保护。

前端基于 Lit 3 + @vscode-elements + codicon，esbuild 打包。详见 [`docs/frontend-architecture.md`](docs/frontend-architecture.md)。

## 常用设置

| 设置 | 说明 |
| --- | --- |
| `keilUtility.installDirectory` | Keil 安装目录；留空时自动识别 |
| `keilUtility.openocdPath` / `keilUtility.jlinkPath` | 烧录工具路径；留空时从 PATH 和常见安装目录识别 |
| `keilUtility.pyocdPython` | pyOCD 使用的 Python 路径 |
| `keilUtility.outputMirror` / `outputMirrorDirectory` | 是否镜像产物及镜像目录名，默认开启、目录为 `out` |
| `keilUtility.openReportAfterBuild` | 构建成功后是否自动打开构建报告 |

## 工程文件保护

构建、烧录和编辑前会校验 Keil 工程文件是否被外部修改。UV4 在构建期间更新 `.uvprojx` / `.uvoptx` 时，扩展会自动重新读取并继续；检测到真正的外部并发编辑时则阻止操作，避免覆盖未保存的修改。

## 许可证与致谢

许可证见 [`LICENSE`](LICENSE) 与 [`LICENSES/`](LICENSES/)。感谢 [EIDE](https://github.com/github0null/eide) 与 [Zephyr IDE](https://github.com/mylonics/zephyr-ide) 提供的参考。
