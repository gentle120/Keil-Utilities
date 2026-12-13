# Changelog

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
