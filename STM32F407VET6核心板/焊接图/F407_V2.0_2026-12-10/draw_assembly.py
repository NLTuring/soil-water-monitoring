"""Deterministic assembly drawings from read-only EasyEDA live coordinates."""
import json, math, re, zipfile, hashlib
from pathlib import Path
from collections import defaultdict, Counter
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.colors import HexColor
import pypdfium2 as pdfium

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "sources"
OUT = ROOT / "成品"
OUT.mkdir(exist_ok=True)
pdfmetrics.registerFont(TTFont("Yahei", r"C:\Windows\Fonts\msyh.ttc", subfontIndex=0))
pdfmetrics.registerFont(TTFont("YaheiBold", r"C:\Windows\Fonts\msyhbd.ttc", subfontIndex=0))

COMPS = json.loads((SRC/"components.json").read_text(encoding="utf-8"))
PADS = json.loads((SRC/"pads.json").read_text(encoding="utf-8"))
STATE = json.loads((SRC/"live_state.json").read_text(encoding="utf-8"))
BYREF = {c["designator"]: c for c in COMPS}
PADMAP = {p["primitiveId"]: p for p in PADS}

def parse_log(text):
    docs = defaultdict(dict)
    doc = None
    for line in text.splitlines():
        if "||" not in line:
            continue
        a, b = line.split("||", 1)
        try:
            h, v = json.loads(a), json.loads(b.rstrip("|"))
        except (ValueError, TypeError):
            continue
        if h["type"] == "DOCHEAD":
            doc = v["uuid"]
            continue
        if not doc:
            continue
        key = (h["type"], str(h.get("id","")))
        old = docs[doc].get(key)
        if old is None or h.get("ticket",0) >= old[0].get("ticket",0):
            docs[doc][key] = (h,v)
    return {d:[(h["type"],v,h.get("id")) for h,v in x.values() if isinstance(v,dict)]
            for d,x in docs.items()}

NATIVE = parse_log((SRC/"F407_V2.0_live.epcb").read_text(encoding="utf-8"))
BOARD = NATIVE[STATE["document"]["uuid"]]
with zipfile.ZipFile(SRC/"live_footprints.elibz2") as z:
    libtext = z.read(next(n for n in z.namelist() if n.endswith(".elibu"))).decode("utf-8")
FOOTS = parse_log(libtext)
assert len(COMPS)==80 and len(BYREF)==80
assert all(c["layer"]==1 for c in COMPS)
assert all(c["footprint"]["uuid"] in FOOTS for c in COMPS)

BG="#08111d"; CARD="#101e2d"; BORDER="#23384b"; TEXT="#e9f0f5"; MUTED="#9eafc0"
GROUPS = [
    ("USB", "USB / 输入与指示", "#54d3ff",
     "U3 D9 F1 R6 R9 R10 R11 R40 R41 TP6 LED3 LED4 R14 R29 R30".split()),
    ("POWER", "5V → 3.3V 电源", "#ffb45a",
     "D10 D11 U4 L2 C23 C27 C28 C29 C30 R38 R39 TP5".split()),
    ("TF", "TF / SDIO", "#ffdd65",
     "CARD1 D2 D4 D5 D6 D7 D8 D12 R1 R2 R3 R4 R5 R7 R20 C5 C6".split()),
    ("MCU", "MCU / 时钟 / 去耦", "#c7a0ff",
     "U1 X1 X2 C1 C2 C3 C4 C7 C8 C9 C10 C11 C12 C13 C14 C15 C16 C17 C18 L1 TP2".split()),
    ("CTRL", "按键 / 复位 / 调试与排针", "#68e3b0",
     "RST KEY DFU C19 C20 C21 R25 R26 R27 R28 R36 R37 H1 P1 P2".split()),
]
G = {}
for key,title,col,refs in GROUPS:
    for ref in refs:
        assert ref not in G,ref
        G[ref]=(key,title,col)
assert set(G)==set(BYREF), (set(BYREF)-set(G),set(G)-set(BYREF))

