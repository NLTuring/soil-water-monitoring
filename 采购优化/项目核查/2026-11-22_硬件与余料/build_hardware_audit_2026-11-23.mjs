import fs from 'node:fs/promises';
import path from 'node:path';
import { Workbook, SpreadsheetFile } from '@oai/artifact-tool';

const root = 'C:/Users/17922/Documents/PROJECT/水土信息检测系统/项目核查/2026-11-22_硬件与余料';
const out = path.join(root, 'outputs/hardware-audit-20261123');
const raw = JSON.parse(await fs.readFile(path.join(root, 'actual_inventory_audit.json'), 'utf8'));
const packageText=x=>['402','603','805'].includes(String(x))?String(x).padStart(4,'0'):x;
const data = {
 orders:raw.order_rows.map(x=>({row:x.source_row,sku:x.part,model:x.model,package:packageText(x.package),quantity:x.purchase_qty,shipped:x.shipped_qty,unit:'个',status:'订购量 = 发货量'})),
 inventory:raw.records.map(x=>({
  sku:x.candidate_equivalent_skus?.length>1?`${x.part} 等效组`:x.part,
  model:`${x.model}\n${x.description.length<33?x.description:x.description.slice(0,30)+'…'}\n${packageText(x.package)}`,
  core:x.board_quantities['核心板']||0,base:x.board_quantities['底板']||0,signal:x.board_quantities['信号板']||0,
  core_refs:x.board_designators['核心板'],base_refs:x.board_designators['底板'],signal_refs:x.board_designators['信号板'],
  order_skus:x.purchased_skus,
  notes:[...x.notes,`对应订单：${x.purchased_skus.join('、')||'本单未覆盖'}`,x.candidate_equivalent_skus?.length>1?`等效组：${x.candidate_equivalent_skus.join('、')}；组内装用分配未知。`:'',x.part==='C5199800'?'CN1/CN2 测试针是否实装待核；若仅保留裸焊盘，将 H 列改 -2，余量由 3 改 5。':''].filter(Boolean).join('；'),
  expected:x,
  sort_rank:x.purchase_qty===null?7:x.remaining<0?0:x.remaining===0?1:x.remaining<x.per_set?2:x.remaining<2*x.per_set?3:x.remaining<=4?4:9
 }))
};
const plan = JSON.parse(await fs.readFile(path.join(root, 'hardware_purchase_plan_2026-11-23.json'), 'utf8'));
const pins = JSON.parse(await fs.readFile(path.join(root, 'baseboard_interfaces_findings.json'), 'utf8'));
await fs.mkdir(out, {recursive:true});
const wb = Workbook.create();
const shop = wb.worksheets.add('补购与验证');
const assembly = wb.worksheets.add('装配与接线');
const inv = wb.worksheets.add('余料核算');
const iface = wb.worksheets.add('接口针表');
const orders = wb.worksheets.add('订单明细');
const navy='#17324D', teal='#087F8C', pale='#EFF6FA', gray='#536273', blue='#1768B2', orange='#FFF0D9';

