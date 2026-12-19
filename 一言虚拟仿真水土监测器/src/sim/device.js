// 虚拟设备主控：上电自检 → 挂载 TF → 恢复配置 → 周期采样 → 封批上传 → 命令处理。
// 依据：StationA3/Src/station.c（主循环与采样调度）、a2_upload.c（上传窗口与封批）、
//       a3_app.c/a3_state.c（配置与任务）、a3_power.c（INA226）、main.c（挂载重试、开机流程）。
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Scheduler, Token, DeviceClock, AbortError } from './core.js'
import { Environment, SCENARIOS } from './env.js'
import { ProbeModel, probeError, hex } from './probe.js'
import { TfCard, TF_CONST } from './tf.js'
import { Air780, MODEM_FAULTS } from './air780.js'
import { GnssTask } from './gnss.js'
import { Camera, CAM_FAULTS } from './camera.js'
import { Screen } from './screen.js'
import { Uploader } from './uploader.js'
import { R2Control } from './r2control.js'
import { Link } from '../net/link.js'
import { PhotoUploader } from '../net/photo.js'
import { CODE } from '../net/a3.js'

const hex8 = n => (n >>> 0).toString(16).padStart(8, '0')
const RAM_CAP = 64
const DEFAULT_STATE = { version: 1, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, count: 2, minute: [480, 960, 0, 0] }
export const TF_FAULTS = { none: '正常', no_card: '未插卡', write_error: '写入失败', read_error: '读取失败', full: '存储卡已满' }
export const POWER_FAULTS = { none: '正常', ina_fault: 'INA226 无应答', undervoltage: '输入电压偏低（10.5 V）' }
export const PROBE_FAULTS = { none: '正常', TIMEOUT: '探针超时（无应答）', CRC: '探针校验失败', LENGTH: '探针数据长度异常', HEADER: '探针报文头异常', UART: '探针串口异常', FRAME_GAP: '探针报文中断', TX_TIMEOUT: '探针发送超时', EXCEPTION: '探针返回异常帧' }
export const GNSS_FAULTS = { none: '正常', gnss_error: '模组拒绝启动 GNSS', gnss_off_stuck: 'GNSS 关机不响应（OFF WARN）' }
const LOG_TYPES = new Set(['at', 'rs485', 'mqtt', 'tf', 'photo', 'camera', 'gnss', 'net', 'batch', 'ui', 'sys', 'control', 'power'])

/** 底板电源与 INA226（U28，15 mΩ 分流，1 s 轮询；无电池 SOC） */
class PowerModel {
  constructor (dev) { this.dev = dev; this.mv = 12000; this.ma = 75; this.valid = true; this.fault = 'none'; this.supply = 12.0 }
  step (dtSec) {
    const d = this.dev
    if (this.fault === 'ina_fault') { this.valid = false; this.mv = 0; this.ma = 0; return }
    this.valid = true
    let ma = 75                                              // 12 V × 70~80 mA（未接 Air/探针）
    if (d.air.powered) ma += d.air.online ? 42 : 18
    if (d.air.busy && d.air.online) ma += 95 + Math.random() * 60    // 发射突发
    if (d.screen.on) ma += 6 + d.state.brightness * 0.12
    if (d.gnss.busy) ma += 28
    if (d.camera.busy) ma += d.camera.state === 'FRAME' ? 210 : 60
    if (d.probe.powered) ma += 12
    this.ma += (ma - this.ma) * Math.min(1, dtSec * 2.5)
    const supply = this.fault === 'undervoltage' ? 10.5 : 12.0
    this.supply = supply
    this.mv = Math.round(supply * 1000 * (1 - 0.004 * Math.random()) - this.ma * 0.02)
    this.ma = Math.round(this.ma)
  }
}

/** 发布队列：应用层最小间隔（默认 700 ms）+ 每分钟上限（服务端 120 条/连接，留余量取 110） */
class PublishQueue {
  constructor (dev) { this.dev = dev; this.hi = []; this.lo = []; this.last = 0; this.window = []; this.busy = false }
  send (payload, opts = {}) {
    return new Promise(resolve => { (opts.hi ? this.hi : this.lo).push({ payload, opts, resolve }); this.pump() })
  }
  flush (result) { for (const item of [...this.hi, ...this.lo]) item.resolve(result); this.hi = []; this.lo = [] }
  async pump () {
    if (this.busy) return
    this.busy = true
    const dev = this.dev, token = dev.mcuToken
    try {
      while (this.hi.length || this.lo.length) {
        // 低优先级队列积压过多时丢弃最旧的样本帧（上传状态机按位图回执补缺，不会丢数据）
        while (this.lo.length > 400) this.lo.shift().resolve({ ok: false, result: 'DROPPED' })
        const item = this.hi.length ? this.hi.shift() : this.lo.shift()
        const interval = dev.cfg.link.publishIntervalMs || 700
        const wait = this.last + interval - Date.now()
        if (wait > 0) await dev.sched.realSleep(wait, token)
        const cutoff = Date.now() - 60000
        this.window = this.window.filter(t => t > cutoff)
        if (this.window.length >= 110) { (item.opts.hi ? this.hi : this.lo).unshift(item); await dev.sched.realSleep(1000, token); continue }
        this.last = Date.now()
        this.window.push(this.last)
        let r
        try { r = await dev.air.publish(dev.cfg.link.topics.up, item.payload, token) } catch (e) { r = { ok: false, result: e.name === 'AbortError' ? 'RESET' : e.message } }
        item.resolve(r)
      }
    } catch (e) {
      if (!(e instanceof AbortError)) dev.log('sys', { text: `发布队列异常：${e.message}`, level: 'error' })
      this.flush({ ok: false, result: 'RESET' })
    } finally { this.busy = false }
  }
}

