"""Import the cloud-registered device bundle into a protected private Keil build.

No secret values are printed. The target is no-HEX until separately reviewed.
"""
import argparse
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import tempfile
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
SOURCE_PROJECT = HERE / 'F407_Station_A3_R2_SITE_LINKTEST.uvprojx'
SOURCE_OPTIONS = HERE / 'F407_Station_A3_R2_SITE_LINKTEST.uvoptx'
TARGET = 'F407_Station_A3_R2_FIELD_NOHEX'
EXPECTED = {
    'device_id':'ws_dev_r2field01','username':'ws_dev_r2field01','client_id':'r2lab_r2field01',
    'mqtt_host':'mqtt.guangbozhan.club','mqtt_port':8883,'mqtt_tls':True,'tls_min_version':'1.2',
    'up':'r2lab/r2field01/up','down':'r2lab/r2field01/down','ack':'r2lab/r2field01/ack',
    'qos':1,'clean':True,'retain':False,'keepalive_s':60,'review_generation':7,
    'review_mask':3,'command_high':0,'permit_high':0,'offline_only':False,'will':False,
}


def load_bundle(path):
    raw=Path(path).read_bytes(); d=json.loads(raw.decode('utf-8-sig'))
    for key,want in EXPECTED.items():
        if d.get(key)!=want: raise ValueError(f'approved bundle mismatch: {key}')
    if not re.fullmatch(r'[A-Za-z0-9_-]{24,128}',d.get('password','')): raise ValueError('device password malformed')
    key=bytes.fromhex(d.get('control_key_hex','')); epoch=bytes.fromhex(d.get('state_epoch_hex',''))
    if len(key)!=32 or not any(key) or len(epoch)!=16 or not any(epoch): raise ValueError('invalid site key or epoch')
    ca=d.get('ca_certificate_pem','').encode('ascii')
    if hashlib.sha256(ca).hexdigest()!=d.get('ca_sha256'): raise ValueError('CA PEM digest mismatch')
    der=ssl.PEM_cert_to_DER_cert(ca.decode('ascii')); cert=ssl.DER_cert_to_PEM_cert(der)
    with tempfile.TemporaryDirectory() as td:
        temp_cert=Path(td)/'root.pem'; temp_cert.write_text(cert,encoding='ascii')
        decoded=ssl._ssl._test_decode_cert(str(temp_cert))
    if not any(k=='commonName' and v=='ISRG Root X1' for group in decoded['subject'] for k,v in group): raise ValueError('unexpected CA root')
    if ssl.cert_time_to_seconds(decoded['notAfter'])<=datetime.now(timezone.utc).timestamp(): raise ValueError('CA root expired')
    return d,key,epoch,cert,hashlib.sha256(raw).hexdigest()


