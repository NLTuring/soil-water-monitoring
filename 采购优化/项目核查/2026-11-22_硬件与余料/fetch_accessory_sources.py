from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen
from html.parser import HTMLParser
from pypdf import PdfReader
import json, hashlib, datetime

ROOT = Path(__file__).parent
SOURCES = {
    'ebyte_TX4G_FPC_8226': 'https://www.ebyte.com/product/1792.html',
    'JST_XA': 'https://www.jst.com/wp-content/uploads/2021/01/eXA-WB-new.pdf',
    'BWIPX_1_001E': 'https://atta.szlcsc.com/upload/public/pdf/source/20201223/C496552_05E5A9956EAE1A8819C5051D085B1DED.pdf',
    'SD_Association_capacity': 'https://www.sdcard.org/developers/sd-standard-overview/capacity-sd-sdhc-sdxc-sduc/',
    'Air780EG_product': 'https://docs.openluat.com/air780eg/product/',
}

class TextParser(HTMLParser):
    def __init__(self):
        super().__init__(); self.parts = []; self.hidden = 0
    def handle_starttag(self, tag, attrs):
        if tag in ('script','style'): self.hidden += 1
        if tag in ('tr','p','div','h1','h2','h3','li','td','th'): self.parts.append('\n')
    def handle_endtag(self, tag):
        if tag in ('script','style'): self.hidden = max(0,self.hidden-1)
    def handle_data(self, data):
        if not self.hidden and data.strip(): self.parts.append(data.strip()+' ')

def fetch(pair):
    name, url = pair
    result = {'name':name,'url':url,'verified_at':datetime.datetime.now().astimezone().isoformat()}
    try:
        req = Request(url, headers={'User-Agent':'Mozilla/5.0'})
        with urlopen(req,timeout=40) as resp:
            data=resp.read(); result['http_status']=resp.status; result['final_url']=resp.url
        result['sha256']=hashlib.sha256(data).hexdigest()
        ext = '.pdf' if data.startswith(b'%PDF') else '.html'
        path=ROOT/(name+ext); path.write_bytes(data); result['saved_path']=str(path)
        if ext=='.pdf':
            text='\n'.join(p.extract_text() or '' for p in PdfReader(path).pages)
        else:
            parser=TextParser(); parser.feed(data.decode('utf-8',errors='replace')); text=''.join(parser.parts)
        txt=ROOT/(name+'.txt'); txt.write_text(text,encoding='utf-8'); result['text_path']=str(txt)
        result['bytes']=len(data)
    except Exception as e:
        result['error']=repr(e)
    return result

with ThreadPoolExecutor(max_workers=5) as pool:
    results=list(pool.map(fetch,SOURCES.items()))
(ROOT/'accessory_source_fetches.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps(results,ensure_ascii=False,indent=2))
