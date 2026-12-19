# -*- coding: utf-8 -*-
"""《水土信息监测系统BOM元件清单》生成脚本。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from reportlab.platypus import Paragraph, Spacer

import bom_data as bd
import pdfkit as pk
from assemble import assemble, build_cover

ROOT = r'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
OUT_DIR = os.path.join(ROOT, '比赛附件')
BUILD = os.path.join(OUT_DIR, 'build')

TITLE = '水土信息监测系统BOM元件清单'
SUB = '三块自研板与系统模块 · 2026-12-19'


def _publish(tmp, out):
    """先写临时文件再覆盖正式文件；正式文件被占用时保留临时文件。"""
    try:
        os.replace(tmp, out)
        print('wrote', out)
    except PermissionError:
        print('LOCKED 目标文件被占用，未覆盖：', out)
        print('LOCKED 新版本保留在：', tmp)


def build_body(path):
    pk.register_fonts()
    S = pk.styles()
    doc = pk.AttachDoc(path, TITLE, SUB)
    st = []

    def sec(t):
        st.extend(pk.h1(t, S))

    def sub(t):
        st.extend(pk.h2(t, S))

    def p(t):
        st.append(pk.para(t, S))

    def bullets(items):
        st.extend(pk.bullets(items, S))

    def tbl(rows, ratios, caption=None, fs=8, center=()):
        st.append(Spacer(1, 6))
        st.append(pk.data_table(rows, S, ratios, font_size=fs, align_center_cols=center))
        if caption:
            st.append(Paragraph(caption, S['caption']))
        else:
            st.append(Spacer(1, 10))

    def note(title, lines, tone='info'):
        st.append(Spacer(1, 6))
        st.append(pk.note_box(title, lines, S, tone))
        st.append(Spacer(1, 10))

    st += pk.toc_flow(S)

    # ───────── 1 ─────────
    sec('1 说明与版本来源')
    sub('1.1 本清单范围')
    p('本清单分两部分：三块自研 PCB 的完整物料清单，以及系统内三块板之外的全部模块、线束与配件。'
      '每块板的清单以最终下单或当前设计为准，并在表后列出与设计不符、替代料与未采购项。')

    sub('1.2 三块板清单来源')
    tbl([
        ['板卡', '清单基准', '规模'],
        ['水土信息采集底板', '最终下单配单（2026-11-11），与已制板版本一致', '77 行物料 / 186 个位号'],
        ['STM32F407VET6 核心板 V2.0', '当前设计的实时用料核对清单（2026-12-10）', '80 个位号（77 个采购件 + 3 个裸测试点）'],
        ['Air780EG 信号板 V4.1', '立创配单（2026-11-11），V4.1 与该配单位号集合一致', '30 行物料 / 36 个位号'],
    ], [0.28, 0.48, 0.24], '表 1-1 三块板清单来源')

    sub('1.3 列含义')
    bullets([
        '位号：PCB 上的器件位号；多个位号合并列出时以逗号分隔，段内连续位号用“–”表示。',
        '名称与型号：器件功能与型号；括号内为需要区分的补充说明。',
        '封装：贴片或直插封装。',
        '数量：单板用量。',
        '厂家 · 立创料号：器件厂家与立创商城料号；发生同规格替代时同时给出实际下单料号。',
        '用途与备注：功能、在电路中的作用，以及需要特别注意的事项。',
    ])

    # ───────── 2 ─────────
    sec('2 水土信息采集底板物料清单')
    tbl(bd.BASE_BOM, [0.16, 0.24, 0.10, 0.06, 0.20, 0.24],
        '表 2-1 底板物料清单（单板用量）', fs=7.5, center=(3,))
    sub('2.1 说明与注意事项')
    bullets(bd.BASE_BOM_NOTES)

    # ───────── 3 ─────────
    sec('3 STM32F407VET6 核心板物料清单')
    tbl(bd.CORE_BOM, [0.16, 0.24, 0.10, 0.06, 0.20, 0.24],
        '表 3-1 核心板 V2.0 物料清单（单板用量）', fs=7.5, center=(3,))
    sub('3.1 说明与注意事项')
    bullets(bd.CORE_BOM_NOTES)

    # ───────── 4 ─────────
    sec('4 Air780EG 信号板物料清单')
    tbl(bd.SIGNAL_BOM, [0.10, 0.06, 0.21, 0.11, 0.11, 0.10, 0.23, 0.08],
        '表 4-1 信号板 V4.1 物料清单（单板用量）', fs=7.5, center=(1, 7))
    sub('4.1 说明与注意事项')
    bullets([
        'V4.1 相对上一版只更换了主模组的器件与封装并更新标题栏，位号集合与物料行数不变；'
        '本表与实际下单配单一致。',
        '主模组在立创无法匹配、库存为 0，采购渠道为原厂或自有；'
        '不得替换为同系列其他型号（替换型号会丢失定位功能）。',
        '原理图中的开机按键未贴装，实际由 0 Ω 电阻将开机引脚接地实现上电自动开机。',
        '主串口两个引脚各串 1 kΩ 电阻；其中一颗 10 kΩ 电阻的实际下单料号为同规格替代料。',
        '板载 GNSS 陶瓷天线焊在底层，板载 SIM 卡座同样位于底层。',
    ])

    # ───────── 5 ─────────
    sec('5 系统其他模块')
    sub('5.1 采集类')
    tbl(bd.MODULES_ACQ, [0.13, 0.27, 0.11, 0.07, 0.18, 0.24], '表 5-1 采集类模块', fs=8)
    sub('5.2 太阳能供电系统')
    tbl(bd.MODULES_POWER, [0.13, 0.26, 0.11, 0.07, 0.19, 0.24], '表 5-2 供电系统模块', fs=8)
    sub('5.3 存储与通信')
    tbl(bd.MODULES_STORE_COMM, [0.11, 0.29, 0.12, 0.06, 0.18, 0.24], '表 5-3 存储与通信模块', fs=8)
    sub('5.4 机械与外壳')
    tbl(bd.MODULES_MECH, [0.20, 0.80], '表 5-4 机械与外壳')
    sub('5.5 其他配件')
    tbl(bd.MODULES_MISC, [0.22, 0.50, 0.28], '表 5-5 调试与装配配件')

    # ───────── 6 ─────────
    sec('6 配套线束与端子')
    p('下列配件不在任何一块 PCB 的物料清单内，但装机必需，需单独采购或制作。')
    tbl([
        ['配件', '规格', '数量', '用途'],
        ['板间线束', 'JST XA 2.5 mm 6P 双端 1:1（胶壳 XAP-06V-1 + 端子 SXA-001T-P0.6）',
         '1（可备 1）', '底板 CN1 ↔ 信号板 CN2'],
        ['屏幕排线', '18P、0.5 mm、异面触点、100 mm', '1（建议备 1）', '底板 FPC1 ↔ 屏幕板 FPC2'],
        ['电源端子（线侧）', '3.81 mm 2P 螺钉端子', '1', '底板 P1'],
        ['通信端子（线侧）', '3.81 mm 6P 螺钉端子', '按需', '底板 CN2'],
        ['探针端子（线侧）', '3.81 mm 4P 螺钉端子', '1', '底板 CN4'],
        ['跳线帽', '2.54 mm 短接帽', '按需', '总线终端与偏置跳线'],
        ['相机转接件', '2.54 mm 排针料条裁成两条 9P，或短杜邦跳线', '1 套', '底板 U27 ↔ 摄像头模块'],
        ['探针线束', '四芯线（棕/黄/黑/蓝）', '1', '土壤探针 ↔ 底板 CN4'],
    ], [0.18, 0.40, 0.14, 0.28], '表 6-1 配套线束与端子')

    note('使用说明', [
        '本清单中的数量为单板用量；实际订单按三块板合并采购，订单实发数量不等于单板用量。',
        '标注“实际下单”的料号为同规格替代料，装配前应核对实物规格与封装。',
    ])

    doc.multiBuild(st)
    return path


def main():
    os.makedirs(BUILD, exist_ok=True)
    body = os.path.join(BUILD, '_bom_body.pdf')
    build_body(body)
    cover = os.path.join(BUILD, '_bom_cover.pdf')
    build_cover('05', {
        'kicker': '比赛附件 · BOM 元件清单',
        'hero': '水土信息<br/>检测系统',
        'summary': '本附件给出三块自研 PCB 的完整物料清单，以及系统内摄像头、探针、太阳能供电、'
                   '存储通信与结构配件的型号、用途与数量。',
        'meta': '整理日期 2026-12-19 · 依据下单配单与当前设计用料',
        'footer_left': '水土信息检测系统 · BOM 元件清单',
        'footer_right': '2026-12-19',
        'year': '2026',
        'word': 'BOM',
    }, cover)
    out = os.path.join(OUT_DIR, TITLE + '.pdf')
    tmp = os.path.join(BUILD, '_final_' + TITLE + '.pdf')
    assemble([(cover, None), (body, None)], tmp, TITLE, SUB)
    _publish(tmp, out)


if __name__ == '__main__':
    main()
