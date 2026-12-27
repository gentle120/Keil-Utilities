import { spawn } from 'child_process';
import { BoundedOutputLines, BoundedText, terminateProcessTree } from './processControl';

export interface FlashProbe {
    id: string;
    name: string;
    target?: string;
}

export interface FlashProfile {
    backend: 'uv4' | 'pyocd' | 'openocd' | 'jlink';
    probe?: string;
    target?: string;
    transport?: 'swd' | 'jtag';
    speed?: number;
    adapter?: 'cmsis-dap' | 'stlink' | 'jlink';
    interfaceConfig?: string;
    targetConfig?: string;
    targetConfigSource?: 'installation';
    configFiles?: string[];
}

export function parsePyOcdProbes(text: string): FlashProbe[] {
    const data = JSON.parse(text);
    if (data?.status !== 0 || !Array.isArray(data.boards)) {
        throw new Error(typeof data?.error === 'string' && data.error ? data.error : 'Invalid pyOCD probe inventory');
    }
    return data.boards.flatMap((board: Record<string, unknown> | null) => {
        if (!board) return [];
        const id = board.unique_id;
        if (typeof id !== 'string' || !id.trim() || /[\u0000-\u001f\u007f]/.test(id)) return [];
        const name = [board.vendor_name, board.product_name].filter(part => typeof part === 'string').join(' ').trim();
        const target = typeof board.target === 'string' && board.target !== 'cortex_m' ? board.target : undefined;
        return [{ id, name: name || id, ...(target && { target }) }];
    });
}

export function matchingProbe<T extends FlashProbe>(probes: readonly T[], id?: string): T | undefined {
    const candidates = id === undefined ? probes : probes.filter(probe => probe.id === id);
    return candidates.length === 1 ? candidates[0] : undefined;
}

export type PyOcdInterruption = 'aborted' | 'timeout' | 'output-limit';

export class PyOcdExecutionError extends Error {
    constructor(readonly reason: PyOcdInterruption, readonly code: number | null,
        readonly stdout: string, readonly stderr: string, readonly signal: NodeJS.Signals | null,
        timeoutMs?: number, cause?: unknown) {
        const message = reason === 'aborted' ? 'pyOCD was cancelled.'
            : reason === 'timeout' ? `pyOCD timed out after ${timeoutMs} ms.`
                : 'pyOCD inventory exceeded the output limit.';
        super(message, cause === undefined ? undefined : { cause });
        this.name = reason === 'aborted' ? 'AbortError' : reason === 'timeout' ? 'TimeoutError' : 'PyOcdOutputLimitError';
    }
}

export function runPyOcd(python: string, args: string[], cwd: string, signal?: AbortSignal,
    onOutput?: (line: string) => void, timeoutMs = 120000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            reject(new RangeError('pyOCD timeout must be a positive finite number.'));
            return;
        }
        if (signal?.aborted) {
            reject(new PyOcdExecutionError('aborted', null, '', '', null, timeoutMs, signal.reason));
            return;
        }
        const detached = process.platform !== 'win32';
        const child = spawn(python, ['-X', 'utf8', '-u', ...args], { cwd, windowsHide: true, detached, stdio: ['ignore', 'pipe', 'pipe'] });
        const stdout = new BoundedText(1024 * 1024, 64 * 1024);
        const stderr = new BoundedText(16000);
        const lines: BoundedOutputLines[] = [];
        let interruption: PyOcdInterruption | undefined;
        let stopping: Promise<void> | undefined;
        let processError: Error | undefined;
        let completed = false;
        const stop = (reason: PyOcdInterruption) => {
            if (completed || interruption) return;
            interruption = reason;
            stopping ??= terminateProcessTree(child, detached);
        };
        const abort = () => stop('aborted');
        const timeout = setTimeout(() => stop('timeout'), timeoutMs);
        const cleanup = () => {
            completed = true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abort);
        };
        for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']] as const) {
            stream.setEncoding('utf8');
            const output = onOutput ? new BoundedOutputLines(onOutput) : undefined;
            if (output) lines.push(output);
            stream.on('data', (chunk: string) => {
                if (name === 'stdout') {
                    // A streaming consumer owns the lines (bounded per line), so the
                    // buffer is intentionally not accumulated while it is attached.
                    if (!onOutput) {
                        stdout.append(chunk);
                        if (stdout.truncated) stop('output-limit');
                    }
                } else {
                    stderr.append(chunk);
                }
                try {
                    output?.write(chunk);
                } catch (error) {
                    processError ??= error instanceof Error ? error : new Error(String(error));
                    stop('aborted');
                }
            });
        }
        signal?.addEventListener('abort', abort, { once: true });
        child.once('error', error => {
            if (!child.pid) {
                cleanup();
                reject(error);
            } else {
                processError = error;
                stopping ??= terminateProcessTree(child, detached);
            }
        });
        child.once('close', async (code, exitSignal) => {
            cleanup();
            await stopping;
            try {
                for (const output of lines) output.flush();
            } catch (error) {
                processError ??= error instanceof Error ? error : new Error(String(error));
            }
            if (processError) reject(processError);
            else if (interruption) reject(new PyOcdExecutionError(interruption, code, stdout.toString(),
                stderr.toString(), exitSignal, timeoutMs, signal?.reason));
            else if (code === null) reject(new Error(`pyOCD exited on signal ${exitSignal}`));
            else resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() });
        });
        if (signal?.aborted) abort();
    });
}