export class VirtualDevice extends EventEmitter {
  constructor (cfg, dataDir) {
    super()
    this.cfg = cfg
    this.dataDir = dataDir
    this.sched = new Scheduler()
    this.clock = new DeviceClock()
    this.env = new Environment(cfg.env)
    this.probe = new ProbeModel()
    this.tf = new TfCard(path.join(dataDir, 'tf'), cfg.link.deviceId)
    this.power = new PowerModel(this)
    this.link = new Link(cfg.link)
    this.air = new Air780(this)
    this.gnss = new GnssTask(this)
    this.camera = new Camera(this)
    this.screen = new Screen(this)
    this.upload = new Uploader(this)
    this.control = new R2Control(this)
    this.photoUp = new PhotoUploader(this)
    this.pubq = new PublishQueue(this)
    this.control.configure()
    this.state = { ...DEFAULT_STATE, minute: [...DEFAULT_STATE.minute] }
    this.powered = false
    this.mcuToken = null
    this.modemToken = null
    this.timeScale = cfg.sim?.timeScale || 1
    this.bootId = (randomBytes(4).readUInt32LE(0) >>> 0) || 1
    this.sampleSeq = 0
    this.lastSample = null
    this.prevRecord = null
    this.ramQueue = []
    this.pending = []              // 未封批样本
    this.lost = 0
    this.uploadedPhotoId = 0
    this.ioBusy = false
    this.lastAirService = 0
    this.eventSeq = 0
    this.events = []
    this.fibers = new Set()
    this.health = { boot: 0, late_ms: 0, missed: 0, lost: 0, save_ms: 0, mount_ms: 0, ui_ms: 0, air_gap_ms: 0, overflow: 0, uart_errors: 0 }
    this.stats = { boots: 0, samples: 0, powerCuts: 0, resets: 0, pongs: 0, downIgnored: 0 }
    this.link.on('message', (topic, payload) => this.onLinkMessage(topic, payload))
    this.link.on('close', () => this.log('net', { step: 'CLOSED', detail: 'MQTT 连接已关闭', level: 'warn' }))
    this.link.on('error', () => {})          // 错误已在 AT 对话与日志中体现
  }

  // ---------------- 日志与事件 ----------------
  /** 写一条运行日志（界面“报文/日志”面板），同时作为 EventEmitter 事件广播 */
  emit (type, data = {}) {
    if (!LOG_TYPES.has(type)) return super.emit(type, data)
    const ev = { id: ++this.eventSeq, at: Date.now(), sim: Math.round(this.sched.now), type, ...data }
    this.events.push(ev)
    if (this.events.length > 1200) this.events.splice(0, this.events.length - 1200)
    return super.emit('event', ev)
  }
  log (type, data) { return this.emit(type, data) }

  spawn (name, promise) {
    const p = promise.catch(e => { if (!(e instanceof AbortError)) this.log('sys', { text: `${name} 协程异常：${e.message}`, level: 'error' }) })
    this.fibers.add(p)
    p.finally(() => this.fibers.delete(p))
    return p
  }

  // ---------------- 电源与复位 ----------------
  async powerOn () {
    if (this.powered) return
    this.powered = true
    this.stats.boots++
    this.mcuToken = new Token('mcu')
    this.modemToken = new Token('modem')
    this.health = { boot: this.bootId, late_ms: 0, missed: 0, lost: 0, save_ms: 0, mount_ms: 0, ui_ms: 0, air_gap_ms: 0, overflow: 0, uart_errors: 0 }
    this.lastAirService = this.sched.now
    this.log('sys', { text: `12 V 上电（第 ${this.stats.boots} 次开机）`, level: 'ok' })
    this.spawn('modem', this.air.run(this.modemToken))
    this.spawn('urc', this.air.urcLoop(this.modemToken))
    this.spawn('control', this.control.run(this.modemToken))
    this.spawn('boot', this.boot(this.mcuToken))
  }

  /** 12 V 断电：RAM 队列与未确认定位帧丢失，VBAT 掉电 → 时钟回到未校时 */
  async powerCut () {
    if (!this.powered) return
    this.powered = false
    this.stats.powerCuts++
    this.mcuToken?.abort('power_cut')
    await this.air.powerOff()
    this.modemToken?.abort('power_cut')
    this.tf.unmount()
    this.ramQueue = []
    this.pending = []
    this.clock.clear()
    this.screen.setOn(false)
    this.pubq.flush({ ok: false, result: 'POWER_OFF' })
    this.log('sys', { text: '12 V 断电：RAM 队列与未确认定位帧丢失，时钟回到未校时', level: 'warn' })
  }

