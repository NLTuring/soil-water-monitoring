"""Reconcile an R8 MQTT capture with a CH340 log, offline (Python 3.11)."""
import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import re
import sys

DEFAULT_SUFFIX = 'n9ood8'
UINT32_MAX = 2**32 - 1
MEASUREMENTS = ('temperature_c', 'moisture_pct', 'ec_us_cm', 'ph')
BOOT = re.compile(r'\[CLOUD\] R8 report device=([^\s]+) boot_id=([0-9a-f]{8})\b')
NEW = re.compile(r'\[CLOUD\]\[NEW\] seq=(\d+) payload=(.*)$')
TERMINAL = re.compile(r'\[CLOUD\]\[(OK|DROP|FAIL)\] seq=(\d+)\b(.*)$')
PROBE = re.compile(r'\[RS485\] OK n=(\d+) valid=1 water=(\d+\.\d+)% temp=(-?\d+\.\d+)C EC=(\d+)uS/cm pH=(\d+\.\d+)\b')


def uint(value, minimum=0, maximum=UINT32_MAX):
    return type(value) is int and minimum <= value <= maximum


def parse_json(text):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError('duplicate JSON key')
        return obj

    def invalid(value):
        raise ValueError('non-finite number: ' + value)

    return json.loads(text, parse_float=Decimal, parse_constant=invalid, object_pairs_hook=unique)


def telemetry(obj, device):
    """Return (boot, seq) only for the actual R8 report contract."""
    if not isinstance(obj, dict) or obj.get('device_id') != device:
        raise ValueError('unexpected device or payload')
    boot, seq = obj.get('boot_id'), obj.get('seq')
    if not (isinstance(boot, str) and re.fullmatch('[0-9a-f]{8}', boot) and uint(seq, 1)
            and uint(obj.get('v'), 1, 1) and uint(obj.get('uptime_ms')) and type(obj.get('valid')) is bool):
        raise ValueError('invalid report identity, version or state')
    if obj['valid']:
        if not uint(obj.get('sample'), 1) or not uint(obj.get('sample_age_ms'), 0, 4999):
            raise ValueError('invalid sample or age')
        if not all(type(obj.get(k)) in (int, Decimal) for k in MEASUREMENTS):
            raise ValueError('missing sensor measurement')
    elif not isinstance(obj.get('error'), str) or not obj['error'] or any(obj.get(k) is not None for k in MEASUREMENTS):
        raise ValueError('invalid failure report')
    return boot, seq


@dataclass
class Seen:
    text: str
    valid: bool
    sample: int
    count: int = 1
    conflict: bool = False
    probe_matches: bool = False


@dataclass
class BootLog:
    remote: dict = field(default_factory=dict)
    local: dict = field(default_factory=dict)
    acks: set = field(default_factory=set)
    drops: set = field(default_factory=set)
    fails: Counter = field(default_factory=Counter)
    last_seq: int = 0
    reordered: int = 0
    boots: int = 0


def insert(table, seq, text, obj, probe_matches=False):
    if seq in table:
        item = table[seq]
        item.count += 1
        item.conflict |= item.text != text
    else:
        table[seq] = Seen(text, obj['valid'], obj.get('sample') or 0, probe_matches=probe_matches)


