// Synthetic, fixed inputs. Only use this key and salt for this offline trace.
import { Store } from '../lib/store.js'
import { open, seal, down } from '../lib/a3-codec.js'
import { device, key, options, statusBody, edit } from './r2-fixture.mjs'
import { observation } from './gnss-observation.mjs'
import { op } from './gnss-permit-model.mjs'
import { grantRequest, offer, WireLab, matchExtension, reasons } from './gnss-wire-model.mjs'

export const epoch = '11'.repeat(16), capture = Date.UTC(2026, 11, 16, 1) / 1000, now = capture + 200
export function windowOf (count, reason) {
  const samples = []
  for (let i = 1; i <= (count == null ? 0 : 12); i++) {
    const utc = new Date((capture + i * 10 - 1) * 1000).toISOString().slice(0, 19).replace(/\D/g, '')
    const point = i > count ? { status: 'no_fix' } : { status: 'fix', utc,
      lat_e6: 1230000, lon_e6: -2430000, hdop_x100: 110, sats_used: 8 }
    samples.push({ index: i, elapsed_s: i * 10, ...point })
  }
  const final = count >= 6 ? { ...samples[0] } : { status: 'no_fix', reason: reason ?? 'insufficient_samples' }
  delete final.index; delete final.elapsed_s
  return { samples, final }
}
export const windows = { fix6: windowOf(6), fix12: windowOf(12), insufficient5: windowOf(5),
  insufficient0: windowOf(0), timeout: windowOf(null, 'timeout'), gnss_error: windowOf(null, 'gnss_error') }

export function wireVectors () {
  const observations = Object.entries(windows).map(([name, { samples, final }]) => {
    const { data, digest } = observation(samples, final)
    return { name, samples, final, preimage: data.toString('hex'), sha256: digest.toString('hex') }
  })
  const store = new Store(':memory:')
  try {
    const policy = { migrated: true, peer: true, caps: 3, immediate: true }
    const c = new WireLab(store.db, { ...options, now: () => now * 1000 }, () => policy)
    c.permits.provision(device, epoch, 456, [456, 457, 458, 459, 460])
    const owner = {}, salt = Buffer.from('ac2309ded72f5b021760d5ac3f279114', 'hex')
    c.connect(device, owner)
    const frames = []
    let up = 0
    function note (wire, direction) {
      const { plain, seq } = open(device, key, wire, direction === 'up' ? null : salt)
      frames.push({ direction, seq, op: String.fromCharCode(plain[0]), bytes: wire.length, plain_hex: plain.toString('hex'), wire })
      return plain
    }
    function exchange (body) {
      const encoded = seal(device, key, salt, ++up, body, true)
      note(encoded, 'up')
      const response = c.receive(device, encoded, owner)
      const plain = note(response, 'down')
      if (body[0] !== 83) matchExtension(body, up, plain)
      if (body[0] === 86) c.observeSelection(device, response)
      return plain
    }
    const status = { state_epoch: epoch, utc: now }
    const b = exchange(statusBody(status))
    status.challenge = b.subarray(2, 18).toString('hex')
    exchange(statusBody(status)); exchange(offer(epoch, 3))
    const wait = { epoch, local: 457, requested: now }
    const offline = { epoch, local: 456, requested: capture, captured: capture, digest: Buffer.from(observations[0].sha256, 'hex') }
    exchange(grantRequest(op.reserve, wait)); exchange(grantRequest(op.confirm, { ...wait, n: 461 }))
    exchange(grantRequest(op.reserve, offline))
    const held = { ...offline, n: 462 }
    exchange(grantRequest(op.confirm, held)); exchange(grantRequest(op.cancel, held))
    const q = note(c.next(device), 'down')
    exchange(statusBody({ ...status, command_id: q.readUInt32LE(1), code: 12 }))
    exchange(grantRequest(op.query, held))
    // Codec size/counter exercise, not four concurrent business deliveries.
    for (const [i, operation] of ['C', 'L', '1', '4'].entries()) {
      const args = { ...(operation === 'C' ? edit : {}), op: operation, command_id: 101 + i, expiry: now + 30 }
      note(seal(device, key, salt, frames.at(-1).seq + 1, down(args)), 'down')
    }
    return { synthetic: true, station: device, salt: salt.toString('hex'), epoch, capture, now,
      lastFourCodecOnly: true, reasons: Object.fromEntries(reasons.map((name, i) => [i + 1, name])), observations, frames }
  } finally { store.close() }
}

if (import.meta.main) console.log(JSON.stringify(wireVectors(), null, 2))
