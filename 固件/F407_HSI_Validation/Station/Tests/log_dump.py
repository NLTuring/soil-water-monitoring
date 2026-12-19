"""Read a local copy of WSLOG or one SLnnnnnn.BIN. No writes to the source.

python log_dump.py WSLOG --check
python log_dump.py WSLOG > records.csv

CSV goes to stdout and diagnostics to stderr. Exit 1 for damaged/missing
records, interval anomalies or no records. --check also flags probe faults.
Unset wall time is allowed. Uptime and sequence checks restart at each boot.
"""
import argparse
import csv
import datetime as dt
from pathlib import Path
import re
import struct
import sys
import zlib


NAME = re.compile(r"SL([0-9]{6})\.BIN", re.I)
HEAD = struct.Struct("<4s6Ih4H")
BEIJING = dt.timezone(dt.timedelta(hours=8))
HEADER = ("file", "slot", "boot", "seq", "utc", "beijing_time", "uptime_ms",
          "delta_ms", "error", "temp_C", "water_percent", "ec", "pH")


def scan(files, writer, interval_ms):
    valid = faults = corrupt = gaps = timing = unset = 0
    last_boot = last_seq = last_ms = None
    if writer:
        writer.writerow(HEADER)
    for path in files:
        part = int(NAME.fullmatch(path.name).group(1))
        with path.open("rb") as src:
            for slot, data in enumerate(iter(lambda: src.read(512), b"")):
                pos = f"{path.name}[{slot}]"
                if slot >= 2880:
                    print(pos, "overlong segment", file=sys.stderr)
                    corrupt += 1
                    break
                if len(data) != 512 or zlib.crc32(data[:508]) != int.from_bytes(data[508:], "little"):
                    print(pos, "incomplete or bad CRC", file=sys.stderr)
                    corrupt += 1
                    continue
                magic, segment, index, boot, seq, utc, ms, temp, water, ec, ph, error = HEAD.unpack_from(data)
                if (magic, segment, index) != (b"WSL1", part, slot):
                    print(pos, "bad header, segment or slot", file=sys.stderr)
                    corrupt += 1
                    continue
                valid += 1
                delta = ""
                if boot == last_boot:
                    delta = (ms - last_ms) & 0xffffffff
                    if seq != (last_seq + 1) & 0xffffffff:
                        print(pos, f"sequence {last_seq} -> {seq}", file=sys.stderr)
                        gaps += 1
                    if interval_ms and abs(delta - interval_ms) > 1500:
                        print(pos, f"interval {delta} ms", file=sys.stderr)
                        timing += 1
                last_boot, last_seq, last_ms = boot, seq, ms
                faults += bool(error)
                unset += not utc
                if writer:
                    local = dt.datetime.fromtimestamp(utc, BEIJING).strftime("%Y-%m-%d %H:%M:%S") if utc else ""
                    values = ("",) * 4 if error else (temp / 10, water / 10, ec, ph / 10)
                    writer.writerow((path.name, slot, boot, seq, utc or "", local, ms, delta, error, *values))
    print(f"files={len(files)} records={valid} probe_errors={faults} utc_unset={unset} "
          f"corrupt={corrupt} seq_anomalies={gaps} interval_anomalies={timing}", file=sys.stderr)
    return int(bool(not valid or corrupt or gaps or timing or (not writer and faults)))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", type=Path)
    parser.add_argument("--check", action="store_true", help="check only, no CSV")
    parser.add_argument("--interval", type=int, default=30,
                        help="expected interval in seconds, tolerance 1500 ms, 0 disables (default 30)")
    args = parser.parse_args(argv)
    if args.interval < 0:
        parser.error("interval must be nonnegative")
    try:
        candidates = args.source.iterdir() if args.source.is_dir() else [args.source]
        files = sorted(p for p in candidates if NAME.fullmatch(p.name) and
                       p.name[2:8] != "000000" and p.is_file())
        if not files:
            parser.error("no SLnnnnnn.BIN files found")
        return scan(files, None if args.check else csv.writer(sys.stdout, lineterminator="\n"),
                    args.interval * 1000)
    except OSError as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    sys.exit(main())
