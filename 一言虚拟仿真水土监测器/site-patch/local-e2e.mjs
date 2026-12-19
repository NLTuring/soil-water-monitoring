// 本机“类生产”全链路验证（不触碰线上）：
//   1) 单站点登记 → 用 --enroll-site-after-owner-authorization 追加第二站点 → 既有站点登记与水位不变
//   2) 启动线上同款入口（TLS 8883 + r2lab 主题 + 许可策略），验证错误凭据/错误客户端标识被拒
//   3) 站点 A：简易假设备完成 握手 → 许可选择 → 探测 → 远程配置
//   4) 站点 B：一言仿真器（许可模式）完成 握手 → 许可选择 → 探测 → S1 批次 → 远程配置 → 远程定位（许可号）
// 用法：node local-e2e.mjs
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const app = join(here, 'app')
const local = join(here, 'local')
const entry = join(app, 'tools', 'r2-public-candidate.mjs')
const imp = p => import(pathToFileURL(p).href)
const { seal, open, buildStatus, parseDown } = await imp(join(here, '..', 'src', 'net', 'a3.js'))   // 与云端 a3-codec 同格式的设备侧实现
const { offer, confirmation, parseSelectionReply } = await imp(join(here, '..', 'src', 'net', 'permit.js'))
const { createRequire } = await import('node:module')
const mqtt = (await imp(createRequire(join(here, '..', 'package.json')).resolve('mqtt'))).default
const { normalizeLink } = await imp(join(here, '..', 'src', 'config.js'))
const { VirtualDevice } = await imp(join(here, '..', 'src', 'sim', 'device.js'))

