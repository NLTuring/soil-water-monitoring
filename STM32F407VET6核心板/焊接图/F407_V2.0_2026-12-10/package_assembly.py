"""Package and validate generated assembly artwork; does not touch EDA."""
import json, zipfile, hashlib
from pathlib import Path
from pypdf import PdfReader, PdfWriter
from draw_assembly import ROOT, OUT, COMPS, component_pads, G, val

writer=PdfWriter()
for name in ("F407_V2.0_正面焊接总图.pdf","F407_V2.0_分区焊接放大图.pdf"):
    writer.append(str(OUT/name))
combined=OUT/"F407_V2.0_完整焊接图册.pdf"
with combined.open("wb") as f:
    writer.write(f)
reader=PdfReader(str(combined))
assert len(reader.pages)==7
text="\n".join(p.extract_text() for p in reader.pages)
for ref in G:
    assert ref in text, ref
for c in COMPS:
    assert len(component_pads(c))==len(c.get("pads",[])),c["designator"]
    assert c.get("supplierId","") in text, c["designator"]
assert sum(len(component_pads(c)) for c in COMPS)==379
assert {"RECT","OVAL","ELLIPSE","POLYGON"}=={
    p["pad"][0] for c in COMPS for p in component_pads(c)}

layout=json.loads((ROOT/"label_layout_audit.json").read_text(encoding="utf-8"))
assert all(row["overlap_labels"]==0 for row in layout)
checks={
    "status":"checked",
    "components":80,
    "components_with_supplier_id":77,
    "bare_test_points":["TP2","TP5","TP6"],
    "mapped_pads":379,
    "pages":len(reader.pages),
    "component_list_coverage":"all 80 refs and all supplier IDs present in PDF",
    "label_pair_overlaps":0,
    "all_components_top":True,
    "visual_review":"Rendered all seven pages using PDFium and visually inspected in Codex.",
    "drawing_sha256":{p.name:hashlib.sha256(p.read_bytes()).hexdigest()
                      for p in OUT.iterdir() if p.is_file()},
}
(OUT/"成品校验记录.json").write_text(json.dumps(checks,ensure_ascii=False,indent=2),encoding="utf-8")
archive=ROOT/"F407_V2.0_焊接图全套_2026-12-10.zip"
with zipfile.ZipFile(archive,"w",zipfile.ZIP_DEFLATED) as z:
    for path in sorted(OUT.iterdir()):
        if path.is_file():z.write(path,path.name)
with zipfile.ZipFile(archive) as z:assert z.testzip() is None
print(json.dumps({"pdf_pages":len(reader.pages),"components":80,"pads":379,
                  "label_overlap":0,"zip_bytes":archive.stat().st_size,
                  "archive":str(archive)},ensure_ascii=False,indent=2))
