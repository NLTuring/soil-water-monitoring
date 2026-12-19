# Station A3｜r1 实板与 R2 本机联调

**2026-12-16：实板继续使用 r1，不需要换固件。** 第六轮用户实测确认 21:57 触发定时四拍，约每 7 秒一张。该间隔为当次观察值。第七、八轮目前是虚构站实验代码，参见[给上云端的 20 项回复](../../../第七八轮_设备端接口确认回复.md)和[本机证据](../../../验证记录/A3_R2_隔离联调_20261216/)。联调时不用串口，不接真实 TF 或真实站点。实验格式 A3S2 与 r1 的 A3S1 存在单向迁移限制。不要将正式卡交给实验程序，勿将 R2 加入 r1 的构建清单。

## R2 第五次隔离验证，仅无监听入口

[共同接口第 7 节](../../../整机联调方案与端云接口.md) · [第五次设备端回复](../../../第七八轮_设备端第五次联调回复.md) · [本轮记录](../../../验证记录/A3_R2_第五次联调_20261216/) · [V1182 条件](R2/V1182_实测准备.md)

Windows、VS 2022 x64 C 工具链、Node v26.13.1、Python 3.11、ARMCC5 及现有 Bridge 和 ws-monitor 依赖。只用公开虚构身份、内存或临时实验库、模拟 RAM FAT32 与本地文件。`media_v1.cmd`、`v1182_device.mjs`、`r2-loopback`、`v1182-echo`、`startLab` 和整目录云端套件会涉及监听，本轮不运行。不要接真实 TF、串口或正式站点。每步检查退出码及 PASS，失败保留原始输出。

### 1. 先检查设备是否消费了 v

```powershell
Set-Location -LiteralPath 'C:\Users\17922\Documents\PROJECT\水土信息检测系统\固件\F407_HSI_Validation\StationA3'
node --version
foreach ($name in 'gnss_selection','gnss_vectors','gnss_reservation','gnss_offline','gnss_permit_device','gnss_permit_wire') {
    node --permission '--allow-fs-read=*' ".\Tests\$name.mjs"
    if ($LASTEXITCODE -ne 0) { throw "定位模型失败 $name" }
}
```

- `gnss_selection` 预期 13/13。只有 Q 证明时仍不得下发已迁移站的新 L。含精确 V/v 序号的确认丢失、迟到或错误时也不放行。恢复旧许可 `464` 不要求新动作先就绪，原 L 发送审计仍为 1。新增 28 B 确认仅存在于这个模型。
- `gnss_vectors` 逐字节校验云端第四次 25 帧原密文和 6 组 368 B 摘要。原始 e 仅含原因 7，其余值用公开映射独立生成。`gnss_permit_device` 仍应 25/25，`gnss_permit_wire` 应见 11 原因、54 原帧和 54 次重放。完整克隆和独立最新代次无法仅靠卡上记录证明。
- `gnss_offline` 检查 26 原帧及 26 次重放、同秒和未来时间。两点乱序时 `latest` 为 01:00:09 UTC，`lastFix` 保持 01:10:09 UTC。生产仍为旧逻辑。

### 2. 检查固件 C 向量、受理核读和掉电恢复

```powershell
foreach ($name in 'gnss_vectors','gnss_persistence') {
    & ".\Tests\$name.cmd"
    if ($LASTEXITCODE -ne 0) { throw "C 端定位验证失败 $name" }
}
```

1. `gnss_vectors.cmd` 预期上行编码 10/10，下行解码 15/15，另有 11 条合成 e，G2.1 公开载荷 54/54 和几何边界 52/52。这里只核对已有 C 通用编解码及定位算法。
2. `gnss_persistence.cmd` 中 `REAL` 行来自 R2 代码和模拟外设。核读至截止或其他异常共 7 类，`calls=0`，重挂为 INTERRUPTED 459。正常 29999 ms 受理只启动一次，首次到达 30000 ms 则 EXPIRED。不要把 `459` 当成已接入许可后的编号。
3. `MODEL` 行使用另建的实验映射，`459 → 464`。追加和新段共 27 个注入点，19 个锁定、8 个恢复中断，均未调用或报受理。`REAL mixed reader` 是预期的混用反例，旧读者忽略实验 GP 文件，会以本地号 460 再启动。不能把该双文件实验投入真实卷。`LIMIT` 说明可信外部记录和真实掉电尚未验证。

### 3. 检查照片接收与游标

保留 `验证记录/云端_R2_第四次联调_20261216/` 的两个 JSON、第三次的 `photo-receipt-vectors.json` 与最初公开的 `vectors/photo-91.jpg`。在同一目录执行。

```powershell
.\Tests\photo_receipt.cmd
if ($LASTEXITCODE -ne 0) { throw '离线照片接收或游标验证失败' }
```

- 先看第三次原图 453/483/487/528 B，继续保留 1947 个完整正文切点、3894 次截断拒绝、58 个异常正文和三处截短。再看第四次 32 份最大宽度样本，包含四种来源、200/202 和四类操作。每种预算应见 `10560 split points`，远程终态切点 1969 已含在该数内。占位摘要不用于保存游标。
- 每种预算应见 28 条 `PASS HTTP`，游标均 90，重挂仍为 90。只允许精确的 `404 upload_not_found` 回同身份 init。另看 `DRAIN` 对应的 2048 B 有界丢弃、HTTP 分块拒绝、断流重建、2000 ms 延期、2001 ms 放行、来源和授权变化后阻断。正确原图只提交一次到 91。
- 每种预算各出现一行 `PASS offline receipt fixture`。`V1Rx_*` 输入为模拟传输事件，尚无真实 V1182 AT 驱动或 HTTPS 证书实测。

### 4. 只复验云端本轮新增的 34 项

前 29 项不给 Node 网络权限。另 5 项使用临时文件、同步和工作线程，直接导入内存请求测试并禁止主进程常用网络调用。不要改为执行服务入口或整个测试目录。

```powershell
$peer = '..\..\..\云端服务器\ws-monitor\test'
node --permission '--allow-fs-read=*' '--allow-fs-write=*' --test --test-isolation=none --test-reporter=spec "$peer\gnss-wire-model.test.js" "$peer\gnss-observation.test.js" "$peer\location-recovery.test.js" "$peer\photo-response.test.js"
if ($LASTEXITCODE -ne 0) { throw '云端禁网专项失败' }
node .\Tests\photo_resume_offline.mjs
if ($LASTEXITCODE -ne 0) { throw '旧图授权及内存请求测试失败' }
```

## R2 在电脑上复跑

在 Windows PowerShell 中使用现有 VS 2022、Python 3.11、Node.js 24+、Bridge 与 ws-monitor 本机依赖，以及原 ARMCC5。无需输入账号或密钥。每条命令成功后再运行下一条。

