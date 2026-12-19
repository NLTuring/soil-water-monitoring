"""Host-only J2 release checks. Never accesses a camera, card, or ST-Link.
Run with Python 3 on the ARMCC5/VS2022 build host after build.ps1.
The JPEG fixtures test only jpeg_locate(); they are not captured images.
"""
from pathlib import Path
import ctypes as C
import hashlib
import os
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET

root = Path(__file__).resolve().parents[1]
out = root / 'Release'
name = 'F407_Camera_J2'
mdk = root / 'MDK-ARM'
proj = ET.parse(mdk / (name+'_Validation.uvprojx'))
opt = ET.parse(mdk / (name+'_Validation.uvoptx'))
assert proj.findtext('.//UseTargetDll') == '1' and proj.findtext('.//UseExternalTool') == '0'
assert proj.findtext('.//DriverSelection') == '4107' and opt.findtext('.//uTrg') == '1'
assert proj.findtext('.//Flash2') == opt.findtext('.//pMon') == r'STLink\ST-LINKIII-KEIL_SWO.dll'
assert any('SW-DP' in (n.text or '') and 'STM32F4xx_512.FLM' in n.text for n in opt.iter('Name'))
for f in (mdk/(name+'_Validation.uvprojx'), mdk/(name+'_Validation.uvoptx')):
    assert not re.search(r'ULINK|UL2', f.read_text(encoding='utf-8'), re.I), f
print('ST-Link only (no ULINK/UL2); Debug pMon and Flash2 both ST-LINKIII-KEIL_SWO, SW-DP, STM32F4xx_512.FLM')

# J2 register policy, checked on the release sources.
src_main = (root/'Src'/'main.c').read_text(encoding='utf-8')
profile = (root/'Src'/'ov5640_profile.h').read_text(encoding='utf-8')
writes = re.findall(r'write_reg\(\s*(0x[0-9a-fA-F]+)\s*,\s*(0x[0-9a-fA-F]+|\d+)\s*\)', src_main)
assert [v for r, v in writes if int(r,16) == 0x503d] == ['0x00'], 'test pattern must be written 0x00 once'
assert not any(int(r,16) in (0x3820,0x3821,0x3503,0x3406,0x4741) for r, v in writes), 'orientation only via rmw'
vga = profile[profile.index('st_sxga_jpeg'):]
vga = {int(r,16): int(v,16) for r, v in re.findall(r'\{(0x[0-9a-fA-F]{4}),(0x[0-9a-fA-F]{2})\}', vga)}
assert vga == {0x3808:0x05,0x3809:0x00,0x380a:0x03,0x380b:0xc0,0x4300:0x30,0x501f:0x00,0x4713:0x03,0x4740:0x22}, vga
assert 'rmw(0x3821,0x00,0x20)' in src_main and 'rmw(0x3002,0x1c,0x00)' in src_main and 'rmw(0x3006,0x00,0x28)' in src_main
assert 'rmw(0x3820,0x00,0x06)' in src_main and 'rmw(0x3821,0x06,0x00)' in src_main
checks = src_main[src_main.index('static const RegVal checks[]'):]
checks = checks[:checks.index('};')]
chk = {int(r,16): int(v,16) for r, v in re.findall(r'\{(0x[0-9a-fA-F]+),(0x[0-9a-fA-F]+|\d+)\}', checks)}
assert chk[0x3820] == 0x06 and chk[0x3821] == 0x20 and chk[0x3808] == 0x05 and chk[0x3809] == 0x00 and chk[0x380a] == 0x03 and chk[0x380b] == 0xc0
assert chk[0x4300] == 0x30 and chk[0x4713] == 0x03 and chk[0x3824] == 0x04 and chk[0x460c] == 0x23
assert chk[0x4407] == 0x0c and 'qs_levels[] = {0x0c, 0x08, 0x06, 0x04}' in src_main and 'QS_DEFAULT 0U' in src_main
assert 'write_reg(0x4407,qs_levels[QS_DEFAULT])' in src_main and 'r=read_reg(0x4407)' in src_main
assert 'DCMI_CR_JPEG' in src_main and 'JPEG_BUF_WORDS 30720U' in src_main
# r2: TCIF must not be sampled after clearing EN (clearing EN sets TCIF on F4).
snap = src_main[src_main.index('static int snapshot('):src_main.index('static FATFS fs;')]
after = snap[snap.index('S->CR&=~DMA_SxCR_EN; t=HAL_GetTick()'):]
after = after[:after.index('ok=!timeout')]
assert 'DMA2->LISR&DMERR' in after and 'DMA2->LISR&DMFLAGS' not in after, 'TCIF read after DMA disable'
assert 'J2 1280x960' in src_main
assert 'SETTLE_MS 3000U' in src_main and 'MAX_SHOTS 30U' in src_main and 'FA_WRITE|FA_CREATE_NEW' in src_main
print('Registers: 1280x960, JPEG 4300=30 501F=00 4713=03; 3821[5]/3002/3006 rmw; 3820=06 3821=20 (FLIP); PCLK 3824=04 460C=23 unchanged')
for line in (out/(name+'_SHA256SUMS.txt')).read_text().splitlines():
    digest, path = line.split('  ', 1)
    assert hashlib.sha256((root/path).read_bytes()).hexdigest().upper() == digest, path
print('Manifest OK')

