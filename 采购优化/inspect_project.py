from pathlib import Path
import zipfile,json
p=next(Path('水土信息采集底板/PCB').glob('*.epro2'))
z=zipfile.ZipFile(p)
Path('采购优化/中间资料/工程目录.txt').write_text('\n'.join(z.namelist()),encoding='utf-8')
for n in z.namelist():
 if n.endswith(('.esch','.json','.epru')):
  data=z.read(n).decode('utf-8',errors='replace')
  out=Path('采购优化/中间资料/工程提取')/n
  out.parent.mkdir(parents=True,exist_ok=True);out.write_text(data,encoding='utf-8')