// Bind an exact probe and buffer all ELF load segments before erasing any flash.
export const probeChangedExitCode = 3;
export const programExactProbe = `
import hashlib
import io
import logging
import os
import sys
from elftools.elf.elffile import ELFFile
from pyocd.core.helpers import ConnectHelper
from pyocd.core.session import Session
from pyocd.flash.loader import MemoryLoader

logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
uid, target, image, expected_digest = sys.argv[1:]
with open(image, "rb") as file:
    approved = file.read()
if hashlib.sha256(approved).hexdigest() != expected_digest:
    sys.exit("Firmware changed after confirmation. Confirm the current image again.")
with io.BytesIO(approved) as source:
    elf = ELFFile(source)
    if elf["e_machine"] != "EM_ARM" or elf["e_type"] != "ET_EXEC":
        sys.exit("The selected image is not an ARM ELF executable.")
    # Linkers may leave p_paddr zero and describe the load address only in p_vaddr.
    segments = [((segment["p_paddr"] or segment["p_vaddr"]), segment.data()) for segment in elf.iter_segments()
                if segment["p_type"] == "PT_LOAD" and segment["p_filesz"]]
    if not segments:
        sys.exit("The selected image contains no loadable data.")
probes = [probe for probe in ConnectHelper.get_all_connected_probes(blocking=False) if probe.unique_id == uid]
if len(probes) != 1:
    print("The selected pyOCD probe is absent or its ID is ambiguous.", file=sys.stderr)
    sys.exit(${probeChangedExitCode})
with Session(probes[0], no_config=True, project_dir=os.getcwd(), auto_unlock=False, target_override=target,
             hide_programming_progress=True) as session:
    memory = session.target.memory_map
    core = session.target.selected_core.node_name
    chunks = []
    for address, data in segments:
        cursor = address
        end = address + len(data)
        while cursor < end:
            region = memory.get_region_for_address(cursor, core)
            if region is None:
                sys.exit(f"Image address {cursor:#010x} is not in the selected target's memory map.")
            stop = min(end, region.end + 1)
            if region.is_flash:
                chunks.append((cursor, data[cursor - address:stop - address]))
            else:
                # Linker load segments may describe RAM initialized by startup code. They
                # are not flash content, so skip them like pyOCD's own file programmer.
                logging.warning("Skipping %d bytes at %#010x outside flash (%s).",
                                stop - cursor, cursor, getattr(region, "name", "non-flash"))
            cursor = stop
    if not chunks:
        sys.exit("The selected image contains no data in the selected target's flash.")
    loader = MemoryLoader(session, chip_erase="sector", keep_unwritten=True)
    for address, data in chunks:
        loader.add_data(address, data)
    loader.commit()
    # pyOCD's flash loader does not verify. Read back every programmed chunk before
    # resetting the target and never report success for a mismatch.
    for address, data in chunks:
        readback = bytes(session.target.read_memory_block8(address, len(data)))
        if readback != data:
            mismatch = next((index for index, (expected, actual) in enumerate(zip(data, readback))
                             if expected != actual), min(len(data), len(readback)))
            sys.exit(f"Flash verification failed at {address + mismatch:#010x}.")
    logging.info("Programming and verification complete (%d bytes verified). Resetting target.",
                 sum(len(data) for _, data in chunks))
    session.target.reset()
`;
