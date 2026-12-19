# 板载 INA226 / I²C2 验证

当前工程已加入 R5 CN4 土壤探针测试，INA226 仍运行下述已验证的 R4 采样。新接线与下载步骤见 `README_RS485验证.md`。独立 R4 的源码及 AXF/HEX/MAP 已保存在 `Validation_Backups/20261120_174350_before_RS485_R5/`，便于回退。

## 当前版本：2026-11-20 R4 身份识别与电压、电流、功率采样

### 已确认的实物进展

用户定位到 **U30 的 1、2 脚连锡**，重焊后报告 R40 在板阻值恢复正常。该锡桥把 +3V3 与 PB10/SCL 连接起来，与此前 R3 的 `ODR=0/1 IDR=1/1 blocked=1` 及分板后底板 R40 两端双向约 0.6 Ω 的证据吻合。核心板 PB10、PB11 到自身 3.3 V 均显示开路，底板 R39 约 4.6 kΩ；这些电阻读数用于定位低阻通路，不能单独证明芯片全部功能正常。

修复后的 `Serial Debug 2026-11-20 165725.txt` 已确认：R3 按 `0 → 1 → 0 → 3 → 0` 操作，各步均为 `cfg_ok=1 local_match=1 blocked=0`；状态 1 的 ODR/IDR 均为 `0/1`，状态 3 均为 `1/0`，HB 的 ERR、RX_OVF、TX_DROP 均为 0。**MCU 本地静态驱动复测通过。**

随后 `C:/Users/17922/Downloads/Serial Debug 2026-11-20 172200.txt` 确认 **R4 板载 INA226 通信与当前负载下的基础连续采样实测通过**：

| 检查项 | 实测日志结果 |
|---|---|
| 运行版本及空闲电平 | `DIAG R4`；启动 `SCL=1 SDA=1` |
| 身份与配置校准 | `ID OK addr=0x40 MID=0x5449 DID=0x2260 CAL=3413` |
| 连续采样 | 80 个样本，`n=1` 至 `n=80` 无跳号，全部 `valid=1 OVF=0` |
| 电压 | 12.210～12.211 V |
| 电流 | 107.3～109.2 mA，均值约 108.2 mA |
| 功率 | 1.310～1.332 W，均值约 1.321 W |
| 故障与心跳 | 无 INA226 FAIL 或 I²C2 RECOVER；HB 持续至 79001 ms，ERR/RX_OVF/TX_DROP 均为 0 |

本段日志的 RX 始终为 0，确认了串口持续输出，没有覆盖本轮接收回显。上述 V/I/P 是 INA226 报告值，绝对精度及负载变化响应仍待独立仪表或已知负载对照；未据此宣称 U30 外扩 B 侧、ALERT 或长期稳定性全部通过。这些项目不阻塞后续 RS485 土壤探针主链路联调。

### 当前程序与模式选择

`Core/Src/main.c` 的 `I2C2_TEST_MODE` 默认设为 `4U`，每次只运行一个模式：

| 值 | 调用 | 用途 |
|---|---|---|
| `4U` | `INA226_Test_Init/Poll` | 当前默认：硬件 I²C2 读 ID、配置校准、每秒触发一次 V/I/P 采样 |
| `3U` | `I2C2_StaticDiag_Init/Poll` | 保留 R3：静态开漏电平检查，不读 INA226 |
| `2U` | `INA226_BusDiag_Init/Poll` | 保留 R2：一次硬件地址探测，再用 GPIO 只读 FE/FF |

其他值会在编译时报告错误。原 `I2C2_STATIC_DIAG_ENABLE` 已由上述模式选择替代。R4 不注册 R3 静态命令处理器，串口普通文本恢复原样回显，发送 `0`～`3` 不会再改变 I²C 引脚。

R4 使用既有的 100 kHz 硬件 I²C2，PB10=SCL、PB11=SDA。先核对 7 位地址 `0x40` 的制造商 ID `0x5449`、器件 ID 高 12 位 `0x226`（日志可为 `0x2260`、`0x2261` 等修订号），再写入并读回配置与 `CAL=3413`。采样沿用 R2=15 mΩ、Current_LSB=100 µA、AVG=16、双通道触发转换；每秒输出一组电压、电流、功率。失败时数据标为无效，输出故障证据并在 2 秒后重试。详细换算与恢复规则见后文原采样模式说明。

### 下载后先记录 10～20 秒完整日志