SHORT = {
    "U1":"STM32F407VET6", "U3":"USB-C 16P", "U4":"SY8089A1AAC",
    "X1":"8MHz", "X2":"32.768kHz", "CARD1":"TF 卡座",
    "D9":"USB ESD", "D10":"SS14", "D11":"SS14", "D12":"双向 ESD",
    "F1":"自恢复 0.5A", "L1":"磁珠 600Ω@100MHz", "L2":"2.2µH",
    "LED3":"红灯", "LED4":"绿灯", "P1":"2×20 排针", "P2":"2×20 排针",
    "H1":"2×5 调试", "RST":"复位键", "KEY":"用户键", "DFU":"启动键",
}
for ref in ("D2","D4","D5","D6","D7","D8"):
    SHORT[ref]="ESD 二极管"
for c in COMPS:
    ref=c["designator"]
    if ref.startswith("TP"):
        SHORT[ref]="裸测试点"
    elif ref not in SHORT:
        SHORT[ref]=c["otherProperty"].get("Value") or c.get("manufacturerId") or ref

def short_brand(c):
    s=c.get("manufacturer","")
    m=re.search(r"\(([^)]+)\)",s or "")
    return m.group(1) if m else (s or "无需采购")

def pkg(c):
    s=c.get("otherProperty",{}).get("Supplier Footprint","")
    return s or c.get("footprint",{}).get("name","")

def natural(s):
    return [int(x) if x.isdigit() else x for x in re.split(r"(\d+)",s)]

def val(ref):
    return SHORT[ref].replace("uF","µF")

def txt(c,x,y,s,size=13,col=TEXT,bold=False,align="left"):
    c.setFillColor(HexColor(col))
    c.setFont("YaheiBold" if bold else "Yahei",size)
    if align=="center": c.drawCentredString(x,y,s)
    elif align=="right": c.drawRightString(x,y,s)
    else: c.drawString(x,y,s)

def wrap(s,width,size):
    lines=[]; curr=""
    for ch in s:
        if curr and pdfmetrics.stringWidth(curr+ch,"Yahei",size)>width:
            lines.append(curr); curr=ch
        else: curr+=ch
    if curr: lines.append(curr)
    return lines

def para(c,x,y,s,width,size=12,col=MUTED,leading=None):
    leading=leading or size*1.5
    for line in wrap(s,width,size):
        txt(c,x,y,line,size,col)
        y-=leading
    return y

def arc_points(start,end,angle):
    x1,y1=start; x2,y2=end
    theta=math.radians(angle)
    d=math.hypot(x2-x1,y2-y1)
    if d<1e-9 or abs(theta)<1e-9:
        return [end]
    off=d/(2*math.tan(theta/2))
    cx=(x1+x2)/2-(y2-y1)/d*off
    cy=(y1+y2)/2+(x2-x1)/d*off
    a0=math.atan2(y1-cy,x1-cx)
    r=math.hypot(x1-cx,y1-cy)
    n=max(6,int(abs(angle)/5))
    return [(cx+r*math.cos(a0+theta*i/n),cy+r*math.sin(a0+theta*i/n))
            for i in range(1,n+1)]

def polygon_points(path):
    if not path: return []
    if path[0]=="CIRCLE":
        _,x,y,r,*_=path
        return [(x+r*math.cos(i*math.tau/48),y+r*math.sin(i*math.tau/48)) for i in range(49)]
    if path[0]=="R":
        _,x,y,w,h,*tail=path
        ang=math.radians(tail[0] if tail else 0)
        pts=[]
        for dx,dy in [(0,0),(w,0),(w,-h),(0,-h),(0,0)]:
            pts.append((x+dx*math.cos(ang)-dy*math.sin(ang),
                        y+dx*math.sin(ang)+dy*math.cos(ang)))
        return pts
    if not isinstance(path[0],(float,int)): return []
    pts=[(path[0],path[1])]; i=2; mode="L"
    while i<len(path):
        p=path[i]
        if isinstance(p,str):
            mode=p; i+=1; continue
        if mode=="L":
            if i+1>=len(path): break
            pts.append((path[i],path[i+1])); i+=2
        elif mode in ("ARC","CARC"):
            if i+2>=len(path): break
            angle,x,y=path[i:i+3]
            pts.extend(arc_points(pts[-1],(x,y),angle)); i+=3; mode="L"
        elif mode=="C":
            if i+5>=len(path): break
            x0,y0=pts[-1]; x1,y1,x2,y2,x3,y3=path[i:i+6]
            for j in range(1,17):
                t=j/16; u=1-t
                pts.append((u**3*x0+3*u*u*t*x1+3*u*t*t*x2+t**3*x3,
                            u**3*y0+3*u*u*t*y1+3*u*t*t*y2+t**3*y3))
            i+=6
        else: break
    return pts

