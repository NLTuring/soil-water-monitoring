"""Read back snapshots produced by the embedded code on a host-only FAT volume."""
from pathlib import Path
import json
import subprocess
import sys
import tempfile


def run(exe):
    with tempfile.TemporaryDirectory(prefix='a3-cross-') as tmp:
        for name in ('W2LOG', 'W2ACK'):
            (Path(tmp) / name).mkdir()
        subprocess.run([exe, '--fixture'], cwd=tmp, check=True, timeout=90)
        audit = Path(__file__).with_name('a2_audit.py')
        result = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', audit, tmp, '--check'],
                                encoding='utf-8', capture_output=True, timeout=30)
        expected = ('boots=3 records=87 utc_unset=0', 'seq_anomalies=0 interval_anomalies=0 clock_anomalies=0',
                    'batches=4 frozen=86 unsealed=1 pending=0 stored=86 valid=86 missing=0')
        if result.returncode != 3 or not all(x in result.stdout for x in expected):
            sys.exit(result.stdout + result.stderr + f'Unexpected audit status: {result.returncode}')
        print('PASS C FAT32 -> Python W2LOG/W2ACK: 3 boots, 87 rows, 86 stored in 4 batches, Q0 + 1 unsealed')
        history = Path(__file__).with_name('history_fixture.mjs')
        data = subprocess.check_output(['node', history, Path(tmp) / 'samples.jsonl'], timeout=30)
        dest = Path(tmp) / 'history.json'
        compare = [sys.executable, '-I', '-B', '-X', 'utf8', audit.with_name('compare_batch.py'),
                   tmp, dest, '--window']
        dest.write_bytes(data)
        subprocess.run(compare, timeout=30, check=True)
        for key, value in [('sampled_at', 0), ('temperature_c', 99), ('slot', 0), ('conflict', True)]:
            bad = json.loads(data)
            target = bad['batch'] if key == 'conflict' else bad['rows'][7]
            target[key] = value
            dest.write_text(json.dumps(bad), encoding='utf-8')
            check = subprocess.run(compare, timeout=30, capture_output=True, encoding='utf-8')
            if check.returncode != 1 or key not in check.stderr:
                sys.exit(f'Bad {key} not detected: {check.stderr}')
        print('PASS actual C frames -> in-memory Store -> C2 history: 40 rows, 4 negative controls')


if __name__ == '__main__':
    run(Path(sys.argv[1]).resolve(strict=True))
