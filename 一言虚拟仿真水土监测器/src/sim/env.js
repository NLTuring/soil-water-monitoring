// 现场环境模型：天气、土壤四项（体积含水率/温度/EC/pH）、位置与信号条件。
// 只产生“真实世界”的量；探针测量误差在 probe.js 里叠加。
import { clamp, gauss } from './core.js'

export const SCENARIOS = {
  sunny:     { label: '晴', desc: '无降雨，蒸发正常', patch: { rain: 0, baseTemp: 24 } },
  cloudy:    { label: '多云', desc: '气温略低，蒸发减弱', patch: { rain: 0, baseTemp: 20, evapK: 0.6 } },
  rain:      { label: '降雨', desc: '25 mm/h 持续 30 分钟（仿真时间）', patch: { rain: 25, rainMinutes: 30, baseTemp: 19 } },
  storm:     { label: '暴雨', desc: '60 mm/h 持续 60 分钟，信号衰减', patch: { rain: 60, rainMinutes: 60, baseTemp: 17, signal: 0.6 } },
  irrigation:{ label: '灌溉', desc: '滴灌 20 分钟，含水率快速上升', patch: { irrigateMinutes: 20, baseTemp: 26 } },
  fertilize: { label: '施肥', desc: 'EC 突增、pH 略降', patch: { fert: true, baseTemp: 25 } },
  drought:   { label: '干旱', desc: '高温少水，含水率向 8% 衰减', patch: { rain: 0, baseTemp: 33, targetMoisture: 8, evapK: 2.2 } },
  heat:      { label: '高温', desc: '38 ℃ 高温，蒸发加剧', patch: { rain: 0, baseTemp: 38, evapK: 1.8 } },
  acid:      { label: '酸化', desc: 'pH 向 4.5 漂移', patch: { basePh: 4.5, baseTemp: 23 } },
  saline:    { label: '盐碱', desc: 'EC 向 6000 µS/cm 上升', patch: { baseEc: 6000, baseTemp: 27 } },
}

const DEFAULTS = {
  baseTemp: 24,        // 日均气温 ℃
  baseMoisture: 28,    // 目标含水率 %
  baseEc: 420,         // 背景电导率 µS/cm
  basePh: 6.8,
  evapK: 1.0,          // 蒸发系数
  rain: 0,             // mm/h
  rainMinutes: 0,
  irrigateMinutes: 0,
  targetMoisture: null,
  fieldCapacity: 46,   // 超过后开始下渗 %
  lat: 30.2591, lon: 120.1302, alt: 12.5,
  moving: false, speed: 1.2, course: 90,
  signal: 0.9,         // 0..1 蜂窝信号条件
  skyView: 1,          // 0..1 GNSS 可见天空（1=露天，0=室内）
}

export class Environment {
  constructor (cfg = {}) {
    this.cfg = { ...DEFAULTS, ...cfg }
    this.reset()
  }

  reset () {
    const c = this.cfg
    this.t = 0                                   // 仿真秒
    this.temp = c.baseTemp
    this.moisture = c.baseMoisture
    this.ec = c.baseEc
    this.ph = c.basePh
    this.rain = c.rain
    this.rainLeft = c.rainMinutes * 60
    this.irrigLeft = c.irrigateMinutes * 60
    this.fertLeft = c.fert ? 300 : 0
    this.lat = c.lat; this.lon = c.lon; this.alt = c.alt
    this.speed = c.moving ? c.speed : 0; this.course = c.course
    this.signal = c.signal; this.skyView = c.skyView
    this.hold = {}                               // 手动锁定值：{temp, moisture, ec, ph}
    this.scenario = 'sunny'
  }

  /** 手动设定某项（null 取消锁定） */
  holdValue (key, value) {
    if (value === null || value === undefined || Number.isNaN(value)) delete this.hold[key]
    else this.hold[key] = Number(value)
  }

  applyScenario (name) {
    const sc = SCENARIOS[name]
    if (!sc) return false
    const keep = { lat: this.cfg.lat, lon: this.cfg.lon, alt: this.cfg.alt, moving: this.cfg.moving, speed: this.cfg.speed, course: this.cfg.course }
    Object.assign(this.cfg, keep, { evapK: 1, targetMoisture: null }, sc.patch)
    const { rain, rainMinutes, irrigateMinutes, fert } = this.cfg
    this.rain = rain; this.rainLeft = (rainMinutes || 0) * 60
    this.irrigLeft = (irrigateMinutes || 0) * 60
    this.fertLeft = fert ? 300 : 0
    if (name === 'fertilize') { this.ec = Math.min(20000, this.ec + 450); this.ph = Math.max(3, this.ph - 0.25) }
    this.scenario = name
    return true
  }

