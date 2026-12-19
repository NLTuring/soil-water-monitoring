# A3_CN4_OFFLINE 屏幕诊断与探针读取首测

## 目的与边界

本工程是一次短时、只读、无网排查入口：使用实际 StationA3 板级 HSI 时钟、屏幕驱动和 CN4/USART2 探针驱动；不初始化 Air/UART4，不调用 A3 r1/R2 应用、FatFs、`f_mount`、`Station_Init`、联网或照片代码。启动后不读取、创建、修改 TF 文件，因而不用插入原卡，也不要求格式化测试卡。

工程位于 `StationA3/R2/CN4_Offline/`，target 为 `A3_CN4_OFFLINE`，`CreateHexFile=0`。本轮仅 ARMCC5 在临时目录编译链接通过；Keil Rebuild 尚未运行。它不是 R2/Next 工程、不是 R2 HEX，也不测 Air、控制、可信锚、存储、拍照或定位。屏幕初始标题会明确显示 `NO TF / NO AIR`。

## 本机复现

在项目根目录 PowerShell：

```powershell
Set-Location -LiteralPath 'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
python -I -B -X utf8 '.\固件\F407_HSI_Validation\StationA3\Tests\check_release.py'
if ($LASTEXITCODE -ne 0) { throw 'r1冻结清单失败，停止' }
```

预期 r1 274 项通过、ST-Link debug/flash 通过、HEX SHA-256 为 `D9386FA0BA6994C7B31F92348EF0AA0EC81D5AA254317E74BF84819B7393E5D6`。这只核回退基线。

## 获授权后的 Keil 编译步骤

**本轮没有取得硬件/烧录授权；以下步骤暂不得实际操作。** 获用户针对诊断入口、指定板和时间窗授权，并通过 `diag-build.log` 与工程源清单复核后，才能在 Keil 中打开 `A3_CN4_OFFLINE.uvprojx` 并选择 Rebuild。只 Rebuild，不点 Download、Load、Debug 或 Flash。预期 `0 Error(s), 0 Warning(s)`，产物只能是隔离 Objects 目录 AXF；若工程设置、target、HEX 生成选项或下载操作界面不符，立即停止。即使编译成功也先不烧录，须等用户明确授权后再安排实际下载。

当前环境曾因R2 Keil Rebuild返回 Windows WinError 740；这不证明此诊断工程也无法在 Keil 编译。不要为了绕过该权限错误以管理员身份启动。工程的独立配置只作为待核验输入。

## 未来授权后的短时板上观察流程

1. 验收单授权前不接线、不上电、不烧录。获得授权后，保存 r1 和原卡状态；本诊断程序不使用存储卡，原卡保持原位但不被访问。
2. 仅按批准步骤用 ST-Link 下载隔离诊断 AXF 所对应工程；本工程禁止输出 HEX。检查屏幕首屏应显示 `A3 CN4 OFFLINE 02`、`NO TF / NO AIR`、启动秒数和 `LCD 1 ERR 0`。
3. 首次探针请求约在启动后 2 秒发出，之后每次完成后约 10 秒再请求。单次 Modbus RTU 只读请求最长 500 ms；正常行应显示 `CN4 0 OK`、`OK` 计数递增及温度/水分/EC/pH 的原始缩放值。
4. 探针异常会显示错误码和名字：`TIMEOUT`、`CRC`、`LENGTH`、`HEADER`、`UART`、`FRAME_GAP`、`TX_TIMEOUT` 或 `EXCEPTION`；`OK/ERR` 计数持续更新。该屏幕记录只证明当前采样事务的通信返回，不证明传感器标定准确度。
5. 若屏幕空白，在 Keil Watch 观察 `diag_stage`：1=入口前，2=HAL_Init后，3=时钟后、LCD 初始化期间，4=LCD后/探针初始化前，5=等待请求，6=探针请求进行中，7=一次探针返回；102=时钟初始化失败，105=探针忙未接受请求，106=等待探针结果超过10秒。同时查看 `g_lcd_ready` 与 `g_lcd_errors`。这只能定位到软件阶段，仍需保存设备供电与连线观察。
6. 观察 2–3 个采样结果即停止，不长时间无人值守。记录板号、固件工程名、供电、探针指示灯、CN4/RS485线序、屏幕照片、启动时间、diag_stage、LCD计数和每次错误码。
7. 停止时依批准的 ST-Link 流程复位或断电。该诊断程序不应写TF；仍需保持原卡，不在此步骤尝试修复或格式化存储卷。

## 通过/失败/停止判定

| 结果 | 判据 |
|---|---|
| 显示链路通过（暂定） | LCD标题稳定，`LCD 1 ERR 0`，运行秒数变化，LCD调用后 ready 未清零 |
| 单次CN4通过（暂定） | 错误码0，ProbeReading返回一组值，OK计数递增；不评价测量精度 |
| 探针未通过但诊断可用 | LCD工作、请求结束并显示明确错误码；保留错误，不把0读数解释为正常测量 |
| 诊断工程失败 | Keil编译报错/警告、目标或HEX设置异常、LCD初始化挂起、`diag_stage`不推进或出现未知中断/复位 |
| 立即停止 | 过流/异味/异常发热、串站风险、针脚短路、屏幕/探针供电不符、需要格式化/擦卡、要求开启网络或要求下载R2候选 |

该工程不接 Air、R2控制、可信锚或S1补传；诊断结果不代表整机功能或R2实板验收通过。

## 本轮记录

本机ARMCC5临时构建AXF已通过，无警告；没有保留AXF/HEX。另用ELF解析核对向量：MSP `0x20020000`，Reset `0x0802023D`，SysTick及USART2向量均指向APP区。ROM 9,652 B，main→LCD显示路径最大已知栈深384 B，另有HAL/中断未知项。Keil工程配置 `CreateHexFile=0`、ST-Link设置保留；UV4启动被Windows WinError740阻拦，Keil Rebuild尚未运行。工程源清单、构建日志、map和stack报告见同目录及 `验证记录/第七轮_CN4离线首测_20261217/`。无用户实板数据，本轮未启动网络、未接硬件、未烧录、未操作TF卡。

> **02 背光修正：** 初版 PD12 一直为高（背光关闭）；新版在 LCD 初始化后拉低。ARMCC5 临时链接通过（ROM 9,660 B），尚未实板复验。请对本工程 Rebuild 后用 ST-Link Download，确认写入和 Verify 成功，按板上 RST；以 `A3 CN4 OFFLINE 02` 确认运行的是新版。不要整片擦除。
