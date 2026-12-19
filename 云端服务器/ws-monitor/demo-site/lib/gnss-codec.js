// Control extensions share the authenticated rc1 envelope and its two counters.
import { hash } from 'node:crypto'
import { uint } from './a3-codec.js'

export const op = Object.freeze({ reserve: 1, query: 2, confirm: 3, cancel: 4 })
export const state = Object.freeze({ absent: 0, reserved: 1, bound: 2, cancelled: 3 })
export const reasons = Object.freeze(['QUERY_FIRST', 'IDENTITY_CONFLICT', 'NUMBER_MISMATCH',
  'COMMAND_CONFLICT', 'NO_SENT_L', 'NO_GRANT', 'TOO_LATE', 'REVIEW', 'EXPIRED', 'EXHAUSTED', 'CLOCK'])
export const selectionWindowMs = 10000
const check = (ok, why) => { if (!ok) throw new Error(why) }
export const validMask = caps => caps === 1 || caps === 3

export function offer (epoch, caps) {
  check(validMask(caps) && typeof epoch === 'string' && /^[a-f0-9]{32}$/.test(epoch) && !/^0+$/.test(epoch), 'OFFER')
  return Buffer.concat([Buffer.of(86, 1, 1, caps), Buffer.from(epoch, 'hex')])
}
export function selectionReply (epoch, selected, up) {
  const b = Buffer.alloc(24)
  b.set(offer(epoch, selected)); b[0] = 118
  b.writeUInt32LE(uint(up, 1), 20)
  return b
}
export function selection (epoch, available, body, seq) {
  check(validMask(available) && body.equals(offer(epoch, body[3])), 'NO_SUITE')
  return selectionReply(epoch, available & body[3], seq)
}
export function confirmation (epoch, selected, offerUp, selectionDown) {
  const b = Buffer.alloc(28)
  b.set(offer(epoch, selected))
  b.writeUInt32LE(uint(offerUp, 1), 20)
  b.writeUInt32LE(uint(selectionDown, 1), 24)
  return b
}

export function parseGrantRequest (b) {
  check(Buffer.isBuffer(b) && b.length === 73 && b[0] === 71 && b[1] === 1, 'G_FORMAT')
  const verb = b[2], mode = b[3], source = b[4], epoch = b.toString('hex', 5, 21)
  const local = b.readUInt32LE(21), cmd = b.readUInt32LE(25), n = b.readUInt32LE(29)
  const captured = b.readUInt32LE(37), digest = b.subarray(41).some(Boolean)
  check(Object.values(op).includes(verb) && [0, 1].includes(mode) && [1, 2, 3].includes(source), 'G_FORMAT')
  check(local && local < 0xffffffff && !/^0+$/.test(epoch) && (source === 3 ? cmd && !mode : !cmd), 'G_IDENTITY')
  check(mode ? source === 1 && captured && digest : !captured && !digest, 'G_OBSERVATION')
  // Only the verb and the possibly unknown number may change during recovery.
  const fingerprint = hash('sha256', Buffer.concat([b.subarray(0, 2), b.subarray(3, 29), b.subarray(33)]))
  return { verb, epoch, local, cmd, n, mode, source, fingerprint }
}

function encodeGrant (req, seq, type, code, n) {
  const b = Buffer.alloc(20)
  b.set([type, 1, req.verb, code])
  b.writeUInt32LE(req.local, 4); b.writeUInt32LE(req.cmd, 8)
  b.writeUInt32LE(n, 12); b.writeUInt32LE(uint(seq, 1), 16)
  return b
}
export function grantReply (req, grant, seq) {
  return encodeGrant(req, seq, 103, grant?.status ?? state.absent, grant?.n ?? 0)
}
export function errorReply (reason, req, seq) {
  const code = reasons.indexOf(reason) + 1
  check(code > 0, 'UNMAPPED_ERROR')
  return encodeGrant(req, seq, 101, code, req.n)
}
