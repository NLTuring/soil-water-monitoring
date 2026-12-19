"""Run python -I -B Tests/Next/arm.py from StationA3. Link only.

Temporary ARMCC5 build for the isolated permit / A3S3 candidate. The
trusted-anchor callbacks, review entry and HTTP transport have no physical
provider in this test. Keep the complete modules for conservative sizing.
"""
from hashlib import sha256
from pathlib import Path
import re
import sys
import tempfile
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from check_release import MDK, NAME, ROOT, parse_hex, project
from r2_arm import LAB, run  # Same compiler, timeout and warning checks as rc1.

NEXT = LAB / 'Next'
RELEASE = ROOT / 'Release' / (NAME + '.hex')
EXPECTED = 'd9386fa0ba6994c7b31f92348ef0aa0ec81d5aa254317e74bf84819b7393e5d6'
CPU = ('--cpu', 'Cortex-M4.fp.sp')
STACK = 16 * 1024
PHOTO = ('photo_v1', 'media_v1', 'photo_receipt', 'photo_rx')
CANDIDATE = ('control', 'store', 'gps', 'invariants')
REQUIRED = {
    'control': ('A3Link_Input', 'R2_Review', 'R2_Admit', 'R2_SaveObs'),
    'gps': ('R2_GPSStart', 'R2_ObsValid', 'R2_ObsStep', 'A3GPS_Ack', 'A3GPS_Next'),
    'store': ('V1Load', 'V1Save', 'R2_SetAnchor', 'R2_Create', 'R2_Check'),
    'invariants': ('R2_Transition', 'R2_Valid'),
    'photo_rx': ('V1Rx_Begin', 'V1Rx_Feed', 'V1Rx_End', 'V1Rx_Poll'),
    'photo_receipt': ('V1Receipt_Begin', 'V1Receipt_Feed', 'V1Receipt_End', 'V1Receipt_EndError'),
    'media_v1': ('V1Media_Next', 'V1Media_Reply', 'V1Media_Enable'),
    'photo_v1': ('A3PhotoV1_Step', 'A3PhotoV1_Reply'),
    'a2_air': ('UART4_IRQHandler',),
    'station_probe': ('USART2_IRQHandler',),
}


def inputs():
    xml = ET.parse(MDK / (NAME + '.uvprojx'))
    controls = xml.find('.//Cads/VariousControls')
    includes = [NEXT, LAB]
    for part in controls.findtext('IncludePath').split(';'):
        if part and 'private' not in Path(part).as_posix().lower().split('/'):
            includes.append((MDK / part).resolve())
    assert all('private' not in p.as_posix().lower().split('/') for p in includes)
    for header, required in (('app_config.h', LAB), ('control_v1.h', NEXT), ('store.h', NEXT), ('gps.h', NEXT)):
        assert next(p for p in includes if (p / header).is_file()) == required, header
    defines = controls.findtext('Define').split(',') + ['A3_BRIDGE_LAB', 'A3_FIXTURE', 'A3_MEDIA_LAB']
    assert 'R2_SHA_ONLY' not in defines
    # control.c includes R2/a3_app.c and thus the r1 application. gps.c
    # includes gnss_g2.c. Neither gets a second translation unit.
    replace = {'a3_link.c': NEXT / 'control.c', 'a3_state.c': NEXT / 'store.c',
               'a3_gps.c': NEXT / 'gps.c', 'a3_camera.c': LAB / 'a3_camera.c'}
    base = [(MDK / p.text).resolve() for p in xml.findall('.//Groups/Group/Files/File/FilePath')]
    sources = [replace.get(p.name, p) for p in base if p.name != 'a3_app.c']
    sources += [NEXT / 'invariants.c', *(LAB / (name + '.c') for name in PHOTO)]
    assert len(sources) == len({p.stem.lower() for p in sources}) == len(base) + 4
    assert {p.stem for p in sources if p.parent == NEXT} == set(CANDIDATE)
    assert {p.stem for p in sources if p.parent == LAB} == {'a3_camera', *PHOTO}
    assert not {'gnss_g2', 'a3_state', 'a3_app', 'a3_link', 'a3_gps'} & {p.stem for p in sources}
    for src in sources:
        assert 'private' not in src.as_posix().lower().split('/') and src.is_file(), src
    print('PASS isolated source list,', len(sources), 'objects, R2/Next first, R2 app_config.h, no Private include')
    return includes, defines, sources


