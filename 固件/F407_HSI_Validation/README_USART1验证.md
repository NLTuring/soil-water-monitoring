# USART1 日志与收发验证

更新日期：2026-11-19。工程：`F407_HSI_Validation`。

## 当前配置

- USART1：PB6/TX、PB7/RX，115200 bit/s，8 数据位、无校验、1 停止位、无硬件流控，16 倍过采样。
- 时钟：沿用已在板上验证的 HSI → PLL，SYSCLK/HCLK 144 MHz，APB1 36 MHz，APB2 72 MHz；Flash 保留 5 wait states。
- 发送与接收均使用中断，不在串口中断中等待发送或格式化日志。RX 环形缓冲 256 字节、TX 环形缓冲 1024 字节，各保留一个空位。
- 开机输出配置，每秒输出一行心跳；收到的字节原样回显；SW2 稳定变化 20 ms 后输出 pressed/released。
- 原 PB0 每秒翻转、PC13/SW2 观察和 PA8 输出 HSI÷2 继续运行。
- `.ioc`、HAL UART 开关、USART1 中断和 Keil 源文件列表已同步。2026-11-19 已由用户完成当前条件下的实物收发验证，结果见下。

构建验证：2026-11-19 22:57，通过本机 Keil µVision 直接打开 `MDK-ARM/F407_HSI_Validation.uvprojx` 并执行完整重新编译，使用 ARMCC 5.06 update 5，全部 22 个源文件编译/汇编、链接及生成 AXF/HEX 成功，结果为 **0 Error(s), 0 Warning(s)**。代码 7286 字节、只读数据 654 字节、RW 168 字节、ZI 2984 字节。日志见 `MDK-ARM/USART1_keil_fixed_build.log`。

本次修复前已用同一 Keil 工程复现 5 个 L6218E 链接错误。原因是工程列表漏加了已有的 `Core/Src/usart.c`、`Core/Src/usart1_test.c` 和 `Drivers/STM32F4xx_HAL_Driver/Src/stm32f4xx_hal_uart.c`；现已分别加入 Core 和 HAL Driver 分组。串口源码、引脚、波特率及系统时钟配置未修改。此前 11:24 的 `USART1_validation_build.log` 是直接调用工具链的构建记录，未验证 Keil 工程文件列表，不能代替本次通过 `.uvprojx` 的验证。修复前的报错日志另存为 `MDK-ARM/USART1_keil_before_fix.log`。

## 实物验证结果（2026-11-19）

用户排查后报告原 CH340 转串口模块有问题，更换另一个模块后恢复双向收发。复核 `C:\Users\17922\Downloads\Serial Debug 2026-11-19 192832.txt`：存在发送/接收成对的 `hello407`；106 条心跳中，RX 从 0 按 8 字节递增到 8、16、24、32，TX 持续增长，ERR、RX_OVF、TX_DROP 始终为 0。本次发送的 `hello407` 是 8 字节，实际未附加 CR/LF也能够接收和回显。

结论：当前 HSI 时钟、115200 8N1、PB6/TX 与 PB7/RX 配置下，USART1 的日志发送和短文本接收回显验证通过。此前单向故障随更换转串口模块消失；无需为该故障修改当前串口程序。本次结果不作为持续满速传输或全温度范围验证。

## 三线接法

使用 **3.3 V TTL 电平的 USB 转串口适配器**。断电接线后，再沿用原有板子供电方式。

| 核心板 | 接 USB 转串口适配器 |
| --- | --- |
| PB6 / USART1_TX，P2_33 | RXD |
| PB7 / USART1_RX，P2_32 | TXD |
| GND，P2_1（或 P2_3） | GND |

适配器的 5 V、3.3 V/VCC 引脚均留空，板子继续使用此前已验证的供电。适配器电平须为 3.3 V TTL；板上 TX 与适配器 RX 相接，板上 RX 与适配器 TX 相接。

