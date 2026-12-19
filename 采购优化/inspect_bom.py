import sys
sys.stdout.reconfigure(encoding='utf-8')
from pathlib import Path
from openpyxl import load_workbook
import json
root=Path(__file__).parent
result={}
for p in (root/'中间资料').glob('*.xlsx'):
 w=load_workbook(p,data_only=False)
 result[p.stem]={s.title:list(s.values) for s in w}
(root/'中间资料'/'bom_dump.json').write_text(json.dumps(result,ensure_ascii=False,indent=2,default=str),encoding='utf-8')
lines=[]
for board,sheets in result.items():
 lines.append('\n### '+board)
 for rows in sheets.values():
  for i,r in enumerate(rows[6:],7):
   lines.append(f'{i}: '+ ' | '.join(str(r[j] or '') for j in [4,6,7,8,12,14,15,19,20,23]))
(root/'中间资料'/'bom_brief.txt').write_text('\n'.join(lines),encoding='utf-8')
for board,sheets in result.items():
 print('\n###',board)
 for name,rows in sheets.items():
  print('SHEET',name,'ROWS',len(rows))
  for i,row in enumerate(rows): print(i+1,' | '.join('' if v is None else str(v) for v in row))
