# ws-monitor：自有 MQTT 服务器与数据存储

C1/S1、C2、G2.1 服务端和多站点网页已于 2026-12-14 23:52（北京时间）正式上线。见[正式站点入口、A2 实板对账与本机演示](README_P2P3多站点网页.md)；实板已收回执和原卡记录已入库需单独核验。

服务器是同学的腾讯云轻量（43.142.52.47），我们只用 `wsmon` 账号，没有 sudo。

## 它做什么

一个 Node 进程（`/opt/ws-monitor`，systemd 用户服务 `ws-monitor`）同时提供：

| 功能 | 地址 | 说明 |
| --- | --- | --- |
| MQTT 服务端 | `0.0.0.0:1883`（公网） | aedes，MQTT 3.1.1。设备发本站 up、订阅本站 down；启用回执的站点还可订阅本站 ack。 |
| 数据库 | `/opt/ws-monitor/data/ws-monitor.db` | SQLite。`messages` 存原始消息（默认 30 天），`readings` 以站点、采集开机号和序号去重。新版另存 `soil_batches`、`soil_index`，不靠保留原始报文来对账。 |
| 状态网页 | `127.0.0.1:3300`（只本机） | 需登录。本机新版有站点详情、历史分页和批次对账；以实际部署版本为准。 |

**不要凭 MQTT PUBACK 确认土壤时隙。** 原始报文即使已保存，也可能因缺项未记入批次。先按[端云接口第 3 节](../../整机联调方案与端云接口.md)查询 `soil_cap`，收到本站 `S1_CAP` 后才启用批次；`soil_end` 查询返回的 `S1` 位图才表示已提交的时隙。G2/G2.1 定位回执与此相互独立。详见[本机演示、回归和历史查询](README_P2P3多站点网页.md)。

## 账号

| 用途 | 用户名 | Client ID | 能做什么 |
| --- | --- | --- | --- |
| 板子 | `ws_dev_n9ood8` | 必须是 `ws_air_n9ood8` | 发 `ws/test/n9ood8/up`，订阅 `ws/test/n9ood8/down` |
| 电脑工具 | `ws_pc` | 必须以 `ws_pc_` 开头（capture.py 自动满足） | 订阅 up，发 down |
| 网页 | `admin` | — | 看网页 |

密码在 `secrets\secrets.json`（明文，只留在本机，**不要发给别人、不要上传**）。服务器上的 `config.json` 只有哈希。

防护：密码错 5 次封该 IP 10 分钟；单 IP 最多 4 个连接，总共 30 个；单包超过 4 KB 直接断开；每个连接每分钟最多发 120 条；retain 标志被丢弃；会话一律 clean。

## 资源

内存上限 `MemoryMax=200M`，实测运行时约 20 MB（不含文件缓存）。CPU 优先级 `Nice=10`，低于同学的服务。Node 是自带的一份（`/opt/ws-monitor/runtime`），不用系统的 node，不装全局包。

## 常用操作

以下在 Git Bash 里执行，先进入本目录：

```bash
cd "/c/Users/17922/Documents/PROJECT/水土信息检测系统/云端服务器/ws-monitor"
```

**看状态和日志**

```bash
ssh -i ~/.ssh/ws_monitor_ed25519 wsmon@43.142.52.47 'systemctl --user status ws-monitor --no-pager | head -8; journalctl --user -u ws-monitor -n 30 --no-pager -o cat'
```

日志里 `online ws_air_n9ood8` 表示板子连上了，`auth fail` 是有人用错误账号连（公网扫描很常见，不用管）。

**重启 / 停止**

```bash
ssh -i ~/.ssh/ws_monitor_ed25519 wsmon@43.142.52.47 'systemctl --user restart ws-monitor'
ssh -i ~/.ssh/ws_monitor_ed25519 wsmon@43.142.52.47 'systemctl --user stop ws-monitor'
```

**看正式网页**：电脑本地使用 13300，服务器仍为 127.0.0.1:3300。已有隧道可复用，否则在 PowerShell 执行下列命令并保持窗口打开：

```powershell
ssh -N -T -o ExitOnForwardFailure=yes -o IdentitiesOnly=yes -i "$HOME/.ssh/ws_monitor_ed25519" -L 127.0.0.1:13300:127.0.0.1:3300 wsmon@43.142.52.47
```

