# 水土信息检测系统 R8 上云联调手册

**接手进度：STM32 固件和电脑工具已完成本机验证。实板从阶段 A 开始。** 目标是在电脑上独立收到真实探针数据，与核心板 CH340 日志连续核对 100 条，并记录受控掉线与整机重启后的恢复情况。

## 交接包怎么用

解压 `Cloud_R8_20261124.zip`，进入含本手册的目录。现成 HEX 位于 `firmware/`。修改代码时打开 `F407_HSI_Validation/MDK-ARM/F407_HSI_Validation.uvprojx`。验收工具位于 `F407_HSI_Validation/Tools/Cloud_R8/`，使用 Python 3.11 标准库。

| STM32 镜像 | 上电行为 | 用途 |
| --- | --- | --- |
| `firmware/F407_R8_B_hello.hex` | 联网后约每 10 秒发布 `hello_seq_N` | 先确认 STM32 到远端的链路 |
| `firmware/F407_R8_C_probe.hex` | 联网后约每 10 秒发布一条探针 JSON | 对账和恢复测试 |
| `firmware/F407_R7_local.hex` | `CFUN=4`，本地 AT 与回显 | 需要复查 UART4 链路时回退 |

三个 HEX 的下载目标都是 **STM32F407VET6**。Air780EG 使用实物已记录的 `AirM2M_780EG_V1182_LTE_AT`。如果在 Keil 中直接 F7，默认编译阶段 C。阶段 B 和 C 均可在核心板日志口发送 `m`，从下一条开始切换内容。重新上电恢复该 HEX 的默认模式。

## A · 电脑直连 Air，验证卡、天线和服务器

1. 整板断电，装入已开通公网数据的 NanoSIM，并把匹配的 **LTE** 天线接到 RF1。底板使用已验证的 12 V 输入，Air 板 CN2 的 1、2 脚只接底板 5 V，3、4 脚接 GND。保持一个明确的供电来源。
2. 断开底板至 Air 的 5、6 两根串口信号线。确认 CH340 的 TX 为 3.3 V TTL，TXD 接 Air CN2-5，RXD 接 CN2-6，共地，VCC 悬空。此时由电脑独占 Air 主串口。串口助手设为 115200、8N1、无流控、文本模式、命令结尾 CRLF。
3. 在 MQTTX **桌面版**建立普通 MQTT/TCP 连接，协议选 **3.1.1**。本版统一使用合宙教程的公开测试配置。只上传联调数据，避免在公开主题发送私密信息。

| 设置 | 值 |
| --- | --- |
| Host / Port | `airtest.openluat.com` / `1883` |
| 用户名 / 密码（公开演示账号） | `root` / `luat123456` |
| 板子 Client ID | `ws_air_n9ood8` |
| MQTTX Client ID 示例 | `ws_gui_n9ood8` |
| 设备号 | `ws_dev_n9ood8` |
| 电脑订阅上行 | `ws/test/n9ood8/up`，QoS 1 |
| 电脑发布下行 | `ws/test/n9ood8/down`，QoS 1，Retain 关闭 |

先让 MQTTX 订阅上行。在**直连 Air 的串口**依次发送以下指令，每次等本条响应后再继续。`CEREG?` 的**第二个数**为 1 或 5 表示已注册，`CGATT?` 应为 1，`CPIN?` 应为 READY。若模块提示 SIM PIN，停止猜测并在卡所属设备上确认设置。

```text
AT
ATE0
ATI
AT+CGMR
AT+CMEE=2
AT+CFUN=1
AT+CFUN?
AT+CPIN?
AT+CSQ
AT+CEREG?
AT+CGATT?
```

