"""Build only the isolated host. Cross-connect its pipes to a restricted Node.

stdout: JSON trace for archival. stderr: build and per-scenario verdicts.
No server, shell, VS setup script, Node child permission or existing DB.
"""
from pathlib import Path
import hashlib
import os
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
A3 = HERE.parents[1]
HSI = A3.parent
TF = HSI.parent / 'F407_TF_Validation'
ROOT = HSI.parents[1]
CLOUD = ROOT / '云端服务器/ws-monitor'
PROGRAMS = Path(os.environ['ProgramFiles'])
NODE = PROGRAMS / 'nodejs/node.exe'
INCLUDES = (A3 / 'R2/Next', A3 / 'R2', A3 / 'Inc', A3 / 'Vendor',
            HSI / 'StationA2/Inc', HSI / 'Station/Inc', HSI / 'Station/Tests',
            HSI / 'Tests/Cloud_R8_host', HSI / 'Core/Inc', TF / 'Core/Inc', TF / 'Middlewares/FatFs')
SOURCES = (HERE / 'review_host.c', A3 / 'R2/Next/store.c', A3 / 'R2/Next/gps.c',
           A3 / 'R2/Next/invariants.c', A3 / 'R2/media_v1.c', A3 / 'R2/photo_v1.c',
           A3 / 'Src/a3_codec.c', A3 / 'Vendor/monocypher.c', TF / 'Core/Src/tf_logic.c',
           TF / 'Middlewares/FatFs/ff.c')


def build(work, env, extra_defines=()):
    tools = PROGRAMS / 'Microsoft Visual Studio/2022/Community/VC/Tools/MSVC'
    vc = max(tools.glob('14.*'))
    sdk = Path(os.environ['ProgramFiles(x86)']) / 'Windows Kits/10'
    version = max((sdk / 'Include').glob('10.*')).name
    inc, lib = sdk / 'Include' / version, sdk / 'Lib' / version
    binary = vc / 'bin/Hostx64/x64'
    compiler_env = dict(env, PATH=str(binary) + os.pathsep + env['PATH'],
                        INCLUDE=os.pathsep.join(map(str, (vc / 'include', inc / 'ucrt', inc / 'shared', inc / 'um'))),
                        LIB=os.pathsep.join(map(str, (vc / 'lib/x64', lib / 'ucrt/x64', lib / 'um/x64'))))
    flags = ['/nologo', '/std:c11', '/O2', '/W3', '/WX', '/TC', '/UNDEBUG', '/D_CRT_SECURE_NO_WARNINGS',
             '/DA3_FIXTURE', '/DA3_BRIDGE_LAB', '/DA3_MEDIA_LAB', '/FIhal_host_stub.h',
             *('/D' + define for define in extra_defines)]
    print('control.c sha256', hashlib.sha256((A3 / 'R2/Next/control.c').read_bytes()).hexdigest(), file=sys.stderr)
    subprocess.run([binary / 'cl.exe', *flags, *('/I' + str(p) for p in INCLUDES), *SOURCES,
                    '/Fereview_host.exe', '/link', '/WX', '/INCREMENTAL:NO'],
                   cwd=work, env=compiler_env, stdin=subprocess.DEVNULL, stdout=sys.stderr,
                   check=True, timeout=90)


def run(work):
    system = os.environ['SystemRoot']
    env = dict(SystemRoot=system, PATH=str(Path(system) / 'System32'), TEMP=str(work), TMP=str(work))
    build(work, env)
    entry = HERE / 'review.mjs'
    # FileStation reads this public test vector when imported, but no replay()
    # is used. Frames come from the live device and in-memory dispatch queue.
    readonly = (entry, CLOUD / 'tools/r2-fixture.mjs', CLOUD / 'tools/r2-next-fixture.mjs',
                CLOUD / 'lib', CLOUD / 'node_modules/@noble/ciphers', CLOUD / 'package.json',
                ROOT / '验证记录/云端_R2_第五次联调_20261216/gnss-selection-vectors.json')
    scratch = work / 'scratch'
    scratch.mkdir()
    env.update(TEMP=str(scratch), TMP=str(scratch))
    node = [NODE, '--permission', *('--allow-fs-read=' + str(p) for p in (*readonly, scratch)),
            '--allow-fs-write=' + str(scratch), entry]
    with subprocess.Popen([work / 'review_host.exe'], cwd=work, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as host:
        try:
            subprocess.run(node, cwd=scratch, env=env, stdin=host.stdout, stdout=host.stdin,
                           check=True, timeout=120)
            host.stdin.close()
            if host.wait(timeout=5):
                raise RuntimeError(f'C driver failed: {host.returncode}')
        finally:
            if host.poll() is None:
                host.kill()
    sys.stdout.buffer.write((scratch / 'trace.json').read_bytes())


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='a3-review-') as workdir:
        run(Path(workdir))