定位方向：正面元件朝自己，USB-C 在上、按键在下，P2 在左侧。

- P2_33/PB6：左侧排针从顶端数第 4 排右孔。
- P2_32/PB7：左侧排针从顶端数第 5 排左孔。
- P2_1/GND：左侧排针最底排右孔。

连接前也可对照板上丝印核对。这里电脑打开的是 USB 转串口适配器的 COM 口；板载 USB-C 仍可负责供电，日志不经过它的 D+/D−。

## 烧录与串口工具

1. 若 Keil 正在 Debug，先退出调试，再重新打开 `MDK-ARM/F407_HSI_Validation.uvprojx`，让文件列表刷新。
2. 确认目标为 `F407_HSI_Validation`，按 F7 编译，再通过已验证的 ST-LINK 下载。BOOT0/SW3 保持松开。
3. 打开串口工具，选择 USB 转串口适配器的 COM 口。参数设为 **115200、8、None、1、无流控**。
4. 选择文本/ASCII 显示和发送，关闭本地回显；发送内容末尾附加 CR/LF。
5. 退出 Debug 后按板上复位键 SW1，或在 Debug 中按 Run。暂停 CPU 时，心跳不会继续输出，接收也可能溢出。

复位后的开机输出示例：

```text
[BOOT] F407_HSI_Validation USART1 PB6=TX PB7=RX 115200 8N1
[CLOCK] SYS=144000000 HCLK=144000000 PCLK1=36000000 PCLK2=72000000 BRR=0x271
[TEST] Send short ASCII text with CR/LF for raw echo; terminal local echo OFF.

[HB] ms=1000 PB0=1 SW2=0 RX=0 TX=... ERR=0 RX_OVF=0 TX_DROP=0
```

`ms`、`TX` 和 PB0 的边界采样值会随运行时刻变化。`TX` 实际输出为已完成发送的字节数，不是省略号。先打开串口、再按复位，才能完整看到开机三行；错过开机信息仍应每秒看到 HB。

## 按顺序判定

1. **发送验证：** 连续观察 10 秒左右，每秒出现 `[HB]`，`ms` 递增约 1000，PB0 交替，`TX` 增长，证明 MCU 到电脑的发送路径工作。
2. **接收验证：** 电脑发送 `hello407`，附 CR/LF。接收窗口应显示板子返回的 `hello407`；下一行心跳的 RX 比原来增加 10（8 个字符加 CR 和 LF）。若工具仅附 LF，则增加 9；不附换行则增加 8。必须关闭本地回显，避免把电脑自行显示的字符误当板子返回。
3. **按键验证：** 按住、松开 SW2，分别看到 `[SW2] pressed`、`[SW2] released`，HB 中 SW2 随之变成 1、0。
4. **稳定性：** 多次发送短文本、按键后，ERR、RX_OVF、TX_DROP 保持为 0，说明这轮测试没有观察到 UART 错误和软件队列丢弃。

本版为日志和短文本收发测试。回显与日志共用 115200 的发送带宽；持续满速灌入数据时，加上日志后输出带宽会不足。先用短文本完成验证，后续大数据传输再设计协议和流量控制。

## Keil Watch

| 变量 | 意义与正常预期 |
| --- | --- |
| `g_test_stage` / `g_error_stage` | 3 / 0 |
| `g_uart_ready` | 1，最近一次检查时单字节中断接收已启动 |
| `g_uart_brr` | 625，即十六进制 0x271 |
| `g_uart_tx_count` | 完成发送的字节数，持续增长 |
| `g_uart_rx_count` | MCU 收到的字节数，电脑发送后增长 |
| `g_uart_rx_last` | 最后收到的字节；CR=0x0D、LF=0x0A |
| `g_uart_error_count` | UART 错误回调次数，预期 0 |
| `g_uart_last_error` | 最近错误位图：PE=1、NE=2、FE=4、ORE=8，可组合；初值 0 |
| `g_uart_rx_overflow` | RX 软件队列满而丢弃的字节数，预期 0 |
| `g_uart_tx_drop_count` | TX 队列空间不足而拒绝的日志字节数，预期 0 |
| `g_uart_rx_rearm_fail` | 启动/重装接收失败次数，预期 0 |
| `g_uart_tx_start_fail` | 启动发送失败次数，预期 0 |

