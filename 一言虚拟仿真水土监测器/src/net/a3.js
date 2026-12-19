// A3-Control v1.0-rc1 帧编解码（设备侧实现）。
// 依据：整机联调方案与端云接口.md 第 7 节、云端 lib/a3-codec.js 的公开帧格式。
// 封装：A3. + 无填充 Base64URL；上行 = salt[16] + seq[4] + 密文 + tag[16]；下行省略 salt。
// 密码套件：XChaCha20-Poly1305；AAD = 站点 ID 的 ASCII；nonce = salt || "UP03"/"DN03" || seq(小端 4 字节)。
// 本实现不引用云端代码，自检时与 tools/r2-vectors.mjs 的公开向量逐字节比对。
import { randomBytes } from 'node:crypto'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'

export const CAPS = { C: 1, L: 2, 1: 4, 4: 8 }
export const STATES = ['pending', 'accepted', 'done', 'failed', 'busy', 'version_conflict',
  'bad_argument', 'interrupted', 'running', 'expired', 'clock_unset', 'storage_error', 'unknown', 'unsupported']
export const CODE = Object.fromEntries(STATES.map((name, i) => [name.toUpperCase(), i]))
export const CAP = { CONFIG: 1, LOCATE: 2, ONE: 4, FOUR: 8, HTTPS: 16, MQTT_JP: 32 }
export const FLAG = {
  TIME_TRUSTED: 1, PERSISTABLE: 2, CAMERA_BUSY: 4, GNSS_BUSY: 8,
  PHOTO_QUEUED: 16, STORAGE_ERROR: 32, GNSS_OFF_ERROR: 64,
}
export const ZERO_CHALLENGE = '0'.repeat(32)
export const MAX_UP_PLAIN = 200
export const MAX_DOWN_PLAIN = 25

export class A3Error extends Error {
  constructor (code) { super(code); this.name = 'A3Error'; this.code = code }
}

const word = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b }
const check = (ok, code) => { if (!ok) throw new A3Error(code) }
const nonce = (salt, seq, up) => Buffer.concat([salt, Buffer.from(up ? 'UP03' : 'DN03'), word(seq)])
const cipher = (id, key, salt, seq, up) => {
  check(/^[A-Za-z0-9_-]{1,23}$/.test(id) && key instanceof Uint8Array && key.length === 32, 'A3_DISABLED')
  return xchacha20poly1305(key, nonce(salt, seq, up), Buffer.from(id, 'ascii'))
}

export const randomSalt = () => randomBytes(16)
export const randomKey = () => randomBytes(32)
export const randomEpoch = () => randomBytes(16).toString('hex')

/** 封装一帧。up=true 为设备上行（带 salt），否则为下行 */
export function seal (id, key, salt, seq, body, up = true) {
  check(Buffer.isBuffer(body) && body.length > 0 && body.length <= (up ? MAX_UP_PLAIN : MAX_DOWN_PLAIN), 'A3_LENGTH')
  check(Number.isInteger(seq) && seq >= 1 && seq <= 0xffffffff, 'A3_SEQ')
  const encrypted = cipher(id, key, salt, seq, up).encrypt(body)
  return 'A3.' + Buffer.concat([...(up ? [salt] : []), word(seq), Buffer.from(encrypted)]).toString('base64url')
}

/** 解封一帧。downSalt=null 表示上行帧（自带头部 salt），否则为下行帧 */
export function open (id, key, frame, downSalt = null) {
  const up = downSalt === null
  check(typeof frame === 'string' && frame.length <= (up ? 320 : 63) && /^A3\.[\w-]+$/.test(frame), 'A3_FRAME')
  const b = Buffer.from(frame.slice(3), 'base64url')
  check(b.toString('base64url') === frame.slice(3) && b.length > (up ? 36 : 20) && b.length <= (up ? 236 : 45), 'A3_FRAME')
  const salt = up ? b.subarray(0, 16) : downSalt
  const seq = b.readUInt32LE(up ? 16 : 0)
  let plain
  try { plain = Buffer.from(cipher(id, key, salt, seq, up).decrypt(b.subarray(up ? 20 : 4))) } catch { throw new A3Error('A3_AUTH') }
  return { salt: Buffer.from(salt), seq, plain }
}

