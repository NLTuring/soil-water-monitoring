# -*- coding: utf-8 -*-
"""《固件框架》用矢量图：分层架构、主循环、数据流。"""
import diagram as dg
from pdfkit import CARD_BG, HEADER_FILL, ICON, SECTION_BG, TEXT_MUTED

W = 480


def layer_diagram():
    h = 320
    d = dg.new_drawing(W, h)

    # 界面层
    dg.header_box(d, 10, 262, 460, 52, '界面层', '17 页 · 12 行文本 · 三键 · 触摸 · 背光 PWM')
    for i, (t, s) in enumerate([('a3_ui.c', '页面/按键/触摸'),
                                ('a3_ui_jpeg.c', '160×120 缩略图'),
                                ('screen_lcd.c', 'ST7789V2 驱动')]):
        dg.box(d, 22 + i * 150, 266, 138, 26, t, s, fill=SECTION_BG, fs=8.5, sub_fs=7)

    # 业务逻辑层
    dg.header_box(d, 10, 196, 460, 52, '业务逻辑层', '唯一主循环所有者 · 配置与任务队列')
    for i, (t, s) in enumerate([('station.c', '主循环/采样/落盘'),
                                ('a3_app.c', '配置/任务队列/定时拍照'),
                                ('a3_link.c', '状态版本/发送仲裁')]):
        dg.box(d, 22 + i * 150, 200, 138, 26, t, s, fill=SECTION_BG, fs=8.5, sub_fs=7)

    # 中间层
    dg.header_box(d, 10, 92, 460, 92, '设备抽象 / 存储 / 通信 / 采集层', '')
    cols = [('设备抽象', 'a3_camera.c\n a3_gps.c\n a3_power.c'),
            ('存储', 'station_log.c\n a2_store.c\n a3_state.c'),
            ('通信', 'a2_upload.c  a2_air.c\n a3_gps_air.c\n air780_mqtt.c  gnss_g2.c'),
            ('采集', 'station_probe.c\n station_time.c\n i2c.c')]
    for i, (t, s) in enumerate(cols):
        dg.box(d, 22 + i * 112, 96, 104, 62, t, s, fill=CARD_BG, fs=8.5, sub_fs=6.8)

    # 硬件驱动层
    dg.header_box(d, 10, 20, 460, 58, '硬件驱动层', 'HAL + 直接寄存器 + FatFs')
    dg.box(d, 22, 24, 438, 30, 'HAL（GPIO/DMA/UART/I2C/SPI/SD）· 直接寄存器（DCMI/DMA2/I2C1/USART2/TIM4/RTC/RNG）',
           'FatFs ff.c · tf_disk.c（SDIO）· startup_stm32f407xx.s', fill=SECTION_BG, fs=8, sub_fs=7)

    for x in (120, 240, 360):
        dg.arrow(d, x, 258, x, 248)
        dg.arrow(d, x, 192, x, 184)
        dg.arrow(d, x, 88, x, 78)
    return d


def mainloop_diagram():
    h = 250
    d = dg.new_drawing(W, h)
    dg.box(d, 150, 205, 180, 34, 'Station_Poll()', 'main() 唯一主循环', fill=CARD_BG, fs=9.5)

    dg.box(d, 10, 150, 140, 36, '① 探针保护期', '只泵 Air，采样完成即落盘')
    dg.box(d, 165, 150, 150, 36, '② 时钟 / ③ 采样到点', '迟到不追采，顺延整周期')
    dg.box(d, 330, 150, 140, 36, '④ Air 服务', 'can_io 随保护期开关')

    dg.arrow(d, 200, 205, 80, 186)
    dg.arrow(d, 240, 205, 240, 186)
    dg.arrow(d, 280, 205, 400, 186)

    dg.box(d, 10, 88, 460, 40, '⑤ 落盘与挂载',
           '未挂载 → mount_card()（15 s 重试）；RAM 有积压 → commit() 一次一条；时钟变化 → 刷屏')
    dg.arrow(d, 240, 150, 240, 128)

    dg.box(d, 10, 14, 460, 56, '⑥ turn % 5 轮转客户端（每轮一个）',
           '0 A3_Poll 相机/定时拍照/定位   1 A3Ui_Poll 界面   2 A3Power_Poll INA226\n'
           '3 Board_ServiceBus I2C2 维护   4 console() 调试器注入命令')
    dg.arrow(d, 240, 88, 240, 70)
    return d


def dataflow_diagram():
    h = 300
    d = dg.new_drawing(W, h)

    dg.box(d, 10, 250, 110, 34, 'CN4 探针', 'Modbus 4800 8N1')
    dg.box(d, 140, 250, 130, 34, 'RAM 环形队列', '容量 64 · 满则 LOST')
    dg.box(d, 290, 250, 180, 34, 'TF 0:/W2LOG', 'SL%06u.BIN · 512 B/条 · WSL1')

    dg.arrow(d, 120, 267, 140, 267)
    dg.arrow(d, 270, 267, 290, 267)

    dg.box(d, 290, 190, 180, 34, '封批 A2Store_Seal', '20 min 窗口或手动，最多 40 条')
    dg.arrow(d, 380, 250, 380, 224)

    dg.box(d, 290, 130, 180, 34, 'TF 0:/W2ACK', 'AQ%06u.BIN · W2Q1 双写快照')
    dg.arrow(d, 380, 190, 380, 164)

    dg.box(d, 10, 130, 250, 34, 'S1 状态机 CAP → PICK → ASK → SEND', '节拍 ≥700 ms · 回执 10 s')
    dg.arrow(d, 290, 147, 260, 147)

    dg.box(d, 10, 70, 250, 34, 'Air780EG（UART4 PA0/PA1）', 'AT+MPUB → MQTT QoS1 上行')
    dg.arrow(d, 135, 130, 135, 104)

    dg.box(d, 290, 70, 180, 34, '回执主题 /ack', '位图并集 → 补发缺槽')
    dg.arrow(d, 260, 87, 290, 87)
    dg.polyline(d, [(380, 70), (380, 60), (476, 60), (476, 147), (471, 147)],
                color=ICON, dash=[3, 2])

    dg.box(d, 10, 10, 460, 44, '并行分支',
           'GNSS：任务 → A3GPS_Next → 同一上行主题（12 时隙 × 10 s）\n'
           '相机：0:/W3PHOTO/%08lX.JPG + .IDX（W3P1）—— r1 不上传图片；配置：0:/W3STATE/SC%06u.BIN（A3S1）',
           fill=SECTION_BG, fs=8.5, sub_fs=7)
    return d