| 继续发送到 Air | 等待的证据 |
| --- | --- |
| `AT+MCONFIG="ws_air_n9ood8","root","luat123456"` | `OK` |
| `AT+MIPSTART="airtest.openluat.com","1883"` | `OK` 后 `CONNECT OK` |
| `AT+MCONNECT=1,60` | 收到 `CONNECT OK` 后立即发送，等 `OK` 和 `CONNACK OK` |
| `AT+MSUB="ws/test/n9ood8/down",1` | `OK` 和 `SUBACK` |
| `AT+MPUB="ws/test/n9ood8/up",1,0,"hello_seq_1"` | `PUBACK`，并在 MQTTX 的 up 主题实际看到原文 |

用 MQTTX 向 down 主题发送文本 `ping_seq_1`，确认 Air 串口 `+MSUB` 包含该主题和原文。完成 A 后逐条执行 `AT+MDISCONNECT`、`AT+MIPCLOSE`，保存脱敏日志。详见包内 `阶段A原始交接.txt`，其中的示例后缀统一替换为上表的 `n9ood8`。

## B · STM32 自动发布固定消息

断电移除直连 Air 的 CH340 信号线。恢复底板 CN1 ↔ Air CN2 的 5→5、6→6。CH340 移到**核心板日志口**，RXD 接 PB6，TXD 接 PB7，GND 共地，VCC 悬空。两个 TX 不同时驱动 Air RX。给 STM32 下载阶段 B 的 HEX，保留同一 MQTTX 上行订阅，再上电。

串口助手开机即保存日志。预期顺序是 `[NET][REG]`、`[NET][ONLINE]`、`[CLOUD][NEW]`、`[CLOUD][OK]`。在 MQTTX 的 up 主题寻找多个递增的 `hello_seq_1`、`hello_seq_2`，与 CH340 核对。发 `ping_seq_1` 到 down，观察 up 收到 `pong_ping_seq_1`。核心板 CH340 接受单字母诊断命令，完整 AT 指令只用于阶段 A 的直连串口。

## C · 真实探针上报与逐条对账

1. 断电接回探针。沿用已验证的 CN4 针序，棕→1（隔离 12 V 正）、黄→2（A）、黑→3（隔离地）、蓝→4（B）。核对实物支持温度、水分、EC、pH 四项。给 STM32 下载阶段 C 的 HEX。
2. 从解压目录打开 PowerShell，建立记录目录，先启动电脑订阅，再启动 CH340 日志保存并复位整机。`SUBACK QoS 1` 表示电脑订阅已就绪。以下文件名按次更换。

```powershell
New-Item -ItemType Directory -Force .\run | Out-Null
python -I .\F407_HSI_Validation\Tools\Cloud_R8\capture.py --output .\run\up.jsonl --seconds 1500
```

3. 核心板每约 2 秒读一次探针。首次联网后每约 10 秒建一条上报，一百条约需 17 分钟，另给开机注册和保存日志留出余量。保持探针连接稳定。把从上电起的 CH340 全部文本保存为 `run/ch340.log`，保留 `[CLOUD] R8 report` 启动行、`[RS485] OK`、`[CLOUD][NEW]` 和 `[CLOUD][OK]`。按 `l` 可查看 `ok_valid`、`dropped`、`failed_tries` 等计数。
4. 运行离线对账。串口助手若用 GBK 保存，在命令末尾添加 `--local-encoding gb18030`。

```powershell
python -I .\F407_HSI_Validation\Tools\Cloud_R8\reconcile.py --remote .\run\up.jsonl --local .\run\ch340.log --suffix n9ood8 --min-valid 100
```

`MATCHED_WINDOW` 和退出码 0 表示在同一个 `device_id`、`boot_id` 下找到连续的一百条有效记录。每条须有递增的采样号、对应的本地测量值、板端 PUBACK 成功日志和与上行逐字节一致的载荷。看 `first_seq` / `last_seq` 确认匹配区间，并记录整次的缺失、乱序、冲突和失败计数。相同载荷的 QoS 1 重复只算一个序号。只提供远端记录时输出 `RECEIVER_ONLY`。该工具评估给定日志，实板记录请保留测试时间和实际板卡信息。

