# -*- coding: utf-8 -*-
"""封面生成与多段 PDF 拼接（保留原理图原始页面尺寸）。"""
import json
import os
import subprocess
import sys

from pypdf import PdfReader, PdfWriter

PDF_SKILL_DIR = r'C:\Users\17922\.zcode\cli\plugins\cache\zcode-plugins-official\pdf\0.2.11\skills\pdf'
COVER_SCRIPT = os.path.join(PDF_SKILL_DIR, 'scripts', 'cover_render.py')


def build_cover(template, content, out_pdf):
    """用 pdf 技能的 cover_render.py 渲染 A4 封面。"""
    tmp_json = out_pdf + '.json'
    with open(tmp_json, 'w', encoding='utf-8') as f:
        json.dump(content, f, ensure_ascii=False)
    r = subprocess.run([sys.executable, COVER_SCRIPT, template, '--out', out_pdf,
                        '--content', tmp_json], capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(out_pdf):
        raise RuntimeError('cover failed: %s\n%s' % (r.stdout, r.stderr))
    os.remove(tmp_json)
    return out_pdf


def assemble(parts, out_pdf, title, subject):
    """parts: [(pdf_path, None | (first,last) 页码 1 起含)]，按顺序拼接。"""
    writer = PdfWriter()
    for path, rng in parts:
        reader = PdfReader(path)
        pages = reader.pages
        if rng:
            first, last = rng
            pages = pages[first - 1:last]
        for p in pages:
            writer.add_page(p)
    writer.add_metadata({
        '/Title': title,
        '/Author': '水土信息检测系统项目组',
        '/Subject': subject,
        '/Creator': '水土信息检测系统项目组',
    })
    with open(out_pdf, 'wb') as f:
        writer.write(f)
    return out_pdf


FONT_FILE = r'C:\Windows\Fonts\msyh.ttc'


def stamp_pages(pdf_path, first_index, title, muted=(0.47, 0.49, 0.51)):
    """给 first_index（0 起）之后的页面补打页脚：标题 + 连续页码。

    正文页由 ReportLab 自带页眉页脚，这里只处理后插入的原理图/分隔页。
    """
    import pymupdf
    doc = pymupdf.open(pdf_path)
    total = doc.page_count
    for i in range(first_index, total):
        page = doc[i]
        r = page.rect
        fs = max(7.0, min(9.0, r.width / 70.0))
        y = r.height - max(10.0, r.height / 60.0)
        page.insert_text((r.width / 70.0, y), title,
                         fontname='F0', fontfile=FONT_FILE, fontsize=fs, color=muted)
        page.insert_text((r.width - r.width / 6.5, y), '第 %d 页 / 共 %d 页' % (i + 1, total),
                         fontname='F0', fontfile=FONT_FILE, fontsize=fs, color=muted)
    doc.save(pdf_path + '.tmp', deflate=True)
    doc.close()
    os.replace(pdf_path + '.tmp', pdf_path)
    return pdf_path
