"""Run the R8 firmware host harness and replay its broker-side output over loopback MQTT."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import capture
import reconcile

HOST = HERE.parents[1] / 'Tests' / 'Cloud_R8_host'
CASES = ('hello_stage_b', 'json_ping', 'probe_json_100', 'recent_good_then_timeout',
         'recent_good_then_crc', 'puback_lost', 'modem_restart')
PING_CASES = ('hello_stage_b', 'json_ping')


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def write_json(path, obj):
    path.write_text(json.dumps(obj, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def build_host(out):
    with (out / 'build.log').open('wb') as log:
        build = subprocess.run([os.environ.get('COMSPEC', 'cmd.exe'), '/d', '/c', 'build_host.cmd'],
                               cwd=HOST, stdout=log, stderr=subprocess.STDOUT, timeout=90)
    require(build.returncode == 0, f'See {out / "build.log"} for the MSVC build result')
    return HOST / 'build' / 'cloud_host.exe'


def simulate(exe, case, folder, downlink=None):
    command = [str(exe), case, '--offline-trace']
    if downlink is not None:
        command.append(downlink)
    with (folder / 'host_stderr.log').open('wb') as log:
        result = subprocess.run(command, cwd=HOST, stdout=subprocess.PIPE, stderr=log, timeout=30)
    require(result.returncode == 0, f'See {folder / "host_stderr.log"} for the failed host scenario')
    trace = result.stdout.replace(b'\r\r\n', b'\n').replace(b'\r\n', b'\n')
    header, marker, uart = trace.partition(b'\n@R8_SIM_UART\n')
    require(marker and uart, 'Missing simulator UART trace')
    lines = header.decode('ascii').splitlines()
    require(len(lines) >= 3 and lines[0].startswith('PASS ' + case + ': '), 'Missing host scenario result')
    require(lines[1].startswith('@R8_SIM_TOPIC\t'), 'Missing simulator topic')
    topic = lines[1].split('\t', 1)[1]
    require(re.fullmatch(r'ws/test/[a-zA-Z0-9_-]{1,32}/up', topic), 'Unexpected uplink topic')
    messages = []
    for line in lines[2:]:
        tag, delim, text = line.partition('\t')
        require(tag == '@R8_SIM_UP' and delim and text, 'Invalid broker trace line')
        messages.append(text)
    (folder / 'SIM_uart.log').write_bytes(b'[R8_SIMULATION] Host HAL and simulated Modbus probe\n' + uart)
    counters = {key: int(value) for key, value in re.findall(r'\b([a-z_]+)=(\d+)(?:ms)?\b', lines[0])}
    return topic, messages, counters


def frames(conn):
    buf = bytearray()
    while True:
        frame = capture.pop_packet(buf)
        if frame is not None:
            yield frame
        else:
            chunk = conn.recv(4096)
            require(chunk, 'Receiver closed the local connection early')
            buf.extend(chunk)


def receive_ping(conn, incoming, topic, requested):
    down = topic.removesuffix('/up') + '/down'
    encoded_topic = capture.field(down)
    header, body = next(incoming)
    require(header == 0x32 and body.startswith(encoded_topic), 'Expected QoS 1, retain off on the down topic')
    pos = len(encoded_topic)
    packet_id = body[pos:pos + 2]
    require(len(packet_id) == 2 and packet_id != b'\x00\x00', 'Missing downlink packet identifier')
    wire_text = body[pos + 2:].decode('ascii')
    require(wire_text == requested, 'Downlink payload changed on the wire')
    conn.sendall(capture.packet(0x40, packet_id))
    return {'topic': down, 'payload': wire_text, 'broker_puback_id': int.from_bytes(packet_id, 'big')}


def replay(exe, case, folder):
    """Capture actual host-harness publications. Active cases start from the PC's wire ping."""
    dest = folder / 'SIM_received.jsonl'
    suffix = capture.defaults()['CLOUD_ID_SUFFIX']
    topic = f'ws/test/{suffix}/up'
    ping = f'ping_seq_{secrets.randbelow(10**9)}' if case in PING_CASES else None
    exchange = None
    trace = None if ping else simulate(exe, case, folder)
    seconds = 5 if ping else 2
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener, (folder / 'capture.log').open('wb') as log:
        listener.bind(('127.0.0.1', 0))
        listener.listen(1)
        listener.settimeout(8)
        command = [sys.executable, '-I', '-B', str(HERE / 'capture.py'), '--host', '127.0.0.1',
                   '--port', str(listener.getsockname()[1]), '--username', '', '--suffix', suffix,
                   '--output', str(dest), '--seconds', str(seconds)]
        if ping is not None:
            command.extend(['--ping', ping])
        env = os.environ.copy()
        env.pop('R8_MQTT_PASSWORD', None)
        proc = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, env=env)
        try:
            conn, _ = listener.accept()
            with conn:
                conn.settimeout(6)
                incoming = frames(conn)
                header, connect = next(incoming)
                require(header == 0x10 and connect.startswith(b'\x00\x04MQTT\x04\x02'), 'Expected clean MQTT 3.1.1 CONNECT')
                conn.sendall(b'\x20\x02\x00\x00')
                header, sub = next(incoming)
                require(header == 0x82 and sub[2:] == capture.field(topic) + b'\x01', 'Expected QoS 1 uplink subscription')
                conn.sendall(capture.packet(0x90, sub[:2] + b'\x01'))
                if ping is not None:
                    exchange = receive_ping(conn, incoming, topic, ping)
                    # Only the payload decoded from this PUBLISH enters the simulated Air downlink.
                    trace = simulate(exe, case, folder, exchange['payload'])
                host_topic, messages, host = trace
                require(host_topic == topic and 0 < len(messages) < 65536, 'Unexpected simulator topic or trace size')
                # A firmware retry is a new publish of the same application seq.
                # Preserve every delivery, including identical payloads.
                publications = [capture.packet(0x32, capture.field(topic) + capture.u16(i) + text.encode('ascii'))
                                for i, text in enumerate(messages, 1)]
                conn.sendall(b''.join(publications))
                for i in range(1, len(messages) + 1):
                    require(next(incoming) == (0x40, capture.u16(i)), f'Missing receiver PUBACK for frame {i}')
                require(next(incoming) == (0xe0, b''), 'Expected DISCONNECT at end of capture')
            require(proc.wait(timeout=5) == 0, f'Local capture failed. See {folder / "capture.log"}')
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    rows = [json.loads(line) for line in dest.read_text(encoding='utf-8').splitlines()]
    require([r['payload'] for r in rows] == messages, 'Captured MQTT payloads differ from broker-side trace')
    require(all(r['topic'] == topic and r['qos'] == 1 and r['retain'] is False for r in rows), 'Incorrect captured metadata')
    return dest, topic, messages, host, exchange


