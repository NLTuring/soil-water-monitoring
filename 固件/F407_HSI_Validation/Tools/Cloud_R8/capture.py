"""Capture the R8 uplink over MQTT 3.1.1/TCP. Python 3.11, standard library."""
import argparse
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import secrets
import socket
import struct
import sys
import time

PUBLIC_HOST = 'airtest.openluat.com'
OBSERVER_USER = 'ws_pc'  # PC account on the own ws-monitor broker
DEFAULT_SUFFIX = 'n9ood8'
CONFIG = Path(__file__).resolve().parents[2] / 'Core' / 'Inc' / 'app_config.h'
MAX_PACKET = 65536
SUB_ID = 1
PING_ID = 2
RETRY_DELAYS = (2, 5, 10)  # seconds between --reconnect attempts


class ProtocolError(ValueError):
    pass


def defaults():
    values = {'CLOUD_MQTT_HOST': PUBLIC_HOST, 'CLOUD_MQTT_PORT': '1883',
              'CLOUD_ID_SUFFIX': DEFAULT_SUFFIX, 'CLOUD_MQTT_USER': 'root',
              'CLOUD_MQTT_PASSWORD': 'luat123456'}
    if CONFIG.is_file():
        literals = re.findall(r'^#define\s+(\w+)\s+"([^"\r\n]*)"\s*$',
                              CONFIG.read_text(encoding='utf-8'), re.MULTILINE)
        values.update((key, value) for key, value in literals if key in values)
    return values


def u16(value):
    return struct.pack('!H', value)


def field(text):
    data = text.encode('utf-8')
    if len(data) > 65535 or '\0' in text:
        raise ValueError('invalid MQTT string')
    return u16(len(data)) + data


def packet(header, body=b''):
    length = len(body)
    if length > MAX_PACKET:
        raise ValueError('MQTT packet exceeds bench limit')
    result = bytearray([header])
    while True:
        length, digit = divmod(length, 128)
        result.append(digit | (128 if length else 0))
        if not length:
            return bytes(result) + body


def pop_packet(buffer):
    """Consume one complete packet, keeping partial TCP reads for the next call."""
    length = 0
    for index in range(1, 5):
        if index >= len(buffer):
            return None
        octet = buffer[index]
        length |= (octet & 127) << (7 * (index - 1))
        if length > MAX_PACKET:
            raise ProtocolError('incoming packet exceeds 64 KiB')
        if not octet & 128:
            if index > 1 and octet == 0:
                raise ProtocolError('invalid remaining length')
            start = index + 1
            if len(buffer) < start + length:
                return None
            frame = buffer[0], bytes(buffer[start:start + length])
            del buffer[:start + length]
            return frame
    raise ProtocolError('invalid remaining length')


def connect_body(client, username, password, keepalive, clean=True):
    flags = 2 if clean else 0  # clean session bit
    payload = field(client)
    if username:
        flags |= 128
        payload += field(username)
        if password:
            flags |= 64
            payload += field(password)
    elif password:
        raise ValueError('a password requires a username')
    return field('MQTT') + bytes((4, flags)) + u16(keepalive) + payload


def publication(header, body, expected_topic):
    qos = (header >> 1) & 3
    if qos > 1 or len(body) < 2:
        raise ProtocolError('invalid PUBLISH header or unexpected QoS')
    size = int.from_bytes(body[:2], 'big')
    end = 2 + size
    if size == 0 or len(body) < end + 2 * qos:
        raise ProtocolError('truncated PUBLISH topic or packet identifier')
    topic = body[2:end].decode('utf-8')
    if topic != expected_topic:
        raise ProtocolError('unexpected topic on this subscription')
    msg_id = body[end:end + 2] if qos else None
    if msg_id == b'\x00\x00':
        raise ProtocolError('invalid packet identifier 0')
    text = body[end + 2 * qos:].decode('utf-8')
    return {'received_at': datetime.now(timezone.utc).isoformat(timespec='milliseconds'),
            'topic': topic, 'payload': text, 'qos': qos,
            'dup': bool(header & 8), 'retain': bool(header & 1)}, msg_id


def is_receipt(text, ping):
    if ping is None:
        return False
    if text == 'pong_' + ping:
        return True
    try:
        value = json.loads(text)
    except (ValueError, RecursionError):
        return False
    return isinstance(value, dict) and value.get('type') == 'pong' and value.get('re') == ping


