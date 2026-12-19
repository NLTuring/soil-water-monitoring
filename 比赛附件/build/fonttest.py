from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfbase.pdfmetrics import registerFontFamily
from reportlab.platypus import SimpleDocTemplate, Paragraph
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.pagesizes import A4

pdfmetrics.registerFont(TTFont('YaHei', r'C:\Windows\Fonts\msyh.ttc', subfontIndex=0))
pdfmetrics.registerFont(TTFont('YaHei-Bold', r'C:\Windows\Fonts\msyhbd.ttc', subfontIndex=0))
pdfmetrics.registerFont(TTFont('SimHei', r'C:\Windows\Fonts\simhei.ttf'))
registerFontFamily('YaHei', normal='YaHei', bold='YaHei-Bold')
registerFontFamily('SimHei', normal='SimHei', bold='SimHei')

st = ParagraphStyle('cn', fontName='YaHei', fontSize=11, leading=18, wordWrap='CJK')
doc = SimpleDocTemplate('fonttest.pdf', pagesize=A4)
doc.build([Paragraph('水土信息检测系统接线图 · 测试 ABC 123 ± ≤ × → ← ↑ ↓ Ω μ ①②③ ⅠⅡⅢ <b>加粗</b>', st),
           Paragraph('底板 P1 +12V / GND，CN2 RS485_2A，探针 12 V，MPPT Tracer1210AN G3', st)])
print('ok')
