# 水土信息检测系统 · 目录说明

| 目录 | 内容 |
| --- | --- |
| `固件\F407_HSI_Validation\` | STM32F407 主采集/上云链路的固件开发位置。含源码、主机测试 `Tests\`、电脑工具 `Tools\`、历次源码备份 `Validation_Backups\`、发布包 `Validation_Releases\`、参考资料 `References\`、各轮验证 README |
| `固件\F407_Screen_Validation\` | 独立屏幕验证工程；2026-11-29 S2 用户确认电路功能通过，布局固定问题见统一日志 |
| `固件\F407_TF_Validation\` | 独立 TF 卡验证工程；ST-Link，先识卡/挂载，串口命令创建新文件读写校验；实板结果见统一日志 |
| `验证记录\` | 实板与模拟验收证据。`R8_上云联调_20261127-28\` 为 A–D 实板验收，`R8_离线联调\` 为无硬件模拟入口，`R8_PC预检_20261124\` 为实板前的电脑端预检 |
| `归档\` | 可再生成或已被取代的内容：编译产物与历轮 build 日志、R8 发布包解压副本（含原始 `run\` 记录）、路径复测产生的模拟结果。确认不再需要后可删除 |
| `Air780EG信号板\`、`STM32F407VET6核心板\`、`水土信息采集底板\` | 各板原理图、PCB、BOM、焊接标注与硬件验证。探头手册与选型在 `水土信息采集底板\传感器_土壤信息检测探头\` |
| `采购优化\` | BOM 合并、替代料与采购核查 |

## 2026-12-17 设备端第七次隔离联调补充

第七轮离线C管道17/17组、516帧通过，含两类首次e丢失后的缓存帧重投、新序号查询reason稳定和冷重挂停控；r1 274项清单与ST-Link复核通过。独立Keil工程是`LAB_NOHEX`实验target，UV4 Rebuild被Windows WinError740拦截，未生成R2 HEX且无真实anchor provider。另已准备无TF/Air的[LCD+CN4诊断工程](./固件/F407_HSI_Validation/StationA3/R2/CN4_Offline/README.md)，仅ARMCC临时链接通过、没有实板运行，须用户明确授权后才下载。实板继续r1/原卡，具体准入见[验收单](./第七轮_首轮实板联合验收单.md)。



AI 接手先读 [水土信息检测系统验证日志.md](./水土信息检测系统验证日志.md) 及 [AGENTS.md](./AGENTS.md)。每完成任务更新统一日志；烧录器保持 ST-Link。

摄像头下一步验证按 [水土信息采集系统摄像头验证报告.md](./水土信息采集系统摄像头验证报告.md) 执行：2026-11-30 C0 为方案版，已核对 U27 / CN1 与低速单帧路线，摄像头功能仍待实测；该报告不表示相机固件已生成。

上云、自有服务器（`云端服务器\ws-monitor\`）、GNSS 定位与多站点平台的进度单独记在 [水土信息采集系统信号板上云开发日志.md](./水土信息采集系统信号板上云开发日志.md)。


第七轮设备端 continued 初始状态（2026-12-16，历史记录）：review冷重挂夹具当时未通过，后续修复与验证结果见上方 2026-12-17 补充和[第七次回复](./第七八轮_设备端第七次联调回复.md)。实板继续 r1。


## 2026-12-17 冷重挂和RAM历史基准完成

夹具根因已确认并修复：`review.mjs` 对所有错误场景都在重挂后无条件调用 `hello()`；REVIEW 错误已持久化且设备 `active=0` 时不可能再有会话握手。错误帧现在由实际已授权的会话收发；NUMBER_MISMATCH 由已知许可映射缺失触发，REVIEW 由已挂载策略代次变更触发 `e/REVIEW`。重挂按 STATS 检查错误码、n=464、high=104、starts=0，不调用 hello、不发新 L/G，也不消费假的响应。

完整命令 `python -I -B 固件/F407_HSI_Validation/StationA3/Tests/Next/review.py` 退出码 0：MSVC `/W3 /WX` 编译成功，Node 实际进程管道 10/10 场景、290 帧。两类错误的 main、PHOTO、POLL、CONFIG、MEDIA 探针全部通过。冷挂后拒绝 admit、locate、cancel 和 poll，NEXT 仍为空，原 UNKNOWN/未决状态及许可号保留；常规 Q(105) 的 UNKNOWN 对照在触发错误前校验为无 review，流程可继续建立原 L。正式输出 `continued/review-complete.log` 与 `review-complete.trace.json`。

RAM FAT32插桩基准已追加1/10/50/100/250次，最终第412代、632,832 B；完整重挂0/3/16/39/104 ms，250次批新增250文件、数据384,000 B、512 B/簇、free cluster减少765；V1Save批次1,811,333读、1,796写、250 sync，扇区估算读927,402,496 B、写919,552 B。该计数和耗时均为主机RAM FAT32逻辑测量，sector流量含元数据，不能当实际介质写量或板端上界；旧未插桩输出保留在 `continued/history-benchmark-pre-instrument.log`，新结果在 `continued/history-benchmark.log`。history7检查点恢复仍为独立内存模型，不接生产存储路径。



为遵守 r1 冻结约束，共享 `StationA3/Src/a3_app.c` 已撤回本轮试验性编辑；暂停判断改放 `StationA3/R2/Next/a3_app.c` 专用包含副本，`Next/control.c` 仅包含该副本。r1 文件恢复原样。


### r1 冻结清单复核（2026-12-17）

执行者复核：共享 `StationA3/Src/a3_app.c` 门控已撤回，并在本机复跑 `check_release.py`：**274 项 PASS**，r1 HEX SHA-256 `D9386FA0BA6994C7B31F92348EF0AA0EC81D5AA254317E74BF84819B7393E5D6`，ST-Link 下载/调试配置通过。后续只读核对共享源码 SHA-256 `470038F090E68053135A15985774868D8BC4F809598149C882E6EC3407B17E95` 与 StationA3 Release manifest 一致；HEX SHA-256 与上述值一致。R2 暂停逻辑位于 `R2/Next/a3_app.c`，r1 共享文件保持发布状态。