// ---------------- S 状态帧（100 字节） ----------------
/** s: { caps, clock_source, flags, utc, boot_id, state_epoch(hex32), config:{version,sample_s,upload_min,dark_s,brightness,minute[]},
 *        command_id, command_op, code, reason, task_id, applied_version, photo_count, saved_mask, gps_progress,
 *        board_mv, board_ma, challenge(hex32), last_command_id, uploaded_id } */
export function buildStatus (s) {
  const b = Buffer.alloc(100)
  const cfg = s.config
  b.write('S', 0, 'ascii')
  b[1] = 1
  b.writeUInt16LE(s.caps & 0xFFFF, 2)
  b[4] = s.clock_source & 0xFF
  b[5] = s.flags & 0xFF
  b.writeUInt32LE(s.utc >>> 0, 6)
  b.writeUInt32LE(s.boot_id >>> 0, 10)
  Buffer.from(s.state_epoch, 'hex').copy(b, 14)
  b.writeUInt32LE(cfg.version >>> 0, 30)
  b.writeUInt16LE(cfg.sample_s, 34)
  b.writeUInt16LE(cfg.upload_min, 36)
  b.writeUInt16LE(cfg.dark_s, 38)
  b[40] = cfg.brightness & 0xFF
  const minute = cfg.minute || []
  b[41] = minute.length
  minute.forEach((m, i) => b.writeUInt16LE(m, 42 + i * 2))
  b.writeUInt32LE((s.command_id || 0) >>> 0, 50)
  b[54] = s.command_op ? s.command_op.charCodeAt(0) : 0
  b[55] = s.code & 0xFF
  b[56] = (s.reason || 0) & 0xFF
  b.writeUInt32LE((s.task_id || 0) >>> 0, 57)
  b.writeUInt32LE((s.applied_version || 0) >>> 0, 61)
  b[65] = (s.photo_count || 0) & 0xFF
  b[66] = (s.saved_mask || 0) & 0xFF
  b[67] = (s.gps_progress || 0) & 0xFF
  b.writeUInt16LE((s.board_mv || 0) & 0xFFFF, 68)
  b.writeInt16LE(s.board_ma | 0, 70)
  if (s.challenge) Buffer.from(s.challenge, 'hex').copy(b, 72)
  b.writeUInt32LE((s.last_command_id || 0) >>> 0, 88)
  b.writeUInt32LE((s.uploaded_id || 0) >>> 0, 92)
  return b
}

/** 与云端 parseStatus 同规则的本地自检：不合规的帧宁可不出网 */
export function parseStatus (b) {
  check(Buffer.isBuffer(b) && b.length === 100 && b[0] === 83 && b[1] === 1 && b.readUInt32LE(96) === 0, 'A3_STATUS')
  const u32 = i => b.readUInt32LE(i), u16 = i => b.readUInt16LE(i)
  const count = b[41], minutes = [42, 44, 46, 48].map(u16)
  check(minutes.slice(count).every(n => n === 0) && !(b[5] & 128) && !(u16(2) & ~63), 'A3_STATUS')
  check(Number.isInteger(count) && count <= 4, 'A3_STATUS')
  const minute = minutes.slice(0, count)
  check(minute.every((n, i) => Number.isInteger(n) && n <= 1439 && (i === 0 || n > minute[i - 1])), 'A3_STATUS')
  const config = {
    version: u32(30), sample_s: u16(34), upload_min: u16(36), dark_s: u16(38), brightness: b[40], minute,
  }
  check(config.version >= 1 && config.sample_s >= 10 && config.sample_s <= 3600 && config.upload_min >= 1 &&
    config.upload_min <= 120 && config.dark_s >= 15 && config.dark_s <= 3600 && config.brightness >= 5 && config.brightness <= 100, 'A3_STATUS')
  const s = {
    protocol: 1, caps: u16(2), clock_source: b[4], flags: b[5], utc: u32(6), boot_id: u32(10),
    state_epoch: b.subarray(14, 30).toString('hex'), config,
    command_id: u32(50), command_op: b[54] ? String.fromCharCode(b[54]) : null, code: b[55], reason: b[56],
    task_id: u32(57), applied_version: u32(61), photo_count: b[65], saved_mask: b[66], gps_progress: b[67],
    board_mv: u16(68), board_ma: b.readInt16LE(70), challenge: b.subarray(72, 88).toString('hex'),
    last_command_id: u32(88), uploaded_id: u32(92),
  }
  check(s.clock_source <= 3 && s.code <= 13 && s.gps_progress <= 12, 'A3_STATUS')
  const photo = s.command_op === '1' || s.command_op === '4'
  check(s.command_id
    ? s.code !== 0 && (Object.hasOwn(CAPS, s.command_op) || (!s.command_op && s.code === CODE.UNKNOWN))
    : !s.code && !s.command_op && !s.reason, 'A3_STATUS')
  check(s.photo_count === (photo ? Number(s.command_op) : 0) && s.saved_mask < 2 ** s.photo_count, 'A3_STATUS')
  check(s.command_op === 'L' || !s.gps_progress, 'A3_STATUS')
  check(s.command_op === 'C' ? !s.task_id : !s.applied_version, 'A3_STATUS')
  if ([CODE.ACCEPTED, CODE.DONE, CODE.RUNNING].includes(s.code)) {
    check(s.command_id <= s.last_command_id, 'A3_STATUS')
    if (s.command_op === 'C') check(s.code === CODE.DONE && s.applied_version > 0 && s.applied_version <= config.version, 'A3_STATUS')
    else check(s.task_id !== 0, 'A3_STATUS')
    if (photo && s.code === CODE.DONE) check(s.saved_mask === 2 ** s.photo_count - 1, 'A3_STATUS')
  }
  return s
}

