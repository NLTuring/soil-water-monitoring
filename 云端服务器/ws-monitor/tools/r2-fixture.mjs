// Public test values, no real station identity, no imports from Bridge.
import { seal, parseStatus } from '../lib/a3-codec.js'
export const device = 'ws_dev_demo'
export const bytes = (base, n = 16) => Buffer.from(Array.from({ length: n }, (_, i) => base + i))
export const key = bytes(0, 32)
export const epoch = bytes(96).toString('hex')
export const start = 1797341476
export const options = { keyFor: id => id === device ? key : null, now: () => start * 1000, challenge: () => bytes(64) }
export const fixed = [
  'A3.ICEiIyQlJicoKSorLC0uLwEAAACuzbPiTDujnSm_iBuhEw_aDF0PhkiFWrgdhfN27qEQzJ5toudazxXlsDgtD1dclfMDa6AL5WpB3dT_B1GfBLsBvnpObU5aWL65Wcgwo9gwjoQ4J0AmyYNcceWtA1MsmvTqwQ_TO-JPAPomplc2eFKwcgPduw',
  'A3.AQAAABQlGlIJ55R1KERAABJcXYiunB4aLSqPE-JwtE3MaZBrZhxh32F_',
  'A3.AgAAABgFx7_NZeNg2GnV2pV7RTgxz52XdLrZIxc2yV54',
  'A3.AwAAABCCxhv3Q_vNa0ruLhu7ntKQYLc3Jcbqde9A2zjnNFBx_6Xt-slKCSqc',
  'A3.BAAAACbIaJ_ygLcd5zYd3tWLuuyPuQfpRc08OHpjkq5m'
]
export const config = { version: 7, sample_s: 30, upload_min: 20, brightness: 80, dark_s: 120, minute: [480, 960] }
export const edit = { op: 'C', request: 'demo-cfg-01', ttl_s: 300, base_version: 7,
  config: { sample_s: 10, upload_min: 1, minute: [480, 960] } }
export function statusBody (patch = {}) {
  const s = { caps: 15, flags: 3, clock_source: 1, utc: start, boot_id: 0x12345678, state_epoch: epoch,
    command_id: 0, code: 0, reason: 0, last_command_id: 100, uploaded_id: 90, ...patch }
  const b = Buffer.alloc(100)
  const c = { ...config, ...s.config }
  b.write('S'); b[1] = 1; b.writeUInt16LE(s.caps, 2); b[4] = s.clock_source; b[5] = s.flags
  b.writeUInt32LE(s.utc, 6); b.writeUInt32LE(s.boot_id, 10); b.write(s.state_epoch, 14, 16, 'hex')
  b.writeUInt32LE(c.version, 30); b.writeUInt16LE(c.sample_s, 34); b.writeUInt16LE(c.upload_min, 36)
  b.writeUInt16LE(c.dark_s, 38); b[40] = c.brightness; b[41] = c.minute.length
  c.minute.forEach((m, i) => b.writeUInt16LE(m, 42 + i * 2))
  b.writeUInt32LE(s.command_id, 50); b[54] = s.command_op?.charCodeAt(0) ?? 0; b[55] = s.code; b[56] = s.reason
  b.writeUInt32LE(s.task_id ?? 0, 57); b.writeUInt32LE(s.applied_version ?? 0, 61)
  b[65] = s.photo_count ?? 0; b[66] = s.saved_mask ?? 0; b[67] = s.gps_progress ?? 0
  if (s.challenge) b.write(s.challenge, 72, 16, 'hex')
  b.writeUInt32LE(s.last_command_id, 88); b.writeUInt32LE(s.uploaded_id, 92)
  parseStatus(b)
  return b
}
export const up = (salt, seq, patch) => seal(device, key, salt, seq, statusBody(patch), true)