```powershell
Set-Location -LiteralPath 'C:\Users\17922\Documents\PROJECT\水土信息检测系统\固件\F407_HSI_Validation\StationA3'
foreach ($test in 'trajectory','control_v1','mixed_v1','photo_v1','gps','camera') {
    & ".\Tests\$test.cmd"
    if ($LASTEXITCODE -ne 0) { throw "主机验证失败 $test" }
}
python -I -B -X utf8 .\Tests\r2_arm.py
if ($LASTEXITCODE -ne 0) { throw 'ARMCC5 实验链接失败' }
python -I -B -X utf8 .\Tests\check_release.py
if ($LASTEXITCODE -ne 0) { throw 'r1 发布核验失败' }
```

| 入口 | 正常结果与边界 |
|---|---|
| `trajectory.cmd` | 旧 36/36，14 条 C 上行逐字节一致。另验 `ActionControl.next()` 三次探测只发一次四拍、旧终态先查、UNKNOWN 占位、换会话与空库。 |
| `control_v1.cmd` | C 与独立 Node 对端通过管道交换 rc1 帧，5 条固定向量一致。查版本冲突、重发、16 条历史、四拍中断后继续、GNSS 中断和坏页停控。使用 RAM FAT32，设备动作由模拟硬件提供。 |
| `mixed_v1.cmd` | 模拟控制服务不回 B。原 S1 仍可离线补传、38/40 后只补 7、39 两个槽，动态 36+6+6 和定位回执仍通过。 |
| `photo_v1.cmd` | 只测 `R2/photo_v1.c` 的 init、chunk、status、complete，以及超时、错图、摘要、游标。110,204 B 合成数据共 110 块，末块 332 B。无真实 HTTP 请求。 |
| `r2.cmd`、`bridge.test.mjs` | 仅历史参考，本轮不运行。原型分支 `R2/a3_link.c` 的旧 47 B S 和 MQTT J/P；虚构站可解码 JPEG 恢复、回读、旧原型回归。不要与 `R2/control_v1.c` 一同链接。 |
| `r2_arm.py` | 读取原 Keil 清单，使用 `R2/app_config.h` 虚构站，在临时目录按原分区链接 rc1。强制保留图片核心、解析器和接收状态机。768/1024 B 对照分别余 CCM 21552/21296 B，ROM 112816 B。接收结束调用深度 128 B，提交路径 2516 B 加未知项，整机 3356 B 加未知路径，0 警告。无 HTTPS 驱动和 R2 HEX。 |
| `check_release.py` | 核对 r1 的 ST-Link 下载与调试、向量和 274 项清单，原 HEX 指纹前缀 `D9386FA0BA69`。 |

若任一项出现 `Assertion failed`、`Traceback`、工具报错或缺少结束 PASS，保留该阶段输出。不要以普通 `build.ps1` 代替 R2 复验，它只构建 r1 并写入原 Release。R2 已在本机完成媒体双标记、来源记录和回环测试。双方已确认只读 Q 就绪条件。真实联调仍需确认跨卡身份恢复、GNSS 许可与离线方式，核实 V1182 的 HTTPS 能力并准备获授权的隔离入口。

## r1 台架版与 A2 验收记录

2026-12-15，北京时间。**第三轮动态改期、第五轮本地拍照和相册实板通过。第四轮 GNSS 因室内条件暂缓，下一次到室外再测。** 沿用 r1，无需重刷或补拍。若主页已经恢复 `30S / 20M`，直接保持；若仍是 `10S / 1M`，按下方改期步骤第 4 步恢复。第 2 节仅为 A2 专项复核参考。禁止公开 HEX、AXF、私密配置、完整构建目录、账号、密钥或未脱敏日志。

- [第三轮网站批次截图](../../../验证记录/A3实板_20261215/dynamic_batches/A3_10s_1min.png)中，`dc8205b0` 连续 7 批各 6/6 已存且有效，未校时均为 0。相邻批次首次接收间隔 60～61 秒。前面的 15 条和 1 条短批也已收齐。
- [第五轮 TF PHOTOS 实拍](../../../验证记录/A3实板_20261215/213254/IMG_20261215_213254.jpg)显示 **160×120 彩色缩略图**，由亮度和色度转换为 RGB565。用户确认单拍、TF 读取、彩色显示和连续四张正常，要求保留现有效果。图中 `1F098E60 SHOT 1` 为 110,204 B，`CRC OK`。本轮未取得相机原始 JPEG 文件，未验图片上云。

## 第三至五轮｜操作参考

本轮用触摸，保持正常使用的同站 TF 卡和真实探针。不要用分叉的备份卡联网。仅当本站允许这段高频真实读数进入历史时才在线改期；离线试验记录也会在联网后补传，模拟数据只用电脑内存卡和虚构站。照片中 `O36` 为当时未封的 36 条，当前按实时 O 数判断。`Q0` 表示已封待传队列为空。以下不需要按 `UPLOAD NOW`，也不用开串口。

### 1. 先在当前接线上改周期，约 3 分钟

1. 记下 `DEVICE HEALTH` 的 BOOT 和主页的 SEQ、TF SAVED、Q、O。确认 RTC、RS485 OK、RAM 0、LOST 0，联网观察时等 `S1 READY Q0`。若恰好接近满 40 条且想保留这批完整记录，可等自然封批和确认完成再改。
2. 点主页时间区进 `SETTINGS → UPLOAD EVERY`。`CHANGE STEP` 切换到 10 分钟，20 分钟按两次 `MINUS` 会限制在最小值 1 分钟。确认 `1 MIN` 后点 `SAVE`。再进 `SAMPLE EVERY`，步长选 10 秒，从 30 秒按两次 `MINUS` 到 `10 S`，点 `SAVE`。两次各看 `SETTINGS SAVED`。`BUSY TRY AGAIN` 等下一次保存完再试；`SAVE FAILED` 不视为生效，先看 TF 和 `POWER AND SYNC` 的状态，不要连续写入。
3. 返回主页确认 `RTC 10S / 1M`。每次实际改变周期会重置上传窗口、请求封存原有未封尾记录，已经冻结的旧批保持身份和总数。两次操作之间若又采样，可能再产生短批。**从最后一次保存成功开始计时**，运行约 2 分 30 秒，期间不手动上传、不复位。SEQ、TF SAVED 应每约 10 秒各加 1；每个完整 60 秒窗口通常 6 条，第一条到第六条相隔约 50 秒。发送和回执会再用几秒，弱网按批号跟踪。正常见 `ACK 6/6 V6`、队列回到 Q0；不能用同一条 ACK 停留时间判断有几批。网页刷新「历史与批次」，以两个不同新批号、各 6/6 有效、序号连续为准。不要用按 30 秒写的 `a2_audit.py` 间隔判据或 `compare_batch.py --window` 评价改期窗口。
4. 先将 `SAMPLE EVERY` 恢复 30 秒，再将 `UPLOAD EVERY` 恢复 20 分钟。可用步长 10 秒从 10 加两次到 30；上传从 1 分钟用步长 10 加两次到 21，再切回步长 1 减一次到 20。每次点 `SAVE`，核对主页 `30S / 20M`。过渡短批正常。拍一张周期页或主页及网站两批即可。若要检查复位保持，可和接相机前的断电合并；先结束定位并确认结果已到站，保持同卡，重新上电检查恢复值并按需校时。

