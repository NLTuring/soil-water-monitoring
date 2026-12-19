// TF 卡仿真：FatFs 目录结构与记录格式落到本机 data/tf/ 下的真实文件，便于事后审计。
// 目录：W2LOG（样本）/ W2ACK（批次与确认日志）/ W3STATE（配置）/ W3PHOTO（照片）
//
// 字节级与固件一致的部分：
//   W2LOG/SLnnnnnn.BIN  每条 512 字节 WSL1（见 writeSample），CRC32 位于 508；每文件 2880 条
//   W3PHOTO/XXXXXXXX.IDX  32 字节 W3P1（见 writeIdx），末 4 字节为前 28 字节的 CRC32
//   照片意图文件 GGGGGGGG.SSNN 先于图像字节落盘并回读
// 按文档摘要重建、字段顺序未与固件逐字节核对的部分（README 中已注明）：
//   W2ACK/AQnnnnnn.BIN  每次状态迁移写两个相同的 512 字节扇区（双写），字段见 writeAck
//   W3STATE/SCnnnnnn.BIN  512 字节页，A3S1 魔数 + 28 字节站点 ID + A3State + CRC32@508
import fs from 'node:fs'
import path from 'node:path'
import { crc32 } from 'node:zlib'

const REC = 512
const LOG_ROWS = 2880          // 每个 SL 文件的条数
const ACK_ROWS = 1024          // 每个 AQ 文件的迁移条数（每条两个扇区）
const CFG_ROWS = 1024          // 每个 SC 文件的页数
const DIRS = ['W2LOG', 'W2ACK', 'W3STATE', 'W3PHOTO']

const pad = (n, w) => String(n).padStart(w, '0')
const hex8 = n => pad((n >>> 0).toString(16).toUpperCase(), 8)
const stationField = (id, len) => { const b = Buffer.alloc(len); b.write(String(id || ''), 0, 'ascii'); return b }

export class TfCard {
  constructor (root, stationId) {
    this.root = root
    this.stationId = stationId
    this.mounted = false
    this.fault = 'none'         // none | no_card | write_error | read_error | full
    this.part = 1; this.used = 0
    this.ackPart = 1; this.ackUsed = 0
    this.cfgPart = 1; this.cfgUsed = 0
    this.nextPhotoId = 1
    this.stats = { saved: 0, photos: 0, bytes: 0, errors: 0, mounts: 0 }
    this.lastError = ''
  }

  dir (name) { return path.join(this.root, name) }
  logFile (part = this.part) { return path.join(this.dir('W2LOG'), `SL${pad(part, 6)}.BIN`) }
  ackFile (part = this.ackPart) { return path.join(this.dir('W2ACK'), `AQ${pad(part, 6)}.BIN`) }
  cfgFile (part = this.cfgPart) { return path.join(this.dir('W3STATE'), `SC${pad(part, 6)}.BIN`) }

  /** 挂载：建目录、定位各目录的续写位置。失败返回错误串（设备每 15 秒重试）。 */
  mount () {
    this.stats.mounts++
    if (this.fault === 'no_card') { this.mounted = false; this.lastError = 'NO CARD'; return { ok: false, error: 'NO CARD' } }
    try {
      fs.mkdirSync(this.root, { recursive: true })
      for (const d of DIRS) fs.mkdirSync(this.dir(d), { recursive: true })
      const size = f => { try { return fs.statSync(f).size } catch { return -1 } }
      const last = (dir, prefix) => {
        const files = fs.readdirSync(this.dir(dir)).filter(f => f.startsWith(prefix) && f.endsWith('.BIN')).sort()
        return files.length ? files[files.length - 1] : null
      }
      const sl = last('W2LOG', 'SL')
      this.part = sl ? Number(sl.slice(2, 8)) : 1
      this.used = sl ? Math.floor(size(this.logFile()) / REC) : 0
      if (this.used >= LOG_ROWS) { this.part++; this.used = 0 }
      const aq = last('W2ACK', 'AQ')
      this.ackPart = aq ? Number(aq.slice(2, 8)) : 1
      this.ackUsed = aq ? Math.floor(size(this.ackFile()) / (2 * REC)) : 0
      if (this.ackUsed >= ACK_ROWS) { this.ackPart++; this.ackUsed = 0 }
      const sc = last('W3STATE', 'SC')
      this.cfgPart = sc ? Number(sc.slice(2, 8)) : 1
      this.cfgUsed = sc ? Math.floor(size(this.cfgFile()) / REC) : 0
      if (this.cfgUsed >= CFG_ROWS) { this.cfgPart++; this.cfgUsed = 0 }
      const ids = fs.readdirSync(this.dir('W3PHOTO')).filter(f => f.endsWith('.JPG')).map(f => parseInt(f.slice(0, 8), 16)).filter(n => Number.isFinite(n))
      this.nextPhotoId = ids.length ? Math.max(...ids) + 1 : 1
      this.mounted = true
      this.lastError = ''
      return { ok: true }
    } catch (e) {
      this.mounted = false
      this.lastError = 'MOUNT ' + (e.code || e.message)
      return { ok: false, error: this.lastError }
    }
  }