def symbol(text, key):
    return int(re.search(r'^\s*\d+\s+'+key+r'\s+(0x\w+)',text,re.M)[1],16)
axf = subprocess.check_output([r'C:\Keil_v5\ARM\ARMCC\bin\fromelf.exe','--text','-s',out/(name+'.axf')],encoding='mbcs',errors='replace')
base = symbol(axf,'frame'); end = base+32+122880+32
assert 0x20000000 <= base < end <= 0x20020000 and base%4 == 0
sp = symbol(axf,'__initial_sp'); assert 0x10000000 < sp <= 0x10010000, hex(sp)  # stack in CCM
assert 0x10000000 <= symbol(axf,'Stack_Mem') < sp and 0x10000000 <= symbol(axf,'Heap_Mem') < 0x10010000
img = {}; bank = 0; eof = False
for line in (out/(name+'.hex')).read_text().splitlines():
    assert line.startswith(':') and not eof
    b = bytes.fromhex(line[1:]); assert len(b)==b[0]+5 and sum(b)%256==0
    addr, kind = int.from_bytes(b[1:3],'big'), b[3]; data=b[4:-1]
    if kind==4: bank=int.from_bytes(data,'big')<<16
    elif kind==0:
        for i, val in enumerate(data):
            k=bank+addr+i; assert 0x08000000<=k<0x08080000 and k not in img; img[k]=val
    elif kind==1: eof=True
    else: assert kind==5
assert eof
for i,key in [(0,'__initial_sp'),(1,'Reset_Handler'),(15,'SysTick_Handler')]:
    addr=0x08000000+i*4
    assert int.from_bytes(bytes(img[addr+j] for j in range(4)),'little') == symbol(axf,key)
print(f'HEX checksums, flash range and MSP/Reset/SysTick vectors OK; JPEG buffer 0x{base+32:08X}..0x{end-33:08X} (122880 B) in normal SRAM; stack/heap in CCM')

def seg(marker, body):
    return bytes([0xFF, marker]) + (len(body)+2).to_bytes(2,'big') + body
def fixture(scan, pre=b'', post=b'\x00\x00\x00'):
    hdr = (seg(0xE0, b'JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00') +
           seg(0xDB, b'\x00' + bytes([0xFF, 0xD9]) + bytes(62)) +   # FF D9 inside a table must not end the image
           seg(0xC0, b'\x08\x01\xe0\x02\x80\x03\x01\x22\x00\x02\x11\x01\x03\x11\x01') +
           seg(0xC4, b'\x00' + bytes(16)) + seg(0xDA, b'\x03\x01\x00\x02\x11\x03\x11\x00\x3f\x00'))
    jpg = b'\xFF\xD8' + hdr + scan + b'\xFF\xD9'
    return pre + jpg + post, len(pre), len(jpg)

with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp); src = root/'Src'
    vc = Path(os.environ['ProgramFiles'])/'Microsoft Visual Studio/2022/Community/VC/Auxiliary/Build/vcvars64.bat'
    # Compile the actual release jpeg_locate and CRC. Do not compile or invoke the camera application.
    cmd = f'call "{vc}" >nul && cl /nologo /O2 /WX /LD "{src / "jpeg_find.c"}" "{src / "tf_logic.c"}" /link /OUT:jpeg.dll /EXPORT:jpeg_locate /EXPORT:TF_Crc32Update'
    subprocess.run(cmd,cwd=tmp,shell=True,check=True)
    dll = C.CDLL(str(tmp/'jpeg.dll')); u32 = C.c_uint32
    dll.jpeg_locate.argtypes = [C.c_char_p, u32, C.POINTER(u32), C.POINTER(u32)]
    def locate(buf):
        s, n = u32(0), u32(0); r = dll.jpeg_locate(buf, len(buf), C.byref(s), C.byref(n)); return r, s.value, n.value
    scan = bytes((i*37+11)%255 for i in range(5000)) + b'\xFF\x00\x12\xFF\xD3\x45\xFF\xFF\x00\x77'
    buf, s0, n0 = fixture(scan)
    assert locate(buf) == (0, s0, n0), locate(buf)
    buf, s0, n0 = fixture(scan, pre=b'\x00'*13)                 # leading idle bytes before SOI
    assert locate(buf) == (0, s0, n0)
    assert buf[s0:s0+2] == b'\xFF\xD8' and buf[s0+n0-2:s0+n0] == b'\xFF\xD9'
    full, _, n0 = fixture(scan, post=b'')
    assert locate(full[:-1])[0] == 3                            # truncated: no EOI -> rejected
    assert locate(full[:-200])[0] == 3
    assert locate(b'\x00'*2048)[0] == 1                         # no SOI
    assert locate(b'\xFF\xD8\x12\x34' + bytes(100))[0] == 2     # garbage after SOI
    bad = full.replace(b'\xFF\x00\x12', b'\xFF\xC4\x12', 1)     # foreign marker in scan
    assert locate(bad)[0] == 4
    two, s0, n0 = fixture(scan, post=b'\xFF\xD8\x01\x02\xFF\xD9')  # only the first image is taken
    assert locate(two) == (0, s0, n0)
    import _ctypes
    _ctypes.FreeLibrary(dll._handle)
print('Native jpeg_locate: SOI offset, segment skip (FFD9 in table ignored), stuffing/RST, truncation, no-SOI, bad header/scan OK (fixtures only, no captures)')
