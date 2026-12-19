"""Validate A3 release addresses and Keil debug/download settings. No device I/O."""
import hashlib
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
MDK = ROOT / "MDK-ARM"
NAME = "F407_Station_A3"
LAB, APP, END = 0x08000000, 0x08020000, 0x08080000
if not __debug__:
    sys.exit("Run without -O")


def project():
    p = ET.parse(MDK / (NAME + ".uvprojx"))
    o = ET.parse(MDK / (NAME + ".uvoptx"))
    assert p.findtext(".//TargetName") == o.findtext(".//TargetName") == NAME
    assert p.findtext(".//Device") == "STM32F407VETx"
    assert p.findtext(".//uAC6") == "0" and p.findtext(".//CreateHexFile") == "1"
    assert p.findtext(".//UseTargetDll") == "1" and p.findtext(".//DriverSelection") == "4107"
    assert p.findtext(".//Flash2") == o.findtext(".//pMon") == r"STLink\ST-LINKIII-KEIL_SWO.dll"
    assert o.findtext(".//uTrg") == "1" and o.findtext(".//uSim") == "0"
    reg = o.findall(".//TargetDriverDllRegistry/SetRegEntry")
    assert len(reg) == 1 and reg[0].findtext("Key") == "ST-LINKIII-KEIL_SWO"
    assert all(token in reg[0].findtext("Name") for token in
               ("STM32F4xx_512.FLM", "SW-DP", "-FS08000000", "-FL080000"))
    assert p.findtext(".//umfTarg") == "0" and p.findtext(".//ScatterFile") == r".\Station.sct"
    macros = p.findtext(".//Cads/VariousControls/Define").split(",")
    assert {"VECT_TAB_OFFSET=0x00020000U", "USER_VECT_TAB_ADDRESS", "STM32F407xx"} <= set(macros)
    files = [f.text for f in p.findall(".//Groups/Group/Files/File/FilePath")]
    assert files == [f.text for f in o.findall("./Group/File/PathWithFileName")]
    assert all((MDK / f.replace("\\", "/")).is_file() for f in files)
    print(f"PASS Keil {len(files)} sources, ST-Link debug + flash, 512 KiB, HEX enabled")


def parse_hex(path):
    data = {}
    base = 0
    done = False
    for line in path.read_text("ascii").splitlines():
        assert not done and line.startswith(":")
        b = bytes.fromhex(line[1:])
        assert len(b) == 5 + b[0] and sum(b) % 256 == 0
        addr = base + int.from_bytes(b[1:3], "big")
        kind, payload = b[3], b[4:-1]
        if kind == 4:
            assert len(payload) == 2
            base = int.from_bytes(payload, "big") << 16
        elif kind == 5:
            assert APP <= int.from_bytes(payload, "big") < END
        elif kind == 0:
            for i, v in enumerate(payload, addr):
                assert i not in data and (LAB <= i < LAB + 16 or APP <= i < END), hex(i)
                data[i] = v
        else:
            assert kind == 1 and not payload
            done = True
    assert done and len(data) == 16 + max(data) - APP + 1
    assert all(data[LAB+i] == data[APP+i] for i in range(16))
    def word(index):
        return int.from_bytes(bytes(data[APP+index*4+i] for i in range(4)), "little")
    stack = word(0)
    assert stack % 8 == 0 and 0x20000000 < stack <= 0x20020000
    handlers = [word(i) for i in (1, 15, 16+38, 16+52)]
    assert len(set(handlers)) == 4 and all(x & 1 and x-1 in data and x > APP for x in handlers)
    assert word(16) not in handlers  # weak default IRQ
    print(f"PASS {path.parent.name} entry=16 B app={len(data)-16} B "
          f"last=0x{max(data):08X} MSP=0x{stack:08X} reset=0x{handlers[0]:08X}")
    return data


if __name__ == "__main__":
    project()
    release = ROOT / "Release"
    binary = release / (NAME + ".hex")
    data = parse_hex(binary)
    image_map = (release / (NAME + ".map")).read_bytes().decode("ascii", "replace")
    for index, symbol in ((15, "SysTick_Handler"), (54, "USART2_IRQHandler"), (68, "UART4_IRQHandler")):
        address = int(re.search(r"^\s*(0x[0-9a-fA-F]+).*?\bi\." + symbol + r"\s", image_map, re.M)[1], 16)
        assert bytes(data[APP + index*4+i] for i in range(4)) == (address | 1).to_bytes(4, "little")
    assert "USART1_IRQHandler" not in re.findall(r"\bi\.(\w+)\s",image_map)
    for name,base,cap in (("RW_CAMERA",0x20000000,0x1b000),("RW_STACK",0x2001c000,0x4000),("RW_CCM",0x10000000,0x10000)):
        m = re.search(r"Execution Region "+name+r" \(Base: (0x[\da-fA-F]+), Size: (0x[\da-fA-F]+)",image_map)
        assert int(m[1],16)==base and 0<int(m[2],16)<=cap
        print("PASS",name,"bytes",int(m[2],16),"of",cap)
    if "--keil" in sys.argv:
        other = parse_hex(MDK / "Objects" / (NAME + ".hex"))
        assert data == other, "Keil and release HEX payloads differ"
        print("PASS both builds identical in flash")
    digest = hashlib.sha256(binary.read_bytes()).hexdigest().upper()
    manifest = (release / (NAME + "_SHA256SUMS.txt")).read_text("utf8")
    assert digest in manifest
    assert r"StationA2\Src\station_log.c" in manifest and r"Core\Src\gnss_g2.c" in manifest
    for entry in manifest.splitlines():
        expected, rel = entry.split("  ", 1)
        path = (ROOT.parents[1] / rel).resolve()
        assert path.is_relative_to(ROOT.parents[1]) and path.is_file(), rel
        assert hashlib.sha256(path.read_bytes()).hexdigest().upper() == expected, rel
    print("PASS SHA256 manifest", len(manifest.splitlines()), "files")
    print("SHA256", digest)
