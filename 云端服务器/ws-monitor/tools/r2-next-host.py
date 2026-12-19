"""Build the public StationA3 Next fixture in isolation, then hand it the pipes."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve()
FIRMWARE = HERE.parents[3] / '固件'
HSI = FIRMWARE / 'F407_HSI_Validation'
A3 = HSI / 'StationA3'
TF = FIRMWARE / 'F407_TF_Validation'

# Mirror Tests/Next/control.py. R2/Next precedes R2, whose public app_config.h
# must precede the board headers. control_host.c includes control.c itself.
INCLUDES = (
    A3 / 'R2/Next', A3 / 'R2', A3 / 'Inc', A3 / 'Vendor',
    HSI / 'StationA2/Inc', HSI / 'Station/Inc', HSI / 'Station/Tests',
    HSI / 'Tests/Cloud_R8_host', HSI / 'Core/Inc',
    TF / 'Core/Inc', TF / 'Middlewares/FatFs', A3,
)
SOURCES = (
    HERE.with_suffix('.c'), A3 / 'R2/Next/store.c', A3 / 'R2/Next/gps.c',
    A3 / 'R2/Next/invariants.c', A3 / 'R2/media_v1.c', A3 / 'R2/photo_v1.c',
    A3 / 'Src/a3_codec.c', A3 / 'Vendor/monocypher.c',
    TF / 'Core/Src/tf_logic.c', TF / 'Middlewares/FatFs/ff.c',
)


def run(work):
    vc = (Path(os.environ['ProgramFiles']) /
          'Microsoft Visual Studio/2022/Community/VC/Auxiliary/Build/vcvars64.bat')
    env = os.environ.copy()
    for name in ('CL', '_CL_', 'LINK', '_LINK_', 'INCLUDE', 'LIB', 'LIBPATH'):
        env.pop(name, None)
    env.update(TEMP=str(work), TMP=str(work), VSCMD_START_DIR=str(work),
               VSCMD_SKIP_SENDTELEMETRY='1')
    includes = ' '.join(f'/I"{path}"' for path in INCLUDES)
    sources = ' '.join(f'"{path}"' for path in SOURCES)
    build = (f'cmd.exe /d /c call "{vc}" >nul && cd /d "%TEMP%" && '
             'cl.exe /nologo /std:c11 /O2 /W3 /WX /TC /UNDEBUG /D_CRT_SECURE_NO_WARNINGS '
             '/DA3_FIXTURE /DA3_BRIDGE_LAB /DA3_MEDIA_LAB /FIhal_host_stub.h '
             f'{includes} {sources} /Fer2-next-host.exe /link /WX /INCREMENTAL:NO')
    subprocess.run(build, cwd=work, env=env, stdin=subprocess.DEVNULL,
                   stdout=sys.stderr, stderr=sys.stderr, timeout=90, check=True)
    print('READY', flush=True)
    return subprocess.run([work / 'r2-next-host.exe'], cwd=work, env=env,
                          stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr).returncode


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='r2-next-', dir=os.environ['TEMP']) as temp:
        sys.exit(run(Path(temp)))