def session(sock, file, up, down, client, username, password, seconds, ping=None,
            keepalive=30, handshake_timeout=10.0, announce=print, clean=True, progress=None):
    """progress carries the capture deadline and record count across --reconnect sessions."""
    clock = time.monotonic
    progress = {} if progress is None else progress
    state = 'CONNACK'
    wait_until = clock() + handshake_timeout
    finish_at = pingresp_due = app_ack_due = None
    last_send = clock()
    received = progress.get('received', 0)
    answered = acked = False
    buf = bytearray()

    def send(header, body=b''):
        nonlocal last_send
        sock.settimeout(handshake_timeout)
        sock.sendall(packet(header, body))
        last_send = clock()

    send(0x10, connect_body(client, username, password, keepalive, clean))
    try:
        while True:
            now = clock()
            if state == 'ready' and finish_at is not None and now >= finish_at:
                return received, acked, answered
            if state != 'ready' and now >= wait_until:
                raise TimeoutError('timeout waiting for ' + state)
            if app_ack_due is not None and now >= app_ack_due:
                raise TimeoutError('downlink ping has no broker PUBACK')
            if pingresp_due is not None and now >= pingresp_due:
                raise TimeoutError('keepalive PINGRESP missing')
            if state == 'ready' and pingresp_due is None and now - last_send >= keepalive / 2:
                send(0xc0)
                pingresp_due = clock() + keepalive

            frame = pop_packet(buf)
            if frame is None:
                deadlines = [now + 0.5, *([wait_until] if state != 'ready' else []),
                             *(t for t in (finish_at, app_ack_due, pingresp_due) if t is not None)]
                sock.settimeout(max(0.001, min(deadlines) - clock()))
                try:
                    chunk = sock.recv(4096)
                except socket.timeout:
                    continue
                if not chunk:
                    raise ConnectionError('broker closed the connection in ' + state)
                buf.extend(chunk)
                continue

            header, body = frame
            if state == 'CONNACK':
                # A persistent session may report session-present (1) on reconnect.
                if header != 0x20 or len(body) != 2 or body[0] not in ((0,) if clean else (0, 1)):
                    raise ProtocolError('invalid CONNACK for the requested session type')
                if body[1] != 0:
                    raise ProtocolError(f'broker refused CONNECT (code {body[1]})')
                send(0x82, u16(SUB_ID) + field(up) + b'\x01')
                state, wait_until = 'SUBACK', clock() + handshake_timeout
            elif state == 'SUBACK' and header == 0x90:
                if body != u16(SUB_ID) + b'\x01':
                    raise ProtocolError('SUBACK did not grant QoS 1 for the requested uplink')
                state = 'ready'
                if 'finish_at' not in progress:
                    progress['finish_at'] = None if seconds is None else clock() + seconds
                finish_at = progress['finish_at']
                progress['subacks'] = progress.get('subacks', 0) + 1
                announce(f'SUBACK QoS 1 | {up} | receiver {client}')
                if ping is not None:
                    send(0x32, field(down) + u16(PING_ID) + ping.encode('ascii'))
                    app_ack_due = clock() + handshake_timeout
            elif header >> 4 == 3:  # retained/live packets may also precede SUBACK
                row, msg_id = publication(header, body, up)
                file.write(json.dumps(row, ensure_ascii=False) + '\n')
                file.flush()
                if msg_id is not None:
                    send(0x40, msg_id)
                received += 1
                progress['received'] = received
                announce(f'[{received}] {ascii(row["payload"][:300])}')
                if state == 'ready' and not row['retain'] and is_receipt(row['payload'], ping):
                    answered = True
                    announce('PONG received on the uplink')
            elif header == 0x40 and app_ack_due is not None and body == u16(PING_ID):
                app_ack_due, acked = None, True
                announce('PUBACK for downlink ping received from broker')
            elif header == 0xd0 and not body and pingresp_due is not None:
                pingresp_due = None
            else:
                raise ProtocolError(f'unexpected packet 0x{header:02x} while waiting in {state}')
    finally:
        try:
            send(0xe0)
        except OSError:
            pass


def discard_session(host, port, client, username, password, timeout=5.0):
    """Best effort: a clean CONNECT drops the persistent session left by --reconnect."""
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            sock.sendall(packet(0x10, connect_body(client, username, password, 30)))
            sock.recv(4)
            sock.sendall(packet(0xe0))
    except OSError:
        pass