  /** 核心板复位键：只复位 MCU，不复位 Air780EG；RAM 队列丢失 */
  mcuReset () {
    if (!this.powered) return
    this.stats.resets++
    this.mcuToken?.abort('mcu_reset')
    this.pubq.flush({ ok: false, result: 'RESET' })
    this.ramQueue = []
    this.pending = []
    this.gnss.outbox = []
    this.gnss.queue = []
    this.camera.queue = []
    this.screen.home()
    this.screen.setOn(true)
    this.health = { boot: this.bootId, late_ms: 0, missed: 0, lost: 0, save_ms: 0, mount_ms: 0, ui_ms: 0, air_gap_ms: 0, overflow: 0, uart_errors: 0 }
    this.mcuToken = new Token('mcu')
    this.log('sys', { text: '核心板复位键：只复位 MCU，Air780EG 保持当前会话；RAM 队列丢失', level: 'warn' })
    this.spawn('boot', this.boot(this.mcuToken))
  }

  // ---------------- 开机流程 ----------------
  async boot (token) {
    const s = this.sched
    this.screen.setOn(true)
    this.screen.home()
    if (this.clock.source === 'UNSET' && this.cfg.sim?.autoSetClock !== false) {
      this.clock.set(Math.floor(Date.now() / 1000), 'RTC')
      this.log('sys', { text: '时钟：仿真器按真实时间自动校时（可在“仿真设置”关闭，关闭后需在屏幕或面板手动校时）' })
    }
    await s.sleep(200, token)                         // LCD 初始化与相机复位保持
    this.mountTf()
    this.spawn('sample', this.sampleLoop(token))
    this.spawn('window', this.windowLoop(token))
    this.spawn('schedule', this.scheduleLoop(token))
    this.spawn('health', this.healthLoop(token))
    this.spawn('ram', this.flushRamLoop(token))
    this.spawn('mount', this.mountRetryLoop(token))
    this.spawn('gnss', this.gnss.runLoop(token))
    this.spawn('gnssResend', this.gnss.resendLoop(token))
    this.spawn('camera', this.camera.runLoop(token))
    this.spawn('upload', this.upload.runLoop(token))
  }

  mountTf () {
    const t0 = Date.now()
    const r = this.tf.mount()
    this.health.mount_ms = Math.max(this.health.mount_ms, Date.now() - t0)
    if (r.ok) {
      const usage = this.tf.usage()
      this.log('tf', { text: `存储卡已挂载：W2LOG/SL${String(this.tf.part).padStart(6, '0')}.BIN 已用 ${this.tf.used} 条，照片 ${this.tf.listPhotos().length} 张，占用 ${(usage.bytes / 1024).toFixed(1)} KB`, level: 'ok' })
      this.afterMount()
    } else {
      this.log('tf', { text: `存储卡挂载失败：${r.error}（15 秒后重试）`, level: 'error' })
    }
    return r
  }

  afterMount () {
    const ackFile = this.tf.ackFile(1)
    const binding = fs.existsSync(ackFile) && fs.statSync(ackFile).size >= 512
    if (!binding) this.log('tf', { text: 'ACK MISSING：W2ACK/AQ000001.BIN 不存在或不足 512 字节', level: 'warn' })
    const prev = this.tf.readRecent(1)[0] || null
    this.prevRecord = prev ? { boot: prev.boot, seq: prev.seq, ok: prev.error === 0 } : null
    if (prev && prev.boot === this.bootId) { this.bootId = (prev.boot + 1) >>> 0; this.health.boot = this.bootId }
    const page = this.tf.loadConfig()
    if (page && !this.validateConfig({ ...page, minute: page.minute })) {
      this.state = { version: page.version, sample_s: page.sample_s, upload_min: page.upload_min, dark_s: page.dark_s, brightness: page.brightness, count: page.count, minute: page.minute }
      this.log('sys', { text: `已从存储卡恢复配置 v${page.version}：采样 ${page.sample_s}s 上传 ${page.upload_min}min 息屏 ${page.dark_s}s 亮度 ${page.brightness}%` })
    } else {
      const r = this.tf.saveConfig({ ...this.state, nextId: 0, boot: this.bootId })
      this.log('sys', { text: r.ok ? '存储卡无有效配置，已写入默认配置' : `默认配置写入失败：${r.error}`, level: r.ok ? undefined : 'warn' })
    }
    // 照片组号与图号必须接着卡上已有的继续编（网站以 设备+媒体代号+组号+槽位 判重）
    const groups = this.tf.listPhotos().map(p => p.group)
    if (groups.length) this.camera.groupSeq = Math.max(this.camera.groupSeq, ...groups)
    this.recoverUnsealed(prev)
    this.screen.dirty = true
  }

