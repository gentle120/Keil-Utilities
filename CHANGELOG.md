# Changelog

## 0.0.2 — Windows preview

- Fix ARMCC `__declspec`/`__value_in_regs` handling and add the missing C51/C251 `far`/`near`/`huge` compatibility macros, so C runtime and CMSIS headers no longer produce cascading `uint16_t` errors.
- Define the real `__C51__` / `__C251__` compiler version values used by vendor headers.
- Show the project/target subtitle on the chip-identification tab and refresh the extension UI immediately after switching the interface language.
- Allow OpenOCD ST-Link to use the only connected probe when a clone exposes no serial, and stop showing pyOCD scan errors for OpenOCD/J-Link backends.
- Decode L251 segment names and join wrapped names in the build report memory view.
- Remove external source folders from the project without deleting files, and clean up stale provider profiles.

## 0.0.1 — First Windows release

- Import and edit existing ARM, C51 and C251 µVision projects, with Explorer and IntelliSense integration.
- Build and rebuild through Keil, inspect the build report and linker map, and keep the report available after an unchanged incremental build.
- Program with the configured µVision downloader, OpenOCD, pyOCD or J-Link. The Environment and Flash views refresh automatically and guide setup of missing tools.
- Generate Cortex-Debug launch configurations for Cortex-M targets. See the README for tool and hardware requirements.
