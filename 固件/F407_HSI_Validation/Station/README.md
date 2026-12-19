# F407 Station A1 · 第一阶段本地采集与存储

2026-12-14 ｜ STM32F407VET6 ｜ 原底板 CN4 ｜ 核心板 TF ｜ 叠装屏幕

[首测完整 HEX](./Release/F407_Station_A1.hex) · [Keil 工程](./MDK-ARM/F407_Station_A1.uvprojx) · [电脑校时](./Sync-Time.ps1) · [离线测试记录](./Release/A1_tests.log)

## 首次验收只需约 70 秒

1. 断电后接好原来通过 P2 的 CN4 水土探针、屏幕、已备份且有可用空间的 FAT16/FAT32 卡。首测先拔掉摄像头排线，Air780 可以不接。A1 把 PE7 保持在相机复位状态，PB6、PB7 用于调试串口，与摄像头同步信号共脚。
2. 沿用原来的 12 V 底板供电和 ST-Link。烧入完整的 `Release/F407_Station_A1.hex`，或在上方工程里选择 F407_Station_A1 直接下载并复位。下载会替换芯片上原有程序，旧工程和旧 HEX 仍在原处。不要在已装正式引导程序的设备上刷此测试镜像。
3. 屏幕应出现 `A1 LOCAL LOGGER`。进入采集程序约 3 秒后发第一条请求，此后约 33 秒、63 秒各发一条。看 `RS485 OK`、温度 T、水分 W、EC、pH。约 70 秒应见 `SEQ 3`、`TF SAVED 3`，并且 `RAM / LOST / MISS / SKIP` 全为 0。没有串口或未校时也能完成这一步。
4. 刚看到第 3 条保存完成、RAM 为 0 时按复位。新一轮的 `SEQ` 和 `TF SAVED` 从头计数，下面应保留 `PREV 3 OK`。再等本轮有一条成功保存，记下序号，正常断电后重新上电，核对 `PREV` 与该序号相符。检查时避免在写入过程中断电或带电拔卡。
5. 长测时完整观察一次启动后的前 20 分钟。在第 40 条保存后、下一条采样前核对 `TF SAVED 40`。不要只看计数，每一次超时或坏帧也会写一条故障记录。请用串口日志或下方读卡工具确认其中 40 条都有效。**本版没有启动 Air780，不会上传。**

| 屏幕 | 读法 |
|---|---|
| `TF READY 0` | 挂载成功，等第一条。卡上已有记录时 PREV 显示上次启动留下的最近一条校验通过的记录 |
| `TF SAVED n` | 本次启动已确认写卡并读回的条数，包含有明确错误码的采样。故障记录显示 ERR 或 NO VALID READING |
| `PREV NONE` | 新卡或尚无可读记录。PREV 日期为空表示该条当时未校时 |
| `TF SD ...` / `MOUNT ...` | SDIO 初始化或文件系统挂载失败。检查卡座、卡格式、供电。A1 不会自动格式化 |
| `TF SHORT_WRITE` / `WRITE_SYNC` / `VERIFY` | 空间不足、同步失败、读回不一致等。待写条数看 RAM。先等重试，避免操作正在写入的卡 |
| `RAM`、`LOST` | 暂存在内存的条数、队列已满后丢失的新记录数。64 条约 32 分钟，未写卡的记录断电会丢 |
| `MISS`、`SKIP` | 调度错过的整周期数、挂载读回时跳过的损坏或不完整记录数。正常均为 0 |

## 校时和串口

A1 使用本地北京时间显示，卡内保存 UTC 秒。平台还没有接入网络校时，未校时保留 boot、seq 与本次启动的毫秒数，UTC 字段为 0。设置时间不会补造早期记录的日期，也不改变采样节拍。

断电接线，用 3.3 V 电平的 CH340，TXD 接 PB7（H1.8），RXD 接 PB6（H1.10），GND 共地（H1.4 或 H1.6）。H1 是自定义板边双面触点，按实际编号辨认。无需接 CH340 的电源脚。使用 115200、8N1、不带流控，命令末尾带回车或换行。

- `S` 查看启动编号、当前时间、卡状态、累计保存和暂存等计数。
- `R` 从 TF 重新读取最近一条校验通过的记录，核对启动编号、序号、毫秒、UTC 和测量值。
- `TIME 20261214080000` 是格式示例，表示北京时间 2026 年 12 月 14 日 08 时 00 分 00 秒。实际输入当前时间。支持 2001 至 2099 年。

**推荐用电脑当前时间校时。** 先关闭占用该串口的终端，在 Station 文件夹打开 PowerShell，替换 COM5 为实际端口。脚本先用 S 识别 A1 的状态格式，再发 TIME 并读回核对，电脑时间应准确。

```powershell
.\Sync-Time.ps1 -Port COM5
```