function base(sh, last, widths) {
  sh.showGridLines=false;
  sh.getRange(`A1:${last}`).format.font={name:'Microsoft YaHei',size:10,color:'#182C3C'};
  sh.getRange(`A1:${last}`).format.verticalAlignment='center';
  sh.getRange(`A1:${last}`).format.rowHeight=24;
  for(const [col,width] of Object.entries(widths)) sh.getRange(`${col}1:${col}${last.match(/\d+$/)[0]}`).format.columnWidth=width;
  sh.tabColor=teal;
}
function merged(sh,range,text,fill=null,size=10,color=gray,bold=false) {
  const r=sh.getRange(range); r.merge();
  sh.getRange(range.split(':')[0]).values=[[text]];
  r.format.font={name:'Microsoft YaHei',size,color,bold};
  r.format.wrapText=true;
  if(fill) r.format.fill=fill;
}
function title(sh,end,text,sub) {
  merged(sh,`A1:${end}1`,text,navy,18,'#FFFFFF',true);
  sh.getRange('A1').format.rowHeight=40;
  merged(sh,`A2:${end}2`,sub,null,10,gray);
  sh.getRange('A2').format.rowHeight=34;
}
function header(sh,range) {
  const r=sh.getRange(range);r.format.fill=teal;
  r.format.font={name:'Microsoft YaHei',size:10,color:'#FFFFFF',bold:true};
  r.format.wrapText=true;r.format.rowHeight=34;
}
function rows(sh,start,values,endCol,heights=48) {
  if(!values.length)return;
  const end=start+values.length-1;
  sh.getRange(`A${start}:${endCol}${end}`).values=values;
  sh.getRange(`A${start}:${endCol}${end}`).format.wrapText=true;
  sh.getRange(`A${start}:${endCol}${end}`).format.rowHeight=heights;
  for(let r=start;r<=end;r++)if((r-start)%2===0)sh.getRange(`A${r}:${endCol}${r}`).format.fill=pale;
}

function hyperlink(sh, cell, url, label) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !['item.szlcsc.com','www.lcsc.com','www.conbeone.com','lcsccable.com','s.taobao.com','www.waveshare.net','ic-item.jd.com','search.jd.com','www.jst-mfg.com','www.jst.com','item.jd.com','proea45c7-pic1.ysjianzhan.cn','wiki.lckfb.com','www.waveshare.com','www.huayunit.com'].includes(u.hostname)) throw new Error(`Unrecognized source URL: ${url}`);
  const quoted = x=>`"${x.replaceAll('"','""')}"`;
  const range=sh.getRange(cell);
  range.formulas=[[`=HYPERLINK(${quoted(url)},${quoted(label)})`]];
  range.format.font.color=blue;
}
function bar(sh,row,last,text) {
  merged(sh,`A${row}:${last}${row}`,text,teal,11,'#FFFFFF',true);
  sh.getRange(`A${row}`).format.rowHeight=28;
}
function note(sh,row,last,text,fill,height=38) {
  merged(sh,`A${row}:${last}${row}`,text,fill);
  sh.getRange(`A${row}`).format.rowHeight=height;
}

// Consolidated shopping, with a separate tab for numbered assembly checks.
const sfirst=7, slast=sfirst+plan.purchase_items.length-1;
base(shop,`G${slast+11}`,{A:17,B:30,C:18,D:28,E:40,F:48,G:18});
title(shop,'G','水土信息检测系统｜补购清单','2026-11-23　｜　4G、板间线束、TF、屏幕与 U27 相机；点击右列可打开商品、机构或询价页。');
note(shop,4,'G','本轮优先：天线、正式线束、TF 卡；准备试屏和相机时再买对应配套。线束 A（成品/定制）与 B（自制）二选一；TF 只买一张。',orange,30);
shop.getRange('A6:G6').values=[['购买分组','项目','用量 / 建议','立创编号或型号','选型要求','到货 / 装配核对','购买 / 询价']];
header(shop,'A6:G6');
rows(shop,sfirst,plan.purchase_items.map(p=>[...p.slice(0,6),null]),'G',52);
shop.tables.add(`A6:G${slast}`,true,'Shopping_20261123');
plan.purchase_items.forEach((p,i)=>{if(p[6])hyperlink(shop,`G${sfirst+i}`,p[6],p[7]);});
shop.getRange(`D${sfirst}:D${slast}`).format.font.bold=true;
shop.getRange('A8').format.fill=orange;
shop.getRange(`A${sfirst+plan.purchase_items.findIndex(x=>x[0]==='相机 · 首选')}`).format.fill=orange;
bar(shop,slast+2,'G','现有件与下一步');
note(shop,slast+3,'G','已有：两块工作板的 PCB 端 JST 座、核心板卡座、RS485 探针、DC1 12 V 适配器。继续使用；底板 FPC1 若已焊不重复买，空焊先找已购料 C2856802。',pale,38);
note(shop,slast+4,'G','余料：采购源为 SO26111154504。打开「余料核算」筛 L 列查看低余料、M 列看补到目标的建议数量；按实际库存和返修、拆件回收修正 H 列后下单。',pale,38);
note(shop,slast+5,'G','验证顺序：4G 天线 + SIM + 正式线束 → 远端收到实际探针消息 → TF 写读 → 屏幕试装与显示 → U27 读 ID 和抓首帧。其他接口按需要逐个验证。',null,34);
note(shop,slast+6,'G','链接与料号用于锁定型号。付款前核对可售、起订、线长、发货端子型号和商品选项；定制图纸、相机跳线和屏幕脚号见「装配与接线」。',null,34);
shop.freezePanes.freezeRows(6);

