# Changelog

## 0.0.6 — Keil Utilities for Windows x64

- 修复 OpenOCD + 复合 CMSIS-DAP（DAPLink）探针烧录与芯片识别失败问题：遇 CMSIS-DAPv2 接口占用或 `CMD_INFO` 等初始化错误时自动回退一次 `cmsis_dap_backend hid`（确认支持后再输出日志）；补齐相关错误分类；未显式设置速度时保持 `1000 kHz` 而不覆写为 `4000 kHz`；在完成标记后补充 `flush stdout;`。
- 新增可选设置 `keilUtility.debug.openocdCmsisDapBackend`（`""` / `"hid"` / `"usb_bulk"`），支持在生成的 OpenOCD CMSIS-DAP 调试配置中显式指定后端，不影响 ST-Link / J-Link 配置；同时修复 `openOCDLaunchCommands` 空数组输出问题，并完善 `cortexDebug.ts` 的 OpenOCD 复用校验、ASCII 短路径优先与 `serverArgs` / `overrideGDBServerStartedRegex` 透传。
- 修复 `pyOCD` 快捷安装预检误用 `-I` 屏蔽用户目录 `site-packages` 导致重复创建虚拟环境的问题，改为与运行时一致的 `-X utf8 -u -m pyocd --version`；支持候选 Python 顺序重试并校验工作区配置覆盖；停止将安装临时目录重定向到深层 venv 路径。
- 强化 OpenOCD / J-Link / 探针与诊断链路：OpenOCD 错误摘要优先提取 `Error:` / `*.cfg:line: Error:` 行，安装器支持 HTTP `403`/`429` 回退至 GitHub xPack 镜像（保留 SHA-256 校验）并安全替换损坏的半成品目录；J-Link 序列号解析放宽至 `1..4294967295`，`verifybin` 跳过 Cortex-M SRAM `PT_LOAD` 段并提示；非 ASCII 临时目录自动尝试 8.3 短路径；USB 探针检测对无设备场景不再报错。
- 修复工程与状态可靠性：`deleteProjectTarget()` 先完成 `.uvoptx` 编解码再写入并修正回滚数据与异常链；`outputMirror` 跳过别名目标时不清理过期产物；`FirmwareHistory.restore()` 保留 `null` tombstone；`uv4` 加强参数引用与定时/错误清理；`keilInstallation` 修复含括号路径解析与缓存规范化；环境诊断拒绝盘符相对根路径并按 `environmentKey()` 归档；IntelliSense 持久化用户手动选择的配置目录并完善 `.fp` 后缀与宏格式解析。
- 修正 `package.json` 与 `README.md` 中的 GitHub 仓库链接拼写（`Keil-Utility` → `Keil-Utilities`）。

## 0.0.5 — Keil Utilities for Windows x64

- 修复工具栏点击「烧录」时因工具路径异步检查或产物刷新未完成导致卡在「正在检查烧录工具路径。」及与「请先编译活动目标，生成固件。」反复循环的问题：窗口聚焦改为后台重新校验并保留就绪态，烧录请求等待检查和产物刷新完成（带超时保护）后再复核执行。
- 改进 ARM Compiler 5.06 IntelliSense 兼容性并尊重用户配置：新增 `keilUtility.intellisense.autoSwitchConfiguration` 与 `keilUtility.intellisense.defines`；检测到用户手动选择非托管配置时不再强制切回或提升托管配置；无 ArmClang 时按 Cortex-M 内核补充兜底宏并识别 `--cpu` 参数。
- 性能优化：`update()` 复用已计算的 `buildFlashState` 并缓存 `Intl.NumberFormat`；为 `readKeilInstallation` 增加基于 `stat` 信息的缓存（异常与回退结果不缓存）；复用工程 SHA-256 指纹 `projectFingerprints`；为 USB 探针轮询加入退避并在重新聚焦时复位立即检查。
- 统一环境面板与实际烧录的路径校验口径：显式填写的非绝对路径（`openocdPath`、`jlinkPath`、`pyocdPython`）不再误报就绪，而是直接标为错误/未检查并提示填写绝对路径或留空自动搜索；修正自动检测来源显示。
- 增强快捷安装失败后的恢复入口：OpenOCD 下载失败后可直接选择已安装程序或打开 xPack 发布页，pyOCD 安装失败后可复制 pip 命令、打开 `pyocdPython` 设置或打开安装文档。

## 0.0.4 — Keil Utilities for Windows x64

