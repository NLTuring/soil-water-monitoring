"""Add compile-only competition and RF-disabled offline R2 Keil targets."""
import argparse
from copy import deepcopy
from pathlib import Path
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent
PROJECT = ROOT / 'F407_Station_A3_R2_SITE_LINKTEST.uvprojx'
OPTIONS = ROOT / 'F407_Station_A3_R2_SITE_LINKTEST.uvoptx'


def targets(root):
    return root.findall('./Targets/Target') or root.findall('./Target')


def target_of(root, suffix):
    return next((t for t in targets(root) if t.findtext('TargetName', '').endswith(suffix)), None)


def add_options(options):
    base = target_of(options, 'R2_SITE_LINKTEST_NOHEX')
    if base is None:
        raise SystemExit('SITE_LINKTEST user-options base target is missing')
    for suffix in ('R2_COMPETITION_NOHEX', 'R2_OFFLINE_NOHEX'):
        if target_of(options, suffix) is not None:
            continue
        opt = deepcopy(base)
        opt.find('TargetName').text = 'F407_Station_A3_' + suffix
        opt.find('.//DebugOpt/pMon').text = r'STLink\ST-LINKIII-KEIL_SWO.dll'
        registry = opt.find('.//TargetDriverDllRegistry')
        for entry in list(registry.findall('./SetRegEntry')):
            if entry.findtext('./Key') in {'UL2CM3', 'ST-LINKIII-KEIL_SWO'}:
                registry.remove(entry)
        options.append(opt)


