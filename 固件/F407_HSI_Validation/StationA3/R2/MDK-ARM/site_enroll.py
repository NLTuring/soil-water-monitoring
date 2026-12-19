"""Build a first-use R2 station package for an empty TF card and sector 7.

This creates local files only. It never formats media, connects to hardware,
starts a modem, or writes flash. Use only on a newly formatted, empty card.
"""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import struct
import zlib

PAGE_BYTES = 1536
SECTOR_BYTES = 0x20000
ANCHOR_BYTES = 68
DEVICE_RE = re.compile(r'ws_dev_([a-z0-9]{3,10})\Z')


def _crc(data):
    return zlib.crc32(data) & 0xffffffff


def make_package(device_id, control_key, epoch, review_generation=1, review_mask=3):
    match = DEVICE_RE.fullmatch(device_id or '')
    if not match or match.group(1) == 'demo':
        raise ValueError('new non-demo ws_dev_<suffix> identity required')
    if not isinstance(control_key, bytes) or len(control_key) != 32 or not any(control_key):
        raise ValueError('control key must be 32 nonzero random bytes')
    if not isinstance(epoch, bytes) or len(epoch) != 16 or not any(epoch):
        raise ValueError('epoch must be 16 nonzero random bytes')
    if type(review_generation) is not int or not 1 <= review_generation <= 0xffffffff:
        raise ValueError('invalid review generation')
    if review_mask not in (1, 3):
        raise ValueError('review mask must be 1 or 3')

    identity = device_id.encode('ascii')
    state = bytearray(108)
    # A3Config + lastMinute/nextId/uploaded; queued, ABI padding, six empty jobs.
    struct.pack_into('<I3H2B4H3I', state, 0,
                     1, 30, 20, 120, 80, 0, 0, 0, 0, 0, 0, 1, 0)

    journal = bytearray(820)
    journal[:16] = epoch
    struct.pack_into('<II', journal, 368, review_generation, review_mask)

    page = bytearray(PAGE_BYTES)
    struct.pack_into('<4s7I16s28s32s5I', page, 0,
                     b'A3S3', 3, PAGE_BYTES, 0x01020304,
                     1, 0, len(state), len(journal),
                     epoch, identity, bytes(32),
                     1, 1, 0, 0, 0)
    page[128:128 + len(state)] = state
    page[128 + len(state):128 + len(state) + len(journal)] = journal
    digest = sha256(page[:1500]).digest()
    page[1500:1532] = digest
    struct.pack_into('<I', page, 1532, _crc(page[:1532]))

    files = {}
    for index in (999999, 999998):
        guard = bytearray(1024)
        for half in range(2):
            offset = half * 512
            struct.pack_into('<4s28s16sII', guard, offset,
                             b'A3X3', identity, epoch, index, half)
            struct.pack_into('<I', guard, offset + 508,
                             _crc(guard[offset:offset + 508]))
        files[f'SC{index:06d}.BIN'] = bytes(guard)
    files['NS000001.BIN'] = bytes(page)

    body = struct.pack('<III16s32s', 1, 0, 0, epoch, digest)
    seal = _crc(body)
    record = body + struct.pack('<II', seal, 0x31414c46)
    if len(record) != ANCHOR_BYTES:
        raise AssertionError('unexpected R2Flash anchor record size')
    sector7 = bytearray(b'\xff' * SECTOR_BYTES)
    sector7[:ANCHOR_BYTES] = record

    site_header = (
        '#ifndef R2_SITE_ENROLLMENT_H\n#define R2_SITE_ENROLLMENT_H\n'
        '#define R2_SITE_EPOCH {' + ','.join(str(x) for x in epoch) + '}\n'
        f'#define R2_SITE_GENERATION {review_generation}U\n'
        f'#define R2_SITE_MASK {review_mask}U\n'
        '#endif\n'
    )
    key_header = (
        '#ifndef R2_SITE_KEY_H\n#define R2_SITE_KEY_H\n'
        '#include <stdint.h>\nstatic const uint8_t a3_key[32]={' +
        ','.join(str(x) for x in control_key) + '};\n#endif\n'
    )
    metadata = {
        'device_id': device_id,
        'suffix': match.group(1),
        'review_generation': review_generation,
        'review_mask': review_mask,
        'command_high': 0,
        'permit_high': 0,
        'tf_files': sorted(files),
        'flash_address': '0x08060000',
        'flash_bytes': SECTOR_BYTES,
        'flash_record_bytes': ANCHOR_BYTES,
        'flash_sha256': sha256(sector7).hexdigest(),
        'state_sha256': digest.hex(),
        'caution': 'PACKAGE ONLY. Firmware currently has no field-safe first-enrollment installer; do not copy to TF or program sector 7.'
    }
    return files, bytes(sector7), site_header, key_header, metadata


def create_output(out, device_id, key, epoch):
    out = Path(out).resolve()
    out.mkdir(mode=0o700, parents=False, exist_ok=False)
    if os.name != 'nt':
        os.chmod(out, 0o700)
    files, sector, site_header, key_header, metadata = make_package(device_id, key, epoch)
    tfdir = out / 'TF' / 'W3STATE'
    tfdir.mkdir(parents=True)
    if os.name != 'nt':
        os.chmod(out / 'TF', 0o700)
        os.chmod(tfdir, 0o700)
    for name, data in files.items():
        (tfdir / name).write_bytes(data)
        if os.name != 'nt':
            os.chmod(tfdir / name, 0o600)
    (out / 'sector7.bin').write_bytes(sector)
    (out / 'site_enrollment.h').write_text(site_header, encoding='ascii')
    (out / 'station_key.h').write_text(key_header, encoding='ascii')
    (out / 'manifest.json').write_text(json.dumps(metadata, indent=2) + '\n', encoding='ascii')
    if os.name != 'nt':
        for name in ('sector7.bin', 'site_enrollment.h', 'station_key.h', 'manifest.json'):
            os.chmod(out / name, 0o600)
    return metadata


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, help='new, nonexistent protected output directory')
    parser.add_argument('--suffix', required=True, help='new site suffix; demo is prohibited')
    args = parser.parse_args()
    device_id = 'ws_dev_' + args.suffix
    if not DEVICE_RE.fullmatch(device_id) or args.suffix == 'demo':
        parser.error('suffix must be 3-10 lowercase letters/digits and cannot be demo')
    metadata = create_output(args.output, device_id, secrets.token_bytes(32), secrets.token_bytes(16))
    print(json.dumps({k: v for k, v in metadata.items() if k not in ('state_sha256',)}, indent=2))
    print('Secrets were written only to the new protected output directory.')
    print('This tool did not format a card, program flash, or create a HEX file.')


if __name__ == '__main__':
    main()