outline = next(v["path"] for typ,v,_ in BOARD if typ=="POLY" and v.get("layerId")==11)
OUTLINE=polygon_points(outline)
BX0=min(x for x,y in OUTLINE); BX1=max(x for x,y in OUTLINE)
BY0=min(y for x,y in OUTLINE); BY1=max(y for x,y in OUTLINE)

def transformed(pt,comp=None):
    if comp is None: return pt
    a=math.radians(comp["rotation"]); x,y=pt
    return comp["x"]+x*math.cos(a)-y*math.sin(a), comp["y"]+x*math.sin(a)+y*math.cos(a)

def path_draw(c,pts,tf,stroke=BORDER,fill=None,width=1):
    if not pts: return
    p=c.beginPath(); x,y=tf(pts[0]); p.moveTo(x,y)
    for pt in pts[1:]:
        x,y=tf(pt);p.lineTo(x,y)
    c.setLineWidth(width)
    if stroke: c.setStrokeColor(HexColor(stroke))
    if fill: c.setFillColor(HexColor(fill))
    c.drawPath(p,stroke=bool(stroke),fill=bool(fill))

def component_pads(c):
    out=[]
    for cp in c.get("pads",[]):
        p=PADMAP.get(c["primitiveId"]+cp["primitiveId"])
        if p is None:
            p=PADMAP.get(cp["primitiveId"])
        if p: out.append(p)
    return out

def comp_bbox(c):
    pads=component_pads(c)
    if not pads: return c["x"]-12,c["y"]-12,c["x"]+12,c["y"]+12
    xs=[];ys=[]
    for p in pads:
        shape=p["pad"];w=shape[1] if isinstance(shape[1],(int,float)) else 15
        h=shape[2] if len(shape)>2 and isinstance(shape[2],(int,float)) else w
        # Conservative screen bounds, exact pads are rendered separately.
        a=p.get("rotation",0)
        dx=(abs(math.cos(a))*w+abs(math.sin(a))*h)/2
        dy=(abs(math.sin(a))*w+abs(math.cos(a))*h)/2
        xs.extend([p["x"]-dx,p["x"]+dx]);ys.extend([p["y"]-dy,p["y"]+dy])
    return min(xs),min(ys),max(xs),max(ys)

def marker_pad(c,number):
    return next((p for p in component_pads(c) if p["padNumber"]==number),None)

def primitives_draw(c,comp,tf,color):
    records=FOOTS[comp["footprint"]["uuid"]]
    for typ,v,_ in records:
        layer=v.get("layerId")
        if layer not in (3,9,48): continue
        def tr(pt): return tf(transformed(pt,comp))
        col=color if layer==3 else "#344d61"
        w=.9 if layer==3 else .55
        if typ=="LINE":
            path_draw(c,[(v["startX"],v["startY"]),(v["endX"],v["endY"])],tr,col,width=w)
        elif typ in ("POLY","FILL"):
            paths=v.get("path",[])
            if paths and not isinstance(paths[0],list): paths=[paths]
            for path in paths:
                path_draw(c,polygon_points(path),tr,col,width=w)
        elif typ in ("ARC","CARC"):
            start=(v["startX"],v["startY"]);end=(v["endX"],v["endY"])
            path_draw(c,[start]+arc_points(start,end,v.get("angle",0)),tr,col,width=w)