  unmount () { this.mounted = false }

  _writeAt (file, offset, buf) {
    const fd = fs.openSync(file, fs.existsSync(file) ? 'r+' : 'w+')
    try { fs.writeSync(fd, buf, 0, buf.length, offset); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }
  _readAt (file, offset, len) {
    const fd = fs.openSync(file, 'r')
    try { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, offset); return n === len ? b : null } finally { fs.closeSync(fd) }
  }

  /** WSL1 记录：魔数/文件号/槽号/boot/seq/utc/uptime/四项/错误码 + CRC32@508 */
  writeSample (r) {
    const b = Buffer.alloc(REC)
    b.write('WSL1', 0, 'ascii')
    b.writeUInt32LE(r.part >>> 0, 4)
    b.writeUInt32LE(r.used >>> 0, 8)
    b.writeUInt32LE(r.boot >>> 0, 12)
    b.writeUInt32LE(r.seq >>> 0, 16)
    b.writeUInt32LE(r.utc >>> 0, 20)
    b.writeUInt32LE(r.uptime_ms >>> 0, 24)
    b.writeInt16LE(r.temp_x10, 28)
    b.writeUInt16LE(r.water_x10 & 0xFFFF, 30)
    b.writeUInt16LE(r.ec & 0xFFFF, 32)
    b.writeUInt16LE(r.ph_x10 & 0xFFFF, 34)
    b.writeUInt16LE(r.error & 0xFFFF, 36)
    b.writeUInt32LE(crc32(b.subarray(0, 508)) >>> 0, 508)
    return b
  }
  readSample (buf) {
    if (!buf || buf.length !== REC || buf.toString('ascii', 0, 4) !== 'WSL1') return null
    if (crc32(buf.subarray(0, 508)) >>> 0 !== buf.readUInt32LE(508)) return null
    return {
      part: buf.readUInt32LE(4), used: buf.readUInt32LE(8), boot: buf.readUInt32LE(12), seq: buf.readUInt32LE(16),
      utc: buf.readUInt32LE(20), uptime_ms: buf.readUInt32LE(24), temp_x10: buf.readInt16LE(28),
      water_x10: buf.readUInt16LE(30), ec: buf.readUInt16LE(32), ph_x10: buf.readUInt16LE(34), error: buf.readUInt16LE(36),
    }
  }

  /** 追加一条样本：写 → fsync → 重开读回比对 */
  appendSample (rec) {
    if (!this.mounted) return { ok: false, error: 'NOT_READY' }
    if (this.fault === 'write_error') { this.stats.errors++; return { ok: false, error: 'WRITE_SYNC' } }
    if (this.fault === 'full') { this.stats.errors++; return { ok: false, error: 'FULL' } }
    if (this.used >= LOG_ROWS) { this.part++; this.used = 0 }
    const file = this.logFile()
    const started = Date.now()
    try {
      const exists = fs.existsSync(file)
      if (exists && fs.statSync(file).size !== this.used * REC) return { ok: false, error: 'TAIL_CHANGED' }
      const buf = this.writeSample({ ...rec, part: this.part, used: this.used })
      this._writeAt(file, this.used * REC, buf)
      const back = this._readAt(file, this.used * REC, REC)
      if (!back || !back.equals(buf)) { this.stats.errors++; return { ok: false, error: 'VERIFY' } }
      this.used++
      this.stats.saved++
      this.stats.bytes += REC
      return { ok: true, file: path.basename(file), part: this.part, used: this.used - 1, ms: Date.now() - started }
    } catch (e) { this.stats.errors++; this.lastError = 'WRITE_SYNC'; return { ok: false, error: 'WRITE_SYNC' } }
  }

