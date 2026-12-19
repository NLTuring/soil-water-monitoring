"""Host-only C3 release checks. Never accesses a camera, card, or ST-Link.
Run with Python 3 on the ARMCC5/VS2022 build host after build.ps1.
The numbered pixel fixture tests only the encoder; it is not a captured image.
"""
from pathlib import Path
import ctypes as C
import hashlib
import os
import re
import struct
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zlib

root = Path(__file__).resolve().parents[1]
out = root / 'Release'
name = 'F407_Camera_C3'
mdk = root / 'MDK-ARM'
proj = ET.parse(mdk / (name+'_Validation.uvprojx'))
opt = ET.parse(mdk / (name+'_Validation.uvoptx'))
assert proj.findtext('.//UseTargetDll') == '1' and proj.findtext('.//UseExternalTool') == '0'
assert proj.findtext('.//DriverSelection') == '4107' and opt.findtext('.//uTrg') == '1'
assert proj.findtext('.//Flash2') == opt.findtext('.//pMon') == r'STLink\ST-LINKIII-KEIL_SWO.dll'
assert any('SW-DP' in (n.text or '') and 'STM32F4xx_512.FLM' in n.text for n in opt.iter('Name'))
for line in (out/(name+'_SHA256SUMS.txt')).read_text().splitlines():
    digest, path = line.split('  ', 1)
    assert hashlib.sha256((root/path).read_bytes()).hexdigest().upper() == digest, path
print('Manifest and ST-Link debug/flash SWD options OK')

def symbol(text, key):
    return int(re.search(r'^\s*\d+\s+'+key+r'\s+(0x\w+)',text,re.M)[1],16)
axf = subprocess.check_output([r'C:\Keil_v5\ARM\ARMCC\bin\fromelf.exe','--text','-s',out/(name+'.axf')],encoding='mbcs',errors='replace')
base = symbol(axf,'frame'); end = base+32+38400+32
assert 0x20000000 <= base < end <= 0x20020000 and base%4 == 0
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
print(f'HEX checksums, flash range and MSP/Reset/SysTick vectors OK; DMA payload 0x{base+32:08X}..0x{end-33:08X} inclusive')

with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp); src = root/'Src'
    vc = Path(os.environ['ProgramFiles'])/'Microsoft Visual Studio/2022/Community/VC/Auxiliary/Build/vcvars64.bat'
    # Compile the actual release encoder and CRC functions. Do not compile or invoke the camera application.
    cmd = f'call "{vc}" >nul && cl /nologo /O2 /WX /LD "{src / "c3_image.c"}" "{src / "tf_logic.c"}" /link /OUT:encoder.dll /EXPORT:bmp_header /EXPORT:bmp_row /EXPORT:TF_Crc32Update'
    subprocess.run(cmd,cwd=tmp,shell=True,check=True)
    dll = C.CDLL(str(tmp/'encoder.dll')); u8=C.c_uint8; ptr=C.POINTER(u8)
    dll.bmp_row.argtypes=[ptr,ptr,C.c_uint]; dll.bmp_header.argtypes=[ptr]; dll.TF_Crc32Update.argtypes=[C.c_uint32,ptr,C.c_size_t]; dll.TF_Crc32Update.restype=C.c_uint32
    w,h=160,120; raw=(u8*(w*h*2))(); hdr=(u8*54)(); row=(u8*(w*3))(); vals=[(i*7919+317)&65535 for i in range(w*h)]
    for i,v in enumerate(vals): raw[2*i]=v&255; raw[2*i+1]=v>>8
    dll.bmp_header(hdr); bmp=bytearray(hdr); crc=dll.TF_Crc32Update(0xffffffff,hdr,len(hdr))
    fh=struct.unpack('<2sIHHI',bmp[:14]); dib=struct.unpack('<IiiHHIIiiII',bmp[14:])
    assert fh==(b'BM',57654,0,0,54) and dib==(40,w,h,1,24,0,57600,0,0,0,0)
    for y in range(h):
        dll.bmp_row(row,raw,y); bmp.extend(row); crc=dll.TF_Crc32Update(crc,row,len(row))
    for y in range(h):
        for x in range(w):
            v=vals[y*w+x]; r=(v>>11)&31; g=(v>>5)&63; b=v&31; i=54+((h-1-y)*w+x)*3
            assert bmp[i:i+3]==bytes([b*8+b//4,g*4+g//16,r*8+r//4]);
    assert len(bmp)==57654 and zlib.crc32(bmp)==(crc^0xffffffff)
    import _ctypes
    _ctypes.FreeLibrary(dll._handle)  # release Windows mapping before deleting temp artifacts
print('Native encoder: BMP header, 19200 pixel positions/channels and full-file CRC OK (fixture only, no captures)')
