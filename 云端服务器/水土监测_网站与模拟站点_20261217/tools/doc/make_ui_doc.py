# -*- coding: utf-8 -*-
import os
from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

ROOT = r'D:\水土监测_网站与模拟站点_20261217'
SHOT = os.path.join(ROOT, 'gui-test-screenshots', 'bold-ui')
OUT = os.path.join(ROOT, 'UI更新说明.docx')

INK = RGBColor(0x1A, 0x2B, 0x3C)
ACC = RGBColor(0x0, 0x69, 0x5C)
MUT = RGBColor(0x55, 0x63, 0x6A)

doc = Document()
sec = doc.sections[0]
sec.top_margin = Cm(2.4); sec.bottom_margin = Cm(2.4)
sec.left_margin = Cm(2.8); sec.right_margin = Cm(2.4)

def set_font(run, cn='宋体', en='Times New Roman', size=12, bold=False, color=INK):
    run.font.name = en
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color
    run._element.rPr.rFonts.set(qn('w:eastAsia'), cn)

st = doc.styles['Normal']
st.font.name = 'Times New Roman'
st.font.size = Pt(12)
st.element.rPr.rFonts.set(qn('w:eastAsia'), '宋体')
st.paragraph_format.line_spacing = 1.3
st.paragraph_format.space_after = Pt(4)

def h1(text):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(14)
    p.paragraph_format.space_after = Pt(6)
    set_font(p.add_run(text), '黑体', 'Arial', 16, True, INK)
    return p

def h2(text):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(10)
    p.paragraph_format.space_after = Pt(4)
    set_font(p.add_run(text), '黑体', 'Arial', 13.5, True, ACC)
    return p

def body(text, indent=True):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    if indent:
        p.paragraph_format.first_line_indent = Pt(24)
    set_font(p.add_run(text), '宋体', 'Times New Roman', 12)
    return p

def bullet(text):
    p = doc.add_paragraph(style='List Bullet')
    p.paragraph_format.line_spacing = 1.3
    p.paragraph_format.space_after = Pt(2)
    set_font(p.add_run(text), '宋体', 'Times New Roman', 12)
    return p

def caption(text):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(2)
    p.paragraph_format.space_after = Pt(10)
    set_font(p.add_run(text), '宋体', 'Times New Roman', 10.5, False, MUT)
    return p

def shade(cell, hexcolor):
    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement('w:shd')
    shd.set(qn('w:val'), 'clear')
    shd.set(qn('w:fill'), hexcolor)
    tcPr.append(shd)

def table(headers, rows, widths):
    t = doc.add_table(rows=1, cols=len(headers))
    t.style = 'Table Grid'
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    for i, htxt in enumerate(headers):
        c = t.rows[0].cells[i]
        c.text = ''
        p = c.paragraphs[0]
        set_font(p.add_run(htxt), '黑体', 'Arial', 10.5, True, RGBColor(0xFF, 0xFF, 0xFF))
        shade(c, '1A695B')
    for r in rows:
        cells = t.add_row().cells
        for i, val in enumerate(r):
            cells[i].text = ''
            p = cells[i].paragraphs[0]
            p.paragraph_format.space_after = Pt(2)
            set_font(p.add_run(val), '宋体', 'Times New Roman', 10.5)
    for row in t.rows:
        for i, c in enumerate(row.cells):
            c.width = Cm(widths[i])
    doc.add_paragraph().paragraph_format.space_after = Pt(2)
    return t

def shot(name, cap):
    path = os.path.join(SHOT, name)
    if not os.path.exists(path):
        return
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(6)
    p.add_run().add_picture(path, width=Cm(15.2))
    caption(cap)

# ---------- 标题 ----------
p = doc.add_paragraph()
p.alignment = WD_ALIGN_PARAGRAPH.CENTER
p.paragraph_format.space_before = Pt(6)
p.paragraph_format.space_after = Pt(2)
set_font(p.add_run('水土监测平台 · 界面更新说明'), '黑体', 'Arial', 22, True, INK)

p = doc.add_paragraph()
p.alignment = WD_ALIGN_PARAGRAPH.CENTER
p.paragraph_format.space_after = Pt(4)
set_font(p.add_run('本地演示环境 · 9 座城市 17 个模拟站'), '宋体', 'Times New Roman', 12, False, MUT)

p = doc.add_paragraph()
p.alignment = WD_ALIGN_PARAGRAPH.CENTER
p.paragraph_format.space_after = Pt(14)
set_font(p.add_run('整理日期：2026 年 12 月 18 日'), '宋体', 'Times New Roman', 10.5, False, MUT)

