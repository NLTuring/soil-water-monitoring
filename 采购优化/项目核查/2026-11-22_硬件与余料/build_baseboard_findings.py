import json
from pathlib import Path

OUT = Path(__file__).resolve().parent
ROOT = Path(r'C:\Users\17922\Documents\PROJECT\水土信息检测系统')
EDA = Path(r'C:\Users\17922\Documents\LCEDA-Pro\projects')
components = json.loads((OUT / 'baseboard_source_components.json').read_text(encoding='utf-8-sig'))
records = json.loads((OUT / 'baseboard_source_pcb_records.json').read_text(encoding='utf-8-sig'))['records']
by_id = {a['id']: a for a in components if a['docType'] == 'PCB'}
by_ref = {a['resolved'].get('Designator'): a for a in by_id.values()}
pin_maps = {}
for outer, inner in records:
    if outer['type'] == 'PAD_NET':
        key = json.loads(outer['id'])
        ref = by_id.get(key[1], {}).get('resolved', {}).get('Designator')
        if ref:
            pin_maps.setdefault(ref, {})[key[2]] = inner.get('padNet')

def component(ref):
    a = by_ref[ref]
    r = a['resolved']
    return {'reference': ref, 'pcb_component_uuid': a['id'], 'manufacturer': r.get('Manufacturer'),
            'model_in_source': r.get('Manufacturer Part'), 'lcsc_in_source': r.get('Supplier Part'),
            'library_datasheet': r.get('Datasheet'), 'source_pad_nets': pin_maps.get(ref, {})}

def entry(ref, purpose, pins, **extra):
    return dict(component(ref), purpose=purpose, pin_functions=pins, **extra)

