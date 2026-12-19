from pathlib import Path
from collections import Counter
from decimal import Decimal
import json
import re
import csv
import sys

sys.stdout.reconfigure(encoding='utf-8')
ROOT = Path(r'C:\Users\17922\Documents\PROJECT\水土信息检测系统')
OUT = ROOT / '项目核查' / '2026-11-22_硬件与余料'
ORDER_PATH = Path(r'C:\Users\17922\Downloads\立创商城订单详情-SO26111154504.xls')
sys.path.insert(0, str(OUT / '_deps'))
import xlrd

prior = json.loads((OUT / 'inventory_audit.json').read_text(encoding='utf-8'))
counts = {'核心板': 1, '底板': 1, '信号板': 2}
w = xlrd.open_workbook(str(ORDER_PATH))
s = w.sheet_by_index(0)
order = []
for row in range(s.nrows):
    r = s.row_values(row)
    if not re.fullmatch(r'C\d+', str(r[1])):
        continue
    def qty(v):
        m = re.search(r'\d+', str(v))
        return int(m.group()) if m else None
    order.append({
        'order_number': 'SO26111154504',
        'source_path': str(ORDER_PATH), 'sheet': s.name, 'source_row': row + 1,
        'sequence': int(r[0]), 'part': r[1], 'brand': r[2],
        'model': r[3], 'package': r[4], 'description': r[5],
        'purchase_qty': qty(r[6]), 'shipped_qty': qty(r[7]),
        'purchase_qty_raw': r[6], 'shipped_qty_raw': r[7],
        'do_not_ship': r[8] or None,
        'unit_price_raw': r[10], 'line_amount_rmb': float(str(r[11]).replace('￥', '')),
    })

by_part = {}
for x in order:
    by_part.setdefault(x['part'], []).append(x)

v41_path = ROOT / 'Air780EG信号板' / '验证' / '2026-11-20_V4.1首测' / 'V4.1_EDA实时元件与焊盘.json'
v41 = json.loads(v41_path.read_text(encoding='utf-8'))['result']['components']
v41_by_ref = {x['ref']: x for x in v41}
v40_by_ref = {ref.strip(): row for row in prior['raw_quote_rows'] if row['board'] == '信号板' for ref in row['designators'].split(',')}
added = sorted(set(v41_by_ref) - set(v40_by_ref))
deleted = sorted(set(v40_by_ref) - set(v41_by_ref))
changed = [
    {'ref': ref, 'v40_model': v40_by_ref[ref]['model'], 'v41_model': v41_by_ref[ref]['part']}
    for ref in sorted(set(v41_by_ref) & set(v40_by_ref))
    if v41_by_ref[ref]['part'] != v40_by_ref[ref]['model']
]
comparison = {
    'v41_source': str(v41_path),
    'v40_source': str(ROOT / '采购优化' / '中间资料' / '信号板.xlsx'),
    'v41_component_count': len(v41), 'v40_designator_count': len(v40_by_ref),
    'added_refs': added, 'deleted_refs': deleted, 'changed_models': changed,
    'procurement_quantity_delta': 0 if not added and not deleted and not changed else None,
    'conclusion': '36个位号及型号完全一致；本次补USB/UART焊盘未增加可采购元件。旧信号板和V4.1可用相同名义BOM计数，实装DNP/回收另计。',
    'per_ref_verification': [
        {'ref': ref, 'v41_model': v41_by_ref[ref]['part'],
         'v40_model': v40_by_ref[ref]['model'], 'part': v40_by_ref[ref]['supplier_part'],
         'quote_source_row': v40_by_ref[ref]['source_row']}
        for ref in sorted(v41_by_ref) if ref in v40_by_ref
    ],
}
(OUT / 'signal_v41_quantity_delta.json').write_text(json.dumps(comparison, ensure_ascii=False, indent=2), encoding='utf-8')