base(assembly,'E80',{A:22,B:23,C:29,D:44,E:57});
title(assembly,'E','屏幕、相机与正式板间线束｜装配与接线','依据当前底板、核心板生产数据、V4.1 信号板和模块原理图。全部接口先断电核脚；上电联调需用实物验证。');
bar(assembly,4,'E','屏幕出线与相机试装');
plan.fit_checks.forEach(([label,text],i)=>{
  const r=5+i;
  assembly.getRange(`A${r}`).values=[[label]];
  assembly.getRange(`A${r}`).format.font.bold=true;
  if(i%2===0) assembly.getRange(`A${r}`).format.fill=pale;
  merged(assembly,`B${r}:E${r}`,text,i%2===0?pale:null,10,'#182C3C');
  assembly.getRange(`A${r}`).format.rowHeight=46;
});
bar(assembly,12,'E','U27 孔位｜从板的元件面看，底板左边缘在左');
assembly.getRange('A13:B13').values=[['靠左板边的一排','靠板中心的一排']];header(assembly,'A13:B13');
rows(assembly,14,Array.from({length:9},(_,i)=>[18-i,1+i]),'B',24);
assembly.getRange('A14:B22').format.horizontalAlignment='center';
assembly.getRange('A14:B14').format.fill=orange;
assembly.getRange('A14:B14').format.font.bold=true;
merged(assembly,'C14:E16','示意仅用于辨认方向。第一对是 18 / 1：18 脚应导通 GND，1 脚应导通 3.3 V；从第一对沿两排向另一端为 17 / 2、16 / 3，直到 10 / 9。请同时核对板面 1 脚标记。',orange,10,'#182C3C');
merged(assembly,'C18:E20','两排各 9P。请按下表逐芯接线，尤其是时钟方向、SCCB、3.3 V/GND 和 PWDN。微雪 P1 的编号排列与 U27 不同。',pale,10,'#182C3C');
bar(assembly,24,'E','底板 U27 ↔ 微雪 OV5640 A 型相机 P1（SKU 13926）');
assembly.getRange('A25:E25').values=[['底板 U27 脚号','底板信号 / MCU','相机 P1 脚号','相机信号','说明']];header(assembly,'A25:E25');
rows(assembly,26,plan.camera_pins,'E',34);
for(const r of [28,31,35])assembly.getRange(`A${r}:E${r}`).format.fill=orange;
note(assembly,45,'E','此表按微雪 OV5640 A 型画。原厂旧 OV2640 的接法相同但已标停产，仅供已有模块参考。其它 PCB 版本按它自己的资料核对，不可套用。',pale);
bar(assembly,47,'E','现有两只 JST XA 板端座｜交给商家的 6 芯导通表');
assembly.getRange('A48:E48').values=[['底板 CN1','V4.1 信号板 CN2','功能','信号 / 用途','两端导通']];header(assembly,'A48:E48');
rows(assembly,49,plan.harness_pins,'E',35);
note(assembly,56,'E','按两端胶壳的 1 脚查接线图；两端都不接板，逐芯测 1↔1 到 6↔6 导通，查不同芯之间无短路。供电保留两条 5 V 和两条 GND；两端编号/线色可能不同于直觉，不凭颜色判电源。',orange,44);
note(assembly,57,'E','康比旺的 CB030552 图纸是同号导通，厂商名为双头反向；同系列 CB030551 图纸为 1↔6、2↔5、3↔4。询价时确认成品的原厂胶壳和端子型号，再按导通结果验收。',pale,40);
bar(assembly,59,'E','关键资料｜可点击');
plan.sources.forEach(([item,label,url],i)=>{
  const r=60+i;
  assembly.getRange(`A${r}:B${r}`).merge();assembly.getRange(`A${r}`).values=[[item]];
  assembly.getRange(`C${r}:E${r}`).merge();hyperlink(assembly,`C${r}`,url,label);
  assembly.getRange(`A${r}:E${r}`).format.rowHeight=29;
  if(i%2===0)assembly.getRange(`A${r}:E${r}`).format.fill=pale;
});
note(assembly,67,'E','本地板图依据：底板生产 Gerber（2026-11-11）与 EDA 快照（2026-11-20），核心板 F407 Core V1.0 生产 Gerber，信号板 V4.1 端子网络。FPC 夹层净高需在实际插合后确认。',null,38);
assembly.freezePanes.freezeRows(4);