def set_profile(target, profile, device, host, offline=False):
    target.find('TargetName').text = profile + '_NOHEX'
    common = target.find('TargetOption/TargetCommonOption')
    common.find('OutputName').text = profile + '_NOHEX'
    common.find('CreateHexFile').text = '0'
    controls = target.find('.//Cads/VariousControls')
    defines = [v for v in controls.findtext('Define').split(',')
               if v not in {'A3_BRIDGE_LAB', 'A3_FIXTURE', 'A3_MEDIA_LAB', 'A3_R2_SITE', 'A3_FLASH_BOARD=1', 'A3_R2_OFFLINE_ONLY'}]
    defines += ['A3_R2_SITE', 'A3_FLASH_BOARD=1']
    if offline:
        defines += ['A3_R2_OFFLINE_ONLY']
    controls.find('Define').text = ','.join(defines)
    private = ROOT.parent / 'Private' / profile
    private.mkdir(exist_ok=True)
    controls.find('IncludePath').text = f'../Private/{profile};' + controls.findtext('IncludePath')
    app = next(g for g in target.findall('.//Group') if g.findtext('GroupName') == 'Application')
    if offline:
        for entry in list(app.findall('.//File')):
            if entry.findtext('FileName') in {'a2_air.c', 'a3_gps_air.c'}:
                parent = next(p for p in app.iter() if entry in list(p))
                parent.remove(entry)
        entry = ET.SubElement(app.find('./Files'), 'File')
        ET.SubElement(entry, 'FileName').text = 'a2_air_offline.c'
        ET.SubElement(entry, 'FileType').text = '1'
        ET.SubElement(entry, 'FilePath').text = '../Next/a2_air_offline.c'
    target.find('.//Utilities/Flash2').text = r'STLink\ST-LINKIII-KEIL_SWO.dll'
    inp = private / 'app_config.h'
    if not inp.exists():
        suffix = device.removeprefix('ws_dev_')
        inp.write_text(f'''#ifndef R2_PRIVATE_CONFIG
#define R2_PRIVATE_CONFIG 1
#define APP_AIR_MODE_R8_CLOUD 8
#define APP_AIR_MODE APP_AIR_MODE_R8_CLOUD
#define CLOUD_DEVICE_ID "{device}"
#define CLOUD_ID_SUFFIX "{suffix}"
#define CLOUD_G2_ENABLED 1
#define CLOUD_USE_MPUBEX 0U
#define CLOUD_CLIENT_ID "r2lab_{suffix}"
#define CLOUD_MQTT_USER CLOUD_DEVICE_ID
#define CLOUD_MQTT_PASSWORD "not-a-credential"
#define CLOUD_MQTT_HOST "{host}"
#define CLOUD_MQTT_PORT "8883"
#define CLOUD_MQTT_KEEPALIVE_S 60U
#define CLOUD_TOPIC_DOWN "r2lab/{suffix}/down"
#define CLOUD_TOPIC_UP "r2lab/{suffix}/up"
#define CLOUD_TOPIC_ACK "r2lab/{suffix}/ack"
#define R2_MQTT_CA_FILE "ca.crt"
#define R2_SITE_EPOCH {{1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16}}
#define R2_SITE_GENERATION 1U
#define R2_SITE_MASK 3U
#endif
''', encoding='ascii')
        (private / 'station_key.h').write_text('#ifndef R2_SITE_KEY_H\n#define R2_SITE_KEY_H\n#include <stdint.h>\nstatic const uint8_t a3_key[32]={0};\n#endif\n', encoding='ascii')
    return private


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    root, options = ET.parse(PROJECT).getroot(), ET.parse(OPTIONS).getroot()
    if args.check:
        add_missing_options = False
        for suffix in ('R2_COMPETITION_NOHEX', 'R2_OFFLINE_NOHEX'):
            t = target_of(root, suffix)
            if t is None or t.findtext('.//CreateHexFile') != '0' or not t.find('.//Flash2').text.startswith('STLink\\'):
                raise SystemExit(f'missing or unsafe Keil target: {suffix}')
            opt = target_of(options, suffix)
            if opt is None or opt.findtext('.//pMon') != r'STLink\ST-LINKIII-KEIL_SWO.dll' or any(k.text == 'UL2CM3' for k in opt.findall('.//Key')):
                raise SystemExit(f'unsafe user debugger settings: {suffix}')
        t = target_of(root, 'R2_OFFLINE_NOHEX')
        defs = set(t.findtext('.//Cads/VariousControls/Define').split(','))
        files = {Path(f.text).name for f in t.findall('.//FilePath')}
        if 'A3_R2_OFFLINE_ONLY' not in defs or 'a2_air_offline.c' not in files or 'a2_air.c' in files or 'a3_gps_air.c' in files:
            raise SystemExit('offline target still has a modem owner')
        print('PASS competition/offline targets, ST-Link, no HEX, modem-free local mode')
        return

    # If project targets already exist from a prior run, only repair their
    # per-target user debugger blocks. Never edit the shared source cache.
    present = all(target_of(root, x) is not None for x in ('R2_COMPETITION_NOHEX', 'R2_OFFLINE_NOHEX'))
    if present:
        add_options(options)
        ET.indent(options, space='  ')
        ET.ElementTree(options).write(OPTIONS, encoding='utf-8', xml_declaration=True)
        print('Repaired only target-specific Keil user-option blocks')
        return

    base = target_of(root, 'R2_SITE_LINKTEST_NOHEX')
    if base is None:
        raise SystemExit('SITE_LINKTEST base target missing')
    competition = deepcopy(base)
    comp_private = set_profile(competition, 'R2_COMPETITION', 'ws_dev_compete', 'competition.invalid')
    root.find('./Targets').append(competition)
    offline = deepcopy(base)
    off_private = set_profile(offline, 'R2_OFFLINE', 'ws_dev_offline', 'offline.invalid', True)
    root.find('./Targets').append(offline)
    add_options(options)
    ET.indent(root, space='  '); ET.indent(options, space='  ')
    ET.ElementTree(root).write(PROJECT, encoding='utf-8', xml_declaration=True)
    ET.ElementTree(options).write(OPTIONS, encoding='utf-8', xml_declaration=True)
    print('Created R2_COMPETITION_NOHEX and R2_OFFLINE_NOHEX')
    print(comp_private); print(off_private)


if __name__ == '__main__':
    main()