1. 全部断电后按原正确方向插合核心板与底板。使用已验证的 12 V 适配器接 DC1，SW1 选择 DC1；核心板 USB、CH340 的 VCC 不接。CH340 仅接 PB6/TX→RXD、PB7/RX←TXD、共地 GND。
2. 打开 `MDK-ARM/F407_HSI_Validation.uvprojx`，确认当前默认模式为 `4U`，下载并运行。串口设置 **115200、8N1、无流控**，关闭本地回显。
3. 复位后应先看到下面的 **R4 启动标记**，随后看是否出现 `ID OK`，以及连续递增的有效采样。记录上电起 10～20 秒的完整日志；如果出现 FAIL，保留前后的 PRE、FAIL、RECOVER 和 HB 行。

以下仅为正常日志格式示例，**不是已经上板测得的数值**：

```text
[I2C2] DIAG R4: INA226 ID + triggered V/I/P sampling
[INA226] ID OK addr=0x40 MID=0x5449 DID=0x2260 CAL=3413 R=15mOhm AVG=16
[INA226] V=12.000V I=75.0mA P=0.900W Vsh=1125000nV valid=1 OVF=0 n=1
```

首轮通过判据：身份与校准正确，连续采样行均为 `valid=1 OVF=0`，样本 `n` 持续增长，HB 和串口回显正常。先确认通信稳定，再用万用表的输入电压及可调电源显示的输入电流核对量级、观察兼容负载变化。INA 测的是主 Buck 输入侧电流，不是 5 V 输出电流；不要求不同取样位置、采样时刻和显示分辨率的末位完全一致。原先 12 V、70～80 mA 是当时负载的参考，不能要求修复后所有状态都恰好相同。

### 本次软件验证与实物结论

实际 Keil/ARMCC 5.06 update 5 完整重新编译通过：**0 Error(s)、0 Warning(s)**，Code=12850、RO-data=1086、RW-data=300、ZI-data=3068 字节，用时 13 秒，记录见 `MDK-ARM/INA226_R4_keil_build.log`。实际源码的 INA226 25 项、I²C2 恢复 17 项 host 场景合计 **42 项全部通过**，记录见 `Tests/INA226_host/last_run.txt` 与 `Tests/I2C2_host/last_run.txt`。

以上构建和软件模型结果，结合前述 `172200` 实物日志，已完成本轮身份识别、配置校准读回与基础连续采样验证。后续保持当前 R4 作为 INA226 联调基线，继续 RS485；测量精度与负载响应在整机联调时对照。本次修改前备份：`Validation_Backups/20261120_165616_before_INA226_R4/`。

---

## R3 静态开漏测量（历史版本，当前默认未运行）

### R3 开始时的实物证据与目标

`Serial Debug 2026-11-20 094806.txt` 已确认 R2 实际运行。硬件地址探测仍在首次 START 超时（status=3、error=0x200、SR1=0）；GPIO 方式在地址写 ACK 槽失败（status=3、stage=2、ack=0、bit=8）。两种 status=3 属于不同枚举：前者 HAL_TIMEOUT，后者 GPIO_NACK。尚未进入 FE/FF 寄存器数据读取，日志 value=0 是失败时未赋值，不能解释成芯片实际返回 ID=0。

用户实测 U29-1=3.329 V、U29-8=3.329 V、U29-5=3.298 V，供电和使能电压符合 PCA9517A 要求。R3 开始时仍未验证低电平是否从 MCU 实际传到 U28。R2 检查释放高、发送 1 和 ACK，但未对所有写低动作读回确认，因此地址 NACK 还不能证明 START/时钟已到达 INA226，也不能据此认定芯片损坏。

R3 让 PB10/PB11 保持静态电平，便于万用表比较 MCU 端与 INA226 端。**这不是 I²C 通信通过测试，也不产生有效 INA226 样本。** 现工程将 `main.c` 的 `I2C2_TEST_MODE` 设为 `3U` 可选择 R3，此时不调用 R2 Init/Poll 或正常采样；设为 `2U` 选择 R2。当前默认 `4U` 运行 R4，三者不能同时运行。

### 烧录和命令

继续使用当前已验证的 12 V 适配器/DC1/SW1；CH340 接 PB6→RXD、PB7←TXD、共地 GND，串口 115200 8N1。重新打开 `MDK-ARM/F407_HSI_Validation.uvprojx` 载入新增文件，然后下载运行。启动应看到：

