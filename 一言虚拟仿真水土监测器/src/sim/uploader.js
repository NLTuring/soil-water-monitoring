// S1 批次上传状态机：CAP（能力协商）→ ASK（soil_end 查询位图）→ SEND（只补缺失槽）→ 循环。
// 依据：StationA2/Src/a2_wire.c（报文与回执解析）、a2_upload.c（阈值、轮次、退避、屏幕状态串）。
//   能力回复必须整串以 ":40:320" 结尾且站号一致；位图必须恰好 10 位十六进制、置位数 == saved、bits >> total == 0；
//   质量达标线 ceil(0.95 × total)，达标不等于收齐，仍要补缺；丢了回执重发 soil_end 查询而不是重发整批。
import { AbortError } from './core.js'

const ACK_WAIT_MS = 10000
const CAP_WAIT_MS = 15000
const hex8 = n => (n >>> 0).toString(16).padStart(8, '0')
const popcount = bits => { let n = 0; while (bits) { n += Number(bits & 1n); bits >>= 1n } return n }

export function parseS1Ack (text, batch, total) {
  if (typeof text !== 'string' || !text.startsWith('S1:')) return null
  if (text.slice(3, 19) !== batch || text[19] !== ':') return null
  const rest = text.slice(20).split(':')
  if (rest.length !== 4) return null
  const nums = rest.slice(0, 3)
  if (!nums.every(n => /^(0|[1-9]\d?)$/.test(n) && Number(n) <= 40)) return null
  const [expected, saved, valid] = nums.map(Number)
  if (expected !== total || saved > total || valid > saved) return null
  if (!/^[0-9a-f]{10}$/.test(rest[3])) return null
  const bits = BigInt('0x' + rest[3])
  if (bits >> BigInt(total) !== 0n || popcount(bits) !== saved) return null
  return { saved, valid, bits }
}
export function parseCapAck (text, deviceId) {
  return text === `S1_CAP:${deviceId}:40:320` ? { max: 40, bytes: 320 } : null
}
export function errorString (error) {
  if (error === 0 || error == null) return null
  return error === 'range' || error === 9 ? 'range' : `probe_${error}`
}
/** 样本帧（键序与 a2_wire.c 一致） */
export function sampleFrame (deviceId, rec, batch, slot, total) {
  const f = { v: 1, device_id: deviceId, boot_id: hex8(rec.boot), seq: rec.seq, batch, slot, total, sampled_at: rec.utc >>> 0 }
  if (rec.utc === 0) f.time_valid = false
  f.uptime_ms = rec.uptime_ms >>> 0
  if (rec.error === 0) {
    f.valid = true
    f.temperature_c = rec.temp_x10 / 10
    f.moisture_pct = rec.water_x10 / 10
    f.ec_us_cm = rec.ec
    f.ph = rec.ph_x10 / 10
  } else {
    f.valid = false
    f.error = errorString(rec.error)
  }
  return f
}

export class Uploader {
  constructor (dev) {
    this.dev = dev
    this.cap = false
    this.capBackoff = 15000
    this.state = 'IDLE'            // IDLE | CAP | QUERY | SEND
    this.queue = []
    this.current = null
    this.lastAck = ''
    this.sent = 0                  // 本轮已发条数
    this.waiters = []              // { kind:'cap'|'ask', batch, total, resolve, at }
    this.stats = { batches: 0, done: 0, low: 0, missing: 0, samples: 0, resends: 0, acks: 0, capTries: 0, askTries: 0 }
    this.last = null               // 最近一批结果 { batch, total, saved, valid, status }
    this.recent = []               // 最近完成的批次（界面展示）
  }

  /** 屏幕提示行 */
  hint () {
    if (this.state === 'CAP') return this.cap ? 'S1 READY' : 'CAP?'
    if (this.state === 'QUERY') return 'QUERY'
    if (this.state === 'SEND') return `SEND 发送 ${this.sent}/${this.current ? this.current.total : 0}`
    if (this.last) return `ACK ${this.last.saved}/${this.last.total} V${this.last.valid} ${this.last.status}`
    return this.cap ? 'S1 READY' : 'NO CAP'
  }

  enqueue (batch) {
    batch.status = 'PENDING'
    batch.saved = 0
    batch.valid = 0
    batch.rounds = 0
    this.queue.push(batch)
    this.stats.batches++
    if (this.queue.length > 1024) { this.queue.shift(); this.dev.emit('batch', { text: '待传队列已满（1024），丢弃最旧一批', level: 'warn' }) }
  }

  _wait (kind, batch, total, ms, token) {
    return new Promise((resolve) => {
      const w = { kind, batch, total, resolve, at: this.dev.sched.now + ms }
      this.waiters.push(w)
      token?.onAbort(() => { this.waiters = this.waiters.filter(x => x !== w); resolve(null) })
    })
  }

