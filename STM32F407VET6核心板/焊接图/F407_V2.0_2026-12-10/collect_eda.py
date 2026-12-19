"""Read-only snapshot for the V2.0 assembly drawing. No EDA write API calls."""
import json
import urllib.request
import base64
from pathlib import Path
from datetime import datetime

OUT = Path(__file__).resolve().parent
SRC = OUT / "sources"
SRC.mkdir(exist_ok=True)
WINDOW = "c9e2d3a4-af84-4ea7-b5bf-f34798045155"

def execute(code):
    data = json.dumps({"code": code, "windowId": WINDOW}).encode("utf-8")
    req = urllib.request.Request("http://127.0.0.1:49620/execute", data,
                                 {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=90) as response:
        result = json.load(response)
    if not result.get("success"):
        raise RuntimeError(result)
    return result["result"]

state = execute("const p = await eda.dmt_Project.getCurrentProjectInfo(); const d = await eda.dmt_SelectControl.getCurrentDocumentInfo(); return {projectName:p?.name, projectUuid:p?.uuid, document:d};")
assert state["projectName"] == "F407 Core V2.0", state
assert state["document"]["documentType"] == 3, state
state["readAtLocal"] = datetime.now().isoformat(timespec="seconds")
(SRC / "live_state.json").write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")

for filename, code in [
    ("components.json", "return await eda.pcb_PrimitiveComponent.getAll();"),
    ("pads.json", "return await eda.pcb_PrimitivePad.getAll();"),
    ("lines.json", "return await eda.pcb_PrimitiveLine.getAll();"),
    ("footprints.json", "return await eda.sys_FileManager.getDocumentFootprintSources();"),
]:
    result = execute(code)
    (SRC / filename).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(filename, "records:", len(result), flush=True)

source = execute("return await eda.sys_FileManager.getDocumentSource();")
assert source and len(source) > 10000
(SRC / "F407_V2.0_live.epcb").write_text(source, encoding="utf-8")
print("source chars:", len(source))
print("state:", json.dumps(state, ensure_ascii=False))

components = json.loads((SRC / "components.json").read_text(encoding="utf-8"))
uuids = [c["footprint"]["uuid"] for c in components]
code = "const f=await eda.sys_FileManager.getFootprintFileByFootprintUuid(" + json.dumps(uuids) + "," + json.dumps(state["projectUuid"]) + ",'elibz2'); if(!f)return null;const b=new Uint8Array(await f.arrayBuffer());let s='';for(let i=0;i<b.length;i+=8192)s+=String.fromCharCode(...b.subarray(i,i+8192));return {name:f.name,base64:btoa(s)};"
export = execute(code)
if export:
    (SRC / "live_footprints.elibz2").write_bytes(base64.b64decode(export["base64"]))
    print("live footprint library bytes:", (SRC / "live_footprints.elibz2").stat().st_size)