def pad_draw(c,p,tf,scale,color):
    x,y=tf((p["x"],p["y"])); shape=p["pad"]
    kind=shape[0]
    if kind in ("RECT","ELLIPSE","ROUND","OVAL","NGON"):
        w=float(shape[1])*scale
        h=float(shape[2])*scale if len(shape)>2 else w
        if kind=="NGON": h=w
        c.saveState();c.translate(x,y);c.rotate(math.degrees(p.get("rotation",0)))
        c.setFillColor(HexColor("#bd9b72"));c.setStrokeColor(HexColor(color));c.setLineWidth(.45)
        if kind in ("ELLIPSE","ROUND") and abs(w-h)<.1:
            c.circle(0,0,w/2,stroke=1,fill=1)
        elif kind=="ELLIPSE": c.ellipse(-w/2,-h/2,w/2,h/2,stroke=1,fill=1)
        elif kind in ("ROUND","OVAL"): c.roundRect(-w/2,-h/2,w,h,min(w,h)/2,stroke=1,fill=1)
        else: c.rect(-w/2,-h/2,w,h,stroke=1,fill=1)
        hole=p.get("hole")
        if hole and len(hole)>1:
            hw=float(hole[1])*scale;hh=float(hole[2])*scale if len(hole)>2 else hw
            c.setFillColor(HexColor(BG));c.setStrokeColor(HexColor("#697f92"))
            c.ellipse(-hw/2,-hh/2,hw/2,hh/2,stroke=1,fill=1)
        c.restoreState()
    elif kind=="POLYGON":
        # The live API flattens polygon pads into absolute PCB coordinates.
        paths=shape[1]
        if paths and not isinstance(paths[0],list): paths=[paths]
        for path in paths:
            path_draw(c,polygon_points(path),tf,color,"#bd9b72",.45)
        hole=p.get("hole")
        if hole and len(hole)>1:
            rr=float(hole[1])*scale/2
            c.setFillColor(HexColor(BG));c.circle(x,y,rr,stroke=0,fill=1)
    elif kind=="POLY":
        paths=shape[1]
        if paths and not isinstance(paths[0],list): paths=[paths]
        a=p.get("rotation",0)
        def local_tf(pt):
            dx,dy=pt
            return tf((p["x"]+dx*math.cos(a)-dy*math.sin(a),
                       p["y"]+dx*math.sin(a)+dy*math.cos(a)))
        for path in paths:
            path_draw(c,polygon_points(path),local_tf,color,"#bd9b72",.45)

def rect_overlap(a,b):
    return max(0,min(a[2],b[2])-max(a[0],b[0]))*max(0,min(a[3],b[3])-max(a[1],b[1]))

