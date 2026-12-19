# R8 电脑端收数与对账工具

工具只使用 Python 3.11 标准库，不需要安装 MQTT 第三方包。

## 无硬件联调

在固件工程根目录运行 `python -I -B Tools\Cloud_R8\offline_run.py`。工具使用本机 Visual Studio 2022 Community 的 C 编译器构建模拟器，通过 `127.0.0.1` 收发 MQTT 数据，结果写入 `R8_离线联调\SIM_时间戳`。默认运行七个场景。用 `--case hello_stage_b --case json_ping` 可单独验证固定消息和 JSON 下行回执，`SIM_result.json` 的 `ping_exchange` 记录实际收到的下行编号与上行回执。

## 收数

先在 MQTTX 或其他独立客户端确认服务器和主题参数，再运行收数工具。默认参数来自 `Core/Inc/app_config.h`。

```powershell
python -I Tools\Cloud_R8\capture.py `
  --output .\run\up.jsonl `
  --seconds 120
```

默认订阅 `ws/test/n9ood8/up`，QoS 1。每收到一条消息立即写一行 JSONL 并刷新文件。输出字段包含 `received_at`、`topic`、`payload`、`qos`、`dup` 和 `retain`。输出文件必须不存在，避免覆盖既有证据。

公共测试服务器会不定期断开电脑端连接，也会偶发拒绝新的 CONNECT。长时间收数加 `--reconnect`：工具改用固定 Client ID 和持久会话（clean session 关闭），断开后按 2、5、10 秒退避重连，继续写入同一个文件。服务器在断开期间为该会话保存 QoS 1 上行，重连后补发，因此短暂断开不会留下缺口。每次重连只打印在控制台（`RECONNECT N at ...`），JSONL 仍只包含消息记录。正常结束时工具会用 clean session 再连一次，清除服务器上的会话。`--reconnect` 不能与 `--ping` 同时使用。

```powershell
python -I Tools\Cloud_R8\capture.py `
  --output .\run\up.jsonl `
  --seconds 1500 `
  --reconnect
```

阶段 D 的下行测试必须显式指定 ping。工具会等待服务器对该下行 PUBLISH 的 PUBACK，同时继续等待板子把 `pong` 发布回上行主题。

```powershell
python -I Tools\Cloud_R8\capture.py `
  --output .\run\up_with_ping.jsonl `
  --seconds 60 `
  --ping ping_seq_1
```

服务器 PUBACK 只能证明服务器收到下行 PUBLISH。工具退出码为 3 时，检查输出中是否有 `PONG received on the uplink`。工具不会在未指定 `--ping` 时向下行主题发布内容。

需要本地假 broker 时可以覆盖地址和端口。

```powershell
python -I Tools\Cloud_R8\capture.py --host 127.0.0.1 --port 1883 --suffix n9ood8 --output .\run\up.jsonl
```

## 对账

`reconcile.py` 读取收数 JSONL，并可选读取从 MCU 上电开始保存的 CH340 日志。

```powershell
python -I Tools\Cloud_R8\reconcile.py `
  --remote .\run\up.jsonl `
  --local .\run\ch340.log `
  --suffix n9ood8 `
  --min-valid 100
```

`--local` 缺失时，结果只标记为 `RECEIVER_ONLY`，不会给出真实设备 100 条通过结论。带 CH340 日志时，工具会按 `device_id + boot_id + seq` 去重，核对本地 `[CLOUD][NEW]` 与远端 `payload`，检查 PUBACK、`valid`、采样序号、样本值、重复、缺失、乱序、丢弃和冲突。相同 QoS 1 重复消息可计为重复投递，payload 冲突会阻止通过。

只有单个启动号、至少连续 `--min-valid` 条有效探针 JSON、远端和本地字符串逐条一致、每条有本地 PUBACK 成功记录且没有冲突时，退出码才为 0。真实硬件验收仍需结合接线、电源和测试日期记录。

## 本地测试

```powershell
python -I Tools\Cloud_R8\test_tools.py
```

测试包含 TCP 分包、CONNACK/SUBACK 错误、空收数、断线保留部分文件、输出文件防覆盖、QoS 1 ACK、显式 ping、没有板端 pong 时的失败、`--reconnect` 断线续写同一文件，以及离线对账的接收端证据保护。
