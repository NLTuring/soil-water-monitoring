# -*- coding: utf-8 -*-
"""单页分隔页生成（用于后插入的原理图分节）。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from reportlab.lib.pagesizes import A4
from reportlab.platypus import SimpleDocTemplate, Spacer, Table, TableStyle

import pdfkit as pk


def build_divider(path, title, subtitle, lines, doc_title, doc_sub):
    pk.register_fonts()
    S = pk.styles()
    doc = SimpleDocTemplate(path, pagesize=A4,
                            leftMargin=pk.MARGIN_L, rightMargin=pk.MARGIN_R,
                            topMargin=pk.MARGIN_T, bottomMargin=pk.MARGIN_B,
                            title=doc_title, author='水土信息检测系统项目组',
                            creator='水土信息检测系统项目组', subject=doc_sub)
    flow = [Spacer(1, 55 * pk.mm),
            pk.para(title, S, 'divtitle'),
            Spacer(1, 6),
            pk.para(subtitle, S, 'divsub'),
            Spacer(1, 16)]
    if lines:
        rows = [[pk.para('• ' + ln, S, 'note')] for ln in lines]
        t = Table(rows, colWidths=[pk.CONTENT_W * 0.92], hAlign='CENTER')
        t.setStyle(TableStyle([
            ('LEFTPADDING', (0, 0), (-1, -1), 4),
            ('RIGHTPADDING', (0, 0), (-1, -1), 4),
            ('TOPPADDING', (0, 0), (-1, -1), 3),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 3),
            ('LINEABOVE', (0, 0), (-1, 0), 0.8, pk.BORDER),
            ('TOPPADDING', (0, 0), (-1, 0), 10),
        ]))
        flow.append(t)
    doc.build(flow)
    return path