// The real purchase order stays as a separate source schedule.
const orow=7, olast=orow+data.orders.length-1, obound=Math.max(olast,240);
base(orders,`I${obound}`,{A:8,B:16,C:38,D:22,E:13,F:13,G:14,H:18,I:43});
orders.tabColor='#AAB7C3';
title(orders,'I','订单明细｜实购来源','订单：SO26111154504　｜　下单时间：2026-11-11 23:35　｜　原文件：立创商城订单详情-SO26111154504.xls');
merged(orders,'A4:I4','订购数用于余料核算；发货不等于已签收。原文件未提供返修损耗、退货和拆件回收记录。',orange);
orders.getRange('A6:I6').values=[['来源行','料号','型号 / 描述','封装','订购数量','发货数量','单位','来源 / 状态','备注']];header(orders,'A6:I6');
rows(orders,orow,data.orders.map(x=>[x.row,x.sku,x.model,x.package,x.quantity,x.shipped,x.unit||'个',x.status||'订单与发货记录',x.notes||'']),'I',34);
orders.getRange(`E${orow}:F${obound}`).setNumberFormat('0');
orders.getRange(`E${orow}:E${olast}`).format.font.color=blue;
orders.tables.add(`A6:I${olast}`,true,'ActualOrderLines');
orders.freezePanes.freezeRows(6);orders.freezePanes.freezeColumns(2);