计数在重新复位后清零。Watch 频率为软件计算的标称频率；串口实际波特率仍随 HSI 误差变化。

## 后续添加日志

在主循环调用的代码中包含 `usart1_test.h`，即可写：

```c
USART1_Log("[APP] sensor init OK\r\n");
```

需要带变量时，在主循环格式化后提交：

```c
char line[80];
snprintf(line, sizeof(line), "[APP] value=%lu\r\n", (unsigned long)value);
if (USART1_Log(line) != HAL_OK)
{
  /* This message was not queued; choose an application-specific retry policy. */
}
```

格式化例子还需要 `#include <stdio.h>`。`USART1_Log()` 把文本复制进队列后立即返回；`USART1_Test_Poll()` 必须继续在主循环运行，以启动后续发送。接口返回 HAL_BUSY 时整条消息未入队，并累计 TX_DROP；不在中断中调用此接口。该模块统一管理 huart1 的收发及 HAL UART 回调，新增外设时在回调中按 Instance 分派。

## 如果输出不符合预期

- **完全没字：** 先确认 COM 口和 Run 状态，再核对 PB6→适配器 RX、共地、供电。看 `g_test_stage=3`、`g_uart_tx_count` 是否增长。可将适配器从板上拔下，短接适配器 TX/RX，关闭本地回显，发送短文本验证适配器回环；测试后恢复交叉接线。
- **有 HB、没有回显：** 看 RX 是否增长。RX 不增长时先核对适配器 TX→PB7；RX 增长但显示不对时核对终端文本显示设置及错误计数。
- **乱码：** 核对 115200/8N1、3.3 V TTL、共地与连接稳定性；持续乱码再用 PA8 的 HSI÷2 输出或 PB6 位宽实测时序。此时不应仅凭乱码认定 PCB 设计错误。
- **调试暂停后 ERR/ORE 增长：** 先复位、保持 Run，再进行上述短文本测试。错误回调会在 HAL 停止接收后重新启动接收，主循环也会补充重试。

## 工程文件

- `Core/Src/usart.c`：USART1 初始化、GPIO AF7、NVIC。
- `Core/Src/usart1_test.c`：日志、回显、缓冲、中断回调、错误统计。
- `Core/Src/main.c`：初始化及每次主循环调用测试服务。
- `Core/Src/stm32f4xx_it.c`：USART1 中断入口。
- `F407_HSI_Validation.ioc`：CubeMX 配置。
- `MDK-ARM/USART1_keil_fixed_build.log`：本次修复后通过 Keil 工程完整重新编译的日志。
- `MDK-ARM/USART1_keil_before_fix.log`：修复前复现 5 个链接错误的日志。
- `MDK-ARM/USART1_validation_build.log`：此前直接调用工具链的构建记录。
- `MDK-ARM/F407_HSI_Validation/F407_HSI_Validation.hex`：下载固件；同目录 AXF 用于调试。
- `Validation_Backups/20261119_111811_before_USART1/`：本次修改前的 Core、配置、说明及 Keil 工程备份。
- `Validation_Backups/20261119_225614_before_USART1_link_fix/`：本次链接错误修复前的 Keil 工程、原报错日志及串口说明备份。

以后 CubeMX 重新生成后，确认 Keil 仍包含 `usart.c`、`usart1_test.c` 和 `stm32f4xx_hal_uart.c`，USART1 中断仍打开，且 Flash 保留 `FLASH_LATENCY_5`。测试代码放在独立文件，main.c 中的调用位于 USER CODE 区域；重新生成后仍需编译核对。
