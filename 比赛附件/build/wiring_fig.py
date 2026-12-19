# -*- coding: utf-8 -*-
"""《接线图》用矢量图：系统模块连接总图与供电链路图。"""
import diagram as dg
from pdfkit import CARD_BG, ICON, SECTION_BG, TEXT_MUTED

W, H = 480, 450


def system_diagram():
    d = dg.new_drawing(W, H)

    # ── 电源带（下）──
    dg.box(d, 10, 88, 88, 36, '太阳能板', '18 V / 30 W', fill=SECTION_BG)
    dg.box(d, 112, 88, 62, 36, '隔离开关', '光伏侧')
    dg.box(d, 190, 70, 100, 68, 'MPPT 控制器',
           'Tracer1206AN G3\n10 A · 12 V 系统')
    dg.box(d, 190, 10, 100, 36, '磷酸铁锂电池', '12.8 V / 15000 mAh', fill=SECTION_BG)
    dg.box(d, 304, 88, 62, 36, '负载开关', '直流保护')
    dg.box(d, 380, 88, 90, 36, 'DFR0946', '稳压 12.0 V', fill=SECTION_BG)

    dg.arrow(d, 98, 106, 112, 106)
    dg.arrow(d, 174, 106, 190, 106, label='PV', label_side='above')
    dg.arrow(d, 240, 46, 240, 70, label='BAT', label_side='right')
    dg.arrow(d, 290, 106, 304, 106, label='LOAD', label_side='above')
    dg.arrow(d, 366, 106, 380, 106)

    # DFR0946 → 底板 P1
    dg.polyline(d, [(425, 124), (425, 160), (255, 160), (255, 205)])
    dg.label(d, 300, 165, 'P1（12 V）', fs=7.5)

    # MPPT RS485 → 底板 CN2
    dg.polyline(d, [(215, 138), (215, 205)], dash=[3, 2])
    dg.label(d, 210, 172, 'CN2', fs=7.5, anchor='end')

    # ── 板级（上）──
    dg.box(d, 175, 205, 160, 100, '水土信息采集底板',
           'P1 供电 · CN1 信号板\nCN2 · CN4 探针\nU1/U2 · U27 · FPC1', fill=CARD_BG, fs=9.5)
    dg.box(d, 185, 325, 140, 42, 'STM32F407VET6 核心板', '叠装 · CARD1 TF · H1 SWD')
    dg.box(d, 195, 385, 120, 38, '屏幕触控板', '叠装在核心板上')
    dg.box(d, 10, 245, 110, 42, '摄像头', '微雪 OV5640 (A)')
    dg.box(d, 370, 240, 110, 50, 'Air780EG 信号板', '4G + GNSS\n天线在底层')
    dg.box(d, 10, 160, 110, 38, '土壤探针', '五插针 485 型')
    dg.box(d, 370, 330, 90, 32, 'TF 卡', '核心板 CARD1')

    dg.arrow(d, 255, 325, 255, 305, label='U1/U2', label_side='right')
    dg.polyline(d, [(195, 404), (150, 404), (150, 305)], color=ICON)
    dg.label(d, 146, 350, 'FPC1', fs=7.5, anchor='end')
    dg.arrow(d, 120, 266, 175, 266, label='U27', label_side='above')
    dg.arrow(d, 370, 266, 335, 266, label='CN1', label_side='above')
    dg.arrow(d, 370, 346, 325, 346, label='SDIO', label_side='above')
    dg.polyline(d, [(120, 179), (150, 179), (150, 205)], color=ICON)
    dg.label(d, 124, 184, 'CN4', fs=7.5)

    return d


def power_chain_diagram():
    """供电链路详图（线性）。"""
    w, h = 480, 150
    d = dg.new_drawing(w, h)
    y = 76
    dg.box(d, 6, y, 76, 38, '光伏板', '18 V / 30 W', fill=SECTION_BG)
    dg.box(d, 94, y, 62, 38, '隔离开关', '光伏侧')
    dg.box(d, 168, 58, 96, 72, 'MPPT',
           'Tracer1206AN G3\n10 A · 12 V 系统')
    dg.box(d, 168, 18, 96, 34, '电池', '12.8 V / 15000 mAh', fill=SECTION_BG)
    dg.box(d, 276, y, 62, 38, '负载开关', '直流保护')
    dg.box(d, 350, y, 78, 38, 'DFR0946', '6–35 V → 12.0 V', fill=SECTION_BG)
    dg.box(d, 440, y, 34, 38, 'P1', '底板', fill=CARD_BG)

    dg.arrow(d, 82, y + 19, 94, y + 19)
    dg.arrow(d, 156, y + 19, 168, y + 19, label='PV', label_side='above')
    dg.arrow(d, 216, 52, 216, 58, label='BAT', label_side='right')
    dg.arrow(d, 264, y + 19, 276, y + 19, label='LOAD', label_side='above')
    dg.arrow(d, 338, y + 19, 350, y + 19)
    dg.arrow(d, 428, y + 19, 440, y + 19)
    dg.label(d, 6, 138, '电池正极近端快熔保险 12.5–20 A，距电池 ≤150 mm；电池线 <3 m，参考线径 4 mm²',
             fs=7.5)
    dg.label(d, 6, 4, '接通顺序：电池 → 负载 → 光伏；停机顺序：光伏 → 负载 → 电池。'
                      '底板只接一路电源，须撤掉台式电源或 DC1 适配器。',
             fs=7.5, color=TEXT_MUTED)
    return d
