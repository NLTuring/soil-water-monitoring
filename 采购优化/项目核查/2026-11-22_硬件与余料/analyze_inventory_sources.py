from pathlib import Path
from collections import defaultdict
from openpyxl import load_workbook
import json, csv, sys, math

sys.stdout.reconfigure(encoding='utf-8')
ROOT = Path(r'C:\Users\17922\Documents\PROJECT\水土信息检测系统')
OUT = ROOT/'项目核查'/'2026-11-22_硬件与余料'
OUT.mkdir(parents=True, exist_ok=True)
RAW = ROOT/'采购优化'/'中间资料'
BOARD_NAMES = ['核心板','底板','信号板']
REPLACE = {
 'C14663':'C3012381', 'C60474':'C1525', 'C5137468':'C1525',
 'C25744':'C60490', 'C38898':'C19702', 'C98220':'C25804',
 'C2906982':'C25804', 'C2907002':'C21190', 'C25092':'C114765',
 'C15849':'C20070310', 'C1002':'C19330',
}
SUPP = {
 'C114765':{'model':'RC0402FR-0722RL','package':'0402','description':'22Ω ±1% 62.5mW','moq':None},
 'C20070310':{'model':'CSA0603X5R105K500JT','package':'0603','description':'1µF ±10% 50V X5R','moq':None},
 'C19330':{'model':'BLM18AG601SN1D','package':'0603','description':'600Ω@100MHz 500mA','moq':None},
 'C7500948':{'model':'WRB0505S-3WR2','package':'SIP','description':'5V输入/隔离稳压5V输出','moq':None},
 'AIR780EG':{'model':'Air780EG','package':'LCC109','description':'4G/GNSS模块，原C号无法匹配','moq':None},
}

def num(v):
    if v is None or str(v).strip()=='': return None
    try:return int(float(v))
    except:return None

raw=[]
for board in BOARD_NAMES:
    p=RAW/(board+'.xlsx')
    s=load_workbook(p,read_only=True,data_only=True).active
    for rowno,r in enumerate(s.values,1):
        if rowno<7:continue
        q=num(r[8])
        if q is None:continue
        raw.append({'board':board,'source_path':str(p),'source_sheet':s.title,'source_row':rowno,
          'supplier_part':r[4],'matched_part':r[17],'model':r[12] or r[0],
          'description':r[11] or r[6],'package':r[14] or r[2],
          'designators':str(r[7] or ''),'single_board_quantity':q,
          'quoted_purchase_quantity':num(r[24]),'quoted_moq':num(r[21]),
          'quoted_price_rmb':r[25], 'match_status':r[10], 'url':r[18]})

parts={}
excluded=[]
for rr in raw:
    r=dict(rr)
    refs=[x.strip() for x in r['designators'].split(',') if x.strip()]
    if refs and all(x.startswith('TP') for x in refs):
        excluded.append({**r,'reason':'PCB测试焊盘误配商品，不按实物耗用计数'})
        continue
    if r['board']=='底板' and r['designators']=='U27':
        excluded.append({**r,'reason':'用户明确未焊U27，旧OV2640占位不作为已购已用；相机另选模块/转接'})
        continue
    if r['board']=='底板' and set(refs)=={'U15','U18','U32'}:
        splits=[('C7500948',['U15','U18']),('C46641469',['U32'])]
    elif r['supplier_part']=='C9900082903':splits=[('AIR780EG',refs)]
    else:splits=[(REPLACE.get(r['supplier_part'],r['supplier_part']),refs)]
    for part,subrefs in splits:
        x=parts.setdefault(part,{'part':part,'original_parts':set(),'board_quantities':dict.fromkeys(BOARD_NAMES,0),
           'board_designators':dict.fromkeys(BOARD_NAMES,''),'source_rows':[],
           'same_part_quote_purchase_rows':[],'all_original_quote_purchase_rows':[],
           'model':None,'package':None,'description':None,'quote_moq_candidates':[],'notes':[],
           'actual_purchase_quantity':None,'actual_consumption_quantity':None,'actual_remaining_quantity':None,
           'actual_inventory_status':'unknown'})
        n=len(subrefs) if len(subrefs)!=len(refs) else r['single_board_quantity']
        x['original_parts'].add(r['supplier_part'])
        x['board_quantities'][r['board']]+=n
        old=x['board_designators'][r['board']]
        x['board_designators'][r['board']]=(old+',' if old else '')+','.join(subrefs)
        x['source_rows'].append({'path':r['source_path'],'sheet':r['source_sheet'],'row':r['source_row'],
             'original_part':r['supplier_part'],'designators':','.join(subrefs),'quantity':n,
             'quoted_purchase_quantity_for_original_entire_row':r['quoted_purchase_quantity']})
        x['all_original_quote_purchase_rows'].append(r['quoted_purchase_quantity'])
        if part==r['supplier_part']:
            x['model']=r['model'];x['package']=r['package'];x['description']=r['description']
            x['same_part_quote_purchase_rows'].append(r['quoted_purchase_quantity'])
            if r['quoted_moq'] is not None:x['quote_moq_candidates'].append(r['quoted_moq'])
        if part!=r['supplier_part']:
            msg='按11/11替换方案归并，实购/实装目标料号仍须核对'
            if r['supplier_part']=='C14663':msg='11/14用户确认采用C3012381替代；确认的是料号，不是实购数量'
            if msg not in x['notes']:x['notes'].append(msg)
        if r['board']=='底板' and set(refs)=={'U15','U18','U32'}:
            msg='原报价把3颗都误并为12V：U15/U18必须5V，U32才12V；原购买量3不能在两种输出间分摊为库存事实'
            if msg not in x['notes']:x['notes'].append(msg)

