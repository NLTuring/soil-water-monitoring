# -*- coding: utf-8 -*-
"""矢量框图元件：用于系统连接图、供电链路图、固件分层图。"""
from reportlab.graphics.shapes import Drawing, Line, Polygon, Rect, String
from reportlab.lib import colors

from pdfkit import BORDER, CARD_BG, HEADER_FILL, ICON, SECTION_BG, TEXT_MUTED, TEXT_PRIMARY

FONT = 'YaHei'
FONT_B = 'YaHei-Bold'


def new_drawing(w, h):
    return Drawing(w, h)


def box(d, x, y, w, h, title, sub=None, fill=CARD_BG, stroke=BORDER,
        title_color=TEXT_PRIMARY, fs=9, sub_fs=7.5, radius=3, bold=True):
    """矩形节点；title 居中，sub 可选（可用 \\n 分多行小字）。"""
    d.add(Rect(x, y, w, h, rx=radius, ry=radius, fillColor=fill,
               strokeColor=stroke, strokeWidth=0.7))
    t_lines = title.split('\n')
    s_lines = sub.split('\n') if sub else []
    t_h = len(t_lines) * fs * 1.35
    s_h = len(s_lines) * sub_fs * 1.45
    total = t_h + (s_h + 3 if s_lines else 0)
    top = y + h / 2 + total / 2
    for i, ln in enumerate(t_lines):
        d.add(String(x + w / 2, top - fs * 1.0 - i * fs * 1.35, ln,
                     fontName=FONT_B if bold else FONT, fontSize=fs,
                     fillColor=title_color, textAnchor='middle'))
    for i, ln in enumerate(s_lines):
        d.add(String(x + w / 2, top - t_h - 3 - sub_fs * 1.0 - i * sub_fs * 1.45, ln,
                     fontName=FONT, fontSize=sub_fs, fillColor=TEXT_MUTED,
                     textAnchor='middle'))


def header_box(d, x, y, w, h, title, sub=None, fs=9.5):
    """深色标题条 + 说明文字的分组框。"""
    d.add(Rect(x, y, w, h, rx=3, ry=3, fillColor=colors.white,
               strokeColor=BORDER, strokeWidth=0.7))
    bar_h = 16
    d.add(Rect(x, y + h - bar_h, w, bar_h, rx=3, ry=3, fillColor=HEADER_FILL,
               strokeColor=HEADER_FILL, strokeWidth=0.7))
    d.add(String(x + 8, y + h - bar_h + 4.5, title, fontName=FONT_B, fontSize=fs,
                 fillColor=colors.white))
    if sub:
        d.add(String(x + w - 8, y + h - bar_h + 4.5, sub, fontName=FONT, fontSize=7.5,
                     fillColor=colors.HexColor('#dfe6ea'), textAnchor='end'))


def arrow(d, x1, y1, x2, y2, label=None, color=ICON, width=0.9, head=4.5,
          label_side='above', label_fs=7.5, dash=None):
    d.add(Line(x1, y1, x2, y2, strokeColor=color, strokeWidth=width,
               dash=dash))
    _head(d, x1, y1, x2, y2, color, head)
    if label:
        mx, my = (x1 + x2) / 2, (y1 + y2) / 2
        if label_side == 'above':
            d.add(String(mx, my + 3, label, fontName=FONT, fontSize=label_fs,
                         fillColor=TEXT_MUTED, textAnchor='middle'))
        elif label_side == 'below':
            d.add(String(mx, my - 9, label, fontName=FONT, fontSize=label_fs,
                         fillColor=TEXT_MUTED, textAnchor='middle'))
        elif label_side == 'left':
            d.add(String(mx - 4, my - 2.5, label, fontName=FONT, fontSize=label_fs,
                         fillColor=TEXT_MUTED, textAnchor='end'))
        else:
            d.add(String(mx + 4, my - 2.5, label, fontName=FONT, fontSize=label_fs,
                         fillColor=TEXT_MUTED, textAnchor='start'))


def _head(d, x1, y1, x2, y2, color, size):
    import math
    ang = math.atan2(y2 - y1, x2 - x1)
    p1 = (x2 - size * math.cos(ang - 0.42), y2 - size * math.sin(ang - 0.42))
    p2 = (x2 - size * math.cos(ang + 0.42), y2 - size * math.sin(ang + 0.42))
    d.add(Polygon(points=[x2, y2, p1[0], p1[1], p2[0], p2[1]],
                  fillColor=color, strokeColor=color, strokeWidth=0.4))


def polyline(d, pts, color=ICON, width=0.9, arrow_end=True, dash=None):
    """折线；pts 为 [(x,y), ...]，仅最后一段带箭头。"""
    for i in range(len(pts) - 1):
        x1, y1 = pts[i]
        x2, y2 = pts[i + 1]
        last = (i == len(pts) - 2)
        if last and arrow_end:
            arrow(d, x1, y1, x2, y2, color=color, width=width, dash=dash)
        else:
            d.add(Line(x1, y1, x2, y2, strokeColor=color, strokeWidth=width, dash=dash))


def label(d, x, y, text, fs=8, color=TEXT_MUTED, anchor='start', bold=False):
    d.add(String(x, y, text, fontName=FONT_B if bold else FONT, fontSize=fs,
                 fillColor=color, textAnchor=anchor))