有效值字段为 `temperature_c`（℃）、`moisture_pct`（%）、`ec_us_cm`（µS/cm）、`ph`。`seq` 对应上报，`sample` 对应探针采样，二者增长速率不同。`uptime_ms` 为本次 MCU 上电以来的毫秒数，`received_at` 是电脑 UTC 收到时间。重试沿用同一载荷和 `seq`。新近完成的超时或 CRC 错误立即作废旧值，上报 `valid:false`、错误原因及 `null` 测量值，下一笔有效采样可恢复。可另开一次断电拔探针、重新上电的无效值测试。

## D · 受控掉线、重启与带载

在核心板日志口发送单字母 `d` 触发一次受控 TCP 断开。让固件自行恢复，记录掉线时间、再次出现 `[NET][ONLINE]` 的时间、恢复后远端收到的首个 `seq`。重连采用 10、20、40 秒封顶退避并重建订阅。记录断线期间的探针/INA226 日志和上报丢弃计数。首轮固件按时隙处理上报，断线期间的数据可能丢失。

板子重新在线后再从一个新文件发起下行测试。下行由 `--ping` 显式触发，电脑端分别显示服务器 PUBACK 与上行板端 `pong`。

```powershell
python -I .\F407_HSI_Validation\Tools\Cloud_R8\capture.py --output .\run\recovery_ping.jsonl --seconds 60 --ping ping_seq_2
```

最后整机断电、重新上电，记录新 `boot_id`、会话和首条远端实收。在注册和发射时记录 5 V/VBAT 动态电压、复位原因和有无异常重启。模拟掉线使用 `d`，天线和线束在断电后调整。

## 调试入口与已验证范围

- `s` 查看网络状态和错误，`q` 请求会话查询，`l` 查看上报统计，`h` 查看帮助。`r` 可人工提前结束正在运行的重连退避，测自动恢复时等待固件自行重连。
- `Core/Inc/app_config.h` 统一控制模式、服务器和主题。普通 `AT+MPUB` 按合宙规定转义双引号。可选 `CLOUD_USE_MPUBEX=1` 先查询支持，收到 `>` 后才发送准确长度的负载。若该可选模式的串口数据阶段不确定，会记录 `WAIT_RDY` 并等待 Air 重启返回 `RDY`，这段时间本地采样继续。发布镜像使用默认 `MPUB`。
- 若 TCP 成功但会话失败，核对 Host、端口、协议、账号和两端 Client ID。若已有 `[CLOUD][OK]` 但看不到远端记录，核对订阅开始时间、主题、QoS 和接收端保存日志。若有 `valid:false`，先看同一时间的 `[RS485] FAIL`。若出现 `RDY` 或新 `boot_id`，结合供电测量区分 Air 重启和 MCU 重启。
- 软件记录在 `validation/`。R8 51 个模拟场景通过，稳定场景 101 条模拟采集逐条匹配。既有模块完成 278 次回归运行，含两种 UART4 模式各 34 项。电脑工具完成 13 项本机测试。公网服务可达性、实板温度等四项测量值的实际传输和发射带载仍需现场记录。
- 软件复现使用 Keil ARMCC 5。进入 `F407_HSI_Validation/MDK-ARM/` 执行 `python -I Build_USART1_Validation.py`、`python -I Build_USART1_Validation.py --variant r8-hello` 或 `python -I Build_USART1_Validation.py --variant r7-local`。非默认安装位置可用 `--toolchain` 指定 ARMCC bin 目录。CLI 直接编译工程文件列出的目标源文件。复查电脑工具使用 `python -I F407_HSI_Validation/Tools/Cloud_R8/test_tools.py`。

本阶段交付设备端联网、临时测试 broker 接入与独立收数。自有 broker、TLS、设备级密钥、数据库和看板按原交接范围留待链路稳定后实施。参考 [合宙 MQTT 应用示例](https://docs.openluat.com/air780eg/at/app/command/mqtt/) 和 [MQTTX 桌面版](https://mqttx.app/zh/docs/get-started)。