  /** 读最近 n 条（0 = 最新一条），用于屏幕“历史记录”页 */
  readRecent (n = 1, skip = 0) {
    if (!this.mounted || this.fault === 'read_error') return []
    const out = []
    let part = this.part, used = this.used - 1 - skip
    while (out.length < n && part >= 1) {
      while (used >= 0 && out.length < n) {
        const rec = this.readSample(this._readAt(this.logFile(part), used * REC, REC))
        if (rec) out.push(rec)
        used--
      }
      part--; used = LOG_ROWS - 1
    }
    return out
  }

  /** 按全局序号读一条（0 = 最早一条） */
  readAt (globalIndex) {
    if (!this.mounted || this.fault === 'read_error' || globalIndex < 0) return null
    const part = Math.floor(globalIndex / LOG_ROWS) + 1
    const used = globalIndex % LOG_ROWS
    if (part > this.part || (part === this.part && used >= this.used)) return null
    try { return this.readSample(this._readAt(this.logFile(part), used * REC, REC)) } catch { return null }
  }

  /** 样本总数（本文件 + 之前文件按满额计） */
  totalSamples () { return this.mounted ? (this.part - 1) * LOG_ROWS + this.used : 0 }

  /** W2ACK 迁移记录（重建格式）：kind 1=封批 2=确认 3=释放；双扇区写入 */
  writeAck (r) {
    const b = Buffer.alloc(REC)
    b.write('W2Q1', 0, 'ascii')
    b.writeUInt32LE(r.kind >>> 0, 4)
    stationField(this.stationId, 64).copy(b, 8)
    b.writeUInt32LE(r.addr >>> 0, 72)
    b.writeUInt32LE(r.prev >>> 0, 76)
    b.writeUInt32LE(r.queue >>> 0, 80)
    b.writeUInt32LE(r.boot >>> 0, 84)
    b.writeUInt32LE(r.seq >>> 0, 88)
    b.writeUInt32LE(r.total >>> 0, 92)
    b.writeUInt32LE(r.valid >>> 0, 96)
    Buffer.from(r.bitmap || []).copy(b, 100, 0, 40)
    b.writeUInt32LE(crc32(b.subarray(0, 508)) >>> 0, 508)
    return b
  }
  readAck (buf) {
    if (!buf || buf.length !== REC || buf.toString('ascii', 0, 4) !== 'W2Q1') return null
    if (crc32(buf.subarray(0, 508)) >>> 0 !== buf.readUInt32LE(508)) return null
    return {
      kind: buf.readUInt32LE(4), addr: buf.readUInt32LE(72), prev: buf.readUInt32LE(76), queue: buf.readUInt32LE(80),
      boot: buf.readUInt32LE(84), seq: buf.readUInt32LE(88), total: buf.readUInt32LE(92), valid: buf.readUInt32LE(96),
      bitmap: Buffer.from(buf.subarray(100, 140)),
    }
  }
  /** 追加一次迁移（两个相同扇区）；返回本次迁移的地址 */
  appendAck (rec) {
    if (!this.mounted) return { ok: false, error: 'NOT_READY' }
    if (this.fault === 'write_error' || this.fault === 'full') { this.stats.errors++; return { ok: false, error: this.fault === 'full' ? 'FULL' : 'SYNC_ACK' } }
    if (this.ackUsed >= ACK_ROWS) { this.ackPart++; this.ackUsed = 0 }
    const file = this.ackFile()
    const addr = (this.ackPart - 1) * ACK_ROWS * 2 + this.ackUsed * 2
    try {
      const exists = fs.existsSync(file)
      if (exists && fs.statSync(file).size !== this.ackUsed * 2 * REC) return { ok: false, error: 'TAIL_CHANGED' }
      const buf = this.writeAck({ ...rec, addr, prev: rec.prev ?? Math.max(0, addr - 2) })
      this._writeAt(file, this.ackUsed * 2 * REC, buf)
      this._writeAt(file, this.ackUsed * 2 * REC + REC, buf)
      const a = this._readAt(file, this.ackUsed * 2 * REC, REC), c = this._readAt(file, this.ackUsed * 2 * REC + REC, REC)
      if (!a || !c || !a.equals(buf) || !c.equals(buf)) { this.stats.errors++; return { ok: false, error: 'VERIFY_ACK' } }
      this.ackUsed++
      this.stats.bytes += 2 * REC
      return { ok: true, addr, file: path.basename(file) }
    } catch { this.stats.errors++; return { ok: false, error: 'SYNC_ACK' } }
  }
  /** 回放全部迁移记录（两半任一有效即可恢复） */
  replayAck () {
    if (!this.mounted || this.fault === 'read_error') return []
    const out = []
    for (let part = 1; part <= this.ackPart; part++) {
      const file = this.ackFile(part)
      let rows = 0
      try { rows = Math.floor(fs.statSync(file).size / (2 * REC)) } catch { continue }
      for (let i = 0; i < rows; i++) {
        const a = this.readAck(this._readAt(file, i * 2 * REC, REC))
        const c = this.readAck(this._readAt(file, i * 2 * REC + REC, REC))
        const rec = a || c
        if (rec) out.push(rec)
      }
    }
    return out
  }

