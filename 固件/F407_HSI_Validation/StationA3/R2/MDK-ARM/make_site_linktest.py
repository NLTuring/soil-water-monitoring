"""Create a non-demo, no-HEX Keil target for compile/link review only.

The generated target uses an invalid endpoint and synthetic key in a separate
folder. It must never be used for Download or field commissioning.
"""
from copy import deepcopy
import argparse
from pathlib import Path
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent
PROJECT = ROOT.parent.parent
SRC = ROOT / "F407_Station_A3_R2.uvprojx"
BASE_OPT = ROOT / "F407_Station_A3_R2.uvoptx"
OUT = ROOT / "F407_Station_A3_R2_SITE_LINKTEST.uvprojx"
OUT_OPT = ROOT / "F407_Station_A3_R2_SITE_LINKTEST.uvoptx"
PRIVATE = ROOT.parent / "Private" / "SiteLinkTest"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    expected = {
        'F407_Station_A3_R2.uvprojx': SRC.read_bytes(),
        'Station_R2.sct': (ROOT / 'Station_R2.sct').read_bytes(),
    }
    for name, contents in expected.items():
        if (ROOT / name).read_bytes() != contents:
            raise SystemExit('Base project/scatter changed; regenerate from current LAB target')
    root = ET.parse(OUT if args.check else SRC).getroot()
    project = root
    base = project.find('./Targets/Target')
    site = next((t for t in project.findall('./Targets/Target')
                 if t.findtext('TargetName') == 'F407_Station_A3_R2_SITE_LINKTEST_NOHEX'), None)
    if args.check:
        if site is None:
            raise SystemExit('SITE_LINKTEST target is missing')
        controls = site.find('.//Cads/VariousControls')
        defs = controls.findtext('Define').split(',')
        required = {'A3_R2_SITE', 'A3_FLASH_BOARD=1'}
        if not required.issubset(defs) or {'A3_FIXTURE', 'A3_BRIDGE_LAB'} & set(defs):
            raise SystemExit('SITE_LINKTEST target macros are unsafe')
        if site.findtext('.//CreateHexFile') != '0':
            raise SystemExit('SITE_LINKTEST must never create HEX')
        if site.findtext('.//OutputName') != 'F407_Station_A3_R2_SITE_LINKTEST_NOHEX':
            raise SystemExit('SITE_LINKTEST output name changed')
        if site.findtext('.//FlashDriverDll'):
            raise SystemExit('Unexpected flash-driver override')
        if not site.find('.//Flash2').text.startswith('STLink\\'):
            raise SystemExit('SITE_LINKTEST must preserve ST-Link')
        options = ET.parse(ROOT / 'F407_Station_A3_R2_SITE_LINKTEST.uvoptx')
        selected = next((x for x in options.findall('.//Target')
                         if x.findtext('TargetName') == 'F407_Station_A3_R2_SITE_LINKTEST_NOHEX'), None)
        if selected is None or selected.findtext('.//pMon') != 'STLink\\ST-LINKIII-KEIL_SWO.dll':
            raise SystemExit('SITE_LINKTEST debugger is not ST-Link')
        if any(x.text == 'UL2CM3' for x in selected.findall('.//Key')):
            raise SystemExit('ULINK setting leaked into SITE_LINKTEST options')
        stale = {'photo_receipt', 'photo_rx', 'media_v1'}
        app = next(g for g in options.findall('./Group') if g.findtext('GroupName') == 'Application')
        if any((x.findtext('FilenameWithoutPath') or '') in stale for x in app.findall('.//File')):
            raise SystemExit('LAB-only media source leaked into SITE_LINKTEST user options')
        # A previous failed log is evidence for the next manual rebuild, not a
        # property of the source target. The user must replace it with a fresh
        # Keil result before this target is considered build-clean.
        if site.findtext('.//ScatterFile') != r'.\Station_R2.sct':
            raise SystemExit('Unexpected scatter file')
        files = {Path(f.text).stem for f in site.findall('.//FilePath')}
        if not {'control', 'store', 'gps', 'flash_anchor', 'flash_anchor_f407', 'a3_camera'}.issubset(files):
            raise SystemExit('Missing required R2 site source')
        if files & {'photo_rx', 'photo_receipt', 'media_v1'}:
            raise SystemExit('LAB-only media source leaked into SITE_LINKTEST')
        for f in project.findall('./Targets/Target'):
            if f.findtext('TargetName') == 'F407_Station_A3_R2_LAB_NOHEX':
                if f.findtext('.//Cads/VariousControls/Define') != base.findtext('.//Cads/VariousControls/Define'):
                    raise SystemExit('Original LAB target was modified')
                break
        else:
            raise SystemExit('Original LAB target was lost')
        print('PASS independent site target, ST-Link, no HEX, R2 sources, LAB unchanged')
        return
    if site is not None:
        OUT.unlink()
        site = None
        root = ET.parse(SRC).getroot()
        project = root
        base = project.find('./Targets/Target')
    PRIVATE.mkdir(exist_ok=True)
    (PRIVATE / "app_config.h").write_text(r'''#ifndef R2_PRIVATE_CONFIG
#define R2_PRIVATE_CONFIG 1
#define APP_AIR_MODE_R8_CLOUD 8
#define APP_AIR_MODE APP_AIR_MODE_R8_CLOUD
#define CLOUD_DEVICE_ID "ws_dev_linktest"
#define CLOUD_ID_SUFFIX "linktest"
#define CLOUD_G2_ENABLED 1
#define CLOUD_USE_MPUBEX 0U
#define CLOUD_CLIENT_ID "r2lab_linktest"
#define CLOUD_MQTT_USER CLOUD_DEVICE_ID
#define CLOUD_MQTT_PASSWORD "not-a-credential"
#define CLOUD_MQTT_HOST "linktest.invalid"
#define CLOUD_MQTT_PORT "8883"
#define CLOUD_MQTT_KEEPALIVE_S 60U
#define CLOUD_TOPIC_DOWN "r2lab/linktest/down"
#define CLOUD_TOPIC_UP "r2lab/linktest/up"
#define CLOUD_TOPIC_ACK "r2lab/linktest/ack"
#define R2_MQTT_CA_FILE "ca.crt"
#define R2_SITE_EPOCH {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16}
#define R2_SITE_GENERATION 1U
#define R2_SITE_MASK 3U
#endif
''', encoding="ascii")
    (PRIVATE / "station_key.h").write_text(
        "#ifndef R2_SITE_KEY_H\n#define R2_SITE_KEY_H\n#include <stdint.h>\n"
        "static const uint8_t a3_key[32]={0};\n#endif\n", encoding="ascii")

    root = ET.parse(SRC).getroot()
    project = root
    base = project.find("./Targets/Target")
    site = deepcopy(base)
    site.find("TargetName").text = "F407_Station_A3_R2_SITE_LINKTEST_NOHEX"
    site.find("TargetOption/TargetCommonOption/OutputName").text = "F407_Station_A3_R2_SITE_LINKTEST_NOHEX"
    site.find("TargetOption/TargetCommonOption/CreateHexFile").text = "0"
    controls = site.find(".//Cads/VariousControls")
    defines = [d for d in controls.findtext("Define").split(",")
               if d not in {"A3_BRIDGE_LAB", "A3_FIXTURE", "A3_MEDIA_LAB"}]
    defines += ["A3_R2_SITE", "A3_FLASH_BOARD=1"]
    # Media upload is a separate eighth-round adapter. R2 site control keeps the
    # local camera/album owner but does not compile the lab-only media transport.
    for group in site.findall(".//Files"):
        for entry in list(group.findall("File")):
            if Path(entry.findtext("FilePath")).stem in {"photo_receipt", "photo_rx", "media_v1"}:
                group.remove(entry)
    controls.find("Define").text = ",".join(defines)
    old = controls.findtext("IncludePath")
    private = "../Private/SiteLinkTest"
    controls.find("IncludePath").text = private + ";" + old
    utilities = site.find('.//Utilities')
    utilities.find('Flash2').text = r'STLink\ST-LINKIII-KEIL_SWO.dll'
    debug = site.find('.//DebugOption')
    if debug.find('FlashDriverDll') is not None:
        debug.find('FlashDriverDll').text = ''
    # Keep source order identical to the user-tested target. This is compile-only
    # target; no private CA file is copied and no HEX is enabled.
    targets = project.find("Targets")
    targets.append(site)
    ET.ElementTree(project).write(OUT, encoding="utf-8", xml_declaration=True)
    options = ET.parse(BASE_OPT).getroot()
    opt_target = next((t for t in options.findall('./Target')
                       if t.findtext('TargetName') == 'F407_Station_A3_R2_SITE_LINKTEST_NOHEX'), None)
    if opt_target is None:
        raise SystemExit('SITE_LINKTEST user-options target is missing')
    opt_target.find('./DebugOpt/pMon').text = r'STLink\\ST-LINKIII-KEIL_SWO.dll'
    registry = opt_target.find('./TargetDriverDllRegistry')
    for entry in list(registry.findall('./SetRegEntry')):
        if entry.findtext('./Key') == 'UL2CM3':
            registry.remove(entry)
        elif entry.findtext('./Key') == 'ST-LINKIII-KEIL_SWO':
            registry.remove(entry)
    E = ET
    ET.indent(options, space='  ')
    E.ElementTree(options).write(OUT_OPT, encoding='utf-8', xml_declaration=True)
    print(OUT)
    print(OUT_OPT)
    print(PRIVATE)


if __name__ == "__main__":
    main()