  /** 开机恢复：重排未确认的已封批次，并把上轮未封尾的记录封成短批 */
  recoverUnsealed (prev) {
    const journal = this.tf.replayAck()
    const sealed = new Map()
    for (const j of journal) {
      const key = `${hex8(j.boot)}:${hex8(j.seq)}`
      const cur = sealed.get(key) || { boot: j.boot, seq: j.seq, total: j.total, confirmed: false }
      if (j.kind === 2) cur.confirmed = true
      sealed.set(key, cur)
    }
    const total = this.tf.totalSamples()
    const scan = Math.min(total, 400)
    const recs = []
    for (let i = 0; i < scan; i++) { const r = this.tf.readAt(total - 1 - i); if (r) recs.push(r) }
    recs.reverse()
    let lastSealedKey = null
    for (const b of sealed.values()) {
      const end = { boot: b.boot, seq: b.seq + b.total - 1 }
      if (!lastSealedKey || end.boot > lastSealedKey.boot || (end.boot === lastSealedKey.boot && end.seq > lastSealedKey.seq)) lastSealedKey = end
      if (!b.confirmed) {
        const part = recs.filter(r => r.boot === b.boot && r.seq >= b.seq && r.seq < b.seq + b.total)
        if (part.length === b.total) {
          this.upload.enqueue({ batch: hex8(b.boot) + hex8(b.seq), total: b.total, recs: part, boot: b.boot, seq: b.seq, sealedAt: this.sched.now, reason: '恢复' })
          this.log('batch', { text: `恢复未确认批次 ${hex8(b.boot)}${hex8(b.seq)}（${b.total} 条）`, level: 'warn' })
        }
      }
    }
    const after = lastSealedKey
      ? recs.filter(r => r.boot > lastSealedKey.boot || (r.boot === lastSealedKey.boot && r.seq > lastSealedKey.seq))
      : recs
    if (after.length) {
      this.pending = after
      this.sampleSeq = Math.max(this.sampleSeq, ...after.map(r => r.seq))
      this.log('batch', { text: `上轮未封尾记录 ${after.length} 条，开机自动封存` })
      this.sealBatches('开机封存')
    } else if (prev) this.sampleSeq = Math.max(this.sampleSeq, prev.seq)
  }

  // ---------------- 采样 ----------------
  async sampleLoop (token) {
    const s = this.sched
    await s.sleep(3000, token)                       // 上电 +3 s 首采
    let next = s.now
    while (!token.aborted) {
      const due = next + this.state.sample_s * 1000
      if (s.now < due) { await s.sleep(Math.min(200, due - s.now), token); continue }
      const late = s.now - due
      this.health.late_ms = Math.max(this.health.late_ms, Math.round(late))
      if (late > this.state.sample_s * 1000) this.health.missed += Math.floor(late / (this.state.sample_s * 1000))
      try { await this.sampleOnce(token) } catch (e) { if (e instanceof AbortError) return; this.log('sys', { text: `采样异常：${e.message}`, level: 'error' }) }
      next = due
    }
  }

  async sampleOnce (token) {
    const s = this.sched
    this.ioBusy = true
    try {
      const tx = this.probe.transact(this.env.truth())
      this.log('rs485', { dir: 'tx', text: hex(tx.request), note: '01 03 读保持寄存器 0x0000 起 4 个' })
      await s.sleep(Math.min(tx.ms, 500), token)      // 发送超时 100 ms / 接收超时 500 ms
      this.log('rs485', { dir: 'rx', text: tx.response ? hex(tx.response) : '(无应答)', note: tx.response ? '13 字节应答' : `超时（${tx.fault}）`, level: tx.response ? undefined : 'warn' })
      const p = tx.parsed
      let error = p.error
      if (error === 0 && (p.water_x10 > 1000 || p.ph_x10 > 140)) error = 'range'
      const rec = {
        boot: this.bootId, seq: ++this.sampleSeq, utc: this.clock.utc >>> 0, uptime_ms: Math.round(s.now),
        temp_x10: p.temp_x10, water_x10: p.water_x10, ec: p.ec, ph_x10: p.ph_x10, error,
      }
      let stored = false
      if (this.tf.mounted) {
        const r = this.tf.appendSample({ ...rec, error: error === 'range' ? 9 : error })
        if (r.ok) { stored = true; this.health.save_ms = Math.max(this.health.save_ms, r.ms) } else this.log('tf', { text: `写卡失败：${r.error}`, level: 'error' })
      }
      if (!stored) {
        if (this.ramQueue.length < RAM_CAP) this.ramQueue.push(rec)
        else { this.lost++; this.health.lost++ }
      }
      this.pending.push(rec)
      this.lastSample = rec
      this.stats.samples++
      this.screen.dirty = true
      return rec
    } finally { this.ioBusy = false }
  }

  /** 上传窗口：按开机节拍，每 upload_min 封批一次 */
  async windowLoop (token) {
    const s = this.sched
    this.windowNext = s.now + this.state.upload_min * 60000
    while (!token.aborted) {
      if (s.now < this.windowNext) { await s.sleep(Math.min(500, this.windowNext - s.now), token); continue }
      this.sealBatches('窗口')
      this.windowNext += this.state.upload_min * 60000
    }
  }

