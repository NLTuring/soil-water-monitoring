// 端到端联调：进程内启动云端回环实验站（ws-monitor/tools/r2-lab.mjs），让虚拟设备像真机一样与监测网站通信。
// 覆盖：上电 → AT 连接序列 → MQTT 会话 → R2 握手与探测 → 远程配置 C → 单拍 1 → 四拍 4 → 定位 L
//       → S1 批次上传与回执 → 照片分块上传与相册 → ping/pong → 12 V 断电重连。
// 只用本机回环与虚构站 ws_dev_demo，不触碰生产；实验站使用临时目录，结束时清理。
// 用法：node tools/e2e-lab.mjs [--verbose] [--time-scale 5] [--keep-data]
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { normalizeLink } from '../src/config.js'
import { VirtualDevice } from '../src/sim/device.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const WS = path.join(path.dirname(ROOT), '云端服务器', 'ws-monitor')
const argv = process.argv.slice(2)
const verbose = argv.includes('--verbose')
const arg = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
const timeScale = Number(arg('--time-scale', 5))
const dataDir = path.join(ROOT, 'data', 'e2e')
if (!argv.includes('--keep-data')) fs.rmSync(dataDir, { recursive: true, force: true })
fs.mkdirSync(dataDir, { recursive: true })

const steps = []
const step = (name, ok, detail = '') => { steps.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '\n      ' + detail : ''}`) }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until (label, fn, timeoutMs = 30000, everyMs = 400) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(everyMs)
  }
}

const { startLab } = await import(pathToFileURL(path.join(WS, 'tools', 'r2-lab.mjs')).href)
const lab = await startLab()
console.log(`实验站：${lab.mqttUrl}  网页 ${lab.webUrl}  照片 ${lab.upload.url}`)
const device = 'ws_dev_demo'
const prefix = `/api/v1/stations/${device}`
const auth = { Authorization: 'Basic ' + Buffer.from('operator:' + lab.webPassword).toString('base64') }
const get = async p => { const r = await fetch(lab.webUrl + p, { headers: auth }); return { status: r.status, body: await r.json().catch(() => null) } }
const post = async (fields) => { const r = await fetch(lab.webUrl + prefix + '/commands', { method: 'POST', headers: { ...auth, Origin: lab.webUrl }, body: new URLSearchParams(fields) }); return { status: r.status, body: await r.json().catch(() => null) } }

const cfg = {
  link: normalizeLink({
    mode: 'r2', mqttUrl: lab.mqttUrl, deviceId: device, username: lab.credentials.username, clientId: lab.credentials.clientId,
    password: lab.credentials.password, controlKeyHex: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
    photo: { url: lab.upload.url, auth: 'bearer', token: lab.upload.tokens.get(device), path: '/lab/photos' },
  }),
  sim: { timeScale, autoSetClock: true, autoPowerOn: false },
  env: { skyView: 1 },
}
const dev = new VirtualDevice(cfg, dataDir)
const seen = { types: {} }
dev.on('event', ev => {
  seen.types[ev.type] = (seen.types[ev.type] || 0) + 1
  if (verbose) console.log(`  [${ev.type}] ${ev.text || (ev.dir ? ev.dir + ' ' : '') + (ev.text ?? '')}${ev.note ? '  // ' + ev.note : ''}`)
})
const ticker = setInterval(() => dev.tick(50), 50)
let exitCode = 0
try {
  // ---------- 1 上电与连接 ----------
  await dev.powerOn()
  const online = await until('模组上线', () => dev.air.online && dev.link.subscribed, 30000)
  step('上电 → AT 连接序列 → MQTT 会话与订阅', online, `网络阶段 ${dev.air.lcdState()}，AT 事务 ${dev.air.stats.at} 次，发布 ${dev.link.stats.tx} 条`)

  // ---------- 2 R2 握手与探测 ----------
  const ready = await until('站点可下发（action_ready）', async () => (await get(prefix + '/state')).body?.state?.action_ready === true, 40000)
  const st0 = (await get(prefix + '/state')).body
  step('R2 握手 S→B→S→K 与探测 Q 应答', ready && st0.state.handshake_verified === true,
    `握手 ${dev.control.stats.handshakes} 次，探测 ${dev.control.stats.probes} 次，S 帧 ${dev.control.stats.s}，B ${dev.control.stats.b}，K ${dev.control.stats.k}；配置版本 ${st0.state.config?.version}`)

  // ---------- 3 远程配置 C ----------
  const csrf1 = st0.csrf
  const base = st0.state.config.version
  const c1 = await post({ csrf: csrf1, request: 'e2e-cfg-01', op: 'C', base_version: String(base), sample_s: '10', upload_min: '1', time1: '08:00', time2: '16:00', ttl_s: '300' })
  const cfgDone = await until('配置命令完成', async () => { const t = (await get(prefix + '/commands/e2e-cfg-01')).body; return t?.state === 'done' && !t.awaiting_confirmation ? t : null }, 30000)
  const st1 = (await get(prefix + '/state')).body
  step('远程配置 C：采样 10 s / 上传 1 min 生效并回读', c1.status === 200 && cfgDone.applied_version === base + 1 && st1.state.config.sample_s === 10 && st1.state.config.upload_min === 1 && dev.state.version === base + 1,
    `命令 ${c1.body?.command_id} → ${cfgDone.state}，生效版本 ${cfgDone.applied_version}，设备当前采样 ${dev.state.sample_s}s/上传 ${dev.state.upload_min}min，水位 ${dev.control.lastCommandId}`)

  // ---------- 4 S1 批次上传 ----------
  const batchDone = await until('首个批次上传完成', () => dev.upload.stats.done >= 1, 90000, 500)
  const batches = (await get(`/api/batches?device=${device}&bp=1`)).body
  const history = (await get(`/api/history?device=${device}&limit=5`)).body
  const batchRows = batches?.items || batches?.rows || batches?.batches || []
  step('S1 批次：能力协商 → soil_end 查询 → 补缺 → 位图回执', batchDone && history && (history.items || history.rows || []).length > 0,
    `已完成批次 ${dev.upload.stats.done}，样本 ${dev.upload.stats.samples}，回执 ${dev.upload.stats.acks}；网站历史 ${JSON.stringify(history).slice(0, 160)}`)
  const hist = history?.items || history?.rows || []
  const sample = hist[0]
  step('网站历史中的样本字段正确', Boolean(sample) && sample.valid !== false && 'temperature_c' in (sample || {}) && 'moisture_pct' in (sample || {}),
    sample ? `最近一条：${sample.sampled_at} 温度 ${sample.temperature_c}℃ 含水 ${sample.moisture_pct}% EC ${sample.ec_us_cm} pH ${sample.ph}` : `批次接口返回 ${JSON.stringify(batchRows).slice(0, 120)}`)

  // ---------- 5 单拍 ----------
  const st2 = (await get(prefix + '/state')).body
  const p1 = await post({ csrf: st2.csrf, request: 'e2e-shot-1', op: '1', ttl_s: '300' })
  const shot1 = await until('单拍完成', async () => { const t = (await get(prefix + '/commands/e2e-shot-1')).body; return t?.state === 'done' && !t.awaiting_confirmation ? t : null }, 60000)
  const photos1 = (await get(prefix + '/photos')).body
  const total1 = photos1?.total ?? (photos1?.rows || []).length
  step('远程单拍 1：存卡 → 分块上传 → 相册可见', p1.status === 200 && shot1.saved_mask === 1 && total1 >= 1 && dev.photoUp.stats.complete >= 1,
    `命令 ${p1.body?.command_id}，saved_mask ${shot1.saved_mask}；相册 ${total1} 张；TF 照片 ${dev.tf.stats.photos} 张；上传完成 ${dev.photoUp.stats.complete}，分块 ${dev.photoUp.stats.chunks}`)

  // ---------- 6 四拍 ----------
  const st3 = (await get(prefix + '/state')).body
  const p4 = await post({ csrf: st3.csrf, request: 'e2e-shot-4', op: '4', ttl_s: '300' })
  const shot4 = await until('四拍完成', async () => { const t = (await get(prefix + '/commands/e2e-shot-4')).body; return t?.state === 'done' && !t.awaiting_confirmation ? t : null }, 90000)
  // 命令在“存卡完成”时即报 DONE，上传与相册可见是独立结果：等相册到 5 张
  const total2 = await until('相册 5 张', async () => { const n = (await get(prefix + '/photos')).body; const c = n?.total ?? (n?.rows || []).length; return c >= 5 ? c : null }, 60000, 800)
  const photos2 = (await get(prefix + '/photos')).body
  const first = (photos2?.rows || [])[0]
  let thumbOk = false
  if (first?.upload_id) { const r = await fetch(lab.webUrl + `${prefix}/photos/${first.upload_id}/thumbnail`, { headers: auth }); thumbOk = r.status === 200 && Number(r.headers.get('content-length')) > 500 }
  step('远程四拍 4：同组四张、缩略图可取', p4.status === 200 && shot4.saved_mask === 15 && total2 >= 5 && thumbOk,
    `saved_mask ${shot4.saved_mask}；相册 ${total2} 张；首张 ${first ? `${first.bytes} B，组 ${first.group}，槽 ${first.slot}，来源 ${first.source}` : '—'}；缩略图 ${thumbOk ? '可取' : '不可取'}`)

  // ---------- 7 定位 ----------
  const st4 = (await get(prefix + '/state')).body
  const pl = await post({ csrf: st4.csrf, request: 'e2e-locate-1', op: 'L', ttl_s: '600' })
  const loc = await until('定位命令结束', async () => { const t = (await get(prefix + '/commands/e2e-locate-1')).body; return ['done', 'failed'].includes(t?.state) && !t.awaiting_confirmation ? t : null }, 150000, 800)
  const task = (await get(`/api/location-task?device=${device}`)).body
  step('远程定位 L：12 时隙采样 → 中位选点 → location 终态与回执', pl.status === 200 && loc.state === 'done' && dev.gnss.stats.fixes >= 1,
    `命令 ${pl.body?.command_id} → ${loc.state}（gps_progress ${loc.gps_progress}）；设备 GNSS ${dev.gnss.statusCn}，有效 ${dev.gnss.stats.fixes} 次；网站定位任务 ${JSON.stringify(task).slice(0, 200)}`)

  // ---------- 8 ping/pong ----------
  dev.handleDown('ping_e2e_1')
  const pong = await until('pong 入库', () => lab.store.db.prepare('SELECT payload FROM messages WHERE device_id=? ORDER BY id DESC LIMIT 40').all(device).map(r => r.payload).find(m => typeof m === 'string' && m.includes('"type":"pong"') && m.includes('ping_e2e_1')), 20000, 500)
  step('下行 ping → 上行 pong（re 回显）', Boolean(pong), String(pong).slice(0, 170))

  // ---------- 9 掉电重连 ----------
  await dev.powerCut()
  const offOk = !dev.powered && dev.clock.source === 'UNSET' && dev.ramQueue.length === 0
  await dev.powerOn()
  const back = await until('断电后重新上线并握手', () => dev.air.online && dev.control.phase === 'active', 45000)
  const st5 = (await get(prefix + '/state')).body
  step('12 V 断电 → 重上电 → 重新订阅、重查能力、重新握手', offOk && back && st5.state.online === true,
    `断电时时钟 ${offOk ? '回到未校时' : '异常'}；重连后握手 ${dev.control.stats.handshakes} 次，能力 ${dev.upload.cap ? '已协商' : '待协商'}，网站在线 ${st5.state.online}`)

  // ---------- 10 故障注入后恢复 ----------
  await dev.command('fault', { target: 'probe', value: 'TIMEOUT' })
  await sleep(Math.max(1500, 12000 / timeScale))
  const bad = dev.lastSample && dev.lastSample.error !== 0
  const badCode = bad ? dev.lastSample.error : null
  await dev.command('fault', { target: 'probe', value: 'none' })
  await until('探针恢复', () => dev.lastSample && dev.lastSample.error === 0, 30000)
  step('探针故障注入（超时）→ 样本 valid:false → 恢复', Boolean(bad) && dev.lastSample.error === 0,
    `故障期间错误码 ${bad ? dev.probeErrorCn(badCode) : '未出现'}；恢复后温度 ${dev.lastSample.temp_x10 / 10}℃ 含水 ${dev.lastSample.water_x10 / 10}%`)
} catch (e) {
  step('端到端流程异常中断', false, e.stack || e.message)
} finally {
  clearInterval(ticker)
  await dev.powerCut().catch(() => {})
  await lab.close().catch(() => {})
}

const failed = steps.filter(s => !s.ok).length
const report = {
  at: new Date().toISOString(), time_scale: timeScale, lab: 'ws-monitor/tools/r2-lab.mjs（回环、虚构站 ws_dev_demo）',
  steps, passed: steps.length - failed, failed,
  device_stats: { link: dev.link.stats, upload: dev.upload.stats, control: dev.control.stats, photo: dev.photoUp.stats, gnss: dev.gnss.stats, camera: dev.camera.stats, tf: dev.tf.stats, events: seen.types },
}
fs.writeFileSync(path.join(ROOT, 'data', 'e2e-report.json'), JSON.stringify(report, null, 2))
console.log(`\n${steps.length - failed}/${steps.length} 步通过；报告 data/e2e-report.json`)
process.exit(failed ? 1 : 0)
