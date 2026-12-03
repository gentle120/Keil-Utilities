# Keil Utility

在 VS Code 中打开、构建、烧录和调试原生 Keil µVision 工程，支持 ARM 与 8051。

扩展直接读取并同步 `.uvprojx` / `.uvproj` / `.uvmpw`，不要求把工程迁移到其他构建系统。原有的 Keil 工程、源码分组、RTE 组件和 target 配置仍然是唯一事实来源。

## 功能

- **工程管理**：自动发现并导入 Keil 工程，切换 target，管理源码分组、文件、RTE 与 CMSIS 组件。
- **构建**：调用 µVision 构建，输出实时日志；构建报告提供诊断、编译单元、内存占用、`.map` / `.m51` 可视化与产物列表。
- **烧录**：支持 UV4、pyOCD、OpenOCD 和 J-Link。烧录使用的芯片来自当前工程 target，不随探针页的芯片识别结果改变。
- **探针与芯片识别**：探针检测与烧录分离。探针页可独立扫描探针、识别目标芯片及内核，不修改工程 target。
- **调试**：一键根据当前烧录连接生成 cortex-debug 配置并启动；同时保留 launch / attach 的手动配置入口。
- **工具链**：自动识别 Keil 安装目录，以及 PATH 和常见安装目录中的 OpenOCD、J-Link；工具缺失时提供下载与手动选择入口。
- **IntelliSense**：按当前 target 生成 C/C++ 配置，包含 Keil 头文件路径、宏和编译器设置。
- **产物镜像**：可选将构建产物复制到工程目录下的 `out/<target>`，便于版本管理或外部工具使用。

## 环境要求

- Windows
- Keil µVision 5（ARMCC、ARMCLANG 或 C51）
- VS Code 1.89 或更高版本
- 调试需安装 [Cortex-Debug](https://marketplace.visualstudio.com/items?itemName=marus25.cortex-debug) 扩展
- 使用 pyOCD、OpenOCD 或 J-Link 时，需要对应工具与探针驱动

## 快速开始

1. 安装 Keil µVision 与所需编译器。
2. 在 VS Code 中打开包含 Keil 工程的文件夹，扩展会自动识别并导入工程。
3. 打开侧边栏 **Keil Utility → 实用功能 → 检查开发环境**，确认编译器、烧录工具和调试器路径。
4. 通过侧边栏或编辑器标题栏执行构建、烧录或调试。
5. 如需调整烧录连接，打开 **Keil Utility: Flash & Debug**，在 **烧录**、**探针**、**调试** 页分别配置。

## 烧录与调试

- **烧录页**：显示当前工程 target 的芯片，芯片不可在此修改；选择后端、探针和连接参数后执行烧录。
- **探针页**：独立扫描探针并识别芯片，结果仅用于展示和调试连接，不写回工程。
- **调试页**：使用当前烧录连接一键生成 cortex-debug 配置并启动；UV4 后端不提供探针调试连接，需先选择 OpenOCD、J-Link 或 pyOCD。
- **产物**：UV4 构建继续使用 `.axf`；外部探针烧录和调试优先使用同名 `.elf`（构建后自动生成），不存在时回退 `.axf`。
- **工具缺失**：缺少 OpenOCD / J-Link 时，可从提示中打开官方下载页，或选择已安装的可执行文件；工具路径会写入设置。

## 常用设置

| 设置 | 说明 |
| --- | --- |
| `keilUtility.installDirectory` | Keil 安装目录；留空时自动从注册表、环境变量和默认目录识别 |
| `keilUtility.openocdPath` | OpenOCD 可执行文件路径；留空时从 PATH 和常见安装目录识别 |
| `keilUtility.jlinkPath` | J-Link 可执行文件路径；留空时从 PATH 和常见安装目录识别 |
| `keilUtility.pyocdPython` | pyOCD 使用的 Python 路径 |
| `keilUtility.outputMirror` | 是否把构建产物镜像到工程目录（默认开启） |
| `keilUtility.outputMirrorDirectory` | 镜像目录名，默认 `out` |
| `keilUtility.openReportAfterBuild` | 构建成功后是否自动打开构建报告 |
| `keilUtility.memoryDelta` | 构建报告中是否显示相对上次构建的内存变化 |

## 工程文件保护

扩展在构建、烧录和编辑前会校验 Keil 工程文件是否被外部修改。若 UV4 在构建过程中更新了 `.uvprojx` / `.uvoptx`，扩展会自动重新读取并继续；若检测到真正的外部并发编辑，则会阻止操作并要求刷新，避免覆盖未保存的修改。

## 许可证

许可证信息见 [`LICENSE`](LICENSE) 与 [`LICENSES/`](LICENSES/)。

## 致谢

感谢 [EIDE](https://github.com/github0null/eide) 与 [Zephyr IDE](https://github.com/mylonics/zephyr-ide) 提供的参考。
