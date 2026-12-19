#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从嘉立创 Gerber（飞针文件）+ 坐标文件生成各板器件的 OpenSCAD 数据与 JSON 清单。

只读源文件，输出到 scad/generated/：
  <board>.scad   —— <board>_parts 数组： [x, y, w, d, h, rot, cls, desig, layer]
  boards.json    —— 供三维界面使用的清单（板框、器件、LED/按键位置）

坐标：板框左下为原点、Y 向上、单位 mm（与 Gerber 板框层一致）。
用法:
  python -I tools/gen_board_scad.py [--check]
"""
import json
import os
import re
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PROJECT = os.path.dirname(ROOT)
OUT = os.path.join(ROOT, "scad", "generated")

sys.path.insert(0, HERE)
from read_xlsx import read_xlsx  # noqa: E402

MIL = 0.0254

BOARDS = {
    "base": {
        "title": "水土信息采集底板",
        "gerber": "水土信息采集底板/PCB/Gerber_底板PCB_2026-11-11.zip",
        "pnp": "水土信息采集底板/PCB/坐标文件_底板PCB_2026_11_08.xlsx",
    },
    "core": {
        "title": "STM32F407VET6 核心板 V2.0",
        "gerber": "STM32F407VET6核心板/Gerber_F407_Core_V2.0_PCB_2026-12-05.zip",
        "pnp": "STM32F407VET6核心板/10.25晚版/PickAndPlace_F407 Core V1_0 PCB_2026_10_25.xlsx",
    },
    "signal": {
        "title": "Air780EG 信号板 V4.1",
        "gerber": "Air780EG信号板/Gerber_EG定位器V4.1_2026-11-16.zip",
        "pnp": "Air780EG信号板/PCB/坐标文件_EG定位器V4_0_2026_10_22.xlsx",
    },
}

# 封装 → (w, d, h, cls)。cls: conn/ic/passive/power/led/metal/btn/can
RULES = [
    (r"^C0402|^R0402|^L0402", (1.0, 0.5, 0.35, "passive")),
    (r"^C0603|^R0603|^L0603", (1.6, 0.8, 0.5, "passive")),
    (r"^C0805", (2.0, 1.25, 0.9, "passive")),
    (r"^C1206", (3.2, 1.6, 1.0, "passive")),
    (r"^C1210", (3.2, 2.5, 1.2, "passive")),
    (r"^R1206", (3.2, 1.6, 0.55, "passive")),
    (r"^R1210", (3.2, 2.5, 0.55, "passive")),
    (r"RES-SMD_L6\.4-W3\.2", (6.4, 3.2, 0.6, "power")),
    (r"^LED0603|^LED-SMD_L1\.6-W0\.8", (1.6, 0.8, 0.5, "led")),
    (r"^LED-SMD_L1\.0-W0\.5", (1.0, 0.5, 0.4, "led")),
    (r"DFN1006-2L", (1.0, 0.6, 0.5, "passive")),
    (r"DFN-2L_L1\.0-W0\.6", (1.0, 0.6, 0.4, "passive")),
    (r"^SOD-123", (2.7, 1.6, 1.1, "passive")),
    (r"^SOD-323", (1.8, 1.3, 1.0, "passive")),
    (r"^SMC_", (6.9, 5.9, 2.3, "power")),
    (r"^SMA_L4\.3-W2\.6", (4.3, 2.6, 2.1, "power")),
    (r"^TO-277", (5.4, 4.0, 1.0, "power")),
    (r"^SOT-323-3", (2.0, 1.3, 1.0, "ic")),
    (r"^SOT-9X3", (1.0, 0.8, 0.6, "ic")),
    (r"^SOT-23-3", (2.9, 1.3, 1.1, "ic")),
    (r"^SOT-23-5|^SOT-23-6|^TSOT-26|^TSOT-23-5", (2.9, 1.6, 1.1, "ic")),
    (r"^SOIC-8_L5\.3-W5\.3", (5.3, 5.3, 1.8, "ic")),
    (r"^SOIC-8|^SOP-8", (4.9, 3.9, 1.5, "ic")),
    (r"^TSSOP-8|^MSOP-10", (3.0, 3.0, 1.1, "ic")),
    (r"^DFN-8", (3.3, 3.0, 0.8, "ic")),
    (r"^TO-263-5", (10.2, 8.9, 4.5, "power")),
    (r"^F2920", (7.4, 5.0, 1.6, "power")),
    (r"^F1812", (4.5, 3.2, 1.2, "power")),
    (r"IND-SMD_L13\.8-W12\.6_H6\.5", (13.8, 12.6, 6.5, "power")),
    (r"IND-SMD_L5\.0-W5\.0", (5.0, 5.0, 2.0, "power")),
    (r"IND-SMD_L2\.5-W2\.0", (2.5, 2.0, 1.0, "power")),
    (r"FILTER-SMD_4P-L7\.0-W6\.0", (7.0, 6.0, 3.5, "power")),
    (r"CAP-SMD_BD10\.0-L10\.3-W10\.3", (10.3, 10.3, 10.3, "can")),
    (r"CAP-SMD_BD8\.0-L8\.3-W8\.3", (8.3, 8.3, 8.3, "can")),
    (r"^CASE-B_3528", (3.5, 2.8, 1.9, "power")),
    (r"^HDR-TH_40P-P2\.54-V-F", (50.8, 5.08, 8.5, "hdr")),
    (r"^HDR-TH_40P-P2\.54-V-M", (50.8, 5.08, 8.5, "hdr")),
    (r"^HDR-TH_10P-P2\.54-V-M-R2-C5", (12.7, 5.08, 8.5, "hdr")),
    (r"^HDR-TH_4P-P2\.54-V-M", (10.16, 2.54, 8.5, "hdr")),
    (r"^HDR-TH_2P-P2\.54-V-M", (5.08, 2.54, 8.5, "hdr")),
    (r"CONN-TH_WJ15EDGRC-3\.81-6P", (23.7, 8.0, 9.0, "term")),
    (r"CONN-TH_WJ15EDGRC-3\.81-4P", (16.1, 8.0, 9.0, "term")),
    (r"CONN-TH_2P-P3\.81_WJ15EDGRC-3\.81-2P", (8.6, 8.0, 9.0, "term")),
    (r"CONN-TH_6P-P2\.50_B06B-XASK-1", (17.5, 8.0, 7.0, "term")),
    (r"^DC-IN-TH_HC-DC-007B", (14.5, 9.0, 11.0, "term")),
    (r"^SW-TH_SS-12M12G5", (12.0, 5.0, 7.0, "btn")),
    (r"^SW-SMD_4P-L4\.2-W3\.[34]", (4.2, 3.3, 1.5, "btn")),
    (r"^SW-SMD_L3\.9-W3\.0", (3.9, 3.0, 1.5, "btn")),
    (r"^FPC-SMD_18P", (15.0, 4.0, 3.5, "hdr")),
    (r"^SENSORM-TH_L35\.7-W3\.9", (5.08, 22.86, 8.5, "hdr")),
    (r"^LQFP-100", (16.0, 16.0, 1.5, "ic")),
    (r"^TYPE-C-SMD|^USB-C_SMD", (8.94, 7.35, 3.2, "metal")),
    (r"^TF-SMD", (14.2, 14.6, 1.9, "metal")),
    (r"^NANO-SIM-SMD", (13.0, 11.6, 1.6, "metal")),
    (r"^LCC-109", (17.7, 15.8, 2.6, "metal")),
    (r"^IPEX-SMD", (3.0, 3.0, 1.3, "metal")),
    (r"ant-th_bwgnscnx20-20w4", (18.0, 18.0, 4.0, "patch")),
    (r"^TESTPOINT-SMD", (3.8, 2.0, 0.3, "passive")),
    (r"^PWRM-TH_WRBXXXXS-3WR2", (19.9, 9.8, 12.5, "power")),
]

PREFIX_DEFAULT = [
    ("LED", (1.6, 0.8, 0.5, "led")),
    ("SW", (4.2, 3.3, 1.5, "btn")),
    ("CN", (10.0, 8.0, 8.0, "term")),
    ("USB", (8.94, 7.35, 3.2, "metal")),
    ("CARD", (14.2, 14.6, 1.9, "metal")),
    ("DFU", (4.2, 3.4, 1.5, "btn")),
    ("BOOT", (3.9, 3.0, 1.5, "btn")),
    ("RST", (3.9, 3.0, 1.5, "btn")),
    ("H", (10.16, 2.54, 8.5, "hdr")),
    ("JUMP", (5.08, 2.54, 8.5, "hdr")),
    ("U", (5.0, 4.0, 1.5, "ic")),
    ("Q", (2.9, 1.6, 1.1, "ic")),
    ("L", (2.5, 2.0, 1.0, "power")),
    ("D", (2.7, 1.6, 1.1, "passive")),
    ("F", (4.5, 3.2, 1.2, "power")),
    ("RF", (3.0, 3.0, 1.3, "metal")),
    ("C", (1.6, 0.8, 0.5, "passive")),
    ("R", (1.6, 0.8, 0.45, "passive")),
]

SKIP = re.compile(r"^(PAD|TP|TPJLC)")


def size_for(footprint, desig):
    if footprint:
        for pat, val in RULES:
            if re.search(pat, footprint):
                return val
    for pre, val in PREFIX_DEFAULT:
        if desig.startswith(pre):
            return val
    return (2.0, 1.2, 0.8, "passive")


def to_mm(v):
    v = str(v).strip()
    if v.endswith("mil"):
        return float(v[:-3]) * MIL
    if v.endswith("mm"):
        return float(v[:-2])
    return float(v)


def load_flying(zip_path):
    with zipfile.ZipFile(zip_path) as z:
        fp = json.loads(z.read("FlyingProbeTesting.json").decode("utf-8", "replace"))
    unit = fp.get("lengthUnit", "mil")
    k = MIL if unit == "mil" else 1.0
    out = {}
    for row in fp["components"]["rows"]:
        desig, layer, x, y, angle = row[1], row[2], row[3] * k, row[4] * k, row[5]
        if SKIP.match(desig):
            continue
        out[desig] = {"x": x, "y": y, "rot": angle, "layer": layer}
    return out


def load_pnp(path):
    out = {}
    for _name, rows in read_xlsx(path):
        if not rows:
            continue
        head = [str(c).strip() for c in rows[0]]
        if "Designator" not in head:
            continue
        ix = {k: head.index(k) for k in ("Designator", "Footprint", "Mid X", "Mid Y", "Layer", "Rotation") if k in head}
        for r in rows[1:]:
            if len(r) <= max(ix.values()):
                continue
            d = str(r[ix["Designator"]]).strip()
            out[d] = {
                "footprint": str(r[ix["Footprint"]]).strip(),
                "x": to_mm(r[ix["Mid X"]]),
                "y": to_mm(r[ix["Mid Y"]]),
                "layer": str(r[ix["Layer"]]).strip(),
                "rot": float(r[ix["Rotation"]] or 0),
            }
    return out


def load_outline(zip_path):
    with zipfile.ZipFile(zip_path) as z:
        gko = z.read("Gerber_BoardOutlineLayer.GKO").decode("utf-8", "replace")
    pts = [(int(m.group(1)) / 1e5, int(m.group(2)) / 1e5) for m in re.finditer(r"X(-?\d+)Y(-?\d+)", gko)]
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return [min(xs), min(ys), max(xs), max(ys)]


def main():
    os.makedirs(OUT, exist_ok=True)
    manifest = {"unit": "mm", "boards": {}}
    for key, spec in BOARDS.items():
        gerber = os.path.join(PROJECT, spec["gerber"])
        flying = load_flying(gerber)
        pnp = load_pnp(os.path.join(PROJECT, spec["pnp"])) if spec.get("pnp") else {}
        outline = load_outline(gerber)
        parts = []
        for desig, f in sorted(flying.items()):
            p = pnp.get(desig, {})
            footprint = p.get("footprint", "")
            w, d, h, cls = size_for(footprint, desig)
            rot = f["rot"] if "rot" in f else p.get("rot", 0)
            parts.append({
                "desig": desig, "x": round(f["x"], 3), "y": round(f["y"], 3),
                "w": w, "d": d, "h": h, "rot": rot, "cls": cls,
                "layer": f["layer"], "footprint": footprint,
            })
        lines = [
            "// AUTO-GENERATED by tools/gen_board_scad.py — do not edit by hand.",
            f"// board: {spec['title']}  source: {spec['gerber']}",
            "// [x, y, w, d, h, rot, cls, desig, layer]  (centre mm, board frame, Y up)",
            f"{key}_outline = [{outline[0]:.3f}, {outline[1]:.3f}, {outline[2]:.3f}, {outline[3]:.3f}];",
            f"{key}_parts = [",
        ]
        for p in parts:
            lines.append(
                f"  [{p['x']}, {p['y']}, {p['w']}, {p['d']}, {p['h']}, {p['rot']}, \"{p['cls']}\", \"{p['desig']}\", \"{p['layer']}\"],"
            )
        lines.append("];")
        with open(os.path.join(OUT, f"{key}.scad"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
        manifest["boards"][key] = {
            "title": spec["title"], "outline": [round(v, 3) for v in outline], "parts": parts,
        }
        print(f"{key}: {len(parts)} parts, outline {outline}")
        if "--check" in sys.argv:
            for d in ("U1", "U2", "CN2", "CN4", "DC1", "SW1", "P1", "CN1", "U27", "LED1", "LED3", "CARD1", "USB1", "RF1"):
                if d in flying:
                    print(f"   {d:6s} flying=({flying[d]['x']:.3f},{flying[d]['y']:.3f}) rot={flying[d]['rot']} "
                          f"pnp={pnp.get(d, {}).get('x')} {pnp.get(d, {}).get('y')} fp={pnp.get(d, {}).get('footprint', '-')}")
    with open(os.path.join(OUT, "boards.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=1)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