- `RTC` 为硬件日历，正常复位且备份域供电保持时可恢复。用 BKP18R/19R 标记有效日历，没有重置整个备份域。
- `SOFT` 为本次启动软件走时，复位后重新校时。LSE 启动较慢时可能先出现 SOFT，等晶振就绪再转 RTC。持续 SOFT 时检查低速晶振工作情况。
- `UNSET` 表示尚无已确认的绝对时间。V2.0 核心板的 [12 月 10 日 PCB 焊盘快照](../../../STM32F407VET6核心板/焊接图/F407_V2.0_2026-12-10/sources/pads.json) 显示 U1 第 6 脚接 +3V3。按 [ST 数据手册的 LQFP100 引脚表及 3.20 节](https://www.st.com/resource/en/datasheet/stm32f407ve.pdf)，该脚为 VBAT。主 3.3 V 彻底掉电后需要重新校时。**TF 历史是否保留以 PREV 和卡内数据为准。**

## 在电脑查看历史记录

等写卡完成且 RAM 为 0，断电取卡。把目录 `WSLOG` 复制到电脑，下面以放到 Station 目录为例。在这个目录用 PowerShell 和 Python 3 运行，无第三方依赖。导出到电脑的一个新文件，检查工具本身只读。

```powershell
python .\Tests\log_dump.py .\WSLOG --check
python .\Tests\log_dump.py .\WSLOG | Out-File -FilePath .\A1-records.csv -Encoding utf8 -NoClobber
```

- 只查本轮可以把 WSLOG 换成具体的 `WSLOG\SL000001.BIN` 等文件路径。重启或重挂后可能分布在多个文件中，按 boot 和 seq 区分。未校时计入 `utc_unset`，CSV 中绝对时间留空。
- `--check` 校验 CRC32、段号、位置、同一启动内相邻序号与实际毫秒间隔（30 秒，容差 1.5 秒），并报告探针错误。验收看 `records`、`probe_errors`、`corrupt`、`seq_anomalies`、`interval_anomalies`。故障记录的四项数据在 CSV 中留空，正常的零读数保留。
- 固件沿用 TF 测试项目的 FatFs 占位日期。查看采样时间用 CSV 的 `beijing_time` 或串口输出，资源管理器的文件日期不能作为采样时刻。
- 每次挂载挑选新文件，目录为 `0:/WSLOG/SLnnnnnn.BIN`，首条时创建，单段最多 2,880 条。每条 512 字节，按 30 秒采样，七天 20,160 条约 9.84 MiB，另计 FAT 开销。保留全部旧记录。按七天回收须等上传确认机制完成后再接入。

## 实现与边界

- [主循环](./Src/station.c)按单调毫秒调度，允许计数回绕。请求在途时暂停屏幕、写卡和命令处理。超期不追发一串过期请求。SDIO 使用 T1 的 1 位、4 MHz、单块轮询，遇慢卡可能延迟采样。读写失败约 15 秒后再试，避开采集时段。先进先出补写，满时保留旧队列并累计丢失数。
- [探针](./Src/station_probe.c)沿用 USART2 PA2/PA3、PD4 方向控制，CN4，地址 1，4800 8N1，Modbus 功能 03，起始寄存器 0，读 4 项。错误码见 [station_probe.h](./Inc/station_probe.h)。同一条记录含温度、水分、EC、pH。
- [存储](./Src/station_log.c)每条写后同步、关闭、再打开核对。重试同一末条时比较键和完整内容，防止重复。已有文件不截断、不重写。无自动格式化、裸扇区测试写入或自动删除。校验可识别破损记录，无法保证写入瞬间失电时 FAT 或卡内部缓存一定完好。
- WSL1 小端布局为字节 0–3 标识，4、8 为段号与从 0 开始的槽位，12、16、20、24 为 boot、seq、utc、uptime_ms（均 32 位）。28 为有符号温度×10，30、32、34、36 为水分×10、EC、pH×10、error（均 16 位）。508–511 为前 508 字节的 IEEE CRC32。启动编号优先使用硬件随机值，降级时串口报 WARN，后续上云仍需组合站点身份。
- [分区文件](./MDK-ARM/Station.sct)在 `0x08000000` 仅放 16 字节实验启动向量，引用本次应用的栈顶、复位、NMI 和 HardFault 入口。预留前 64 KiB 供后续引导，`0x08010000–0x0801FFFF` 空出 64 KiB，应用向量表和 VTOR 从 `0x08020000` 开始，应用上限 384 KiB。此布局供 A1 验证，后续按引导和配置实际大小复核。当前无远程安装、升级签名或回滚，正式引导上线后必须移除实验向量。
- HSI 加 PLL 144 MHz。这里复用同级 F407_TF_Validation 的 HAL、SDIO、FatFs 和 F407_Screen_Validation 的屏幕驱动。保留这些相对路径。屏幕仅显示诊断信息，未接入交互菜单、亮度管理、相机与上云。

## 构建与回归

工程用 ARMCC 5.06 update 5，调试与 Flash 下载均配 ST-Link SWD。Keil Rebuild 的产物在 `MDK-ARM/Objects`，脚本生成的发布文件单独存放在 `Release`。根目录为本 Station 文件夹。

```powershell
.\build.ps1
.\Tests\verify.cmd
```

电脑回归用 VS 2022 Community 的 C 编译器和 Python 3。先在 Keil Rebuild 后执行 `.\Tests\verify.cmd --keil`，会再逐地址比较两套 HEX。A1 首次发布已验证两套内容相同。可查 [Keil 构建记录](./MDK-ARM/A1_Keil_Build.log)、[ARMCC 构建记录](./Release/F407_Station_A1_build.log)、[SHA-256 清单](./Release/F407_Station_A1_SHA256SUMS.txt) 与 [测试输出](./Release/A1_tests.log)。

2026-12-14 完成离线联调。内存 FAT32 与模拟寄存器驱动正式采集、时间、存储及调度代码，20 分钟 40 条，复位读回第 40 条，另测坏帧、超时、同步失败后重试和丢失后备电源。单独存储压力测试覆盖 7 天。未烧录硬件，未向实际 TF 卡写入。