def read_remote(path, topic, device, groups, totals):
    with path.open(encoding='utf-8-sig') as handle:
        for number, line in enumerate(handle, 1):
            try:
                row = parse_json(line)
                if not isinstance(row, dict) or not isinstance(row.get('payload'), str):
                    raise ValueError('invalid capture record')
                if row.get('topic') != topic:
                    totals['wrong_topic'] += 1
                    continue
                if type(row.get('retain')) is not bool or type(row.get('dup')) is not bool or not uint(row.get('qos'), 0, 1):
                    raise ValueError('invalid capture flags')
                if row['retain']:
                    totals['retained'] += 1
                    continue
                if row['qos'] != 1:
                    totals['other_qos'] += 1
                    continue
                if row['dup']:
                    totals['wire_dup_flag'] += 1
                text = row['payload']
                if re.fullmatch(r'hello_seq_\d+', text):
                    totals['hello'] += 1
                    continue
                if text.startswith('pong_'):
                    totals['pong'] += 1
                    continue
                obj = parse_json(text)
                if isinstance(obj, dict) and obj.get('device_id') != device:
                    totals['other_device'] += 1
                    continue
                if isinstance(obj, dict) and obj.get('type') == 'pong':
                    totals['pong'] += 1
                    continue
                # G2 location events share the uplink, not the soil sequence space.
                if isinstance(obj, dict) and obj.get('type') == 'location':
                    totals['location_events'] += 1
                    continue
                if isinstance(obj, dict) and obj.get('type') == 'location_sample':
                    totals['location_samples'] += 1
                    continue
                boot, seq = telemetry(obj, device)
                group = groups[boot]
                if seq not in group.remote:
                    group.reordered += int(seq < group.last_seq)
                    group.last_seq = max(seq, group.last_seq)
                insert(group.remote, seq, text, obj)
            except (ValueError, RecursionError, InvalidOperation):
                totals['bad_remote_lines'] += 1
                if totals['bad_remote_lines'] <= 3:
                    print(f'Unexpected remote record on line {number}', file=sys.stderr)


def read_local(path, encoding, device, groups, totals):
    current = last_probe = None
    with path.open(encoding=encoding) as handle:
        for raw in handle:
            # Serial assistants may prefix timestamps. Only the first firmware
            # tag is the source: quoted modem payloads in [NET] are not evidence.
            source = re.search(r'\[(?:BOOT|CLOUD|RS485|NET|HB|TEST|CLOCK|INA226|INA|CHAIN|AIR|SW2)\]', raw)
            if source is None or source[0] not in ('[BOOT]', '[CLOUD]', '[RS485]'):
                continue
            line = raw[source.start():]
            if line.startswith('[BOOT]'):
                current = last_probe = None
            marker = BOOT.match(line)
            if marker:
                current = marker[2] if marker[1] == device else None
                last_probe = None
                if current is not None:
                    groups[current].boots += 1
                continue
            if current is None:
                if '[CLOUD][NEW]' in line:
                    totals['local_without_boot'] += 1
                continue
            if line.startswith('[RS485] FAIL '):
                last_probe = None
            probe = PROBE.match(line)
            if probe:
                last_probe = (int(probe[1]), Decimal(probe[3]), Decimal(probe[2]), Decimal(probe[4]), Decimal(probe[5]))
                continue
            group = groups[current]
            new = NEW.search(line.rstrip('\r\n'))
            if new:
                text = new[2]
                if re.fullmatch(r'hello_seq_\d+', text):
                    totals['local_hello'] += 1
                    continue
                try:
                    obj = parse_json(text)
                    boot, seq = telemetry(obj, device)
                    if boot != current or seq != int(new[1]):
                        raise ValueError('boot or seq mismatch')
                    sample = (obj.get('sample'), *(obj.get(k) for k in MEASUREMENTS))
                    insert(group.local, seq, text, obj, obj['valid'] and sample == last_probe)
                except (ValueError, RecursionError, InvalidOperation):
                    totals['bad_local_lines'] += 1
                continue
            match = TERMINAL.search(line)
            if match:
                seq = int(match[2])
                if match[1] == 'OK' and re.search(r'\bPUBACK\b', match[3]):
                    group.acks.add(seq)
                elif match[1] == 'DROP':
                    group.drops.add(seq)
                elif match[1] == 'FAIL':
                    group.fails[seq] += 1


def first_examples(values):
    return sorted(values)[:12]