// Inventory has one authoritative assembly count control and formulas.
const sorted=[...data.inventory].sort((a,b)=>(a.sort_rank??9)-(b.sort_rank??9)||a.sku.localeCompare(b.sku,'en',{numeric:true}));
const first=9, last=first+sorted.length-1;
base(inv,`Q${last+5}`,{A:22,B:35,C:10,D:10,E:10,F:13,G:13,H:13,I:13,J:12,K:13,L:17,M:16,N:27,O:32,P:29,Q:60});
title(inv,'M','余料核算｜实际订单 − 名义装配耗用','名义余量：按订单购买数量及 BOM 扣算；额外损耗、未贴件和拆件回收可在 H 列调整。等效组内各 SKU 分配未知时，只计算组总量。');
merged(inv,'A3:M3','实焊数量已由用户确认。订购不足以证明全部到货；订单未覆盖的物料保留未知，不按 0 个缺货处理。',orange);
inv.getRange('A4:H4').values=[['核心板 / 块',1,'底板 / 块',1,'信号板 / 块',2,'目标再装 / 套',2]];
for(const c of ['B4','D4','F4','H4']){inv.getRange(c).format.fill='#E3F0FF';inv.getRange(c).format.font={color:blue,bold:true};}
inv.getRange('A5:H5').values=[['核算物料组',sorted.length,'低余料组',null,'订单未覆盖',null,'数量待核',null]];
inv.getRange('D5').formulas=[[`=COUNTIFS(L${first}:L${last},"用尽")+COUNTIFS(L${first}:L${last},"不足1套")+COUNTIFS(L${first}:L${last},"仅够1套")+COUNTIFS(L${first}:L${last},"≤4个")`]];
inv.getRange('F5').formulas=[[`=COUNTIFS(L${first}:L${last},"订单未覆盖")`]];
inv.getRange('H5').formulas=[[`=COUNTIFS(L${first}:L${last},"核对数量")`]];
merged(inv,'A6:M6','筛选 L 列查看低余料。M 列是补到 H4 所设整套余量的数量缺口，未按商家 MOQ 取整；H 列正数表示额外耗用，负数表示实际未贴或已回收。',null);
inv.getRange('A6').format.rowHeight=32;
inv.getRange('A8:Q8').values=[['料号 / 等效组','型号 / 规格','核心 / 块','底板 / 块','信号 / 块','订单已购','名义已用','耗用调整','名义剩余','下一套用量','可再装 / 套','余量状态','补到目标缺口','核心位号','底板位号','信号位号','说明 / 订单对应料号']];header(inv,'A8:Q8');
rows(inv,first,sorted.map(x=>[x.sku,x.model,x.core,x.base,x.signal,null,null,0,null,null,null,null,null,x.core_refs||'',x.base_refs||'',x.signal_refs||'',x.notes||'']),'Q',60);
const os=`'订单明细'!$B$${orow}:$B$${obound}`, oq=`'订单明细'!$E$${orow}:$E$${obound}`;
for(let n=0;n<sorted.length;n++){
 const r=first+n, x=sorted[n];
 if(x.order_skus?.length){
  const counts=x.order_skus.map(s=>`COUNTIFS(${os},"${s}")`).join('+');
  const sums=x.order_skus.map(s=>`SUMIFS(${oq},${os},"${s}")`).join('+');
  inv.getRange(`F${r}`).formulas=[[`=IF((${counts})=0,"",${sums})`]];
 }else inv.getRange(`F${r}`).values=[[null]];
 inv.getRange(`G${r}`).formulas=[[`=C${r}*$B$4+D${r}*$D$4+E${r}*$F$4`]];
 inv.getRange(`I${r}`).formulas=[[`=IF(F${r}="","待订单",F${r}-G${r}-H${r})`]];
 inv.getRange(`J${r}`).formulas=[[`=SUM(C${r}:E${r})`]];
 inv.getRange(`K${r}`).formulas=[[`=IF(F${r}="","",IF(J${r}=0,"",MAX(0,INT(I${r}/J${r}))))`]];
 inv.getRange(`L${r}`).formulas=[[`=IF(F${r}="","订单未覆盖",IF(I${r}<0,"核对数量",IF(J${r}=0,"本轮未用",IF(I${r}=0,"用尽",IF(I${r}<J${r},"不足1套",IF(I${r}<2*J${r},"仅够1套",IF(I${r}<=4,"≤4个","充足")))))))`]];
 inv.getRange(`M${r}`).formulas=[[`=IF(F${r}="","",IF(OR(I${r}<0,J${r}=0),"",MAX(0,J${r}*$H$4-I${r})))`]];
}
inv.getRange(`C${first}:M${last}`).setNumberFormat('0');
inv.getRange(`H${first}:H${last}`).format.font.color=blue;
inv.getRange(`H${first}:H${last}`).format.fill='#E3F0FF';
inv.getRange(`I${first}:I${last}`).conditionalFormats.addCustom(`=AND(ISNUMBER(I${first}),I${first}<=4)`,{fill:'#FCE4DF',font:{color:'#9D2B20',bold:true}});
inv.getRange(`L${first}:L${last}`).conditionalFormats.add('containsText',{text:'1套',format:{fill:orange,font:{color:'#8A5000'}}});
inv.getRange(`L${first}:L${last}`).conditionalFormats.add('containsText',{text:'核对',format:{fill:'#FCE4DF',font:{color:'#9D2B20'}}});
inv.tables.add(`A8:Q${last}`,true,'InventoryByApprovedPartGroup');
inv.freezePanes.freezeRows(8);inv.freezePanes.freezeColumns(2);