  /** 上传周期变化后重新起算窗口（已冻结的旧批保持身份） */
  rewindow () { this.windowNext = this.sched.now + this.state.upload_min * 60000 }

  sealBatches (reason) {
    if (!this.pending.length) return 0
    const recs = this.pending.splice(0)
    let n = 0
    for (let i = 0; i < recs.length; i += 40) {
      const part = recs.slice(i, i + 40)
      const batch = { batch: hex8(part[0].boot) + hex8(part[0].seq), total: part.length, recs: part, boot: part[0].boot, seq: part[0].seq, sealedAt: this.sched.now, reason }
      this.upload.enqueue(batch)
      this.tf.appendAck({ kind: 1, queue: this.upload.queue.length, boot: batch.boot, seq: batch.seq, total: batch.total, valid: part.filter(r => r.error === 0).length, bitmap: Buffer.alloc(40) })
      n++
    }
    this.log('batch', { text: `封批 ${n} 批，共 ${recs.length} 条（${reason}）` })
    return n
  }

  onBatchFinished (batch, status, saved, valid) {
    const bitmap = Buffer.alloc(40)
    for (let i = 0; i < batch.total; i++) if (i < saved) bitmap[i >> 3] |= 1 << (i & 7)
    this.tf.appendAck({ kind: status === 'MISSING' ? 3 : 2, queue: 0, boot: batch.boot, seq: batch.seq, total: batch.total, valid, bitmap })
  }

  /** 定时拍照：每天最多 4 组，未校时不执行 */
  async scheduleLoop (token) {
    const s = this.sched
    let lastKey = ''
    while (!token.aborted) {
      await s.sleep(2000, token)
      if (this.clock.source === 'UNSET' || !this.state.count) continue
      const bj = this.clock.beijing()
      const slot = Math.floor(bj.minuteOfDay / 5)
      const key = `${bj.date}#${slot}`
      if (key === lastKey) continue
      if (this.state.minute.slice(0, this.state.count).some(m => Math.floor(m / 5) === slot)) {
        lastKey = key
        this.requestPhoto(4, 'scheduled')
      }
    }
  }

  async healthLoop (token) {
    const s = this.sched
    while (!token.aborted) {
      await s.sleep(1000, token)
      if (this.air.online && this.lastAirService) this.health.air_gap_ms = Math.min(120000, Math.max(this.health.air_gap_ms, Math.round(s.now - this.lastAirService)))
      this.health.overflow = this.air.stats.atFail > 0 ? 0 : 0
    }
  }

  async flushRamLoop (token) {
    const s = this.sched
    while (!token.aborted) {
      await s.sleep(200, token)
      if (!this.tf.mounted || !this.ramQueue.length) continue
      const rec = this.ramQueue.shift()
      const r = this.tf.appendSample({ ...rec, error: rec.error === 'range' ? 9 : rec.error })
      if (!r.ok) { this.ramQueue.unshift(rec); await s.sleep(1000, token) }
    }
  }

  async mountRetryLoop (token) {
    const s = this.sched
    while (!token.aborted) {
      await s.sleep(15000, token)
      if (!this.tf.mounted) this.mountTf()
    }
  }

  // ---------------- 配置与时钟 ----------------
  validateConfig (c) {
    if (!(c.version >= 1)) return 'CFG INVALID'
    if (!(c.sample_s >= 10 && c.sample_s <= 3600)) return 'CFG INVALID'
    if (!(c.upload_min >= 1 && c.upload_min <= 120)) return 'CFG INVALID'
    if (!(c.dark_s >= 15 && c.dark_s <= 3600)) return 'CFG INVALID'
    if (!(c.brightness >= 5 && c.brightness <= 100)) return 'CFG INVALID'
    if (!(c.count >= 0 && c.count <= 4)) return 'CFG INVALID'
    const m = c.minute.slice(0, c.count)
    if (!m.every((v, i) => Number.isInteger(v) && v >= 0 && v < 1440 && (i === 0 || v > m[i - 1]))) return 'CFG INVALID'
    return null
  }

  /** 本地改配置（屏幕或面板）：改周期会先封存未封尾记录；写入 W3STATE 后版本号 +1 */
  setConfig (patch, source = 'ui') {
    if (this.ioBusy) return { ok: false, error: 'BUSY' }
    const next = { ...this.state, ...patch }
    if (patch.minute) next.minute = [...next.minute.slice(0, 4), 0, 0, 0, 0].slice(0, 4)
    const err = this.validateConfig(next)
    if (err) return { ok: false, error: err }
    if (!this.tf.mounted) return { ok: false, error: 'NO TF' }
    const uploadChanged = next.upload_min !== this.state.upload_min
    if (next.sample_s !== this.state.sample_s || uploadChanged) this.sealBatches('改周期')
    next.version = this.state.version + 1
    const r = this.tf.saveConfig({ ...next, nextId: 0, boot: this.bootId })
    if (!r.ok) return { ok: false, error: r.error }
    this.state = next
    if (uploadChanged) this.rewindow()
    this.screen.dirty = true
    this.log('sys', { text: `配置已保存 v${next.version}（${source}）：采样 ${next.sample_s}s 上传 ${next.upload_min}min 息屏 ${next.dark_s}s 亮度 ${next.brightness}% 定时 ${next.minute.slice(0, next.count).join('/')}`, level: 'ok' })
    return { ok: true, version: next.version }
  }