LABEL_AUDIT=[]
def board_draw(c,rect,crop=None,active=None,label_size=9,values=True):
    x,y,w,h=rect
    crop=crop or (BX0,BY0,BX1,BY1)
    x0,y0,x1,y1=crop
    scale=min(w/(x1-x0),h/(y1-y0))
    ox=x+(w-(x1-x0)*scale)/2;oy=y+(h-(y1-y0)*scale)/2
    def tf(pt): return ox+(pt[0]-x0)*scale,oy+(pt[1]-y0)*scale
    c.saveState()
    clip=c.beginPath();clip.rect(x,y,w,h);c.clipPath(clip,stroke=0)
    path_draw(c,OUTLINE,tf,"#385a70","#0b1822",1.7)
    for cc in COMPS:
        ref=cc["designator"]; col=G[ref][2]
        if active and ref not in active: col="#283f50"
        primitives_draw(c,cc,tf,col)
    for cc in COMPS:
        ref=cc["designator"]; col=G[ref][2] if not active or ref in active else "#283f50"
        for pp in component_pads(cc): pad_draw(c,pp,tf,scale,col)
    c.restoreState()
    selected=[cc for cc in COMPS if (not active or cc["designator"] in active)
              and x0<=cc["x"]<=x1 and y0<=cc["y"]<=y1]
    blockers=[]
    for cc in COMPS:
        bx0,by0,bx1,by1=comp_bbox(cc)
        xx0,yy0=tf((bx0,by0));xx1,yy1=tf((bx1,by1))
        blockers.append((xx0-1,yy0-1,xx1+1,yy1+1))
    occupied=[]
    for cc in sorted(selected,key=lambda q: (len(component_pads(q))<4,-q["y"],q["x"])):
        ref=cc["designator"];col=G[ref][2]
        cx,cy=tf((cc["x"],cc["y"]))
        short=val(ref)
        interior=ref in ("U1","U3","CARD1","P1","P2","H1","RST","KEY","DFU","X1","X2","U4")
        # Large IC/connector bodies have room for fixed identification.
        if interior:
            if ref in ("P1","P2"):
                txt(c,cx,cy,ref,18,col,True,"center")
                txt(c,cx,cy-19,"2×20",10,MUTED,False,"center")
            elif ref=="H1":
                txt(c,cx,cy,ref+" 调试",11,col,True,"center")
            else:
                t=ref
                if values and ref in ("U3","CARD1","X1","X2"):
                    t=ref+"  "+short
                f=label_size+2 if ref!="U1" else 26
                txt(c,cx,cy,t,f,col,True,"center")
                if ref=="U1": txt(c,cx,cy-26,"STM32F407VET6",15,TEXT,False,"center")
            continue
        t=ref + (" "+short if values else "")
        f=label_size
        tw=pdfmetrics.stringWidth(t,"YaheiBold",f)+8; th=f+5
        bx0,by0,bx1,by1=comp_bbox(cc);bl,bb=tf((bx0,by0));br,bt=tf((bx1,by1))
        candidates=[]
        for gap in (5,15,30,48,70,95,125):
            candidates.extend([
                (br+gap,cy-th/2),(bl-gap-tw,cy-th/2),
                (cx-tw/2,bt+gap),(cx-tw/2,bb-gap-th),
                (br+gap,bt+gap),(bl-gap-tw,bt+gap),
                (br+gap,bb-gap-th),(bl-gap-tw,bb-gap-th),
            ])
        best=None
        for lx,ly in candidates:
            box=(lx,ly,lx+tw,ly+th)
            if box[0]<x+3 or box[2]>x+w-3 or box[1]<y+3 or box[3]>y+h-3: continue
            collide=sum(rect_overlap(box,b) for b in occupied)
            physical=sum(rect_overlap(box,b) for b in blockers)
            distance=math.hypot(lx+tw/2-cx,ly+th/2-cy)
            cost=collide*10000+physical*100+distance
            if best is None or cost<best[0]: best=(cost,box,collide,physical)
        if best is None: raise RuntimeError("label cannot be placed: "+ref)
        _,box,collide,physical=best
        occupied.append(box)
        LABEL_AUDIT.append({"ref":ref,"crop":crop,"overlap_labels":round(collide,3),
                            "overlap_geometry":round(physical,3),"box":box})
        lx,ly,rx,ry=box
        ex=min(max(cx,lx),rx);ey=min(max(cy,ly),ry)
        c.setStrokeColor(HexColor(col));c.setLineWidth(.45);c.line(cx,cy,ex,ey)
        c.setFillColor(HexColor(BG));c.roundRect(lx,ly,tw,th,2,stroke=0,fill=1)
        txt(c,lx+4,ly+3,t,f,col,True)
    # Explicit design pin markers, never infer the body stripe.
    markers=[("U1","1","1"),("U4","1","1"),("D9","1","1"),
             ("D10","2","K"),("D11","2","K"),("LED3","1","K"),("LED4","1","K"),
             ("P1","1","1"),("P2","1","1"),("H1","1","1"),("X1","1","1")]
    for ref,num,label in markers:
        if active and ref not in active:continue
        pp=marker_pad(BYREF[ref],num)
        if not pp or not (x0<=pp["x"]<=x1 and y0<=pp["y"]<=y1):continue
        px,py=tf((pp["x"],pp["y"]))
        c.setStrokeColor(HexColor("#ff7381"));c.setLineWidth(1.4)
        c.circle(px,py,max(4,scale*9),stroke=1,fill=0)
        txt(c,px+5,py+5,label,max(8,label_size-1),"#ff8f98",True)
    return tf,scale

