"""Isolated A3S3 growth benchmark on the existing in-process RAM FAT32 fixture."""
from pathlib import Path
import os
import runpy
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
review = runpy.run_path(str(HERE / 'review.py'))


def main():
    system = os.environ['SystemRoot']
    env = dict(SystemRoot=system, PATH=str(Path(system) / 'System32'))
    with tempfile.TemporaryDirectory(prefix='a3-history-bench-') as name:
        work = Path(name)
        env.update(TEMP=str(work), TMP=str(work))
        review['build'](work, env, extra_defines=('A3_RAM_BENCH_IO',))
        commands = ['SEED ' + '01' * 16, 'BENCH 1', 'BENCH 10', 'BENCH 50', 'BENCH 100', 'BENCH 250', 'QUIT']
        run = subprocess.run([work / 'review_host.exe'], input=('\n'.join(commands) + '\n').encode('ascii'),
                             cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             timeout=240, check=True)
        report = run.stdout.decode('mbcs', 'replace')
        print('RAM FAT32 benchmark; 1536-byte A3S3 pages; warm sequential generations; one run per sample set.')
        print('Each sample is V1Save CPU time from clock(); remount_load_ms times boot/mount full-chain verification.')
        print('I/O counters cover only the V1Save batch; 512-byte sectors estimate FatFs traffic, not physical media writes.')
        print('Directory-entry counts come from f_opendir/f_readdir; free-cluster counts from f_getfree; neither is timed.')
        print('RAM-only run; no network, card, MCU, power-loss or hardware timing claim; one run per point.')
        print(report, end='')
        if report.count('BENCH samples=') != 5:
            raise SystemExit('missing benchmark sample')


if __name__ == '__main__':
    main()