def import_bundle(bundle_path, output):
    d,key,epoch,ca,bundle_digest=load_bundle(bundle_path)
    out=Path(output).resolve()
    if out.exists(): raise FileExistsError('refuse to overwrite private field build')
    out.mkdir(parents=True)
    if os.name!='nt': os.chmod(out,0o700)
    (out/'r2x1.crt').write_bytes(ca.encode('ascii'))
    (out/'station_key.h').write_text('#include <stdint.h>\nstatic const uint8_t a3_key[32]={'+','.join(map(str,key))+'};\n',encoding='ascii')
    (out/'app_config.h').write_text(f'''#ifndef R2_PRIVATE_CONFIG
#define R2_PRIVATE_CONFIG 1
#define APP_AIR_MODE_R8_CLOUD 8
#define APP_AIR_MODE APP_AIR_MODE_R8_CLOUD
#define CLOUD_DEVICE_ID "{d['device_id']}"
#define CLOUD_ID_SUFFIX "r2field01"
#define CLOUD_G2_ENABLED 1
#define CLOUD_USE_MPUBEX 0U
#define CLOUD_CLIENT_ID "{d['client_id']}"
#define CLOUD_MQTT_USER CLOUD_DEVICE_ID
#define CLOUD_MQTT_PASSWORD "{d['password']}"
#define CLOUD_MQTT_HOST "{d['mqtt_host']}"
#define CLOUD_MQTT_PORT "{d['mqtt_port']}"
#define CLOUD_MQTT_KEEPALIVE_S 60U
#define CLOUD_TOPIC_UP "{d['up']}"
#define CLOUD_TOPIC_DOWN "{d['down']}"
#define CLOUD_TOPIC_ACK "{d['ack']}"
#define R2_MQTT_CA_FILE "r2x1.crt"
#define R2_MQTT_CA_PEM {json.dumps(ca)}
#define R2_SITE_EPOCH {{{','.join(map(str,epoch))}}}
#define R2_SITE_GENERATION {d['review_generation']}U
#define R2_SITE_MASK {d['review_mask']}U
#endif
''',encoding='ascii')
    tree=ET.parse(SOURCE_PROJECT); srcroot=tree.getroot(); base=next(t for t in srcroot.findall('./Targets/Target') if t.findtext('TargetName','').endswith('SITE_LINKTEST_NOHEX')); target=deepcopy(base)
    target.find('TargetName').text=TARGET
    common=target.find('TargetOption/TargetCommonOption');common.find('OutputName').text=TARGET;common.find('CreateHexFile').text='0'
    target.find('.//Utilities/Flash1/UpdateFlashBeforeDebugging').text='0'
    target.find('.//Utilities/Flash2').text=r'STLink\ST-LINKIII-KEIL_SWO.dll'
    controls=target.find('.//Cads/VariousControls');controls.find('Define').text=controls.findtext('Define')+',A3_R2_ENROLLMENT=1'
    inc=[str(out)]+[str((HERE/part).resolve()) for part in controls.findtext('IncludePath').split(';') if part]
    controls.find('IncludePath').text=';'.join(inc)
    common.find('OutputDirectory').text=str(out/'Objects')+'\\'
    common.find('ListingPath').text=str(out/'Listings')+'\\'
    target.find('.//ScatterFile').text=str((HERE/'Station_R2.sct').resolve())
    for f in target.findall('.//FilePath'):
        source=(HERE/f.text).resolve()
        if not source.is_file(): raise FileNotFoundError(source)
        f.text=str(source)
    files=[f.text for f in target.findall('.//FilePath')]
    if any(Path(x).stem in {'photo_rx','photo_receipt','media_v1'} for x in files): raise ValueError('lab media source in field build')
    srcroot.find('./Targets').clear();srcroot.find('./Targets').append(target)
    ET.indent(srcroot,space='  '); project=out/(TARGET+'.uvprojx');ET.ElementTree(srcroot).write(project,encoding='utf-8',xml_declaration=True)
    options=ET.parse(SOURCE_OPTIONS).getroot(); user=next(t for t in options.findall('./Target') if t.findtext('TargetName','').endswith('SITE_LINKTEST_NOHEX'));user=deepcopy(user);user.find('TargetName').text=TARGET
    for e in list(user.findall('.//TargetDriverDllRegistry/SetRegEntry')):
        if e.findtext('./Key')=='UL2CM3':user.find('.//TargetDriverDllRegistry').remove(e)
    user.find('.//DebugOpt/pMon').text=r'STLink\ST-LINKIII-KEIL_SWO.dll'
    option_groups={g.findtext('GroupName'):g for g in options.findall('./Group')}
    file_number=0
    for group_number,group in enumerate(target.findall('.//Group'),1):
        option_group=option_groups[group.findtext('GroupName')]
        for entry in list(option_group.findall('./File')): option_group.remove(entry)
        for entry in group.findall('.//Files/File'):
            file_number+=1; path=entry.findtext('FilePath'); fp=Path(path); opt_entry=ET.SubElement(option_group,'File')
            for tag,value in [('GroupNumber',str(group_number)),('FileNumber',str(file_number)),('FileType',entry.findtext('FileType','1')),('PathWithFileName',path),('FilenameWithoutPath',fp.stem)]: ET.SubElement(opt_entry,tag).text=value
    for e in list(options.findall('./Target')):options.remove(e)
    options.append(user);ET.indent(options,space='  ');ET.ElementTree(options).write(out/(TARGET+'.uvoptx'),encoding='utf-8',xml_declaration=True)
    (out/'manifest.json').write_text(json.dumps({'device_id':d['device_id'],'host':d['mqtt_host'],'port':d['mqtt_port'],'bundle_sha256':bundle_digest,'ca_sha256':d['ca_sha256'],'review_generation':d['review_generation'],'review_mask':d['review_mask'],'command_high':d['command_high'],'permit_high':d['permit_high'],'hex_enabled':False,'registration_mode':'blank-sector7-and-virgin-card-only'},indent=2)+'\n',encoding='ascii')
    if os.name!='nt':
        for file in ('r2x1.crt','station_key.h','app_config.h','manifest.json'):
            os.chmod(out/file,0o600)
    return out


def main():
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('--bundle',default=r'C:\Users\17922\.zcode\private\r2-public\device.json');ap.add_argument('--output',default=r'C:\Users\17922\.zcode\private\r2-public\R2_FIELD_ROTATED');a=ap.parse_args();out=import_bundle(a.bundle,a.output);print('Private R2 field project prepared:',out);print('No password/key printed; HEX disabled.')

if __name__=='__main__':main()