def check_roundtrip(case, folder, messages, host, device, boot_id, exchange):
    ping = exchange['payload']
    if case == 'hello_stage_b':
        receipt = 'pong_' + ping
        expected = [f'hello_seq_{n}' for n in range(1, host['reports'] + 1)]
        require([m for m in messages if m != receipt] == expected, 'Fixed messages missing or out of order')
        serial = (folder / 'SIM_uart.log').read_text(encoding='utf-8')
        created = re.findall(r'^\[CLOUD\]\[NEW\] seq=(\d+) payload=(hello_seq_\d+)$', serial, re.MULTILINE)
        require(created == [(str(n), m) for n, m in enumerate(expected, 1)], 'Fixed messages differ from serial log')
        require(messages.count(receipt) == 1, 'Expected exactly one matching text receipt')
    else:
        pongs = [obj for obj in map(json.loads, messages) if obj.get('type') == 'pong']
        require(len(pongs) == 1 and pongs[0].get('v') == 1 and pongs[0].get('re') == ping
                and pongs[0].get('device_id') == device and pongs[0].get('boot_id') == boot_id,
                'JSON receipt does not match the wire challenge and simulated device')
        receipt = pongs[0]
    require(host['pongs'] == 1, 'Missing firmware receipt acknowledgement')
    exchange['uplink_receipt'] = receipt


