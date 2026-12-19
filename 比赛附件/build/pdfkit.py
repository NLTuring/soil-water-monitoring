# -*- coding: utf-8 -*-
"""比赛附件 PDF 生成公共模块（ReportLab + pypdf）。

三个附件共用同一套字体、配色与版式，保证观感一致。
"""
import hashlib
import os

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.pdfmetrics import registerFontFamily
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (BaseDocTemplate, CondPageBreak, Flowable, Frame,
                                KeepTogether, NextPageTemplate, PageBreak, PageTemplate,
                                Paragraph, Spacer, Table, TableStyle)
from reportlab.platypus.tableofcontents import TableOfContents

# ── 配色（design_engine.py palette-cascade --intent cold --mode minimal）──
PAGE_BG = colors.HexColor('#f3f4f5')
SECTION_BG = colors.HexColor('#e8eaea')
CARD_BG = colors.HexColor('#e2e6e8')
TABLE_STRIPE = colors.HexColor('#ecedee')
HEADER_FILL = colors.HexColor('#44555e')
COVER_BLOCK = colors.HexColor('#557889')
BORDER = colors.HexColor('#b7c5cc')
ICON = colors.HexColor('#456676')
ACCENT = colors.HexColor('#b73a4f')
ACCENT_2 = colors.HexColor('#8d41c3')
TEXT_PRIMARY = colors.HexColor('#1f2123')
TEXT_MUTED = colors.HexColor('#777e81')
SEM_WARNING = colors.HexColor('#8c7340')
SEM_ERROR = colors.HexColor('#a24d45')

COVER_PALETTE = {
    'primary': '#44555e',
    'text': '#1f2123',
    'muted': '#777e81',
    'bg': '#ffffff',
}

PAGE_W, PAGE_H = A4
MARGIN_L = 20 * mm
MARGIN_R = 20 * mm
MARGIN_T = 22 * mm
MARGIN_B = 18 * mm
CONTENT_W = PAGE_W - MARGIN_L - MARGIN_R
PAGE_OFFSET = 1  # 封面计为第 1 页，正文从第 2 页起


def register_fonts():
    pdfmetrics.registerFont(TTFont('YaHei', r'C:\Windows\Fonts\msyh.ttc', subfontIndex=0))
    pdfmetrics.registerFont(TTFont('YaHei-Bold', r'C:\Windows\Fonts\msyhbd.ttc', subfontIndex=0))
    pdfmetrics.registerFont(TTFont('SimHei', r'C:\Windows\Fonts\simhei.ttf'))
    registerFontFamily('YaHei', normal='YaHei', bold='YaHei-Bold')
    registerFontFamily('SimHei', normal='SimHei', bold='SimHei')


def styles():
    s = {}
    s['h1'] = ParagraphStyle('H1', fontName='YaHei-Bold', fontSize=18, leading=26,
                             textColor=HEADER_FILL, spaceBefore=6, spaceAfter=10,
                             wordWrap='CJK')
    s['h2'] = ParagraphStyle('H2', fontName='YaHei-Bold', fontSize=13.5, leading=20,
                             textColor=TEXT_PRIMARY, spaceBefore=14, spaceAfter=7,
                             wordWrap='CJK')
    s['h3'] = ParagraphStyle('H3', fontName='YaHei-Bold', fontSize=11.5, leading=17,
                             textColor=TEXT_PRIMARY, spaceBefore=10, spaceAfter=5,
                             wordWrap='CJK')
    s['body'] = ParagraphStyle('Body', fontName='YaHei', fontSize=10, leading=17,
                               textColor=TEXT_PRIMARY, spaceAfter=7, wordWrap='CJK',
                               alignment=TA_LEFT)
    s['bullet'] = ParagraphStyle('Bullet', parent=s['body'], leftIndent=12,
                                 bulletIndent=2, spaceAfter=3)
    s['caption'] = ParagraphStyle('Caption', fontName='YaHei', fontSize=8.5, leading=13,
                                  textColor=TEXT_MUTED, alignment=TA_CENTER,
                                  spaceBefore=4, spaceAfter=10, wordWrap='CJK')
    s['note'] = ParagraphStyle('Note', fontName='YaHei', fontSize=9, leading=15,
                               textColor=TEXT_PRIMARY, wordWrap='CJK')
    s['th'] = ParagraphStyle('TH', fontName='YaHei-Bold', fontSize=8.5, leading=12,
                             textColor=colors.white, alignment=TA_CENTER, wordWrap='CJK')
    s['td'] = ParagraphStyle('TD', fontName='YaHei', fontSize=8.5, leading=12.5,
                             textColor=TEXT_PRIMARY, alignment=TA_LEFT, wordWrap='CJK')
    s['tdc'] = ParagraphStyle('TDC', parent=s['td'], alignment=TA_CENTER)
    s['tdmono'] = ParagraphStyle('TDMono', parent=s['td'], fontName='SimHei')
    s['toc1'] = ParagraphStyle('TOC1', fontName='YaHei-Bold', fontSize=11, leading=20,
                               textColor=TEXT_PRIMARY, leftIndent=0, wordWrap='CJK')
    s['toc2'] = ParagraphStyle('TOC2', fontName='YaHei', fontSize=9.5, leading=17,
                               textColor=TEXT_PRIMARY, leftIndent=16, wordWrap='CJK')
    s['divtitle'] = ParagraphStyle('DivTitle', fontName='YaHei-Bold', fontSize=22,
                                   leading=32, textColor=HEADER_FILL, wordWrap='CJK')
    s['divsub'] = ParagraphStyle('DivSub', fontName='YaHei', fontSize=11, leading=19,
                                 textColor=TEXT_MUTED, wordWrap='CJK')
    return s


