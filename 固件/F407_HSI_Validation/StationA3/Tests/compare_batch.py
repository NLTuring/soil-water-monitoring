"""只读：对照电脑上的 W2LOG/W2ACK 副本与浏览器保存的单批 /api/history JSON。"""
from pathlib import Path
import argparse
import json
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from a2_audit import Invalid, Journal, ordinary, parts, read_log, require


def fields(obj, expected, label):
    require(isinstance(obj, dict), label + ' 对象缺失')
    for key, value in expected.items():
        actual = obj.get(key)
        numeric = type(value) in (int, float) and type(actual) in (int, float)
        require(key in obj and (numeric or type(actual) is type(value)) and actual == value,
                f'{label} 字段不一致：{key}')


def compare(journal, page, window=False):
    device = journal.device.rstrip(b'\0').decode('ascii')
    fields(page, {'device': device, 'scope': 'batch', 'page': 1, 'pages': 1}, '网页')
    header = page.get('batch')
    require(isinstance(header, dict), '请保存单批 /api/history 响应，而非批次列表')
    for batch in journal.batches:
        first = journal.rows[batch.start]
        name = f'{first.boot:08x}{first.seq:08x}'
        if name == header.get('batch'):
            break
    else:
        raise Invalid('本地冻结日志中找不到网页批号')
    n = batch.total
    require(batch.mask == (1 << n) - 1, name + ' 本地累计确认尚未齐全')
    rows = journal.rows[batch.start:batch.start+n]
    faults = [{'slot': i, 'error': f'probe_{r.error}' if r.error else 'range'}
              for i, r in enumerate(rows) if r.bad]
    need = (95*n + 99)//100
    fields(header, {'total': n, 'saved': n, 'valid': batch.valid, 'threshold': need,
                    'conflict': False, 'bitmap': f'{batch.mask:010x}', 'missing': [],
                    'enough': batch.valid >= need, 'unset': sum(not r.utc for r in rows)}, name)
    require(isinstance(header.get('faults'), list) and len(header['faults']) == len(faults),
            name + ' 故障列表不一致')
    for f in faults:
        require(f in header['faults'], name + ' 故障槽或原因不一致')
    require(page.get('total') == n and isinstance(page.get('rows'), list) and len(page['rows']) == n,
            name + ' 不是完整单批，请使用 limit=40 并重新查询')
    for i, (row, web) in enumerate(zip(rows, page['rows'])):
        error = f'probe_{row.error}' if row.error else 'range' if row.bad else None
        fields(web, {'device_id': device, 'batch': name, 'slot': i, 'total': n,
                     'boot_id': f'{row.boot:08x}', 'seq': row.seq, 'uptime_ms': row.ms,
                     'sampled_at': row.utc or None, 'observed_at': row.utc*1000 or None,
                     'time_valid': int(bool(row.utc)), 'time_source': 'sampled' if row.utc else 'unset',
                     'valid': int(not row.bad), 'error': error,
                     'temperature_c': None if row.bad else row.temp/10,
                     'moisture_pct': None if row.bad else row.water/10,
                     'ec_us_cm': None if row.bad else row.ec,
                     'ph': None if row.bad else row.ph/10}, f'{row.key} slot={i}')
        if window:
            require(n == 40 and row.boot == first.boot and row.seq == first.seq + i and
                    row.utc != 0 and not row.bad, f'{row.key} 非同一启动的 40 条已校时有效记录')
            if i:
                prior = rows[i-1]
                delta = (row.ms-prior.ms) & 0xffffffff
                require(abs(delta-30000) <= 1500 and abs(row.utc-prior.utc-30) <= 1,
                        f'{row.key} 时间间隔异常：{delta} ms / {row.utc-prior.utc} s')
    return name, n, batch.valid, len(rows) - sum(not r.utc for r in rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('copy', type=Path)
    parser.add_argument('json', type=Path, nargs='+')
    parser.add_argument('--window', action='store_true', help='另要求单启动 40 条有时间、有效、约 30 秒等间隔的样本')
    args = parser.parse_args()
    try:
        root = args.copy.absolute()
        require(root.parent != root and not root.drive.startswith('\\'), '请输入电脑上的副本子目录')
        for folder in (*reversed(root.parents), root):
            require(ordinary(folder, stat.S_ISDIR), '路径含链接或非目录')
        journal = Journal(read_log(parts(root, 'W2LOG', 'SL')))
        journal.replay(parts(root, 'W2ACK', 'AQ'))
        require(not journal.degraded, '本地确认副本受损，先人工核查')
        seen = set()
        for path in args.json:
            require(ordinary(path, stat.S_ISREG) and path.stat().st_size <= 1024*1024, '不是单批 JSON 文件')
            page = json.loads(path.read_text(encoding='utf-8-sig'))
            name, n, good, timed = compare(journal, page, args.window)
            require(name not in seen, '重复提供相同批号')
            seen.add(name)
            print(f'MATCH {name} 已存={n} 有效={good} 已校时={timed} 未校时={n-timed}')
        print('仅已提供批次的 TF 副本和网页导出一致；不能证明其他批次、屏幕显示、RTC 精度或断电过程。')
        return 0
    except Invalid as exc:
        print('未通过：', exc, file=sys.stderr)
    except (OSError, ValueError, RecursionError):
        print('未通过：文件不可读或 JSON 无效。不要传网页 HTML、账号或口令。', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