# ---------- 一 ----------
h1('一、当前界面概况')
body('平台为本地演示环境，页面由服务端渲染，浏览器端除站点地图外不运行脚本。'
     '全部观测为模拟数据，页面上始终标注\u201c演示环境 · 全部观测为模拟数据，非现场实测\u201d。'
     '本次更新在保留原有功能与数据结构的前提下，完成了站点扩充、真实地图接入和界面重设计。')
table(['项目', '当前状态'], [
    ['模拟站点', '9 座城市共 17 站（杭州 1 站，上海、青岛、日照、连云港、南京、苏州、无锡、淮安各 2 站）'],
    ['历史数据', '每站预填最近 30 天共 1,536 条；运行后每 30 秒入库一条'],
    ['站点地图', '已接入天地图真实底图，可切换标准地图、卫星影像、地形晕渲'],
    ['区域趋势', '折线图 + 柱状图 + 环形图，四个指标可切换'],
    ['离线自检', '4 项测试全部通过'],
], [3.2, 12.0])

# ---------- 二 ----------
h1('二、本轮界面改动')

h2('2.1 站点地图改为真实中国地图')
body('地图页由原来的离线坐标散点图改为天地图底图，17 个站点按真实经纬度落位。'
     '地图支持三种底图切换，并可叠加地名注记与行政境界图层；点击站点标记可查看区域、坐标、'
     '定位时间和最近一次读数。')
shot('03-map.png', '图 1　站点地图：天地图底图与 17 个模拟站点')

h2('2.2 区域趋势改为三种图表')
body('区域趋势页由原来的四张并列折线卡改为一张观测图版，三种图表分别回答三个问题：')
bullet('折线图：读数如何变化。可在土壤温度、土壤湿度、电导率、pH 之间切换，切换时保留当前城市与周期。')
bullet('柱状图：什么时候数据多。按小时或按天显示有效读数数量，纵轴从零开始，同一条记录只计一次。')
bullet('环形图：读数来自哪里。全部区域时按城市拆分，筛选到某个城市后按站点拆分，图例直接列出条数和占比。')
body('统计口径与分时明细保留在可展开面板中；缺测不补零、折线不跨过缺测时段。')
shot('02-region.png', '图 2　区域趋势：折线、柱状与环形三种图表')

h2('2.3 监测总览按城市分组')
body('总览页的 17 个站点按城市分组，同城站点的四项读数和观测时间并排对照，'
     '站点名称可直接进入详情。演示环境下站点状态标注为\u201cMQTT 未接入\u201d，'
     '与模拟数据更新是两回事，避免用一排\u201c离线\u201d干扰读数。')
shot('01-overview.png', '图 3　监测总览：按城市分组对照读数')

h2('2.4 站点详情调整信息顺序')
body('详情页首屏优先显示最新观测的四项读数、观测时间和历史入口；'
     '站点档案、读数明细、定位摘要收进可展开面板，并按使用频率排序。')
shot('04-station-detail.png', '图 4　站点详情：最新观测与历史入口前置')

h2('2.5 整体视觉风格')
body('当前版本采用仪器面板风格：深色通栏导航、零圆角卡片、左侧强调色竖条、'
     '等宽数字字体；浅色与深色两套主题可切换，深色主题下导航保持深底。')
shot('05-dark-theme.png', '图 5　深色主题下的监测总览')

# ---------- 三 ----------
h1('三、尚未接入的部分')
body('以下内容已完成素材准备或方案设计，但尚未接入当前运行页面，界面中暂时看不到：')
bullet('田野场景素材：天空、远山、草地、流水、青草、土壤剖面共 6 张分层图片已用 Blender 渲染完成，'
       '存放在 lib/art 目录，页面尚未引用。')
bullet('横向站点长卷：计划把总览的站点列表改为按城市横向滚动的卡片长卷，目前仍是纵向分组列表。')
bullet('浅绿 + 黄棕配色与字号放大：方案已确定，尚未应用到样式文件。')
body('上述三项不会影响现有功能，接入前界面保持本说明描述的状态。')

# ---------- 四 ----------
h1('四、本地预览方式')
body('在包含 package.json 的目录下执行 node demo/preview.mjs，服务只监听本机 127.0.0.1 的 13418 端口，'
     '不连接生产环境，也不启动 MQTT。浏览器打开终端打印的地址，用户名 demo，'
     '临时密码每次启动随机生成并显示在终端中。结束预览按 Ctrl+C。')

doc.save(OUT)
print('OK', OUT, os.path.getsize(OUT))
