// GNSS 定位任务（Air780EG 内置 GNSS，URC +UGNSINF 21 字段）。
// 依据：Core/Src/gnss_g2.c 与 StationA3/Src/a3_gps.c —— 搜星最多 10 分钟；首个 3D 点后 120 s 分 12 个 10 s 时隙；
//       至少 6 个有效时隙；取最接近中位中心的真实观测；关机最多 3 次，失败给 OFF WARN；
//       上报 location_sample / location，等待 sample_saved: / saved: 回执，10 s 无回执重发；RAM 队列 4 个任务。
import { AbortError, gauss } from './core.js'

const ACQUIRE_MS = 600000, SLOT_MS = 10000, SLOTS = 12, MIN_FIXES = 6, MAX_OFF_ATTEMPTS = 3, MAX_QUEUE = 4
export const GNSS_STATE_CN = {
  IDLE: '待定位', SEARCH: '正在搜星', SAMPLING: '定位采样中', FIX: '定位成功',
  'NO FIX': '未获取定位', TIMEOUT: '定位超时', 'AIR ERR': '通信模块异常', 'OFF WARN': '关闭定位失败',
}
export const GNSS_REASONS = { timeout: 'timeout', gnss_error: 'gnss_error', insufficient_samples: 'insufficient_samples' }
const pad = (n, w) => String(n).padStart(w, '0')
const hex8 = n => pad((n >>> 0).toString(16), 8)
const utc14 = d => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}${pad(d.getUTCHours(), 2)}${pad(d.getUTCMinutes(), 2)}${pad(d.getUTCSeconds(), 2)}`

function fixed (text, digits, max) {
  const m = /^(-?)(\d+)(?:\.(\d{1,6}))?$/.exec(text)
  if (!m) return null
  const frac = (m[3] || '').padEnd(digits, '0').slice(0, digits)
  const v = Number(m[2]) * 10 ** digits + Number(frac || 0)
  const signed = m[1] ? -v : v
  return Math.abs(signed) <= max ? signed : null
}

/** 解析 +UGNSINF / +CGNSINF：返回 { ok:true, fix, utc, lat_e6, lon_e6, hdop_x100, sats_used } 或 { ok:false, why } */
export function parseUrc (line) {
  const idx = line.indexOf(':')
  if (!/^\+(U|C)GNSINF:/.test(line) || idx < 0) return { ok: false, why: 'IGNORE' }
  const body = line.slice(idx + 1).replace(/^ +/, '')
  const col = []
  let p = 0
  for (let i = 0; i < 21; i++) {
    const next = body.indexOf(',', p)
    if (i < 20) {
      if (next < 0) return { ok: false, why: 'IGNORE' }
      col.push(body.slice(p, next))
      p = next + 1
    } else col.push(body.slice(p))
  }
  // 第 21 个字段必须是行尾（其后不能再有逗号）
  if (col[20].includes(',') || col[0].length !== 1 || !'01'.includes(col[0]) || col[1].length !== 1 || !'01'.includes(col[1])) return { ok: false, why: 'IGNORE' }
  let utc = ''
  if (col[2].length) {
    const head = col[2].slice(0, 14)
    if (!/^\d{14}$/.test(head) || head.startsWith('0000')) return { ok: false, why: 'IGNORE' }
    const d = new Date(`${head.slice(0, 4)}-${head.slice(4, 6)}-${head.slice(6, 8)}T${head.slice(8, 10)}:${head.slice(10, 12)}:${head.slice(12, 14)}Z`)
    if (Number.isNaN(d.getTime())) return { ok: false, why: 'IGNORE' }
    utc = head
  }
  if (col[1] === '0') return { ok: true, fix: false }
  if (col[0] !== '1' || col[8] !== '3' || !utc) return { ok: false, why: 'IGNORE' }
  const lat = fixed(col[3], 6, 90000000), lon = fixed(col[4], 6, 180000000), hdop = fixed(col[10], 2, 9990)
  const sats = /^\d{1,2}$/.test(col[15]) ? Number(col[15]) : null
  if (lat === null || lon === null || !hdop || sats === null || sats < 4) return { ok: false, why: 'IGNORE' }
  return { ok: true, fix: true, utc, lat_e6: lat, lon_e6: lon, hdop_x100: hdop, sats_used: sats }
}

/** 取最接近中位中心的真实观测（经度先解绕） */
export function pickCenter (obs) {
  const lats = obs.map(o => o.lat_e6).sort((a, b) => a - b)
  const lons = obs.map(o => o.lon_e6).sort((a, b) => a - b)
  const med = a => (a.length % 2 ? a[(a.length - 1) / 2] : Math.round((a[a.length / 2 - 1] + a[a.length / 2]) / 2))
  let centerLon = med(lons)
  if (lons[lons.length - 1] - lons[0] > 180000000) {     // 跨日界线：按最大空弧解绕
    let best = -1, at = 0
    for (let i = 0; i < lons.length; i++) {
      const gap = (i + 1 < lons.length ? lons[i + 1] : lons[0] + 360000000) - lons[i]
      if (gap > best) { best = gap; at = i }
    }
    const unwrapped = lons.map(v => (v <= lons[at] ? v + 360000000 : v)).sort((a, b) => a - b)
    centerLon = med(unwrapped) % 360000000
  }
  const centerLat = med(lats)
  let best = null, bestD = Infinity
  for (const o of obs) {
    let dLon = Math.abs(o.lon_e6 - centerLon)
    if (dLon > 180000000) dLon = 360000000 - dLon
    const d = Math.hypot(o.lat_e6 - centerLat, dLon * Math.cos((o.lat_e6 / 1e6) * Math.PI / 180))
    if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && best && o.hdop_x100 < best.hdop_x100)) { best = o; bestD = d }
  }
  return best
}

export class GnssTask {
  constructor (dev) {
    this.dev = dev
    this.state = 'IDLE'
    this.queue = []
    this.taskSeq = 0
    this.recent = []
    this.last = null                 // 本次开机最近一次有效定位
    this.offWarn = false
    this.progress = 0
    this.fix = null
    this.outbox = []
    this.busy = false
    this.searchElapsed = 0
    this.ttff = 20000
    this.fault = 'none'              // none | gnss_error | gnss_off_stuck
    this.stats = { tasks: 0, fixes: 0, noFix: 0, frames: 0, acks: 0, resends: 0, dropped: 0 }
    this.current = null
  }

  get statusCn () { return GNSS_STATE_CN[this.state] || this.state }

  /** 生成一条 +UGNSINF（由模组 URC 循环调用） */
  buildUrcLine () {
    const env = this.dev.env
    const now = new Date()
    const utc = `${utc14(now)}.000`
    let fix
    if (this.state === 'SEARCH') fix = Math.random() < env.skyView * Math.min(1, this.searchElapsed / this.ttff) * 0.6
    else if (this.state === 'SAMPLING') fix = Math.random() < env.skyView * 0.92
    else fix = Math.random() < env.skyView * 0.5
    if (!fix) return `+UGNSINF: ${['1', '0', utc, '', '', '', '', '', '2', '', '1.50', '2.00', '1.20', '', '', '0', '0', '0', '', '0', '0'].join(',')}`
    const lat = env.lat + gauss() * 0.000018
    const lon = env.lon + gauss() * 0.000022
    const hdop = Math.min(9.9, Math.max(0.8, 1.9 - env.skyView * 0.9 + Math.abs(gauss()) * 0.35))
    const used = Math.max(4, Math.min(16, Math.round(4 + env.skyView * 7 + gauss() * 1.2)))
    const visible = Math.min(24, used + Math.round(Math.abs(gauss()) * 3 + 2))
    const f = [
      '1', '1', utc, lat.toFixed(6), lon.toFixed(6), env.alt.toFixed(1), env.speed.toFixed(2), env.course.toFixed(1), '3', '',
      hdop.toFixed(2), (hdop * 1.3).toFixed(2), (hdop * 0.9).toFixed(2), '', '', String(used), String(visible), '0', '',
      String(Math.round(30 + env.skyView * 14 + gauss() * 2)), '3.5',
    ]
    return `+UGNSINF: ${f.join(',')}`
  }

  onUrc (line) {
    const r = parseUrc(line)
    if (r.ok && r.fix) { this.fix = r; return }
    if (r.ok && !r.fix) this.fix = null
  }

  /** 申请一次定位。source: local | remote | scheduled */
  request ({ source = 'local', commandId = null, onProgress = null, onDone = null, eventId = null } = {}) {
    if (this.queue.length >= MAX_QUEUE) return { ok: false, error: 'QUEUE_FULL' }
    const taskSeq = ++this.taskSeq
    // 许可模式下事件号由服务端分配的许可号决定（n 的十六进制 + "-1"）
    const task = { seq: taskSeq, eventId: eventId || `${hex8(taskSeq)}-1`, source, commandId, onProgress, onDone, samples: [], result: null }
    this.queue.push(task)
    this.dev.emit('gnss', { text: `已申请定位 任务 ${task.eventId}（来源 ${source}）` })
    return { ok: true, taskId: taskSeq, eventId: task.eventId }
  }

  _frame (task, kind, index, obs, reason) {
    const device_id = this.dev.cfg.link.deviceId
    if (kind === 'sample') {
      const f = { v: 1, type: 'location_sample', device_id, event_id: task.eventId, index, elapsed_s: index * 10, status: obs ? 'fix' : 'no_fix' }
      if (obs) Object.assign(f, { utc: obs.utc, lat_e6: obs.lat_e6, lon_e6: obs.lon_e6, hdop_x100: obs.hdop_x100, sats_used: obs.sats_used })
      return f
    }
    const f = { v: 1, type: 'location', device_id, event_id: task.eventId, status: obs ? 'fix' : 'no_fix' }
    if (obs) Object.assign(f, { utc: obs.utc, lat_e6: obs.lat_e6, lon_e6: obs.lon_e6, hdop_x100: obs.hdop_x100, sats_used: obs.sats_used })
    else f.reason = reason
    return f
  }

  _enqueue (task, kind, index, frame) {
    const key = kind === 'sample' ? `sample:${task.eventId}:${index}` : `final:${task.eventId}`
    if (this.outbox.some(f => f.key === key)) return
    this.outbox.push({ key, kind, index, eventId: task.eventId, payload: JSON.stringify(frame), sentAt: -1e9, tries: 0 })
    this.stats.frames++
  }

  /** 回执匹配：sample_saved:<device>:<event>:<index> / saved:<device>:<event> */
  onAck (text) {
    const m = /^sample_saved:([^:]+):([0-9a-f]{8}-1):(\d{1,2})$/.exec(text)
    if (m) return this._ack(`sample:${m[2]}:${Number(m[3])}`)
    const f = /^saved:([^:]+):([0-9a-f]{8}-1)$/.exec(text)
    if (f) return this._ack(`final:${f[2]}`)
    return false
  }
  _ack (key) {
    const i = this.outbox.findIndex(f => f.key === key)
    if (i < 0) return false
    this.outbox.splice(i, 1)
    this.stats.acks++
    this.dev.emit('gnss', { text: `回执 ${key}`, level: 'ok' })
    return true
  }

  /** 重发循环：10 s 无回执的帧重新参与发送 */
  async resendLoop (token) {
    const dev = this.dev, s = dev.sched
    while (!token.aborted) {
      await s.sleep(1000, token)
      if (!dev.air.online) continue
      for (const f of this.outbox) {
        // 仍在发布队列里的帧不重复入队；10 s 计时从真正发出时起算
        if (f.queued || s.now - f.sentAt < 10000) continue
        f.queued = true
        f.tries++
        if (f.tries > 1) this.stats.resends++
        dev.sendApp(f.payload).then(() => { f.queued = false; f.sentAt = s.now }, () => { f.queued = false })
      }
    }
  }

  /** 任务循环 */
  async runLoop (token) {
    const dev = this.dev, s = dev.sched
    while (!token.aborted) {
      if (!this.queue.length) { await s.sleep(200, token); continue }
      const task = this.queue.shift()
      try { await this.runTask(task, token) } catch (e) { if (!(e instanceof AbortError)) dev.emit('gnss', { text: `定位任务异常 ${e.message}`, level: 'error' }) }
    }
  }

  async runTask (task, token) {
    const dev = this.dev, s = dev.sched
    this.busy = true
    this.current = task
    this.stats.tasks++
    this.progress = 0
    this.fix = null
    this.offWarn = false
    const finish = (status, reason, obs) => {
      this.state = status
      task.result = { status, reason, fix: obs || null }
      if (obs) { this.last = { ...obs, at: s.now, eventId: task.eventId }; this.stats.fixes++ } else this.stats.noFix++
      dev.emit('gnss', { text: `任务 ${task.eventId} 结束：${this.statusCn}${reason ? '（' + reason + '）' : ''}`, level: obs ? 'ok' : 'warn' })
      task.onDone?.(task.result)
    }
    // 打开 GNSS
    const pwr = await dev.air.at('AT+CGNSPWR=1', { timeout: 3000, token })
    if (!pwr.ok || this.fault === 'gnss_error') { this.state = 'AIR ERR'; finish('AIR ERR', GNSS_REASONS.gnss_error, null); this.busy = false; this.current = null; return }
    await dev.air.at('AT+CGNSURC=5', { timeout: 3000, token })
    dev.air.gnssOn = true
    dev.air.gnssUrc = 5
    // 搜星
    this.state = 'SEARCH'
    this.searchElapsed = 0
    const t0 = s.now
    while (s.now - t0 < ACQUIRE_MS) {
      await s.sleep(1000, token)
      this.searchElapsed = s.now - t0
      if (this.fix) break
      if (!dev.air.online && !dev.air.responds()) break
    }
    if (!this.fix) {
      await this._powerOff(token)
      finish('TIMEOUT', GNSS_REASONS.timeout, null)
      this.busy = false; this.current = null
      return
    }
    // 采样 12 个时隙
    this.state = 'SAMPLING'
    const samples = []
    for (let i = 1; i <= SLOTS; i++) {
      await s.sleep(SLOT_MS, token)
      const obs = this.fix
      samples.push(obs)
      this.progress = i
      this._enqueue(task, 'sample', i, this._frame(task, 'sample', i, obs))
      task.onProgress?.(i)
    }
    const valid = samples.filter(Boolean)
    if (valid.length < MIN_FIXES) {
      this._enqueue(task, 'final', 0, this._frame(task, 'final', 0, null, GNSS_REASONS.insufficient_samples))
      await this._powerOff(token)
      finish('NO FIX', GNSS_REASONS.insufficient_samples, null)
      this.busy = false; this.current = null
      return
    }
    const pick = pickCenter(valid)
    this._enqueue(task, 'final', 0, this._frame(task, 'final', 0, pick))
    await this._powerOff(token)
    finish('FIX', null, pick)
    this.busy = false
    this.current = null
  }

  /** 观测结束后关 GNSS：最多 3 次，仍不能确认则 OFF WARN */
  async _powerOff (token) {
    const dev = this.dev, s = dev.sched
    for (let i = 0; i < MAX_OFF_ATTEMPTS; i++) {
      const r = await dev.air.at('AT+CGNSPWR=0', { timeout: 3000, token })
      const q = await dev.air.at('AT+CGNSPWR?', { timeout: 3000, token })
      const off = r.ok && q.lines[0] === '+CGNSPWR: 0'
      if (off && this.fault !== 'gnss_off_stuck') { dev.air.gnssOn = false; dev.air.gnssUrc = 0; this.fix = null; return true }
      await s.sleep(10000, token)
    }
    this.offWarn = true
    dev.emit('gnss', { text: '关闭定位失败（OFF WARN）', level: 'warn' })
    return false
  }

  snapshot () {
    return {
      state: this.state, status_cn: this.statusCn, progress: this.progress, busy: this.busy,
      queue: this.queue.length, off_warn: this.offWarn, fault: this.fault,
      last: this.last, outbox: this.outbox.length, current: this.current ? { event_id: this.current.eventId, source: this.current.source } : null,
      stats: { ...this.stats },
    }
  }
}