  /** W3STATE 配置页（重建格式） */
  writeConfigPage (s) {
    const b = Buffer.alloc(REC)
    b.write('A3S1', 0, 'ascii')
    stationField(this.stationId, 28).copy(b, 4)
    b.writeUInt32LE(s.version >>> 0, 32)
    b.writeUInt32LE(s.sample_s >>> 0, 36)
    b.writeUInt32LE(s.upload_min >>> 0, 40)
    b.writeUInt32LE(s.dark_s >>> 0, 44)
    b[48] = s.brightness & 0xFF
    b[49] = s.count & 0xFF
    for (let i = 0; i < 4; i++) b.writeUInt16LE((s.minute?.[i] ?? 0) & 0xFFFF, 50 + i * 2)
    b.writeUInt32LE(s.nextId >>> 0, 60)
    b.writeUInt32LE(s.boot >>> 0, 64)
    b.writeUInt32LE(crc32(b.subarray(0, 508)) >>> 0, 508)
    return b
  }
  readConfigPage (buf) {
    if (!buf || buf.length !== REC || buf.toString('ascii', 0, 4) !== 'A3S1') return null
    if (crc32(buf.subarray(0, 508)) >>> 0 !== buf.readUInt32LE(508)) return null
    const station = buf.toString('ascii', 4, 32).replace(/\0+$/, '')
    if (station !== this.stationId) return { stationMismatch: true, station }
    return {
      version: buf.readUInt32LE(32), sample_s: buf.readUInt32LE(36), upload_min: buf.readUInt32LE(40),
      dark_s: buf.readUInt32LE(44), brightness: buf[48], count: buf[49],
      minute: [0, 1, 2, 3].map(i => buf.readUInt16LE(50 + i * 2)), nextId: buf.readUInt32LE(60), boot: buf.readUInt32LE(64),
    }
  }
  /** 追加一页配置（新页追加，不改旧页） */
  saveConfig (state) {
    if (!this.mounted) return { ok: false, error: 'NOT_READY' }
    if (this.fault === 'write_error' || this.fault === 'full') { this.stats.errors++; return { ok: false, error: this.fault === 'full' ? 'CFG LIMIT' : 'CFG WRITE' } }
    if (this.cfgUsed >= CFG_ROWS) return { ok: false, error: 'CFG LIMIT' }
    const file = this.cfgFile()
    try {
      const buf = this.writeConfigPage(state)
      this._writeAt(file, this.cfgUsed * REC, buf)
      const back = this._readAt(file, this.cfgUsed * REC, REC)
      if (!back || !back.equals(buf)) { this.stats.errors++; return { ok: false, error: 'CFG VERIFY' } }
      this.cfgUsed++
      this.stats.bytes += REC
      return { ok: true, file: path.basename(file) }
    } catch { this.stats.errors++; return { ok: false, error: 'CFG WRITE' } }
  }
  /** 从最新区段向前回溯到第一个 CRC 有效页 */
  loadConfig () {
    if (!this.mounted || this.fault === 'read_error') return null
    for (let part = this.cfgPart; part >= 1; part--) {
      const file = this.cfgFile(part)
      let rows = 0
      try { rows = Math.floor(fs.statSync(file).size / REC) } catch { continue }
      for (let i = rows - 1; i >= 0; i--) {
        const page = this.readConfigPage(this._readAt(file, i * REC, REC))
        if (page && !page.stationMismatch) return page
      }
    }
    return null
  }