  setDailyTime (slot, minute) {
    const enabled = this.state.minute.slice(0, this.state.count)
    if (minute === null || minute === undefined) {
      if (slot >= enabled.length) return { ok: false, error: 'RANGE' }
      enabled.splice(slot, 1)
    } else if (slot < enabled.length) enabled[slot] = minute
    else if (enabled.length < 4) enabled.push(minute)
    else return { ok: false, error: 'FULL' }
    enabled.sort((a, b) => a - b)
    return this.setConfig({ minute: [...enabled, 0, 0, 0, 0].slice(0, 4), count: enabled.length }, 'ui')
  }

  /** R2 远程配置命令 C 的落地：返回 { ok, version } 或 { ok:false, code, reason } */
  applyRemoteConfig ({ sample_s, upload_min, minute }) {
    const next = { ...this.state, sample_s, upload_min, count: minute.length, minute: [...minute, 0, 0, 0, 0].slice(0, 4) }
    const err = this.validateConfig(next)
    if (err) return { ok: false, code: CODE.BAD_ARGUMENT, reason: 0 }
    const uploadChanged = next.upload_min !== this.state.upload_min
    if (next.sample_s !== this.state.sample_s || uploadChanged) this.sealBatches('远程改周期')
    next.version = this.state.version + 1
    const r = this.tf.saveConfig({ ...next, nextId: 0, boot: this.bootId })
    if (!r.ok) return { ok: false, code: CODE.STORAGE_ERROR, reason: 2 }
    this.state = next
    if (uploadChanged) this.rewindow()
    this.screen.dirty = true
    this.log('sys', { text: `远程配置已生效 v${next.version}：采样 ${sample_s}s 上传 ${upload_min}min 定时 ${minute.join('/')}`, level: 'ok' })
    return { ok: true, version: next.version }
  }

  setClock (utc, source = 'RTC') {
    this.clock.set(utc, source)
    this.screen.dirty = true
    this.log('sys', { text: `时钟已设置（${source}）：北京时间 ${this.clock.beijing().date} ${this.clock.beijing().time}` })
    return { ok: true }
  }

  // ---------------- 业务请求 ----------------
  requestPhoto (count, source = 'local') {
    if (!this.tf.mounted) return { ok: false, error: 'NO TF' }
    return this.camera.shoot(count, { source })
  }
  requestLocate (source = 'local') { return this.gnss.request({ source }) }
  requestUpload () {
    if (!this.tf.mounted || this.ramQueue.length) return { ok: false, error: 'REJECTED' }
    return { ok: true, batches: this.sealBatches('手动上传') }
  }

  /** 照片逐张串行上传（服务端对并发 complete 会返回 verify_busy / transaction_active） */
  uploadPhoto (photo) {
    if (!this.photoUp.enabled) return Promise.resolve()
    this.photoChain = (this.photoChain || Promise.resolve()).then(() => this._uploadPhoto(photo)).catch(() => {})
    return this.photoChain
  }

  async _uploadPhoto (photo) {
    if (this.camera.uploadBlocked) {
      this.log('photo', { dir: 'info', text: `照片 ${photo.photo_id} 未上传：此前出现身份冲突，需人工核对后解除`, level: 'warn' })
      return
    }
    const r = await this.photoUp.upload(photo)
    if (r.ok) { this.uploadedPhotoId = Math.max(this.uploadedPhotoId, photo.photo_id); this.camera.stats.uploads++ } else this.camera.stats.uploadFails++
    if (!r.ok && r.error === 'identity_conflict') {
      // 与网站已有身份或同组元数据矛盾：停传核查，不自动换号
      this.camera.uploadBlocked = true
      this.log('photo', { dir: 'info', text: '照片身份冲突（409 identity_conflict）：已停止上传。常见原因是换卡或清空 data/tf 后编号与网站已有记录重复；核对后可执行“换一组编号并恢复上传”。', level: 'error' })
    }
    this.log('photo', { dir: 'info', text: r.ok ? `照片 ${photo.photo_id} 上传完成（${r.ms} ms）` : `照片 ${photo.photo_id} 上传失败：${r.error}`, level: r.ok ? 'ok' : 'error' })
  }

