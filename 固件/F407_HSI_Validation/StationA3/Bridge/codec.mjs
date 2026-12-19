import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'

export class A3Error extends Error {
  constructor (code) {
    super('A3 ' + code)
    this.code = code
  }
}
export function check (ok, code = 'format') {
  if (!ok) throw new A3Error(code)
}
export function uint (n, min = 0, max = 0xffffffff) {
  check(Number.isInteger(n) && n >= min && n <= max, 'range')
  return n
}
function word (n) {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(uint(n))
  return b
}
function cipher (id, key, salt, seq, up) {
  check(typeof id === 'string' && /^[A-Za-z0-9_-]{1,23}$/.test(id), 'device')
  check(key instanceof Uint8Array && key.length === 32, 'key')
  check(salt instanceof Uint8Array && salt.length === 16, 'salt')
  const nonce = Buffer.concat([salt, Buffer.from(up ? 'UP03' : 'DN03'), word(uint(seq, 1))])
  return xchacha20poly1305(key, nonce, Buffer.from(id, 'ascii'))
}
// Low level primitives for fixtures and cross-implementation tests only.
// In production use Bridge so downlink nonce reservation is durable.
export function seal (id, key, salt, seq, plain, up = false) {
  check(plain instanceof Uint8Array && plain.length > 0)
  const body = cipher(id, key, salt, seq, up).encrypt(plain)
  const frame = 'A3.' + Buffer.concat([up ? salt : Buffer.alloc(0), word(seq), body]).toString('base64url')
  check(frame.length <= (up ? 320 : 63), 'size')
  return frame
}
export function open (id, key, frame, salt = null) {
  const up = salt === null
  check(typeof frame === 'string' && frame.length <= (up ? 320 : 63) && /^A3\.[A-Za-z0-9_-]+$/.test(frame))
  const b = Buffer.from(frame.slice(3), 'base64url')
  check(b.toString('base64url') === frame.slice(3) && b.length > (up ? 36 : 20))
  if (up) salt = b.subarray(0, 16)
  const seq = b.readUInt32LE(up ? 16 : 0)
  const box = cipher(id, key, salt, seq, up)
  try {
    const plain = Buffer.from(box.decrypt(b.subarray(up ? 20 : 4)))
    return { salt, seq, plain }
  } catch {
    throw new A3Error('auth')
  }
}
export function configBytes (cfg) {
  check(cfg && Array.isArray(cfg.minute) && cfg.minute.length <= 4, 'config')
  const b = Buffer.alloc(20)
  check(cfg.count === undefined || cfg.count === cfg.minute.length, 'config')
  b.writeUInt32LE(uint(cfg.version,1), 0)
  b.writeUInt16LE(uint(cfg.sample_s, 10, 3600), 4)
  b.writeUInt16LE(uint(cfg.upload_min, 1, 120), 6)
  b.writeUInt16LE(uint(cfg.dark_s, 15, 3600), 8)
  b[10] = uint(cfg.brightness, 5, 100)
  b[11] = cfg.minute.length
  for (let i = 0; i < cfg.minute.length; ++i) {
    b.writeUInt16LE(uint(cfg.minute[i], i ? cfg.minute[i - 1] + 1 : 0, 1439), 12 + 2 * i)
  }
  return b
}
function readConfig (b) {
  check(b[11] <= 4, 'config')
  const cfg = { version: b.readUInt32LE(), sample_s: b.readUInt16LE(4), upload_min: b.readUInt16LE(6),
    dark_s: b.readUInt16LE(8), brightness: b[10], minute: Array.from({length:b[11]}, (_,i) => b.readUInt16LE(12+i*2)) }
  check(configBytes(cfg).equals(b), 'config')
  return cfg
}
export function encodeDown ({op, expiry = 0, version, config, id, crc, offset}) {
  check(['K','P','L','1','4','C'].includes(op), 'op')
  uint(expiry, op === 'K' || op === 'P' ? 0 : 1)
  const parts = [Buffer.from(op), word(expiry)]
  if (op === 'K') parts.push(word(version))
  if (op === 'C') parts.push(configBytes(config))
  if (op === 'P') parts.push(word(uint(id, 1)), word(crc), word(offset))
  return Buffer.concat(parts)
}
export function parseUp (b) {
  check(Buffer.isBuffer(b))
  if (b[0] === 83) {
    check(b.length === 47 && b[33] <= 7 && b[38] <= 4, 'status')
    return {op:'S', utc:b.readUInt32LE(1), boot:b.readUInt32LE(5), config:readConfig(b.subarray(9,29)),
      request:b.readUInt32LE(29), code:b[33], group:b.readUInt32LE(34), captured:b[38], gpsTask:b.readUInt32LE(39),
      board:b.readUInt16LE(43) ? {mV:b.readUInt16LE(43), mA:b.readInt16LE(45)} : null}
  }
  check(b[0]===74 && b.length>26 && b.length<=194, 'photo')
  const p = { op:'J', id:b.readUInt32LE(1), group:b.readUInt32LE(5), slot:b[9], utc:b.readUInt32LE(10),
    bytes:b.readUInt32LE(14), crc:b.readUInt32LE(18), offset:b.readUInt32LE(22), data:b.subarray(26) }
  check(p.id && p.group && p.slot<=3 && p.bytes<=108*1024 && p.offset+p.data.length<=p.bytes, 'photo')
  return p
}