screen_pins = {
 '1': 'PD12：LCD 背光 PWM', '2': 'ONBOARD_+3V3：屏幕电源', '3': 'GND',
 '4': 'PA5：SPI1 SCK', '5': 'GND', '6': 'PB5：SPI1 MOSI / LCD SDA（此处 SDA 是 SPI 数据）',
 '7': 'GND', '8': 'ONBOARD_+3V3', '9': 'PE14：LCD CS', '10': 'PD14：LCD DC',
 '11': 'PE2：LCD RESET', '12': 'PE2：触摸 RESET（与 LCD 共用复位）',
 '13': 'I2C2_SDA_BOARD：触摸 / AP3216C 数据', '14': 'I2C2_SCL_BOARD：触摸 / AP3216C 时钟',
 '15': 'PE3：触摸 INT', '16': 'PE10：KEY1', '17': 'PE11：KEY2', '18': 'PD11：KEY3',
 '19': 'GND：固定焊盘', '20': 'GND：固定焊盘'
}
camera_pins = {
 '1': '+3V3（来自核心板 3.3 V 域）', '2': 'PB8 / SIOC', '3': 'PB7 / VSYNC',
 '4': 'PA6 / PCLK', '5': 'PE6 / D9 / DCMI_D7', '6': 'PB6 / D7 / DCMI_D5',
 '7': 'PE1 / D5 / DCMI_D3', '8': 'PC7 / D3 / DCMI_D1', '9': 'PE7 / RESET',
 '10': 'NC / PWDN：当前未连接', '11': 'PC6 / D2 / DCMI_D0', '12': 'PE0 / D4 / DCMI_D2',
 '13': 'PE4 / D6 / DCMI_D4', '14': 'PE5 / D8 / DCMI_D6', '15': 'PA8 / XCLK',
 '16': 'PA4 / HREF', '17': 'PB9 / SIOD', '18': 'GND'
}
interfaces = [
 entry('CN1', '底板至 Air780EG 信号板的电源与 UART4 通道',
       {'1':'BASE_5V','2':'BASE_5V','3':'GND','4':'GND','5':'PA0 / UART4_TX → Air RX','6':'PA1 / UART4_RX ← Air TX'},
       electrical_domain='5 V 供电；MCU 串口逻辑为 3.3 V 域，进入信号板后由信号板处理模块接口电平；非隔离 GND。',
       verified_status='用户已完成探针→核心板→信号板→核心板→CH340 的往返测试；仅代表本地链路，不代表 4G 注册或互联网接收已完成。',
       accessory='JST XA 2.5 mm 6P 配套线束。两块板均为板座时选两端相应母壳、按端子编号 1→1 至 6→6 导通的成品线；采购具体壳和端子由信号板核查结果统一确定。'),
 entry('CN2', '同一只 6P 端子同时引出 CAN 和第二路 RS485',
       {'1':'IPS1_GND：CAN 隔离侧参考地','2':'CAN_H','3':'CAN_L','4':'RS485_2A','5':'RS485_2B','6':'IPS2_GND：RS485 第二隔离域参考地'},
       electrical_domain='差分总线接口；1、6 分属隔离域，不应默认短接到 MCU GND 或彼此短接。此口不提供 12 V 或 5 V 供电输出。',
       mcu='CAN1：PD0 RX、PD1 TX（经 U17）；RS485_2：USART3 PD8 TX、PD9 RX，方向控制 PD10。',
       verified_status='现有对话未提供 CAN 或 RS485 第二路的功能实测通过证据。电压正常不足以判定通路通过。',
       remaining_test='CAN：已知正常的 CAN 节点或 USB-CAN，匹配波特率、两端终端电阻，双向收发与错误计数；RS485_2：USB-RS485 或第二个已知正常节点，双向有校验帧收发。',
       accessory='3.81 mm 6P 可插拔接线端子线侧母插，WJ15EDGK-3.81-06P-14-00A / C7247 为历史配套候选，购买时核对与板上 WJ15EDGRC 系列的厂家配对图。可暂缓购买 USB-CAN，除非准备开发 CAN 功能。'),
 entry('CN4', '第一路 RS485 土壤探针接口，并提供隔离 12 V 探针电源',
       {'1':'PROBE1_ISO_12V','2':'RS485_1A','3':'IPS1_GND','4':'RS485_1B'},
       electrical_domain='探针 12 V 隔离供电及 RS485 差分线；地接本口 pin3，避免按普通 TTL 串口接线。',
       mcu='USART2：PA2 TX、PA3 RX；方向控制 PD4。',
       verified_status='用户已实测探针通信及后续本地转发成功。廉价探针数据准确性不在当前通路验证结论内。',
       accessory='3.81 mm 4P 可插拔端子线侧母插；历史候选 WJ15EDGK-3.81-04P-14-00A / C7244，核对厂家配对图。'),
 entry('P1', '底板直流输入端子', {'1':'输入正极，源网络 $2N35','2':'GND_IN：输入负极'},
       verified_status='用户已用可调电源 12 V 输入并验证供电，随后 12 V 4 A 适配器也已正常使用。',
       accessory='现有 12 V 适配器可继续验证；P1 如缺接线母插，选对应 WJ15EDGK-3.81-02P-14-00A / C8466 候选并核对配对。'),
 entry('DC1', '圆孔直流输入座', {'1':'输入正极路径，源网络 $2N30','2':'GND_IN','3':'开关触点，源网络 $2N2'},
       physical='源型号 HC-DC-007B-2.5，中心针规格 2.5 mm；用户已有实测可插且供电正常的适配器。',
       accessory='无需为本轮联调重复购买电源。插座仅机械匹配并不自动证明极性、电压正确；本轮用户已实际验证供电。'),
 entry('FPC1', '完整天空星 2.0 寸屏幕扩展板接口：LCD、触摸、按键、环境光 / 接近', screen_pins,
       electrical_domain='18 个信号触点，0.5 mm 间距；板座 FPC-05F-18PH20，下接、翻盖、适配 0.3 mm 排线；逻辑 3.3 V，供电 ONBOARD_+3V3；19/20 为固定焊盘。',
       verified_status='未提供装屏功能验证；INA226 已读通可证明部分板载 I2C 链路，但不能代替屏幕、触摸与 AP3216C 功能测试。',
       remaining_test='接配套扩展板后依次：背光、全屏纯色/文字；触摸 I2C 识别和坐标；三个按键；AP3216C 读取。PE2 共用 LCD/触摸复位应在驱动初始化中处理。',
       accessory='完整“立创开发板 天空星 2.0 寸 ST7789 屏幕扩展板”（含触摸 FT6336、AP3216C、3 按键）+ 18P 0.5 mm 异面 FPC/FFC 线。不可只按 ST7789 型号购买任意裸屏或串口屏。实物扩展板版次和端子方向、pin1 需断电核对。'),
 entry('U27', '摄像头模块接口；不是屏幕接口', camera_pins,
       electrical_domain='源库为整块 Waveshare OV2640 Camera Board / C359962，使用 3.3 V 并行 DCMI 接口；封装为 2×9、2.54 mm 的模块接点，库号不是单独排母的料号。',
       physical_numbering_warning='此库的脚号绕外圈排列，与微雪文档常用 2×9 奇偶针号不同。不可直接把本表库脚号当模块文档奇偶针号。映射对：厂家 1/2=库1/18，3/4=库2/17，5/6=库3/16，7/8=库4/15，9/10=库5/14，11/12=库6/13，13/14=库7/12，15/16=库8/11，17/18=库9/10。',
       conflicts='PB6、PB7 与当前 USART1 / CH340 调试用途重叠；接摄像头前需改调试口或断开可能驱动这些脚的 CH340，并停用 USART1。PWDN 当前悬空未引出，由实际模块默认电阻处理方式决定上电状态；后续必须核对。',
       verified_status='用户说 U27 未装；摄像头未做功能测试，当前 RS485、上云和屏幕均不依赖 U27。',
       accessory='本轮可保持空焊。以后做摄像头时先确定实际模块和机械方向，再买 2×9、2.54 mm 配套排母/连接件。历史建议的 OV5640 Camera Board(A) SKU13926 与当前库身份 OV2640 应分开表述，购买前复核引脚、默认 PWDN 和机械安装。'),
 entry('H1', '外部 3.3 V 电源分配排针',
       {str(n):'EXT_+3V3_OUT' if n%2 else 'GND' for n in range(1,11)},
       electrical_domain='2×5、2.54 mm，仅电源，不是十路数字信号。', verified_status='用户仅报告电压正常；尚未提供带载压降/温升测试。', accessory='2.54 mm 母头连接线；需要多路取电时才购。'),
 entry('H2', '外部 5 V 电源分配排针',
       {str(n):'EXT_+5V0_OUT' if n%2 else 'GND' for n in range(1,11)},
       electrical_domain='2×5、2.54 mm，仅电源。5 V 供电不表示 MCU 接口可接 5 V 逻辑。', verified_status='用户仅报告电压正常；负载电流按后续实际外设预算验证。', accessory='2.54 mm 母头连接线；需要取电时才购。'),
 entry('H7', '经过 U30 PCA9517 的外部 I2C 扩展口',
       {'1':'GND','2':'EXT_+3V3_OUT','3':'SCL：经 R36 75Ω 至 I2C2_SCL_EXT','4':'SDA：经 R37 75Ω 至 I2C2_SDA_EXT'},
       electrical_domain='1×4、2.54 mm，3.3 V 电源和 3.3 V I2C。接口脚序不是任意品牌模块的通用脚序。',
       verified_status='U30 曾因焊锡问题重焊；板载 INA226 在 U29 分支的成功不能替代 U30 / H7 的实际外设通信验证。',
       remaining_test='接一个已知正常的 3.3 V I2C 模块，扫描地址、读取固定身份或有效测量值；按模块标记逐根转接。',
       accessory='2.54 mm 母头跳线；若手边没有已知正常 I2C 外设，可在准备使用的传感器/RTC 中选一块测试，无需为了“所有接口”购买一批模块。'),
 entry('H8', 'SPI2 与 3 个通用 GPIO 扩展',
       {'1':'EXT_+3V3_OUT','2':'EXT_+5V0_OUT','3':'GND','4':'GND','5':'PB13 / SPI2_SCK','6':'PE15 / GPIO','7':'PB15 / SPI2_MOSI','8':'PD15 / GPIO','9':'PB14 / SPI2_MISO','10':'PE13 / GPIO'},
       electrical_domain='2×5、2.54 mm；信号逻辑 3.3 V。SPI2 与板载 U31 W25Q128JVSIQ 共用，U31 片选 PB12；外接 SPI 器件需另用 GPIO 片选，并确保非选中设备释放 MISO。',
       verified_status='尚无 H8 外部 SPI/GPIO 功能通过证据；当前没有独立模拟/ADC 扩展插口，PE13/PE15/PD15 不能当 ADC 输入。',
       remaining_test='先测 U31 JEDEC ID、专用测试扇区写读擦除；再以示波器/逻辑分析仪或已知外设验证 H8。对测试扇区先确认无需要保留的数据。',
       accessory='已有跳线即可做 GPIO 和部分总线验证；外接 SPI 模块只在确有需求时购买。')
]

