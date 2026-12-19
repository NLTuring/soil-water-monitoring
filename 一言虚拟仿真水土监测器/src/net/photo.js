// 照片上传：init → chunk(1008 B) → complete（→ 202 verifying 时轮询 status）。
// 依据：整机联调方案与端云接口.md 第 8 节、云端 lib/photo-store.js / photo-lab.js / photo-https.js。
// 两种鉴权：
//   bearer —— 本机回环实验站（lib/photo-lab.js）：Authorization: Bearer <token>
//   a3photo —— 正式 HTTPS：X-Device-Id / X-State-Epoch / X-Media-Epoch + Authorization: A3Photo-v1 ts=…,sig=…
import { createHash, createHmac } from 'node:crypto'
import { crc32 } from 'node:zlib'

export const CHUNK = 1008
export const MAX_BYTES = 110528
export const sha256 = data => createHash('sha256').update(data).digest('hex')

/** 与云端 photoRequestSignature 同规则 */
export function photoSignature ({ key, device, stateEpoch, mediaEpoch, timestamp, method, path, body, offset, chunkSha256 }) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body || '')
  const derived = createHmac('sha256', key).update(`A3PhotoHTTPSv1\0${device}\0${stateEpoch}\0${mediaEpoch}`, 'utf8').digest()
  const canonical = ['A3PHOTO-HTTPS-V1', device, stateEpoch, mediaEpoch, String(timestamp), method, path,
    offset === undefined ? '-' : String(offset), chunkSha256 ?? '-', String(data.length), sha256(data)].join('\n')
  return createHmac('sha256', derived).update(canonical, 'utf8').digest('hex')
}

/** 用 COM 段把 JPEG 补到固定长度（实机帧长固定为 110204 字节） */
export function padJpeg (jpg, target) {
  if (!target || jpg.length >= target) return jpg
  let remaining = target - jpg.length
  const parts = [jpg.subarray(0, 2)]
  while (remaining > 0) {
    const size = (remaining <= 50000 || remaining - 50000 > 3) ? Math.min(remaining, 50000) : remaining
    const seg = Buffer.alloc(size)
    seg.writeUInt16BE(0xfffe, 0)
    seg.writeUInt16BE(size - 2, 2)
    parts.push(seg)
    remaining -= size
  }
  parts.push(jpg.subarray(2))
  return Buffer.concat(parts)
}

export class PhotoUploader {
  constructor (dev) {
    this.dev = dev
    this.stats = { uploads: 0, complete: 0, failed: 0, bytes: 0, chunks: 0 }
    this.active = null
  }

  get cfg () { return this.dev.cfg.link.photo }

  get enabled () { return Boolean(this.cfg?.url) && this.dev.cfg.link.mode === 'r2' }

  /** 路径前缀：正式 HTTPS 为 /v1/photos；回环实验站的 url 已含 /lab/photos，这里不再重复 */
  _path (op, id) {
    const prefix = this.cfg.auth === 'a3photo' ? '/v1/photos' : ''
    return op === 'init' ? `${prefix}/init` : `${prefix}/${id}/${op}`
  }

  async _request (op, { id, body, offset, chunkSha }) {
    const cfg = this.cfg
    const method = op === 'status' ? 'GET' : 'POST'
    const path = this._path(op, id)
    const headers = {}
    const data = body ?? Buffer.alloc(0)
    if (op === 'init') headers['Content-Type'] = 'application/json'
    if (op === 'chunk') {
      headers['Content-Type'] = 'application/octet-stream'
      headers['X-Offset'] = String(offset)
      headers['X-Chunk-SHA256'] = chunkSha
    }
    if (cfg.auth === 'a3photo') {
      const link = this.dev.cfg.link
      const ts = Math.floor(Date.now() / 1000)
      const sig = photoSignature({
        key: Buffer.from(link.controlKeyHex, 'hex'), device: link.deviceId, stateEpoch: link.stateEpochHex,
        mediaEpoch: link.mediaEpochHex, timestamp: ts, method, path, body: data,
        offset: op === 'chunk' ? String(offset) : undefined, chunkSha256: op === 'chunk' ? chunkSha : undefined,
      })
      headers['X-Device-Id'] = link.deviceId
      headers['X-State-Epoch'] = link.stateEpochHex
      headers['X-Media-Epoch'] = link.mediaEpochHex
      headers.Authorization = `A3Photo-v1 ts=${ts},sig=${sig}`
    } else {
      headers.Authorization = 'Bearer ' + (cfg.token || '')
    }
    const res = await fetch(String(cfg.url).replace(/\/+$/, '') + path, { method, headers, body: method === 'POST' ? data : undefined })
    const json = await res.json().catch(() => null)
    return { status: res.status, body: json }
  }

