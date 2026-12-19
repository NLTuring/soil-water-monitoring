"""Offline allowlist. Only public files, stdin, RAM FAT images and temporary builds.
Run from StationA3 with python -I -B Tests/Next/verify.py
"""
from pathlib import Path
from hashlib import sha256
from time import monotonic
import subprocess
import sys
import os

here = Path(__file__).resolve().parent
station = here.parents[1]
groups = (
    ('wire', 'wire.cmd', 'PASS firmware A3_Encode 18/18'),
    ('store', 'store.cmd', 'CUT enroll edges='),
    ('gps', 'gps.py', 'PASS public vectors 6/6'),
    ('control', 'control.py', 'PASS FAT32 cuts at 12 slot'),
    ('armcc-final', 'arm.py', 'PASS r1 HEX unchanged'),
)


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    assert __debug__ and sys.flags.isolated and sys.dont_write_bytecode
    files = [p for folder in [here, station/'R2'/'Next'] for p in folder.iterdir() if p.is_file()]
    files += list((station/'Release').glob('*.hex')) + list((station/'MDK-ARM').glob('*.uv*'))
    before = {p:sha256(p.read_bytes()).digest() for p in files}
    for label,script,marker in groups:
        print('BEGIN',label,flush=True)
        start = monotonic()
        cmd = [sys.executable,'-I','-B',str(here/script)] if script.endswith('.py') else [
            os.environ['COMSPEC'],'/d','/c',script]
        run = subprocess.run(cmd,cwd=here,timeout=360,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                             env=dict(os.environ, CL='', _CL_='', LINK='', _LINK_='', NODE_OPTIONS=''))
        report = run.stdout.decode('mbcs','replace').replace('\r\n','\n')
        print(report.rstrip(),flush=True)
        if run.returncode or marker not in report:
            raise SystemExit('FAILED '+label)
        print(f'END {label} OK {monotonic()-start:.2f}s',flush=True)
    assert all(sha256(p.read_bytes()).digest()==digest for p,digest in before.items())
    print('PASS offline 5/5 groups. Source, Keil settings and stable release HEX unchanged.')


if __name__=='__main__':
    main()