### 2. GNSS 现场重定位

信号板放在天空开阔处，GNSS 陶瓷天线面朝天，远离金属遮挡，保持 LTE 天线连接。r1 在联网时会自动把定位样本和结果发送到本站，可能更新地图。只在允许记录真实位置的地方操作。无需向聊天公开精确坐标。

- 主页标题 → `LOCATION → LOCATE NOW` 只点一次。`GNSS REQUESTED` 表示已受理。`SEARCH` 最多约 10 分钟等首次 3D 定位；进入 `SAMPLING` 后另有 120 秒采样，12 个时隙至少 6 个有效才计算代表点。屏灭可轻触唤醒，等待期间不复位。`FIX` 只确认本地成功，在站点详情核对这次新的事件时间/任务号后才能确认上云。不要用旧地图点或土壤 ACK 代替。
- `NO FIX`、`TIMEOUT`、`AIR ERR`、`OFF WARN` 分别记录。`LAST FIX THIS BOOT` 可能保留上次坐标。未确认定位帧仅在 RAM 中，勿立刻断电。需要验证重复定位时，等首次结果已到站，再请求一次核对任务号不同。详见 [GPS.md](GPS.md)。

### 3. OV5640 单张 → 相册 → 四张

- 相机已正确接好时不用为测试重启。若未装，等定位结束、上传回执和 TF 写入结束、RAM 0，再断开 12 V 和 USB、ST-Link 等反供路径。按 J1/J2 已验证的方向接底板 U27，核对 3.3 V/GND 和防错方向，勿按连接器相同脚号直连，勿热插拔。PB6/PB7 不接 CH340，PA0/PA1 留给 Air。重新供电后若 `TIME UNSET`，先按当前北京时间校时。避开 08:00/16:00 默认定时任务，拍一张不含个人信息的静物。
- 主页标题 → `CAMERA → TAKE ONE` 点一次。`PHOTO REQUESTED` 是入队，等待 `SAVED`，期间可能显示 `AE/AWB`、`FRAME`、`SAVE`、`VERIFY`。`RETRY QS` 为自动调整压缩，`RETRY PHOTO` 表示重试等待，不再追加请求。`NO OV5640`、`DMA ERR`、`TOO LARGE`、`TF ...` 等错误先记原文。
- `TF PHOTOS` 看本次新图的组号、拍摄时刻、字节数、缩略图及 `CRC OK`。单张正常再点一次 `TAKE FOUR`。逐张翻 `OLDER PHOTO`，同组应看到 `SHOT 1–4`，没有云台时是同一方向。结束后复查 `DEVICE HEALTH`。保存原图时断电后复制完整 `W3PHOTO` 目录；用电脑打开新 JPG，检查 1280×960、方向和完整性。屏幕 CRC 和缩略图不能证明整张原图清晰。r1 图片只存 TF，不会出现在网站相册。

[本轮主机验证输出](../../../验证记录/A3实板_20261215/A3_r1_dynamic_host.log)含旧尾 36 条在途改期、两个 6 条批次、恢复 30 秒/20 分钟及重挂、定位模拟回执与 1+4 张合成帧。独立 GNSS 和相机模拟另跑；不替代本轮实板验收。

## A3 第二轮｜校时、显示设置、自动息屏和复位保持

1. 沿用已连接的真实探针和同站正常使用的卡，保持 30 秒采集、20 分钟上传，不点 `UPLOAD NOW`。若卡是离线试验用的历史复制卡，先停止联网试验，不让两张分叉卡交替上传。以下用触摸操作即可。照片下方标 `PA0 / PE8 / PC13` 的按键与 r1 读取的屏幕板 `PE10 / PE11 / PD11` 不同，尤其不要按 PA0，UART4 正在使用该脚。
2. 点主页时间区 → `SET CLOCK`，用 `NEXT FIELD` 和 `MINUS / PLUS` 输入当前北京时间，点底部 `SET CLOCK`。回主页核对时刻和 `RTC`，等一次新采样，进 `TF HISTORY → FIND RECORD / TIME → LATEST` 核查新样本有日期、之前的未校时记录仍为 `UNSET`。若显示 `SOFT`，保留照片，不能据此判定 RTC 已正常工作。
3. 进入 `SETTINGS → DISPLAY`，先记原值。若当前为默认值，在 `BRIGHTNESS` 用步长 10 按两次 `MINUS` 到 60%，点 `SAVE`；在 `SCREEN OFF` 点 `CHANGE STEP` 选 60 秒，从 120 秒减到 60 秒，点 `SAVE`。两次各确认 `SETTINGS SAVED`。若遇 `BUSY TRY AGAIN`，等本次写卡结束再试。单改这两项不会触发封批。
4. 回主页拍下 SEQ 和 TF SAVED。保持无操作等约 60 秒自动熄屏，**从屏灭时再计 70 秒**。轻触一次应只回到主页，第二次触摸才操作。对比熄屏前最后可见计数，唤醒后两项应至少各增 2；若从返回主页的照片算起，约 130 秒内通常会增 4～5。拍唤醒主页和 `POWER AND SYNC → DEVICE HEALTH`，查看 MISSED、LOST、RX OVF、UART ERR 是否仍为 0。记下 BOOT，峰值只在同一次启动内比较。
5. 先保存诊断照片。若正在等自然整批，等该批回执结束后再复位。若已拍过或不需要复验可跳过。确认 RAM 0、Q0、保存和回执写入已结束，避开下一次采集，保持供电、同卡按一次核心板 RST。开机直接进 `DISPLAY`，检查仍为 60% 和 60 秒，记录 `PREV` 和时钟状态。重启会封存旧尾，可能出现短批；这只验证复位保持。按需恢复原值。

## A3 首轮：离线 3～5 分钟，不等 20 分钟

