"""Build isolated device C, memory FAT, real decoder and G2 collector. No socket API."""
from pathlib import Path
import os
import sys
import subprocess
import tempfile

root = Path(__file__).resolve().parents[2]
vc = Path(os.environ['ProgramFiles'])/'Microsoft Visual Studio/2022/Community/VC/Auxiliary/Build/vcvars64.bat'
site = sys.argv[1:] in (['--site-mount'],['--field-register'])
fieldsite = sys.argv[1:] == ['--field-register']
if site:
    import xml.etree.ElementTree as ET
    mdk = root / 'R2/MDK-ARM'
    sys.path.insert(0, str(mdk))
    from site_link_check import configure
    from site_enroll import make_package
    if fieldsite:
        from import_device_bundle import load_bundle
        bundle,key,epoch,ca,bundle_digest=load_bundle('C:/Users/17922/.zcode/private/r2-public/device.json')
        device=bundle['device_id'];generation=bundle['review_generation'];mask=bundle['review_mask']
    else:
        device='ws_dev_linktest';key=bytes(range(1,33));epoch=bytes(range(1,17));generation=1;mask=3
    files, sector7, site_header, station_header, manifest = make_package(device,key,epoch,generation,mask)
    data = b'N'
else:
    data = subprocess.check_output(['python','-I','-B','Tests/Next/wire_input.py'],cwd=root)
tf = '../../F407_TF_Validation'
env = dict(os.environ,CL='',_CL_='',LINK='',_LINK_='')
with tempfile.TemporaryDirectory(prefix='a3s3-') as work:
    flags = ('/nologo /std:c11 /O2 /W3 /WX /TC /DA3_FIXTURE /DA3_BRIDGE_LAB /UNDEBUG /D_CRT_SECURE_NO_WARNINGS '
             '/FIhal_host_stub.h /IR2/Next /IR2 /IInc /IVendor /I../StationA2/Inc /I../Station/Inc '
             '/I../Station/Tests /I../Tests/Cloud_R8_host /I../Core/Inc '
             f'/I{tf}/Core/Inc /I{tf}/Middlewares/FatFs '
             '/DA3_MEDIA_LAB Tests/Next/control_host.c R2/Next/store.c R2/Next/gps.c R2/Next/invariants.c '
             'R2/media_v1.c R2/photo_v1.c '
             f'Src/a3_codec.c Vendor/monocypher.c {tf}/Core/Src/tf_logic.c {tf}/Middlewares/FatFs/ff.c')
    if site:
        if fieldsite:
            import shutil
            private=Path('C:/Users/17922/.zcode/private/r2-public/R2_FIELD_R2FIELD01_BUILD6')
            shutil.copyfile(private/'app_config.h',Path(work)/'app_config.h')
            shutil.copyfile(private/'station_key.h',Path(work)/'station_key.h')
        else:
            configure(ET.parse(mdk/'F407_Station_A3_R2.uvprojx').find('./Targets/Target'), Path(work))
        flags = flags.replace('/DA3_FIXTURE /DA3_BRIDGE_LAB', f'/I"{work}" /ITests /DA3_R2_SITE /DA3_FLASH_BOARD=1 /DA3_R2_ENROLLMENT=1')
        flags = flags.replace('/DA3_MEDIA_LAB Tests/Next/control_host.c', 'Tests/Next/site_mount.c')
        flags = flags.replace('R2/media_v1.c R2/photo_v1.c', 'R2/Next/flash_anchor.c Tests/Next/site_camera.c ../../F407_Camera_J2_Validation/Src/jpeg_find.c')
    build = (f'cmd.exe /d /c call "{vc}" >nul && cl.exe {flags} '
             f'/Fo"{work}\\\\" /Fe"{work}\\run.exe" /link /WX /INCREMENTAL:NO')
    subprocess.run(build,check=True,cwd=root,env=env,timeout=90)
    subprocess.run([Path(work)/'run.exe'],input=data,cwd=work,check=True,timeout=150)
    if site:
        for mode in (b'D',):
            subprocess.run([Path(work)/'run.exe'],input=mode,cwd=work,check=True,timeout=20)
        for epoch_bytes, gen, review in [(bytes.fromhex('aa'*16),generation,mask), (epoch, generation+1,mask), (epoch,generation,1 if mask==3 else 3)]:
            wrong, wrong_sector, _, _, _ = make_package(device, key, epoch_bytes, gen, review)
            payload = b'X' + wrong_sector[:68] + wrong['SC999999.BIN'] + wrong['SC999998.BIN'] + wrong['NS000001.BIN'] + b'X'
            subprocess.run([Path(work)/'run.exe'],input=payload,cwd=work,check=True,timeout=30)
        uart_flags = flags.split('Tests/Next/site_mount.c')[0] + 'Src/a3_gps_air.c Src/a3_gps.c Tests/Next/site_tls.c'
        uart_build = build.replace(flags,uart_flags).replace('run.exe','tls.exe')
        subprocess.run(uart_build,check=True,cwd=root,env=env,timeout=90)
        for fault in range(10):
            subprocess.run([Path(work)/'tls.exe',str(fault)],cwd=work,check=True,timeout=20)
        # Run the same UART/AT state machine with the protected, already
        # registered field bundle. Capture output only for pass/fail; never
        # print or persist compiler command lines or binary strings.
        field = Path('C:/Users/17922/.zcode/private/r2-public/R2_FIELD_R2FIELD01_BUILD6')
        real_flags = uart_flags.replace(f'/I"{work}"', f'/I"{field}"')
        real_build = uart_build.replace(uart_flags, real_flags).replace('tls.exe','field-tls.exe')
        subprocess.run(real_build,check=True,cwd=root,env=env,timeout=90,
                       stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        for fault in range(10):
            subprocess.run([Path(work)/'field-tls.exe',str(fault)],cwd=work,check=True,timeout=20,
                           stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        print('PASS protected field CA and TLS AT sequence, cases=10')
