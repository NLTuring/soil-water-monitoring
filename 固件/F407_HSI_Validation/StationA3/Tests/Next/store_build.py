"""Two x64 binaries. No transport, device I/O, project writes or release files."""
import hashlib
from pathlib import Path
import struct
import subprocess
import tempfile
import zlib


def references():
    """Independent little-endian encodings of the two storage-only fixtures."""
    digest, checksum = bytes(32), 0
    epoch = bytes.fromhex('11' * 16)
    for gen in (1, 2):
        page = bytearray(1536)
        local, high_n = 458 + gen, 464 if gen == 2 else 0
        struct.pack_into('<4s7I16s28s32s5I', page, 0, b'A3S3', 3, 1536, 0x01020304,
                         gen, 104, 108, 820, epoch, b'ws_dev_demo', digest,
                         local, 1, 90, checksum, high_n)
        struct.pack_into('<I3H2B4H3I', page, 128, 1, 30, 20, 120, 80, 2, 480, 960,
                         0, 0, 0, local, 90)
        journal = 128 + 108
        struct.pack_into('<16s3IcB', page, journal, epoch, 104, 0, 0, b'C', 2)
        struct.pack_into('<cII', page, journal + 336, b'C', 0, 104)
        if gen == 2:
            struct.pack_into('<I', page, journal + 364, high_n)
            struct.pack_into('<4IcIIB', page, journal + 376, 459, high_n, 0, 0,
                             b'L', 1797382830, 105, 3)
        digest = hashlib.sha256(page[:1500]).digest()
        page[1500:1532] = digest
        checksum = zlib.crc32(page[:1532])
        yield (digest + struct.pack('<I', checksum)).hex()


here = Path(__file__).resolve().parent
root = here.parents[1]
tf = root.parents[1] / 'F407_TF_Validation'
includes = [root / 'R2', root / 'Inc', root / 'Vendor',
            root.parent / 'StationA2/Inc', root.parent / 'Station/Inc',
            root.parent / 'Station/Tests', tf / 'Core/Inc', tf / 'Middlewares/FatFs']
sources = [here / 'store_test.c', here / 'store_legacy.c', root / 'Src/a3_codec.c',
           root / 'Vendor/monocypher.c', tf / 'Core/Src/tf_logic.c', tf / 'Middlewares/FatFs/ff.c']
for mode in ['R1', 'RC1']:
    with tempfile.TemporaryDirectory(prefix='a3-store-') as work:
        exe = Path(work) / 'store_test.exe'
        subprocess.run(['cl.exe', '/nologo', '/O2', '/std:c11', '/W3', '/WX', '/UNDEBUG',
                        '/TC', '/DA3_FIXTURE', '/DA3_BRIDGE_LAB', '/DLEGACY_' + mode,
                        *['/I' + str(path) for path in includes], *sources, '/Fe:' + str(exe),
                        '/link', '/INCREMENTAL:NO'], cwd=work, check=True)
        subprocess.run([exe, *references()], cwd=work, check=True, timeout=120)