// ---------------- 下行帧 ----------------
export function buildDown (p) {
  const op = Buffer.from(p.op)
  switch (p.op) {
    case 'B': return Buffer.concat([op, Buffer.of(1), Buffer.from(p.challenge, 'hex'), word(p.server_utc)])
    case 'K': return Buffer.concat([op, word(p.ack_up_seq), word(p.actual_version), word(p.command_id)])
    case 'Q': return Buffer.concat([op, word(p.command_id)])
  }
  check(Object.hasOwn(CAPS, p.op), 'A3_DOWN')
  const parts = [op, word(p.expiry), word(p.command_id)]
  if (p.op === 'C') {
    const b = Buffer.alloc(12, 255)
    b.writeUInt16LE(p.config.sample_s, 0)
    b.writeUInt16LE(p.config.upload_min, 2)
    p.config.minute.forEach((m, i) => b.writeUInt16LE(m, 4 + i * 2))
    parts.push(word(p.base_version), b)
  }
  return Buffer.concat(parts)
}

export function parseDown (p) {
  check(Buffer.isBuffer(p) && p.length >= 1, 'A3_DOWN')
  const op = String.fromCharCode(p[0])
  const u32 = i => p.readUInt32LE(i), u16 = i => p.readUInt16LE(i)
  switch (op) {
    case 'B':
      check(p.length === 22 && p[1] === 1, 'A3_DOWN')
      return { op, challenge: p.subarray(2, 18).toString('hex'), server_utc: u32(18) }
    case 'K':
      check(p.length === 13, 'A3_DOWN')
      return { op, ack_up_seq: u32(1), actual_version: u32(5), command_id: u32(9) }
    case 'Q':
      check(p.length === 5, 'A3_DOWN')
      return { op, command_id: u32(1) }
    case 'C': {
      check(p.length === 25, 'A3_DOWN')
      const minute = [17, 19, 21, 23].map(u16).filter(m => m !== 0xFFFF)
      return { op, expiry: u32(1), command_id: u32(5), base_version: u32(9), config: { sample_s: u16(13), upload_min: u16(15), minute } }
    }
    case 'L': case '1': case '4':
      check(p.length === 9, 'A3_DOWN')
      return { op, expiry: u32(1), command_id: u32(5) }
    case 'v': case 'g': case 'e':
      return { op, raw: p.toString('hex') }     // 许可扩展帧：本仿真器不支持，仅记录
    default:
      throw new A3Error('A3_DOWN_OP')
  }
}

/** 探测号：0xffffffff 起递减的保留号 */
export const isProbeId = id => id >= 0xfffffff0