1. 有 A2 在运行时先确认 RAM 为 0、无写卡或更新回执，断电并排除 USB、串口反供。保留原卡、同一时点的 W2LOG 与 W2ACK 备份和原 A2 HEX。首次用备用 FAT16/32 测试卡，原卡留在板外；不格式化、不清卡。若备用卡是同站历史完整副本，**只作离线查阅**，不能再接到生产站。不要带电换卡或用分叉的历史副本参与补传。
2. 拔掉 PB6/PB7 的 CH340，先不接 Air 和相机。保留 CN4 探针、叠装屏、ST-Link/SWD，台式 12.0 V 只接底板 P1。按 4.1 用 STM32CubeProgrammer 的 ST-LINK → SWD 连接，选择 `Release/F407_Station_A3.hex`，勾选写后校验，按 HEX 自带地址写入，不整片擦除。校验成功后断开编程连接，按 RST 启动。使用已核验的完整 HEX，无需先重新编译。仅适用于原 A2 实验板。
3. 首屏应为 `A3 SOIL`。约 3 秒后首采，默认每 30 秒一次。观察 `RS485 OK`、`SEQ`、`TF SAVED`、`RAM 0 LOST 0`。无 Air 不要求 READY；完全掉电后 `TIME UNSET` 正常。先拍主页，不点 `UPLOAD NOW`，不改采集和上传周期。
4. 点主页数据区查本轮最新样本和 `OLDER`。如有同站历史副本，点 `FIND RECORD / TIME → BY DATE AND TIME`，输入北京时间 `2026-12-15 16:06:56`，点 `FIND BY TIME`。应为 `35740E05/70`、16.5 ℃、0.0%、EC 0、pH 9.0；`OLDER` 一条应为 `/69`、16:06:26、16.7 ℃。这是查询上限，不要在 `SET CLOCK` 输入这个历史时间。若是空白测试卡，只查至少两条本轮记录即可。
5. 在主页记下 SEQ 和 TF SAVED，按**屏幕板** K1 手动息屏，等约 70 秒，K2 唤醒。首击只唤醒，两项应至少各增 2，RAM、LOST 应为 0。点主页网络区 → `DEVICE HEALTH`，拍诊断页；首轮请保留主页、历史、诊断三张照片。`MISSED`、`LOST`、`RX OVF`、`UART ERR` 应为 0。若首屏不亮、卡报错或反复重启，先停在该步，保留现象或校验信息，不要反复重刷或清卡。

**本次副本对照（不是 A3 实板结果）**：用户两页批次截图的 16 批共 440 条均已存、有效，未校时 363 条，逐批汇总与 TF 一致。16:18:38 副本另有 23 条未封。将这份副本装入内存 FAT32 回放，A3 全部 463 个历史偏移可读，首次恢复 `PREV 23 OK`、离线封尾后 `Q1`，重挂仍是一批。只有完全相同快照才预期这组数字，空白卡首启 `PREV NONE`。另见原 A2 的 `35740E05/5–70`：设备毫秒计时差 1,950 秒，RTC 差 1,972 秒。后续校时窗口以独立时钟对照，不能据此判定某一路时钟故障。

## 1. 已经确认什么

- A1：用户导出的 4 段实卡共 44 条（4、14、22、4），段内 30 秒，CRC、序号、探针状态通过。全部 UTC=0，按键复位读回不等于完全掉电。
- A2：以[总日志「当前任务与下一步」](../../../水土信息检测系统验证日志.md)的 12 月 15 日补记为准。上云端记录截至 12:22:36 三次启动、6 批 102 条已存且有效、无批内缺项或冲突。前两轮 `4bc7eaed` 5 条、`6d2fa508` 17 条已补入；`f611c666` 的 1–3、4–40、41–80 分成 3、37、40 条。`ACK 37/37 V37` 对应中间一批，不能用当前 SEQ 47 减 37 判漏 10 条。第 47 条已随后一批入库，16.6 ℃、0.0%、0 µS/cm、pH 9.0。该结果来自项目实测交接，本轮设备端未登录正式库。旧 [NO CAP](../../../验证记录/A2实板_20261214/NET_NO_CAP.md) 是发布前状态，**不重做原卡首轮补传，不要求重新部署**。
- `6d2fa508` 序号 1–6 未校时；7、8、9 的北京时间分别是 2026-12-14 22:57:10、22:57:40、22:58:10。`f611c666` 前 40 条的 39 个相邻间隔为 30,000 ms，但未校时。还缺同一自然批 40 条均有时标、彻底掉电后待传恢复、运行中断网重连只补缺项、TF 与网站及 A3 屏幕逐条比对。已完成的 S2 电路和 TF 专项不重测。

## 2. 原 A2：用一次离线窗口合并验证 A1 余项和断电恢复

本节是 A2 复核参考，已收到网页批次截图及原卡电脑副本。按用户最新决定，直接进入 A3 首测，不要求再跑 A2 长测。若后续单独复核掉电恢复或完整时标窗口，再参考下列步骤。

### 2.1 安全准备

1. 若 A2 正在运行，先开串口保存完整文本，发 `S` 加回车，等 `tf=OK`、`queued=0`，确认不在写卡、封批或更新 ACK；如正在补传先等完成。不要为了查看状态发 `U`。需中断接线时，先关底板电源，消除 USB、ST-Link 和串口反向供电，不带电插拔卡、SIM、天线或板间线。
2. 沿用原 [StationA2 工程](../StationA2/MDK-ARM/F407_Station_A2.uvprojx) 和 `StationA2/Release/F407_Station_A2.hex`，在测板不必重新下载。原 HEX SHA-256 前缀 `C1720E7E7AC3`。保留整卡，尤其 `WSLOG`、`W2LOG`、`W2ACK`。有存量数据时先在完全断电后复制备份；若发现有 `W2LOG` 而缺少 `W2ACK`，停在此处，不启动重组，不删文件。
3. F407 Core V2.0、叠装屏和固定的 FFC、CN4 原探针接线（1–4 棕黄黑蓝，地址 1、4800 8N1）、原 FAT16/32 卡。摄像头断开。用原台式电源 **12.0 V 只接底板 P1**，不要并接太阳能、不要给 Air 直接接 12 V。做离线窗口时，在整机断电状态下拔下底板 CN1 到信号板 CN2 的整条线，Air USB 也断开；不靠拔天线制造断网。若只做在线长测则保留 CN1，接好 RF1 天线、有效 SIM；PA0/PA1 只给 Air。
4. **仅 A2**：3.3 V 逻辑 CH340 的 RXD→PB6、TXD→PB7、GND 共地，不接 VCC。115200、8N1、无流控、文本模式，末尾 CR 或 CRLF。串口助手与 PowerShell 校时脚本不能同时占用同一端口。先打开记录，再给板上电。

### 2.2 校时与取一整批

用 PowerShell 生成当前北京时间命令，在串口助手中立即粘贴结果并回车。`-Preview` 不打开串口：