const steps = []
const step = (name, ok, detail = '') => { steps.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '\n      ' + detail : ''}`) }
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
const run = (args, { allowFail = false } = {}) => {
  try { return { ok: true, out: JSON.parse(execFileSync(process.execPath, [entry, ...args], { cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) } } catch (e) {
    if (!allowFail) throw e
    return { ok: false, err: String(e.stderr || e.message).trim() }
  }
}
const alnum = n => { let s = ''; while (s.length < n) s += randomBytes(n).toString('base64url').replace(/[^A-Za-z0-9]/g, ''); return s.slice(0, n) }

// ---------- 1. 登记与追加登记 ----------
// 只清 R2 状态目录；模拟站库首次生成要 40 秒左右，保留可加快重复验证
for (const d of ['r2-public-data', 'r2-authority-data']) { rmSync(join(local, d), { recursive: true, force: true }); mkdirSync(join(local, d), { recursive: true }) }
mkdirSync(join(local, 'sim-data'), { recursive: true })
const single = JSON.parse(execFileSync(process.execPath, [join(here, 'make-config.mjs'), 'single'], { encoding: 'utf8' }))
const base = JSON.parse(readFileSync(single.config, 'utf8'))
const reg1 = run(['--register-after-owner-authorization', single.config])
const chk1 = run(['--check', single.config])
step('单站点登记（与线上原版路径一致）', reg1.ok && chk1.out.databaseState === 'registered' && chk1.out.sites.length === 1,
  `站点 ${chk1.out.sites[0].id}：修订 ${chk1.out.sites[0].revision}，命令水位 ${chk1.out.sites[0].commandHigh}，许可水位 ${chk1.out.sites[0].permitHigh}`)

const b = { suffix: 'yiyansim01', id: 'ws_dev_yiyansim01', controlKey: randomBytes(32).toString('hex'), epoch: randomBytes(16).toString('hex'), password: alnum(32) }
const enrollment = { epoch: b.epoch, generation: 7, mask: 3, high: 0, highestN: 0 }
const two = {
  ...base,
  web: { ...base.web, users: [{ ...base.web.users[0], r2: { ...base.web.users[0].r2, [b.id]: ['view', 'control', 'configure'] } }] },
  publicR2: { ...base.publicR2, sites: [
    { id: base.publicR2.id, suffix: base.publicR2.suffix, controlKey: base.publicR2.controlKey, enrollment: base.publicR2.enrollment },
    { id: b.id, suffix: b.suffix, controlKey: b.controlKey, enrollment },
  ] },
  devices: [...base.devices, { id: b.id, username: b.id, clientId: `r2lab_${b.suffix}`, passwordHash: (await imp(join(app, 'lib', 'auth.js'))).hashPassword(b.password),
    up: `r2lab/${b.suffix}/up`, down: `r2lab/${b.suffix}/down`, g2: true, name: '一言仿真站', region: '仿真' }],
}
const twoPath = join(local, 'config', 'config-two.json')
writeFileSync(twoPath, JSON.stringify(two, null, 2) + '\n')
const pre = run(['--check', twoPath], { allowFail: true })
step('追加前预检：未登记的第二站点被拒绝', !pre.ok && /registration or authority mismatch/.test(pre.err), pre.err)
const enroll = run(['--enroll-site-after-owner-authorization', twoPath, b.id])
const chk2 = run(['--check', twoPath])
const aBefore = chk1.out.sites[0], aAfter = chk2.out.sites.find(s => s.id === aBefore.id)
step('追加登记第二站点，既有站点登记与水位不变', enroll.ok && chk2.out.databaseState === 'registered' && chk2.out.sites.length === 2 &&
  aAfter.revision === aBefore.revision && aAfter.commandHigh === aBefore.commandHigh && aAfter.permitHigh === aBefore.permitHigh,
  `站点 A 修订 ${aBefore.revision}→${aAfter.revision}，命令水位 ${aBefore.commandHigh}→${aAfter.commandHigh}；站点 B 修订 ${chk2.out.sites.find(s => s.id === b.id).revision}`)

// ---------- 2. 启动服务 ----------
const service = spawn(process.execPath, [entry, '--start-after-user-authorization', twoPath], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'] })
let serviceLog = ''
service.stdout.on('data', d => { serviceLog += d })
service.stderr.on('data', d => { serviceLog += d })
// 合并版网站使用会话登录：先以站长账号登录拿到 sid，再用 Cookie 调接口
const origin = 'http://127.0.0.1:13381'
let sid = ''
const get = async p => { const r = await fetch(origin + p, { headers: sid ? { Cookie: 'sid=' + sid } : {} }); return { status: r.status, body: await r.json().catch(() => null) } }
const post = async (id, fields) => { const r = await fetch(`${origin}/api/v1/stations/${id}/commands`, { method: 'POST', headers: { Cookie: 'sid=' + sid, Origin: origin }, body: new URLSearchParams(fields) }); return { status: r.status, body: await r.json().catch(() => null) } }
let dev = null, ticker = null, fake = null
const seen = []
try {
  await until('Web 启动', async () => { try { return (await fetch(origin + '/login')).status === 200 } catch { return false } }, 120000)
  step('线上同款入口启动：TLS 8883 + 网页 13381', /mqtt\+tls listening/.test(serviceLog), serviceLog.trim().split('\n').slice(0, 4).join(' | '))

  const login = await fetch(origin + '/auth/login', { method: 'POST', redirect: 'manual', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: 'operator', password: single.web_password }) })
  sid = /sid=([^;]+)/.exec(login.headers.get('set-cookie') || '')?.[1] || ''
  step('站长账号会话登录', login.status === 303 && Boolean(sid), `HTTP ${login.status}`)

  // ---------- 3. 负面用例 ----------
  const tryConnect = opts => new Promise(resolve => {
    const c = mqtt.connect('mqtts://127.0.0.1:8883', { protocolVersion: 4, clean: true, keepalive: 60, reconnectPeriod: 0, connectTimeout: 5000,
      ca: readFileSync(single.ca), servername: single.hostName, ...opts })
    const done = (ok, why) => { try { c.end(true) } catch { /* 忽略 */ } resolve({ ok, why }) }
    c.once('connect', () => done(true, ''))
    c.once('error', e => done(false, e.message))
    setTimeout(() => done(false, 'timeout'), 8000)
  })
  const wrongPass = await tryConnect({ clientId: `r2lab_${b.suffix}`, username: b.id, password: 'wrongpassword' })
  const wrongClient = await tryConnect({ clientId: `ws_air_${b.suffix}`, username: b.id, password: b.password })
  const wrongTopic = await tryConnect({ clientId: `r2lab_${b.suffix}`, username: b.id, password: b.password, will: { topic: 'x', payload: 'y', qos: 1, retain: false } })
  step('错误密码 / 错误客户端标识 / 带遗嘱 均被拒绝', !wrongPass.ok && !wrongClient.ok && !wrongTopic.ok,
    `密码：${wrongPass.why}；客户端标识：${wrongClient.why}；遗嘱：${wrongTopic.why}`)

  // ---------- 4. 站点 A：简易假设备（许可模式） ----------
  const siteA = single.sites[0]
  fake = mqtt.connect('mqtts://127.0.0.1:8883', { protocolVersion: 4, clean: true, keepalive: 60, reconnectPeriod: 0, clientId: siteA.clientId, username: siteA.id, password: siteA.password, ca: readFileSync(single.ca), servername: single.hostName })
  await new Promise((res, rej) => { fake.once('connect', res); fake.once('error', rej) })
  await fake.subscribeAsync([siteA.down, siteA.ack], { qos: 1 })
  const aState = { salt: randomBytes(16), up: 0, lastCommandId: 0, config: { version: 1, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, minute: [480, 960] }, challenge: '0'.repeat(32), selected: 0, offerUp: 0, done: false, probe: false, selection: false }
  const aStatus = patch => buildStatus({ caps: 15, flags: 3, clock_source: 1, utc: Math.floor(Date.now() / 1000), boot_id: 0x12345678, state_epoch: siteA.stateEpoch,
    config: aState.config, command_id: 0, code: 0, reason: 0, last_command_id: aState.lastCommandId, uploaded_id: 0, challenge: aState.challenge, ...patch })
  const aSend = body => { const seq = ++aState.up; fake.publish(siteA.up, seal(siteA.id, Buffer.from(siteA.controlKey, 'hex'), aState.salt, seq, body, true), { qos: 1 }); return seq }
  fake.on('message', (topic, payload) => {
    if (topic !== siteA.down) return
    const r = open(siteA.id, Buffer.from(siteA.controlKey, 'hex'), payload.toString(), aState.salt)
    if (r.plain[0] === 66) { aState.challenge = r.plain.subarray(2, 18).toString('hex'); aSend(aStatus({})); return }
    if (r.plain[0] === 75) { aState.done = true; aState.offerUp = aSend(offer(siteA.stateEpoch, 1)); return }   // 握手确认后主动发 V 提议
    if (r.plain[0] === 118) {
      const sel = parseSelectionReply(r.plain)
      if (!aState.selected) { aState.selected = sel.selected; aSend(confirmation(siteA.stateEpoch, sel.selected, aState.offerUp, r.seq)); return }
      aState.selection = true; return
    }
    const p = parseDown(r.plain)
    if (p.op === 'Q') {
      if (p.command_id >= 0xfffffff0) { aSend(aStatus({ command_id: p.command_id, code: 12 })); aState.probe = true; return }
      aSend(aStatus({}))
      return
    }
    if (p.op === 'C') {
      aState.lastCommandId = Math.max(aState.lastCommandId, p.command_id)
      aState.config = { ...aState.config, version: p.base_version + 1, sample_s: p.config.sample_s, upload_min: p.config.upload_min, minute: p.config.minute }
      aSend(aStatus({ command_id: p.command_id, command_op: 'C', code: 2, applied_version: aState.config.version, last_command_id: aState.lastCommandId }))
      setTimeout(() => aSend(aStatus({})), 1200)
    }
  })
  aSend(aStatus({}))
  await until('站点 A 握手与许可选择', () => aState.done && aState.selection, 20000)
  await until('站点 A 探测应答', () => aState.probe, 20000)
  const stA = (await get('/api/v1/stations/' + siteA.id + '/state')).body
  step('站点 A（假设备）：握手 → 许可选择 → 探测 → 可下发', stA.state.handshake_verified && stA.state.action_ready && stA.state.selection_confirmed,
    `handshake_verified=${stA.state.handshake_verified} action_ready=${stA.state.action_ready} selection_confirmed=${stA.state.selection_confirmed}`)
  const cmdA = await post(siteA.id, { csrf: stA.csrf, request: 'local-a-1', op: 'C', base_version: String(stA.state.config.version), sample_s: '20', upload_min: '2', time1: '08:00', ttl_s: '300' })
  const doneA = await until('站点 A 配置命令完成', async () => { const t = (await get(`/api/v1/stations/${siteA.id}/commands/local-a-1`)).body; return t?.state === 'done' && !t.awaiting_confirmation ? t : null }, 30000)
  step('站点 A：远程配置命令完成（两台设备并存，互不影响）', cmdA.status === 200 && doneA.applied_version === stA.state.config.version + 1, `命令 ${cmdA.body?.command_id} → ${doneA.state}，生效版本 ${doneA.applied_version}`)

  // ---------- 5. 站点 B：一言仿真器（许可模式） ----------
  const cfg = {
    link: normalizeLink({ mode: 'r2', permits: true, mqttUrl: 'mqtts://127.0.0.1:8883', deviceId: b.id, username: b.id, clientId: `r2lab_${b.suffix}`, password: b.password,
      controlKeyHex: b.controlKey, stateEpochHex: b.epoch, topics: { up: `r2lab/${b.suffix}/up`, down: `r2lab/${b.suffix}/down`, ack: `r2lab/${b.suffix}/ack` },
      tls: { ca: readFileSync(single.ca), rejectUnauthorized: true, servername: single.hostName }, photo: { url: '', auth: 'bearer', token: '' } }),
    sim: { timeScale: 5, autoSetClock: true, autoPowerOn: false },
    env: { skyView: 1 },
  }
  dev = new VirtualDevice(cfg, join(local, 'sim-device'))
  dev.on('event', ev => { if (['control', 'net', 'batch'].includes(ev.type)) seen.push(`[${ev.type}] ${ev.text || ev.step || ''}`) })
  ticker = setInterval(() => dev.tick(50), 50)
  await dev.powerOn()
  await until('仿真器上线', () => dev.air.online && dev.link.subscribed, 30000)
  const readyB = await until('站点 B 可下发', async () => { const s = (await get('/api/v1/stations/' + b.id + '/state')).body?.state; return s?.action_ready && s?.selection_confirmed ? s : null }, 40000)
  step('站点 B（仿真器）：握手 → 许可选择 → 探测 → 可下发', readyB.handshake_verified && dev.control.selectionConfirmed && dev.control.probeAnswered,
    `S 帧 ${dev.control.stats.s}，选择 ${dev.control.stats.selections} 次；网站 action_ready=${readyB.action_ready} selection_confirmed=${readyB.selection_confirmed}`)
  const stB = (await get('/api/v1/stations/' + b.id + '/state')).body
  const cmdB = await post(b.id, { csrf: stB.csrf, request: 'local-b-cfg', op: 'C', base_version: String(stB.state.config.version), sample_s: '10', upload_min: '1', time1: '08:00', time2: '16:00', ttl_s: '300' })
  const doneB = await until('站点 B 配置命令完成', async () => { const t = (await get(`/api/v1/stations/${b.id}/commands/local-b-cfg`)).body; return t?.state === 'done' && !t.awaiting_confirmation ? t : null }, 40000)
  step('站点 B：远程配置 C 生效', cmdB.status === 200 && doneB.applied_version === stB.state.config.version + 1 && dev.state.sample_s === 10 && dev.state.upload_min === 1,
    `命令 ${cmdB.body?.command_id} → ${doneB.state}，设备采样 ${dev.state.sample_s}s 上传 ${dev.state.upload_min}min`)
  const batch = await until('站点 B 首批 S1 上传完成', () => dev.upload.stats.done >= 1, 120000, 500)
  const hist = (await get('/api/history?device=' + b.id + '&limit=3')).body
  step('站点 B：S1 批次上传并在网站历史中可见', batch && (hist?.rows || []).length > 0, `完成 ${dev.upload.stats.done} 批；网站历史 ${hist?.total} 条，最新 ${JSON.stringify(hist?.rows?.[0] || {}).slice(0, 120)}`)
  const stB2 = (await get('/api/v1/stations/' + b.id + '/state')).body
  const cmdL = await post(b.id, { csrf: stB2.csrf, request: 'local-b-loc', op: 'L', ttl_s: '600' })
  await sleep(1500)
  const stB3 = (await get('/api/v1/stations/' + b.id + '/state')).body
  const doneL = await until('站点 B 定位命令结束', async () => { const t = (await get(`/api/v1/stations/${b.id}/commands/local-b-loc`)).body; return ['done', 'failed'].includes(t?.state) && !t.awaiting_confirmation ? t : null }, 40000, 800)
  step('站点 B：远程定位 L 明确回“不支持”（许可定位流程默认关闭，不触发停控）', cmdL.status === 200 && doneL.state === 'failed' && doneL.code === 13 && !stB3?.state?.blocked,
    `命令 ${cmdL.body?.command_id} → ${doneL.state}，code=${doneL.code}`)
  const stA2 = (await get('/api/v1/stations/' + siteA.id + '/state')).body
  step('两台设备并存：站点 A 状态未受站点 B 影响', stA2.state.online && !stA2.state.blocked && stA2.state.config.sample_s === 20, `站点 A 采样 ${stA2.state.config.sample_s}s，blocked=${stA2.state.blocked}`)
} catch (e) {
  let extra = ''
  try {
    const st = (await get('/api/v1/stations/' + b.id + '/state')).body
    const cmd = (await get(`/api/v1/stations/${b.id}/commands/local-b-loc`)).body
    extra = `\n站点 B 状态：blocked=${st?.state?.blocked} action_ready=${st?.state?.action_ready} selection_confirmed=${st?.state?.selection_confirmed} gnss_busy=${st?.state?.gnss_busy} permit_review=${st?.state?.permit_review}`
      + `\n定位命令：${JSON.stringify(cmd).slice(0, 500)}`
      + `\n仿真器控制事件：\n${seen.slice(-30).join('\n')}`
      + `\n仿真器 GNSS：${JSON.stringify(dev?.gnss.snapshot()).slice(0, 300)}`
  } catch (err) { extra = '\n诊断失败：' + err.message }
  step('本机类生产验证中断', false, (e.stack || e.message) + extra + '\n' + serviceLog.slice(-600))
} finally {
  if (ticker) clearInterval(ticker)
  if (dev) await dev.powerCut().catch(() => {})
  if (fake) await new Promise(r => { try { fake.end(true, {}, r) } catch { r() } })
  service.kill('SIGTERM')
  await sleep(1500)
}
const failed = steps.filter(s => !s.ok).length
console.log(`\n${steps.length - failed}/${steps.length} 步通过`)
process.exit(failed ? 1 : 0)
