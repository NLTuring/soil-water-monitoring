"""Emit the frozen, synthetic 41-frame selection trace as ASCII for host tests."""
import hashlib
import json
from pathlib import Path


TRACE = (Path(__file__).resolve().parents[5] / "验证记录" /
         "云端_R2_第五次联调_20261216" / "gnss-selection-vectors.json")
# SHA256SUMS.txt in the same immutable cloud handoff, line 150.
DIGEST = "b02f7a9399d4af95b1a50e6907ba9ec56c7c6b2e050e3a7bc40a6961c9626750"


def main():
    data = TRACE.read_bytes()
    if hashlib.sha256(data).hexdigest() != DIGEST:
        raise SystemExit("Unexpected selection trace SHA-256")
    trace = json.loads(data)
    if (trace["synthetic"] is not True or trace["station"] != "ws_dev_demo"
            or len(trace["frames"]) != 41):
        raise SystemExit("Unexpected selection trace identity or size")
    # Keep both directions in source order. Frame 11 is for byte checks only.
    for frame in trace["frames"]:
        print(frame["salt"], frame["elapsed_ms"], frame["direction"], frame["seq"],
              int(frame["lost"]), frame["plain_hex"], frame["wire"])


if __name__ == "__main__":
    main()
