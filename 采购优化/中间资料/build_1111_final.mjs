import fs from 'node:fs/promises';
import path from 'node:path';
import { Workbook, SpreadsheetFile } from '@oai/artifact-tool';

const dir = process.argv[2];
const raw = JSON.parse(await fs.readFile(path.join(dir, 'bom_dump.json'),'utf8'));
const items = Object.entries(raw).flatMap(([board,ss]) => Object.values(ss).flatMap(rr => rr.slice(6).map((r,i)=>({board,i:i+7,r}))));
const by = new Map(items.filter(x=>x.r[4]).map(x=>[x.r[4],x.r]));
const replace = new Map(Object.entries({
 C14663:'C3012381', C60474:'C1525', C5137468:'C1525', C25744:'C60490',
 C38898:'C19702', C98220:'C25804', C2906982:'C25804', C2907002:'C21190',
 C25092:'C114765', C15849:'C20070310', C1002:'C19330',
}));
const urls = {
 air:'https://docs.openluat.com/faq/2026-08-03/',
 cam:'https://www.waveshare.net/left_column/Add-on-Camera-Audio-Video.htm',
 wrb:'https://item.szlcsc.com/8580412.html',
 sw:'https://item.szlcsc.com/3095281.html',
 esd:'https://item.szlcsc.com/6067886.html',
 esdDS:'https://assets.nexperia.com/documents/data-sheet/PESD5V0C1BLS-Q.pdf',
 cap:'https://www.lcsc.com/product-detail/C401870.html',
 fb:'https://www.lcsc.com/product-detail/Ferrite-Beads_Murata-Electronics_C19330.html',
};
const supplemental = {
 C114765:['YAGEO RC0402FR-0722RL','0402','22Ω ±1%，62.5mW，50V；SDIO_CLK 串联', 'https://item.szlcsc.com/116009.html'],
 C20070310:['HRE CSA0603X5R105K500JT','0603','1µF ±10% 50V X5R；底板 ONBOARD_+3V3 去耦','https://www.lcsc.com/product-detail/C20070310.html'],
 C19330:['Murata BLM18AG601SN1D','0603','600Ω@100MHz ±25%，500mA，DCR≤0.38Ω',urls.fb],
 C7500948:['EVISUN WRB0505S-3WR2','原 WRB SIP 封装','5V输入 / 隔离稳压5V输出；原图借用12V料的封装',urls.wrb],
};
const urgent = [
 ['先问原厂','信号板 U1','C9900082903（无法匹配）','合宙 Air780EG 裸模组',1,'优先问合宙原厂。飞针数据确认 U1-8 给 U4 供电；Air780EG2/EGT 的8脚为NC，不能直接换且保留定位功能。',urls.air],
 ['纠正配单','底板 U15、U18','C46641469（误配）','C7500948｜WRB0505S-3WR2',2,'两颗都是隔离5V。单独查立创现货；不能用12V料替上。',urls.wrb],
 ['保留原料','底板 U32','C46641469（与5V误合并）','C46641469｜WRB0512S-3WR2',1,'隔离12V版只用于 U32，不能与 U15/U18 合并采购。','https://jlcpcb.com/partdetail/EVISUN-WRB0512S3WR2/C46641469'],
 ['先问原料发货','底板 SW1','C2884789｜7–10工作日','原型号 SS-12M12G5',1,'国内结算或星坤原料库存优先。未找到可放行的等孔位替代。两路12V择一输入；不能盲短接。',urls.sw],
 ['少量库存','底板 C28、C34、C65','C401867｜报价库存偏低','原料 C401867；备选 C401870',3,'C401870为同系列100µF 25V、D8×10.2，国际页查阅时库存也偏低；另查C340742，确认底座、极性和国内发货。',urls.cap],
 ['原料复配','核心板 D2、D4–D8','C406194｜7–10工作日','原料 C406194；备选 C5311564',6,'Nexperia PESD5V0C1BLS-QYL：双向5V，≤0.3pF，1.0×0.6mm / 脚距0.65mm；核实际焊盘及同条件保护后试装。',urls.esd],
 ['换同规格','底板 C14663各位号；核心板 C28/C29','C14663｜7–10工作日 / 海外7工作日','C3012381｜0603 100nF X7R 50V ±10%',40,'直接统一到信号板 C10/C11 已用的料；三份报价中有国内现货记录。', 'https://item.szlcsc.com/3517029.html'],
 ['换同规格','信号板 R2','C25744｜7–10工作日','C60490｜0402 10kΩ 1%',1,'直接统一到核心板 R25/R26/R27/R28/R30 已用料；保持0402和62.5mW。','https://item.szlcsc.com/61542.html'],
 ['换同规格','核心板 C5、C12','C38898｜7–10工作日','C19702｜0603 10µF 10V X5R ±10%',2,'统一到底板已有用料。只合并该规格，16V/±20%或0805等10µF组分别保留。','https://item.szlcsc.com/20411.html'],
 ['换同规格','底板 C49、C50','C15849｜7–10工作日','C20070310｜0603 1µF 50V X5R ±10%',2,'立创国内公开替代列表曾列原料及该候选有现货；先复配原料，仍慢就换此料，C77386是同标称次选。','https://item.szlcsc.com/16531.html'],
 ['换同规格','核心板 R7','C25092｜7–10工作日','C114765｜0402 22Ω ±1% 62.5mW',1,'保留SDIO_CLK串联22Ω；也可复配 C316094（Panasonic，0402、22Ω ±1%）。','https://item.szlcsc.com/116009.html'],
 ['换同类磁珠','核心板 L1','C1002｜海外代购7工作日','C19330｜BLM18AG601SN1D',1,'原 600Ω@100MHz / 200mA / 0.45Ω；候选500mA / 0.38Ω，同0603。保留磁珠功能。',urls.fb],
 ['原料复配','底板 U31','C97521｜显示现货但库存0','C97521｜W25Q128JVSIQ',1,'先在国内重新配原料；国际页面显示该SKU，但不是国内交期。必须208mil宽体；首轮不上外置Flash的测试可与本件并行。','https://item.szlcsc.com/98729.html'],
 ['按既定型号另列','底板 U27','C359962｜旧占位，7–10工作日','按已确认的 OV5640 DVP 模块',1,'从立创配单去掉旧占位C359962。',urls.cam],
];
const w=Workbook.create();
const front=w.worksheets.add('先处理');
const master=w.worksheets.add('重复料统一');
const delta=w.worksheets.add('逐位号替换');
const trace=w.worksheets.add('原报价索引');
function band(s,title,notes,n){
 const last=String.fromCharCode(64+n);
 for(const [i,t] of [[1,title],...notes.map((v,i)=>[i+2,v])]){
  s.getRange('A'+i+':'+last+i).merge(); s.getCell(i-1,0).values=[[t]];
 }
 const r=s.getRange('A1:'+last+'1');
 r.format.fill='#17364D';r.format.font={name:'Microsoft YaHei',size:17,bold:true,color:'#FFFFFF'};r.format.rowHeightPx=36;
 s.showGridLines=false;
}
function matrix(s,start,heads,data,widths,rowH=28){
 const end=start+data.length;
 const grid=s.getRangeByIndexes(start-1,0,data.length+1,heads.length);
 grid.values=[heads,...data];
 grid.format.font={name:'Microsoft YaHei',size:10,color:'#162F41'};
 grid.format.verticalAlignment='center';
 grid.format.wrapText=true;
 grid.format.rowHeightPx=rowH;
 const hdr=s.getRangeByIndexes(start-1,0,1,heads.length);
 hdr.format.fill='#24647A';hdr.format.font={name:'Microsoft YaHei',size:10,bold:true,color:'#FFFFFF'};
 hdr.format.rowHeightPx=34;
 for(let j=0;j<widths.length;j++)s.getRangeByIndexes(0,j,end,1).format.columnWidthPx=widths[j];
 for(let i=1;i<=data.length;i++)if(i%2===0)s.getRangeByIndexes(start+i-1,0,1,heads.length).format.fill='#EDF4F7';
 s.freezePanes.freezeRows(start);
}
band(front,'三板 BOM｜交期替换与误配纠正',['2026-11-11 立创报价复核｜适用于现有 PCB。','先核立创国内发货时间；原报价交期与公开网页信息用于筛选。'],6);
const primaryOrder=[6,7,8,9,10,11,3,5,12,0,1,2,4,13];
const frontRows=primaryOrder.map(i=>urgent[i]);
matrix(front,5,['操作','板卡和位号','原料／交期','建议料号','依据和限制','目录来源'],frontRows.map(([a,b,c,d,e,f,g])=>[a,b,c,d,f,g]),[112,222,210,280,494,253],52);
for(let i=0;i<frontRows.length;i++){
 const r=front.getCell(5+i,0);r.format.fill=i<6?'#D8EEE9':'#FAE5C5';
}
const overrides={
 C2884789:['交期确认','国内重查原型号；外形相同不足以确认直插，核全部孔位/机构及12V DC负载。'],
 C406194:['交期确认','先查原料；C5311564是待首件验证候选，不重复下单。'],
 C401867:['少量库存','原料优先，备选同系列 C401870；C340742待核焊端。'],
 C97521:['库存复配','报价库存0；保留208mil宽体原料，重查国内。'],
 C780769:['原料','沿用原料。'],
 C28730:['原料','沿用原料。'],
 C8387:['核匹配型号','P1 报价待确认；核型号后缀、安装方向及线端配套。'],
 C7246:['核匹配型号','CN2 报价待确认；核型号后缀、安装方向及线端配套。'],
 C7245:['原料','CN4 本体在表中，线端配套另核。'],
 C114765:['替换后重查','22Ω 用于 SDIO_CLK 串联；候选已核标称规格。'],
 C20070310:['替换后重查','若 C15849 国内原料复配能准时，沿用原料；否则选此料。'],
 C19330:['替换后重查','同规格等级、同尺寸磁珠；先核国内发货。'],
 C7500948:['纠正后重查','采购必须使用隔离稳压5V版。'],
 C46641469:['拆分后保留','只用于 U32；隔离稳压12V。'],
 C1525:['统一','核心板 C21 沿用已定装配状态；不因同料合并改变默认不贴设置。'],
 AIR780EG:['原厂询货','C9900082903 无法匹配；合宙官方商务。'],
 OV5640:['模块另列','按已核兼容的OV5640模块；移除商城C359962占位。'],
};
const g=new Map(), changes=[];
function add(x,id,ref,count){
 const {r,board,i}=x;
 if(!g.has(id))g.set(id,[]);
 g.get(id).push({r,board,ref,count,i});
 if(id!==r[4])changes.push([board,ref,r[4],id,count,null,i,id==='OV5640'?'移出旧占位，实际相机另采购':id==='AIR780EG'?'商城无法匹配，按原型号问合宙':id==='C7500948'?'同封装拆分5V料':'按目标料号核国内库存']);
}
for(const x of items){
 const {board,r,i}=x, c=r[4];
 if(!c){
  changes.push([board,r[7],r[17],'不采购误配',0,null,i,'测试焊盘；保留PCB原测试点，删除错误匹配的排针']);
  continue;
 }
 if(c==='C46641469'){
  add(x,'C7500948','U15,U18',2);add(x,c,'U32',1);
 }else add(x,c==='C359962'?'OV5640':c==='C9900082903'?'AIR780EG':replace.get(c)||c,r[7],Number(r[8]));
}
const order=['AIR780EG','C7500948','C46641469','C2884789','C401867','C406194','C97521','OV5640','C3012381','C60490','C19702','C20070310','C114765','C19330','C1525','C25804','C21190','C780769','C28730'];
const ids=[...g.keys()].sort((a,b)=>((order.indexOf(a)+1||100)-(order.indexOf(b)+1||100))||a.localeCompare(b,'en',{numeric:true}));
function main(id){
 const rows=g.get(id), r=by.get(id), old=rows[0].r;
 const s=supplemental[id];
 const custom=id==='AIR780EG'?['Luat Air780EG 裸模组',old[2],'按原模块采购',urls.air]:id==='OV5640'?['已核对针序的 OV5640 DVP 模块',old[2],'旧 OV2640 仅为占位',urls.cam]:null;
 const specs=s||custom||[r[12]||r[0],r[14]||r[2],r[6],r[18]];
 const [status,note]=overrides[id]||[rows.some(x=>x.r[4]!==id)?'统一':'原料','按原料查国内库存、起订和到货'];
 const cnt=rows.reduce((v,x)=>v+x.count,0);
 const refs=['底板','核心板','信号板'].map(b=>rows.filter(x=>x.board===b).map(x=>x.ref).join(', '));
 return [status,id,specs[0],specs[1],cnt,null,r?.[21]||null,r?.[23]??null,specs[2],refs[0],refs[1],refs[2],note,specs[3]||''];
}
const coreMerge=['C3012381','C1525','C19702','C60490','C25804','C21190'];
const mergeSpecs={
 C3012381:'100nF，50V，X7R，±10%',C1525:'100nF，16V，X7R，±10%',
 C19702:'10µF，10V，X5R，±10%',C60490:'10kΩ，±1%，62.5mW，50V',
 C25804:'10kΩ，±1%，100mW，75V',C21190:'1kΩ，±1%，100mW，75V',
};
const smdSize=(v)=>({402:'0402',603:'0603',805:'0805',201:'0201'}[String(v)]||String(v||''));
const repeating=ids.filter(id=>g.get(id).length>1);
const mainRows=[...coreMerge,...repeating.filter(id=>!coreMerge.includes(id))].map(id=>{
 const groups=g.get(id), m=main(id);
 const codes=[...new Set(groups.map(x=>x.r[4]))];
 const isChange=codes.length>1||codes[0]!==id;
 const specs=mergeSpecs[id]||m[8];
 const pkg=smdSize(m[3]);
 return [isChange?'统一料号':'已同料号',id,codes.filter(c=>c!==id).join('、')||'—',m[2],/^\d{4}$/.test(pkg)?'SMD '+pkg:pkg,specs,m[9],m[10],m[11],m[13]];
});
band(master,'重复料统一｜同一个封装和规格共用料号',['前六行是不同料号统一；后续是报价本来就用同一 C 号的合并项。0402／0603／0805 不跨封装合并。','合并料号不改变装配规则：例如核心板 C21 若保持不贴，仍不装。'],10);
matrix(master,4,['状态','统一／保留料号','替下的原料号','制造商型号','封装','标称／用途','底板位号','核心板位号','信号板位号','目录来源'],mainRows,[104,128,175,211,155,238,275,240,147,220],56);
for(let i=0;i<mainRows.length;i++){
 if(i<coreMerge.length)master.getCell(4+i,0).format.fill='#D8EEE9';
 if(mainRows[i][6]?.length>96)master.getRangeByIndexes(4+i,0,1,10).format.rowHeightPx=98;
}
band(delta,'逐位号替换｜按板名、位号改配单',['含同规格合并、慢料替代、5V／12V 拆分与测试点误配。'],6);
matrix(delta,4,['板卡','位号','原料号／误配','替换或处理','原报价行','说明'],changes.map(([a,b,c,d,e,f,g,h])=>[a,b,c,d,g,h]),[94,378,141,165,90,406],36);
for(let i=0;i<changes.length;i++){
 if(changes[i][1].length>96)delta.getRangeByIndexes(4+i,0,1,6).format.rowHeightPx=76;
}
band(trace,'三份原始报价｜用于追溯原料号与发货标记',['取自用户提供的 2026-11-11 三个立创 BOM .xls；保留原匹配状态与原报价交期。'],11);
matrix(trace,4,['板卡','原表行','原料号','原型号','EDA封装','位号','匹配结果','渠道','原交期','报价库存','目录链接'],items.map(({board,i,r})=>[board,i,r[4],r[0],r[2],r[7],r[10],r[19],r[20],r[23],r[18]]),[92,75,112,228,272,247,111,132,135,95,215],34);
w.recalculate();
for(const [s,r] of [[front,'A1:F12'],[master,'A1:J10'],[delta,'A1:F9'],[trace,'A1:K9']]){
 const b=await w.render({sheetName:s.name,range:r,scale:1,format:'png'});
 await fs.writeFile(path.join(dir,'预览_'+s.name+'.png'),new Uint8Array(await b.arrayBuffer()));
}
const expected={C3012381:42,C1525:14,C19702:8,C60490:6,C25804:15,C21190:4,C7500948:2,C46641469:1};
for(const [k,v] of Object.entries(expected)){
 if(g.get(k).reduce((a,r)=>a+r.count,0)!==v)throw Error('Source mapping mismatch: '+k);
}
if(items.length!==152||new Set(mainRows.map(r=>r[1])).size!==mainRows.length)throw Error('Source or merge mismatch');
const output=await SpreadsheetFile.exportXlsx(w);
await output.save(path.join(dir,'..','三板BOM_重复料统一与交期替换_2026-11-11.xlsx'));
console.log(JSON.stringify({sourceRows:items.length,mergeRows:mainRows.length,changedRows:changes.length}));
