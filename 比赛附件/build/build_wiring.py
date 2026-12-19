# -*- coding: utf-8 -*-
"""《水土信息检测系统接线图》生成脚本。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from reportlab.platypus import PageBreak, Paragraph, Spacer

import pdfkit as pk
import wiring_data as wd
import wiring_fig as wf
from assemble import assemble, build_cover, stamp_pages
from divider import build_divider

ROOT = r'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
OUT_DIR = os.path.join(ROOT, '比赛附件')
BUILD = os.path.join(OUT_DIR, 'build')

SCH_BASE = os.path.join(ROOT, '水土信息采集底板', '原理图',
                        'PDF_水土信息检测_底板（7）_2026-11-07', 'SCH_底板原理图_2026-11-07.pdf')
SCH_BASE_CAN = os.path.join(ROOT, '水土信息采集底板', '原理图',
                            'PDF_水土信息检测_底板（7）_2026-11-07',
                            'SCH_底板原理图_4-CAN-RS485_2026-11-08.pdf')
SCH_CORE = os.path.join(ROOT, 'STM32F407VET6核心板', '历史原理图',
                        'PDF_F407 Core V2.0_2026-12-19', 'SCH_原理图_2026-12-19.pdf')
SCH_SIG = os.path.join(ROOT, 'Air780EG信号板', '原理图',
                       'SCH_信号板（V4.1）_1-P1_2026-12-19.pdf')
SCH_SCR = os.path.join(ROOT, '水土信息采集底板', '参考工程', '屏幕_立创ST7789',
                       '天空星-2-0寸屏幕扩展板-原理图_2026-01-06.pdf')

TITLE = '水土信息检测系统接线图'
SUB = '原理图与系统模块连接 · 2026-12-19'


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

    def tbl(rows, ratios, caption=None, fs=8.5, center=()):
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

    def fig(flowable, caption):
        st.append(Spacer(1, 6))
        st.append(flowable)
        st.append(Paragraph(caption, S['caption']))

    st += pk.toc_flow(S)

    # ───────── 1 ─────────
    sec('1 系统组成与模块连接')
    sub('1.1 系统结构总图')
    p('系统由一块核心板、一块采集底板、一块屏幕触控板、一块信号板，以及摄像头、土壤探针和太阳能供电系统组成。'
      '核心板插装在底板的两排排母上，屏幕触控板叠装在核心板上，信号板通过 6 芯线束连接到底板。')
    fig(wf.system_diagram(), '图 1-1 系统模块连接总图（箭头方向表示供电或信号流向）')

    sub('1.2 模块连接明细')
    tbl(wd.MODULE_LINKS, [0.14, 0.24, 0.22, 0.22, 0.18],
        '表 1-1 各模块接入位置、信号与状态', fs=8, center=(4,))

    sub('1.3 装配关系')
    bullets([
        '核心板插装在底板的两排 2×20 排母上，位于底板上端。',
        '屏幕触控板叠装在核心板上，底板已取消屏幕占位；叠装后不遮挡核心板调试接口。',
        '信号板以 6 芯线束连接到底板，不与底板插装。',
        '屏幕与底板之间用 18P 异面排线连接，排线从核心板一侧引出。',
        '外壳尚未打印与试装；屏幕窗与核心板实际位置存在约 4.1 mm 偏差，需实物核对。',
    ])

    # ───────── 2 ─────────
    sec('2 供电链路')
    sub('2.1 供电链路图')
    fig(wf.power_chain_diagram(), '图 2-1 太阳能供电链路（光伏 → MPPT → 电池 → 稳压 → 底板 P1）')

    sub('2.2 链路器件与保护')
    tbl([
        ['环节', '器件', '作用与要求'],
        ['光伏侧', '18 V / 30 W 光伏板 + 直流隔离开关', '接线前确认开路电压不超控制器额定值；遮挡板面并断开开关后再接线'],
        ['电池侧', '12.8 V / 15000 mAh 磷酸铁锂 + 正极近端快熔保险',
         '保险额定 12.5–20 A，距电池不超过 150 mm；电池线短于 3 m，参考线径 4 mm²'],
        ['控制器', 'MPPT 充电控制器（Tracer1206AN G3，10 A，12 V 系统）', '电池类型设为 4 串铁锂；负载模式设为常开，欠压与低温保护仍可关断负载'],
        ['负载侧', '负载直流保护开关', '按最弱导线、端子与模块另配保护'],
        ['稳压', 'DFR0946（输入 6–35 V，输出可调）', '先独立调好 12.0 V 输出，再接入底板；不得把光伏端或未核实的负载端直接接底板'],
        ['底板入口', '底板 P1', '1 脚接正极，2 脚接地；整机只接一路电源，须撤掉台式电源或适配器'],
    ], [0.14, 0.30, 0.56], '表 2-1 供电链路器件与要求')

    sub('2.3 上电与停机顺序')
    bullets([
        '接通顺序：电池 → 负载 → 光伏。先给控制器上电确认系统电压，再闭合负载开关，确认稳压输出正常后才接底板。',
        '停机顺序：光伏 → 负载 → 电池。不得在接入光伏时先拔电池，不得带载插拔光伏接头。',
        '使用台式电源模拟电池期间必须保持光伏断开，避免控制器向电源反向充电。',
    ])

    sub('2.4 MPPT 通信接线')
    tbl([
        ['MPPT 的 RJ45 脚', '信号', '底板 CN2'],
        ['5', 'RS485-A', '4（RS485_2A）'],
        ['4', 'RS485-B', '5（RS485_2B）'],
        ['7', 'GND', '6（本路隔离参考地）'],
        ['1、2', '+5 V 输出', '不接，分别绝缘'],
        ['3、6、8', '重复的 B、A、GND', '不接，分别绝缘'],
    ], [0.28, 0.34, 0.38], '表 2-2 MPPT 通信接线')
    note('接线注意', [
        '底板 CN2 的 1–3 脚为 CAN，4–6 脚为第二路 RS485，不得跨接到本路隔离地或主控地。',
        '第二路 RS485 经隔离器与收发器接到主控的 USART3（PD8 发、PD9 收、PD10 控方向）。',
        '通信参数按控制器手册核对；同一时刻只接一台轮询主机。',
    ])

    # ───────── 3 ─────────
    sec('3 核心板与排针接口')
    sub('3.1 核心板关键硬件')
    tbl(wd.CORE_HW, [0.20, 0.80], '表 3-1 核心板关键硬件')

    sub('3.2 关键功能在排针上的位置')
    tbl(wd.CORE_FUNC, [0.22, 0.26, 0.24, 0.28], '表 3-2 关键功能与排针对应关系', fs=8)

    sub('3.3 P1 排针网络（2×20）')
    p('偶数脚与奇数脚分列两排，下表按“偶数脚 / 奇数脚”成对列出。')
    tbl(wd.CORE_P1, [0.12, 0.38, 0.12, 0.38],
        '表 3-3 核心板 P1 排针网络（与底板右侧排母对插）', center=(0, 2))

    sub('3.4 P2 排针网络（2×20）')
    tbl(wd.CORE_P2, [0.12, 0.38, 0.12, 0.38],
        '表 3-4 核心板 P2 排针网络（与底板左侧排母对插）', center=(0, 2))

    note('排针编号方向', [
        '底板排母与核心板排针的引脚编号相反：底板 U1.k 对应核心板 P2.(41−k)，底板 U2.k 对应核心板 P1.(41−k)。',
        '已逐针核对示例：底板 U1.1/U1.2 = BASE_5V ↔ 核心板 P2.40/P2.39；'
        '底板 U1.25 = PA0 ↔ P2.16；底板 U2.16 = PD12 ↔ P1.25；底板 U2.39 = NRST ↔ P1.2。',
        '底板 U3/U4 为与 U1/U2 同网络的外扩排针，可用于扩展引出。',
    ])

    # ───────── 4 ─────────
    sec('4 底板接口')
    sub('4.1 接口总表')
    tbl(wd.BASE_IF, [0.10, 0.26, 0.08, 0.34, 0.22], '表 4-1 底板接口与引脚定义', fs=8)

    sub('4.2 电源链路器件')
    tbl(wd.BASE_POWER, [0.16, 0.30, 0.54], '表 4-2 底板电源链路')

    sub('4.3 隔离与总线')
    bullets([
        '第一路 RS485（探针）与第二路 RS485（MPPT）各自使用隔离电源与隔离参考地，不得与主控地短接。',
        '探针接口提供隔离 12 V 供电；探针线序为棕=电源正、黄=RS485-A、黑=隔离地、蓝=RS485-B。',
        'I2C2 总线同时服务电源监测与屏幕触摸，底板上经缓冲器连接。',
        '偏置电阻与总线终端电阻按原理图设置；电源监测的告警短接点不是扩展总线使能。',
        '当前底板只有 CN1、CN2、CN4 三个对外连接器。',
    ])

    # ───────── 5 ─────────
    sec('5 信号板接口')
    sub('5.1 板间接口针表')
    tbl(wd.SIG_IF, [0.14, 0.14, 0.28, 0.22, 0.22], '表 5-1 底板 CN1 与信号板 CN2 逐针对应', fs=8)
    p('线束两端按脚号 1↔1 至 6↔6 直连，不交叉；串口收发方向已在板上固定，'
      '不要按收发名称再次交叉线束。断电检查时，两个串口引脚各串 1 kΩ 电阻，'
      '应用电阻挡核对，不宜用通断蜂鸣器。')

    sub('5.2 关键网络节点')
    tbl(wd.SIG_NETS, [0.22, 0.78], '表 5-2 信号板关键网络')

    # ───────── 6 ─────────
    sec('6 屏幕与相机接口')
    sub('6.1 屏幕触控板')
    tbl(wd.SCREEN_IF, [0.16, 0.34, 0.26, 0.24], '表 6-1 屏幕触控板信号与引脚')

    sub('6.2 屏幕排线逐针映射')
    tbl(wd.SCREEN_FPC, [0.08, 0.22, 0.20, 0.14, 0.36],
        '表 6-2 屏幕排线 18P 逐针映射（底板 FPC1 ↔ 屏幕板 FPC2 ↔ 主控）', fs=8, center=(0, 3))
    note('排线方向', [
        '两端连接器型号相同，均为 18P、0.5 mm、下接触；排线须使用异面（反向触点）型号。',
        '底板焊盘号与屏幕焊盘号一一对应，不存在电气上的“1 对 18”；金属触点须朝各自连接器靠 PCB 一侧的触点。',
        '排线接触不良会导致屏幕无有效数据；固定屏幕与排线后应避免晃动。',
    ])

    sub('6.3 摄像头')
    tbl(wd.CAMERA_IF, [0.16, 0.20, 0.16, 0.20, 0.16],
        '表 6-3 摄像头信号映射（主控 ↔ 核心板排针 ↔ 底板 U27 ↔ 摄像头模块）', fs=8,
        center=(2, 3, 4))

    # ───────── 7 ─────────
    sec('7 接线注意事项')
    bullets(wd.NOTES)

    # ───────── 附录 ─────────
    sec('附录 A 原理图页索引')
    p('本附录随后附上三块自研板的最新原理图与屏幕扩展板参考原理图。'
      '原理图保持原始图幅与矢量线条，可放大查看；页脚页码为本附件连续页码。')
    tbl([
        ['顺序', '图纸', '页数', '版本与说明'],
        ['A.1', '水土信息采集底板原理图', '8',
         '与 2026-11-11 投产 PCB 对应的版本；CAN-RS485 页为 11-08 更新版（该版已取消早期版本的第三个连接器）'],
        ['A.2', 'STM32F407VET6 核心板原理图', '6', 'V2.0，2026-12-19 导出'],
        ['A.3', 'Air780EG 信号板原理图', '1', 'V4.1，2026-12-19 导出'],
        ['A.4', '天空星 2.0 寸屏幕扩展板原理图', '1', '成品模块参考图，2026-01-06 版'],
    ], [0.10, 0.34, 0.10, 0.46], '表 A-1 原理图页索引', center=(0, 2))

    doc.multiBuild(st)
    return path


def main():
    os.makedirs(BUILD, exist_ok=True)
    body = os.path.join(BUILD, '_wiring_body.pdf')
    build_body(body)

    cover = os.path.join(BUILD, '_wiring_cover.pdf')
    build_cover('05', {
        'kicker': '比赛附件 · 硬件接线图',
        'hero': '水土信息<br/>检测系统',
        'summary': '本附件给出三块自研板的最新原理图，以及底板、核心板、屏幕触控板、信号板、'
                   '摄像头、探针与太阳能供电系统之间的连接关系、接口针表与排针网络。',
        'meta': '整理日期 2026-12-19 · 依据工程原理图与实测记录',
        'footer_left': '水土信息检测系统 · 接线图',
        'footer_right': '2026-12-19',
        'year': '2026',
        'word': 'WIRING',
    }, cover)

    d_base = os.path.join(BUILD, '_div_base.pdf')
    build_divider(d_base, 'A.1 水土信息采集底板原理图',
                  '共 8 页 · 与 2026-11-11 投产 PCB 对应',
                  ['图页依次为：核心板接口、电源、信号板接口、CAN-RS485、摄像头、屏幕与按键、'
                   'IIC 与电源检测、SPI 存储与拓展。',
                   'CAN-RS485 页为 2026-11-08 更新版；该版对外连接器为 CN1、CN2、CN4。',
                   '信号板接口页的说明文字把接口位号误写为 CN2，实际器件位号为 CN1。'],
                  TITLE, SUB)

    d_core = os.path.join(BUILD, '_div_core.pdf')
    build_divider(d_core, 'A.2 STM32F407VET6 核心板原理图',
                  '共 6 页 · V2.0 · 2026-12-19 导出',
                  ['图页依次为：MCU 最小系统、供电去耦、SWD 与 USB、TF 卡、板间连接器、指示灯与测试点。',
                   '板间连接器页给出 P1 / P2 两排 2×20 排针的完整网络与功能对照。',
                   'MCU 最小系统页注明：后备电源直接接 3.3 V，整机断电后不保证实时时钟走时。'],
                  TITLE, SUB)

    d_sig = os.path.join(BUILD, '_div_sig.pdf')
    build_divider(d_sig, 'A.3 Air780EG 信号板原理图',
                  '共 1 页 · V4.1 · 2026-12-19 导出',
                  ['单页图纸，含模组、SIM、GNSS、USB、3.8 V 稳压、板间接口与指示灯。',
                   '原理图中的开机按键未贴装；实际由 0 Ω 电阻将开机引脚接地，实现上电自动开机。',
                   'GNSS 陶瓷天线焊在底层，需要天线朝上时须整板翻面。'],
                  TITLE, SUB)

    d_scr = os.path.join(BUILD, '_div_scr.pdf')
    build_divider(d_scr, 'A.4 屏幕扩展板原理图',
                  '共 1 页 · 成品模块参考图',
                  ['天空星 2.0 寸屏幕扩展板，含显示、触摸、光感、三键与 18P 排线座。',
                   '本项目实际使用的引脚分配以底板排线座网表为准，见正文第 6 章。'],
                  TITLE, SUB)

    out = os.path.join(OUT_DIR, TITLE + '.pdf')
    tmp = os.path.join(BUILD, '_final_' + TITLE + '.pdf')
    parts = [
        (cover, None),
        (body, None),
        (d_base, None),
        (SCH_BASE, (1, 3)),
        (SCH_BASE_CAN, None),
        (SCH_BASE, (5, 8)),
        (d_core, None),
        (SCH_CORE, None),
        (d_sig, None),
        (SCH_SIG, None),
        (d_scr, None),
        (SCH_SCR, None),
    ]
    assemble(parts, tmp, TITLE, SUB)

    # 正文页数 = 封面 + 正文；其后为后插入页，统一补打页码
    import pymupdf
    body_pages = pymupdf.open(body).page_count
    stamp_pages(tmp, 1 + body_pages, TITLE)
    _publish(tmp, out)


if __name__ == '__main__':
    main()
