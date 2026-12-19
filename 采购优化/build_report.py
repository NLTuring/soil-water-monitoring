import json,math
from pathlib import Path
from collections import defaultdict
from openpyxl import Workbook,load_workbook
from openpyxl.styles import Font,PatternFill,Alignment
from openpyxl.utils import get_column_letter
P=Path(__file__).parent
raw=json.loads((P/'中间资料/bom_dump.json').read_text(encoding='utf-8'))
rows=[(b,i,r) for b,ss in raw.items() for rr in ss.values() for i,r in enumerate(rr[6:],7)]
# Only same nominal ratings in the main consolidation plan; unverified candidates stay separate.
mp={'C14663':'C3012381','C60474':'C1525','C5137468':'C1525','C25744':'C60490','C38898':'C19702','C98220':'C25804','C2906982':'C25804','C2907002':'C21190'}
lookup={r[4]:r for b,i,r in rows if r[4]}
risks={
'C2884789':'长交期开关：未确认可直接替代件；须核对全部孔位/固定脚/行程/直流负载额定值，不可按13.2x7.2外形替代',
'C359962':'长交期摄像头：须原版微雪OV2640或逐针兼容模块；普通OV2640/OV5640不视为直接替代',
'C9900082903':'无法匹配且库存0；确认是否已持有Air780EG；不要直接换Air780E/EP/EC800M',
'C15849':'候选C77386 GRM188R61H105KAALD（0603 1uF±10%50V X5R）；国内库存待确认，暂保留原项',
'C25092':'候选C114765 RC0402FR-0722RL（0402 22Ω±1%62.5mW）；库存待确认，注意FR而非JR',
'C1002':'候选C107326 MMZ1608R601ATA00（0603 600Ω@100MHz 500mA DCR≤400mΩ）；快照无货，不作为现货方案',
'C406194':'条件候选C5173257 PS05TCBUL2雷卯；封装底面焊端及保护能力未核齐，暂不可直接下单替代',
'C97521':'报价单写现货但库存0：重新匹配/联系客服确认；不能据4小时发货直接判断有货',
'C401867':'快照仅5颗，每套需3颗，优先锁货',
'C780769':'快照仅50颗，每套需2颗，优先锁货',
'C28730':'快照仅29颗，每套需1颗，优先锁货',
'C8387':'商城待确认：核对新旧型号后缀及弯插尺寸；需要配套线端插头',
'C7246':'商城待确认：核对新旧型号后缀及弯插尺寸；需要配套线端插头',
}
w=Workbook();w.remove(w.active)
def sheet(name,headers,data):
 s=w.create_sheet(name);s.append(headers)
 for rr in data:s.append(rr)
 s.freeze_panes='A2';s.auto_filter.ref=s.dimensions
 for c in s[1]:c.font=Font(bold=True,color='FFFFFF');c.fill=PatternFill('solid',fgColor='245B78')
 for col in s.columns:
  letter=col[0].column_letter;s.column_dimensions[letter].width=min(58,max(14,max(len(str(c.value or '')) for c in col[:80])+2))
 for rr in s.iter_rows(min_row=2):
  for c in rr:c.alignment=Alignment(vertical='top',wrap_text=True)
 return s