def grouped_entries(refs,sort=True):
    buckets={}
    for ref in refs:
        cc=BYREF[ref]
        key=(cc.get("supplierId"),val(ref),pkg(cc),short_brand(cc))
        buckets.setdefault(key,[]).append(ref)
    vals=[]
    for (sku,v,p,b),refs in buckets.items():
        vals.append({"refs":sorted(refs,key=natural),"sku":sku,"value":v,"pkg":p,"brand":b,
                     "color":G[refs[0]][2]})
    return vals

def entry_height(entry,width,font=13):
    return max(1,len(wrap(" / ".join(entry["refs"]),width-26,font+1)))*(font+5)+font*2+19

def entry_draw(c,entry,x,y,width,font=13):
    height=entry_height(entry,width,font)
    c.setFillColor(HexColor(CARD));c.roundRect(x,y-height,width,height-4,5,stroke=0,fill=1)
    c.setFillColor(HexColor(entry["color"]));c.rect(x,y-height,3,height-4,stroke=0,fill=1)
    yy=y-font-4
    for line in wrap(" / ".join(entry["refs"]),width-26,font+1):
        txt(c,x+13,yy,line,font+1,entry["color"],True);yy-=font+5
    txt(c,x+13,yy,entry["value"]+"  ·  "+entry["pkg"],font,TEXT); yy-=font+5
    txt(c,x+13,yy,entry["brand"]+"  ·  "+(entry["sku"] or "裸焊盘，无需采购"),font,MUTED)
    return y-height-3

def common_header(c,w,h,title,subtitle):
    c.setFillColor(HexColor(BG));c.rect(0,0,w,h,stroke=0,fill=1)
    txt(c,42,h-54,title,29,TEXT,True)
    txt(c,43,h-83,subtitle,13,MUTED)
    c.setStrokeColor(HexColor(BORDER));c.setLineWidth(1);c.line(42,h-102,w-42,h-102)

def overview():
    path=OUT/"F407_V2.0_正面焊接总图.pdf"
    w,h=2100,2000
    c=canvas.Canvas(str(path),pagesize=(w,h))
    c.setTitle("F407 V2.0 正面焊接总图 - 2026-12-10")
    common_header(c,w,h,"F407 V2.0 | 正面焊接总图",
                  "EDA 实时读取 · 80 个元件/测试点 · 77 个采购器件 · 全部顶面 · USB-C 朝上 · 非 1:1")
    leftx,leftw,rightx,rightw=42,535,1523,535
    yleft=yright=h-130
    # The two side lists are grouped by function and supplier, not by physical guess.
    for keys,target in [(["USB","POWER"],"left"),(["TF","MCU","CTRL"],"right")]:
        y=yleft if target=="left" else yright
        x=leftx if target=="left" else rightx
        for key,title,col,refs in GROUPS:
            if key not in keys:continue
            txt(c,x,y,title,17,col,True);y-=15
            for entry in grouped_entries(refs):
                y=entry_draw(c,entry,x,y,leftw,11)
            y-=17
        if target=="left":yleft=y
        else:yright=y
    # Center board drawing.
    board_draw(c,(627,445,846,1110),label_size=8.8,values=False)
    txt(c,1050,1580,"TOP VIEW · 元件面俯视 / 不镜像",14,MUTED,False,"center")
    txt(c,1050,412,"红圈 1 = 设计 1 脚；K = 设计阴极端",13,"#ff8f98",False,"center")
    txt(c,1050,388,"按图上位号在两侧找到规格、厂家与立创编号",12,MUTED,False,"center")
    txt(c,657,1820,"分区配色",19,TEXT,True)
    yy=1780
    for key,title,col,refs in GROUPS:
        c.setFillColor(HexColor(col));c.roundRect(657,yy-3,12,12,3,stroke=0,fill=1)
        txt(c,684,yy,title,14,col);yy-=30
    txt(c,657,302,"使用方法",18,TEXT,True)
    para(c,657,272,"先按位号定位，再对照厂家与立创编号找料。密集区域请使用分区放大图；同阻值/容值但封装或料号不同，不直接互换。",760,14)
    footer_y=92
    c.setStrokeColor(HexColor(BORDER));c.line(42,footer_y+28,w-42,footer_y+28)
    txt(c,42,footer_y,"V2.0 注意：C21 要按当前 BOM 安装；TP2 / TP5 / TP6 是裸测试焊盘，无需采购。",13,TEXT,True)
    txt(c,42,footer_y-24,"R14 当前列入 BOM；原理图有省电可不贴提示，是否省略与电源指示灯一起确认。未擅自替换旧版采购料号。",12,MUTED)
    txt(c,w-42,footer_y-49,"数据读取 2026-12-10 · 布局已与 2026-12-05 制板文件同名元件核对",11,MUTED,False,"right")
    if min(yleft,yright)<135:
        raise RuntimeError(f"legend overflow: {yleft}, {yright}")
    c.save()
    return path

