# Keil Utility

在 VS Code 中打开、构建、烧录和调试原生 Keil µVision 工程，支持 ARM 与 8051。

扩展直接读取并同步 `.uvprojx` / `.uvproj` / `.uvmpw`，不要求把工程迁移到其他构建系统。Keil 工程仍是源码分组、target 和 RTE 配置的唯一来源。

## 功能

- **工程**：自动发现并导入工程，切换 target，管理源码分组与文件；解析 RTE 与 CMSIS 组件并投影到 IntelliSense。
- **构建**：调用 µVision 构建，输出实时日志；构建报告包含诊断、内存、`.map` / `.m51` 与产物列表。
- **烧录**：保留侧栏的 UV4 等入口；「烧录与调试」编辑器使用 pyOCD、OpenOCD 或 J-Link 烧录 Cortex-M 固件。
- **芯片识别**：独立选择物理探针，通过 SWD 只读识别芯片，不需要打开 Keil 工程，也不改变烧录连接。
- **调试**：一键根据当前烧录连接生成 cortex-debug 配置并启动，同时保留手动 launch / attach。
- **工具链**：自动识别 Keil、OpenOCD、J-Link 路径；工具缺失时提供下载与手动选择入口。
- **IntelliSense**：按当前 target 生成 C/C++ 配置，包含 Keil 头文件、宏和编译器设置。
- **产物镜像**：可选将构建产物复制到 `out/<工程>-<目标>-<标识>`，避免同目录下的工程或目标互相覆盖。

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

## 增量构建

日常使用「构建」：µVision 检查源码和头文件的依赖，复用目标输出目录里的中间文件；「重新构建」才强制重编。同一次 VS Code 会话中，原产物和已验证的 `out` 副本都没变时，扩展不会重复生成副本。

如果 ARM 目标没有固定编译器，连续两次普通构建又编译了相同的源文件，扩展会尝试用日志中的完整版本和路径匹配本机安装。只有明确匹配时才会提示，确认后只为当前目标记录实际使用的编译器，不会自动切换版本或改写其他目标。保存后的第一次构建可能重编；随后继续用「构建」检查是否复用了中间文件。

没有提示时，可以在命令面板运行 **Keil Utility: 切换编译器**，核对当前编译器与构建日志是否一致。已显式指定编译器的目标、使用自定义工具链路径的工程和非 ARM 工程仍按原配置由 µVision 构建。

## 烧录与调试

- **烧录**：默认使用当前工程目标的 `.elf`，也可以「浏览 ELF…」选择另一份 ARM ELF，再用「恢复目标 ELF」回到工程产物。编辑器标题栏的闪电按钮（`Ctrl+Alt+F`）使用烧录页当前的固件、后端、探针和连接参数，不会先编译；不用先识别芯片。
- **芯片识别**：在受信任的工作区用 OpenOCD 0.12 或兼容版本和 CMSIS-DAP 或原生 ST-Link DAP 只读获取 SWD 标识。可用 pyOCD 刷新探针列表，也可手动指定适配器和精确序列号，跳过枚举；无需工程、ELF 或目标 `.cfg`。芯片型号或候选型号按读到的器件 ID 显示，工程目标单独列出。
- **调试**：选择调试后端后，点击「一键配置 Cortex-Debug」生成并打开 `.vscode/launch.json`。配置引用当前工程目标的调试输出路径，无需先编译、烧录或连接探针；原有配置和注释保留。实际调试由 VS Code 的「运行和调试」启动；如果 pyOCD 不包含该型号，需安装对应的 CMSIS 器件包，或在配置里通过 `cmsisPack` 指定 `.pack` 文件。
- **烧录日志和编译**：可查看工具输出与失败详情，也可打开 VS Code 输出。OpenOCD 使用经确认的完整 ELF，写入、校验和复位均完成才报告成功。手选固件不用于「编译并烧录」，该操作始终使用工程目标的 ELF。
- **高级连接**：修改烧录探针、后端和连接参数，或打开当前后端的工具设置。用 OpenOCD 烧录工程目标 ELF 时，未显式指定目标或板级配置才会提示受支持型号对应的配置，例如 `STM32F103C8` 对应 `target/stm32f1x.cfg`。内置配置从对应的 OpenOCD 安装读取，工程自定义配置仍可浏览选择。建议不会覆盖显式配置，也不用于手选 ELF。

## 面板界面

四个编辑器面板（构建报告、烧录与调试、环境检查、Target 设置）共用同一套设计语言，使用 VS Code 主题与 codicon 图标。
多页使用顶部标签导航，内容区独立滚动。

- **构建报告**：概览 / 编译 / 诊断 / 内存 / 产物 / 日志六页；内存页含旭日图与可排序树表，点击联动。
- **烧录与调试**：烧录 / 芯片识别 / 调试 / 烧录日志 / 编译 / 高级连接六页；默认进入「烧录」。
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
