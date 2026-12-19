# R8S：实板切换到自有服务器的验收步骤

一次上电约 30 分钟，连续完成：100 条对账、一次受控掉线、一次下行 ping、一次断电重启。另外检查**服务器落库**，由 AI 在你测完后登录服务器核对。

**第 2 轮起使用 R8S2 固件。** 第 1 轮（2026-11-29）发现 Air 的 MQTT 功能会卡死：TCP 能连上，但模块不再报告 CONNACK，而且不会自己恢复。R8S2 在此基础上加了一级恢复：连续 2 次 MQTT 会话失败时，发 `AT+RESET` 重启 Air，等它输出 `RDY` 后从头重连。其他行为和 R8 阶段 C/D 相同。

## 准备

| 项 | 内容 |
| --- | --- |
| HEX | `固件\F407_HSI_Validation\Validation_Releases\Cloud_R8S_selfhost_20261129\F407_R8S2_C_probe_modem_reset.hex`（SHA256 `7a603fcb…9c8b8aa2`）。内含设备密码，不要外发。同目录下旧的 `F407_R8S_C_probe_selfhost.hex` 是第 1 轮用的，不要再用 |
| 烧录 | ST-Link，用 STM32CubeProgrammer（和 TF 测试时一样），目标 STM32F407VET6 |
| 服务器 | `43.142.52.47:1883`，板子账号 `ws_dev_n9ood8`，电脑账号 `ws_pc` |
| 接线 | 与 R8 阶段 C 相同：底板 CN1 ↔ 信号板 CN2 同号连接，探针接 CN4，CH340 接核心板 PB6/PB7 日志口，LTE 天线接 RF1，天线不碰底板 |
| 记录目录 | `验证记录\R8S_自有服务器_20261129\` |

## 步骤

**1. 烧录。** 整机 12 V 上电，用 ST-Link 烧录上面的 HEX。烧完先不管板子。

**2. 开电脑收数（窗口 1）。** 在项目根目录打开 PowerShell，依次执行：

```powershell
cd "C:\Users\17922\Documents\PROJECT\水土信息检测系统"
$env:R8_MQTT_PASSWORD = (Get-Content -Raw -Encoding UTF8 .\云端服务器\ws-monitor\secrets\secrets.json | ConvertFrom-Json).observers[0].password
New-Item -ItemType Directory -Force .\验证记录\R8S_自有服务器_20261129 | Out-Null
python -I .\固件\F407_HSI_Validation\Tools\Cloud_R8\capture.py --output .\验证记录\R8S_自有服务器_20261129\up.jsonl --seconds 1800 --reconnect
```

出现 `SUBACK QoS 1 | ws/test/n9ood8/up` 才算就绪。这个窗口在整个测试期间**不要关**。

`capture.py` 会自动从 `app_config.h` 读服务器地址，并用 `ws_pc` 登录，所以不用加 `--host`。没设密码时，它会提示你先设 `R8_MQTT_PASSWORD`。

**3. 开串口日志，复位整机。** 串口助手连 CH340，115200 8N1，先开始保存日志，再按核心板复位键（或断电 12 V 再上电）。

预期依次出现：
- `[NET][REG]`
- `[NET][ONLINE] session=1 CONNACK+SUBACK OK`
- `[CLOUD][NEW]`
- `[CLOUD][OK]`

同时窗口 1 开始打印 `[1] '{"v":1,...}'`。

如果**第一次**上线前就卡在 MCONNECT，或出现 CONNACK 失败，就是账号或密码对不上。这时停下来把日志发给 AI，不要反复重试。服务器连续错 5 次会封这个 IP 10 分钟。

**4. 等 100 条。** 约 20 分钟，期间不碰板子、不发命令。串口里 `[CLOUD][OK]` 超过 110 条就可以继续下一步。

如果中途出现 `after AT+RESET (MQTT stack suspected stuck)`，接着出现 `[NET][RESET] module rebooted after AT+RESET` 和新的 `[NET][ONLINE]`，说明新加的恢复功能生效了。这时不要动板子，记下这段时间，让它继续跑。这一轮的 100 条要从重新上线后开始数，所以要多等一会儿。如果重启 Air 之后还是连不上，把日志发给 AI。

**5. 受控掉线。** 在串口助手发送 `d`，记下时间。等它自己重新出现 `[NET][ONLINE]`（一般 40 秒内），记下时间，并记下恢复后第一条 `[CLOUD][OK]` 的 seq。期间不要按 `r`。

**6. 下行 ping（窗口 2）。** 另开一个 PowerShell，密码要重新设一次：

```powershell
cd "C:\Users\17922\Documents\PROJECT\水土信息检测系统"
$env:R8_MQTT_PASSWORD = (Get-Content -Raw -Encoding UTF8 .\云端服务器\ws-monitor\secrets\secrets.json | ConvertFrom-Json).observers[0].password
python -I .\固件\F407_HSI_Validation\Tools\Cloud_R8\capture.py --output .\验证记录\R8S_自有服务器_20261129\ping.jsonl --seconds 60 --ping ping_seq_1
```

应看到 `PUBACK for downlink ping received from broker` 和 `PONG received on the uplink`，串口里有 `[CLOUD][PING]`。

**7. 断电重启。** 断 12 V，等 10 秒，再上电。记下上电时刻和新出现 `[NET][ONLINE]` 的时刻。确认窗口 1 收到新 `boot_id` 的 seq 1、2、3……

**8. 结束收数。** 重启后再收到 10 条左右，就可以在窗口 1 按 Ctrl+C，已收的记录会保留在文件里。把串口日志保存为 `验证记录\R8S_自有服务器_20261129\ch340.log`。

**9. 对账（窗口 1）：**

```powershell
python -I .\固件\F407_HSI_Validation\Tools\Cloud_R8\reconcile.py --remote .\验证记录\R8S_自有服务器_20261129\up.jsonl --local .\验证记录\R8S_自有服务器_20261129\ch340.log --suffix n9ood8 --min-valid 100
```

如果串口助手按 GBK 保存，在命令末尾加 `--local-encoding gb18030`。

**10. 告诉 AI 测完了。** AI 会登录服务器，核对数据库里这个 boot_id 的读数条数、seq 是否连续，以及和 `up.jsonl` 是否一致。

## 通过条件

| 项 | 通过 |
| --- | --- |
| 上线 | 出现 `[NET][ONLINE]`，没有鉴权失败 |
| 对账 | `MATCHED_WINDOW`，退出码 0 |
| 掉线恢复 | 自动重连；记录恢复用时和 `[CLOUD][DROP]` 条数 |
| MQTT 卡死恢复（出现了才算） | `AT+RESET` 之后收到 `RDY`，并重新 `[NET][ONLINE]`；没出现卡死也不算失败 |
| 下行 | `PONG received on the uplink` |
| 断电重启 | 新 boot_id，seq 从 1 开始，约 10 秒内上线 |
| 落库 | 服务器 readings 条数与 `up.jsonl` 的有效条数一致（AI 核对） |
