import json
import os
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace


class ConnectHelper:
    @staticmethod
    def get_all_connected_probes(*, blocking):
        assert not blocking
        return [SimpleNamespace(unique_id=uid) for uid in Path(os.environ["KEIL_TEST_PROBES"]).read_text().splitlines()]


class Session:
    def __init__(self, probe, *, no_config, target_override, auto_unlock, project_dir, hide_programming_progress):
        assert no_config and not auto_unlock and project_dir == os.getcwd() and hide_programming_progress
        self.probe = probe
        self.target_id = target_override
        self.target = SimpleNamespace(memory_map=self, selected_core=SimpleNamespace(node_name="core0"), reset=self.reset,
                              read_memory_block8=self.read_memory_block8)

    def get_region_for_address(self, address, core):
        assert core == "core0"
        if Path(os.environ["KEIL_TEST_FLASH_MAP"]).read_text().strip() != "mapped":
            return None
        if 0x08000000 <= address <= 0x0801FFFF:
            return SimpleNamespace(is_flash=True, end=0x0801FFFF, name="Flash")
        if 0x20000000 <= address <= 0x2000FFFF:
            return SimpleNamespace(is_flash=False, end=0x2000FFFF, name="SRAM")
        return None

    def read_memory_block8(self, address, size):
        record = Path(os.environ["KEIL_TEST_FLASH_RECORD"])
        memory = {}
        for base, data in json.loads(record.read_text()).get("memory", []):
            for offset, byte in enumerate(bytes.fromhex(data)):
                memory[base + offset] = byte
        values = [memory.get(address + offset, 0xFF) for offset in range(size)]
        if os.environ.get("KEIL_TEST_FLASH_CORRUPT") == "1" and values:
            values[0] ^= 0xFF
        return values

    def reset(self):
        record = Path(os.environ["KEIL_TEST_FLASH_RECORD"])
        result = json.loads(record.read_text())
        record.write_text(json.dumps({**result, "reset": True}))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


class MemoryLoader:
    def __init__(self, session, *, chip_erase, keep_unwritten):
        assert chip_erase == "sector" and keep_unwritten
        self.session = session
        self.segments = []

    def add_data(self, address, data):
        self.segments.append((address, data))

    def commit(self):
        assert self.segments and self.segments[0][0] == 0x08000000
        assert self.segments[0][1].startswith(b"\x00\x50\x00\x20")
        Path(os.environ["KEIL_TEST_FLASH_RECORD"]).write_text(json.dumps({
            "probe": self.session.probe.unique_id, "target": self.session.target_id,
            "memory": [[address, bytes(data).hex()] for address, data in self.segments],
        }))


for package in ("pyocd.core", "pyocd.flash"):
    sys.modules[package] = ModuleType(package)
for name, cls in (("core.helpers", ConnectHelper), ("core.session", Session), ("flash.loader", MemoryLoader)):
    module = ModuleType(f"pyocd.{name}")
    setattr(module, cls.__name__, cls)
    sys.modules[module.__name__] = module
