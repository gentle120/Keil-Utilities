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
        self.target = SimpleNamespace(memory_map=self, selected_core=SimpleNamespace(node_name="core0"), reset=self.reset)

    def get_region_for_address(self, address, core):
        assert core == "core0"
        if Path(os.environ["KEIL_TEST_FLASH_MAP"]).read_text() == "mapped" and 0x08000000 <= address <= 0x0801FFFF:
            return SimpleNamespace(is_flash=True, end=0x0801FFFF)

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
        }))


for package in ("pyocd.core", "pyocd.flash"):
    sys.modules[package] = ModuleType(package)
for name, cls in (("core.helpers", ConnectHelper), ("core.session", Session), ("flash.loader", MemoryLoader)):
    module = ModuleType(f"pyocd.{name}")
    setattr(module, cls.__name__, cls)
    sys.modules[module.__name__] = module
