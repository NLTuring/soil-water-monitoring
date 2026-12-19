"""Feed a continuous V1182 field capture to the production C picker, locally.
Only a PASS summary (no coordinates, raw log lines or credential material) is printed.
Usage: python -I g21_field_replay.py <field log.txt>"""
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from statistics import median
import json
import math
import re
import subprocess
import sys
import tempfile

FW = Path(__file__).resolve().parents[2]
STUB = FW / 'Tests/Cloud_R8_host/hal_host_stub.h'
VCVARS = Path(r'C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat')
DRIVER = '''#include "gnss_g2.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(void) {
  char s[512], out[321], *fields; unsigned i; const char *final;
  G2_Init(0); G2_CommandResult(G2_POWER_ON,1,0); G2_CommandResult(G2_ENABLE_URC,1,0);
  while (fgets(s,sizeof(s),stdin)) {
    unsigned long ms = strtoul(s,&fields,10); if (*fields++ != '|') return 3;
    fields[strcspn(fields,"\\r\\n")] = 0; G2_Tick((uint32_t)ms); G2_Observe(fields);
  }
  G2_Tick(120000);
  for(i=1;i<=12;i++) { if (!G2_SamplePayload("1234abcd",i,out,sizeof(out))) return 4; puts(out); }
  final=G2_LocationPayload("1234abcd"); if (!final) return 5; puts(final); return 0;
}
'''


def replay(path):
    epoch, wire, bins = None, [], [None] * 12
    for line in path.read_text(encoding='utf-8-sig', errors='replace').splitlines():
        m = re.match(r'^\+[UC]GNSINF:\s*([\d.,+-]+)\s*$', line)
        if not m:
            continue
        fields = m[1].split(',')
        if len(fields) != 21 or not re.fullmatch(r'\d{14}', fields[2]):
            continue
        utc = datetime.strptime(fields[2], '%Y%m%d%H%M%S')
        valid = fields[0:2] == ['1', '1'] and fields[8] == '3' and fields[3] and fields[4] and fields[10] and int(fields[15]) >= 4
        if epoch is None:
            if not valid: continue
            epoch = utc
        sec = int((utc - epoch).total_seconds())
        if sec >= 120: break
        assert sec >= 0, 'input must be a single continuous capture'
        wire.append(f'{sec*1000}|{m[1]}')
        bins[sec//10] = (fields[2], int(Decimal(fields[3])*1000000), int(Decimal(fields[4])*1000000), int(Decimal(fields[10])*100), int(fields[15])) if valid else None
    assert all(bins), 'expected twelve occupied bins in this field fixture'
    medlat = median(x[1] for x in bins); medlon = median(x[2] for x in bins)
    lon_scale = math.cos(math.radians(medlat/1e6))
    index, point = min(enumerate(bins,1), key=lambda e: ((e[1][1]-medlat)**2+((e[1][2]-medlon)*lon_scale)**2, e[1][3], e[0]))
    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp); (d/'reader.c').write_text(DRIVER, encoding='ascii')
        cmd = f'@echo off\r\ncall "{VCVARS}" >nul || exit /b 1\r\ncl /nologo /std:c11 /W4 /WX /TC /I"{FW / "Core/Inc"}" /FI"{STUB}" reader.c "{FW / "Core/Src/gnss_g2.c"}" /Fe:reader.exe\r\n'
        (d/'build.cmd').write_bytes(cmd.encode('mbcs'))
        subprocess.run(['cmd','/d','/c','build.cmd'], cwd=d, check=True)
        proc = subprocess.run([d/'reader.exe'], input='\n'.join(wire)+'\n', text=True, capture_output=True, check=True)
    records = [json.loads(line) for line in proc.stdout.splitlines()]; assert len(records)==13
    keys = ('utc','lat_e6','lon_e6','hdop_x100','sats_used')
    for i, evt in enumerate(records[:12],1):
        assert (evt['index'],evt['elapsed_s'],evt['status']) == (i,i*10,'fix')
        assert tuple(evt[k] for k in keys) == bins[i-1]
    assert records[12]['type']=='location' and records[12]['status']=='fix'
    assert tuple(records[12][k] for k in keys) == point
    print(f'PASS real V1182 log: 12/12 slots and representative observed slot {index} match independent calculation')


if __name__ == '__main__':
    replay(Path(sys.argv[1]))