  /** 推进 dtSec 仿真秒 */
  step (dtSec, beijingHour = 12) {
    const c = this.cfg
    this.t += dtSec
    // 降雨与灌溉
    if (this.rainLeft > 0) { this.rainLeft -= dtSec; if (this.rainLeft <= 0) this.rain = 0 }
    if (this.irrigLeft > 0) this.irrigLeft -= dtSec
    // 气温：日变化 + 缓慢扰动
    const diurnal = 6 * Math.sin(((beijingHour - 9) / 24) * 2 * Math.PI)
    const air = c.baseTemp + diurnal + 0.4 * Math.sin(this.t / 1800)
    // 土壤温度：滞后于气温（时间常数约 4 小时）
    this.temp += ((air - this.temp) / (4 * 3600)) * dtSec
    // 含水率：入渗 - 蒸发 - 下渗
    const rainIn = (this.rain / 3600) * 0.5 * dtSec                  // 0.5 %/mm
    const irrigIn = this.irrigLeft > 0 ? 0.02 * dtSec : 0             // 滴灌 0.02 %/s
    const evap = 6e-5 * c.evapK * Math.max(0, (this.temp + 5) / 30) * dtSec
    const drain = this.moisture > c.fieldCapacity ? (this.moisture - c.fieldCapacity) * 0.004 * dtSec : 0
    let m = this.moisture + rainIn + irrigIn - evap - drain
    if (c.targetMoisture != null) m += (c.targetMoisture - m) * (1 - Math.exp(-dtSec / (6 * 3600)))
    this.moisture = clamp(m, 0, 100)
    // EC：向背景值回归；降雨/灌溉稀释
    const dilution = 1 - clamp((rainIn + irrigIn) * 0.012, 0, 0.2)
    this.ec = clamp(this.ec * dilution + ((c.baseEc - this.ec) / (12 * 3600)) * dtSec, 0, 20000)
    // pH：缓慢回归
    this.ph = clamp(this.ph + ((c.basePh - this.ph) / (24 * 3600)) * dtSec, 3, 9)
    // 位置
    if (c.moving) {
      this.speed = c.speed
      const rad = (c.course * Math.PI) / 180
      this.lat += (this.speed * Math.cos(rad) * dtSec) / 111320
      this.lon += (this.speed * Math.sin(rad) * dtSec) / (111320 * Math.cos((this.lat * Math.PI) / 180))
      this.course = (c.course + 20 * Math.sin(this.t / 60)) % 360
    } else this.speed = 0
    // 信号：降雨衰减
    const rainFade = this.rain > 0 ? clamp(1 - this.rain / 150, 0.5, 1) : 1
    this.signal = clamp(c.signal * rainFade, 0, 1)
    this.skyView = c.skyView
  }

  /** 探针“真实值”（未加测量噪声） */
  truth () {
    return {
      temperature_c: this.hold.temp ?? this.temp,
      moisture_pct: this.hold.moisture ?? this.moisture,
      ec_us_cm: this.hold.ec ?? this.ec,
      ph: this.hold.ph ?? this.ph,
    }
  }

  snapshot () {
    return {
      t: Math.round(this.t), scenario: this.scenario,
      air_temp_c: +this.cfg.baseTemp.toFixed(1),
      rain_mm_h: +this.rain.toFixed(1), rain_left_s: Math.max(0, Math.round(this.rainLeft)),
      irrigating: this.irrigLeft > 0,
      ...Object.fromEntries(Object.entries(this.truth()).map(([k, v]) => [k, +v.toFixed(2)])),
      held: Object.keys(this.hold),
      lat: +this.lat.toFixed(6), lon: +this.lon.toFixed(6), alt: +this.alt.toFixed(1),
      speed: +this.speed.toFixed(2), course: Math.round(this.course),
      signal: +this.signal.toFixed(2), sky_view: +this.skyView.toFixed(2),
    }
  }
}

export { gauss }