DETAILS=[
    ("01_USB与输入指示","USB / 输入与指示", (245,1725,950,2650), ["USB"]),
    ("02_电源降压","5V → 3.3V 电源", (280,1440,1040,1990), ["POWER"]),
    ("03_TF与SDIO","TF / SDIO", (970,1160,1715,2595), ["TF"]),
    ("03b_TF保护与上拉近景","TF 保护 / 上拉近景", (970,1800,1665,2140), ["TF"]),
    ("04_MCU与时钟","MCU / 晶振 / 去耦", (285,455,1615,1510), ["MCU"]),
    ("05_按键与调试排针","按键 / 复位 / 调试与排针", (0,0,1920,1520), ["CTRL"]),
]

def detail_page(c,number,title,crop,keys):
    w,h=1800,1250
    common_header(c,w,h,f"F407 V2.0 | {title} 放大图",
                  "同总图方向：USB-C 朝上 · 彩色为当前区域 · 其他区域淡化 · 旁注短线对应实际元件位置")
    refs=[r for key,_,_,rr in GROUPS if key in keys for r in rr]
    board_draw(c,(48,143,1125,955),crop=crop,active=set(refs),label_size=13,values=True)
    x,y=1210,h-133
    for key,tt,col,rr in GROUPS:
        if key not in keys:continue
        txt(c,x,y,tt,18,col,True);y-=16
        for entry in grouped_entries(rr):
            y=entry_draw(c,entry,x,y,545,12)
        y-=12
    # Tight MCU passives are separated by leader lines; no guessed value labels.
    if y<145: raise RuntimeError(f"detail legend overflow {title}: {y}")
    c.setStrokeColor(HexColor(BORDER));c.line(42,118,w-42,118)
    notes={
        "01_USB与输入指示":"注意：R6 / R9 是 0Ω；LED3 / LED4 红圈 K 为阴极。R14 是否选装另行确认。",
        "02_电源降压":"注意：D10 / D11 红圈 K 是 2 脚；U4 红圈 1 为设计 1 脚。L2 是电感，不是磁珠。",
        "03_TF与SDIO":"注意：D2 / D4 / D5 / D6 / D7 / D8 同料；R7 为 22Ω，不与 47kΩ 上拉电阻混放。",
        "03b_TF保护与上拉近景":"近景只显示卡座下方密集区；CARD1 全貌和 MCU 侧 R7 请看 TF 总览页或正面总图。",
        "04_MCU与时钟":"注意：C1 / C2 = 20pF；C3 / C4 = 12pF；不同料号的 100nF 不自动合并替换。",
        "05_按键与调试排针":"注意：C21 当前为 100nF 正常装配；RST 与 KEY / DFU 的采购编号不同。",
    }
    txt(c,42,84,notes[number],14,TEXT,True)
    txt(c,42,57,"1 / K 标记按设计焊盘定义，器件外壳方向需与实物数据手册对应；不是原理图/ERC/DRC 复审。",12,MUTED)
    txt(c,w-42,30,"2026-12-10 · 只读提取，不改动 EDA 工程",11,MUTED,False,"right")