  readHistory (index) {
    if (!this.tf.mounted) return null
    const total = this.tf.totalSamples()
    if (total === 0) return null
    const global = total - 1 - Math.max(0, index)
    return this.tf.readAt(global)
  }
  findByTime (utc) {
    const total = this.tf.totalSamples()
    for (let i = 0; i < Math.min(total, 5000); i++) {
      const rec = this.tf.readAt(total - 1 - i)
      if (!rec) continue
      if (rec.utc && rec.utc <= utc) return { index: i, rec }
    }
    return null
  }
  probeErrorCn (code) {
    if (code === 'range' || code === 9) return '超量程'
    return probeError(code)?.cn || '异常'
  }

  // ---------------- 通信 ----------------
  /** 应用层上行：进入发布队列（限速 + 最小间隔） */
  sendApp (payload, opts = {}) {
    const text = typeof payload === 'string' ? payload : payload.toString('utf8')
    this.log('mqtt', { dir: 'tx', topic: this.cfg.link.topics.up, text, kind: opts.kind || 'app' })
    return this.pubq.send(text, opts)
  }

  onLinkMessage (topic, payload) {
    const text = payload.toString('utf8')
    const link = this.cfg.link
    if (topic === link.topics.ack) {
      this.log('mqtt', { dir: 'rx', topic, text, kind: 'ack' })
      if (!this.upload.onAck(text)) this.gnss.onAck(text)
    } else if (topic === link.topics.down) {
      this.log('mqtt', { dir: 'rx', topic, text, kind: 'down' })
      this.handleDown(text)
    }
  }