class AttachDoc(BaseDocTemplate):
    """带页眉页脚、自动目录的文档模板。"""

    def __init__(self, filename, title, subtitle, **kw):
        BaseDocTemplate.__init__(self, filename, pagesize=A4,
                                 leftMargin=MARGIN_L, rightMargin=MARGIN_R,
                                 topMargin=MARGIN_T, bottomMargin=MARGIN_B,
                                 title=title, author='水土信息检测系统项目组',
                                 creator='水土信息检测系统项目组', subject=subtitle, **kw)
        self.doc_title = title
        self.doc_sub = subtitle
        frame = Frame(MARGIN_L, MARGIN_B, CONTENT_W, PAGE_H - MARGIN_T - MARGIN_B,
                      id='body', leftPadding=0, rightPadding=0,
                      topPadding=0, bottomPadding=0)
        self.addPageTemplates([PageTemplate(id='main', frames=[frame],
                                            onPage=self._decorate)])

    def _decorate(self, canvas, doc):
        canvas.saveState()
        canvas.setFont('YaHei', 7.5)
        canvas.setFillColor(TEXT_MUTED)
        canvas.drawString(MARGIN_L, PAGE_H - MARGIN_T + 6 * mm, self.doc_title)
        canvas.setStrokeColor(BORDER)
        canvas.setLineWidth(0.5)
        canvas.line(MARGIN_L, PAGE_H - MARGIN_T + 4 * mm,
                    PAGE_W - MARGIN_R, PAGE_H - MARGIN_T + 4 * mm)
        canvas.line(MARGIN_L, MARGIN_B - 5 * mm, PAGE_W - MARGIN_R, MARGIN_B - 5 * mm)
        canvas.setFont('YaHei', 7.5)
        canvas.drawString(MARGIN_L, MARGIN_B - 9 * mm, self.doc_sub)
        canvas.drawRightString(PAGE_W - MARGIN_R, MARGIN_B - 9 * mm,
                               '第 %d 页' % (doc.page + PAGE_OFFSET))
        canvas.restoreState()

    def afterFlowable(self, flowable):
        if hasattr(flowable, 'bookmark_name'):
            self.notify('TOCEntry', (flowable.bookmark_level, flowable.bookmark_text,
                                     self.page + PAGE_OFFSET, flowable.bookmark_key))


def heading(text, style, level=0):
    key = 'h_%s' % hashlib.md5(text.encode('utf-8')).hexdigest()[:10]
    p = Paragraph('<a name="%s"/>%s' % (key, text), style)
    p.bookmark_name = text
    p.bookmark_level = level
    p.bookmark_text = text
    p.bookmark_key = key
    return p


def h1(text, S):
    return [CondPageBreak(120), heading(text, S['h1'], 0)]


def h2(text, S):
    return [heading(text, S['h2'], 1)]


def h3(text, S):
    return [heading(text, S['h3'], 2)]


def para(text, S, style='body'):
    return Paragraph(text, S[style])


def bullets(items, S):
    return [Paragraph('• ' + t, S['bullet']) for t in items]


def note_box(title, lines, S, tone='info'):
    """浅底提示框：用于版本说明、风险与待确认事项。"""
    tone_color = {'info': ICON, 'warn': SEM_WARNING, 'risk': SEM_ERROR}[tone]
    inner = [Paragraph('<b>%s</b>' % title, S['note'])]
    for ln in lines:
        inner.append(Paragraph(ln, S['note']))
    t = Table([[inner]], colWidths=[CONTENT_W], hAlign='CENTER')
    t.setStyle(TableStyle([
        ('BACKGROUND', (0, 0), (-1, -1), SECTION_BG),
        ('LINEBEFORE', (0, 0), (0, -1), 2.5, tone_color),
        ('LEFTPADDING', (0, 0), (-1, -1), 10),
        ('RIGHTPADDING', (0, 0), (-1, -1), 10),
        ('TOPPADDING', (0, 0), (-1, -1), 8),
        ('BOTTOMPADDING', (0, 0), (-1, -1), 8),
        ('VALIGN', (0, 0), (-1, -1), 'TOP'),
    ]))
    return t


