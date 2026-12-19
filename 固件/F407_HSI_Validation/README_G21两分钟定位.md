# G2.1：上电定位两分钟与模块替换说明

**先更新云端，再烧 G2.1。** 当前 G2 服务能接收旧 `location`，但不认识 `location_sample` 的应用回执。把新板先接旧服务，土壤照常上报，却不能作为新功能验收。更新正式服务器要另行确认，只动 `ws-monitor`。不要在正在收数的设备上直接刷机。

## 如何取站点坐标

- 上电后搜星最多 10 分钟。第一次合格的 3D 观测才开启 120 秒窗口；没有首次定位，发 `no_fix/timeout`，样本数为零。GNSS 设置失败发 `no_fix/gnss_error`。这两类不是“等了两分钟只有零个点”。
- 2 分钟分为 12 个 10 秒时隙。第 1 条在约第 10 秒、第 12 条在约第 120 秒可上传。每条由站点、任务号和序号唯一标识。时隙内没有新有效观测就标无效，不复制上一条坐标。采样按板端时钟；网络收件时间可因掉线和补发晚于采样时间。
- 有效点至少 6 个：对纬度、经度分别求中位中心，按水平距离选**最接近中心的一条真实观测**；相同距离优先 HDOP 较小，再按样本序号。保留该观测自己的 UTC、卫星数和 HDOP。不把两个不同点拼成一次带时间的观测。中位数能抑制偶发跳点，不校正同方向的系统偏移，不证明绝对精度。
- 有效点少于 6 个：本次结果 `no_fix/insufficient_samples`，云端不改上次有效位置。只有最终入库事件才更新正式位置；中间样本只供看进度和诊断。
- 丢回执：同一编号和相同报文重发；每个样本有独立 `sample_saved:` 回执，**不是关机指令**。最终事件由独立 `saved:` 确认后关闭 GNSS。断线期间最多保存本次 12 条到 MCU RAM，不包括整机掉电后的 TF 补传。

## 实板验证

1. 确认云端加载 G2.1 后，用 ST-Link 给 STM32F407 烧录 `固件\F407_HSI_Validation\Validation_Releases\Cloud_G21_20261202\F407_G21_station.hex`。原 `Cloud_G2_20261130\F407_G2_station.hex` 保留作回退。两份 HEX 都含设备凭据，不外发。沿用 R8 接线和 LTE 天线，GNSS 贴片朝天，不接第二个 AT 发送端。
2. PowerShell **窗口 1** 开收数，等 `SUBACK QoS 1`。核心板 CH340 开带时间戳的日志保存，再重新上电。不要在采样期间发 `d` 或复位。

```powershell
cd 'C:\Users\17922\Documents\PROJECT\水土信息检测系统'
$run = Join-Path '.\验证记录' ('G21_实板_' + (Get-Date -Format 'yyyyMMdd_HHmmss'))
New-Item -ItemType Directory -Path $run | Out-Null
$env:R8_MQTT_PASSWORD = (Get-Content -Raw -Encoding UTF8 '.\云端服务器\ws-monitor\secrets\secrets.json' | ConvertFrom-Json).observers[0].password
python -I '.\固件\F407_HSI_Validation\Tools\Cloud_R8\capture.py' --username ws_pc --output "$run\up.jsonl" --seconds 1500 --reconnect
```

3. **窗口 2** 重新开隧道（已有隧道就保持它，不要重复运行）：

```powershell
ssh.exe -i "$env:USERPROFILE\.ssh\ws_monitor_ed25519" -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -N -L 127.0.0.1:13300:127.0.0.1:3300 wsmon@43.142.52.47
```

浏览器打开 [水土监测](http://127.0.0.1:13300/)，网页密码仍用本机的 `webUsers`，不是 MQTT 密码。截图对外分享前遮掉真实站点位置。

4. 确认同一次开机的 `location_sample` 有 1～12，各自的 `elapsed_s` 是 10、20…120；同一编号重发只算一次。网页样本进度应增加，不能每个样本一到就替换“最后有效位置”。核对正式点属于本轮有效样本之一，土壤报告仍按原节拍发布，能回复 ping。串口既需要有最终应用回执，又需要关 GNSS 的成功响应或查询确认。只有网页显示事件、不见板端确认，不足以验收关机。
5. 室内不一定有有效点。不建议为了造故障拔 SIM、短接天线或改生产防火墙。自然复现 `+CME ERROR: 3` 时保留 `AT+CGNSPWR=0` 后的 `AT+CGNSPWR?`、状态及后续动作：查询 **0** 才证明模块报告已关闭；**1** 或没有有效回复要记录“未确认”，不能当作已关闭。实际耗电还需独立电压/电流测量。

## 换通讯模块：尽量保持不变的是“设备到服务器的协议”

网页不读取 AT 指令，也不认识 Air 的引脚。以下均与模块品牌无关：MQTT 3.1.1、指定站点账号和 Client ID、授权的 `up/down/ack` 主题、QoS 1、消息中的站点和任务号、经纬度单位（WGS-84 十进制度数 × 1,000,000）、UTC、应用回执及去重。只换硬件、保留同一站点 ID，原网页与历史记录即可沿用；新站点不能与正在运行的旧设备共用 Client ID。

更换蜂窝模组或 Wi-Fi 时通常改 STM32 的网络连接/发布/订阅驱动；GNSS 的控制与解析要随定位器适配。无 GNSS 的通信模组需要独立 GNSS 接收机才能继续提供卫星坐标。若只支持 HTTP 或通过 LoRa 网关，需要一个适配入口将身份、字段和持久化回执转换为原服务器契约；没有下行链路时不能声称应用回执闭环成立。地图、按键重新定位与网页远程定位为后续需求，此版不需要新域名或第三方地图密钥。
