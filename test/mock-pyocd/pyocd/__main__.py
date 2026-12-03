import json
import sys

from . import ConnectHelper

assert sys.argv[1:] == ["json", "--probes", "--no-config"]
print(json.dumps({
    "status": 0,
    "boards": [{
        "unique_id": probe.unique_id, "vendor_name": "Test", "product_name": "CMSIS-DAP", "target": "stm32f103c8",
    } for probe in ConnectHelper.get_all_connected_probes(blocking=False)],
}))
