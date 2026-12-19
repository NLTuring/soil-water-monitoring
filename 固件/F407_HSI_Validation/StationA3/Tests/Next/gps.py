"""No network. Build the permit-only G2.1 owner with an in-memory commit stub.
Run: python -B Tests/Next/gps.py (from StationA3). No files kept by the test.
"""
from hashlib import sha256
import json
from pathlib import Path
import os
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT.parents[2] / '验证记录/云端_R2_第四次联调_20261216/gnss-wire-vectors.json'
FINGERPRINT = '462fac0957f45210f8f55dd294c2dbc58b5893eddc5a0a5ab29bdd943b98ed66'


def fixture():
    data = SOURCE.read_bytes()
    if sha256(data).hexdigest() != FINGERPRINT:
        raise ValueError('public observation archive changed')
    archive = json.loads(data)
    if archive['station'] != 'ws_dev_demo' or archive['synthetic'] is not True:
        raise ValueError('synthetic station required')
    for n, case in enumerate(archive['observations'], 462):
        digest = sha256(bytes.fromhex(case['preimage'])).hexdigest()
        if digest != case['sha256']:
            raise ValueError('A3O1 reference mismatch')
        yield case['name']
        yield case['preimage']
        yield digest
        for row in case['samples'] + [case['final']]:
            sample = 'index' in row
            if sample:
                fields = [''] * 21
                fields[0:2] = ['1', '0']
                if row['status'] == 'fix':
                    fields[1] = '1'
                    fields[2] = row['utc'] + '.000'
                    fields[3] = f"{row['lat_e6'] / 1e6:.6f}"
                    fields[4] = f"{row['lon_e6'] / 1e6:.6f}"
                    fields[8] = '3'
                    fields[10] = f"{row['hdop_x100'] / 100:.2f}"
                    fields[15] = str(row['sats_used'])
                yield ','.join(fields)
            body = dict(v=1, type='location_sample' if sample else 'location',
                        device_id='ws_dev_demo', event_id=f'{n:08x}-1', **row)
            yield json.dumps(body, separators=(',', ':'))


def main():
    data = ('\n'.join(fixture()) + '\n').encode('ascii')
    env = dict(os.environ, CL='', _CL_='')
    setup = Path(os.environ['ProgramFiles']) / 'Microsoft Visual Studio/2022/Community/VC/Auxiliary/Build/vcvars64.bat'
    with tempfile.TemporaryDirectory(prefix='a3obs-') as temp:
        flags = ('/nologo /std:c11 /O2 /W4 /WX /TC /DA3_BRIDGE_LAB /DA3_FIXTURE /DR2_SHA_ONLY '
                 '/FIhal_host_stub.h /IR2/Next /IR2 /IInc /I../Tests/Cloud_R8_host /I../Core/Inc '
                 'Tests/Next/gps_host.c R2/Next/gps.c R2/Next/store.c')
        build = (f'cmd.exe /d /c call "{setup}" >nul && cl.exe {flags} '
                 f'/Fo"{temp}\\\\" /Fe"{temp}\\gps.exe" /link /INCREMENTAL:NO')
        subprocess.run(build, check=True, cwd=ROOT, env=env, timeout=90)
        subprocess.run([Path(temp) / 'gps.exe'], cwd=temp, input=data, check=True, timeout=30)


if __name__ == '__main__':
    main()
