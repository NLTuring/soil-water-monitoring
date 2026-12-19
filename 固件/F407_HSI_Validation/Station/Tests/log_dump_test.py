"""Offline test. Only synthetic records in an isolated temporary directory."""
import contextlib
import csv
import io
from pathlib import Path
import struct
import tempfile
import unittest
import zlib

import log_dump


def row(part, index, seq, ms, error=0, utc=0, boot=12):
    data = struct.pack("<4sIIIIIIhHHHH470x", b"WSL1", part, index, boot, seq, utc, ms,
                       -25, 235, 1450, 76, error)
    return data + struct.pack("<I", zlib.crc32(data))


def run_cli(source, *args):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = log_dump.main([str(source), *args])
    return rc, list(csv.DictReader(io.StringIO(out.getvalue()))), err.getvalue()


class DumpTest(unittest.TestCase):
    def test_firmware_vector(self):
        # The first record from log_host.c, including its independently checked CRC.
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "SL000001.BIN"
            data = struct.pack("<4sIIIIIIhHHHH470x", b"WSL1", 1, 0, 0x89abcdef, 1, 0,
                               4270000000, -320, 490, 65535, 72, 0)
            file.write_bytes(data + bytes.fromhex("e1 66 cb 68"))
            rc, rows, _ = run_cli(file)
            self.assertEqual(rc, 0)
            self.assertEqual([rows[0][key] for key in ("temp_C", "water_percent", "ec", "pH")],
                             ["-32.0", "49.0", "65535", "7.2"])

    def test_export_and_check(self):
        with tempfile.TemporaryDirectory() as directory:
            first = Path(directory) / "SL000001.BIN"
            second = Path(directory) / "SL000002.BIN"
            first.write_bytes(row(1, 0, 7, 0xfffffff0))
            second.write_bytes(row(2, 0, 8, 29984, utc=3600) + row(2, 1, 1, 10, 3, boot=13))
            rc, rows, summary = run_cli(directory)
            self.assertEqual(rc, 0)
            self.assertEqual(rows[0]["temp_C"], "-2.5")
            self.assertEqual(rows[0]["beijing_time"], "")
            self.assertEqual(rows[1]["beijing_time"], "1970-01-01 09:00:00")
            self.assertEqual(rows[1]["delta_ms"], "30000")
            self.assertEqual(rows[2]["delta_ms"], "")
            self.assertEqual(rows[2]["error"], "3")
            self.assertTrue(all(rows[2][key] == "" for key in ("temp_C", "water_percent", "ec", "pH")))
            self.assertIn("probe_errors=1", summary)
            self.assertEqual(run_cli(directory, "--check")[:2], (1, []))
            self.assertEqual(run_cli(first, "--check")[:2], (0, []))

    def test_damage_and_gap(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "SL000001.BIN"
            case = row(1, 0, 1, 100) + bytes(512) + row(1, 2, 3, 60100) + row(2, 3, 4, 90100) + b"x"
            file.write_bytes(case)
            rc, rows, summary = run_cli(file)
            self.assertEqual((rc, len(rows)), (1, 2))
            self.assertIn("corrupt=3 seq_anomalies=1 interval_anomalies=1", summary)
            self.assertIn("interval_anomalies=0", run_cli(file, "--interval", "60")[2])
            self.assertEqual(case, file.read_bytes())


if __name__ == "__main__":
    unittest.main()
