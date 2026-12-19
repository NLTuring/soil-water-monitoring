"""ARMCC5 link-only check. Use r1's validated Keil list and scatter file.
No production settings, no hardware, no exported R2 image or permanent objects.
"""
from pathlib import Path
import hashlib
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
from check_release import project, ROOT, MDK, NAME

TOOLS = Path('C:/Keil_v5/ARM/ARMCC/bin')
LAB = ROOT / 'R2'


def run(tool, *args):
    result = subprocess.run([TOOLS / (tool+'.exe'), *args], cwd=MDK,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=90)
    if result.returncode or re.search(rb'\bwarning\b', result.stdout, re.I):
        print(result.stdout.decode('mbcs', 'replace')[-2000:])
        raise SystemExit(f'{tool} failed, exit {result.returncode}')
    return result.stdout


def build(work, budget):
    print(f"Photo response body budget = {budget} B")
    project()
    xml = ET.parse(MDK / (NAME+'.uvprojx'))
    controls = xml.find('.//Cads/VariousControls')
    includes = [LAB] + [(MDK / p).resolve() for p in controls.findtext('IncludePath').split(';')
                        if p and (MDK / p).resolve() != ROOT / 'Private']
    assert next(p for p in includes if (p/'app_config.h').exists()) == LAB
    defines = controls.findtext('Define').split(',') + ['A3_BRIDGE_LAB', 'A3_FIXTURE', 'A3_MEDIA_LAB',f'A3_RECEIPT_BYTES={budget}']
    cpu = ['--cpu', 'Cortex-M4.fp.sp']
    cflags = [*cpu, '--apcs=interwork', '--c99', '-g', '-O1', '--split_sections']
    for d in defines:
        cflags += ['-D', d]
    for inc in includes:
        cflags += ['-I', inc]
    replace = {'a3_app.c':None, 'a3_link.c':LAB/'control_v1.c', 'a3_camera.c':LAB/'a3_camera.c',
               'a3_state.c':LAB/'store_v1.c', 'a3_gps.c':LAB/'gps_v1.c'}
    sources = [(MDK / s.text).resolve() for s in xml.findall('.//Groups/Group/Files/File/FilePath')]
    sources = [replace.get(s.name, s) for s in sources] + [LAB/'photo_v1.c', LAB/'media_v1.c', LAB/'photo_receipt.c', LAB/'photo_rx.c']
    objects = []
    print(run('armcc','--vsn').decode('ascii','replace').splitlines()[1])
    for src in sources:
        if src is None:
            continue
        obj = work / (src.stem+'.o')
        assert not obj.exists()
        if src.suffix == '.s':
            run('armasm',*cpu,'--apcs=interwork','-g',src,'-o',obj)
        else:
            run('armcc',*cflags,'-c',src,'-o',obj)
        objects.append(obj)
    # Keep the dormant transport-independent photo functions for sizing;
    # there is intentionally no HTTP driver or automatic image publication.
    run('armlink',*cpu,'--strict','--scatter',MDK/'Station.sct','--map','--info=sizes',
        '--callgraph','--callgraph_file',work/'stack.htm','--list',work/'lab.map',
        '--keep=media_v1.o(*)','--keep=photo_v1.o(*)','--keep=photo_receipt.o(*)','--keep=photo_rx.o(*)','-o',work/'lab.axf',*objects)
    report=(work/'lab.map').read_text(encoding='ascii',errors='replace')
    for sym in ('V1Rx_Begin','V1Rx_Feed','V1Rx_End','V1Rx_Poll','V1Receipt_EndError','V1Receipt_Begin','V1Receipt_Feed','V1Receipt_End','V1Media_Next','V1Media_Reply','V1Media_Enable','A3PhotoV1_Step','A3PhotoV1_Reply','A3Link_Input','V1Save','V1Load','UART4_IRQHandler','USART2_IRQHandler'):
        assert re.search(r'\bi\.'+sym+r'\s',report), sym
    sizes = {}
    for name,base,limit in [('ER_LAB',0x08000000,16),('ER_APP',0x08020000,384*1024),
                           ('RW_CCM',0x10000000,65536),('RW_STACK',0x2001c000,16384),
                           ('RW_CAMERA',0x20000000,108*1024)]:
        m=re.search(r'Execution Region '+name+r' \(Base: (0x[\da-fA-F]+), Size: (0x[\da-fA-F]+)',report)
        size=int(m[2],16)
        assert int(m[1],16)==base and 0<size<=limit
        sizes[name] = size
        print(name, size,'of',limit,'free',limit-size)
    for line in report.splitlines():
        if 'Total ROM Size' in line or 'Total RW  Size' in line or line.strip().endswith((' photo_v1.o',' media_v1.o',' photo_receipt.o',' photo_rx.o')) and '0x' not in line:
            print(line.strip())
    graph=(work/'stack.htm').read_text(encoding='ascii',errors='replace')
    print(re.search(r'Maximum Stack Usage = [^<]+',graph)[0])
    for symbol in ('V1Receipt_Begin', 'V1Receipt_Feed', 'V1Receipt_End', 'V1Receipt_EndError', 'V1Rx_Begin', 'V1Rx_Feed', 'V1Rx_End', 'V1Rx_Poll', 'V1Media_Reply'):
        # Limit the match to this function. Leaf entries may omit [Stack].
        entry = graph.split('</a>'+symbol+'</STRONG>', 1)[1].split('<P><STRONG>', 1)[0]
        own = re.search(r'Stack size (\d+) bytes', entry)[1]
        depth = re.search(r'Max Depth = ([^<\r\n]+)', entry)
        print(symbol, 'frame', own, 'bytes, max depth', depth[1] if depth else 'not listed')
    print('PASS ARMCC5 control rc1 + photo core + receipt + RX, lab identity, no HEX, no flash, 0 warnings')
    return sizes['RW_CCM']


if __name__=='__main__':
    release=ROOT/'Release'/(NAME+'.hex')
    before=hashlib.sha256(release.read_bytes()).hexdigest()
    assert before=='d9386fa0ba6994c7b31f92348ef0aa0ec81d5aa254317e74bf84819b7393e5d6'
    usage = []
    for budget in (768, 1024):
        with tempfile.TemporaryDirectory(prefix='a3-v1-arm-') as temp:
            usage.append(build(Path(temp), budget))
    assert usage[1] - usage[0] == 256
    print('PASS 768 -> 1024: exactly 256 B more CCM')
    assert before==hashlib.sha256(release.read_bytes()).hexdigest()
    print('PASS r1 HEX unchanged',before[:12])