records = []
covered = set()
for p in prior['records']:
    part = p['part']
    candidate_skus = sorted(set(p['original_parts'] + [part]))
    notes = list(p['notes'])
    # The original quotation incorrectly grouped the two 5 V modules with the 12 V SKU.
    # Never count the same 12 V order a second time as a 5 V purchase.
    if part == 'C7500948':
        candidate_skus = ['C7500948']
        notes.append('5V与12V隔离模块不可归并；C46641469订单5件仅归U32所用12V模块，未计入本行。')
    source_orders = [item for code in candidate_skus for item in by_part.get(code, [])]
    present_skus = sorted({x['part'] for x in source_orders})
    covered.update(present_skus)
    purchase = sum(x['purchase_qty'] for x in source_orders) if source_orders else None
    shipped = sum(x['shipped_qty'] for x in source_orders) if source_orders else None
    nominal_used = sum(p['board_quantities'][b] * counts[b] for b in counts)
    per_set = p['per_complete_set_quantity']
    remaining = shipped - nominal_used if shipped is not None else None
    sets = max(0, remaining // per_set) if remaining is not None and per_set else None
    low4 = remaining <= 4 if remaining is not None else None
    less_two = remaining < 2 * per_set if remaining is not None else None
    low = bool(low4 or less_two) if remaining is not None else None
    group = len(candidate_skus) > 1
    if group:
        basis = '按既有采购替代方案的同封装/同标称等效组汇总；组内各SKU实装分配未知。'
    else:
        basis = '独立SKU；按其原BOM位号计算名义耗用。'
    if part == 'C3012381':
        basis = 'C14663→C3012381为11/14用户确认替代；0603 100nF 50V，订单支持新料号。'
    elif len(present_skus) == 1 and present_skus[0] != part:
        basis += ' 订单为原SKU，推荐统一目标SKU本单未购，不影响同功能组数量。'
    if part == 'C1121874':
        notes.append('这是核心CARD1的TF卡座，非TF存储卡；若卡座实际未贴则本行名义耗用应改0。')
    if part == 'C264995':
        notes.append('底板CN1和信号板CN2均为板端座；不包含线端外壳、压接端子或成品线束。')
    if part == 'C720512':
        notes.append('信号板CARD1是NanoSIM座，与核心板同名CARD1的TF座不同。')
    if remaining is None:
        status = '本单未覆盖；采购与余量未知'
    elif remaining < 0:
        status = '订单发货不足名义耗用；需核补购/回收/实装'
    elif low:
        status = '名义余量警戒；实物未盘点'
    else:
        status = '名义余量可再做至少2套；实物未盘点'
    records.append({
        'part': part, 'model': p['model'], 'description': p['description'], 'package': p['package'],
        'candidate_equivalent_skus': candidate_skus, 'purchased_skus': present_skus,
        'equivalence_basis': basis, 'board_quantities': p['board_quantities'],
        'board_designators': p['board_designators'], 'source_rows': p['source_rows'],
        'order_rows': source_orders, 'purchase_qty': purchase, 'shipped_qty': shipped,
        'nominal_used': nominal_used, 'remaining': remaining, 'per_set': per_set,
        'additional_complete_sets': sets,
        'remaining_le_4': low4, 'remaining_insufficient_for_2_sets': less_two,
        'low_stock': low,
        'recommend_to_have_2_sets_qty': max(0, 2 * per_set - remaining) if remaining is not None else None,
        'actual_measured_remaining_qty': None,
        'quantity_basis': '本单发货量−(核心板BOM×1+底板BOM×1+信号板BOM×2)，未焊U27剔除，未计返修损耗/丢件/回收/其他订单。',
        'status': status, 'notes': notes,
    })

records.sort(key=lambda x: (0 if x['low_stock'] else 1 if x['remaining'] is None else 2,
                            x['remaining'] if x['remaining'] is not None else 999999, x['part']))
part_to_group = {sku: r for r in records for sku in r['purchased_skus']}
order_rows = []
for x in order:
    g = part_to_group.get(x['part'])
    order_rows.append({**x, 'inventory_group': g['part'] if g else None,
                       'group_nominal_used': g['nominal_used'] if g else None,
                       'sku_nominal_used': g['nominal_used'] if g and len(g['purchased_skus']) == 1 else None,
                       'sku_actual_used': None,
                       'allocation_note': '按等效组汇总，组内具体SKU耗用未确认' if g and len(g['purchased_skus']) > 1 else '按该SKU的BOM名义耗用，实物未盘点'})

unmatched = [x for x in order_rows if x['part'] not in covered]
report = {
    'as_of_date': '2026-11-22', 'order_path': str(ORDER_PATH),
    'order_metadata': {
        'number': 'SO26111154504', 'order_date': '2026-11-11 23:35',
        'total_rmb': 736.85, 'goods_total_rmb': 728.85, 'shipping_rmb': 8.0,
        'payment_method': '支付宝支付', 'delivery_method': 'EMS国内特快',
        'explicit_payment_status': None, 'explicit_receipt_status': None,
        'status_evidence': '订单表逐SKU给出订购数量（修改后）与发货数量，124行全部相等；未给出已付款/已签收状态字段。',
        'line_count': len(order), 'unique_sku_count': len(by_part),
        'all_purchase_equal_shipped': all(x['purchase_qty'] == x['shipped_qty'] for x in order),
        'sum_shipped_pieces': sum(x['shipped_qty'] for x in order),
    },
    'confirmed_board_assembly_counts': counts,
    'assembly_count_source': '2026-11-22用户确认核心板1、底板1、信号板2；未确认拆件回收。',
    'signal_version_comparison': comparison,
    'method': [
        '只以本次实际订单发货数量作入库依据，11/11报价购买数与MOQ未纳入实际采购。',
        '同SKU跨板统一扣减；已批准同封装同标称等效组汇总，保留组内所有订单行，具体SKU实装分配未知。',
        '1套指核心板+底板+信号板各1；现有名义耗用按1/1/2，已知未焊U27剔除。',
        '低余料规则：名义余量≤4件，或余量不足再做2整套；补到2整套仅为建议，不是必须购买数量。',
        '无匹配订单SKU的行保持purchase_qty/remaining=null，绝不把没有订单证据当库存0。',
        '本表为订单减BOM的理论余料；实物损耗、返修、回收、DNP、其他采购未核，实际盘点数量未知。',
        '底板原报价U15/U18/U32误并12V已拆开，5V的C7500948不与12V C46641469共享订单数量。',
    ],
    'record_count': len(records),
    'low_stock_count': sum(x['low_stock'] is True for x in records),
    'uncovered_count': sum(x['remaining'] is None for x in records),
    'negative_nominal_remaining_count': sum(x['remaining'] is not None and x['remaining'] < 0 for x in records),
    'records': records,
    'uncovered_bom_parts': [x for x in records if x['remaining'] is None],
    'unmatched_order_rows': unmatched,
    'order_rows': order_rows,
    'excluded_bom_rows': prior['excluded_not_inventory'],
}
(OUT / 'actual_inventory_audit.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
with (OUT / 'actual_inventory_audit.csv').open('w', encoding='utf-8-sig', newline='') as f:
    writer = csv.writer(f)
    writer.writerow(['料号或等效组','型号','本单订购','本单发货','名义耗用1/1/2','名义余量','每套用量','可再做整套数','低余量','补至2套建议量','核心位号','底板位号','信号位号','备注'])
    for r in records:
        writer.writerow([r['part'], r['model'], r['purchase_qty'], r['shipped_qty'], r['nominal_used'], r['remaining'], r['per_set'], r['additional_complete_sets'], r['low_stock'], r['recommend_to_have_2_sets_qty'], r['board_designators']['核心板'], r['board_designators']['底板'], r['board_designators']['信号板'], '；'.join(r['notes'])])
print(json.dumps({
    'path': str(OUT / 'actual_inventory_audit.json'),
    'groups': len(records), 'low': report['low_stock_count'], 'uncovered': report['uncovered_count'],
    'unmatched_order_rows': len(unmatched), 'negative': report['negative_nominal_remaining_count'],
    'low_parts': [{k: r[k] for k in ['part','model','purchase_qty','nominal_used','remaining','per_set','recommend_to_have_2_sets_qty']} for r in records if r['low_stock']],
    'uncovered_parts': [{k: r[k] for k in ['part','model','nominal_used','per_set']} for r in records if r['remaining'] is None],
}, ensure_ascii=False))
