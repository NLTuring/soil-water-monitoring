#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""极简 xlsx 读取（仅标准库）。用于从嘉立创导出的坐标/BOM 文件提取器件位置。
用法: python -I tools/read_xlsx.py <file.xlsx> [--max-rows N]
只读，不修改源文件。
"""
import sys
import zipfile
import xml.etree.ElementTree as ET

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def col_to_idx(ref):
    n = 0
    for ch in ref:
        if ch.isalpha():
            n = n * 26 + (ord(ch.upper()) - 64)
        else:
            break
    return n - 1


def read_xlsx(path):
    with zipfile.ZipFile(path) as z:
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for si in root.findall(NS + "si"):
                shared.append("".join(t.text or "" for t in si.iter(NS + "t")))
        wb = ET.fromstring(z.read("xl/workbook.xml"))
        rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
        rel_map = {r.get("Id"): r.get("Target") for r in rels}
        sheets = []
        for sh in wb.find(NS + "sheets"):
            rid = sh.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
            target = rel_map.get(rid, "")
            if not target.startswith("xl/"):
                target = "xl/" + target.lstrip("/")
            sheets.append((sh.get("name"), target))
        out = []
        for name, target in sheets:
            if target not in z.namelist():
                continue
            root = ET.fromstring(z.read(target))
            rows = []
            for row in root.iter(NS + "row"):
                cells = {}
                for c in row.findall(NS + "c"):
                    ref = c.get("r") or ""
                    idx = col_to_idx(ref)
                    t = c.get("t")
                    v = c.find(NS + "v")
                    isel = c.find(NS + "is")
                    if t == "s" and v is not None:
                        val = shared[int(v.text)] if v.text else ""
                    elif t == "inlineStr" and isel is not None:
                        val = "".join(x.text or "" for x in isel.iter(NS + "t"))
                    elif v is not None:
                        val = v.text
                    else:
                        val = ""
                    cells[idx] = val
                if cells:
                    width = max(cells) + 1
                    rows.append([cells.get(i, "") for i in range(width)])
            out.append((name, rows))
        return out


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    path = sys.argv[1]
    max_rows = 400
    if "--max-rows" in sys.argv:
        max_rows = int(sys.argv[sys.argv.index("--max-rows") + 1])
    for name, rows in read_xlsx(path):
        print(f"### sheet={name} rows={len(rows)}")
        for r in rows[:max_rows]:
            print(" | ".join((str(x) if x is not None else "") for x in r))
    return 0


if __name__ == "__main__":
    sys.exit(main())