jumpers = [
 entry('H3','第一路 RS485 的 B 线下拉偏置启用',{'1':'R20 390Ω → RS485_1B','2':'IPS1_GND'}),
 entry('H4','第一路 RS485 的 A 线上拉偏置启用',{'1':'R24 390Ω → RS485_1A','2':'IPS1_VCC_5V'}),
 entry('H5','第二路 RS485 的 B 线下拉偏置启用',{'1':'IPS2_GND','2':'R25 390Ω → RS485_2B'}),
 entry('H6','第二路 RS485 的 A 线上拉偏置启用',{'1':'R29 390Ω → RS485_2A','2':'IPS2_VCC_5V'}),
 entry('JUMP1','CAN 的 120Ω 终端电阻启用',{'1':'CAN_H','2':'经 R19 120Ω 至 CAN_L'}),
 entry('JUMP2','第一路 RS485 的 120Ω 终端电阻启用',{'1':'RS485_1B','2':'经终端电阻至 RS485_1A'}),
 entry('JUMP3','第二路 RS485 的 120Ω 终端电阻启用',{'1':'RS485_2B','2':'经 R28 120Ω 至 RS485_2A'}),
 entry('JUMP4','INA226 ALERT 节点对地测试/短接位，不是外部 I2C 开关',{'1':'$8N17：U28 pin3 ALERT；经 R34 2k 上拉 3.3 V，并接 R35 2k、LED1 至 3.3 V','2':'GND'})
]
data = {
 'date':'2026-11-22',
 'scope':'底板接口、屏幕与 U27 只读核对。不能由文件确定用户实物所有焊接件和当前仓库数量。',
 'sources':{
  'current_native_project':str(EDA/'水土信息检测_底板.eprj2'),
  'native_backup':str(EDA/'水土信息检测_底板_backup'/'水土信息检测_底板_2026-11-20-09-54.epro2'),
  'version_check':'已读取当前 SQLite project_structures 最新票据 238884。8 页原理图 uuid/version/updateTime 与此备份 DOCHEAD 一致，因此此备份原理图可代表当前保存的原理图版本。当前 PCB version 1795165375694 比备份 1795104195032 新；本次未声称重审当前 PCB 布线/DRC。针表用同版原理图与备份 PAD_NET 交叉核对。',
  'schematic_pages':{'CAN-RS485':'c86def1b3be69737 / 1794997953889','电源':'58f52162d6a6d1b3 / 1794138662635','SPI存储和与拓展':'daf26ad3a9864465 / 1794138663311','IIC与电源检测':'bca4992b74407bbb / 1794138663702','信号板接口':'b1f1b2f828bf3f97 / 1793969641623','核心板接口':'5aeed2a124b84102 / 1793969641449','摄像头':'04b17d6fb55b9f14 / 1793969641828','屏幕与按键':'d285679b6137962b / 1793964656720'},
  'extracted_components':str(OUT/'baseboard_source_components.json'),
  'extracted_pcb_records':str(OUT/'baseboard_source_pcb_records.json'),
  'historical_cross_check':str(ROOT/'水土信息采集底板'/'审阅报告'/'第六版复核_摄像头接口与BOM核查_2026-11-06.md'),
  'official_screen_page':'https://wiki.lckfb.com/zh-hans/fdb/lckfb-st7789-2.0inch-screen.html',
  'official_screen_saved_html':str(OUT/'official_screen_page.html'),
  'official_screen_saved_text':str(OUT/'official_screen_page.txt'),
  'official_screen_evidence':'厂家页面明确 18P-0.5mm 异面 FPC，ST7789V2 240×320，FT6336 触摸、AP3216C、3 按键；根任务可引用其已返回的官方 web source turn882035search0。'
 },
 'critical_corrections':['U27 是摄像头，不是屏幕；屏幕用 FPC1。','当前仅有 CN1、CN2、CN4，没有 CN3；旧报告把 CAN 与 RS4852 拆成两口的说法不适用于当前版。','H3/H4 是第一路 RS485 偏置；H5/H6 是第二路 RS485 偏置；JUMP1/2/3 才是总线终端。','JUMP4 是 INA226 ALERT 节点短接测试，不能当扩展 I2C 使能跳线。','当前底板没有独立模拟/ADC 扩展插口。'],
 'interfaces':interfaces,
 'jumpers':jumpers,
 'jumper_accessory':'按实际缺少量补 2.54 mm 短路帽（历史物料 C5305）。不要把所有跳线默认全插；偏置与终端按总线拓扑配置，JUMP4 通常保持断开。',
 'other_onboard_tests':[{'reference':'U28','part':'INA226','status':'用户已完成 I2C 和 ID 读取，功能通；电压/电流数值精度仍需已知负载与万用表对照。'},{'reference':'U31','part':'W25Q128JVSIQ / C97521，128 Mbit = 16 MB','status':'尚无读 ID/擦写通过证据；可作为下一项不依赖采购的验证。'},{'reference':'U1/U2/U3/U4','purpose':'与核心板插合的板间排座；已实现核心、底板和已测外设互联，不是新增独立外设端口。'}],
 'practical_priority':['已测通信链路保持；先补齐 4G/SIM/天线及板间线束，验证真正远端收到数据（由根任务负责）。','用户计划加显示：买上述完整配套屏幕与 18P 0.5 异面线，U27 留空不影响显示。','无需等待采购即可测 U31 SPI Flash；核心板 TF 卡按核心板核查与软件支持条件选购。','H7 外部 I2C、H8 SPI/GPIO、CN2 CAN/RS4852 只在计划使用时逐项功能验证；当前仅量过电源不能标为通过。'],
 'limits':['未连接或操作实物、串口和下载器，功能状态来自本轮用户提供的测试结果。','未对原工程、EDA 活动页面、原理图和 PCB 进行修改。','采购推荐基于当前板座与官方屏幕资料；库存、实物排线方向/长度、线侧接插件配对仍需按实际商品规格复核。','元件导出同时包含原理图和 PCB 的同件记录，不能直接将总记录数视为 BOM 数量。']
}
(OUT/'baseboard_interfaces_findings.json').write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps({'file':str(OUT/'baseboard_interfaces_findings.json'),'interfaces':len(interfaces),'jumpers':len(jumpers),'screen_signal_pins':18},ensure_ascii=True))