def details():
    path=OUT/"F407_V2.0_分区焊接放大图.pdf"
    c=canvas.Canvas(str(path),pagesize=(1800,1250))
    c.setTitle("F407 V2.0 分区焊接放大图 - 2026-12-10")
    for number,title,crop,keys in DETAILS:
        detail_page(c,number,title,crop,keys);c.showPage()
    c.save()
    return path

def render_pdf(path,names,scale=2):
    doc=pdfium.PdfDocument(str(path))
    for i,page in enumerate(doc):
        image=page.render(scale=scale).to_pil().convert("RGB")
        image.save(OUT/names[i],dpi=(144,144))
        preview=image.copy();preview.thumbnail((1800,1400))
        preview.save(ROOT/(Path(names[i]).stem+"_预览.png"))
        print(names[i],image.size)

def inventory():
    lines=["F407 V2.0 焊接用料核对清单", "数据：2026-12-10 嘉立创EDA当前文档实时读取",
           "80 个位号 = 77 个需采购器件 + 3 个裸测试点；全部位于顶面。",
           "不自动继承 V1.0 手动替换采购料；此表是当前 EDA 设计料号，不是实际发货确认。",
           "当前 C21 加入 BOM，勿沿用旧版 C21 不装。R14 有可省电选装提示，当前 BOM 仍列入。",
           ""]
    for key,title,col,refs in GROUPS:
        lines += [title,"="*45]
        for entry in grouped_entries(refs):
            lines.append(" / ".join(entry["refs"])+" | "+entry["value"]+" | "+entry["pkg"]+
                         " | "+entry["brand"]+" | "+(entry["sku"] or "裸焊盘，无需采购"))
        lines.append("")
    lines += ["逐位号完整型号（保留厂家原文，供查找料袋）","="*45]
    for ref in sorted(BYREF,key=natural):
        cc=BYREF[ref]
        lines.append(f'{ref}: {val(ref)} | {pkg(cc)} | {cc.get("manufacturer") or "-"} | '
                     f'{cc.get("manufacturerId") or "-"} | {cc.get("supplierId") or "无需采购"}')
    (OUT/"F407_V2.0_用料核对清单.txt").write_text("\n".join(lines),encoding="utf-8")
    manifest={
        "readState":STATE,
        "componentCount":len(COMPS),
        "purchasableCount":sum(bool(c.get("supplierId")) for c in COMPS),
        "bareTestPoints":[c["designator"] for c in COMPS if not c.get("supplierId")],
        "partRefs":sorted(BYREF,key=natural),
        "allTop":all(c["layer"]==1 for c in COMPS),
        "footprintDocuments":len(FOOTS),
        "boardBoundingBoxMil":[BX0,BY0,BX1,BY1],
        "pdfChecks":"Must inspect rendered PNGs before final delivery.",
        "sha256":{p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in SRC.iterdir() if p.is_file()},
    }
    (OUT/"数据来源与校验.json").write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding="utf-8")

if __name__=="__main__":
    inventory()
    a=overview();b=details()
    render_pdf(a,["F407_V2.0_正面焊接总图.png"],scale=2)
    render_pdf(b,["F407_V2.0_"+d[0]+".png" for d in DETAILS],scale=2)
    (ROOT/"label_layout_audit.json").write_text(json.dumps(LABEL_AUDIT,ensure_ascii=False,indent=2),encoding="utf-8")
    print("components",len(COMPS),"footprints",len(FOOTS),"labels",len(LABEL_AUDIT),
          "label collisions",sum(a["overlap_labels"]>0 for a in LABEL_AUDIT))
