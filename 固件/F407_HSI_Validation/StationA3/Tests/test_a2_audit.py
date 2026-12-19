"""仅合成数据。python -I -B -X utf8 test_a2_audit.py -v"""
import contextlib
import io
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import zlib

# 在 -I 下也只导入本文件旁的工具，不把待查副本加入搜索路径。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import a2_audit


BOOT = 0xab120007
T0 = 1797206403
ALL = 0xffffffffff
PARTIAL = 0x7fffffff7f


def finish(block):
    return bytes(block[:508]) + struct.pack('<I', zlib.crc32(block[:508]))


def change(block, offset, fmt, value):
    data = bytearray(block)
    struct.pack_into('<' + fmt, data, offset, value)
    return finish(data)


def damage(block):
    return block[:36] + bytes([block[36] ^ 1]) + block[37:]


def sample(seq=1, *, part=1, slot=None, boot=BOOT, ms=None, utc=None,
           temp=-123, water=371, ec=1001, ph=71, error=0):
    # 按 station_log.c 的各个字节偏移独立生成，不调用被测程序编码。
    data = bytearray(512)
    data[:4] = b'WSL1'
    struct.pack_into('<II', data, 4, part, seq-1 if slot is None else slot)
    struct.pack_into('<II', data, 12, boot, seq)
    struct.pack_into('<I', data, 20, T0 + (seq-1)*30 if utc is None else utc)
    struct.pack_into('<I', data, 24, 3992 + (seq-1)*30000 if ms is None else ms)
    struct.pack_into('<hHHHH', data, 28, temp, water, ec, ph, error)
    return finish(data)


def event(addr=1024, prev=0, rows=(), *, index=0, prior=0, mask=0, device=b'fixture'):
    data = bytearray(512)
    data[:4] = b'W2Q1'
    data[4:4+len(device)] = device
    struct.pack_into('<II', data, 68, addr, prev)
    struct.pack_into('<II', data, 76, index, prior)
    if rows:
        data[84:92] = rows[0][12:20]
    struct.pack_into('<II', data, 92, mask & 0xffffffff, mask >> 32)
    data[100] = len(rows)
    for i, row in enumerate(rows):
        pos = 108 + i*10
        water, _, ph, error = struct.unpack_from('<4H', row, 30)
        invalid = error != 0 or water > 1000 or ph > 140
        data[pos:pos+4] = row[4:8]
        slot = int.from_bytes(row[8:12], 'little')
        struct.pack_into('<H', data, pos+4, slot + (32768 if invalid else 0))
        data[pos+6:pos+10] = row[508:]
        if (mask & (1 << i)) and not invalid:
            data[101] += 1
    return finish(data)


def pairs(*events):
    return b''.join(e*2 for e in events)


def batch(rows, mask=None):
    out = pairs(event(), event(1025, 1024, rows))
    if mask is not None:
        out += pairs(event(1026, 1025, rows, prior=1025, mask=mask))
    return out


class AuditTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def run_case(self, logs, acks, *args, extra=None, code=1):
        # 每例全新目录，None 表示目录缺失，空列表为空目录。
        root = Path(tempfile.mkdtemp(dir=self.root))
        for folder, prefix, files in [('W2LOG', 'SL', logs), ('W2ACK', 'AQ', acks)]:
            if files is None:
                continue
            base = root / folder
            base.mkdir()
            for part, data in enumerate(files, 1):
                if data is not None:
                    with (base / f'{prefix}{part:06d}.BIN').open('xb') as stream:
                        stream.write(data)
        if extra:
            with (root / extra).open('xb') as stream:
                stream.write(b'unrelated')

        def snapshot():
            return {p: (p.stat().st_mtime_ns, p.read_bytes() if p.is_file() else None)
                    for p in root.rglob('*')}

        before = snapshot()
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = a2_audit.main([str(root), *args])
        self.assertEqual(snapshot(), before)
        text = out.getvalue() + err.getvalue()
        self.assertEqual(rc, code, text[:800])
        self.assertNotIn('fixture', text)
        self.assertNotIn(str(root), text)
        self.assertIn('本地确认不等于云端实证', text)
        if code:
            self.assertNotIn('所见记录本地位齐', text)
        return text

    def test_reference_vector_and_real_zeros(self):
        # 原 Station/Tests/log_host.c 的已知向量。
        a = sample(boot=0x89abcdef, utc=0, ms=4270000000, temp=-320, water=490, ec=65535, ph=72)
        self.assertEqual(a[508:], bytes.fromhex('e1 66 cb 68'))
        b = sample(2, boot=0x89abcdef, ms=4270030000, temp=0, water=0, ec=0, ph=0)
        text = self.run_case([a+b], [batch([a, b], 3)], code=0)
        self.assertIn('89ABCDEF/1', text)
        self.assertIn('utc=0 北京=未校时', text)
        self.assertNotIn('1970-', text)
        self.assertIn('temp_x10=-320 water_x10=490 ec=65535 ph_x10=72', text)
        self.assertIn('error=0:OK temp_x10=0 water_x10=0 ec=0 ph_x10=0', text)
        self.assertIn('stored=2/2 valid=2 need=2 mask=0000000003', text)

    def test_first_run_serial_shape_and_unsealed(self):
        # 模拟首测形状；前一轮前四条是构造值，绝非实卡导出。
        old = [sample(n, boot=0x4bc7eaed, utc=0, temp=171, water=0, ec=0, ph=90)
               for n in range(1, 6)]
        new = [sample(n, part=2, boot=0x6d2fa508, water=0, ec=0, ph=90, temp=t,
                      utc=0 if n < 7 else 1797260230+(n-7)*30)
               for n, t in enumerate((171,171,170,172,172,171,171,172,172), 1)]
        log = [b''.join(old), b''.join(new)]
        acks = [pairs(event()), pairs(event(2048, 1024, old), event(2049, 2048, new[:4], index=1))]
        text = self.run_case(log, acks, '--first-run', code=3)
        self.assertIn('首测串口 PREV + 9', text)
        self.assertIn('boot=6D2FA508 records=9 last_seq=9 utc_unset=6', text)
        self.assertIn('frozen=9 unsealed=5 pending=2', text)
        self.assertIn('batch=6d2fa50800000001', text)
        self.assertIn('6D2FA508/7 ms=183992 delta_ms=30000 utc=1797260230 北京=2026-12-14 22:57:10', text)
        self.assertIn('北京=2026-12-14 22:58:10', text)
        # 完全丢掉原 W2ACK 后重新封成一批，所有内部 CRC、位图仍能吻合。
        rebuilt = [batch(old+new, (1 << 14) - 1)]
        self.assertIn('首测短批缺失或被重排', self.run_case(log, rebuilt, '--first-run'))
        self.assertIn('缺少首测', self.run_case([log[0], log[1][:-512]], acks, '--first-run'))
        new[-1] = change(new[-1], 28, 'h', 173)
        self.assertIn('与首测串口不符', self.run_case([log[0], b''.join(new)], acks, '--first-run'))

    def test_wrap_remount_and_multiple_boot_batch(self):
        a = sample(ms=0xfffffff0)
        b = sample(2, part=2, slot=0, ms=29984)
        c = sample(part=3, boot=2, utc=0)
        logs = [a, b, c]
        text = self.run_case(logs, [batch(logs, 7)], code=0)
        self.assertIn('boots=2', text)
        self.assertIn('跨启动=1', text)
        self.assertIn('AB120007/2 ms=29984 delta_ms=30000', text)
        self.assertIn('00000002/1 ms=3992 delta_ms=-', text)

    def test_pending_not_same_as_unsealed(self):
        a = sample()
        b = sample(2)
        for ack, expect in [(event()*2, 'frozen=0 unsealed=2 pending=0'),
                            (batch([a], 1), 'frozen=1 unsealed=1 pending=0'),
                            (batch([a, b]), 'frozen=2 unsealed=0 pending=1')]:
            self.assertIn(expect, self.run_case([a+b], [ack], code=3))

    def test_high_bits_and_threshold(self):
        rows = [sample(i) for i in range(1, 41)]
        logs = [b''.join(rows)]
        text = self.run_case(logs, [batch(rows, PARTIAL)], '--check', code=3)
        self.assertIn('stored=38/40 valid=38 need=38 mask=7fffffff7f 达标仍待补', text)
        self.assertIn('7(8)=AB120007/8 39(40)=AB120007/40', text)
        self.assertNotIn('temp_x10=', text)
        self.assertIn('最长连续有时标有效条数=40', text)
        ack = batch(rows, PARTIAL) + pairs(event(1027, 1026, rows, prior=1026, mask=ALL))
        text = self.run_case(logs, [ack], code=0)
        self.assertIn('pending=0 stored=40 valid=40 missing=0', text)

    def test_fault_range_and_quality(self):
        rows = [sample(i, water=1000, ph=140) for i in range(1, 38)]
        rows += [sample(38, error=2, temp=0, water=0, ec=0, ph=0),
                 sample(39, water=1001), sample(40, ph=141)]
        text = self.run_case([b''.join(rows)], [batch(rows, ALL)], code=3)
        self.assertIn('probe_errors=1 range_errors=2', text)
        self.assertIn('error=2:CRC', text)
        self.assertIn('error=0:RANGE', text)
        self.assertIn('stored=40/40 valid=37 need=38', text)
        self.assertIn('pending=0 stored=40 valid=37 missing=0 low_quality=1', text)
        text = self.run_case([b''.join(rows)], [batch(rows, 1 << 39)], code=3)
        self.assertIn('stored=1/40 valid=0', text)

    def test_time_bounds(self):
        for utc, expected in [(978278400, '2001-01-01 00:00:00'), (4102415999, '2099-12-31 23:59:59')]:
            row = sample(utc=utc)
            self.assertIn(expected, self.run_case([row], [batch([row], 1)], code=0))
        for utc in (978278399, 4102416000, 0xffffffff):
            row = sample(utc=utc)
            self.assertIn('越界', self.run_case([row], [batch([row], 1)]))

    def test_clock_freeze_jump_unset_and_interval(self):
        a = sample()
        for utc in (T0, T0-1, T0+35, 0):
            b = sample(2, utc=utc)
            self.assertIn('clock_anomalies=1', self.run_case([a+b], [batch([a, b], 3)]))
        b = sample(2, ms=35993, utc=T0+32)
        self.assertIn('interval_anomalies=1', self.run_case([a+b], [batch([a, b], 3)]))
        b = sample(2, ms=35492, utc=T0+31)
        self.run_case([a+b], [batch([a, b], 3)], code=0)

    def test_seq_identity(self):
        for rows in ([sample(2, slot=0)], [sample(), sample(3, slot=1)]):
            self.assertIn('seq_anomalies=1', self.run_case([b''.join(rows)], [batch(rows)]))
        for b in (sample(part=2), sample(part=2, temp=99)):
            self.assertIn('重复或冲突', self.run_case([sample(), b], [pairs(event())]))
        self.assertIn('非连续复现', self.run_case(
            [sample(), sample(part=2, boot=3), sample(2, part=3, slot=0)], [pairs(event())]))
        for a in (sample(boot=0), sample(0, slot=0, ms=0), sample(error=9)):
            self.run_case([a], [pairs(event())])

    def test_missing_empty_wrong_names_gaps(self):
        a, ack = sample(), batch([sample()], 1)
        for files in (None, [], [b''], [None, a], [a, None, a]):
            self.run_case(files, [ack])
        for files in (None, [], [b''], [None, ack], [ack, None, ack]):
            text = self.run_case([a], files)
            self.assertIn('冻结/确认未知', text)
            self.assertNotIn('pending=0', text)
        for name in ('W2ACK/AQ000000.BIN', 'W2LOG/SL001.BIN', 'W2ACK/AQ000003.BIN.bak'):
            self.run_case([a], [ack], extra=name)

    def test_bad_sample_or_overlong(self):
        a = sample()
        for bad in (a[:-1], a+b'x', damage(a), sample(part=2), sample(slot=1),
                    change(a, 0, '4s', b'WSL2'), change(a, 38, 'B', 1)):
            self.run_case([bad], [batch([a], 1)])
        rows = b''.join(sample(i) for i in range(1, 2882))
        self.assertIn('超过段上限', self.run_case([rows], [pairs(event())]))

    def test_torn_or_damaged_copy_never_clean(self):
        row = sample()
        prefix = batch([row])
        ack = event(1026, 1025, [row], prior=1025, mask=1)
        for pair in (damage(ack)+ack, ack+damage(ack), ack, ack+ack[:30]):
            text = self.run_case([row], [prefix+pair])
            self.assertIn('degraded=1', text)
            self.assertIn('仅供参考', text)
        for pair in (damage(ack)*2, ack[:1], ack*2+b'TORN', ack+change(ack, 101, 'B', 0)):
            text = self.run_case([row], [prefix+pair])
            self.assertIn('不可核验', text)
            self.assertNotIn('pending=0', text)

    def test_conflicting_but_individually_valid_twins(self):
        rows = [sample(), sample(2)]
        twin = event(1026, 1025, rows, prior=1025, mask=1)
        other = event(1026, 1025, rows, prior=1025, mask=2)
        text = self.run_case([b''.join(rows)], [batch(rows)+twin+other])
        self.assertIn('双副本 CRC 正确但内容冲突', text)

    def test_binding_address_chain_and_queue(self):
        a = sample()
        bind = event()
        seal = event(1025, 1024, [a])
        for bad in (event(device=b''), event(device=b'fixture!'), event(device=b'x'*24),
                    event(1024, 0, [a]), change(bind, 84, 'I', 1), change(bind, 101, 'B', 1)):
            self.run_case([a], [pairs(bad)])
        for bad in (event(1025, 1024), event(1025, 1024, [a], device=b'fixtureB'),
                    event(1025, 1024, [a], mask=1), event(1025, 1024, [a], index=1),
                    change(seal, 0, '4s', b'WHAT'), change(seal, 68, 'I', 1026),
                    change(seal, 72, 'I', 0), change(seal, 100, 'B', 41),
                    change(seal, 102, 'B', 1), change(seal, 118, 'B', 1)):
            self.run_case([a], [pairs(bind, bad)])

    def test_frozen_source_refs_and_changed_records(self):
        a, b = sample(), sample(2)
        logs = [a+b]
        for refs in ([a, a], [b, a], [b], [a, b, sample(3)]):
            self.run_case(logs, [batch(refs)])
        self.run_case(logs, [batch([a]) + pairs(event(1026, 1025, [a], index=1))])
        # 对已经出队的全确认批次仍要核读源 CRC。
        self.assertIn('源 CRC32 改变', self.run_case([a+sample(2, ec=1)], [batch([a, b], 3)]))
        self.run_case([a], [batch([a, b], 3)])
        seal = event(1025, 1024, [a, b])
        for offset, fmt, val in [(84,'I',3), (88,'I',2), (108,'I',3), (112,'H',0x8000),
                                 (118,'I',2), (122,'H',0), (124,'I',0)]:
            self.run_case(logs, [pairs(event(), change(seal, offset, fmt, val))])

    def test_ack_must_match_prior_frozen_snapshot_and_advance(self):
        rows = [sample(), sample(2)]
        prefix = batch(rows, 1)
        ack = event(1027, 1026, rows, prior=1026, mask=3)
        for bad in (event(1027, 1026, rows, prior=1026, mask=2),
                    event(1027, 1026, rows, prior=1026, mask=1),
                    event(1027, 1026, rows[:1], prior=1026, mask=1),
                    event(1027, 1026, rows[::-1], prior=1026, mask=3),
                    change(ack, 76, 'I', 1), change(ack, 80, 'I', 1025),
                    change(ack, 88, 'I', 2), change(ack, 92, 'I', 7),
                    change(ack, 96, 'I', 0x100), change(ack, 101, 'B', 1),
                    change(ack, 112, 'H', 0x8000), change(ack, 124, 'I', 1)):
            self.run_case([b''.join(rows)], [prefix + pairs(bad)])

    def test_pop_compacts_indices_not_batch_history(self):
        a, b, c = [sample(n) for n in range(1, 4)]
        start = batch([a]) + pairs(event(1026, 1025, [b, c], index=1),
                                   event(1027, 1026, [b, c], index=1, prior=1026, mask=2))
        finish_a = event(2048, 1027, [a], prior=1025, mask=1)
        finish_b = event(2049, 2048, [b, c], prior=1027, mask=3)
        text = self.run_case([a+b+c], [start, pairs(finish_a, finish_b)], code=0)
        self.assertIn('batches=2 frozen=3 unsealed=0 pending=0 stored=3 valid=3', text)
        self.assertIn('seal=1026 latest=2049', text)
        self.run_case([a+b+c], [start, pairs(finish_a, change(finish_b, 76, 'I', 1))])

    def test_rollover_and_capacity(self):
        rows = [sample(n) for n in range(1, 1026)]
        events = [event()] + [event(1025+i, 1024+i, [row], index=i) for i, row in enumerate(rows)]
        first = pairs(*events[:1024])
        logs = [b''.join(rows)]
        text = self.run_case(logs, [first, pairs(events[1024])], '--check', code=3)
        self.assertIn('unsealed=1 pending=1024', text)
        self.assertIn('超过段上限', self.run_case(logs, [first+pairs(events[1024])], '--check'))
        self.assertIn('容量', self.run_case(logs, [first, pairs(*events[1024:])], '--check'))


if __name__ == '__main__':
    unittest.main()