```text
[I2C2] DIAG R3: STATIC OPEN-DRAIN; ID reads and samples disabled
```

串口工具选择 **ASCII/文本发送，关闭 HEX 发送**。命令是单个字符，可附 CR/LF：

| 发送字符 | PB10/SCL | PB11/SDA | 保持时间 |
|---|---|---|---|
| `0` | 释放 | 释放 | 直到下一命令或复位 |
| `1` | 拉低 | 释放 | 同上 |
| `2` | 拉低 | 拉低 | 同上 |
| `3` | 释放 | 拉低 | 同上 |
| `?` | 不改变 | 不改变 | 打印帮助和当前状态 |

默认状态 0；每两秒打印本地读回，不会自动切态。数字由 USART1 主循环消费，中断仍只入队；R3 消费其他字符但不改变电平，原普通文本回显在此模式停用。即使 TX 日志队列满，已成功接收并进入 RX 队列的释放命令仍会执行；RX 溢出时不能保证丢失的字符会执行。离开 R3 前先发送 `0`。

### R3 的测量位置与预期

黑表笔接核心板/系统 GND，万用表直流电压挡。命令发送后保持该状态，慢慢测量即可：

| 操作 | 核心板测点 | INA226 测点 | 正常预期 |
|---|---|---|---|
| 发送 `1` | PB10 | U28-5（SCL） | PB10 接近 0 V，U28-5 约 0.5 V |
| 发送 `3` | PB11 | U28-4（SDA） | PB11 接近 0 V，U28-4 约 0.5 V |
| 最后发送 `0` | PB10/PB11 | U28-5/U28-4 | 应恢复约 3.3 V |

U29 的 B 侧输出低电平有约 0.5 V 偏置，NXP 电气表给出约 0.47～0.60 V；不要把这一正常低电平当作拉低失败。资料见 `References/PCA9517A_NXP_official.pdf` 第 4、10 页。这里对电压的预期不代替实测。

细脚不便探测时，可用同网电阻信号端：R40-2=PB10/U29-2，R41-2=U29-7/U28-5；R39-2=PB11/U29-3，R42-2=U29-6/U28-4。这四颗电阻的 1 脚都是上拉电源端，不能把 1 脚当信号。两板插接定义已经按最终 Gerber 的全部 80 个实际焊盘对齐，设计的 PB10/PB11 没有交叉；实物焊点和插座接触仍需检查。

若核心板测点能拉低而 INA 端仍高，则继续沿核心板插针→U29 A 端→U29 B 端→U28 分段测。若核心板测点也拉不低，则先查 MCU 本地驱动、引脚配置和实物连接。断电通断检查只检查直接同网段，不能要求跨 U29 A/B 两侧蜂鸣直通。

### 日志含义和实现边界

`STATIC` 的 `want/ODR/IDR` 顺序均为 SCL/SDA：want 是目标，ODR 是输出锁存，IDR 是 MCU 引脚采样。`cfg_ok=1` 表示 PB10/PB11 的模式读回均为输出、开漏、无内部上下拉；`local_match=1` 仅表示 MCU 本地读回与命令一致，不能代表 U29 后已经正常。`state=4 blocked=1` 表示拉低 SCL 后仍读到高，为避免继续改变 SDA 已停止切态，此时可测 PB10 并回传日志；命令 `0` 仍可释放两线。

转换时先拉低 SCL 并等 1 ms，确认本地实际已低后再改变 SDA，最后按目标释放/保持 SCL；重复相同命令只报告，不产生额外脉冲。所有引脚始终开漏，只驱动低或释放，未推挽输出高。初始化仅操作 PB10/PB11，不改变 PB0/PB6/PB7。静态长时间保持低是有意测量，不按正常 I²C 事务频率判断合格。

R3 修改前备份：`Validation_Backups/20261120_095543_before_I2C_R3/`。新增 `Core/Src/i2c2_static_diag.c` 和对应头文件；USART1 增加可选主循环命令处理接口，未新增串口中断所有者。编译记录见 `MDK-ARM/INA226_R3_keil_build.log`。

R3 已用实际 Keil/ARMCC 5.06 update 5 完整重新编译，0 Error(s)、0 Warning(s)，Code=9276、RO-data=1060、RW-data=328、ZI-data=3072 字节；AXF/HEX 生成时间为 2026-11-20 09:58:52。map 已确认 main 指向 R3 Init/Poll，R2、正常采样、BusRecover、GPIO ReadID 均未链接进当次 R3 执行程序。