  handleDown (text) {
    if (text.startsWith('A3.')) { this.control.onDown(text); return }
    if (/^ping/i.test(text)) {
      const re = text.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40)
      this.stats.pongs++
      this.sendApp(JSON.stringify({ v: 1, type: 'pong', device_id: this.cfg.link.deviceId, boot_id: hex8(this.bootId), re, uptime_ms: Math.round(this.sched.now) }), { kind: 'pong' })
      return
    }
    this.stats.downIgnored++
  }

  // ---------------- 主循环 ----------------
  tick (realMs) {
    if (!this.powered) return
    const dt = realMs * this.timeScale
    this.sched.advance(dt)
    const hour = this.clock.source === 'UNSET' ? 12 : this.clock.beijing().h
    this.env.step(dt / 1000, hour)
    this.power.step(dt / 1000)
    const t0 = performance.now()
    this.screen.refresh()
    this.health.ui_ms = Math.max(this.health.ui_ms, Math.round(performance.now() - t0))
  }

  /** 界面快照 */
  snapshot () {
    const cfg = this.cfg.link
    return {
      at: Date.now(), sim_ms: Math.round(this.sched.now), time_scale: this.timeScale, powered: this.powered, io_busy: this.ioBusy,
      device: { id: cfg.deviceId, client_id: cfg.clientId, username: cfg.username, host: cfg.host, port: cfg.port, mode: cfg.mode, mqtt_url: cfg.mqttUrl, topics: cfg.topics },
      boot_id: hex8(this.bootId), sample_seq: this.sampleSeq,
      clock: { source: this.clock.source, utc: this.clock.utc, beijing: this.clock.source === 'UNSET' ? null : this.clock.beijing() },
      state: { ...this.state },
      last_sample: this.lastSample, prev_record: this.prevRecord, ram: this.ramQueue.length, pending: this.pending.length, lost: this.lost,
      health: { ...this.health },
      env: this.env.snapshot(),
      probe: { fault: this.probe.fault, fault_rate: this.probe.faultRate, powered: this.probe.powered, last: this.lastSample ? { error: this.lastSample.error, error_cn: this.lastSample.error === 0 ? '正常' : this.probeErrorCn(this.lastSample.error) } : null },
      tf: { mounted: this.tf.mounted, fault: this.tf.fault, part: this.tf.part, used: this.tf.used, saved: this.tf.stats.saved, photos: this.tf.stats.photos, bytes: this.tf.stats.bytes, errors: this.tf.stats.errors, last_error: this.tf.lastError, total: this.tf.totalSamples() },
      power: { mv: this.power.mv, ma: this.power.ma, valid: this.power.valid, fault: this.power.fault, supply: this.power.supply },
      air: { state: this.air.state, powered: this.air.powered, lcd: this.air.lcdState(), phase: this.air.phase, fault: this.air.fault, cfun: this.air.cfun, cereg: this.air.cereg, cgatt: this.air.cgatt, csq: this.air.csq, sim_state: this.air.simState, mqtt: this.air.mqttState, session_fails: this.air.sessionFails, backoff_ms: this.air.backoffMs, resets: this.air.resetCount, stats: { ...this.air.stats }, gnss_on: this.air.gnssOn },
      link: { connected: this.link.connected, subscribed: this.link.subscribed, url: this.link.url, stats: { ...this.link.stats }, last_error: this.link.lastError },
      upload: this.upload.snapshot(),
      gnss: this.gnss.snapshot(),
      camera: { ...this.camera.snapshot(), upload_blocked: this.camera.uploadBlocked },
      control: this.control.snapshot(),
      photo_up: { enabled: this.photoUp.enabled, active: this.photoUp.active, stats: { ...this.photoUp.stats } },
      screen: this.screen.snapshot(),
      stats: { ...this.stats }, boot_count: this.stats.boots, reset_count: this.stats.resets, power_cuts: this.stats.powerCuts,
      faults: { probe: PROBE_FAULTS, modem: MODEM_FAULTS, tf: TF_FAULTS, power: POWER_FAULTS, gnss: GNSS_FAULTS, camera: CAM_FAULTS, scenarios: SCENARIOS },
    }
  }

  /** 界面/命令行指令入口 */
  async command (name, args = {}) {
    switch (name) {
      case 'power_on': await this.powerOn(); return { ok: true }
      case 'power_cut': await this.powerCut(); return { ok: true }
      case 'mcu_reset': this.mcuReset(); return { ok: true }
      case 'key': this.screen.key(args.k, Boolean(args.long)); return { ok: true }
      case 'touch': this.screen.touch(Number(args.x), Number(args.y)); return { ok: true }
      case 'lcd': this.screen.setOn(Boolean(args.on)); return { ok: true }
      case 'set_config': return this.setConfig(args.patch || {}, 'panel')
      case 'set_daily': return this.setDailyTime(Number(args.slot), args.minute === null ? null : Number(args.minute))
      case 'set_clock': return this.setClock(args.utc === 'now' ? Math.floor(Date.now() / 1000) : Number(args.utc), args.source || 'RTC')
      case 'env': { if (args.reset) { this.env.hold = {}; return { ok: true } } this.env.holdValue(args.key, args.value); return { ok: true } }
      case 'env_config': { Object.assign(this.env.cfg, args.patch || {}); return { ok: true, env: this.env.snapshot() } }
      case 'scenario': return { ok: this.env.applyScenario(args.name) }
      case 'fault':
        switch (args.target) {
          case 'probe': this.probe.fault = args.value; break
          case 'probe_rate': this.probe.faultRate = Number(args.value) || 0; break
          case 'probe_power': this.probe.powered = Boolean(args.value); break
          case 'modem': this.air.fault = args.value; break
          case 'tf': this.tf.fault = args.value; if (args.value === 'no_card') this.tf.unmount(); break
          case 'power': this.power.fault = args.value; break
          case 'gnss': this.gnss.fault = args.value; break
          case 'camera': this.camera.fault = args.value; break
          default: return { ok: false, error: 'UNKNOWN_TARGET' }
        }
        this.log('sys', { text: `故障注入：${args.target} → ${args.value}`, level: 'warn' })
        return { ok: true }
      case 'time_scale': this.timeScale = Math.max(0.1, Math.min(120, Number(args.value) || 1)); return { ok: true, time_scale: this.timeScale }
      case 'request':
        if (args.what === 'photo1') return this.requestPhoto(1, args.source || 'local')
        if (args.what === 'photo4') return this.requestPhoto(4, args.source || 'local')
        if (args.what === 'locate') return this.requestLocate(args.source || 'local')
        if (args.what === 'upload') return this.requestUpload()
        return { ok: false, error: 'UNKNOWN_REQUEST' }
      case 'drop_link': await this.air.dropLink(this.modemToken); return { ok: true }
      case 'modem_reconnect': { await this.air.powerOff(); this.modemToken = new Token('modem'); this.spawn('modem', this.air.run(this.modemToken)); this.spawn('urc', this.air.urcLoop(this.modemToken)); this.spawn('control', this.control.run(this.modemToken)); return { ok: true } }
      case 'link': {
        Object.assign(this.cfg.link, args.patch || {})
        this.link.cfg = this.cfg.link
        this.control.configure()
        await this.air.powerOff()
        this.modemToken = new Token('modem')
        this.spawn('modem', this.air.run(this.modemToken))
        this.spawn('urc', this.air.urcLoop(this.modemToken))
        this.spawn('control', this.control.run(this.modemToken))
        this.log('sys', { text: `链路配置已更新：${this.cfg.link.mqttUrl}（${this.cfg.link.mode}）` })
        return { ok: true }
      }
      case 'camera_frame': {
        const jpeg = Buffer.from(args.jpeg || '', 'base64')
        if (jpeg.length > 1000) this.camera.setBrowserFrame(jpeg)
        return { ok: true, bytes: jpeg.length }
      }
      case 'camera_pref': this.camera.preferBrowserFrame = Boolean(args.prefer); return { ok: true }
      case 'camera_pad': this.camera.padTo = Number(args.value) || 0; return { ok: true }
      case 'photo_unblock': {
        this.camera.uploadBlocked = false
        this.camera.groupSeq += 1000
        this.tf.nextPhotoId += 1000
        this.log('photo', { dir: 'info', text: `已换一组编号（组号与图号各 +1000）并恢复上传`, level: 'ok' })
        return { ok: true, group_seq: this.camera.groupSeq, next_photo_id: this.tf.nextPhotoId }
      }
      case 'sim': { Object.assign(this.cfg.sim, args.patch || {}); return { ok: true, sim: this.cfg.sim } }
      default: return { ok: false, error: 'UNKNOWN_COMMAND' }
    }
  }
}

export { TF_CONST }
