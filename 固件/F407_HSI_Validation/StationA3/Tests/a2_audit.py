"""只读核对电脑上的 A2 卡副本。Python 3.10+，仅标准库。

  python -I -B -X utf8 a2_audit.py D:\\A2-copy [--check] [--first-run]

目录下应同时有 W2LOG 和 W2ACK。不要传入实卡或把程序放进副本。
默认列出每条原值；--check 只看启动、批次及异常；--first-run 另比对
2026-12-14 首测串口的 PREV 及 9 条 SAMPLE（仅用于该原卡）。
返回 0：所见副本内一致、无探针故障且本地位齐（允许未校时）；
1：缺证、损坏、冲突或采集时序异常；2：参数错误；3：待封、待补或读数无效。
不连接服务器，不推断 RTC/SOFT、重启原因或断电时长，不回填未校时日期。
"""
import argparse
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from itertools import groupby
from pathlib import Path
import re
import stat
import struct
import sys
import zlib


# StationA2/Src/{station_log,a2_store}.c, Station/Src/station_time.c
SAMPLE = struct.Struct('<4s6Ih4H')
EVENT = struct.Struct('<4s64s6IQBB6x')
REF = struct.Struct('<IHI')
SECTOR, PAIRS, MAX_ROWS, CAP = 512, 1024, 2880, 1024
BEIJING = timezone(timedelta(hours=8))
MIN_UTC, END_UTC = 978278400, 4102416000  # 北京时间 2001 至 2099 年
PROBE = ('OK', 'TIMEOUT', 'CRC', 'LENGTH', 'HEADER', 'UART', 'FRAME_GAP',
         'TX_TIMEOUT', 'EXCEPTION')


class Invalid(ValueError):
    """只带固定诊断或数值位置，不包含站点字段、原始字节或外部路径。"""


def require(ok, why):
    if not ok:
        raise Invalid(why)