`Tests/I2C2_STATIC_host/last_run.txt` 记录了实际 `i2c2_static_diag.c` 与 `usart1_test.c` 一起编译的 32 个独立进程场景全部通过（MSVC /W4 /WX）：全部 16 种状态转换、重复命令无额外边沿、四种长保持、低驱动失败、外部拉低、配置不符、tick 回绕，以及真实 RX 回调→队列→主循环路径、TX 日志满时释放命令仍执行、NULL 处理器恢复原回显和每轮处理上限。保留的 R2 调度 15 项回归也通过。测试验证软件模型，不等于实物链路已经通过。后续 U30 锡桥修复及 R3 本地复测结果见本文 R4 段。

---

## R2 通信对照诊断（保留，当前未运行）

选择 R2 时，`main.c` 调用 `INA226_BusDiag_Init/Poll`，不调用原 `INA226_Test_Init/Poll`。R2 只检查地址应答和身份寄存器，不写 INA226 的配置、校准或阈值，不输出电压/电流样本；`g_ina_ready` 与 `g_ina_valid` 保持 0。串口 PB6/PB7、115200 8N1、HB 和回显继续使用。

实物依据：`C:/Users/17922/Downloads/Serial Debug 2026-11-20 092451.txt` 中，R1 每次读 FE 前均为 SCL/SDA=1/1；失败为 `i2c=0x200`、`CR1=0x501`、`SR1=0`、SCL/SDA=1/0；恢复均为 `result=0 release=1/1 pulses=0 end=1/1`。关闭外设即可释放低电平，但再次硬件通信依旧失败，没有 ID OK 或有效样本。恢复成功不等于 INA226 通过；原 Mem_Read 的 0x200 还不能区分首次与重复 START 失败。

R2 用现有板上连接做以下对照：

1. 等待 200 ms 后，打印硬件 I²C2 的 CR2、CCR、TRISE、时钟使能/复位位，以及 PB10/PB11 的模式、开漏、上下拉和 AF 值。按当前 PCLK1=36 MHz、100 kHz 的软件配置，预期 CR2.FREQ=0x24、CCR=0xB4、TRISE=0x25；两脚 mode=2、od=1、pull=0、af=4，EN=1/RST=0。预期值是配置核对基准，不是实物测量结论。
2. 只调用一次 `HAL_I2C_IsDeviceReady(0x80, 1, 15)`。它不选寄存器、不发重复 START；`PROBE called=1 status=0` 才表示收到地址应答。初始 START 超时可能返回 status=3、error=0x200；与 R1 Mem_Read 的 status=1 不同是 HAL 返回路径不同，不能据此判断故障变严重。地址 NACK 时 error 未必留下 0x4。
3. 先保存并输出 PROBE 原始证据。失败时只做一次已有的有界总线恢复；恢复改变 HAL 状态不会覆盖原始 PROBE 快照。
4. 停用硬件 I²C2，把同一 PB10/PB11 切为 GPIO 开漏。使用现有外部上拉、DWT 周期计数提供约 100 µs 的时钟低/高建立间隔，正常约数 kHz；TI 表 6-3 规定 SCL 最低 1 kHz，因此不能用每半周期 HAL_Delay(1) 的过慢方法作对照。分两次主循环只读取 0x40 的 FE 和 FF；首字节主机 ACK、末字节 NACK，完整 STOP 成功后才保存读数。没有硬件 I²C 与 GPIO 同时接管引脚。
5. 每轮结束保持两脚开漏释放，2 秒后再读下一轮。每次等待与失败清理有界，中断持续工作。发生失败时先保存阶段和电平，再尝试 STOP/释放；日志的 `SCL/SDA` 是失败现场，`end` 是清理后电平。

### 这次如何上板

保持现有已能工作的 12 V 适配器/DC1/SW1 供电；CH340 继续只接 PB6→RXD、PB7←TXD、GND。重新打开 `MDK-ARM/F407_HSI_Validation.uvprojx`，使 Keil 载入新加入的两个 C 文件，然后下载并运行。复位后先确认：

```text
[I2C2] DIAG R2: one HW address probe, then GPIO OD ID reads
[INA226] DIAGNOSTIC ONLY: FE/FF reads; no voltage/current samples
```

记录开机后约 10～15 秒的完整串口输出。无需重复测内部时钟，也无需先拆焊缓冲器或换电源。