def link(work, budget, includes, defines, sources):
    print('Photo response body budget =', budget, 'B')
    flags = [*CPU, '--apcs=interwork', '--c99', '-g', '-O1', '--split_sections']
    for define in [*defines, f'A3_RECEIPT_BYTES={budget}']:
        flags += ['-D', define]
    for path in includes:
        flags += ['-I', path]
    objects = []
    for src in sources:
        obj = work / (src.stem + '.o')
        if src.suffix.lower() == '.s':
            run('armasm', *CPU, '--apcs=interwork', '-g', src, '-o', obj)
        else:
            assert src.suffix.lower() == '.c'
            run('armcc', *flags, '-c', src, '-o', obj)
        objects.append(obj)
    keep = [f'--keep={name}.o(*)' for name in CANDIDATE + PHOTO]
    run('armlink', *CPU, '--strict', '--scatter', MDK / 'Station.sct', '--map', '--info=sizes',
        '--callgraph', '--callgraph_file', work / 'stack.htm', '--list', work / 'next.map',
        *keep, '-o', work / 'next.axf', *objects)
    assert not list(work.rglob('*.hex'))


def memory(report):
    # Match actual allocated sections and owning objects, excluding discarded
    # sections, cross-reference lists and similarly named symbols.
    code = dict(re.findall(r'^\s*0x[\da-fA-F]+\s+0x[\da-fA-F]+\s+Code\s+RO\s+\d+\s+'
                           r'i\.(\w+)\s+(\w+)\.o\s*$', report, re.M))
    for owner, symbols in REQUIRED.items():
        for symbol in symbols:
            assert code.get(symbol) == owner, (symbol, code.get(symbol), owner)
        print('PASS', owner + '.o', *symbols)
    usage = {}
    for name, base, limit in [('ER_LAB', 0x08000000, 16), ('ER_APP', 0x08020000, 384 * 1024),
                              ('RW_CCM', 0x10000000, 65536), ('RW_STACK', 0x2001c000, STACK),
                              ('RW_CAMERA', 0x20000000, 108 * 1024)]:
        m = re.search(r'Execution Region ' + name + r' \(Base: (0x[\da-fA-F]+), Size: (0x[\da-fA-F]+)', report)
        assert m and int(m[1], 16) == base, name
        size = usage[name] = int(m[2], 16)
        assert 0 < size <= limit, (name, size)
        if name in ('ER_LAB', 'RW_STACK', 'RW_CAMERA'):
            assert size == limit
            print(name, 'reserved', size, 'B')
        else:
            print(name, size, 'of', limit, 'free', limit - size)
    for line in report.splitlines():
        if ('Total ROM Size' in line or 'Total RW  Size' in line or
                (re.match(r'^\s*\d+\s+\d+', line) and
                 line.endswith(tuple(' ' + name + '.o' for name in CANDIDATE + PHOTO)))):
            print(line.strip())
    return usage['RW_CCM']


def stack(graph):
    summary = re.search(r'Maximum Stack Usage =\s*(\d+) bytes[^<]*', graph)
    chain = re.search(r'Call chain for Maximum Stack Depth:</H3>\s*([^<]+)', graph)
    assert summary and chain
    print(summary[0])
    print('Deepest chain', chain[1].strip().replace('&rArr;', '->'))
    # Include retained entry points that are not reached from main.
    known = max([int(summary[1]), *(int(s) for s in re.findall(r'Max Depth = (\d+)', graph))])
    print('Max known depth across listed paths', known, 'of', STACK, 'B')
    assert 0 < known < STACK
    for owner in CANDIDATE + PHOTO:
        for symbol in REQUIRED[owner]:
            entry = graph.split('</a>' + symbol + '</STRONG>', 1)[1].split('<P><STRONG>', 1)[0]
            own = re.search(r'Stack size (\d+) bytes', entry)
            depth = re.search(r'Max Depth = ([^<\r\n]+)', entry)
            assert own, symbol
            print(symbol, 'frame', own[1], 'B, max depth', depth[1] if depth else 'not listed')
    print('LIMIT Unknown paths, callback implementations and interrupt nesting require separate measurement.')


def main():
    project()
    assert sha256(RELEASE.read_bytes()).hexdigest() == EXPECTED
    parse_hex(RELEASE)
    config = inputs()
    compiler = run('armcc', '--vsn').decode('ascii', 'replace')
    assert 'ARM Compiler 5.' in compiler
    print(next(line for line in compiler.splitlines() if 'ARM Compiler 5.' in line))
    used = []
    for budget in (768, 1024):
        with tempfile.TemporaryDirectory(prefix='a3-next-arm-') as work:
            folder = Path(work)
            link(folder, budget, *config)
            used.append(memory((folder / 'next.map').read_text('ascii', errors='replace')))
            stack((folder / 'stack.htm').read_text('ascii', errors='replace'))
        assert not folder.exists()
        print('PASS temporary ARMCC5 link, 0 warnings, no R2 HEX, no flash')
    assert used[1] - used[0] == 256
    print('PASS 768 -> 1024 uses exactly 256 B more CCM')
    project()
    assert sha256(RELEASE.read_bytes()).hexdigest() == EXPECTED
    print('PASS r1 HEX unchanged', EXPECTED.upper())
    print('LIMIT Lab station, anchor callbacks and HTTP transport not provisioned on hardware.')


if __name__ == '__main__':
    main()
