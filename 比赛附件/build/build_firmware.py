# -*- coding: utf-8 -*-
"""《水土信息检测系统固件框架》生成脚本。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from reportlab.platypus import PageBreak, Paragraph, Spacer

import fw_fig as ff
import pdfkit as pk
from assemble import assemble, build_cover

ROOT = r'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
OUT_DIR = os.path.join(ROOT, '比赛附件')
BUILD = os.path.join(OUT_DIR, 'build')

TITLE = '水土信息检测系统固件框架'
SUB = '实板固件 Station A3 r1 · 2026-12-19'


SRC = os.path.join(ROOT, '固件', 'F407_HSI_Validation')


def _block(rel_path, marker, max_lines=120):
    """从源码中按标记截取一个完整片段（以顶格右花括号结束）。"""
    path = os.path.join(SRC, rel_path)
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        src = f.read().splitlines()
    idx = next(i for i, l in enumerate(src) if marker in l)
    out = []
    for l in src[idx:idx + max_lines]:
        out.append(l.replace('	', '    ').rstrip())
        if l == '}' and len(out) > 1:
            break
    return out


SNIPPET_MAIN = _block(os.path.join('StationA3', 'Src', 'main.c'), 'int main(void)')
SNIPPET_POLL = _block(os.path.join('StationA3', 'Src', 'station.c'), 'void Station_Poll(void)')
SNIPPET_QUERY = _block(os.path.join('Station', 'Src', 'station_probe.c'),
                       'static const uint8_t query[]')[:1]
SNIPPET_DECODE = _block(os.path.join('Station', 'Src', 'station_probe.c'),
                        'static uint16_t decode(ProbeReading *out)')
SNIPPET_SAVE = _block(os.path.join('StationA3', 'Src', 'a3_state.c'),
                      'int A3State_Save(const A3State *s)')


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

    def sub3(t):
        st.extend(pk.h3(t, S))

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

    # ───────────── 1 ─────────────
    sec('1 概述与固件身份')
    p('本附件说明实板当前运行固件的工程结构、调度方式、硬件资源、数据流与协议，'
      '内容全部来自工程源码与构建产物，未包含任何实验性分支。')

    sub('1.1 实板固件身份核验')
    tbl([
        ['项目', '结论', '证据'],
        ['实板固件', 'Station A3 r1，镜像 Release/F407_Station_A3.hex',
         'SHA-256 D9386FA0BA69…93E5D6（本次复算一致）'],
        ['哈希清单', '274 项，逐项复算 274 个文件均存在；其中 7 项与当前工作区已不一致（见 10.1）',
         'Release/F407_Station_A3_SHA256SUMS.txt'],
        ['工程引用', '47 项（46 个 .c + 1 个 .s）',
         'MDK-ARM/F407_Station_A3.uvprojx；Release 构建日志 46 条 Compiling'],
        ['冻结结论', '2026-12-16 记录“实板继续使用 r1，不需要换固件”',
         'StationA3/README.md:3；验证日志'],
        ['烧录器', 'ST-Link（SW-DP，10 MHz）', 'uvprojx / uvoptx 调试与下载配置'],
        ['界面语言', 'r1 为英文界面；中文界面变体未烧录', 'Release/F407_Station_A3_UI_CN.hex'],
    ], [0.16, 0.50, 0.34], '表 1-1 实板固件身份核验')

    sub('1.2 三个 HEX 的关系')
    tbl([
        ['文件', '生成时间', '应用区大小', '用途'],
        ['Release/F407_Station_A3.hex', '2026-12-15 14:55', '16 B + 91,248 B', '实板 r1（英文界面）'],
        ['Release/F407_Station_A3_UI_CN.hex', '2026-12-17 21:58', '16 B + 109,300 B', '中文界面变体，命令行构建，未烧录'],
        ['MDK-ARM/Objects/F407_Station_A3.hex', '2026-12-18 19:02', '16 B + 109,332 B',
         'µVision 对当前（已漂移）源码的重建，同为中文界面，不在 274 项清单内'],
    ], [0.34, 0.17, 0.17, 0.32], '表 1-2 三个 HEX 的关系；三者入口段均在 0x08000000，应用入口均为 0x08020189')

    note('保密边界', [
        '本附件不公开固件镜像（HEX/AXF）、MQTT 账号口令、站点密钥与私密配置；'
        '设备标识、主题与接入参数一律以占位形式给出。',
        '工程内 README 明确要求禁止公开 HEX、AXF、私密配置、账号与密钥。',
    ], tone='warn')

    # ───────────── 2 ─────────────
    sec('2 构建与发布')
    sub('2.1 Keil 目标与编译选项')
    tbl([
        ['项目', '取值'],
        ['目标名 / 器件', 'F407_Station_A3 / STM32F407VETx（Cortex-M4，512 KiB Flash，128 KiB SRAM + 64 KiB CCM）'],
        ['工具链', 'ARM-ADS，ARMCC5 V5.06 update 5（build 528）'],
        ['C 标准与告警', 'C99，告警级别 2，不使用 MicroLIB'],
        ['宏定义', 'USE_HAL_DRIVER, STM32F407xx, USER_VECT_TAB_ADDRESS, VECT_TAB_OFFSET=0x00020000U'],
        ['分散加载', 'MDK-ARM/Station.sct'],
        ['GUI 优化等级', 'Optim=2（Level 2），每函数独立段'],
        ['实际发布构建', 'build.ps1 命令行：armcc -O1 --split_sections，armlink --strict --scatter，fromelf 生成 HEX'],
        ['生成 HEX', 'CreateHexFile=1'],
    ], [0.22, 0.78], '表 2-1 构建配置')

    note('构建方式差异（须如实说明）', [
        'r1 发布 HEX 由 ARMCC5 命令行以 -O1 构建，与 µVision 界面里的 Optim=2 不一致。',
        '工程记载：µVision 命令行独立重建被系统拦截，A3 未完成双构建逐地址一致性核对。',
    ], tone='warn')

    sub('2.2 源文件清单（47 项）')
    tbl([
        ['归属', '文件'],
        ['StationA3/Src（15）', 'main.c station.c station_log.c a2_air.c a2_upload.c a3_app.c a3_link.c a3_codec.c '
                              'a3_camera.c a3_gps.c a3_gps_air.c a3_power.c a3_state.c a3_ui.c a3_ui_jpeg.c'],
        ['StationA2/Src（2）', 'a2_store.c a2_wire.c'],
        ['Station/Src（2）', 'station_probe.c station_time.c'],
        ['专项工程复用（6）', 'F407_Screen_Validation/Core/Src/screen_lcd.c；F407_TF_Validation/Core/Src/'
                             'tf_disk.c、tf_logic.c、tf_runtime.c、system_stm32f4xx.c；'
                             'F407_Camera_J2_Validation/Src/jpeg_find.c'],
        ['本工程 Core（1）', 'Core/Src/i2c.c'],
        ['电源专项（1）', 'F407_Power_Validation/Src/meter.c'],
        ['Vendor（1）', 'Vendor/monocypher.c'],
        ['汇编（1）', 'MDK-ARM/startup_stm32f407xx.s'],
        ['FatFs（1）', 'F407_TF_Validation/Middlewares/FatFs/ff.c'],
        ['HAL（16）', 'hal hal_cortex hal_rcc hal_rcc_ex hal_flash hal_flash_ex hal_flash_ramfunc '
                     'hal_pwr hal_pwr_ex hal_gpio hal_dma hal_dma_ex hal_uart hal_sd ll_sdmmc hal_spi hal_i2c'],
    ], [0.22, 0.78], '表 2-2 源文件清单；Src/a3_transfer.c 不在 r1 工程内，属实验代码')

    sub('2.3 调试与下载配置')
    tbl([
        ['项目', '取值'],
        ['目标驱动', 'UseTargetDll=1，DriverSelection=4107'],
        ['调试 DLL', 'STLink\\ST-LINKIII-KEIL_SWO.dll（uvprojx 与 uvoptx 选中项一致）'],
        ['协议', 'ARM CoreSight SW-DP，10 MHz'],
        ['Flash 算法', 'STM32F4xx_512.FLM，起始 0x08000000，擦除+写入+校验'],
        ['构建日志', 'Target DLL: STLink\\ST-LINKIII-KEIL_SWO.dll V3.2.0.0'],
    ], [0.22, 0.78], '表 2-3 调试与下载配置（烧录器保持 ST-Link）')

    note('发布门禁现状', [
        'uvoptx 在 r1 冻结后被 µVision 重写，新增了一条未被选中的 UL2CM3 设置项，'
        '导致发布门禁脚本 Tests/check_release.py 的“调试驱动唯一”断言当前不再通过。',
        '实际选中的调试/下载驱动仍是 ST-Link（pMon、Flash2、DriverSelection 均未变），'
        '满足“烧录器保持 ST-Link”的要求，但门禁需恢复。',
    ], tone='warn')

    sub('2.4 存储布局与资源占用')
    tbl([
        ['区域', '基址', '大小', '说明'],
        ['实验入口', '0x08000000', '16 B', '仅复制前 4 个向量（SP/Reset/NMI/HardFault）'],
        ['保留区', '0x08010000–0x0801FFFF', '64 KiB', '无镜像；分散加载注明 A3 不运行 OTA'],
        ['应用区', '0x08020000', '91,248 B', '末地址 0x0803646F；向量表偏移 0x00020000'],
        ['CCM（CPU 数据）', '0x10000000', '37,184 / 65,536 B', 'DMA 不可用，相机帧缓冲不放这里'],
        ['SRAM 相机区', '0x20000000', '110,592 B', '净帧缓冲 110,528 B + 前后各 8 个护栏字'],
        ['栈', '0x2001C000', '16,384 B', 'MSP 初值 0x20020000'],
        ['堆', 'CCM', '512 B', '—'],
    ], [0.20, 0.24, 0.18, 0.38], '表 2-4 存储布局')

    tbl([
        ['统计项', '数值'],
        ['Code', '85,560 B'],
        ['RO Data', '5,676 B'],
        ['RW Data', '664 B'],
        ['ZI Data', '163,496 B'],
        ['Total RO（Code+RO）', '91,236 B（89.10 kB）'],
        ['Total RW（RW+ZI）', '164,160 B（160.31 kB）'],
        ['Total ROM', '91,264 B（89.13 kB）'],
        ['静态栈深度', '2,180 B + 未知路径（非实测峰值）'],
    ], [0.5, 0.5], '表 2-5 资源占用（来自 Release/F407_Station_A3.map 与静态调用图）')

    tbl([
        ['对象', 'Code', 'RO', 'RW', 'ZI'],
        ['a3_gps_air.o（Air780 MQTT + GNSS 调度）', '11,182', '2,264', '392', '7,600'],
        ['a3_ui.o', '10,482', '301', '0', '884'],
        ['ff.o（FatFs）', '6,172', '0', '8', '64'],
        ['a3_camera.o', '5,280', '1,082', '0', '111,232'],
        ['a3_gps.o', '4,020', '275', '48', '3,884'],
        ['a2_store.o', '3,858', '10', '4', '6,324'],
        ['station.o', '3,206', '163', '0', '1,996'],
        ['a2_upload.o', '2,812', '111', '0', '1,672'],
        ['station_log.o', '2,658', '0', '28', '1,140'],
        ['a3_ui_jpeg.o', '1,920', '0', '0', '1,900'],
        ['station_time.o', '1,908', '12', '28', '0'],
        ['screen_lcd.o', '1,632', '238', '8', '568'],
        ['a3_state.o', '1,466', '0', '12', '1,612'],
        ['a3_app.o', '1,258', '0', '28', '108'],
        ['a2_wire.o', '1,152', '275', '0', '0'],
        ['station_probe.o', '1,048', '107', '24', '13'],
        ['main.o', '984', '0', '16', '3,016'],
        ['tf_disk.o', '956', '0', '16', '4,228'],
        ['i2c.o', '788', '0', '24', '84'],
        ['a2_air.o', '748', '0', '12', '72'],
        ['a3_power.o', '680', '0', '0', '52'],
        ['a3_link.o', '232', '0', '0', '52'],
    ], [0.46, 0.14, 0.13, 0.13, 0.14], '表 2-6 各模块镜像占用（字节）', fs=8,
        center=(1, 2, 3, 4))

    note('编译但未进入镜像的模块', [
        'a3_codec.o、monocypher.o、meter.o 及 6 个 HAL 单元被链接器按未引用段剔除；'
        'r1 镜像不含任何密码学代码。',
    ])

    sub('2.5 发布物清单')
    tbl([
        ['文件', '说明'],
        ['F407_Station_A3.hex', 'r1 镜像（实板）'],
        ['F407_Station_A3.axf', '带调试信息'],
        ['F407_Station_A3.map', '内存映射与组件尺寸'],
        ['F407_Station_A3_stack.htm', '静态调用图'],
        ['F407_Station_A3_build.log', '命令行构建日志，0 Error 0 Warning'],
        ['F407_Station_A3_SHA256SUMS.txt', '274 项哈希清单'],
        ['F407_Station_A3_UI_CN.hex', '中文界面变体（未烧录）'],
        ['*.log（tests/audit/integrated/camera/gps/power/bridge）', '主机夹具回归输出'],
        ['Obj/', '47 个 .o'],
    ], [0.42, 0.58], '表 2-7 发布物清单')

    # ───────────── 3 ─────────────
    sec('3 分层架构')
    fig(ff.layer_diagram(), '图 3-1 固件分层结构（界面 / 业务逻辑 / 设备抽象·存储·通信·采集 / 硬件驱动）')
    p('固件为无 RTOS 的轮询式协作调度：主循环由 station.c 独占，各功能以“客户端”形式在主循环中'
      '按节拍轮转；中断只承担字节收发与时基，不做业务处理。')

    # ───────────── 4 ─────────────
    sec('4 源码模块说明')
    sub('4.1 板级与主循环')
    tbl([
        ['模块', '职责', '关键函数'],
        ['main.c', '板级初始化、时钟、RAM 事件环、调试器注入命令、TF 挂载、I2C2 总线维护；唯一 main()',
         'clock_init panel_init Board_Now Board_Print Board_Boot Board_Mount Board_ServiceBus main'],
        ['station.c', '唯一主循环所有者：探针采样、RAM 队列、TF 落盘、Air 服务、界面/电源/相机/控制台轮转',
         'Station_Init Station_Poll complete commit mount_once offline service_air A3Station_CanSeal'],
        ['station_log.c', 'TF 历史分步查阅与绑定检查；复用 A2 的记录编码/追加/CRC 实现',
         'A3History_CheckBinding A3History_Start A3History_Step A3History_Cancel A3History_Parse'],
        ['a3_app.c', '持久配置与本地任务队列（拍照/定位）的唯一主循环所有者；定时拍照',
         'A3_Apply A3_Upload A3_Shoot A3_Locate A3_Init A3_Mount A3_Poll daily photo_done'],
        ['a3_link.c', '本地状态版本与 GNSS 发送仲裁；拒绝一切未约定的远控',
         'A3Link_Init A3Link_Next A3Link_Sent A3Link_Input A3Link_Complete A3_Sync'],
    ], [0.16, 0.46, 0.38], '表 4-1 板级与主循环模块')

    sub('4.2 采集、存储与通信')
    tbl([
        ['模块', '职责', '关键函数'],
        ['station_probe.c', 'CN4 RS485 Modbus 探针状态机（直接寄存器操作）',
         'StationProbe_Init StationProbe_Start StationProbe_Poll USART2_IRQHandler'],
        ['station_time.c', 'LSE RTC + 软件时钟三态（RTC / SOFT / UNSET）；RTC 仅用于打时间戳',
         'StationTime_Init StationTime_Poll StationTime_Capture StationTime_SetLocal'],
        ['a2_store.c', 'W2LOG/W2ACK 批队列：双写快照、前驱链、位图并集',
         'A2Store_Seal A2Store_Ack A2Store_Mount'],
        ['a2_wire.c', 'S1 报文编解码与回执解析', '样本/能力/结束帧编码与位图校验'],
        ['a2_upload.c', 'S1 短批上传状态机（CAP→PICK→ASK→SEND），与 GNSS 共享回执队列但独立重试时钟',
         'A2Upload_Init A2Upload_Mount A2Upload_Poll network seal accept defer uncertain'],
        ['a2_air.c', 'UART4 独占的 Air780EG 传输适配；会话变化即清空队列',
         'init_uart UART4_IRQHandler A2Air_Init A2Air_Poll A2Air_Send A2Air_Result A2Air_Read'],
        ['a3_gps.c', 'G2.1 定位任务队列与发送/回执匹配；复用 gnss_g2.c 解码与校验',
         'A3GPS_Request A3GPS_Tick A3GPS_Next A3GPS_Sent A3GPS_Ack prepare'],
        ['a3_gps_air.c', '以 #include 方式并入 air780_mqtt.c，并在网络空闲时插入 GNSS 电源与 URC 步骤',
         'Air780_Mqtt_Poll（含 G2_POWER_ON / G2_ENABLE_URC）'],
        ['a3_state.c', '0:/W3STATE 追加式配置/任务状态日志（每挂载一个新段文件）',
         'A3State_Default A3State_Valid A3State_Load A3State_Save'],
    ], [0.16, 0.46, 0.38], '表 4-2 采集、存储与通信模块')

    sub('4.3 设备与界面')
    tbl([
        ['模块', '职责', '关键函数'],
        ['a3_camera.c', 'OV5640 采集状态机（DCMI+DMA2、SCCB 走 I2C1）、JPEG 校验、TF 落盘与索引发布、掉电恢复',
         'A3Cam_Init A3Cam_Start A3Cam_Poll configure_step stream_on reserve write_step verify_step find_or_start'],
        ['a3_power.c', '底板 INA226 轮询（每次最多一次 I2C 事务）；电池电量恒为未知',
         'A3Power_Poll A3Power_MV A3Power_MA A3_Power A3_Battery'],
        ['a3_ui.c', 'ST7789 显示与三键/触摸的唯一所有者；每轮最多重绘一行',
         'A3Ui_Init A3Ui_Line A3Ui_Poll render open_page key_event controls'],
        ['a3_ui_jpeg.c', '从 TF 流式解码基线 JPEG 生成 160×120 缩略图（无堆、无 RGB 帧缓冲）',
         'A3Thumb_Start A3Thumb_Step'],
        ['a3_codec.c', 'A3 认证帧编解码（未链接进 r1 镜像）', 'A3_Encode A3_Decode A3_Pack A3_Unpack'],
    ], [0.16, 0.46, 0.38], '表 4-3 设备与界面模块')

    # ───────────── 5 ─────────────
    sec('5 主循环与调度')
    sub('5.1 初始化顺序')
    p('main() 依次执行：HAL_Init → clock_init（HSI→PLL，SYSCLK 144 MHz，APB1 36 MHz，APB2 72 MHz，Flash 5 WS）'
      '→ panel_init（背光脚置高、相机复位保持 200 ms 后释放、LCD 初始化、I2C2 初始化、界面初始化）'
      '→ 打印启动标识 → Station_Init（首次采样定在开机后 3 s；依次初始化时钟、探针、启动号、'
      '配置/链路/电源/相机、上传与 Air、TF 挂载与历史恢复）→ for(;;) Station_Poll()。')

    sub('5.2 主循环结构')
    fig(ff.mainloop_diagram(), '图 5-1 Station_Poll() 主循环结构（轮询式协作调度，无 RTOS）')
    bullets([
        '探针接收保护期内只泵 Air，不做慢操作；采样完成立即入队、先落盘再显示。',
        '采样到点时若已迟到，按整周期顺延，不追采，迟到量计入漏采统计。',
        '距下次采样 ≤150 ms 或保护窗口内不启动新的慢客户端。',
        '落盘一次一条；未挂载时每 15 s 重试挂载。',
        '其余时间按 turn % 5 轮转五个客户端，每轮只执行一个。',
    ])

    sub('5.3 周期性任务')
    tbl([
        ['任务', '周期 / 触发', '说明'],
        ['首次采样', '开机 +3 s', '启动后 3 秒即采第一条'],
        ['采集', '默认 30 s（可配 10–3600 s）', '探针 Modbus 查询'],
        ['封批', '默认 20 min（可配 1–120 min）', '自开机起算，非整点'],
        ['定时拍照', '每天北京时间 08:00、16:00 各 4 张', '未校时不执行'],
        ['拍照张间间隔', '固件无固定间隔', '状态机自然耗时；实板观察到约 7 s/张'],
        ['发布节拍', '≥700 ms/条（≤86 条/分钟）', 'S1 上行'],
        ['回执等待', '10 s', '最多 3 次查询后换批'],
        ['无能力退避', '15 s 起翻倍至 240 s', '保持本地数据'],
        ['GNSS 任务重试', '10 s', '采集窗口：搜索 ≤10 min，命中后 12 时隙 × 10 s'],
        ['相机失败重试', '30 s', '每槽最多 3 次，任务级退避'],
        ['INA226', '1 s（失败 10 s）', '底板输入电压/电流'],
        ['I2C2 总线维护', '10 s', '总线忙或电平异常即恢复'],
        ['TF 重挂载', '15 s', '挂载失败重试'],
        ['界面重绘', '500 ms 或有更新', '每轮最多一行'],
        ['自动息屏', '默认 120 s（可配 15–3600 s）', '无操作回主页并关闭背光'],
    ], [0.24, 0.30, 0.46], '表 5-1 周期性任务与节拍')

    # ───────────── 6 ─────────────
    sec('6 中断与外设状态机')
    sub('6.1 中断服务函数')
    tbl([
        ['向量', '函数', '处理内容'],
        ['SysTick', 'SysTick_Handler', '仅 HAL_IncTick()，是全工程唯一 SysTick 入口'],
        ['USART2', 'USART2_IRQHandler', 'RS485 探针发送/接收状态机，直接寄存器操作，不使用 HAL UART'],
        ['UART4', 'UART4_IRQHandler', 'HAL_UART_IRQHandler，转发至 Air 驱动；回调只入队与计数，不打日志'],
    ], [0.16, 0.28, 0.56], '表 6-1 中断服务函数；工程内没有 stm32f4xx_it.c，镜像中不存在 USART1 中断')

    sub('6.2 Air780EG AT 状态机')
    p('上电后依次执行：同步 → 关闭回显 → 设置错误码 → 读取型号与版本 → 探测发布能力 → 打开射频 → '
      '检查 SIM → 信号质量 → 注册状态 → 附着状态 → 关闭旧会话 → 配置 MQTT → 建立 TCP → 连接会话 → '
      '订阅下行 → 在线发布 → 健康检查（信号与会话状态）→ 失败时退避或复位模组。'
      'GNSS 相关步骤（订阅回执、打开/关闭 GNSS 电源、开启/关闭 URC）在网络在线且空闲时插入。')
    tbl([
        ['参数', '取值'],
        ['串口', 'UART4，PA0=TX / PA1=RX，115200 8N1，无硬件流控'],
        ['启动延时 / 命令间隔', '5 s / 100 ms'],
        ['查询超时', '3 s（射频 15 s，MQTT 命令 5 s）'],
        ['连接等待', 'CONNECT 40 s，CONNACK/SUBACK 15 s，PUBACK 5 s'],
        ['注册等待', '120 s'],
        ['健康检查', '30 s'],
        ['退避', '10 / 20 / 40 s，连续 2 次会话失败即复位模组'],
        ['保活', 'MQTT 60 s'],
        ['缓冲', '接收队列 2048 B，行缓冲 400 B'],
    ], [0.32, 0.68], '表 6-2 Air780EG AT 状态机参数')

    note('TLS 未启用', [
        'r1 使用明文 1883 端口；证书写入、TLS 参数配置与安全连接相关步骤均位于实验宏内，r1 未编译。',
    ], tone='warn')

    # ───────────── 7 ─────────────
    sec('7 硬件资源与引脚映射')
    tbl([
        ['外设', '引脚', '用途', '所在板'],
        ['UART4', 'PA0=TX、PA1=RX', 'Air780EG 独占', '核心板 → 底板 CN1 → 信号板 CN2'],
        ['USART2', 'PA2=TX、PA3=RX', 'CN4 RS485 探针（4800 8N1）', '底板 CN4'],
        ['RS485 方向', 'PD4（低=接收，高=发送）', '收发器方向控制', '底板'],
        ['USART1', '未使用', 'PB6/PB7 让给相机；日志函数为空实现', '—'],
        ['I2C1', 'PB8=SCL、PB9=SDA', '相机 SCCB', '核心板 → 底板 U27'],
        ['I2C2', 'PB10=SCL、PB11=SDA', 'INA226 + FT6336 触摸', '底板 / 屏幕板'],
        ['SPI1', 'PA5=SCK、PB5=MOSI', 'ST7789V2 240×320', '屏幕扩展板'],
        ['LCD 控制', 'PE14=CS、PD14=DC、PE2=RESET、PD12=背光', '显示与复位', '屏幕扩展板'],
        ['SDIO', 'PC8/9/10/11=D0–D3、PC12=CK、PD2=CMD', 'TF 卡（1 位总线）', '核心板卡槽'],
        ['DCMI', 'PA4=HSYNC、PA6=PIXCLK、PB7=VSYNC、PC6/PC7=D0/D1、PE0/PE1=D2/D3、'
                 'PE4=D4、PB6=D5、PE5=D6、PE6=D7', 'OV5640 DVP 并口', '底板 U27'],
        ['相机时钟', 'PA8 = MCO1（HSI 16 MHz）', 'XCLK', '核心板 → U27'],
        ['相机复位', 'PE7（低有效）', 'RESET', '底板 U27'],
        ['DMA2', 'Stream1（32 位字宽）', 'DCMI → 帧缓冲', '核心板'],
        ['TIM4', 'PD12=CH1（1 kHz PWM）', '屏幕背光亮度', '屏幕扩展板'],
        ['RTC', 'LSE 32.768 kHz + 备份寄存器', '采样时间戳', '核心板'],
        ['RNG', '片内硬件随机数', '启动号盐', '核心板'],
        ['按键', 'K1=PE10、K2=PE11、K3=PD11', '三键导航', '屏幕扩展板'],
        ['未使用', 'ADC / CAN / TIM3 / USART3 / SPI Flash / AP3216C', 'r1 镜像中无对应符号', '—'],
    ], [0.14, 0.36, 0.26, 0.24], '表 7-1 外设与引脚映射', fs=8)

    tbl([
        ['板卡', '承载内容'],
        ['STM32F407VET6 核心板 V2.0', 'MCU、TF 卡槽（SDIO）、ST-Link/SWD 调试口、叠装屏幕板、'
                                    'UART4 / I2C1 / DCMI / RTC / RNG'],
        ['屏幕扩展板（叠装在核心板上）', 'ST7789V2 240×320、FT6336 触摸（I2C2）、三键、背光 PWM、复位'],
        ['水土信息采集底板', '12 V 输入 P1、CN4 探针口（USART2 + PD4，隔离 12 V）、CN1（接信号板）、'
                            'U27 相机接口、INA226 电源监测'],
        ['Air780EG 信号板 V4.1', 'Air780EG 模组（UART4）、SIM、GNSS 陶瓷天线（焊在底层）、LTE 天线座'],
    ], [0.30, 0.70], '表 7-2 板卡归属')

    # ───────────── 8 ─────────────
    sec('8 数据流、存储与协议')
    sub('8.1 全链路')
    fig(ff.dataflow_diagram(), '图 8-1 采集—落盘—封批—上传—回执全链路（先落盘再显示，未落盘不报成功）')

    sub('8.2 TF 目录与文件')
    tbl([
        ['目录', '文件名', '内容'],
        ['0:/W2LOG', 'SL%06u.BIN', '土壤记录段，每文件最多 2880 条，512 B/条'],
        ['0:/W2ACK', 'AQ%06u.BIN', '批队列日志，每文件 1024 个事件'],
        ['0:/W3STATE', 'SC%06u.BIN', '配置/任务状态段，每段 1024 页'],
        ['0:/W3PHOTO', '%08lX.JPG / .IDX / .I00–.I98 / .<槽><次数>', '1280×960 JPEG、元数据与撕裂修复位'],
    ], [0.16, 0.34, 0.50], '表 8-1 TF 四个目录')

    sub('8.3 记录与状态格式')
    tbl([
        ['格式', '用途', '要点'],
        ['WSL1', '土壤记录（512 B）', '标识、段号、槽号、启动号、序号、UTC、运行时间、'
                                    '温度/含水率/EC/pH（各 ×10）、错误码，末尾 CRC32'],
        ['W2Q1', '批队列快照（512 B，每事件双写）', '站点 ID、自身与前驱地址、队列索引、批号、'
                                                  '64 位确认位图、槽引用，末尾 CRC32'],
        ['A3S1', '状态页（512 B）', '标识、设备 ID、配置与任务状态，末尾 CRC32'],
        ['W3P1', '照片元数据（32 B）', '组号、槽号、UTC、字节数、CRC、编号，末尾 CRC32'],
    ], [0.12, 0.30, 0.58], '表 8-2 记录与状态格式；A3S1 特指状态页版本标记，土壤记录用 WSL1、批队列用 W2Q1、照片索引用 W3P1')

    sub('8.4 S1 上传报文')
    tbl([
        ['阶段', '上行', '期望下行'],
        ['能力请求', 'type=soil_cap', 'S1_CAP:<设备>:<每批上限>:<帧长上限>'],
        ['批结束/查询', 'type=soil_end，含批号与总条数', 'S1:<批号>:<总数>:<已存>:<有效>:<位图>'],
        ['样本', '含设备、启动号、序号、批号、槽号、采样时间、运行时间与四项读数', '—'],
        ['样本（故障）', 'valid=false，error=probe_<错误码>', '—'],
        ['样本（超范围）', 'valid=false，error=range', '—'],
    ], [0.16, 0.48, 0.36], '表 8-3 S1 报文；每批 ≤40 条、整帧 ≤320 B、批号 16 位十六进制，'
                           '位图必须满足“置位数=已存数”且无多余高位')

    p('质量门槛：有效条数达到总数的 95%（向上取整）视为达标。全存且达标→完成；全存但有效不足→标记探针质量低；'
      '未全存但达标→进入补发；否则判为缺批。达标后仍会补发未确认的槽位。')

    sub('8.5 G2.1 定位帧')
    tbl([
        ['类型', '内容'],
        ['时隙样本', 'location_sample，含事件号、时隙序号、已用秒数、状态、UTC、经纬度、HDOP、使用卫星数'],
        ['最终结果', 'location，含状态与代表点；失败时给出原因（样本不足/超时/模组错误）'],
        ['回执', '逐槽 sample_saved:<设备>:<事件号>:<序号>；最终 saved:<设备>:<事件号>'],
    ], [0.20, 0.80], '表 8-4 G2.1 定位帧；12 个时隙 × 10 s，至少 6 个有效才计算，'
                     '代表点取距中位数最近的真实观测，中位数本身不外发')

    sub('8.6 云端交互')
    tbl([
        ['项目', '取值'],
        ['接入方式', '明文 MQTT 1883，无 TLS（r1 未编译安全连接）'],
        ['主题', '上行 ws/test/<设备ID>/up；下行 ws/test/<设备ID>/down；回执 ws/test/<设备ID>/ack'],
        ['QoS / 保活', '发布 QoS 1、retain 0；保活 60 s'],
        ['下行处理', '一律计数后丢弃，不执行任何控制（r1 不接收未约定的远控）'],
        ['敏感项', '设备 ID、账号口令与站点密钥属机密，附件不公开'],
    ], [0.22, 0.78], '表 8-5 云端交互（仅列出固件可核实部分）')

    sub('8.7 错误码与重传策略')
    tbl([
        ['场景', '策略'],
        ['探针错误（9 类）', '超时、CRC、长度、帧头、串口、帧间隔、发送超时、异常，上云时编码为 probe_<编号>'],
        ['无能力回执', '保持本地数据，能力阶段 15 s 起指数退避至 240 s'],
        ['已发未回执', '10 s 超时 → 最多 3 次查询 → 换批'],
        ['部分确认', '位图取并集；未全存但达标则整轮重发（最多 2 轮），否则换批'],
        ['补发缺口', '只重发未确认槽位'],
        ['队列满', '界面提示队列已满，停止新开封批'],
        ['GNSS 帧未确认', '10 s 重发同一帧，保留原时隙号与已用秒数'],
        ['相机失败', '每槽最多 3 次，任务级 30 s 退避，不追加新请求'],
        ['探针迟到', '不追采，计入漏采并顺延整周期'],
    ], [0.24, 0.76], '表 8-6 错误与重传策略')

    sub('8.8 掉电、复位与重复执行防护')
    tbl([
        ['机制', '实现'],
        ['追加式日志', '每条记录独占 512 B 扇区，不改写既有数据'],
        ['双写快照', '批队列每事件写两份相同扇区，任一损坏可恢复；两份冲突即停止重放'],
        ['前驱链', '检测丢失的中间动作，不静默重组已发送的批'],
        ['写后读回', '记录、队列、状态与照片均先同步再重开逐字节/CRC 比对'],
        ['重复追加防护', '同启动号同序号内容不同判为冲突；内容相同视为已落盘（幂等）'],
        ['启动号', '由硬件随机数生成；若与上一条记录相同则加一，用于区分复位与掉电'],
        ['自动封尾', '每次挂载自动封存上一轮未封尾巴'],
        ['照片不重复拍', '意图文件存在且图像长度吻合时只校验复用，不再快门'],
        ['索引撕裂修复', '备用索引位；先写意图、再写图像、最后发布正式索引'],
        ['定位任务去重', '最近 16 个任务号去重，重复请求不动作'],
        ['会话隔离', '会话号变化即清空下行、回执与发布结果队列'],
        ['迟到回执', '位图取并集，旧的部分回执不能撤销已确认槽位'],
        ['未落盘不报成功', '排队或失败的写入不报告为已持久'],
        ['RAM 队列', '最多 64 条（30 s 周期约 32 分钟），掉电丢失'],
        ['配置持久', '配置存于 TF 状态目录，不是片内掉电保持'],
    ], [0.24, 0.76], '表 8-7 掉电、复位与重复执行防护')

    # ───────────── 9 ─────────────
    sec('9 界面与交互')
    sub('9.1 页面清单（17 页）')
    tbl([
        ['#', '页面', '功能'],
        ['1', '主页', '时间与时钟源、采集周期、RS485 状态、序号、四项读数、TF、RAM 与丢弃、上一条与漏采、网络两行'],
        ['2', '菜单', 'TF 历史 / 相机 / 定位 / 电源与同步 / 设置'],
        ['3', 'TF 历史', '分步历史：按步长跳转、更旧、更新的刷新'],
        ['4', '查找历史', '按记录、按日期时间、最新'],
        ['5', '按记录查找', '逆序偏移输入（0 为最新），步长 1/10/100/1000/2880/10000/100000/1000000'],
        ['6', '时间上限', '按北京时间上限查询，不改 RTC'],
        ['7', '相机', '拍一张、拍四张、TF 照片、定时时刻'],
        ['8', 'TF 照片', '组号、张号、字节数、缩略图与 CRC 校验'],
        ['9', 'GNSS', '状态、本次启动最近一次定位、立即定位、关闭失败提示'],
        ['10', '电源与同步', '电池（恒为未知）、底板输入、整机健康、立即上传'],
        ['11', '整机健康', '见 9.3'],
        ['12', '设置', '采集周期、上传周期、定时时刻、显示、设置时钟'],
        ['13', '显示', '亮度、息屏时间；提示首击只唤醒'],
        ['14', '定时时刻', '4 个时段槽的编辑、新增、移除'],
        ['15', '单个定时', '时/分编辑、启用或移除'],
        ['16', '数值编辑', '改步长、减、加、保存'],
        ['17', '设置时钟', '年月日时分秒逐字段编辑，北京时间 UTC+8'],
    ], [0.06, 0.24, 0.70], '表 9-1 界面页面清单', fs=8, center=(0,))

    sub('9.2 按键、触摸与显示')
    tbl([
        ['项目', '实现'],
        ['K1', '返回；主页短按为手动息屏'],
        ['K2', '下一项（按可用位循环）'],
        ['K3', '短按确认；长按 800 ms 返回，长按不触发确认'],
        ['触摸', '标题栏返回；正文区按行选择条目；相册区留给缩略图'],
        ['主页快捷', '点时间区进设置、点数据区进历史、点网络区进电源与同步'],
        ['消抖', '30 ms'],
        ['首击只唤醒', '息屏或阻塞态下任何输入仅唤醒，不执行动作'],
        ['亮度', 'TIM4 PWM，5–100%，默认 80%'],
        ['自动息屏', '无操作默认 120 s 后回主页并关闭背光'],
        ['重绘', '500 ms 或有更新，每轮最多一行'],
        ['触摸轮询', '28 ms（失败 1 s）'],
        ['屏显行', '12 行 × 26 px'],
    ], [0.22, 0.78], '表 9-2 按键、触摸与显示')

    sub('9.3 整机健康页')
    p('显示本次启动的峰值统计：启动号、采样最大迟到、漏采、RAM 丢弃、保存耗时、挂载耗时、'
      '单次界面处理耗时、两次 Air 服务最大间隔（不是网络延迟）、接收溢出、串口错误。'
      '全部为本次启动的峰值，不是保证值。')

    # ───────────── 10 ─────────────
    sec('10 版本演进')
    tbl([
        ['版本', '特征'],
        ['A1', '仅 CN4 探针 + TF 记录 + 串口控制台'],
        ['A2', '分段记录 + 批队列 + 分批上云；使用串口控制台'],
        ['A3 r1（实板）', '屏幕、三键、触摸、相机、定位、电源监测、配置持久化；'
                         'Air 独占 UART4，PB6/PB7 让给相机；无串口控制台'],
        ['实验分支', '远控、照片分块上传、锚点记录；未冻结、无 HEX'],
    ], [0.20, 0.80], '表 11-1 版本演进')

    # ───────────── 11 ─────────────
    sec('11 核心代码解析')
    p('本节摘录实板固件中最能体现设计意图的四段源码，并逐段说明其作用。'
      '代码为原文摘录，缩进与注释保持原样。')

    sub('11.1 程序入口与主循环')
    st.extend(pk.code_block(SNIPPET_MAIN, S, '代码 11-1 main()：初始化顺序与唯一主循环（Src/main.c）'))
    bullets([
        '初始化顺序固定：HAL 库 → 时钟 → 显示与触摸 → 启动标识 → 站点初始化，随后进入唯一主循环。',
        '时钟初始化失败直接进入死循环，不做降级运行，避免在错误主频下采集与存储。',
        '主循环只有一个调用点，全部业务在 Station_Poll 内按节拍轮转；中断只承担字节收发与时基。',
        '启动标识写入 RAM 事件环，不占用串口（当前固件不使用串口控制台）。',
    ])

    sub('11.2 主循环调度')
    st.extend(pk.code_block(SNIPPET_POLL, S, '代码 11-2 Station_Poll()：轮询式协作调度（Src/station.c）'))
    bullets([
        '探针接收保护期内只泵 Air，不做慢操作（存储、显示、时钟配置），避免破坏收发时序。',
        '采样到点判断采用回绕安全的比较；迟到不追采，只按整周期顺延并计入漏采。',
        '距下次采样不足 150 ms 或不足 2 s 时不启动新的慢客户端，为下一次采样留出余量。',
        '五个客户端按 turn % 5 轮转，每轮只执行一个，保证 SPI、I2C 与文件系统不会被并发访问。',
        '未挂载时重试挂载、RAM 有积压时一次落一条、时钟变化时刷屏，三者互斥。',
    ])

    sub('11.3 探针应答解析')
    st.extend(pk.code_block(SNIPPET_QUERY, S, '代码 11-3 固定查询帧（Station/Src/station_probe.c）'))
    st.extend(pk.code_block(SNIPPET_DECODE, S, '代码 11-4 decode()：长度、CRC 与帧头校验后取值'))
    bullets([
        '查询帧固定为地址 1、功能码 3、起始寄存器 0、数量 4，末尾带 CRC。',
        '先判长度与 CRC，再判帧头与功能码，任一不符立即返回对应错误码，不做容错解析。',
        '5 字节应答按异常帧处理（功能码最高位置位），与正常 13 字节应答区分。',
        '温度按有符号补码转换，其余三项为无符号寄存器值，量纲换算在上传编码时完成。',
    ])

    sub('11.4 状态持久化')
    st.extend(pk.code_block(SNIPPET_SAVE, S, '代码 11-5 A3State_Save()：追加写入与写后读回（Src/a3_state.c）'))
    bullets([
        '追加式写入：每满 1024 页换新文件，从不重写旧段，避免掉电损坏历史状态。',
        '写入前先校验上一页仍与内存一致，防止并发或异常断电造成的错位追加。',
        '写入并同步后重新打开逐字节比对，比对不通过即报失败，不推进页计数。',
        '任何一步失败都返回明确错误串，便于界面与日志定位。',
    ])

    note('阅读提示', [
        '本附件所有结论均可在工程源码、构建日志、映射文件与发布清单中核对；'
        '涉及实验性代码、密钥、账号与镜像本体的内容一律未收录。',
    ])

    doc.multiBuild(st)
    return path


def main():
    os.makedirs(BUILD, exist_ok=True)
    body = os.path.join(BUILD, '_fw_body.pdf')
    build_body(body)
    cover = os.path.join(BUILD, '_fw_cover.pdf')
    build_cover('05', {
        'kicker': '比赛附件 · 固件框架说明',
        'hero': '水土信息<br/>检测系统',
        'summary': '本附件说明实板最终烧录固件 Station A3 r1 的工程结构、分层架构、主循环调度、'
                   '硬件资源映射、数据流与协议，以及未启用与未验证部分。',
        'meta': '整理日期 2026-12-19 · 依据工程源码与构建产物',
        'footer_left': '水土信息检测系统 · 固件框架',
        'footer_right': '2026-12-19',
        'year': '2026',
        'word': 'FIRMWARE',
    }, cover)
    out = os.path.join(OUT_DIR, TITLE + '.pdf')
    tmp = os.path.join(BUILD, '_final_' + TITLE + '.pdf')
    assemble([(cover, None), (body, None)], tmp, TITLE, SUB)
    _publish(tmp, out)


if __name__ == '__main__':
    main()