下面是 GPIO 读 ID 成功时的格式示例，非已测结果：

```text
[I2C2] GPIO reg=0xFE status=0 stage=9 ack=0x7 bit=255 SCL=1 SDA=1 value=0x5449 end=1/1
[I2C2] GPIO reg=0xFF status=0 stage=9 ack=0x7 bit=255 SCL=1 SDA=1 value=0x2260 end=1/1
[INA226] GPIO_ID PASS MID=0x5449 DID=0x2260 rounds=1 passes=1; samples disabled
```

- GPIO `status`：0=完整事务成功；1=SCL 无法升高；2=SDA 未按要求释放；3=无 ACK；4=寄存器不在 FE/FF 白名单；5=参数错误；6=DWT 微秒计时失败（直接释放两线，不用失效计时继续事务）。
- `stage`：0=空闲检查；1=START；2=地址 W；3=寄存器指针；4=重复 START；5=地址 R；6=高字节；7=低字节；8=STOP；9=完成。
- `ack` 位 0/1/2 分别代表地址 W、寄存器指针、地址 R 的 ACK，全部收到为 0x7；需结合 stage，区分未执行和已执行却 NACK。
- `bit`：7～0 为当前数据位，8 为 ACK 槽，255 为非位阶段。失败时 value=0 是本轮未取得完整有效读数，不能解释成实际 ID 为零。
- 只有两次事务均成功，MID=0x5449 且 DID 高 12 位为 0x226，才打印 GPIO_ID PASS。低四位器件修订号不影响判定。

若硬件探测失败而 GPIO_ID 连续 PASS，可以确认这条链路在本次低速条件下能够通信，接下来集中排查硬件外设及较快时序；仍不能据此证明 100 kHz 电气表现完全正常。若 GPIO 也失败，按具体阶段、ACK 和引脚现场继续分流，不能直接认定 INA226、U29 或 MCU 损坏。仅 GPIO_ID PASS 尚未验证电压、电流精度。

R2 文件：`Core/Src/ina226_bus_diag.c`（启动、单次硬件探测、日志和分轮调度）、`Core/Src/i2c2_gpio_diag.c`（只读开漏协议）、对应的 Core/Inc 头文件，以及 main/Keil 工程集成。修改前备份为 `Validation_Backups/20261120_093048_before_I2C_R2/`。原正常采样源码仍保留；通过通信后再恢复采样调用，不能同时运行两个模式。

R2 最终微秒版已用实际 Keil/ARMCC 5.06 update 5 完整重编译：0 Error(s)、0 Warning(s)，Code=12454、RO-data=1194、RW-data=356、ZI-data=3068 字节；记录见 `MDK-ARM/INA226_R2_keil_build.log`。已生成 `MDK-ARM/F407_HSI_Validation/F407_HSI_Validation.axf` 和同目录 HEX。

新增测试直接编译实际生产源码，MSVC `/W4 /WX`：GPIO 协议边沿模型 26 项、诊断调度集成 15 项通过，记录分别见 `Tests/I2C2_GPIO_host/last_run.txt`、`Tests/INA226_bus_diag_host/last_run.txt`。覆盖 MSB/LSB、重复 START、主机 ACK/NACK、三处从机 NACK、拉高失败、时钟延展、STOP 故障、无效参数、计时器停止/回绕、失败证据保留及首次探测只执行一次；无拉伸模拟正常位周期约 200 µs，重复 START 边界最大约 300 µs，这是模型结果，不是示波器实测。原恢复/采样的 17+25 项回归也通过，共 83 项软件场景。

原厂依据已保存在 `References/INA226_SBOS547C_2026-08.pdf`（第 18～21 页协议和时序），以及 `References/STM32F407_DS8626_Rev12.pdf`（PB10/PB11 引脚与 AF 表）。软件编译、模型测试与原厂资料核对均不能代替实物验证。

---

## 以下为 R1 与原采样模式历史说明（当前未启用）

日期：2026-11-19。继续使用 F407_HSI_Validation、HSI→PLL 标称 144 MHz 以及 USART1 日志/回显。

2026-11-20 曾更新为 I²C2 诊断恢复版 R1。实物反馈：初版在 stage=1 / reg=0xFE 失败；PB10=3.3 V、PB11≈28 mV、U28-6=3.3 V；按住 NRST 时 PB11=3.3 V，松开运行后≈26 mV。这说明持续低电平与运行/通信有关，尚不能独自定位为 MCU、U29/U30 或 INA226 损坏。R1 实物已证实关闭外设后立即释放，但后续通信仍失败，详见本文开头。

