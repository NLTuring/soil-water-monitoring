"""Windows offline suite. No programming, COM ports, live media or production endpoints."""
import argparse
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
PY = [sys.executable, '-I', '-B', '-X', 'utf8']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--keil', action='store_true', help='also compare an existing uVision Rebuild image')
    options = parser.parse_args()
    stages = []
    for name, marker in [('integrated', '4 negative controls'), ('ui', 'archived 640x480 photos'),
                         ('camera', 'overflow/retry'), ('power', 'SOC unknown'), ('gps', '32 duplicates')]:
        stages.append((name, ['cmd.exe', '/d', '/c', str(Path('Tests', name+'.cmd'))], marker))
    stages += [('audit', PY + ['Tests/test_a2_audit.py', '-v'], 'OK'),
               ('bridge', ['node', '--test', 'Bridge/bridge.test.mjs'], 'pass 5'),
               ('release', PY + ['Tests/check_release.py'] + (['--keil'] if options.keil else []), 'PASS SHA256 manifest')]
    log = ROOT / 'Release' / 'A3_tests.log'
    with log.open('w', encoding='utf-8') as output:
        for name, argv, marker in stages:
            print('---', name, file=output, flush=True)
            r = subprocess.run(argv, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=150)
            text = '\n'.join(decode(s) for s in r.stdout.splitlines() if s.strip())
            print(text, file=output, flush=True)
            if r.returncode or marker not in text or 'Assertion failed' in text or 'Traceback (' in text:
                print(f'FAILED {name}: rc={r.returncode}, see {log}', flush=True)
                print(text[-1800:])
                return 1
            print('PASS', name, flush=True)
        print('PASS A3 local suite. Host fixtures only, no hardware or production verification.', file=output)
    return 0


def decode(line):
    try:
        return line.decode('utf-8')
    except UnicodeDecodeError:
        return line.decode('gbk', 'replace')


if __name__ == '__main__':
    sys.exit(main())