  /** 照片落盘：意图文件 → JPG（1024 字节分块）→ 重开校验 CRC32 → .IDX */
  savePhoto ({ id, group, slot, attempt = 0, jpeg, utc }) {
    if (!this.mounted) return { ok: false, error: 'NO TF' }
    if (this.fault === 'write_error' || this.fault === 'full') { this.stats.errors++; return { ok: false, error: this.fault === 'full' ? 'TF FULL' : 'TF WRITE' } }
    const dir = this.dir('W3PHOTO')
    const intent = path.join(dir, `${hex8(group)}.${pad(slot, 2)}${pad(attempt, 2)}`)
    const jpg = path.join(dir, `${hex8(id)}.JPG`)
    const idx = path.join(dir, `${hex8(id)}.IDX`)
    const crc = crc32(jpeg) >>> 0
    try {
      fs.writeFileSync(intent, Buffer.alloc(0))
      if (!fs.existsSync(intent)) return { ok: false, error: 'TF WRITE' }
      const fd = fs.openSync(jpg, 'w')
      try { for (let off = 0; off < jpeg.length; off += 1024) fs.writeSync(fd, jpeg, off, Math.min(1024, jpeg.length - off), off); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      const back = fs.readFileSync(jpg)
      if (back.length !== jpeg.length || (crc32(back) >>> 0) !== crc) return { ok: false, error: 'CRC ERR', torn: true }
      const meta = Buffer.alloc(32)
      meta.write('W3P1', 0, 'ascii')
      meta.writeUInt32LE(group >>> 0, 4)
      meta.writeUInt32LE(slot >>> 0, 8)
      meta.writeUInt32LE(utc >>> 0, 12)
      meta.writeUInt32LE(jpeg.length >>> 0, 16)
      meta.writeUInt32LE(crc, 20)
      meta.writeUInt32LE(id >>> 0, 24)
      meta.writeUInt32LE(crc32(meta.subarray(0, 28)) >>> 0, 28)
      fs.writeFileSync(idx, meta)
      this.nextPhotoId = Math.max(this.nextPhotoId, id + 1)
      this.stats.photos++
      this.stats.bytes += jpeg.length + 32
      return { ok: true, jpg: path.basename(jpg), idx: path.basename(idx), intent: path.basename(intent), crc32: crc, bytes: jpeg.length }
    } catch { this.stats.errors++; return { ok: false, error: 'TF WRITE' } }
  }

  listPhotos () {
    if (!this.mounted || this.fault === 'read_error') return []
    const dir = this.dir('W3PHOTO')
    let files = []
    try { files = fs.readdirSync(dir) } catch { return [] }
    const out = []
    for (const f of files.filter(n => n.endsWith('.IDX')).sort().reverse()) {
      const id = parseInt(f.slice(0, 8), 16)
      try {
        const m = fs.readFileSync(path.join(dir, f))
        if (m.length !== 32 || m.toString('ascii', 0, 4) !== 'W3P1' || crc32(m.subarray(0, 28)) >>> 0 !== m.readUInt32LE(28)) continue
        const jpg = path.join(dir, `${hex8(id)}.JPG`)
        let ok = false
        try { ok = fs.statSync(jpg).size === m.readUInt32LE(16) } catch { /* 缺原图 */ }
        out.push({ id, group: m.readUInt32LE(4), slot: m.readUInt32LE(8), utc: m.readUInt32LE(12), bytes: m.readUInt32LE(16), crc32: m.readUInt32LE(20), ok })
      } catch { /* 跳过损坏索引 */ }
    }
    return out.sort((a, b) => b.id - a.id)
  }

  readPhoto (id) {
    if (!this.mounted || this.fault === 'read_error') return null
    try { return fs.readFileSync(path.join(this.dir('W3PHOTO'), `${hex8(id)}.JPG`)) } catch { return null }
  }

  usage () {
    let bytes = 0, files = 0
    try {
      for (const d of DIRS) for (const f of fs.readdirSync(this.dir(d))) { bytes += fs.statSync(path.join(this.dir(d), f)).size; files++ }
    } catch { /* 未挂载 */ }
    return { bytes, files }
  }
}

export const TF_CONST = { REC, LOG_ROWS, ACK_ROWS, CFG_ROWS }
