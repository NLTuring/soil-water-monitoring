// 仿真内核的基础件：可取消的协作式调度器（按仿真时钟推进）与设备时钟。
// 真实设备的各种超时/周期都跑在“仿真时钟”上，界面里的时间倍率只压缩这些计时；
// 设备时钟（RTC）默认跟随真实时间，保证与监测网站的时钟偏差校验（±60 s）不被倍率破坏。

export class AbortError extends Error {
  constructor (reason = 'aborted') { super(reason); this.name = 'AbortError' }
}

export class Token {
  constructor (name = 'fiber') { this.name = name; this.aborted = false; this.reason = ''; this.handlers = new Set() }
  abort (reason = 'aborted') {
    if (this.aborted) return
    this.aborted = true
    this.reason = reason
    for (const fn of [...this.handlers]) { try { fn(reason) } catch { /* 忽略回调异常 */ } }
    this.handlers.clear()
  }
  onAbort (fn) {
    if (this.aborted) { fn(this.reason); return () => {} }
    this.handlers.add(fn)
    return () => this.handlers.delete(fn)
  }
  check () { if (this.aborted) throw new AbortError(this.reason) }
}

export class Scheduler {
  constructor () {
    this.now = 0            // 仿真毫秒
    this.waiters = new Set()
  }

  /** 按仿真时钟等待 ms 毫秒；token 中止时以 AbortError 拒绝 */
  sleep (ms, token) {
    return new Promise((resolve, reject) => {
      if (token?.aborted) return reject(new AbortError(token.reason))
      const w = { at: this.now + Math.max(0, ms), resolve, reject }
      this.waiters.add(w)
      token?.onAbort(() => { this.waiters.delete(w); reject(new AbortError(token.reason)) })
    })
  }

  /** 按真实时间等待（网络握手等不能被倍率压缩的步骤） */
  realSleep (ms, token) {
    return new Promise((resolve, reject) => {
      if (token?.aborted) return reject(new AbortError(token.reason))
      const timer = setTimeout(() => { off(); resolve() }, ms)
      const off = token ? token.onAbort(() => { clearTimeout(timer); reject(new AbortError(token.reason)) }) : () => {}
    })
  }

  advance (dt) {
    this.now += dt
    for (const w of [...this.waiters]) {
      if (w.at <= this.now) { this.waiters.delete(w); w.resolve() }
    }
  }
}

/** 设备时钟：UNSET（未校时）/ SOFT（软件钟）/ RTC（硬件后备域）。显示用北京时间，存储用 UTC 秒。 */
export class DeviceClock {
  constructor () {
    this.source = 'UNSET'
    this.offsetSec = 0
    this.ref = () => Date.now()     // 参考纪元毫秒；可切换为仿真纪元
  }
  get utc () { return this.source === 'UNSET' ? 0 : Math.floor(this.ref() / 1000) + this.offsetSec }
  get trusted () { return this.source === 'RTC' }
  set (utcSec, source = 'RTC') {
    this.offsetSec = Math.floor(utcSec) - Math.floor(this.ref() / 1000)
    this.source = source
  }
  clear () { this.source = 'UNSET'; this.offsetSec = 0 }
  /** 北京时间各字段 */
  beijing (utcSec = this.utc) {
    const d = new Date((utcSec + 8 * 3600) * 1000)
    const p = n => String(n).padStart(2, '0')
    return {
      y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
      h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(),
      date: `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`,
      time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`,
      compact: `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`,
      minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes(),
    }
  }
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
export const lerp = (a, b, t) => a + (b - a) * t
/** 可复现的小噪声：Box-Muller */
export function gauss (rand = Math.random) {
  const u = Math.max(1e-9, rand()), v = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}