用原网页账号打开[监测总览](http://127.0.0.1:13300/)或[本站批次对账](http://127.0.0.1:13300/history?device=ws_dev_n9ood8#batches)。原 `admin` 登录信息仅从本机 `secrets\secrets.json` 的 `webUsers` 查看，不写入截图、聊天或命令行。隧道只用于看网页，不影响实板 4G 上报。

## C0：核版、备份、复验（不等于发布）

**2026-12-14 发布记录（北京时间）：** 21:40 的 [C0 核验](../../验证记录/云端_C0_C1_C2_20261214/C0-20261214-214045.json)针对旧版 G2。23:45 为正式切换[重新备份](../../验证记录/云端_C0_C1_C2_20261214/release-20261214-235235/final-backup.json)并[独立复验](../../验证记录/云端_C0_C1_C2_20261214/release-20261214-235235/final-verify.json)，23:52 [切换 ws-monitor](../../验证记录/云端_C0_C1_C2_20261214/release-20261214-235235/cutover-result.json)。切换前、停服后和迁移后逐行比对一致：原始消息 1,114 条、读数 1,098 条、定位事件及定位状态各 1 条。配置仅新增地图字段。[正式网页只读检查](../../验证记录/云端_C0_C1_C2_20261214/release-20261214-235235/web-verified.json)通过，不代表 A2 已收到回执。

该次快照为 `/opt/ws-monitor/backups/c0-20261214154552541-MOrJgC`，原应用与配置在 `/opt/ws-monitor/.release-TINRpGWc/rollback`。不得用该快照直接覆盖已有新数据的生产库。以下步骤供后续维护使用，实板补传测试不需要重新发布或重启。

**1. 只读核对。** 在 Windows PowerShell 里先执行这一条，成功应依次看到 `wsmon` 和 `active`。如果返回 `Connection closed`、身份错误、主机指纹变化或服务不在运行，先停在此步，原样记录不含敏感信息的错误；不要为此修改 SSH 设置、重启服务或运行发布脚本。

```powershell
ssh -T -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -i "$HOME/.ssh/ws_monitor_ed25519" wsmon@43.142.52.47 'whoami && systemctl --user is-active ws-monitor'
```

其余步骤由云端维护者在上文的 **Git Bash 项目目录**操作。核对服务实际路径和运行时间，再让私有 Node 从标准输入读取本机工具，不上传配置或执行远程应用。以下整个小节使用同一个 Git Bash 窗口。

```bash
remote=(ssh -T -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -i "$HOME/.ssh/ws_monitor_ed25519" wsmon@43.142.52.47)
"${remote[@]}" 'cd /opt/ws-monitor && runtime/bin/node -v && systemctl --user show ws-monitor -p ActiveState -p ActiveEnterTimestamp -p FragmentPath && sha256sum app/server.js app/lib/store.js app/lib/broker.js app/package-lock.json'
"${remote[@]}" 'cd /opt/ws-monitor && runtime/bin/node --input-type=module - preflight' < tools/c0-backup.mjs
```

`preflight` 不写备份，核对路径、程序特征和空间。仅凭包版本号不能证明运行的是哪份代码，须结合启动时间、应用指纹与部署记录。工具仅支持项目 Linux 账号、固定目录和 Node 24+。须看到退出码 0、`ok:true`、`mode:preflight`、可用空间充足；源库为 WAL 时须有正在使用的配套文件，不能自行创建、删除或手工复制旁路文件。

**2. 已获备份授权且预检通过后，单独创建快照。** 不与另一场发布、配置修改或服务重启同时进行。

```bash
"${remote[@]}" 'cd /opt/ws-monitor && umask 077 && runtime/bin/node --input-type=module - backup' < tools/c0-backup.mjs
```

`backup` 会在 `/opt/ws-monitor/backups/` 下新建独立私有目录。应用（含依赖）、`config/config.json`、用户服务文件、SQLite 在线备份和 SHA-256 清单均在目录内；不包含私有 Node 运行时，须记录并保留其版本。只读打开源库，通过 SQLite 备份接口包含已提交的 WAL 内容。临时恢复副本校验清单、完整性、外键及相应版本的业务表，成功后最后写入 `manifest.sha256`。以退出码 0 和 `ok:true` 返回的 `id` 为准；快照含敏感数据，仅保留在受控目录，校验和并不加密文件。

**3. 独立复验。** 粘贴上一步返回的快照 ID（不是路径）。`verify` 只恢复到新建的临时目录，不启动应用，不覆盖线上库。

```bash
read -r -p '快照 ID: ' snapshot
if [[ $snapshot =~ ^c0-[0-9]{17}-[a-zA-Z0-9]{6}$ ]]; then
  "${remote[@]}" "cd /opt/ws-monitor && umask 077 && runtime/bin/node --input-type=module - verify $snapshot" < tools/c0-backup.mjs
else
  printf '快照 ID 格式不正确，未操作。\n'
fi
```

**4. 发布与回退另行确认。** `verify` 成功只证明可复制和校验，不是业务恢复验收。先在快照的额外副本上验证新版迁移，核对旧站点、旧读数和定位历史，确认新旧站点登录、回执与历史页正常。升级前再做新快照。`deploy/deploy.sh` 会覆盖配置、切换应用并重启服务，**不属于 C0，不能作为备份命令运行**。只有 `app.prev` 不能保证恢复。

如后续发布异常，先暂停新协议发送、保留 TF 待传记录，保全升级后的新数据，优先验证只退应用和配套配置是否兼容；不能拿早期快照直接覆盖包含新增记录的库。若必须恢复数据库，另行确认维护窗口及差量对账方案，先在隔离目录验证并保留故障现场，再仅对本项目服务操作。旧版不支持 S1，确认恢复前不得恢复批次发送或自动回收记录。

本地回归命令见 [C1/C2 演示与验收](README_P2P3多站点网页.md)。

## 设备配置与本机自测

**设备配置不等于发布。** 新版网页部署后，新增站点优先用「站点管理」。若需变更原有静态设备配置，先核实当前生效的站点、角色和授权范围，妥善备份原文件。下列命令只在本机由已有 `secrets/secrets.json` 生成待核对配置；缺少密码的账号会生成新密码并写回本机私密文件。不要在原文件缺失时执行，也不要把生成配置直接覆盖到线上。

```bash
test -f secrets/secrets.json && node tools/make-config.js secrets/secrets.json secrets/config.json
```

**无硬件自测**（仅本机模拟，使用临时账号与数据库，不连接真实站点）：

```bash
node --test --test-reporter=spec test/ '../../验证记录/整机联调_20261214/batch-check.test.mjs'
node tools/preview-dashboard.js
```

## 电脑工具 capture.py 连这台服务器

PowerShell，项目根目录：

```powershell
$env:R8_MQTT_PASSWORD = "<ws_pc 的密码>"
python -I .\固件\F407_HSI_Validation\Tools\Cloud_R8\capture.py --host 43.142.52.47 --port 1883 --username ws_pc --output .\验证记录\新目录\up.jsonl --seconds 600
```

下行 ping 同理，加 `--ping ping_seq_1`。错误密码会看到 `broker refused CONNECT (code 4)`。

## 板子切到这台服务器

前提：腾讯云控制台防火墙已放行 TCP 1883，并且在电脑上 `Test-NetConnection 43.142.52.47 -Port 1883` 显示 `TcpTestSucceeded : True`。

改 `固件\F407_HSI_Validation\Core\Inc\app_config.h` 中的这四行，重新编译烧录：

```c
#define CLOUD_MQTT_HOST              "43.142.52.47"
#define CLOUD_MQTT_PORT              "1883"
#define CLOUD_MQTT_USER              "ws_dev_n9ood8"
#define CLOUD_MQTT_PASSWORD          "<secrets.json 里 devices[0].password>"
```

Client ID、主题不变。

## 文件

| 文件 | 作用 |
| --- | --- |
| `server.js` | 入口，定时清理 30 天前的原始消息 |
| `lib/broker.js` | MQTT 服务端、鉴权、主题权限、限流、入库 |
| `lib/frame-guard.js` | 在解析前按 MQTT 包头长度拦截超大包 |
| `lib/store.js` | SQLite 表结构与写入 |
| `lib/web.js` | 状态网页和 `/api/readings` |
| `lib/auth.js`、`lib/config.js` | 密码哈希、配置校验（拒绝 3000/3100/3200 端口） |
| `tools/make-config.js` | 由 secrets.json 生成服务器配置 |
| `tools/fake-board.js` | 模拟板子 |
| `deploy/deploy.sh`、`deploy/ws-monitor.service` | 部署脚本、systemd 用户服务 |

## 还没做

- 分级保留（3 天全量 / 7 天部分 / 1 月少量 / 1 年典型 / 异常永久）：目前是原始消息 30 天、读数永久。
- G2.1 定位回执、天地图和 C1/C2 服务端已发布。正式底图画面、GNSS 实板回执及远程重定位待分别验证或开发。
- A2 待用原固件和原卡验证断网跨窗口补传、重复去重、校时和断电恢复。以设备逐批回执和正式站点历史记录共同验收，不能把 A1 本地读卡或 A2 回环测试当作通过。
- 域名：需要时请同学在 cloudflared 加 `xxx.guangbozhan.club → 127.0.0.1:3300`。
- 明文 MQTT：账号密码和数据在公网上不加密。以后可改 8883 + TLS，需先确认 Air780EG 的 SSL 配置。