notes=[
('范围','按三份2026-11-11导出报价单。每块板各1块为1套；不是整机含线束/探针/屏幕完整BOM。原始工程未修改。'),
('库存依据','原表库存和交期为导出快照，不是实时承诺。海外库存不是国内库存，7-10工作日通常不能满足1周自然日。'),
('主表规则','仅采用原三板已有、同封装同容量/阻值及主要额定参数的合并；新候选不自动替换。'),
('用量与采购','每套用量≠采购数量；合并后按MOQ给出不含备料的参考最少量。MOQ不等于下单步进，MPQ不等于必须整盘买；以结算页为准。'),
('电容限制','0402/0603/0805/1206/1210绝不跨封装合并。10uF 10V±10%不能无条件改为25V±20%；X7R不可为了统一降成X5R。'),
('条件候选','0805 10uF10V X5R可考虑向25V X5R合并，但须对比实际偏压有效容量、ESR和高度；本表保留原料。'),
('不能混用','CA-IS3722CHS/CLS默认输出高/低不同，不统一；晶振负载电容、功率电感、保险丝、USB座、开关不能按名称/外形合并。'),
('最新网络实证','底板11-11原生工程C49/C50均接ONBOARD_+3V3与GND；可筛选低于50V的合适去耦件，但本轮优先同额定50V候选，不擅自降耐压。'),
('测试点','底板TP1-TP4与核心板TP2-TP4被误配连接器；采购主表排除这些误匹配，PCB测试焊盘保留。'),
('未完成确认','开关、摄像头、Air780EG、ESD、磁珠及零库存Flash仍需用户/商城确认，不能宣布一周齐料。'),
]
sheet('使用说明',['项目','说明'],notes)
sheet('原始配单逐行',['板卡','原表行号']+['原型号','原品牌','EDA封装','原编号','原供应商料号','ID','名称','位号','单板数量','供应商','匹配状态','商品名称','匹配型号','品牌','商城封装','参数','目录','商品编号','链接','货期类型','交期','MOQ','MPQ','库存快照','原购买量','单价','税率','小计','备注'],[(b,i,*r) for b,i,r in rows])
changes=[];groups=defaultdict(list);riskrows=[]
for b,i,r in rows:
 code=r[4]
 if not code:
  riskrows.append([b,r[7],code,r[17],'误配删除','测试点误配成连接器；不买该匹配商品',r[18]]);continue
 target=mp.get(code,code);groups[target].append((b,i,r))
 if target!=code:
  t=lookup[target];changes.append([b,r[7],r[8],code,r[12],target,t[12],t[14],t[15],'同标称规格统一；下单前重查库存及器件尺寸公差',t[18]])
 if code in risks:riskrows.append([b,r[7],code,'','待确认',risks[code],r[18]])
sheet('替换与统一明细',['板卡','位号','每套数量','原料号','原型号','推荐料号','推荐型号','封装','参数','结论边界','链接'],changes)
merged=[]
for code,items in groups.items():
 t=lookup[code];qty=sum(float(r[8]) for b,i,r in items);moq=t[21] or 1
 status=risks.get(code,'按原料/统一方案重查库存后采购')
 merged.append([code,t[12],t[14],t[15],qty,moq,max(qty,float(moq)),t[23],t[19],t[20],'; '.join(f'{b}:{r[7]}' for b,i,r in items),status,t[18]])
sheet('合并采购主表',['目标料号','型号','封装','参数','每套装配量','原MOQ','1套无备料参考最少量','库存快照','原货期类别','原交期','板卡与位号','注意事项','商城链接'],merged)
sheet('异常与待确认',['板卡','位号','原料号','误配料号','状态','处理建议','原商品链接'],riskrows)
candidates=[
['C15849','C77386','GRM188R61H105KAALD','0603 1uF ±10% 50V X5R','同标称候选；国内现货待核','https://item.szlcsc.com/78514.html'],
['C25092','C114765','RC0402FR-0722RL','0402 22Ω ±1% 62.5mW','同标称候选；核50V/TCR和国内库存，不买JR 5%','https://item.szlcsc.com/116009.html'],
['C1002','C107326','MMZ1608R601ATA00','0603 600Ω@100MHz ±25% 500mA DCR≤400mΩ','仅电气候选；快照无货；还需比较阻抗频率曲线','https://item.szlcsc.com/108545.html'],
['C406194','C5173257','PS05TCBUL2（雷卯）','DFN1006-2 双向5V 0.5pF','未放行；核焊端尺寸、钳位测试电流、峰值能力、Cj最大值；不能套用同名KEC参数','https://item.szlcsc.com/5822828.html'],
]
sheet('新候选_未自动采用',['原料号','候选料号','候选型号','检索标称参数','限制与放行条件','来源'],candidates)
out=P/'三板BOM合并与替代建议.xlsx';w.save(out)
rw=load_workbook(out);assert rw['原始配单逐行'].max_row==len(rows)+1
assert sum(r[4] for r in merged)==sum(float(r[8]) for b,i,r in rows if r[4])
stats={'原配单行数':len(rows),'原有效唯一料号':len({r[4] for b,i,r in rows if r[4]}),'主方案唯一料号':len(groups),'替换涉及配单行':len(changes),'每套实物数量_不含测试焊盘':sum(r[4] for r in merged),'各板行数':{b:sum(bb==b for bb,i,r in rows) for b in raw},'统一后用量':{c:sum(float(r[8]) for b,i,r in groups[c]) for c in set(mp.values())}}
(P/'中间资料/统计.json').write_text(json.dumps(stats,ensure_ascii=False,indent=2),encoding='utf-8')