  onAck (text) {
    const dev = this.dev
    const cap = parseCapAck(text, dev.cfg.link.deviceId)
    if (cap) {
      this.cap = true
      this.capBackoff = 15000
      this.lastAck = text
      this.stats.acks++
      const w = this.waiters.find(x => x.kind === 'cap')
      if (w) { this.waiters = this.waiters.filter(x => x !== w); w.resolve(cap) }
      return true
    }
    if (text.startsWith('S1:')) {
      this.lastAck = text
      this.stats.acks++
      const w = this.waiters.find(x => x.kind === 'ask')
      if (!w) return true
      const parsed = parseS1Ack(text, w.batch, w.total)
      if (!parsed) { dev.emit('batch', { text: `回执不合规，已忽略：${text}`, level: 'warn' }); return true }
      this.waiters = this.waiters.filter(x => x !== w)
      w.resolve(parsed)
      return true
    }
    return false
  }

  async runLoop (token) {
    const dev = this.dev, s = dev.sched
    while (!token.aborted) {
      try {
        if (!dev.air.online) { this.state = 'IDLE'; this.cap = false; await s.sleep(1000, token); continue }
        if (!this.cap) {
          this.state = 'CAP'
          this.stats.capTries++
          dev.sendApp(JSON.stringify({ v: 1, device_id: dev.cfg.link.deviceId, type: 'soil_cap' }), { kind: 'soil_cap' })
          const cap = await this._wait('cap', null, null, CAP_WAIT_MS, token)
          if (!cap) {
            this.capBackoff = Math.min(240000, this.capBackoff * 2)
            dev.emit('batch', { text: `能力协商无回复，${this.capBackoff / 1000} s 后重试`, level: 'warn' })
            await s.sleep(this.capBackoff, token)
            continue
          }
          dev.emit('batch', { text: `能力已协商：每批 ≤ ${cap.max} 条，单条 ≤ ${cap.bytes} 字节`, level: 'ok' })
        }
        const batch = this.queue[0]
        if (!batch) { this.state = 'IDLE'; await s.sleep(500, token); continue }
        this.queue.shift()
        this.current = batch
        await this.runBatch(batch, token)
        this.current = null
      } catch (e) {
        if (e instanceof AbortError) return
        dev.emit('batch', { text: `上传循环异常：${e.message}`, level: 'error' })
        await s.sleep(2000, token)
      }
    }
  }

  async runBatch (batch, token) {
    const dev = this.dev, s = dev.sched
    const threshold = Math.ceil(batch.total * 0.95)
    const ask = async () => {
      this.state = 'QUERY'
      this.stats.askTries++
      dev.sendApp(JSON.stringify({ v: 1, device_id: dev.cfg.link.deviceId, type: 'soil_end', batch: batch.batch, total: batch.total }), { kind: 'soil_end' })
      return this._wait('ask', batch.batch, batch.total, ACK_WAIT_MS, token)
    }
    let ack = await ask()
    if (!ack) {
      // 丢回执：先重查（最多 2 次），再退避，不重发整批
      for (let i = 0; i < 2 && !ack; i++) { await s.sleep(1000, token); ack = await ask() }
      if (!ack) { batch.status = 'MISSING'; this._finish(batch, 0, 0, 'MISSING'); return }
    }
    while (true) {
      batch.saved = ack.saved
      batch.valid = ack.valid
      if (ack.saved >= batch.total) break
      const missing = []
      for (let slot = 0; slot < batch.total; slot++) if (!(ack.bits >> BigInt(slot) & 1n)) missing.push(slot)
      this.state = 'SEND'
      this.sent = 0
      for (const slot of missing) {
        const rec = batch.recs[slot]
        if (!rec) continue
        dev.sendApp(JSON.stringify(sampleFrame(dev.cfg.link.deviceId, rec, batch.batch, slot, batch.total)), { kind: 'sample', slot })
        this.sent++
        this.stats.samples++
      }
      batch.rounds++
      await s.sleep(1500, token)
      ack = await ask()
      if (!ack) { batch.status = 'MISSING'; this._finish(batch, batch.saved, batch.valid, 'MISSING'); return }
      if (batch.rounds >= 3) { batch.status = 'MISSING'; this._finish(batch, ack.saved, ack.valid, 'MISSING'); return }
    }
    this._finish(batch, ack.saved, ack.valid, ack.valid >= threshold ? 'DONE' : 'PROBE_LOW')
  }

  _finish (batch, saved, valid, status) {
    const dev = this.dev
    this.state = 'IDLE'
    this.last = { batch: batch.batch, total: batch.total, saved, valid, status }
    this.recent.unshift(this.last)
    this.recent.length = Math.min(this.recent.length, 12)
    if (status === 'DONE') this.stats.done++
    else if (status === 'PROBE_LOW') this.stats.low++
    else this.stats.missing++
    dev.emit('batch', { text: `批次 ${batch.batch} ${status}：已收 ${saved}/${batch.total}，有效 ${valid}`, level: status === 'DONE' ? 'ok' : 'warn' })
    dev.onBatchFinished(batch, status, saved, valid)
  }

  snapshot () {
    return {
      state: this.state, cap: this.cap, queue: this.queue.length, sent: this.sent, last_ack: this.lastAck,
      current: this.current ? { batch: this.current.batch, total: this.current.total, rounds: this.current.rounds } : null,
      last: this.last, recent: this.recent, hint: this.hint(), stats: { ...this.stats },
    }
  }
}