def resilient(file, host, port, prefix, client, username, password, seconds,
              announce=print, sleep=time.sleep, delays=RETRY_DELAYS):
    """Passive capture that survives broker disconnects once the first SUBACK has arrived.

    The receiver keeps one Client ID with clean session off, so the broker can queue QoS 1
    uplinks while the PC is reconnecting. Each gap is announced on the console only; the
    JSONL file stays a pure record list for reconcile.py.
    """
    progress = {}
    reconnects = 0
    try:
        while True:
            try:
                with socket.create_connection((host, port), timeout=10) as sock:
                    return session(sock, file, prefix + '/up', prefix + '/down', client,
                                   username, password, seconds, announce=announce,
                                   clean=False, progress=progress)
            except OSError as error:
                if not progress.get('subacks'):
                    # The public broker sometimes drops a fresh CONNECT; give up only after a few tries.
                    if reconnects >= 2 * len(delays):
                        raise
                else:
                    finish_at = progress['finish_at']
                    if finish_at is not None and time.monotonic() >= finish_at:
                        return progress.get('received', 0), False, False
                delay = delays[min(reconnects, len(delays) - 1)]
                reconnects += 1
                stamp = datetime.now(timezone.utc).isoformat(timespec='seconds')
                announce(f'RECONNECT {reconnects} at {stamp}: {error}; retrying in {delay}s')
                sleep(delay)
    finally:
        if progress.get('subacks'):
            announce(f'Capture used {progress["subacks"]} session(s), {reconnects} reconnect(s)')
            discard_session(host, port, client, username, password)


def main(argv=None):
    cfg = defaults()
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--output', required=True, type=Path, help='new UTF-8 uplink JSONL file')
    ap.add_argument('--host', default=cfg['CLOUD_MQTT_HOST'])
    ap.add_argument('--port', type=int, default=int(cfg['CLOUD_MQTT_PORT']))
    ap.add_argument('--suffix', default=cfg['CLOUD_ID_SUFFIX'])
    ap.add_argument('--seconds', type=float, help='capture duration after SUBACK (default: until Ctrl+C)')
    ap.add_argument('--ping', metavar='ping_seq_N', help='also send one QoS 1 downlink after SUBACK')
    ap.add_argument('--username', help='override broker user; set R8_MQTT_PASSWORD for its password')
    ap.add_argument('--reconnect', action='store_true',
                    help='after a broker disconnect, reconnect and keep appending to the same file '
                         '(persistent session, fixed receiver Client ID)')
    args = ap.parse_args(argv)
    if args.reconnect and args.ping is not None:
        ap.error('--reconnect is for passive capture; run --ping separately')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', args.suffix) or not 1 <= args.port <= 65535:
        ap.error('invalid topic suffix or port')
    if args.seconds is not None and (not math.isfinite(args.seconds) or args.seconds <= 0):
        ap.error('--seconds must be positive and finite')
    if args.ping is not None and not re.fullmatch(r'ping(?:_seq_[0-9]{1,10})?', args.ping):
        ap.error('--ping expects ping or ping_seq_N')
    configured = (args.host, args.port) == (cfg['CLOUD_MQTT_HOST'], int(cfg['CLOUD_MQTT_PORT']))
    if configured and args.host != PUBLIC_HOST and args.username is None:
        # Own broker: the app_config.h account belongs to the board and may not
        # read the uplink; the PC logs in with its own observer account.
        args.username = OBSERVER_USER
        if 'R8_MQTT_PASSWORD' not in os.environ:
            ap.error(f'{args.host} needs the {OBSERVER_USER} password: set R8_MQTT_PASSWORD '
                     '(value in ws-monitor/secrets/secrets.json, observers)')
    username = args.username if args.username is not None else (cfg['CLOUD_MQTT_USER'] if configured else '')
    pw = os.environ.get('R8_MQTT_PASSWORD', cfg['CLOUD_MQTT_PASSWORD'] if configured and args.username is None else '')
    prefix = f'ws/test/{args.suffix}'
    client = f'ws_pc_{args.suffix[:6]}_{secrets.token_hex(4)}'
    try:
        with args.output.open('x', encoding='utf-8', newline='\n') as file:
            if args.reconnect:
                count, ack, pong = resilient(file, args.host, args.port, prefix, client,
                                             username, pw, args.seconds)
            else:
                with socket.create_connection((args.host, args.port), timeout=10) as sock:
                    count, ack, pong = session(sock, file, prefix + '/up', prefix + '/down',
                                               client, username, pw, args.seconds, args.ping)
        print(f'{count} uplink records saved to {args.output}')
        if args.ping and not (ack and pong):
            print(f'Ping incomplete: broker PUBACK={ack}, board PONG={pong}', file=sys.stderr)
            return 3
        return 0 if count else 3
    except KeyboardInterrupt:
        print(f'Stopped. Captured records are in {args.output}', file=sys.stderr)
        return 130
    except FileExistsError:
        print('Output already exists; choose a new filename.', file=sys.stderr)
    except (OSError, ValueError) as error:
        print(f'Capture stopped: {error}. Any saved records are partial.', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main())
