// A3-Control v1.0-rc1. This module has no access to device or website credentials.
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'

export const capabilities = { C: 1, L: 2, 1: 4, 4: 8 }
export const states = ['pending', 'accepted', 'done', 'failed', 'busy', 'version_conflict',
  'bad_argument', 'interrupted', 'running', 'expired', 'clock_unset', 'storage_error', 'unknown', 'unsupported']
export function requireField (ok, code = 'BAD_ARGUMENT', statusCode = 400) {
  if (!ok) throw Object.assign(new Error(code), { code, statusCode })
}
export function uint (v, min = 0, max = 0xffffffff) {
  requireField(Number.isInteger(v) && v >= min && v <= max)
  return v
}
export function plan ({ sample_s, upload_min, minute }) {
  requireField(Array.isArray(minute) && minute.length <= 4)
  return { sample_s: uint(sample_s, 10, 3600), upload_min: uint(upload_min, 1, 120),
    minute: Array.from(minute, (n, i) => uint(n, i ? minute[i - 1] + 1 : 0, 1439)) }
}
function word (v) {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(uint(v))
  return b
}
function bytes16 (b) {
  requireField(Buffer.isBuffer(b) && b.length === 16 && b.some(Boolean))
  return b
}
function box (id, key, salt, seq, up) {
  requireField(typeof id === 'string' && /^[A-Za-z0-9_-]{1,23}$/.test(id) &&
    key instanceof Uint8Array && key.length === 32, 'A3_DISABLED', 403)
  const nonce = Buffer.concat([bytes16(salt), Buffer.from(up ? 'UP03' : 'DN03'), word(uint(seq, 1))])
  return xchacha20poly1305(key, nonce, Buffer.from(id, 'ascii'))
}
export function seal (id, key, salt, seq, body, up = false) {
  requireField(Buffer.isBuffer(body) && body.length > 0 && body.length <= (up ? 200 : 25))
  const encrypted = box(id, key, salt, seq, up).encrypt(body)
  return 'A3.' + Buffer.concat([...(up ? [salt] : []), word(seq), encrypted]).toString('base64url')
}
export function open (id, key, frame, downSalt = null) {
  const up = downSalt === null
  requireField(typeof frame === 'string' && frame.length <= (up ? 320 : 63) && /^A3\.[\w-]+$/.test(frame))
  const b = Buffer.from(frame.slice(3), 'base64url')
  requireField(b.toString('base64url') === frame.slice(3) && b.length > (up ? 36 : 20) && b.length <= (up ? 236 : 45))
  const salt = up ? b.subarray(0, 16) : downSalt
  const seq = b.readUInt32LE(up ? 16 : 0)
  const cipher = box(id, key, salt, seq, up)
  try {
    return { salt, seq, plain: Buffer.from(cipher.decrypt(b.subarray(up ? 20 : 4))) }
  } catch { requireField(false, 'A3_AUTH', 403) }
}
export function down (p) {
  const op = Buffer.from(p.op)
  switch (p.op) {
    case 'B': return Buffer.concat([op, Buffer.of(1), bytes16(p.challenge), word(uint(p.server_utc, 1))])
    case 'K': return Buffer.concat([op, word(uint(p.ack_up_seq, 1)), word(uint(p.actual_version, 1)), word(p.command_id)])
    case 'Q': return Buffer.concat([op, word(p.command_id)])
  }
  requireField(Object.hasOwn(capabilities, p.op) && op.length === 1)
  const parts = [op, word(uint(p.expiry, 1)), word(uint(p.command_id, 1))]
  if (p.op === 'C') {
    const cfg = plan(p.config)
    const b = Buffer.alloc(12, 255)
    b.writeUInt16LE(cfg.sample_s)
    b.writeUInt16LE(cfg.upload_min, 2)
    cfg.minute.forEach((m, i) => b.writeUInt16LE(m, 4 + i * 2))
    parts.push(word(uint(p.base_version, 1, 0xfffffffe)), b)
  }
  return Buffer.concat(parts)
}

export function parseStatus (b) {
  requireField(b.length === 100 && b[0] === 83 && b[1] === 1 && b.readUInt32LE(96) === 0)
  const u32 = i => b.readUInt32LE(i), u16 = i => b.readUInt16LE(i)
  const count = uint(b[41], 0, 4), minutes = [42, 44, 46, 48].map(u16)
  requireField(minutes.slice(count).every(n => n === 0) && !(b[5] & 128) && !(u16(2) & ~63))
  const config = { version: uint(u32(30), 1), dark_s: uint(u16(38), 15, 3600), brightness: uint(b[40], 5, 100),
    ...plan({ sample_s: u16(34), upload_min: u16(36), minute: minutes.slice(0, count) }) }
  const s = { protocol: 1, caps: u16(2), clock_source: uint(b[4], 0, 3), flags: b[5], utc: u32(6), boot_id: u32(10),
    state_epoch: bytes16(b.subarray(14, 30)).toString('hex'), config, command_id: u32(50),
    command_op: b[54] ? String.fromCharCode(b[54]) : null, code: uint(b[55], 0, 13), reason: b[56],
    task_id: u32(57), applied_version: u32(61), photo_count: b[65], saved_mask: b[66], gps_progress: uint(b[67], 0, 12),
    board_mv: u16(68), board_ma: b.readInt16LE(70), challenge: b.subarray(72, 88).toString('hex'),
    last_command_id: u32(88), uploaded_id: u32(92) }
  const photo = s.command_op === '1' || s.command_op === '4'
  requireField(s.command_id ? s.code && (Object.hasOwn(capabilities, s.command_op) || (!s.command_op && s.code === 12)) : !s.code && !s.command_op && !s.reason)
  requireField(s.photo_count === (photo ? Number(s.command_op) : 0) && s.saved_mask < 2 ** s.photo_count)
  requireField(s.command_op === 'L' || !s.gps_progress)
  requireField(s.command_op === 'C' ? !s.task_id : !s.applied_version)
  if ([1, 2, 8].includes(s.code)) {
    requireField(s.command_id <= s.last_command_id && (s.command_op === 'C' ? s.code === 2 && s.applied_version > 0 && s.applied_version <= config.version : s.task_id))
    if (photo && s.code === 2) requireField(s.saved_mask === 2 ** s.photo_count - 1)
  }
  return s
}