R1 已使用实际 Keil 工程完整重编译：0 Error(s)、0 Warning(s)，Code 12646、RO-data 1146、RW-data 296、ZI-data 3072 字节，见 `MDK-ARM/INA226_recovery_keil_build.log`。2026-11-20 对实际 `i2c.c` 运行 17 个独立进程的开漏/脉冲/STOP/失败清理模型场景；对实际 `ina226_test.c` 运行 25 个采样、异常和诊断恢复交互场景，共 42 项全部通过，MSVC `/W4 /WX` 编译通过。记录分别在 `Tests/I2C2_host/last_run.txt` 和 `Tests/INA226_host/last_run.txt`，包含实际源码 SHA256。模型测试不代表实物已通过。

初版软件验证：2026-11-19 23:32 使用本机 Keil µVision/ARMCC 5.06 update 5 对实际 `.uvprojx` 完整重新编译全部 26 个源文件，结果 0 Error(s)、0 Warning(s)，生成 AXF/HEX（Code 11326、RO-data 998、RW-data 276、ZI-data 3068 字节）。23:34 对实际 INA 源码运行 19 个独立进程的 host mock 场景，身份识别、转换等待、正负换算、溢出无效化、断线重试恢复、校准复位及计时回绕全部通过。以上为软件验证，初版实物通信结果以本页开头的失败记录为准。

## 接线与测量位置

已按底板 `PCB/Gerber_底板PCB_2026-11-11.zip` 内 FlyingProbeTesting.json 与同日原生工程核对：

- U28 = INA226AIDGSR；A1、A0 都接 GND，7 位地址 0x40，传给 STM32 HAL 的地址为 0x80（左移一位）。
- PB10/SCL、PB11/SDA，经 U29/PCA9517ADP 到 INA226。两侧分别有外部 4.7 kΩ 上拉；100 kHz、AF4、开漏，不启用 MCU 内部上拉。
- U29 是共地的 I²C 电平缓冲器，不是隔离器。其 INA 侧和 U28 的 VS 使用底板独立 3.3 V 电源；仅给核心板 USB 供电不足以验证该部分。
- R2 = 15 mΩ、±1%、3 W。INA 的 VBUS 和 IN+ 位于 R2 上游，IN− 位于 R2 下游、主 Buck 输入侧。因此 Vbus 应接近当前 12 V 输入，I 为主 Buck 输入电流，不是 5 V 输出电流。
- 固件启动后等待 200 ms，给底板电源及 U29 的 EN 延时电路留出稳定时间。

本次不需要另接 I²C 模块或把 CH340 接到 PB10/PB11。

## 程序行为

1. 保留 USART1：PB6/TX、PB7/RX、115200、8N1，无流控；开机日志、HB、原样回显、SW2 和 PB0 翻转继续运行。
2. 读取制造商 ID 0x5449，并接受器件 ID 0x2260/0x2261（忽略低四位修订号）。读不到、身份不符、寄存器写入读回不符都打印 FAIL。
3. 配置 AVG=16、总线和分流转换时间各 1.1 ms；每秒启动一次双通道触发转换。单次典型转换约 35.2 ms，40 ms 后检查 CVRF，最长等待 250 ms。
4. CVRF 就绪后读取同次已完成转换的分流电压、总线电压、电流和功率。读取 Mask/Enable 会清除 CVRF，程序每次轮询只读取一次并保存状态，再判断 CVRF/OVF。
5. Current_LSB=100 µA；CAL=floor(0.00512/(0.0001×0.015))=3413，即 0x0D55；Power_LSB=2.5 mW。电流寄存器量程约 ±3.276 A；本固件是低功耗联调配置，不据此扩大整板额定电流。
6. 无浮点 printf；保留分流电压 nV 与由分流直接换算的电流，便于交叉核对。测量精度仍受分流电阻公差、布局、偏置和实际校准影响。
7. I²C 失败后本轮数据标为无效，保存原始错误、CR1、SR1 和引脚电平，再关闭外设，切为开漏 GPIO 释放两线。若 SCL 能升高而 SDA 仍低，最多输出 9 个时钟脉冲；SDA 释放后产生 STOP。两线均高才复位并重新初始化 I²C2。失败出口均保持两线开漏释放；不会强推高电平，也不会无界等待。下一次读取或恢复安排在 2 秒后，不进入全局 Error_Handler；串口和 SysTick 中断继续工作。诊断不读 SR2，避免改变 ADDR 标志。恢复成功仅表示总线重新可用，INA 身份识别仍须再次通过。
8. 每个样本再读回 CAL，检测 INA 意外复位；OVF=1 时 valid=0，不能使用当次 I/P。失败时保留上一次数字用于排查，但 valid=0，不能当作新数据。

