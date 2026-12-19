"""Offline whitelist for the sixth cloud/device exchange. Never run test/ as a suite."""
from pathlib import Path
from hashlib import sha256
import json
import subprocess
import sys
import tempfile

APP = Path(__file__).resolve().parents[1]
RECORDS = APP.parents[1] / '验证记录'
CORE = ('gnss-selection selection-queue gnss-reconcile gnss-permit-model gnss-wire-model '
        'gnss-observation gnss-observations permit-recovery location-order location-recovery '
        'photo-response analytics r2-control r2-ready r2-web')
COMPAT = 'soil history stations map-tianditu'
PATTERN = ('^(S1 (rejects|freezes|40|rolls)|C2 (pre-S1|snapshot|observations|week)|'
           'optional web roles|all MQTT namespaces|only metadata is editable|map key is optional)')
FILES = 'permit-process r2-unknown-media photo-resume-model photo-receipt-vectors photo-store r2-joint-backup c0-backup'
READ = ['--permission', '--allow-fs-read=*']
LOCAL = READ + ['--allow-fs-write=*']
TEST = LOCAL + ['--test', '--test-isolation=none', '--test-reporter=spec']


def execute(args):
    return subprocess.run(['node', *args], cwd=APP, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240)


def report(directory, version, name, args, separate=False):
    command = 'node ' + ' '.join("'" + v + "'" if any(ch in v for ch in '* |()') else v for v in args)
    run = execute(args)
    data = run.stderr if separate else run.stdout + run.stderr
    with (directory / name).open('x', encoding='utf-8', newline='\n') as stream:
        print(version, command, sep='\n', file=stream)
        for line in data.splitlines():
            try:
                print(line.decode('utf-8'), file=stream)
            except UnicodeDecodeError:
                print(line.decode('gb18030', errors='replace'), file=stream)
        print('exit', run.returncode, file=stream)
    print(name, 'exit', run.returncode, flush=True)
    run.check_returncode()


def suite(directory, version, name, args, tests):
    report(directory, version, name, [*args, *(f'test/{n}.test.js' for n in tests.split())])


def verify(directory):
    version = execute(['-p', 'process.version + " " + process.platform'])
    version.check_returncode()
    version = version.stdout.decode().strip()
    print(directory, version, flush=True)
    with (directory / 'vectors.txt').open('x', encoding='utf-8') as stream:
        for name, round_no in [('gnss-wire-vectors', '四'), ('photo-response-bounds', '四'),
                               ('gnss-selection-vectors', '五')]:
            expected = RECORDS / f'云端_R2_第{round_no}次联调_20261216' / (name + '.json')
            proc = execute(READ + [f'tools/{name}.mjs'])
            proc.check_returncode()
            if proc.stdout != expected.read_bytes():
                raise ValueError(f'Changed historical fixture {name}')
            print('PASS', name, len(proc.stdout), sha256(proc.stdout).hexdigest(), file=stream)
    # Python compiles the C fixture in a disposable directory. Node gets only
    # the child-process permission needed for that stdin/stdout bridge.
    report(directory, version, 'pipe.log', LOCAL + ['--allow-child-process', 'tools/r2-next-pipe.mjs', str(directory)], True)
    results = json.loads((directory / 'pipe.json').read_bytes())['results']
    print('C pipe:', len(results), 'cases,', sum(len(item['frames']) for item in results), 'control frames', flush=True)
    suite(directory, version, 'offline-core.txt', TEST, CORE)
    suite(directory, version, 'offline-compat.txt', TEST + ['--test-name-pattern=' + PATTERN], COMPAT)
    # The synthetic file/backup tests need fsync, local workers and CLI children.
    suite(directory, version, 'offline-files.txt', ['--test', '--test-concurrency=1', '--test-reporter=spec'], FILES)


if __name__ == '__main__':
    if len(sys.argv) > 2:
        raise SystemExit('Expected at most one new output directory')
    if len(sys.argv) == 2:
        output = Path(sys.argv[1]).resolve()
        output.mkdir(exist_ok=False)
    else:
        output = Path(tempfile.mkdtemp(prefix='ws-next-verify-'))
    verify(output)