// Connector use and pin numbering, kept separate from purchasing quantities.
base(iface,'F135',{A:15,B:32,C:55,D:47,E:48,F:52});
title(iface,'F','接口针表｜按当前底板保存原理图','当前底板只有 CN1、CN2、CN4；没有 CN3。电压正常与通信功能通过分别记录。当前 PCB 比所用备份新，本表不替代最新布线/DRC 复核。');
iface.getRange('A4:F4').values=[['接口','用途','电源 / 逻辑 / 总线','当前状态','配套物品','下一步']];header(iface,'A4:F4');
const status={CN1:'本地串口链路已通过；待真实联网',CN2:'CAN / RS485_2 待测',CN4:'探针 RS485_1 已通过',P1:'12 V 输入供电已通过',DC1:'现有适配器供电已通过',FPC1:'完整屏幕功能待测',U27:'未装；待 3.3 V DVP 跨接验证',H1:'电压已测；按需验证负载',H2:'电压已测；按需验证负载',H7:'外部 I²C 分支待测',H8:'外部 SPI / GPIO 待测'};
rows(iface,5,pins.interfaces.map(x=>[x.reference,x.purpose,x.electrical_domain||'',status[x.reference]||x.verified_status,x.reference==='U27'?'微雪 OV5640 (A)；2.54 mm 排针与短跳线':x.accessory||'',x.reference==='U27'?'见「装配与接线」逐脚表；先断开 CH340，再读 ID 和抓首帧':x.remaining_test||'按当前功能需求验证']),'F',92);
let pr=19;merged(iface,`A${pr}:F${pr}`,'主要接口脚号（按原理图 / PCB 端子编号）',teal,12,'#FFFFFF',true);pr+=2;
iface.getRange(`A${pr}:F${pr}`).values=[['接口','脚号','信号 / 功能','说明','状态','配套型号']];header(iface,`A${pr}:F${pr}`);const pinstart=pr+1;
const pinrows=[];
for(const x of pins.interfaces.filter(x=>['CN1','CN2','CN4','H7','H8','FPC1'].includes(x.reference))){
 for(const [p,s] of Object.entries(x.pin_functions)){if(x.reference==='FPC1'&&Number(p)>18)continue;pinrows.push([x.reference,p,s,x.reference==='CN2'?'1 / 6 脚属不同隔离域；该接口不输出外设电源':x.reference==='FPC1'?'18 个信号触点，19/20 为固定焊盘':x.reference==='H8'?'信号为 3.3 V；SPI2 与 U31 共用':'',status[x.reference],x.model_in_source]);}
}
rows(iface,pinstart,pinrows,'F',35);iface.tables.add(`A${pr}:F${pinstart+pinrows.length-1}`,true,'ConnectorPinMap');pr=pinstart+pinrows.length+2;
merged(iface,`A${pr}:F${pr}`,'跳线与板载功能',teal,12,'#FFFFFF',true);pr+=2;
rows(iface,pr,pins.jumpers.map(x=>[x.reference,x.purpose,Object.entries(x.pin_functions).map(([p,s])=>`${p}: ${s}`).join('；'),'2.54 mm 短路帽，按功能配置','','']),'F',48);pr+=pins.jumpers.length+2;
rows(iface,pr,[
 ['U31','SPI Flash','W25Q128JVSIQ，128 Mbit = 16 MB；SPI2，PB12 片选','未做功能验证','已焊器件可直接测','先读 JEDEC ID，再选专用测试扇区写读擦除'],
 ['H1 / H2','电源分配','2×5，2.54 mm；奇数脚为 3.3 V / 5 V，偶数脚 GND','已测电压','按需配母头线','按实际负载测压降与温升'],
 ['U27','摄像头预留','PB6/PB7 与当前 USART1 / CH340 调试复用','当前未装','3.3 V、8 位 DVP；用短线转接','按「装配与接线」确认脚序、XCLK、PWDN 和调试口'],
 ['总线说明','I²C 缓冲与隔离','U29/U30 PCA9517 为 I²C 缓冲器，不是电气隔离器','U29 板载分支已读 INA226','H7 是 U30 外部分支','屏幕 / 外部 I²C 仍需分别验证']
],'F',64);
iface.freezePanes.freezeRows(4);

