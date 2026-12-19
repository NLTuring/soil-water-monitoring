"""New-station first page and matching anchor. Pure encoding, no device I/O."""
from hashlib import sha256
import re
from struct import pack, pack_into
from zlib import crc32


def fresh_state(device, epoch_hex, review, mask, command_high, permit_high):
    if not re.fullmatch(r'ws_dev_[a-z0-9]{3,10}', device) or device == 'ws_dev_demo':
        raise ValueError('dedicated device required')
    if not re.fullmatch('[0-9a-f]{32}', epoch_hex) or not int(epoch_hex, 16):
        raise ValueError('invalid epoch')
    if (any(type(x) is not int for x in (review, mask, command_high, permit_high)) or
            not 1 <= review <= 0xffffffff or mask not in (1, 3) or command_high or permit_high):
        raise ValueError('only reviewed fresh stations with zero watermarks')
    epoch = bytes.fromhex(epoch_hex)
    identity = device.encode('ascii')
    files = {}
    for index in (999999, 999998):
        guard = bytearray(1024)
        for half in range(2):
            start = 512 * half
            pack_into('<4s28s16sII', guard, start, b'A3X3', identity, epoch, index, half)
            pack_into('<I', guard, start + 508, crc32(guard[start:start + 508]))
        files[f'SC{index}.BIN'] = bytes(guard)
    page = bytearray(1536)
    pack_into('<4s7I16s28s32s5I', page, 0, b'A3S3', 3, 1536, 0x01020304, 1, 0,
              108, 820, epoch, identity, bytes(32), 1, 1, 0, 0, 0)
    # Start with scheduled shooting off until the station has been commissioned.
    pack_into('<I3H2B4H3I', page, 128, 1, 30, 20, 120, 80, 0, 0, 0, 0, 0, 0, 1, 0)
    journal = 128 + 108
    page[journal:journal + 16] = epoch
    pack_into('<II', page, journal + 368, review, mask)
    digest = sha256(page[:1500]).digest()
    page[1500:1532] = digest
    pack_into('<I', page, 1532, crc32(page[:1532]))
    files['NS000001.BIN'] = bytes(page)
    anchor = pack('<III16s32s', 1, 0, 0, epoch, digest)
    return files, anchor + pack('<II', crc32(anchor), 0x31414c46)
