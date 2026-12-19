"""Offline PC acceptance tests. All wire traffic goes to 127.0.0.1."""
import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import capture
import reconcile

UP = 'ws/test/n9ood8/up'
DOWN = 'ws/test/n9ood8/down'
DEVICE = 'ws_dev_n9ood8'
BOOT = '1357abcd'


def sample(seq, boot=BOOT, valid=True):
    record = dict(v=1, device_id=DEVICE, boot_id=boot, seq=seq, uptime_ms=seq * 10000,
                  reset='POR', valid=valid, sample=seq, sample_age_ms=100,
                  temperature_c=-0.5, moisture_pct=34.5, ec_us_cm=160, ph=6.8)
    if not valid:
        record.update(error='probe_crc', sample=None, sample_age_ms=None,
                      temperature_c=None, moisture_pct=None, ec_us_cm=None, ph=None)
    return json.dumps(record, separators=(',', ':'))


def row(text, **changes):
    record = dict(received_at='2026-11-24T08:30:00.000+00:00', topic=UP, payload=text,
                  qos=1, dup=False, retain=False)
    record.update(changes)
    return record


def boot_line(boot=BOOT):
    return f'[CLOUD] R8 report device={DEVICE} boot_id={boot} reset=POR mode=json period=10s'


def local_report(text):
    obj = json.loads(text)
    seq = obj['seq']
    probe = (f'[RS485] OK n={seq} valid=1 water=34.5% temp=-0.5C EC=160uS/cm pH=6.8'
             if obj['valid'] else '[RS485] FAIL CRC valid=0')
    return [probe, f'[CLOUD][NEW] seq={seq} payload={text}', f'[CLOUD][OK] seq={seq} try=1 ms=150 PUBACK ok={seq} dropped=0']


# Independent minimal broker framing. recv_exact leaves coalesced packets in the socket.
def exact(conn, length):
    data = bytearray()
    while len(data) < length:
        part = conn.recv(length - len(data))
        if not part:
            raise EOFError('client disconnected early')
        data.extend(part)
    return bytes(data)


def incoming(conn):
    header = exact(conn, 1)[0]
    remaining = 0
    for power in (1, 128, 16384, 2097152):
        byte = exact(conn, 1)[0]
        remaining += (byte & 127) * power
        if byte < 128:
            return header, exact(conn, remaining)
    raise AssertionError('invalid remaining length')


