"""Offline ARMCC5 cross-check for the R2 Keil target. Never invokes a downloader."""
import concurrent.futures
import argparse
import os
import tempfile
from pathlib import Path
import subprocess
import re
import xml.etree.ElementTree as ET

os.chdir(Path(__file__).resolve().parent)
bin_dir = Path(os.environ.get('ARMCC_BIN', 'C:/Keil_v5/ARM/ARMCC/bin'))
parser = argparse.ArgumentParser()
parser.add_argument('--site-link', action='store_true')
parser.add_argument('--keil-site', action='store_true')
parser.add_argument('--field-project', help='private field .uvprojx path; no HEX/download')
parser.add_argument('--keil-offline', action='store_true', help='RF-disabled local R2 target')
opts = parser.parse_args()
site = opts.site_link or opts.keil_site or opts.keil_offline or bool(opts.field_project)
project = Path(opts.field_project).resolve() if opts.field_project else Path('F407_Station_A3_R2_SITE_LINKTEST.uvprojx' if (opts.keil_site or opts.keil_offline) else 'F407_Station_A3_R2.uvprojx')
tree = ET.parse(project)
if opts.field_project:
    target = next(t for t in tree.findall('./Targets/Target') if t.findtext('TargetName') == 'F407_Station_A3_R2_FIELD_NOHEX')
elif opts.keil_site or opts.keil_offline:
    suffix = 'R2_OFFLINE_NOHEX' if opts.keil_offline else 'R2_SITE_LINKTEST_NOHEX'
    target = next(t for t in tree.findall('./Targets/Target') if t.findtext('TargetName','').endswith(suffix))
else:
    target = tree.find('./Targets/Target')
out = Path('Review_R2')
if opts.site_link:
    from site_link_check import configure
    out /= 'site_link_only'
    configure(target, out)
elif opts.keil_site:
    out = Path('Review_R2/keil_site_linktest')
elif opts.keil_offline:
    out = Path('Review_R2/keil_offline_local')
elif opts.field_project:
    out = project.parent / 'Review_ARMCC'
controls = target.find('.//Cads/VariousControls')
project_base = Path(project).resolve().parent
paths = [str((project_base / x).resolve()) for x in controls.findtext('IncludePath').split(';')]
files = [project_base / f.text for f in target.findall('.//FilePath')]
if (opts.keil_site or opts.keil_offline or opts.field_project) and {f.stem for f in files} & {'photo_receipt','photo_rx','media_v1'}:
    raise SystemExit('SITE_LINKTEST project still lists lab-only media sources')
for path in paths:
    if not Path(path).is_dir():
        raise SystemExit('Missing IncludePath: ' + path)
for source in files:
    if not source.is_file():
        raise SystemExit('Missing source: ' + str(source))
if len({s.stem.lower() for s in files}) != len(files):
    raise SystemExit('Duplicate object name')
out.mkdir(exist_ok=True)
flags = ['--c99', '--split_sections', '-O' + str(int(target.findtext('.//Cads/Optim')) - 1)]
flags += ['-D' + d for d in controls.findtext('Define').split(',')]
if opts.keil_site or opts.field_project:
    flags = [f for f in flags if f not in {'-DA3_BRIDGE_LAB','-DA3_FIXTURE'}]
flags += ['-I' + p for p in paths]
cpu = ['--cpu', 'Cortex-M4.fp']


def run(tool, args):
    cmd = [str(bin_dir / (tool + '.exe')), *map(str, args)]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if opts.field_project: return p.returncode, b'', b''
    return p.returncode, subprocess.list2cmdline(cmd).encode() + b'\n' + p.stdout, p.stdout


def compile_file(src):
    args = [*cpu, '-o', out / (src.stem + '.o'), src]
    if src.suffix.lower() == '.s':
        return run('armasm', args)
    return run('armcc', ['-c', *flags, *args])


with tempfile.TemporaryDirectory(dir=out) as temp, (out / 'armcc.log').open('wb') as log:
    def check(results):
        failed = 0
        for rc, record, messages in results:
            log.write(record)
            if messages:
                print(messages.decode(errors='replace'))
            failed += int(rc != 0)
        if failed:
            raise SystemExit(f'{failed} failed invocations')

    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        check(pool.map(compile_file, files))
    print(f'{len(paths)} include directories, {len(files)} objects OK')
    image = (Path(temp) if site else out) / 'SITE_LINKTEST_NOHEX.axf'
    check([run('armlink', [*cpu, '--scatter', target.findtext('.//ScatterFile'),
                           '--map', '--list', out / 'check.map', '--info', 'sizes,totals',
                           '-o', image,
                           *(out / (s.stem + '.o') for s in files)])])
    if site:
        data = image.read_bytes()
        if opts.keil_offline:
            expected=(b'ws_dev_offline',b'OFFLINE TEST',b'R2Flash_Attach')
            forbidden=(b'AT+MIPSTART=',b'AT+SSLMIPSTART=',b'AT+MCONFIG=')
        elif opts.field_project:
            app=(Path(paths[0])/'app_config.h').read_text(encoding='ascii')
            key_text = (Path(paths[0]) / 'station_key.h').read_text(encoding='ascii')
            password = re.search(r'#define CLOUD_MQTT_PASSWORD "([^\"]+)"', app).group(1).encode()
            key = bytes(map(int, re.search(r'a3_key\[32\]=\{([^}]+)', key_text).group(1).split(',')))
            epoch = bytes(map(int, re.search(r'R2_SITE_EPOCH \{([^}]+)', app).group(1).split(',')))
            ca = (Path(paths[0]) / 'r2x1.crt').read_text(encoding='ascii').encode('ascii')
            labels = ('device','ack topic','up topic','down topic','host','CA create AT','CA write AT',
                      'TLS connect AT','SSL config AT','CA filename','flash anchor','review policy',
                      'enrollment gate','CA PEM marker','CA certificate bytes','password','A3 key','site epoch')
            expected = tuple(zip(labels,(b'ws_dev_r2field01', b'r2lab/r2field01/ack', b'r2lab/r2field01/up',
                        b'r2lab/r2field01/down', b'mqtt.guangbozhan.club', b'AT+FSCREATE=',
                        b'AT+FSWRITE=', b'AT+SSLMIPSTART=', b'AT+SSLCFG=', b'r2x1.crt',
                        b'R2Flash_Attach', b'R2_Review', b'A3_R2_EnrollIfBlank',
                        b'-----BEGIN CERTIFICATE-----', ca, password, key, epoch)))
            forbidden = (b'ws_dev_demo', b'linktest.invalid', b'bridge.invalid', b'AT+MIPSTART=')
        else:
            expected = (b'ws_dev_linktest', b'r2lab/linktest/ack', b'r2lab/linktest/up',
                        b'r2lab/linktest/down', b'R2Flash_Attach', b'AT+SSLMIPSTART=', b'AT+SSLCFG=')
            forbidden = (b'ws_dev_demo', b'ws/test/', b'bridge.invalid', b'AT+MIPSTART=')
        if not opts.field_project:
            expected = tuple((str(i), v) for i,v in enumerate(expected))
        for label,value in expected:
            if value not in data:
                raise SystemExit('Missing expected private field component: '+label)
        if any(value in data for value in forbidden):
            raise SystemExit('Prohibited demo or cleartext fallback in field image')
    print('ARMCC link OK (offline check only, not UV4 Rebuild)')