```powershell
$root = 'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
$fw = Join-Path $root '固件\F407_HSI_Validation'
[IO.Ports.SerialPort]::GetPortNames()
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$fw\Station\Sync-Time.ps1" -Preview
```

也可以先关闭串口助手，确认电脑时间正确，改成上面查到的实际 COM 号，执行自动校时，保存脚本输出，随后重新打开助手继续记录：

```powershell
$port = 'COM5'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$fw\Station\Sync-Time.ps1" -Port $port
```

- 发 `S` 回车，`[STATUS] ... RTC tf=OK ... queued=0 dropped=0 missed=0 skip=0`，日期与北京时间相符。`SOFT` 表示临时时钟，不能替代 RTC 验收。完全断电后 VBAT 也会掉电，**新启动允许先 UNSET，必须重新校时**，不能倒填旧记录。
- 首采通常在初始化约 3 秒后。**20 分钟按开机节拍，不按墙上时钟的整点，也不会因 `TIME` 或 `U` 重新起算**。若首条已带有效时间，直接连续采到第 40 条并等自动 `[SEAL]`。若本轮前几条仍为 UNSET，任选其一：保持供电等下一完整自然批；或在 `RTC` 已稳定、保存完毕、RAM 为 0 且未写卡时只按一次 RST，保留 12 V，确认重启仍为 RTC、`/1` 已有时间后再跑一批。若复位后没有 RTC，保留日志，改为校时后等下一自然批，不反复复位。按键复位不是下节的断电证据。
- 连续运行，**目标窗口不要发 `U`**。40 个时刻首末相隔约 19 分 30 秒；自动封批约在窗口开始后 20 分钟。记录启动号、首末 `seq/utc/ms`、`[SEAL] pending=N full=0`。离线时网络非 READY、Q 增加是预期；不要强求恰好 Q1，旧短批也可能在队列中。保存串口，发 `R` 回车取最近读回，发 `S` 看当前 RAM、错误和待传数，拍屏。

### 2.3 完全掉电，再联网恢复

1. 确认至少有一个**已封但未发**批次，最后一条已有 `[SAVED]`、`R` 读回、RAM 为 0，避开写卡、封批和下次采样。记录最后开机号及序号；若封批之后又采到新样本，以真正最后一条为准。
2. 关 12 V，断开 USB、ST-Link、CH340 信号及其他可能反供路径，确认整板失电。保留关停/上电时间和操作说明。不要进行写入中断电破坏试验。断电接回 CN1→CN2、SIM 和 RF1 天线，保持原卡。先准备接收日志，再恢复供电。若串口可能反供，用能可靠隔离的接法，不能用仅按 RST 的照片代替断电过程。
3. 看 `[PREV]` 的旧 boot/seq 是否吻合，注意启动会自动封存上轮未封尾巴。给新启动重新校时，不改旧时间。等 `[S1] READY`、各批 `stored=N/N valid=...`、`DONE` 或 `PROBE_LOW`，发 `S` 核实。首次预查 `0/N` 可以正常。`Q0` 或 `pending=0` 只指已封队列；`queued=0` 是 RAM 已清，不是卡上未封数。仅在明确需要补封短尾且 RAM=0 时发一次 `U` 加回车，或等下一自动窗口，不连续按。
4. 用原正式网页的「历史与批次」→「重新查询最新数据」，按原批号查，不用旧 `/api/readings` 接收顺序。目标自然批应 `40/40 V40`，无冲突无缺项，原时刻、四项和身份一致。`38/40 V38` 质量达 95% **仍需补两条**；`40/40 V37` 已入库完整但采集质量不足，不重发已存故障。PUBACK 不是入库回执。若长时间 NO CAP，保留从启动到最近一次 `S` 的日志，让上云端核对本次订阅、能力请求和下行，不默认为旧服。
5. 一次完全断电加重启验证的是**持久化和重启补传**，不等同运行中重连。原 A2 仅 `S/R/U/TIME`，不要发送旧 R8 的 `d`。受控漏 8/40 只在隔离站操作，见第 6 节。

## 3. 在电脑上逐条对账（无需在脚本里登录）

在 A2 断电、无反供后，使用读卡器把同一次快照的 `W2LOG`、`W2ACK` **整目录复制**到一个全新的电脑目录，例如 `D:\A2-copy`，两目录直接位于该目录下。不要将以下命令指向盘符根或实卡；不要把网页 JSON、桌面快捷方式混进这两个子目录。保留原件和其他文件。电脑副本可能包含设备标识，仅本地保存。

```powershell
$root = 'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
$a3 = Join-Path $root '固件\F407_HSI_Validation\StationA3'
$copy = 'D:\A2-copy'
python -I -B -X utf8 "$a3\Tests\a2_audit.py" $copy --first-run --check
$LASTEXITCODE
python -I -B -X utf8 "$a3\Tests\a2_audit.py" $copy --first-run
```

`--first-run` 用于保留了 12 月 14 日首测的原卡，校验 `4BC7EAED/5`、`6D2FA508/1–9` 和首个 4 条短批。别的卡去掉此参数。`--check` 省略逐条值。`pending` 是已封待补批数，`unsealed` 是未封条数；`stored/valid` 是本地累计位图推得的数量。返回 0 仅表示副本所见数据无时序及结构异常、本地位齐且读数有效，**允许 UTC=0**；1 为缺证、损坏、冲突或时序异常；2 参数错误；3 仍有未封、待补或故障。可恢复的单副本损坏也需复核。脚本的间隔判据专用于原 A2 30 秒，不用于判定修改过采样周期的 A3。无法靠副本排除被整段移走的尾文件。

使用已登录的本站浏览器和[网站手册](../../../云端服务器/ws-monitor/README_P2P3多站点网页.md)中的原有访问方式。把地址栏同一站的 `/history` 改为 `/api/history?device=本站编号&batch=16位小写批号&limit=40`，不要带时间筛选。`device` 从原页面取，批号从工具 `batch=` 或网页批次表取。将响应原文保存为 UTF-8 JSON，例如 `D:\A2-copy\window.json`，不要保存登录信息、HTML 或浏览器网络归档。

```powershell
python -I -B -X utf8 "$a3\Tests\compare_batch.py" $copy "$copy\window.json" --window
$LASTEXITCODE
```

`MATCH` 且退出码为 0 表示所给批次的站点、批号、时隙、启动号、序号、开机毫秒、原采集时间、四项、故障与确认位图一致。`--window` 另查同启动 40 条有效、有时标，逐对 30 秒（单调间隔容差 ±1.5 秒、UTC 增量容差 ±1 秒）；仍要人工核对绝对日期与串口 `RTC`。核短批或未校时批时去掉 `--window`。卡上未校时 UTC=0 对应网页 `sampled_at=null`、`time_valid=0`，不能拿接收时刻代替。只比所给批次，不表示整站或屏幕已经通过。