- 导入工程后不再把焦点切到资源管理器；打开包含 Keil 工程的工作区不会自动载入工程，只有明确导入或选择过的工程才会在启动时恢复。重新添加已导入工程所在目录时沿用现有文件监视器，删除工程文件后列表仍会立即刷新。
- 统一烧录配置：烧录与调试面板、编辑器工具栏、命令面板及资源管理器命令共用按工程目标保存的烧录会话，重启 VS Code 后保留；旧版 `flashProfiles` 激活时自动迁移。ARM 目标只提供 pyOCD、OpenOCD 与 J-Link，µVision 仅用于 C51/C251 烧录和调试。
- 修复重启 VS Code 后工程已是最新时「编译后烧录」提示无法确认固件的问题：已确认的固件历史随工作区状态保存，未变更的成功编译不再丢失来源。
- 保留用户为 pyOCD 显式设置的目标（芯片），不再强制改回工程器件。
- pyOCD 烧录跳过 ELF 中不位于 Flash 的加载段（如 RAM 初始化数据）并在复位前读回校验；J-Link 为每个加载段加入 `verifybin` 校验。
- 关闭工程或工作区目录短暂不可用时不再删除该工程的烧录会话；旧配置迁移先写入新会话再清理旧记录。更换编译器或输出路径时保留手选的固件，只有器件变化才丢弃它。pyOCD 在加载段未设置物理地址时回退使用虚拟地址。固件来源历史只保留最近 256 条记录，避免工作区状态无限增长。
- 环境面板在重新检查期间显示进度并保留上一次结果，健康工具不再显示无意义的设置按钮；不启动版本检查的 µVision、J-Link 与 C51/C251 编译器也会校验文件确为 Windows 可执行文件，重命名的假文件不再显示为就绪。8051 工程同样显示 Flash/RAM 容量百分比，pyOCD 跳过 Flash 外加载段的提示会显示在烧录结果中。

## 0.0.3 — Keil Utilities for Windows x64

- Stop pending workspace updates and diagnostic logging when VS Code restarts the extension host during import, exit or restore. Disable the JavaScript debugger's Network view in this repository to work around a Windows F5 crash during host startup.
- Switch projects and targets independently from the status bar. Click a single target in a trusted workspace to open Target Options. Project commands work even with a source file selected.
- Stop a running build from its status bar button. Build and flash commands show the Keil Utilities output channel at startup without taking focus. Set `keilUtility.buildOutput` to `onError` or `never` for quieter logs. The supplied VS Code tasks show the task terminal.
- Show single-file and workspace compiler output even when the tool returns the log only at exit. Report timeouts and truncated logs, retain warnings from other projects and keep cancelled work out of the failure list.
- Clear outdated flash results when the firmware or probe changes. Show build and flash outcomes separately and keep verified firmware available when another project fails. Open the selected C51 or C251 target's HEX directly from Flash & Debug.
- Jump to the first error in a failed compilation unit even when warnings come first. Cancel pending source jumps when the report changes.
- Search diagnostics by file, code and message with `/`. Press Enter to open the first matching source location. Filters persist across tabs and clear for a new build.
- Import directly from Explorer, reuse project reads across overlapping selections and identify failed files in the import notification. Keep architecture choices when activating mixed projects.
- Import or switch projects from Flash, build missing firmware and run Build and Flash directly from the same page. Keep the debug server selection separate for each project and target while the panel is open.
- Activate the project chosen from the empty Flash page after an explicit exit. Explain missing µVision and disabled output mirroring when a build cannot supply the required firmware.
- Update open Flash and Environment panels when switching languages, preserve the selected page and ignore delayed messages from closed panels.
- Honor automatic ST-Link selection for OpenOCD and pass the active project path when opening µVision from a legacy downloader warning.
- Import ARM, C51, C251 and mixed µVision workspaces with automatic architecture detection. Use the active project and target in the status bar to distinguish projects with similar names. The first build now uses the Keil installation selected during setup.
- Enable `keilUtility.simpleMode` for direct access to Target Options, Flash & Debug, Build Report and Environment. Select the error and warning counts in the status bar to open diagnostics.
- Search target settings by name, XML tag, switch or value. Pin frequently used settings, apply optimization presets, edit macros in a table, add multiple include folders, reorder paths and review saved changes. Undo a save when the affected values still match.
- Edit supported optimization levels, language standards, warnings and MicroLIB options for each toolchain. Keep unknown values and group or file overrides. Check C++ compatibility with MicroLIB and use the saved ARM settings for single-file compilation, IntelliSense and compilation database exports.
- Compare targets and inspect the effective options for a source file alongside the original declarations. Preview the ARM compiler arguments, browse recorded header dependencies and jump from ARM symbols to the linker listing.
- Put failures first in Build Report, include linker messages without source locations and show troubleshooting tips. Identify the source of memory figures and reject stale listings after failed builds or relinks.
- Compare recent builds, chart size and duration, and identify module and function growth from verified ARM listings. Configure Flash and RAM alerts with `keilUtility.capacityWarningPercent`.
- Group environment checks by purpose. Show which project, target, chip and firmware are selected in Flash & Debug. Copy or reveal paths and use log excerpts to investigate pyOCD and J-Link failures.
- Align panel colors, spacing and controls across themes and editor widths. Preserve tab positions and avoid repeated form validation and hidden page updates during edits.
- Keep the extension ID and existing commands. Update managed C/C++ profile names to Keil Utilities while preserving user configurations.