def summary(boot, group):
    remote, local = group.remote, group.local
    remote_keys, local_keys = set(remote), set(local)
    missing, extra = local_keys - remote_keys, remote_keys - local_keys
    gaps = sum(b - a - 1 for a, b in zip(sorted(remote), sorted(remote)[1:]))
    conflict = {s for s, v in remote.items() if v.conflict} | {s for s, v in local.items() if v.conflict}
    mismatch = {s for s in remote_keys & local_keys if remote[s].text != local[s].text}
    no_probe = {s for s, item in local.items() if item.valid and not item.probe_matches}
    eligible = (remote_keys & local_keys & group.acks) - conflict - mismatch - no_probe - group.drops
    best = (0, None, None)
    previous = last_sample = start = None
    paired = 0
    for seq in sorted(eligible):
        if not remote[seq].valid or group.boots != 1:
            continue
        paired += 1
        sample = remote[seq].sample
        if previous is None or seq != previous + 1 or sample <= last_sample:
            start = seq
        length = seq - start + 1
        if length > best[0]:
            best = length, start, seq
        previous, last_sample = seq, sample
    return {'boot_id': boot, 'boot_markers': group.boots, 'remote_unique': len(remote),
            'local_new': len(local), 'invalid_unique': sum(not v.valid for v in remote.values()),
            'duplicate_deliveries': sum(v.count - 1 for v in remote.values()), 'out_of_order': group.reordered,
            'remote_internal_gaps': gaps, 'failed_attempts': sum(group.fails[s] for s in local_keys),
            'local_drops': len(group.drops & local_keys), 'received_despite_drop': len(group.drops & remote_keys),
            'local_only': len(missing), 'local_only_examples': first_examples(missing),
            'remote_only': len(extra), 'remote_only_examples': first_examples(extra),
            'conflicting_ids': len(conflict), 'conflict_examples': first_examples(conflict),
            'payload_mismatches': len(mismatch), 'mismatch_examples': first_examples(mismatch),
            'probe_not_matched': len(no_probe), 'probe_examples': first_examples(no_probe),
            'matched_valid': paired, 'longest_run': best[0], 'first_seq': best[1], 'last_seq': best[2]}


def check(remote, local=None, suffix=DEFAULT_SUFFIX, minimum=100, encoding='utf-8-sig'):
    if local is not None and remote.samefile(local):
        raise ValueError('remote capture and local serial log must be separate files')
    device = 'ws_dev_' + suffix
    totals = Counter()
    groups = defaultdict(BootLog)
    read_remote(remote, f'ws/test/{suffix}/up', device, groups, totals)
    if local is not None:
        read_local(local, encoding, device, groups, totals)
    boots = [summary(boot, group) for boot, group in sorted(groups.items())]
    enough = any(b['longest_run'] >= minimum for b in boots)
    # A passing window describes only these two logs. It cannot authenticate
    # their producer or turn a simulation into a physical measurement.
    status = ('RECEIVER_ONLY' if local is None else 'MATCHED_WINDOW' if enough else 'NO_MATCHED_WINDOW')
    return {'status': status, 'device': device, 'required_consecutive': minimum,
            'boots': boots, 'capture_notes': dict(totals)}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--remote', required=True, type=Path, help='capture.py JSONL')
    ap.add_argument('--local', type=Path, help='CH340 log starting at MCU power-up')
    ap.add_argument('--local-encoding', default='utf-8-sig', help='e.g. utf-8-sig, gb18030 or utf-16')
    ap.add_argument('--suffix', default=DEFAULT_SUFFIX)
    ap.add_argument('--min-valid', type=int, default=100)
    args = ap.parse_args(argv)
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', args.suffix) or args.min_valid < 1:
        ap.error('invalid --suffix or --min-valid')
    try:
        result = check(args.remote, args.local, args.suffix, args.min_valid, args.local_encoding)
    except (OSError, ValueError, LookupError) as err:
        print(f'Cannot read evidence: {err}', file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if result['status'] == 'MATCHED_WINDOW' else 3


if __name__ == '__main__':
    sys.exit(main())