## 4. A3 r1 实板操作（A2 证据保存之后）

### 4.1 更换条件与接线

1. 先留好原 A2 固件和卡副本。首次 A3 建议使用另一张**已备份、已有 FAT16/32 分区的空闲测试卡**，离线试屏幕。不得以格式化、删日志或只复制 `W2LOG` 来准备卡。需要核对已有历史时，使用同站、同一时点的完整备份副本，离线查阅；不要将两个同身份设备或两张已分叉的卡并行联网。更换程序不会让卡回到旧状态。
2. 断电，**从 PB6/PB7 拔掉 CH340，PA0/PA1 也不要接串口助手**。A3 使用 PB6/PB7 做相机 D5/VSYNC，UART4 PA0/PA1 给 Air，USART2 PA2/PA3、PD4 给探针。A3 没有 A2 串口控制台，没串口文字不是启动失败。叠装屏 K1=PE10、K2=PE11、K3=PD11；不要用 PA0 上的其他按键。接好屏、探针、测试卡；首轮可先不装相机、不接 Air。台式 12 V 只进 P1。默认每天北京时间 08:00、16:00 各排 4 张本地拍照任务，未校时不执行；没装相机时避开这两分钟或在设置中移除对应时间，勿把相机错误当成采集失败。
3. 仅在用户决定进入 A3 后，用 ST-Link/SWD，确认目标为 F407VE、Flash 512 KiB，使用 `StationA3\Release\F407_Station_A3.hex` 完整 HEX，或打开 [A3 Keil 工程](MDK-ARM/F407_Station_A3.uvprojx)。下载和调试均保持 ST-Link；用 HEX 自带地址、写后校验，不选整片擦除。`0x08000000` 仅 16 B 实验入口，`0x08010000–0x0801FFFF` 无镜像，应用/VTOR `0x08020000`，不是量产 Bootloader。不得用于已有正式引导器的设备。回退使用原 A2 完整 HEX，先断电拆相机再恢复 A2 的 PB6/PB7；回退不删除卡文件。

### 4.2 业务页面与验收顺序

| 操作 | 正常结果与留证 |
|---|---|
| 主页 | 显示日期时间或 `TIME UNSET`、时钟和周期、RS485、SEQ、温湿度、EC/pH、TF、RAM/LOST、PREV 或异常、联网及最近 ACK。`Q` 是待传批数，`O`（字母 O）是本次成功封批后新增的未封计数；队列满看 `OPEN +`，不可推断为零。拍首屏。 |
| 操作键 | 触摸标题或主页 K2/K3 进菜单，K1 返回、主页 K1 手动息屏；K2 下一项、K3 确认、长按 K3 约 0.8 秒返回。点标题返回。主页点时间、数据、网络区可直达设置、历史、电源与同步。 |
| 校时 | `SETTINGS → SET CLOCK`，按北京时间用 `NEXT FIELD / MINUS / PLUS` 改年月日时分秒，点 `SET CLOCK`；确认 `TIME SET`、真实日期和 `RTC`。若 `SOFT` 记为软件时钟。 |
| 查 TF | `TF HISTORY → FIND RECORD / TIME`。`BY RECORD` 用逆序偏移，0 最新；`BY DATE AND TIME` 查不晚于指定北京时间的已校时记录，第一项可到当日 23:59:59，不改 RTC。`LATEST` 清筛选。`JUMP BY` 改步长，`OLDER`、`NEWER / REFRESH` 前后翻。用原批次末条时刻作上限，逐条核对 boot/seq、时间和四项；时钟回拨时按实际写入逆序，不保证按绝对时钟排序。未校时走记录查询；`UNSET` 保留开机毫秒，故障显示 `PROBE ERROR`，不是正常 0。保存首/中/末屏，逐条核验可录连续翻页视频。 |
| 息屏与亮度 | `SETTINGS → DISPLAY → BRIGHTNESS / SCREEN OFF`。改值点 `SAVE`；亮度 5–100%，超时 15–3600 秒，默认 80%/120 秒。取消应回滚预览。无操作息屏，等至少两个采样周期，逐次测试触摸和三键唤醒，首击只唤醒；检查 SEQ、TF SAVED 继续增加且无 MISS、LOST。 |
| 参数 | `SAMPLE EVERY` 10–3600 秒、`UPLOAD EVERY` 1–120 分钟，默认 30 秒/20 分钟。按第三轮步骤用真实探针试 10 秒/1 分钟，完整窗口通常 6 条。确认两批后恢复 30 秒/20 分钟，勿将离线试验副本混入正式数据。`BUSY TRY AGAIN` 等本次采样写完，`CHANGED REOPEN` 重开页面，`SAVE FAILED` 不视为生效。配置保存在同一张卡 `W3STATE`，不是片内掉电保持。修改周期会请求封旧尾，已冻结批不重排。 |
| 诊断与上传 | `POWER AND SYNC → DEVICE HEALTH` 只读，记录启动号和本轮峰值。`LOCAL Vn` 是本地配置版本，不代表网站同步。`UPLOAD NOW` 是另一按钮，只有需要封短批时点一次；`SEAL REQUESTED` 是已受理，不等于入库。`BOARD INPUT` 是稳压后的输入，不是电池电量。 |

**在线步骤**：A3 离线验收产生的测试数据也可能在下次启动自动补传；不要将带合成、异常或试验读数的测试卡接入生产站。正式联网只用允许正常上报的同站卡和真实探针。断电接好 Air，确认没有另一台同身份设备，启动并校时。正常 20 分钟窗口中，先查历史和调亮度，再让屏幕自动熄灭跨过上传时刻。唤醒后拍 `Q/O`、最近 ACK、`DEVICE HEALTH`，用网页原批次及卡副本核查。出现 `ACK MISSING`、`DEVICE`、`READ_ACK`、`ROW_CHANGED`、`CFG ...` 时，保留整卡、拍照、停止反复操作，不清卡。TF 持续故障最多暂存 64 条 RAM，默认约 32 分钟，断电丢失；未恢复前不可将其记为保存成功。

`DEVICE HEALTH` 的 `LATE MS` 为请求相对计划的最大迟到，`SAVE MS` 含写卡、核读和可能的封批，`MOUNT MS` 含挂载恢复，`UI MS` 含单次界面处理，`AIR GAP MS` 为两次服务 Air 之间最大间隔，不是网络延迟。`MISSED`、`LOST`、`RX OVF`、`UART ERR` 应为 0。各峰值按启动累计，先拍基线再拍操作后；RX 环形缓冲 2048 B，在 115200 8N1 连续满速下约 178 ms 可满，不能把该数值当成安全保证。慢卡、目录遍历、启动重放和相册仍可阻塞，需看实际计数、卡文件与串口/网页证据。需要深入排查可在已连接的 ST-Link 调试环境看 `g_a3_events_written` 与 `g_a3_events` 最近 12 条事件，不靠暂停 CPU 验收节拍。