def wire_publish(text, mid, flags=0x32):
    topic = UP.encode()
    body = struct.pack('!H', len(topic)) + topic + struct.pack('!H', mid) + text.encode()
    n = len(body)
    assert n < 16384
    length = bytes([n]) if n < 128 else bytes([128 | n % 128, n // 128])
    return bytes([flags]) + length + body


class CaptureTests(unittest.TestCase):
    def exchange(self, mode, ping=False):
        with tempfile.TemporaryDirectory() as tmp, socket.socket() as listener:
            dest = Path(tmp) / 'wire.jsonl'
            listener.bind(('127.0.0.1', 0))
            listener.settimeout(5)
            listener.listen(1)
            errors = []

            def broker():
                try:
                    sock, _ = listener.accept()
                    with sock:
                        sock.settimeout(5)
                        header, connect = incoming(sock)
                        self.assertEqual(header, 0x10)
                        self.assertEqual(connect[:8], b'\x00\x04MQTT\x04\x02')
                        if mode == 'auth_refused':
                            sock.sendall(b'\x20\x02\x00\x05')
                            return
                        sock.sendall(b'\x20\x02\x00\x00')
                        header, sub = incoming(sock)
                        self.assertEqual((header, sub), (0x82, b'\x00\x01' + struct.pack('!H', len(UP)) + UP.encode() + b'\x01'))
                        if mode == 'sub_refused':
                            sock.sendall(b'\x90\x03\x00\x01\x80')
                            return
                        sock.sendall(b'\x90\x03\x00\x01\x01')
                        if ping:
                            header, body = incoming(sock)
                            self.assertEqual((header, body), (0x32, struct.pack('!H', len(DOWN)) + DOWN.encode() + b'\x00\x02ping_seq_1'))
                            sock.sendall(b'\x40\x02\x00\x02')
                        if mode != 'empty':
                            frame = wire_publish(sample(1), 0x105)
                            # Split inside the multi-byte remaining-length field.
                            sock.sendall(frame[:2])
                            time.sleep(0.02)
                            sock.sendall(frame[2:])
                            self.assertEqual(incoming(sock), (0x40, b'\x01\x05'))
                            self.assertEqual(json.loads(dest.read_text(encoding='utf-8'))['payload'], sample(1))
                        if mode == 'disconnect':
                            return
                        if mode == 'pong':
                            pong = json.dumps(dict(type='pong', device_id=DEVICE, boot_id=BOOT, re='ping_seq_1'))
                            sock.sendall(wire_publish(pong, 6))
                            self.assertEqual(incoming(sock), (0x40, b'\x00\x06'))
                        self.assertEqual(incoming(sock), (0xe0, b''))
                except Exception as error:
                    errors.append(error)

            worker = threading.Thread(target=broker, daemon=True)
            worker.start()
            args = [sys.executable, '-I', str(HERE / 'capture.py'), '--output', str(dest),
                    '--host', '127.0.0.1', '--port', str(listener.getsockname()[1]),
                    '--seconds', '0.6', '--suffix', 'n9ood8']
            if ping:
                args.extend(['--ping', 'ping_seq_1'])
            result = subprocess.run(args, capture_output=True, timeout=10)
            worker.join(5)
            self.assertFalse(worker.is_alive())
            if errors:
                raise errors[0]
            records = [json.loads(line) for line in dest.read_text(encoding='utf-8').splitlines()]
            return result, records

    def test_passive_capture_fragmented_and_flushed_before_ack(self):
        result, rows = self.exchange('passive')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([(r['topic'], r['qos'], r['retain'], r['dup']) for r in rows], [(UP, 1, False, False)])

    def test_ping_puback_and_board_pong(self):
        result, rows = self.exchange('pong', ping=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(rows), 2)
        self.assertIn(b'PONG received', result.stdout)

    def test_broker_ack_alone_is_insufficient(self):
        result, rows = self.exchange('ack_only', ping=True)
        self.assertEqual(result.returncode, 3)
        self.assertEqual(len(rows), 1)

    def test_session_rejections(self):
        for mode in ('auth_refused', 'sub_refused'):
            with self.subTest(mode=mode):
                result, rows = self.exchange(mode)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(rows, [])

    def test_empty_capture(self):
        self.assertEqual(self.exchange('empty')[0].returncode, 3)

    def test_disconnect_preserves_partial_file(self):
        result, rows = self.exchange('disconnect')
        self.assertEqual(result.returncode, 2)
        self.assertEqual(len(rows), 1)

    def test_output_exclusive(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'data'
            path.write_bytes(b'existing')
            result = subprocess.run([sys.executable, '-I', str(HERE / 'capture.py'), '--output', str(path),
                                     '--host', '127.0.0.1'], capture_output=True, timeout=3)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(path.read_bytes(), b'existing')


class ReconnectTests(unittest.TestCase):
    def test_reconnect_appends_to_same_file(self):
        with tempfile.TemporaryDirectory() as tmp, socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            listener.settimeout(5)
            listener.listen(3)
            errors, flags, clients = [], [], []

            def handshake(sock, present):
                header, connect = incoming(sock)
                self.assertEqual(header, 0x10)
                flags.append(connect[7])
                size = struct.unpack('!H', connect[10:12])[0]
                clients.append(connect[12:12 + size])
                sock.sendall(b'\x20\x02' + bytes((present, 0)))

            def broker():
                try:
                    for present, seq in ((0, 1), (1, 2)):
                        sock, _ = listener.accept()
                        with sock:
                            sock.settimeout(5)
                            handshake(sock, present)
                            self.assertEqual(incoming(sock)[0], 0x82)
                            sock.sendall(b'\x90\x03\x00\x01\x01')
                            sock.sendall(wire_publish(sample(seq), 7))
                            self.assertEqual(incoming(sock), (0x40, b'\x00\x07'))
                            if seq == 2:
                                self.assertEqual(incoming(sock), (0xe0, b''))
                    sock, _ = listener.accept()  # clean CONNECT that discards the session
                    with sock:
                        sock.settimeout(5)
                        handshake(sock, 0)
                        self.assertEqual(incoming(sock), (0xe0, b''))
                except Exception as error:
                    errors.append(error)

            worker = threading.Thread(target=broker, daemon=True)
            worker.start()
            dest = Path(tmp) / 'wire.jsonl'
            lines = []
            with dest.open('x', encoding='utf-8', newline='\n') as file:
                count, _, _ = capture.resilient(file, '127.0.0.1', listener.getsockname()[1],
                                                'ws/test/n9ood8', 'ws_pc_test', '', '', 0.6,
                                                announce=lines.append, sleep=lambda s: None)
            worker.join(5)
            self.assertFalse(worker.is_alive())
            if errors:
                raise errors[0]
            self.assertEqual(count, 2)
            payloads = [json.loads(r)['payload'] for r in dest.read_text(encoding='utf-8').splitlines()]
            self.assertEqual(payloads, [sample(1), sample(2)])
            self.assertEqual(flags, [0, 0, 2])
            self.assertEqual(len(set(clients)), 1)
            self.assertTrue(any(line.startswith('RECONNECT 1') for line in lines))

    def test_reconnect_does_not_mask_initial_failure(self):
        with tempfile.TemporaryDirectory() as tmp, socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
            listener.close()  # nothing listens: the first connection must fail outright
            with (Path(tmp) / 'x.jsonl').open('x', encoding='utf-8') as file:
                with self.assertRaises(OSError):
                    capture.resilient(file, '127.0.0.1', port, 'ws/test/n9ood8', 'ws_pc_test',
                                      '', '', 1, announce=lambda s: None, sleep=lambda s: None)


class ReconcileTests(unittest.TestCase):
    def check(self, records, lines=None, minimum=100):
        with tempfile.TemporaryDirectory() as tmp:
            remote, local = Path(tmp) / 'remote.jsonl', Path(tmp) / 'serial.txt'
            remote.write_text(''.join(json.dumps(r) + '\n' for r in records), encoding='utf-8')
            if lines is not None:
                local.write_text(''.join('[10:00:00] ' + line + '\n' for line in lines), encoding='utf-8-sig')
            return reconcile.check(remote, local if lines is not None else None, minimum=minimum)

    def test_one_hundred_pairs_with_duplicate(self):
        texts = [sample(n) for n in range(1, 101)]
        lines = [boot_line()] + [line for text in texts for line in local_report(text)]
        result = self.check([row(t) for t in texts] + [row(texts[90], dup=True)], lines)
        self.assertEqual(result['status'], 'MATCHED_WINDOW')
        self.assertEqual((result['boots'][0]['longest_run'], result['boots'][0]['duplicate_deliveries']), (100, 1))

    def test_location_retry_does_not_count_as_soil_or_break_its_window(self):
        a, b = sample(1), sample(2)
        location = json.dumps(dict(v=1, type='location', device_id=json.loads(a)['device_id'],
                                   event_id='1234abcd-1', status='no_fix', reason='timeout'))
        point = json.dumps(dict(v=1, type='location_sample', device_id=json.loads(a)['device_id'],
                                event_id='1234abcd-1', index=1, elapsed_s=10, status='no_fix'))
        result = self.check([row(a), row(point), row(location), row(location), row(b)],
                            [boot_line()] + local_report(a) + local_report(b), 2)
        self.assertEqual(result['status'], 'MATCHED_WINDOW')
        self.assertEqual(result['capture_notes'], {'location_events': 2, 'location_samples': 1})
        self.assertEqual(result['boots'][0]['remote_unique'], 2)

    def test_receiver_only_and_one_repeated_id(self):
        text = sample(1)
        self.assertEqual(self.check([row(text)])['status'], 'RECEIVER_ONLY')
        self.assertEqual(self.check([row(text)] * 100, [boot_line()] + local_report(text))['status'], 'NO_MATCHED_WINDOW')

    def test_independent_probe_and_puback_required(self):
        text = sample(1)
        for lines in (local_report(text)[1:], local_report(text)[:-1],
                      ['[NET][RX] ' + s for s in local_report(text)],
                      [s.replace('34.5%', '35.0%') for s in local_report(text)]):
            self.assertEqual(self.check([row(text)], [boot_line()] + lines, 1)['status'], 'NO_MATCHED_WINDOW')

    def test_gaps_reboots_and_invalid_break_runs(self):
        texts = [sample(1), sample(3), sample(4, valid=False), sample(5), sample(6, boot='2468ace0')]
        lines = [boot_line()] + [s for text in texts[:-1] for s in local_report(text)] + [boot_line('2468ace0')] + local_report(texts[-1])
        result = self.check([row(t) for t in texts], lines, 2)
        self.assertEqual(result['status'], 'NO_MATCHED_WINDOW')
        self.assertEqual(result['boots'][0]['remote_internal_gaps'], 1)
        self.assertEqual(result['boots'][0]['invalid_unique'], 1)

    def test_filters_and_conflict(self):
        text = sample(1)
        records = [row('hello_seq_1'), row('pong_ping'), row(text, retain=True), row(text, topic=DOWN),
                   row(text), row(text.replace('34.5', '33.5'))]
        result = self.check(records, [boot_line()] + local_report(text), 1)
        self.assertEqual(result['status'], 'NO_MATCHED_WINDOW')
        self.assertEqual(result['boots'][0]['conflicting_ids'], 1)
        self.assertEqual(result['capture_notes'], dict(hello=1, pong=1, retained=1, wrong_topic=1))

    def test_drop_and_fail_counters(self):
        text = sample(1)
        lines = [boot_line()] + local_report(text)[:-1] + ['[CLOUD][FAIL] seq=1 try=1 result=TIMEOUT', '[CLOUD][DROP] seq=1 tries=1']
        result = self.check([row(text)], lines, 1)
        self.assertEqual(result['status'], 'NO_MATCHED_WINDOW')
        self.assertEqual(result['boots'][0]['received_despite_drop'], 1)
        self.assertEqual(result['boots'][0]['failed_attempts'], 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
