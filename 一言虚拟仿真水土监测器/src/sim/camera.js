// OV5640 相机模组仿真：1280×960 baseline JPEG、5 档画质、帧缓冲上限 110528 字节、
// 拍摄→存卡（意图文件→JPG→重开校验→.IDX）→缩略图→（R2）上传。
// 依据：StationA3/Src/a3_camera.c 的 16 步流程与状态串、a3_ui_zh.h 的中文状态。
// 图像来源：界面在线时用三维场景的“镜头取景”帧（浏览器渲染后回传），否则用本模块的程序化场景。
import jpeg from 'jpeg-js'
import { AbortError } from './core.js'
import { padJpeg } from '../net/photo.js'

export const FRAME_BYTES = 110528
export const REAL_FRAME_BYTES = 110204
export const QUALITY = [92, 80, 66, 52, 38]          // 画质档 0（最清晰）..4
export const CAM_STATE_CN = {
  OFF: '相机待机', 'NO TF': '无存储卡', 'STATE ERROR': '存储状态异常', 'RETRY PHOTO': '等待重拍', RESET: '正在复位',
  CHECK: '正在检查', VERIFY: '正在验证', WAKE: '正在唤醒', 'RETRY QS': '调整画质重试', SAVE: '正在保存照片',
  'AE/AWB': '调整曝光与白平衡', FRAME: '正在采集图像', CRC: '正在校验', SAVED: '照片已保存', REUSED: '已保留原照片',
  'NO OV5640': '未检测到相机', 'MANY FAIL': '相机多次启动失败', 'TOO LARGE': '照片过大', 'JPEG ERR': '照片编码异常',
  'CRC ERR': '照片校验失败', 'SLEEP ERR': '相机休眠失败', 'DMA BUSY': '图像传输忙', 'DMA ERR': '图像传输失败',
  LENGTH: '照片长度异常', 'CFG ERR': '相机配置异常', 'PLL ERR': '相机时钟异常', 'SCCB ERR': '相机通信异常',
  'ID FULL': '照片编号已用尽', 'KEY ERR': '照片编号异常',
}
export const CAM_FAULTS = {
  none: '正常', no_camera: '未检测到相机（I²C 无应答）', sccb_error: 'SCCB 通信异常', dma_error: 'DMA 传输失败',
  too_large: '强制照片过大（逐档降画质）', tf_error: '存储卡写入失败',
}
const MAX_JOBS = 6, MAX_RETRY = 3, RETRY_MS = 30000
const W = 1280, H = 960

// ---- 5×7 点阵字（仅用于叠加时间戳与标注） ----
const FONT = {
  0: [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e], 1: [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  2: [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f], 3: [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  4: [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02], 5: [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  6: [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e], 7: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  8: [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e], 9: [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11], B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e], D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f], F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f], H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e], J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11], L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11], N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d], R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e], T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11], X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04], Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  ':': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00], '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c], ' ': [0, 0, 0, 0, 0, 0, 0], '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  '%': [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
}

function drawText (data, x0, y0, text, scale, rgb) {
  let x = x0
  for (const ch of String(text).toUpperCase()) {
    const g = FONT[ch] || FONT[' ']
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (!(g[r] & (1 << (4 - c)))) continue
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = x + c * scale + dx, py = y0 + r * scale + dy
            if (px < 0 || py < 0 || px >= W || py >= H) continue
            const i = 4 * (py * W + px)
            data[i] = rgb[0]; data[i + 1] = rgb[1]; data[i + 2] = rgb[2]
          }
        }
      }
    }
    x += 6 * scale
  }
}
const mix = (a, b, t) => Math.round(a + (b - a) * t)
const mix3 = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]

class CameraError extends Error {
  constructor (state) { super(state); this.state = state }
}

export class Camera {
  constructor (dev) {
    this.dev = dev
    this.state = 'OFF'
    this.queue = []
    this.busy = false
    this.quality = 0
    this.fault = 'none'
    this.failStreak = 0
    this.groupSeq = 0
    this.thumbs = new Map()        // 照片 id → { jpeg(160×120), bytes, crc32, utc, group, slot }
    this.browserFrame = null       // { jpeg, at } —— 界面三维取景帧
    this.padTo = REAL_FRAME_BYTES  // 0 = 不补齐
    this.preferBrowserFrame = true  // 界面在线时优先用三维镜头取景帧
    this.uploadBlocked = false     // 身份冲突后停传，等待人工核对
    this.frameWaiter = null
    this.stats = { jobs: 0, shots: 0, saved: 0, failed: 0, retries: 0, tooLarge: 0, uploads: 0, uploadFails: 0 }
    this.current = null
    this.lastShot = null
  }

