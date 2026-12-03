# Keil Utility

在 VS Code 中打开、编译、烧录和调试 Keil µVision 工程（ARM 与 8051）。

## 快速开始

1. 安装 Keil µVision（ARMCC/ARMCLANG 或 C51），并在设置里填好安装目录。
2. 用 VS Code 打开包含 `.uvprojx` / `.uvproj` 的文件夹，扩展会自动导入工程。
3. 侧边栏「实用功能 → 检查开发环境」，确认编译器、烧录工具和调试器路径。
4. 用侧边栏或编辑器标题栏的按钮编译、烧录、调试。

## 功能

- **工程**：工程/目标切换、源码分组、增删文件、RTE 与 CMSIS 组件。
- **编译**：调用 µVision 构建，实时日志；构建报告含诊断、编译单元、内存与 `.map` 可视化、产物列表。
- **烧录**：UV4、pyOCD、OpenOCD、J-Link；探针/芯片设置、芯片识别、固件来源校验。
- **调试**：生成并导出 cortex-debug 的 launch/attach 配置。
- **IntelliSense**：按目标生成 `c_cpp_properties.json`，包含 Keil 头文件路径与宏。
- **输出镜像**：可选把产物复制到工程下的 `out/` 目录，便于版本管理。

## 常用设置

| 设置 | 说明 |
| --- | --- |
| `keilUtility.installDirectory` | Keil 安装目录，如 `D:\Keil_v5` |
| `keilUtility.openocdPath` / `keilUtility.jlinkPath` | 烧录工具路径；留空时从 PATH 查找 |
| `keilUtility.outputMirror` | 是否把构建产物镜像到 `out/<目标>`（默认开启） |
| `keilUtility.openReportAfterBuild` | 构建成功后是否自动打开构建报告 |

## 致谢

感谢 [EIDE](https://github.com/github0null/eide) 与 [Zephyr IDE](https://github.com/mylonics/zephyr-ide) 提供的参考，许可证见 [`LICENSES/`](LICENSES/)。