`g_ina_valid` 在新转换开始到完成期间也为 0；成功样本输出的 valid=1 才表示该次数据可用。`g_ina_ready` 表示身份与配置曾成功，不能代替 valid。尚未实现 ALERT 阈值/引脚测试、能量累计和云端上报。

## 烧录与操作

1. 断电插合核心板和底板，按已有正确方向连接。当前使用已验证的 12 V 适配器从 DC1 供电，SW1 选择 DC1；如改用可调电源接 P1，则 SW1 选择 P1（P1-1 正、P1-2 负）。核心板 USB 和 CH340 的 VCC 继续不接；CH340 只接 PB6→RXD、PB7←TXD、GND。
2. 在 Keil 退出调试后重新打开 `MDK-ARM/F407_HSI_Validation.uvprojx`，载入增加的源文件。执行 Rebuild 后下载，保持 Run。
3. 串口工具 115200、8、None、1、无流控，关闭本地回显；复位后看 ID OK，随后每秒看一条 INA226 和原有 HB。
4. 将万用表置直流电压档，测底板实际输入或取样点，与 Vbus 比较。可调电源面板电流与 INA 的主输入电流作初步比较；两者取样位置、显示分辨率、上游消耗和采样时刻不同，不要求末位完全一致。不要把电流档表笔并接电源。
5. 保持当前负载观察约 1～2 分钟，发送 hello407 核对串口回显仍正常。可按现有实际使用方式接入/移除一个已确认兼容的负载，核对输入电流变化；不要为测试临时短接输出。

正常日志格式（下面数值只是示例，不代表已上板测得）：

```text
[INA226] I2C2 PB10=SCL PB11=SDA 100kHz; board main power required
[INA226] ID OK addr=0x40 MID=0x5449 DID=0x2260 CAL=3413 R=15mOhm AVG=16
[INA226] V=12.000V I=75.0mA P=0.900W Vsh=1125000nV valid=1 OVF=0 n=1
```

## R1 故障诊断与下一次上板

继续使用现有 12 V 适配器从 DC1 供电、SW1 选择 DC1；CH340 只连接 TX/RX/GND。重新下载后应看到 `[I2C2] DIAG R1`，用于确认实物运行的是新版本。记录启动后约 10 秒的完整串口输出即可。

每次尝试初始化前增加 `PRE SCL=... SDA=... CR1=... SR1=...`；失败后增加寄存器快照以及下列恢复行。示例仅说明格式：

```text
[I2C2] RECOVER result=0 release=1/1 pulses=0 end=1/1 n=1
```

- `release`：关闭 I²C 外设、切开漏并释放两线后的电平，顺序 SCL/SDA。原失败 SDA=0 而 release=1/1，表示停止外设驱动已使 MCU 侧低电平解除；仍需看随后的 ID/采样结果，不能只凭此判定所有底板连接正常。
- `pulses`：实际尝试的总线清除时钟数，最多 9；STOP 所需的最后一次 SCL 低→高不计入这 9 个清除脉冲。
- `end`：恢复结束时的实际 SCL/SDA 电平。`result=0` 后 2 秒再次读 ID；只有 `ID OK` 且随后 `valid=1` 连续采样，才算 INA226 功能通过。
- `result=1`：SCL 无法升高；`2`：SDA 无法释放；`3`：重新初始化失败；`4`：重新进入 AF/I²C 后线路又不为空闲高电平。非零结果均保持 GPIO 开漏释放，下一轮不直接读传感器，而是再次尝试恢复。

额外 Watch：`g_i2c2_recovery_count`、`g_i2c2_recovery_pulses`、`g_i2c2_release_scl`、`g_i2c2_release_sda`、`g_i2c2_recovery_result`。原 `g_ina_i2c_error` 和 `g_ina_scl_level/g_ina_sda_level` 仍保存故障时证据，不被恢复后的清零覆盖。