## 5. 软件复验和资源

在 Windows PowerShell 中执行。使用本机 MDK 5.39 / ARMCC 5.06u5、VS 2022、Python 3.11、Node 24+ 与现有依赖。构建命令只重建 A3，不下载硬件；若仅核验已有产物，从第二段开始。

```powershell
Set-Location -LiteralPath 'C:\Users\17922\Documents\PROJECT\水土信息检测系统\固件\F407_HSI_Validation\StationA3'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
if ($LASTEXITCODE -ne 0) { throw 'A3 构建失败，勿使用之前残留的 HEX' }
```

```powershell
Set-Location -LiteralPath 'C:\Users\17922\Documents\PROJECT\水土信息检测系统\固件\F407_HSI_Validation\StationA3'
python -I -B -X utf8 .\Tests\verify.py
if ($LASTEXITCODE -ne 0) { throw '检查 Release\A3_tests.log' }
Get-FileHash .\Release\F407_Station_A3.hex -Algorithm SHA256
```

- r1：[构建日志](Release/F407_Station_A3_build.log)、[本机测试](Release/A3_tests.log)、[原 A2 回归](Release/A2_baseline.log)、[分区](MDK-ARM/Station.sct)。ARMCC5 全量 0 错误 0 警告，ROM 91,264 B（含 16 B 入口），应用 91,248 B，末地址 `0x0803646F`，RW+ZI 164,160 B。相机普通 SRAM 108 KiB 含护栏，净 110,528 B，不能套用 J2 的 120 KiB；16 KiB 栈，另 4 KiB 未分配；CPU 数据 CCM 37,184/65,536 B，DMA 不可使用 CCM。调用图 2,180 B **另含未知路径**，不是实测栈峰值。SHA-256 `D9386FA0BA6994C7B31F92348EF0AA0EC81D5AA254317E74BF84819B7393E5D6`。
- 已验证 47 个源引用、274 项清单、ST-Link 调试与下载、SW-DP、512 KiB 算法、向量和分区。µVision 命令行独立重建被 Windows 740 拦截；**A3 未完成双构建逐地址一致性核对**。可由用户在常用 Keil 环境仅 `Rebuild`（不点 Download），再执行 `python -I -B -X utf8 .\Tests\verify.py --keil`。若 Keil 重写了工程选项，先确认仍为 ST-Link，再重跑命令行构建和校验，不绕过失败。
- A3 `verify.py` 共 8 组：整机、UI、相机、电源、GNSS、原卡工具、Bridge、发布。C 内存 FAT32→Python 互验 87 条、86 条已确认、Q0 仍有 1 条未封。虚构站 C 编码→本机正式 Store/内存 SQLite→C2 历史导出核对 40 条，错时间、错数值、重复时隙、冲突负例均被拦截。原 A2 单独回归含本机 MQTT 回环。均不替代实板。

## 6. 给上云端的隔离验收请求（无需改生产协议）

请另议隔离测试站、隔离 MQTT/SQLite、与生产不同的测试身份，禁用生产转发。设备端在双方确认后才准备相应隔离配置，**不能直接用当前本站 HEX 做丢包注入**。按[既有 S1 样例](../../../整机联调方案与端云接口.md)固定同批 40 条，第一轮让 slot 7、39 不入库，其他 38 条提交；查询回 `S1:ab12000700000001:40:38:38:7fffffff7f`（批号仅示例）。随后断开该隔离客户端，记录重新订阅、本站能力、重查和重发序列。只应补 7、39，再查 `S1:ab12000700000001:40:40:40:ffffffffff`；重复 3 条后唯一读数仍为 40，原 `boot_id/seq/sampled_at/uptime_ms`、四项不变。另测全存但仅 37 条有效，不重发故障。需要返回脱敏的逐条 slot 流水、位图及该批 `/api/history`；设备端保存同一时段板端证据、TF 副本和屏幕记录。现有 Bridge 只作隔离原型，A3 r1 不下发或接收未约定的控制协议，不宣称远程参数、图片上云、OTA 或整机长期稳定已验收。


## 第七轮 continued 初始记录（2026-12-16；已由2026-12-17复验更新）

当时仅完成虚构站、本机离线管道的部分检查；review 冷重挂夹具错误尚未修复。该段是历史状态，后续结果见下方 2026-12-17 记录及第七次回复。


## 2026-12-17 冷重挂和RAM历史基准完成

夹具根因已确认并修复：`review.mjs` 对所有错误场景都在重挂后无条件调用 `hello()`；REVIEW 错误已持久化且设备 `active=0` 时不可能再有会话握手。错误帧现在由实际已授权的会话收发；NUMBER_MISMATCH 由已知许可映射缺失触发，REVIEW 由已挂载策略代次变更触发 `e/REVIEW`。重挂按 STATS 检查错误码、n=464、high=104、starts=0，不调用 hello、不发新 L/G，也不消费假的响应。

完整命令 `python -I -B 固件/F407_HSI_Validation/StationA3/Tests/Next/review.py` 退出码 0：MSVC `/W3 /WX` 编译成功，Node 实际进程管道 10/10 场景、290 帧。两类错误的 main、PHOTO、POLL、CONFIG、MEDIA 探针全部通过。冷挂后拒绝 admit、locate、cancel 和 poll，NEXT 仍为空，原 UNKNOWN/未决状态及许可号保留；常规 Q(105) 的 UNKNOWN 对照在触发错误前校验为无 review，流程可继续建立原 L。正式输出 `continued/review-complete.log` 与 `review-complete.trace.json`。

此前未插桩RAM FAT32样本日志已保留为 `continued/history-benchmark-pre-instrument.log`，被下方插桩计数版替代；当前空间与I/O数字以最终技术回复和 `continued/history-benchmark.log` 为准。

为遵守 r1 冻结约束，共享 `StationA3/Src/a3_app.c` 已撤回本轮试验性编辑；暂停判断改放 `StationA3/R2/Next/a3_app.c` 专用包含副本，`Next/control.c` 仅包含该副本。r1 文件恢复原样。


### r1 冻结清单复核（2026-12-17）