  /** 429/503（verify_busy、transaction_active 等）按退避重试 */
  async _retry (fn, tries = 6) {
    let r
    for (let i = 0; i < tries; i++) {
      r = await fn()
      if (r.status !== 429 && r.status !== 503) return r
      await new Promise(res => setTimeout(res, 400 * (i + 1)))
    }
    return r
  }

  /** 上传一张照片。photo: { jpeg, photo_id, group, slot, group_count, captured_at, source, command_id } */
  async upload (photo) {
    const dev = this.dev
    if (!this.enabled) return { ok: false, error: 'PHOTO_UPLOAD_DISABLED' }
    const link = dev.cfg.link
    const jpeg = photo.jpeg
    const meta = {
      v: 1, device_id: link.deviceId, media_epoch: link.mediaEpochHex,
      photo_id: photo.photo_id, group: photo.group, slot: photo.slot, group_count: photo.group_count,
      captured_at: photo.captured_at >>> 0, time_valid: photo.captured_at !== 0,
      width: 1280, height: 960, bytes: jpeg.length,
      crc32: (crc32(jpeg) >>> 0).toString(16).padStart(8, '0'), sha256: sha256(jpeg),
      source: photo.source, command_id: photo.source === 'remote' ? photo.command_id : null,
      chunk_bytes: CHUNK,
    }
    if (photo.source === 'unknown') meta.group_count = null
    const started = Date.now()
    this.stats.uploads++
    this.active = { photo_id: photo.photo_id, state: 'init', offset: 0, bytes: jpeg.length }
    const emit = (dir, text, extra = {}) => dev.emit('photo', { dir, text, ...extra })
    try {
      let r = await this._retry(() => this._request('init', { body: Buffer.from(JSON.stringify(meta)) }))
      emit('tx', `POST init photo_id=${photo.photo_id} bytes=${jpeg.length}`, { meta })
      if (r.status !== 200 || !r.body?.upload_id) {
        this.stats.failed++
        emit('rx', `init ${r.status} ${r.body?.code || ''}`, { level: 'error' })
        return { ok: false, error: r.body?.code || `HTTP_${r.status}`, body: r.body }
      }
      const id = r.body.upload_id
      let next = r.body.next_offset ?? 0
      this.active.upload_id = id
      this.active.state = r.body.state
      if (r.body.state === 'complete') {
        this.stats.complete++
        return { ok: true, upload_id: id, state: 'complete', resumed: true, ms: Date.now() - started, body: r.body }
      }
      let guard = 0
      while (next < jpeg.length && guard++ < 400) {
        const chunk = jpeg.subarray(next, Math.min(next + CHUNK, jpeg.length))
        const digest = sha256(chunk)
        r = await this._retry(() => this._request('chunk', { id, body: chunk, offset: next, chunkSha: digest }))
        this.stats.chunks++
        this.active.offset = next
        if (r.status === 200 && r.body) next = r.body.next_offset
        else if (r.body && Number.isInteger(r.body.next_offset)) next = r.body.next_offset   // 按服务端游标续传
        else { this.stats.failed++; emit('rx', `chunk ${r.status} ${r.body?.code || ''}`, { level: 'error' }); return { ok: false, error: r.body?.code || `HTTP_${r.status}`, body: r.body } }
        if (r.body?.state === 'received') break
      }
      this.active.state = 'received'
      emit('tx', `chunk 完成 offset=${next}/${jpeg.length}`)
      if (r.body?.state !== 'received' && r.body?.state !== 'complete') {
        const st = await this._retry(() => this._request('status', { id }))
        if (st.body?.state !== 'received' && st.body?.state !== 'complete') {
          this.stats.failed++
          return { ok: false, error: 'NOT_RECEIVED', body: st.body }
        }
      }
      r = await this._retry(() => this._request('complete', { id }))
      let polls = 0
      while (r.status === 202 && polls++ < 60) {
        await new Promise(res => setTimeout(res, 500))
        r = await this._retry(() => this._request('status', { id }))
      }
      if (r.status !== 200 || r.body?.state !== 'complete') {
        this.stats.failed++
        emit('rx', `complete ${r.status} ${r.body?.code || r.body?.state || ''}`, { level: 'error' })
        return { ok: false, error: r.body?.code || r.body?.state || `HTTP_${r.status}`, body: r.body }
      }
      this.stats.complete++
      this.stats.bytes += jpeg.length
      this.active = null
      emit('rx', `complete upload_id=${id} 缩略图已生成`, { level: 'ok' })
      return { ok: true, upload_id: id, state: 'complete', ms: Date.now() - started, body: r.body }
    } catch (e) {
      this.stats.failed++
      emit('rx', `上传异常 ${e.message}`, { level: 'error' })
      return { ok: false, error: e.message }
    } finally {
      this.active = null
    }
  }
}