本次修改前备份：`Validation_Backups/20261120_091315_before_I2C_recovery/`。当前主循环、串口配置和时钟配置未修改；只增强 I²C2 初始化/恢复和 INA 诊断重试逻辑。

在你报告的 12 V、70～80 mA 条件下，输入功率为 0.84～0.96 W，分流电压约 1.05～1.20 mV。若当前接入负载和运行状态相同，INA 结果应在这个量级；不能仅凭单个参考电流值判定所有模块正常。

首次通过条件：ID OK、CAL=3413；连续输出 valid=1 / OVF=0；样本 n 增长；Vbus 与表测相符，I 与电源显示同量级且随负载变化；HB/回显继续正常。

## Keil Watch

| 变量 | 意义 |
| --- | --- |
| g_i2c2_init_status | HAL 初始化返回值，正常 0；恢复失败也置为 HAL_ERROR，阻止直接读寄存器 |
| g_ina_ready / g_ina_valid | 配置就绪 / 当前样本有效；转换期间 valid 暂为 0 |
| g_ina_address | 7 位地址 0x40 |
| g_ina_manufacturer_id / g_ina_die_id | 0x5449 / 0x2260 或 0x2261 |
| g_ina_config / g_ina_calibration | 触发配置 0x4523 / 校准 3413 |
| g_ina_bus_mV | 总线电压，mV，显示时向下截到整 mV |
| g_ina_shunt_nV | 有符号分流电压，nV，每位 2500 nV |
| g_ina_current_uA | 有符号电流，µA，每位 100 µA |
| g_ina_shunt_current_uA | 由分流电压÷15mΩ直接计算的交叉核对电流 |
| g_ina_power_uW | 功率寄存器读数，µW，每位 2500 µW；负电流情形不能把它当有符号功率 |
| g_ina_sample_count / g_ina_sample_ms | 已完成样本数 / 最近样本的 MCU 毫秒时间 |
| g_ina_mask / g_ina_math_overflow | 保存的 Mask 寄存器 / 算术溢出位 |
| g_ina_error_count / g_ina_last_status / g_ina_i2c_error | 失败次数 / HAL 返回状态 / I²C 错误位图 |
| g_ina_stage / g_ina_last_reg | 失败发生的阶段与寄存器 |
| g_ina_scl_level / g_ina_sda_level | 失败时 PB10/PB11 的采样电平 |

阶段：1=初始化/制造商读取；2=身份核对；3=写配置/校准；4=读回配置/校准；5=启动转换；6=等待转换；7=读取样本/校准；8=成功采样。

FAIL 中 status：0=OK，1=ERROR，2=BUSY，3=TIMEOUT；i2c=0x4 常见为 NACK。身份或读回比较失败可能是 status=1、i2c=0，此时结合 stage、ID、CAL 查，不应直接归因于线路断开。SCL/SDA 静止时通常均高；低电平需要结合实际事务、电源和焊接排查。

## 工程文件与生成边界

- Core/Src/i2c.c 与 Core/Inc/i2c.h：I²C2 初始化及 GPIO MSP。
- Core/Src/ina226_test.c 与 Core/Inc/ina226_test.h：身份、校准、采样、重试、日志和 Watch。
- Core/Src/main.c：初始化和主循环服务。
- Core/Inc/stm32f4xx_hal_conf.h：启用 HAL_I2C_MODULE_ENABLED。
- MDK-ARM/F407_HSI_Validation.uvprojx：已加入上述源码及 HAL I²C/I²C_EX 驱动。
- F407_HSI_Validation.ioc：同步 I²C2 和 PB10/PB11，100 kHz。
- MDK-ARM/INA226_keil_build.log：通过实际 Keil 工程进行的完整构建日志。
- Validation_Backups/20261119_232403_before_INA226/：加入本功能前的源码、工程和配置备份。

当前修改直接可编译；没有通过 CubeMX 重新生成源码。以后重新生成后仍需确认自定义 ina226_test.c 在 Keil 文件列表，main 中两个测试调用还在，且 HAL_I2C_MspInit/DeInit 各只有一份。CubeMX 可能重建 i2c.c 的错误处理；若继续要求 I²C 失败时串口不停，要保留此处非致命的初始化处理。

本次构建已通过，不等于实物测量通过；首次上板结果以用户的串口日志和实际电压/电流测量为准。原厂寄存器依据：TI INA226 数据手册 SBOS547C，2026 年 8 月修订，https://www.ti.com/lit/ds/symlink/ina226.pdf。