for part,x in parts.items():
    if part in SUPP:
        for k in ['model','package','description']:x[k]=SUPP[part][k]
    x['original_parts']=sorted(x['original_parts'],key=str)
    x['per_complete_set_quantity']=sum(x['board_quantities'].values())
    candidates=x['quote_moq_candidates']
    # A conditional reference only; a quote is not a paid purchase.
    x['conditional_merged_minimum_buy_quantity']=max(x['per_complete_set_quantity'],min(candidates)) if candidates else None
    x['original_same_part_quoted_buy_sum']=sum(v for v in x['same_part_quote_purchase_rows'] if v is not None) if x['same_part_quote_purchase_rows'] else None
    if part=='C46641469':
        x['conditional_merged_minimum_buy_quantity']=1
        x['original_same_part_quoted_buy_sum']=None
    for case,extra in [('one_set',0),('one_set_plus_old_signal',1)]:
        use=x['per_complete_set_quantity']+extra*x['board_quantities']['信号板']
        buy=x['conditional_merged_minimum_buy_quantity']
        remaining=buy-use if buy is not None else None
        sets=math.floor(remaining/x['per_complete_set_quantity']) if remaining is not None and remaining>=0 else (0 if remaining is not None else None)
        flag=(remaining<=4 or remaining<2*x['per_complete_set_quantity']) if remaining is not None else None
        x[case]={'assumed_nominal_consumption':use,'conditional_remaining':remaining,'additional_complete_sets':sets,
          'low_stock_under_user_rule':flag,'quantity_basis':'假设只买合并MOQ最低量，且按当前BOM满装用量；无实购确证'}
    if part=='C1525':x['notes'].append('核心板C21可能按原装配规则DNP；若确未贴，每块核心板实际耗用减1，此处保守按BOM满装')
    if part in ['C19330','C114765','C20070310','C7500948','AIR780EG']:
        x['notes'].append('该新料/原厂模块在原报价中没有可靠购买数量；保留unknown，不捏造剩余数')

records=sorted(parts.values(),key=lambda x:(not bool(x['one_set']['low_stock_under_user_rule']),x['part'] or ''))
low=[x for x in records if x['one_set']['low_stock_under_user_rule']]
report={
 'as_of_date':'2026-11-22','source_status':'仅找到11/11 BOM报价与采购建议；未找到已付款、发货或收货数量记录',
 'confirmed_board_assembly_counts':{'核心板':1,'底板':1,'信号板':2},
 'confirmed_count_source':'用户于2026-11-22向主代理确认，尚无拆件回收记录',
 'raw_row_count':len(raw),'unified_part_count':len(records),
 'critical_limitations':[
   '所有 actual_* 数量未知；quoted_purchase_quantity 不是已购事实，MOQ更不是已购事实。',
   '同料号跨板/跨行报价不能直接当多笔已购相加；合并下单可能只购买一次MOQ。',
   'one_set 与 one_set_plus_old_signal 均为临时情景，待用户确认累计实焊、报废、回收与补购。',
   '当前名义消耗按BOM满装；用户明确未焊U27已剔除，测试焊盘误配已剔除；其他DNP、返修、丢件和回收未确定。',
   '最新信号V4.1相对V4.0的实际BOM变化仍须与当前原理图/PCB核对；本数据以11/11报价V4.0为数量来源。',
   '11/14确认100nF替代料号不提供数量；C49/C50、L1、R7及ESD是否实际换料仍未知。'],
 'scenarios':{'one_set':'核心板/底板/信号板各1，假设只购合并MOQ最低量，非现存事实',
              'one_set_plus_old_signal':'以上再加1块旧信号板全部消耗，未计回收，仅供敏感性比较'},
 'raw_quote_rows':raw,'excluded_not_inventory':excluded,'records':records,
 'conditional_low_stock_count_one_set':len(low),
 'conditional_low_stock_parts_one_set':[x['part'] for x in low]}
(OUT/'inventory_audit.json').write_text(json.dumps(report,ensure_ascii=False,indent=2,default=str),encoding='utf-8')
headers=['料号','型号','每套BOM用量','假设合并MOQ采购量','一套后条件余量','再加旧信号板后条件余量','条件低余量','核心位号','底板位号','信号位号','实购数量','实用数量','实际余量','说明']
with (OUT/'inventory_audit.csv').open('w',encoding='utf-8-sig',newline='') as f:
    w=csv.writer(f);w.writerow(headers)
    for x in records:w.writerow([x['part'],x['model'],x['per_complete_set_quantity'],x['conditional_merged_minimum_buy_quantity'],x['one_set']['conditional_remaining'],x['one_set_plus_old_signal']['conditional_remaining'],x['one_set']['low_stock_under_user_rule'],x['board_designators']['核心板'],x['board_designators']['底板'],x['board_designators']['信号板'],'unknown','unknown','unknown','；'.join(x['notes'])])
print(json.dumps({'path':str(OUT/'inventory_audit.json'),'raw_rows':len(raw),'parts':len(records),'conditional_low_count':len(low)},ensure_ascii=False))
for x in low: print(json.dumps({'part':x['part'],'model':x['model'],'per_set':x['per_complete_set_quantity'],'if_buy':x['conditional_merged_minimum_buy_quantity'],'left_after_one_set':x['one_set']['conditional_remaining'],'left_after_extra_signal':x['one_set_plus_old_signal']['conditional_remaining'],'refs':x['board_designators']},ensure_ascii=False))