def run_case(exe, case, out):
    folder = out / case
    folder.mkdir()
    dest, topic, messages, host, exchange = replay(exe, case, folder)
    audit = reconcile.check(dest, folder / 'SIM_uart.log', suffix=topic.split('/')[2], minimum=100)
    require(len(audit['boots']) == 1, 'Expected one simulated MCU boot')
    boot = audit['boots'][0]
    notes = audit['capture_notes']
    require(boot['boot_markers'] == 1 and boot['local_new'] + notes.get('local_hello', 0) == host['reports'],
            'Incomplete serial evidence')
    require(notes.get('hello', 0) == host['hello'] and notes.get('pong', 0) == host['pongs'],
            'Unexpected hello or pong count')
    require(not any(boot[k] for k in ('remote_only', 'conflicting_ids', 'payload_mismatches', 'probe_not_matched')),
            'Serial probe, local publish or received payload mismatch')
    require(boot['duplicate_deliveries'] == host['broker_dups'] and boot['local_drops'] == host['dropped']
            and boot['invalid_unique'] == host['invalid'] and boot['local_only'] == host['lost']
            and boot['matched_valid'] == host['ok_valid'], 'Receiver and simulator counters differ')
    if exchange is not None:
        check_roundtrip(case, folder, messages, host, audit['device'], boot['boot_id'], exchange)
    if case == 'probe_json_100':
        require(boot['longest_run'] >= 100 and audit['status'] == 'MATCHED_WINDOW', 'Missing 100 consecutive valid pairs')
    elif case in ('recent_good_then_timeout', 'recent_good_then_crc'):
        reason = 'probe_timeout' if case.endswith('timeout') else 'probe_crc'
        reports = [json.loads(m) for m in messages]
        require(all(r.get('valid') for r in (reports[0], reports[2])) and reports[1].get('error') == reason
                and reports[1]['valid'] is False and all(reports[1][k] is None for k in reconcile.MEASUREMENTS),
                'Failure must invalidate one measurement and the next good sample must recover')
    elif case == 'puback_lost':
        require(host['retries'] == boot['duplicate_deliveries'] > 0 and not boot['local_only'], 'Missing QoS 1 redelivery evidence')
    elif case == 'modem_restart':
        require(host['sessions'] >= 2 and boot['local_only'] > 0 and boot['matched_valid'] > 0, 'Missing restart recovery evidence')
    result = dict(evidence='SIMULATION_ONLY', scenario=case, transport='127.0.0.1 MQTT replay',
                  received=len(messages), firmware_host=host, reconciliation=audit)
    if exchange is not None:
        result['ping_exchange'] = exchange
    write_json(folder / 'SIM_result.json', result)
    print(f"{case}: {len(messages)} received, {host['hello']} hello, {host['pongs']} pong, "
          f"{boot['matched_valid']} valid pairs, {boot['invalid_unique']} invalid, "
          f"{boot['duplicate_deliveries']} duplicates, {boot['local_only']} local only", flush=True)
    return result


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--case', choices=CASES, action='append', help='select scenario(s), default: run all seven')
    ap.add_argument('--output-root', type=Path, default=Path.cwd() / 'R8_离线联调', help='parent of a fresh, simulation-labelled run')
    args = ap.parse_args(argv)
    now = datetime.now(timezone.utc)
    out = args.output_root.resolve() / now.strftime('SIM_%Y%m%dT%H%M%S%fZ')
    cases = list(dict.fromkeys(args.case or CASES))
    try:
        out.mkdir(parents=True, exist_ok=False)
        print('Simulation artifacts:', out, flush=True)
        summary = dict(evidence='SIMULATION_ONLY', started_utc=now.isoformat(), status='RUNNING', scenarios=[])
        write_json(out / 'SIM_summary.json', summary)
        exe = build_host(out)
        for case in cases:
            summary['scenarios'].append(run_case(exe, case, out))
        summary['status'] = 'PASSED'
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as err:
        print('Offline run failed:', err, file=sys.stderr)
        if 'summary' in locals():
            summary.update(status='FAILED', error=str(err))
            write_json(out / 'SIM_summary.json', summary)
        return 1
    write_json(out / 'SIM_summary.json', summary)
    return 0


if __name__ == '__main__':
    sys.exit(main())