执行者复核：共享 `StationA3/Src/a3_app.c` 门控已撤回，实跑 `python -I -B -X utf8 Tests/check_release.py` **274 项 PASS**，r1 HEX SHA-256 `D9386FA0BA6994C7B31F92348EF0AA0EC81D5AA254317E74BF84819B7393E5D6`，ST-Link 下载/调试配置通过。日志：`验证记录/A3_R2_第七次联调_20261216/continued/r1-check-release.log`。共享源码 SHA-256 `470038F090E68053135A15985774868D8BC4F809598149C882E6EC3407B17E95` 与 Release manifest 一致；R2 暂停逻辑位于 `R2/Next/a3_app.c`。


## R2 第七轮离线复现（Windows PowerShell）

以下只运行虚构站 `ws_dev_demo`、临时 SQLite、真实 Node 调度逻辑与 MSVC C 设备进程；输出写入新的隔离目录，不启监听、网络、生产库、真实卡或设备。需 Node、Python 3、VS2022 Community C++。

```powershell
Set-Location -LiteralPath 'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
$root = (Get-Location).Path
$out = Join-Path $env:TEMP ("a3-next-pipe-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $out | Out-Null
node --permission --allow-child-process=python --allow-fs-read="$root" --allow-fs-write="$env:TEMP" (Join-Path $root '云端服务器/ws-monitor/tools/r2-next-pipe.mjs') $out 2> (Join-Path $out 'build-and-scenarios.log')
if ($LASTEXITCODE -ne 0) { throw "C pipe failed: $LASTEXITCODE; inspect $out\build-and-scenarios.log" }
node --permission --allow-fs-read="$root" (Join-Path $root '固件/F407_HSI_Validation/StationA3/Tests/Next/pipe_audit.mjs') (Join-Path $out 'pipe.json')
if ($LASTEXITCODE -ne 0) { throw "pipe audit failed: $LASTEXITCODE; preserve $out" }
python -I -X utf8 (Join-Path $root '固件/F407_HSI_Validation/StationA3/Tests/Next/history7_run.py')
if ($LASTEXITCODE -ne 0) { throw "history7 model failed: $LASTEXITCODE" }
```

完整联跑输出应为 15 组、454 帧；audit 必须指向本次新建的 `pipe.json`。A3O1 字段级复算及 SHA 见 `验证记录/A3_R2_第七次联调_20261216/continued/A3O1-independent.txt`。新增 RAM FAT32 计数基准，复现命令：

```powershell
Set-Location -LiteralPath 'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
python -I -B -X utf8 '.\固件\F407_HSI_Validation\StationA3\Tests\Next\benchmark.py'
```

预期输出含 `BENCH samples=` 五行，对应1/10/50/100/250次，最终到第412代；若MSVC构建失败、样本行不足5或退出码非0，视为失败，保留日志并停止。该入口使用RAM FAT32，不接网/卡/硬件。单批新增文件数、free cluster和I/O计数只用于主机逻辑比较；sector bytes包含FatFs元数据，不能当物理写入量。当前250代批次：250个文件、384,000 B数据、512 B簇、free cluster减少765；1,811,333读、1,796写、250 sync，估算读927,402,496 B、写919,552 B。原未插桩日志与插桩日志分别为 `continued/history-benchmark-pre-instrument.log` 和 `continued/history-benchmark.log`。普通review在无统计宏构建下另复跑 `continued/review-benchmark-rerun.log`。


### 仅实验室 R2 Keil 配置（LAB_NOHEX）

独立工程路径仍为 `R2/MDK-ARM/F407_Station_A3_R2.uvprojx`，但实际 target 名为 `F407_Station_A3_R2_LAB_NOHEX`，`CreateHexFile=0`。工程使用 `ws_dev_demo/bridge.invalid` fixture 宏和占位凭据，**仅供源清单/Rebuild检查，不可联网、下载到实板或当作 R2 发布候选**。UV4 存在，但本机启动 `UV4.exe -b` 得到 Windows WinError 740，当前未运行 Rebuild，也未生成 HEX。ARMCC 临时链接只证明源码可链，不替代 uVision 工程 Rebuild。真实 anchor provider 未接入，缺失时安全停控。

### 无卡/无网络 LCD + CN4 诊断准备

独立诊断工程 `R2/CN4_Offline/A3_CN4_OFFLINE.uvprojx` 只包括 LCD、CN4/USART2 探针和启动/HAL，不调用 Air、S1、FatFs 或 R2控制，`CreateHexFile=0`。在 ARMCC 临时目录已编译链接通过，0警告、ROM 9,652 B；main→LCD路径最大已知栈384 B，仍有中断/部分HAL路径未知。目标每约10秒做一次只读探针请求，屏幕显示 `NO TF / NO AIR`、OK/错误码及读数；诊断阶段变量可在 Keil Watch 查。它只适用于LCD和CN4单项分诊，不是完整R2工程。

详细操作步骤、授权前禁项、预期画面和错误码见 [`R2/CN4_Offline/README.md`](R2/CN4_Offline/README.md)。UV4 Rebuild同样受当前WinError740阻塞，未生成AXF/HEX，未下载或实板运行。**需先获得用户对指定板、探针连接、供电和短时下载测试的明确授权。** 获批后只 Rebuild 并按批准方式下载该CN4诊断目标，保持网络断开、不挂载/写入TF；两三次探针后停止。通过/失败记录模板见项目根 `第七轮_首轮实板联合验收单.md`。本准备不表示任何硬件测试已经通过。





最新 MSVC `/W4 /WX` 运行通过：每个调用预算 **37 generations**，单片最多 37 次 verify callback/yield。测试验证从受信游标元组绑定 site、epoch、volume ID、command high、permit high、authority page、generation、predecessor、digest，7 项单字段篡改拒绝；发布模型按 inactive page → sync → 读独立锚 → 全值 CAS，提交后冷恢复继续分片。写页后、sync 后中断均保留旧锚；锚读取失败、CAS 拒绝、陈旧 CAS 停控；CAS 已提交但应答丢失时重读锚可识别提交。缺页、坏 seal、旧 volume ID、回滚元组 5/5 停控，冷页七项绑定变异 7/7 停控，A3S2 magic gate 拒绝。运行明细见 `history7/run.log` 与 `history7/结果.txt`。

**限制：** CAS 的原子比较/赋值与独立锚持久性仅为模型假设；没有真实跨进程或硬件可信锚、竞争主体或掉电原子实现。`sync` 不模拟控制器缓存/持久化屏障；写页中断仅在完整模型页对象写入后注入，不模拟字节或扇区撕裂。`H7_ModelSeal` 是自定义 FNV 风格 32 位模型 seal，摘要也是自定义逐字节模型，不是 SHA-256/A3S3 生产格式。无 FatFs/RAM FAT32、真实 store、设备时延、MCU 栈/RAM或用户实测。候选仍未接入正式存储路径。此前的 10,000 代/257 budget/39 段结果只作为被替代的旧算法版历史数据，不代表本次实现。
