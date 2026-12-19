# G2 实板验收：上电取位 → 站点落库 → 板端收到确认

G1 已证明本板能输出 GNSS 坐标。G2 不校准坐标、不做轨迹，验收目标是：每次 STM32 启动形成一次位置事件，土壤探针照常采样和上报；位置事件写进数据库后，板子收到匹配的应用回执，才结束本次任务并关闭 GNSS。

## 先确认版本与接线

1. **先确认服务器已部署支持 G2 的 ws-monitor，再烧 G2。** 老版服务没有新的回执主题权限，不能拿老服务器的表现判断 G2。线上部署必须单独确认。仍在做 G1 精度复测的板子不要同时接回 STM32；先做完需要的那项再断电换线。
2. 旧版本回退镜像保留在 `Validation_Releases/Cloud_R8S_selfhost_20261129/F407_R8S2_C_probe_modem_reset.hex`。G2 镜像见 `Validation_Releases/Cloud_G2_20261130/F407_G2_station.hex`。镜像含设备凭据，不外传。
3. 与 R8S2 相同：断电装 SIM、固定 LTE 天线至 RF1，恢复底板 CN1 ↔ 信号板 CN2 同号接线，接回 CN4 探针。GNSS 陶瓷贴片 L1 朝天且无遮挡，板下垫绝缘材料。CH340 只接**核心板日志口**（RXD→PB6、TXD→PB7、共地、VCC 悬空），不要向 Air 主串口并联第二个 TX，也不要发送 G1 的 AT 命令。ST-Link 下载目标是 STM32F407，不是 Air。

## 首次成功定位

1. 在 **PowerShell 窗口 1** 复制执行：

```powershell
cd 'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
$run = Join-Path '.\验证记录' ('G2_实板_' + (Get-Date -Format 'yyyyMMdd_HHmmss'))
New-Item -ItemType Directory -Path $run | Out-Null
$env:R8_MQTT_PASSWORD = (Get-Content -Raw -Encoding UTF8 '.\云端服务器\ws-monitor\secrets\secrets.json' | ConvertFrom-Json).observers[0].password
python -I '.\固件\F407_HSI_Validation\Tools\Cloud_R8\capture.py' --username ws_pc --output "$run\up.jsonl" --seconds 1500 --reconnect
```

2. 等窗口 1 出现 `SUBACK QoS 1`，保持窗口运行。串口助手 115200、8N1，开始保存带时间戳的核心板日志，再给整机重新上电。不要按 `d`、`m`，不要晃天线。网络注册需要时间：采样不依赖网络，但土壤 MQTT 上报从首次会话上线开始，和 R8S2 一致。
3. 搜星时看串口里的 RS485 采样和 `[CLOUD][OK]`，电脑订阅里应继续出现土壤 JSON（约 10 s 一条）。取得连续 3 个合格的 3D fix 后，设备应额外发 `type:"location"`。记录 `device_id`、`event_id`、`status` 和定位 UTC；`lat_e6`、`lon_e6` 是十进制度数乘 1,000,000 的有符号整数，不是地图偏移后的坐标。不要把含真实站点位置的日志发到公共测试 broker。
4. 看设备是否收到了**与此次站点和事件匹配的保存回执**，并完成关闭 GNSS。普通土壤 `[CLOUD][OK]`、位置 PUBACK、手机地图打点三者都不能替代这个判据。再保持单次上电运行至少 2 分钟：土壤继续上报，不应周期性新建位置事件。
5. 打开 **PowerShell 窗口 2**：

```powershell
ssh -i "$env:USERPROFILE\.ssh\ws_monitor_ed25519" -o IdentitiesOnly=yes -N -L 13300:127.0.0.1:3300 wsmon@43.142.52.47
```

保持窗口不关，浏览器打开 [状态页](http://127.0.0.1:13300/)，用本机 `secrets.json` 的网页账号登录。核对站点、最近定位尝试和最后有效位置，辨别 GNSS 定位时间与服务器接收时间。更精确的去重条数用 SQLite 的位置事件表按站点、事件 ID 核对。观察者没有发布保存回执的权限，不需要在 MQTTX 手工伪造 ACK。
6. Ctrl+C 停窗口 1，将串口日志保存到同一 `$run` 目录的 `ch340.log`。如需同时复验连续 100 条土壤报告，让窗口先积满至少 100 条连续、有效、板端也收到 PUBACK 的报告，再停。使用同一 PowerShell 窗口执行：

```powershell
python -I '.\固件\F407_HSI_Validation\Tools\Cloud_R8\reconcile.py' --remote "$run\up.jsonl" --local "$run\ch340.log" --suffix n9ood8 --min-valid 100
```

GBK 串口日志可加 `--local-encoding gb18030`。对账只评价土壤报告；位置消息计入 `location_events`，不会混入土壤序号。

## 两个反例

| 工况 | 要看到什么 | 不算通过的情况 |
| --- | --- | --- |
| 另一次上电，无合格定位 | 在 LTE 仍能联网但 GNSS 看不到天空的环境测试。到搜星期限后发送 `status:no_fix`（无坐标）；库中记录本次尝试，**上一条有效位置和原时间不变**。确认后关 GNSS | 页面把旧位置显示成这次新测的坐标，或用 `(0,0)` 覆盖旧位置 |
| 服务器已提交但回执丢失 | 优先用本机故障注入而非关生产防火墙。设备用同一事件 ID、同一报文重试；原始收件允许多次，位置事件只有一行；重发收到回执，设备关 GNSS | 把 PUBACK 当作保存回执、重试生成了新事件号、重复插点、错误回执也让设备停止重试 |

如果上行有位置而迟迟没有匹配回执，先查云端版本、设备 ACK 主题的 SUBACK 和该站点的 G2 配置，再查是否落库。不要只为消除重试而手动填入坐标。若整机掉电，未确认事件的 RAM 副本会丢失，下次上电是新任务；TF 跨断电补传不在本轮范围。