def data_table(rows, S, ratios, header=True, font_size=8.5, align_center_cols=()):
    """rows: list of list[str]；首行为表头（若 header=True）。ratios: 列宽比例。"""
    th = ParagraphStyle('THx', parent=S['th'], fontSize=font_size, leading=font_size * 1.45)
    td = ParagraphStyle('TDx', parent=S['td'], fontSize=font_size, leading=font_size * 1.5)
    tdc = ParagraphStyle('TDCx', parent=td, alignment=TA_CENTER)
    data = []
    for ri, row in enumerate(rows):
        cells = []
        for ci, cell in enumerate(row):
            if ri == 0 and header:
                cells.append(Paragraph('<b>%s</b>' % cell, th))
            else:
                st = tdc if ci in align_center_cols else td
                cells.append(Paragraph(str(cell), st))
        data.append(cells)
    total = sum(ratios)
    widths = [CONTENT_W * r / total for r in ratios]
    t = Table(data, colWidths=widths, hAlign='CENTER', repeatRows=1 if header else 0)
    style = [
        ('GRID', (0, 0), (-1, -1), 0.4, BORDER),
        ('VALIGN', (0, 0), (-1, -1), 'MIDDLE'),
        ('LEFTPADDING', (0, 0), (-1, -1), 5),
        ('RIGHTPADDING', (0, 0), (-1, -1), 5),
        ('TOPPADDING', (0, 0), (-1, -1), 4),
        ('BOTTOMPADDING', (0, 0), (-1, -1), 4),
    ]
    if header:
        style += [('BACKGROUND', (0, 0), (-1, 0), HEADER_FILL),
                  ('TEXTCOLOR', (0, 0), (-1, 0), colors.white)]
        for i in range(1, len(data)):
            if i % 2 == 0:
                style.append(('BACKGROUND', (0, i), (-1, i), TABLE_STRIPE))
    t.setStyle(TableStyle(style))
    return t


def divider_page(title, subtitle, lines, S):
    """章节分隔页：标题 + 说明条目。"""
    flow = [Spacer(1, 60 * mm),
            Paragraph(title, S['divtitle']),
            Spacer(1, 6),
            Paragraph(subtitle, S['divsub']),
            Spacer(1, 14)]
    if lines:
        rows = [[Paragraph('• ' + ln, S['note'])] for ln in lines]
        t = Table(rows, colWidths=[CONTENT_W * 0.86], hAlign='CENTER')
        t.setStyle(TableStyle([
            ('LEFTPADDING', (0, 0), (-1, -1), 4),
            ('TOPPADDING', (0, 0), (-1, -1), 3),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 3),
            ('LINEABOVE', (0, 0), (-1, 0), 0.8, BORDER),
            ('TOPPADDING', (0, 0), (-1, 0), 10),
        ]))
        flow.append(t)
    return flow


def toc_flow(S):
    toc = TableOfContents()
    toc.levelStyles = [S['toc1'], S['toc2']]
    return [Paragraph('<b>目录</b>', S['h1']), Spacer(1, 6), toc, PageBreak()]


class CodeBlock(Flowable):
    """等宽代码块：逐行绘制，保留缩进与空白。"""

    def __init__(self, lines, font='SimHei', size=7.6, leading=10.2,
                 pad=7, width=None, bg=None, bar=None):
        Flowable.__init__(self)
        self.lines = lines
        self.font = font
        self.size = size
        self.leading = leading
        self.pad = pad
        self._w = width or CONTENT_W
        self.bg = bg or SECTION_BG
        self.bar = bar or ICON
        self.width = self._w
        self.height = pad * 2 + len(lines) * leading

    def wrap(self, aw, ah):
        self._w = min(self._w, aw)
        self.width = self._w
        return self.width, self.height

    def draw(self):
        c = self.canv
        c.saveState()
        c.setFillColor(self.bg)
        c.rect(0, 0, self._w, self.height, stroke=0, fill=1)
        c.setFillColor(self.bar)
        c.rect(0, 0, 2.2, self.height, stroke=0, fill=1)
        c.setFillColor(TEXT_PRIMARY)
        c.setFont(self.font, self.size)
        y = self.height - self.pad - self.size
        for ln in self.lines:
            c.drawString(self.pad + 4, y, ln)
            y -= self.leading
        c.restoreState()


def code_block(lines, S=None, caption=None, **kw):
    out = [CodeBlock(lines, **kw)]
    if caption:
        out.append(Paragraph(caption, (S or styles())['caption']))
    return out