wb.recalculate();
// Verify the calculation responds to a real assembly driver, then restore.
const ti=sorted.findIndex(x=>x.core>0&&x.order_skus?.length);
if(ti>=0){const r=first+ti,before=inv.getRange(`G${r}`).values[0][0];inv.getRange('B4').values=[[2]];wb.recalculate();const after=inv.getRange(`G${r}`).values[0][0];if(after-before!==sorted[ti].core)throw new Error(`Assembly-driver test failed: ${before} -> ${after}`);inv.getRange('B4').values=[[1]];wb.recalculate();}
for(let n=0;n<sorted.length;n++){
 const r=first+n,expected=sorted[n].expected,v=inv.getRange(`F${r}:M${r}`).values[0];
 if(v[1]!==expected.nominal_used)throw new Error(`Used quantity mismatch ${expected.part}`);
 if(expected.purchase_qty!==null&&(v[0]!==expected.purchase_qty||v[3]!==expected.remaining||v[4]!==expected.per_set))throw new Error(`Inventory reconciliation failed ${expected.part}: ${JSON.stringify(v)}`);
 if(expected.purchase_qty===null&&(v[0]!==null&&v[0]!==''))throw new Error(`Missing purchase was converted to a number ${expected.part}`);
}
for(let i=0;i<plan.purchase_items.length;i++){
 const item=plan.purchase_items[i];
 if(item[6]&&shop.getRange(`G${sfirst+i}`).values[0][0]!==item[7])throw new Error(`Invalid link label at item ${item[1]}`);
}
const cameraRows=assembly.getRange('A26:E43').values;
if(new Set(cameraRows.map(r=>r[2])).size!==18||cameraRows.filter(r=>r[1]==='NC').length!==1)throw new Error('Camera pin map incomplete');
if(assembly.getRange('A49:B54').values.some(([a,b],i)=>a!==i+1||b!==a))throw new Error('Harness pin map is not straight-through');
const findings=await wb.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',options:{useRegex:true,maxResults:200},maxChars:10000});
await fs.writeFile(path.join(out,'verification.json'),JSON.stringify({calculation_test:'assembly count changed / recalculated / restored',reconciled_inventory_groups:sorted.length,order_rows:data.orders.length,errors:findings},null,2));
console.log((await wb.inspect({kind:'region',sheetId:'余料核算',range:'A4:M20',maxChars:5500,tableMaxRows:17,tableMaxCols:13})).ndjson);
for(const [sheet,range,filename] of [['补购与验证','A1:G18','preview_shopping.png'],['补购与验证','A19:G35','preview_shopping_lower.png'],['装配与接线','A1:E22','preview_assembly.png'],['装配与接线','A24:E57','preview_pinouts.png'],['装配与接线','A59:E67','preview_sources.png'],['余料核算','A1:M23','preview_inventory.png'],['接口针表','A1:F15','preview_interfaces.png'],['订单明细','A1:I20','preview_orders.png']]){
 const png=await wb.render({sheetName:sheet,range,scale:1,format:'png'});await fs.writeFile(path.join(out,filename),new Uint8Array(await png.arrayBuffer()));
}
const file=await SpreadsheetFile.exportXlsx(wb);await file.save(path.join(out,'硬件补购_摄像头与线束_2026-11-23.xlsx'));
await fs.writeFile(path.join(out,'computed_inventory.json'),JSON.stringify({headers:inv.getRange('A8:Q8').values[0],rows:inv.getRange(`A9:Q${last}`).values},null,2));
console.log(JSON.stringify({file:path.join(out,'硬件补购_摄像头与线束_2026-11-23.xlsx'),inventory_groups:sorted.length,order_lines:data.orders.length,interface_pin_rows:pinrows.length}));