  get statusCn () { return CAM_STATE_CN[this.state] || this.state }

  /** 申请拍照。count: 1 | 4；source: local | scheduled | remote */
  shoot (count, { source = 'local', commandId = null, onProgress = null, onDone = null } = {}) {
    if (this.queue.length >= MAX_JOBS) return { ok: false, error: 'QUEUE_FULL' }
    const group = ++this.groupSeq
    const job = { id: group, group, count: count === 4 ? 4 : 1, source, commandId, attempts: 0, savedMask: 0, onProgress, onDone, retryAt: 0 }
    this.queue.push(job)
    this.dev.emit('camera', { text: `已请求${job.count === 4 ? '四拍' : '单拍'}（来源 ${source}，组 ${group}）` })
    return { ok: true, jobId: group, group, count: job.count }
  }

  /** 程序化场景：天空、山脊、土体、探针、设备外壳边缘、降雨与时间戳 */
  renderScene () {
    const dev = this.dev
    const env = dev.env.snapshot()
    const hour = dev.clock.source === 'UNSET' ? (new Date().getUTCHours() + 8) % 24 : dev.clock.beijing().h
    const day = Math.max(0, Math.min(1, Math.sin(((hour - 6) / 12) * Math.PI)))
    const rain = Math.min(1, env.rain_mm_h / 40)
    const data = Buffer.alloc(W * H * 4)
    const skyTop = mix3(mix3([10, 16, 34], [58, 122, 196], day), [96, 104, 116], rain * 0.8)
    const skyLow = mix3(mix3([22, 28, 46], [186, 212, 236], day), [140, 146, 156], rain * 0.8)
    const wet = Math.min(1, env.moisture_pct / 50)
    const soil = mix3(mix3([150, 116, 78], [74, 52, 32], wet), [10, 12, 18], (1 - day) * 0.75)
    const horizon = 560
    for (let y = 0; y < H; y++) {
      const t = Math.min(1, y / horizon)
      const sky = mix3(skyTop, skyLow, t)
      for (let x = 0; x < W; x++) {
        const i = 4 * (y * W + x)
        if (y < horizon) { data[i] = sky[0]; data[i + 1] = sky[1]; data[i + 2] = sky[2] } else {
          const n = ((x * 73856093) ^ (y * 19349663)) & 15
          const depth = (y - horizon) / (H - horizon)
          const shade = 0.72 + depth * 0.35 - (n / 15) * 0.06
          data[i] = Math.min(255, soil[0] * shade); data[i + 1] = Math.min(255, soil[1] * shade); data[i + 2] = Math.min(255, soil[2] * shade)
        }
        data[i + 3] = 255
      }
    }
    // 远山
    const hill = mix3(mix3([20, 30, 34], [78, 110, 92], day), [70, 76, 84], rain * 0.7)
    for (let x = 0; x < W; x++) {
      const ridge = Math.round(horizon - 34 - 42 * Math.sin(x / 210) - 20 * Math.sin(x / 77 + 1.3))
      for (let y = Math.max(0, ridge); y < horizon; y++) {
        const i = 4 * (y * W + x)
        data[i] = hill[0]; data[i + 1] = hill[1]; data[i + 2] = hill[2]
      }
    }
    const rect = (x0, y0, w, h, c, alpha = 1) => {
      for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) {
        for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
          const i = 4 * (y * W + x)
          data[i] = mix(data[i], c[0], alpha); data[i + 1] = mix(data[i + 1], c[1], alpha); data[i + 2] = mix(data[i + 2], c[2], alpha)
        }
      }
    }
    // 种植垄与探针
    const bed = mix3([120, 90, 60], [52, 36, 22], wet)
    rect(540, 600, 600, 210, mix3(bed, [8, 10, 16], (1 - day) * 0.7), 0.95)
    rect(540, 600, 600, 10, mix3(bed, [0, 0, 0], 0.25), 0.9)
    rect(820, 470, 22, 150, [18, 20, 24])                    // 探针本体
    rect(826, 462, 10, 10, [40, 44, 50])
    for (let k = 0; k < 5; k++) rect(796 + k * 14, 620, 4, 26, [190, 196, 204])   // 五插针
    // 设备外壳上沿（相机在设备上，向外取景）
    rect(0, 868, W, 92, [38, 62, 76])
    rect(0, 868, W, 6, [86, 116, 132])
    rect(180, 892, 330, 50, mix3([16, 40, 56], [40, 110, 120], day * 0.6 + 0.2))  // 屏幕位置
    rect(190, 900, 310, 34, [12, 34, 48])
    // 降雨
    if (rain > 0) {
      const n = Math.round(rain * 900)
      for (let k = 0; k < n; k++) {
        const x = Math.floor(Math.random() * W), y = Math.floor(Math.random() * 860), len = 14 + Math.floor(Math.random() * 22)
        for (let d = 0; d < len; d++) {
          const px = x + Math.floor(d / 4), py = y + d
          if (px >= W || py >= 868) continue
          const i = 4 * (py * W + px)
          data[i] = mix(data[i], 205, 0.5); data[i + 1] = mix(data[i + 1], 215, 0.5); data[i + 2] = mix(data[i + 2], 225, 0.5)
        }
      }
    }
    // 叠加文字
    const stamp = dev.clock.source === 'UNSET' ? 'TIME UNSET' : `${dev.clock.beijing().date} ${dev.clock.beijing().time}`
    drawText(data, 24, 22, 'SIM-CAM 1280X960', 4, [255, 255, 255])
    drawText(data, 24, 58, stamp, 4, [255, 236, 150])
    drawText(data, 24, 94, `T ${env.temperature_c.toFixed(1)}C  M ${env.moisture_pct.toFixed(1)}%  EC ${Math.round(env.ec_us_cm)}  PH ${env.ph.toFixed(1)}`, 3, [220, 240, 255])
    if (rain > 0) drawText(data, 24, 124, `RAIN ${env.rain_mm_h.toFixed(0)}MM/H`, 3, [200, 220, 255])
    return data
  }

  /** 拍照前向界面要一帧“镜头取景”（界面在线时），最多等 2.5 s；超时则用程序化场景 */
  requestBrowserFrame () {
    if (this.preferBrowserFrame === false || !this.dev.uiOnline) return Promise.resolve(null)
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.frameWaiter = null; resolve(null) }, 2500)
      this.frameWaiter = jpeg => { clearTimeout(timer); this.frameWaiter = null; resolve(jpeg) }
      this.dev.emit('camera', { text: '等待界面回传镜头取景帧', want_frame: true })
    })
  }
  setBrowserFrame (jpeg) {
    this.browserFrame = { jpeg, at: Date.now() }
    this.frameWaiter?.(jpeg)
  }

  /** 取一帧：优先用界面回传的三维取景帧（30 s 内），否则程序化场景 */
  renderFrame (qualityLevel = this.quality) {
    const bf = this.browserFrame
    if (bf && Date.now() - bf.at < 30000 && this.preferBrowserFrame !== false) {
      const decoded = jpeg.decode(bf.jpeg, { useTArray: true, maxMemoryUsageInMB: 256 })
      // 浏览器帧只有落在帧缓冲上限内（或补齐后不超限）才采用，否则退回程序化场景按档位重拍
      const fits = this.padTo ? bf.jpeg.length <= this.padTo : bf.jpeg.length <= FRAME_BYTES
      if (decoded.width === W && decoded.height === H && fits) {
        return { rgba: Buffer.from(decoded.data), source: 'browser', jpeg: Buffer.from(bf.jpeg) }
      }
    }
    const rgba = this.renderScene()
    const jpg = Buffer.from(jpeg.encode({ data: rgba, width: W, height: H }, QUALITY[qualityLevel]).data)
    return { rgba, source: 'procedural', jpeg: jpg }
  }

  thumbnail (rgba) {
    const tw = 160, th = 120
    const out = Buffer.alloc(tw * th * 4)
    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) {
        const s = 4 * ((y * 8) * W + x * 8), d = 4 * (y * tw + x)
        out[d] = rgba[s]; out[d + 1] = rgba[s + 1]; out[d + 2] = rgba[s + 2]; out[d + 3] = 255
      }
    }
    return Buffer.from(jpeg.encode({ data: out, width: tw, height: th }, 80).data)
  }

  async runLoop (token) {
    const s = this.dev.sched
    while (!token.aborted) {
      const job = this.queue[0]
      if (!job || job.retryAt > s.now) { await s.sleep(200, token); continue }
      this.queue.shift()
      try { await this.runJob(job, token) } catch (e) {
        if (e instanceof AbortError) return
        this.stats.failed++
        this.failStreak++
        const state = e instanceof CameraError ? e.state : 'STATE ERROR'
        this.dev.emit('camera', { text: `拍照失败：${CAM_STATE_CN[state] || state}`, level: 'error' })
        if (job.attempts < MAX_RETRY) { job.retryAt = s.now + RETRY_MS; this.queue.unshift(job); this.state = 'RETRY PHOTO' } else {
          this.state = 'MANY FAIL'
          job.onDone?.({ ok: false, savedMask: job.savedMask, error: state })
        }
      }
      this.busy = false
      this.current = null
      if (this.state !== 'RETRY PHOTO' && this.state !== 'MANY FAIL') this.state = 'OFF'
    }
  }

  async runJob (job, token) {
    const dev = this.dev, s = dev.sched
    this.busy = true
    this.current = job
    this.stats.jobs++
    job.attempts++
    if (!dev.tf.mounted) { this.state = 'NO TF'; throw new CameraError('NO TF') }
    const baseId = dev.tf.nextPhotoId
    for (let slot = 0; slot < job.count; slot++) {
      let done = false
      for (let qs = this.quality; qs < QUALITY.length; qs++) {
        this.state = 'WAKE'; await s.sleep(20, token)
        this.state = 'CHECK'; await s.sleep(30, token)
        if (this.fault === 'no_camera' || this.fault === 'sccb_error') { this.state = 'NO OV5640'; throw new CameraError(this.fault === 'sccb_error' ? 'SCCB ERR' : 'NO OV5640') }
        this.state = 'RESET'; await s.sleep(10, token)
        await s.sleep(50, token)                       // PROFILE + CONFIG
        this.state = 'AE/AWB'; await s.sleep(3000, token)
        this.state = 'FRAME'; await s.sleep(this.fault === 'dma_error' ? 1500 : 180, token)
        if (this.fault === 'dma_error') { this.state = 'DMA ERR'; throw new CameraError('DMA ERR') }
        const fresh = await this.requestBrowserFrame()
        if (fresh) this.browserFrame = { jpeg: fresh, at: Date.now() }
        const frame = this.renderFrame(qs)
        this.state = 'CRC'; await s.sleep(40, token)
        let jpg = frame.jpeg
        if (this.fault === 'too_large' && qs < QUALITY.length - 1) jpg = Buffer.concat([jpg, Buffer.alloc(FRAME_BYTES)])
        if (jpg.length > FRAME_BYTES) {
          this.state = 'RETRY QS'
          this.quality = Math.min(QUALITY.length - 1, qs + 1)
          this.stats.retries++
          dev.emit('camera', { text: `照片 ${jpg.length} B 超过帧缓冲 ${FRAME_BYTES} B，降档重拍（画质档 ${this.quality}）`, level: 'warn' })
          await s.sleep(120, token)
          continue
        }
        if (this.padTo) jpg = padJpeg(jpg, this.padTo)
        this.state = 'SAVE'
        if (this.fault === 'tf_error') { this.state = 'TF WRITE'; throw new CameraError('TF WRITE') }
        const id = baseId + slot
        const saved = dev.tf.savePhoto({ id, group: job.group, slot, attempt: job.attempts - 1, jpeg: jpg, utc: dev.clock.utc })
        if (!saved.ok) { this.state = saved.error === 'CRC ERR' ? 'CRC ERR' : 'TF ' + saved.error; throw new CameraError(saved.error) }
        this.state = 'SAVED'
        this.stats.saved++
        this.stats.shots++
        this.failStreak = 0
        this.lastShot = { id, group: job.group, slot, bytes: saved.bytes, crc32: saved.crc32, utc: dev.clock.utc, source: frame.source }
        this.thumbs.set(id, { jpeg: this.thumbnail(frame.rgba), bytes: saved.bytes, crc32: saved.crc32, utc: dev.clock.utc, group: job.group, slot, ok: true })
        if (this.thumbs.size > 64) this.thumbs.delete(this.thumbs.keys().next().value)
        dev.emit('camera', { text: `照片已保存 ${saved.jpg}（${saved.bytes} B，CRC ${saved.crc32.toString(16).padStart(8, '0')}，取景 ${frame.source === 'browser' ? '三维镜头' : '程序化'}）`, level: 'ok' })
        job.savedMask |= 1 << slot
        job.onProgress?.(job.savedMask, job.count)
        // 上传与存卡相互独立：存卡成功即推进任务，上传在后台进行
        dev.uploadPhoto({ jpeg: jpg, photo_id: id, group: job.group, slot, group_count: job.count, captured_at: dev.clock.utc, source: job.source, command_id: job.commandId })
        done = true
        break
      }
      if (!done) { this.state = 'TOO LARGE'; this.stats.tooLarge++; throw new CameraError('TOO LARGE') }
    }
    job.onDone?.({ ok: true, savedMask: job.savedMask, count: job.count })
  }

  album () {
    const onCard = this.dev.tf.listPhotos()
    return onCard.map(p => ({ ...p, thumb: this.thumbs.has(p.id) }))
  }

  snapshot () {
    return {
      state: this.state, status_cn: this.statusCn, busy: this.busy, queue: this.queue.length,
      quality: this.quality, fault: this.fault, pad_to: this.padTo, prefer_browser_frame: this.preferBrowserFrame,
      last: this.lastShot, stats: { ...this.stats }, album: this.album().slice(0, 24),
    }
  }
}

export { CameraError }