def ordinary(path, kind):
    info = path.lstat()
    return (kind(info.st_mode) and
            not getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def parts(root, folder, prefix):
    directory = root / folder
    require(ordinary(directory, stat.S_ISDIR), f'{folder} 不是普通目录')
    pattern = re.compile(prefix + r'([0-9]{6})\.BIN', re.ASCII | re.I)
    found = {}
    for path in directory.iterdir():
        m = pattern.fullmatch(path.name)
        require(m and ordinary(path, stat.S_ISREG), f'{folder} 有非标准文件或链接，未读取')
        part = int(m[1])
        require(part and part not in found, f'{folder} 段号为零或重复: {part}')
        found[part] = path
    require(found, f'{folder} 缺少 {prefix}nnnnnn.BIN')
    # 固件可跳过缺段；完整副本审计不能把缺段当成连续历史。
    for expected, part in enumerate(sorted(found), 1):
        require(part == expected, f'{folder} 缺段 {prefix}{expected:06d}.BIN')
        yield part, found[part]


def blocks(path, size, limit):
    with path.open('rb') as stream:
        for slot, data in enumerate(iter(lambda: stream.read(size), b'')):
            require(slot < limit, '文件超过段上限')
            yield slot, data
        require(stream.tell(), '空文件')


def crc_ok(data):
    return (len(data) == SECTOR and
            zlib.crc32(data[:508]) == int.from_bytes(data[508:], 'little'))


@dataclass(slots=True)
class Row:
    part: int
    slot: int
    boot: int
    seq: int
    utc: int
    ms: int
    temp: int
    water: int
    ec: int
    ph: int
    error: int
    crc: int
    delta: int | None = None

    @property
    def key(self):
        return f'{self.boot:08X}/{self.seq}'

    @property
    def bad(self):
        # a2_store.c:262；时间有效性不参与四项质量判定。
        return bool(self.error or self.water > 1000 or self.ph > 140)

    @property
    def clock(self):
        if not self.utc:
            return '未校时'
        if not MIN_UTC <= self.utc < END_UTC:
            return '越界'
        return datetime.fromtimestamp(self.utc, BEIJING).strftime('%Y-%m-%d %H:%M:%S')

    def show(self, state):
        reason = PROBE[self.error] if self.error < len(PROBE) else 'UNKNOWN'
        if not self.error and self.bad:
            reason = 'RANGE'
        delta = '-' if self.delta is None else self.delta
        print(f'SL{self.part:06d}[{self.slot}] {self.key} ms={self.ms} delta_ms={delta} '
              f'utc={self.utc} 北京={self.clock} error={self.error}:{reason} '
              f'temp_x10={self.temp} water_x10={self.water} ec={self.ec} ph_x10={self.ph} {state}')


def read_log(files):
    rows = []
    keys = set()
    for part, path in files:
        for slot, data in blocks(path, SECTOR, MAX_ROWS):
            pos = f'SL{part:06d}[{slot}]'
            require(crc_ok(data), pos + ' 残尾或 CRC32 错')
            magic, segment, index, *values = SAMPLE.unpack_from(data)
            require((magic, segment, index) == (b'WSL1', part, slot), pos + ' WSL1 标识/段槽错')
            require(not any(data[SAMPLE.size:508]), pos + ' WSL1 保留区非零')
            row = Row(part, slot, *values, int.from_bytes(data[508:], 'little'))
            require(row.boot and row.seq, pos + ' boot/seq 为零')
            key = (row.boot, row.seq)
            require(key not in keys, pos + ' 重复或冲突 ' + row.key)
            keys.add(key)
            rows.append(row)
    return rows


def check_samples(rows, first_run):
    counts = Counter()
    boots = set()
    for boot, group in groupby(rows, key=lambda r: r.boot):
        prev = None
        if boot in boots:
            raise Invalid(f'启动号非连续复现 {boot:08X}')
        boots.add(boot)
        n = unset = bad = run = longest = 0
        for row in group:
            n += 1
            issues = []
            expected = prev.seq + 1 if prev else 1
            if row.seq != expected:
                counts['seq'] += 1
                issues.append(f'序号期望 {expected}')
            if prev:
                row.delta = (row.ms - prev.ms) & 0xffffffff
                if abs(row.delta - 30000) > 1500:  # 同 A1 Tests/log_dump.py
                    counts['interval'] += 1
                    issues.append(f'间隔 {row.delta} ms')
            if not row.utc:
                unset += 1
                if prev and prev.utc:
                    counts['clock'] += 1
                    issues.append('同轮时钟转未校时')
            elif not MIN_UTC <= row.utc < END_UTC:
                counts['clock'] += 1
                issues.append('UTC 超出固件日历范围')
            elif prev and prev.utc:
                seconds = row.utc - prev.utc
                if seconds <= 0 or abs(seconds * 1000 - row.delta) > 1500:
                    counts['clock'] += 1
                    issues.append(f'时钟停滞/跳变 {seconds} s，核对校时操作')
            if issues:
                print('异常', row.key, '；'.join(issues), file=sys.stderr)
                run = 0
            if row.bad:
                bad += 1
                counts['probe' if row.error else 'range'] += 1
            if row.error >= len(PROBE):
                raise Invalid(row.key + ' 未知探针错误码')
            timed = MIN_UTC <= row.utc < END_UTC
            run = run + 1 if timed and not row.bad else 0
            longest = max(longest, run)
            prev = row
        counts['unset'] += unset
        print(f'boot={boot:08X} records={n} last_seq={prev.seq} utc_unset={unset} '
              f'bad={bad} 最长连续有时标有效条数={longest}')
    print(f'boots={len(boots)} records={len(rows)} utc_unset={counts["unset"]} '
          f'probe_errors={counts["probe"]} range_errors={counts["range"]} '
          f'seq_anomalies={counts["seq"]} interval_anomalies={counts["interval"]} '
          f'clock_anomalies={counts["clock"]}')
    if first_run:
        # 只用归档串口已出现的值，不猜上一轮前四条，也不按时间补写 UTC。
        expected = {'4BC7EAED/5': (123992, 0, 171)}
        for i, temp in enumerate((171, 171, 170, 172, 172, 171, 171, 172, 172)):
            utc = 1797260230 + 30 * (i - 6) if i >= 6 else 0
            expected[f'6D2FA508/{i+1}'] = (3992 + 30000*i, utc, temp)
        for row in rows:
            if row.key in expected:
                require((row.ms, row.utc, row.temp) == expected.pop(row.key) and
                        (row.water, row.ec, row.ph, row.error) == (0, 0, 90, 0),
                        row.key + ' 与首测串口不符')
        if expected:
            raise Invalid('缺少首测串口样本 ' + ','.join(expected))
        print('首测串口 PREV + 9 条 SAMPLE 原值与时标一致')
    return counts


@dataclass(slots=True)
class Batch:
    start: int
    total: int
    seal: int
    latest: int
    mask: int = 0
    valid: int = 0


@dataclass
class Journal:
    rows: list[Row]
    device: bytes = field(default=b'', repr=False)
    last: int = 0
    frozen: int = 0
    degraded: int = 0
    events: int = 0
    batches: list[Batch] = field(default_factory=list)
    pending: list[Batch] = field(default_factory=list)

    def apply(self, data, addr):
        magic, device, here, prev, idx, prior, boot, seq, mask, n, valid = EVENT.unpack_from(data)
        require(magic == b'W2Q1' and here == addr, 'W2Q1 标识/本址错')
        require(prev == self.last, '前驱链断裂')
        require(n <= 40 and not mask >> n, '总数或位图越界')
        require(not any(data[102:108]) and not any(data[EVENT.size + REF.size*n:508]),
                'W2Q1 保留区或空槽非零')
        if not self.last:
            require(not (idx or prior or boot or seq or n or valid), '缺少或错误的首次绑定')
            # 64 字节零填充，另核 a2_wire.c 可用的站号，绝不输出其内容。
            require(re.fullmatch(rb'[a-zA-Z0-9_-]{1,23}\x00+', device), '绑定格式或 S1 站号不合法')
            self.device = device
        else:
            require(device == self.device, '站点绑定冲突')
            require(n, '重复绑定')
            if not prior:
                require(idx == len(self.pending) < CAP and not mask, '冻结索引、容量或初始位图错')
                batch = Batch(self.frozen, n, addr, addr)
            else:
                require(idx < len(self.pending) and self.pending[idx].latest == prior,
                        'ACK 队列索引或前次版本错')
                batch = self.pending[idx]
                require(n == batch.total, '冻结总数改变')
                require(mask != batch.mask and mask | batch.mask == mask, '位图回退或无新增位')

            # A2Store_Seal 按物理顺序只冻结尚未消费的前缀。每次 ACK 必须仍
            # 逐槽匹配原前缀；包括已移出队列的批，不能只查最新 pending。
            require(batch.start + n <= len(self.rows), '冻结引用缺少源记录')
            first = self.rows[batch.start]
            require((boot, seq) == (first.boot, first.seq), '冻结批号与首条不符')
            good = 0
            for i in range(n):
                row = self.rows[batch.start + i]
                part, flags, crc = REF.unpack_from(data, EVENT.size + REF.size*i)
                require((part, flags & 0x7fff) == (row.part, row.slot), f'slot={i} 源段槽遗漏/重复/重排')
                require(crc == row.crc, f'slot={i} 源 CRC32 改变')
                require(flags >> 15 == row.bad, f'slot={i} 无效标志不符')
                if (mask >> i) & 1 and not row.bad:
                    good += 1
            require(valid == good, 'valid 与位图、源记录不符')
            if not prior:
                self.pending.append(batch)
                self.batches.append(batch)
                self.frozen += n
            else:
                batch.latest, batch.mask, batch.valid = addr, mask, valid
                if mask == (1 << n) - 1:
                    self.pending.pop(idx)  # 后续事件的索引针对压缩后的队列
        self.last = addr
        self.events += 1

    def replay(self, files):
        for part, path in files:
            for slot, pair in blocks(path, 2*SECTOR, PAIRS):
                pos = f'AQ{part:06d}[{slot}]'
                a, b = pair[:SECTOR], pair[SECTOR:]
                left, right = crc_ok(a), crc_ok(b)
                require(left or right, pos + ' 双副本均不可用或残尾')
                if left and right:
                    require(a == b, pos + ' 双副本 CRC 正确但内容冲突')
                else:
                    self.degraded += 1
                    survivor = 1 if left else 2
                    print(f'异常 {pos} 单副本受损或截断，仅据第 {survivor} 份恢复，结果仅供参考',
                          file=sys.stderr)
                try:
                    self.apply(a if left else b, part * PAIRS + slot)
                except Invalid as exc:
                    raise Invalid(f'{pos} {exc}') from exc
        require(self.last, '缺少 W2Q1 绑定')

    def show(self, detail):
        stored = valid = low = 0
        if self.degraded:
            print('以下为单副本恢复估计，不是完整副本。')
        for batch in self.batches:
            n, mask = batch.total, batch.mask
            rows = self.rows[batch.start:batch.start+n]
            first = rows[0]
            name = f'{first.boot:08x}{first.seq:08x}'
            missing = [i for i in range(n) if not (mask >> i) & 1]
            saved, need = mask.bit_count(), (95*n + 99) // 100
            stored += saved
            valid += batch.valid
            enough = batch.valid >= need
            if missing:
                state = '达标仍待补' if enough else '待补'
            else:
                state = '本地位齐' if enough else '本地位齐但质量不足'
                low += not enough
            cross = first.boot != rows[-1].boot
            print(f'batch={name} seal={batch.seal} latest={batch.latest} '
                  f'{first.key}..{rows[-1].key} 跨启动={int(cross)} stored={saved}/{n} '
                  f'valid={batch.valid} need={need} mask={mask:010x} {state}')
            if missing:
                print('  漏项 slot(第几条)=boot/seq: ' + ' '.join(
                    f'{i}({i+1})={rows[i].key}' for i in missing))
            if detail:
                for i, row in enumerate(rows):
                    row.show(f'batch={name} slot={i} local_stored={(mask >> i) & 1}')
        if detail:
            for row in self.rows[self.frozen:]:
                row.show('未封')
        print(f'events={self.events} degraded={self.degraded} batches={len(self.batches)} '
              f'frozen={self.frozen} unsealed={len(self.rows)-self.frozen} '
              f'pending={len(self.pending)} stored={stored} valid={valid} '
              f'missing={self.frozen-stored} low_quality={low}')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('copy', type=Path, help='含 W2LOG 与 W2ACK 的本机副本目录')
    parser.add_argument('--check', action='store_true', help='省略逐条原值')
    parser.add_argument('--first-run', action='store_true', help='比对 2026-12-14 A2 首测串口')
    args = parser.parse_args(argv)
    print('仅核所给副本。stored/valid 为本地累计确认及其中有效条数，本地确认不等于云端实证。')
    print('pending 仅计已冻结待补批，Q0 不排除未封；无法排除未被引用的尾段整段丢失或 RAM 丢失。')
    if not args.check:
        print('boot/seq；ms 为开机毫秒，utc 为原秒，时间为北京 UTC+8；slot 从 0 起。')
        print('原值：温度、水分、pH 除以 10，EC 为 uS/cm。探针故障值为占位，RANGE 为越界，均非有效读数。')
    rows = []
    where = '副本目录'
    try:
        root = args.copy.absolute()
        require(root.parent != root and not root.drive.startswith('\\\\'), '请提供本地副本子目录')
        for directory in (*reversed(root.parents), root):
            require(ordinary(directory, stat.S_ISDIR), '副本路径包含链接或非目录')
        where = 'W2LOG'
        logs = list(parts(root, where, 'SL'))
        rows = read_log(logs)
        counts = check_samples(rows, args.first_run)
        where = 'W2ACK'
        acks = list(parts(root, where, 'AQ'))
        journal = Journal(rows)
        journal.replay(acks)
        if args.first_run:
            # 首测日志 PREV 后，U 在第 4 条和第 5 条之间把 Q1 变为 Q2。
            # 即使本地重建了自洽的 W2ACK，也不应接受重排后的首测短批。
            require(any(b.total == 4 and b.start > 0 and
                        rows[b.start-1].key == '4BC7EAED/5' and
                        rows[b.start].key == '6D2FA508/1' and
                        rows[b.start+3].key == '6D2FA508/4' for b in journal.batches),
                    '首测短批缺失或被重排，期望 PREV 后 6D2FA508/1-4 独立冻结')
            print('首测短批 6d2fa50800000001 仍为 4 条')
        print(f'W2LOG={len(logs)} W2ACK={len(acks)}')
        journal.show(not args.check)
    except (Invalid, OSError) as exc:
        if not args.check:
            for row in rows:
                row.show('冻结/确认未知')
        why = str(exc) if isinstance(exc, Invalid) else '目录或文件缺失/不可读'
        print(f'不可核验 {where}: {why}；pending、未封及确认数不可认定。', file=sys.stderr)
        return 1
    if journal.degraded or counts['seq'] or counts['interval'] or counts['clock']:
        print('副本受损或时序异常，需复核。', file=sys.stderr)
        return 1
    if journal.pending or journal.frozen != len(rows) or counts['probe'] or counts['range']:
        print('仍有待封、待补或读数无效，见上表。')
        return 3
    print('所见记录本地位齐、格式与采样间隔未见异常；不证明校时准确、完全断电或云端入库。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
