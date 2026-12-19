// Device-side candidate only. Run with node --permission '--allow-fs-read=*'.
// Synthetic station/key, two in-memory labs. No A3 dispatcher or firmware changes.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { observation, fixKeys, integer } from './gnss_observation.mjs'
import { PermitLab, op, state } from '../../../../云端服务器/ws-monitor/tools/gnss-permit-model.mjs'
import { down, open, parseStatus, seal } from '../../../../云端服务器/ws-monitor/lib/a3-codec.js'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { bytes, device, key, statusBody } from '../../../../云端服务器/ws-monitor/tools/r2-fixture.mjs'

assert.equal(process.permission?.has('net'), false, 'run with --permission and no network permission')
assert.equal(process.permission.has('fs.write'), false)
const MAX = 0xffffffff, epoch = '11'.repeat(16), start = 1797382800, now = start + 200
const check = (ok, reason) => { if (!ok) throw new Error(reason) }
const hex = b => b.toString('hex')
const sha = b => hash('sha256', b, 'buffer')
const point = f => Object.fromEntries(['status', ...fixKeys].map(k => [k, f[k]]))
const failed = reason => ({ status: 'no_fix', reason })
function windowOf (count) {
  const samples = Array.from({ length: 12 }, (_, i) => ({ index: i + 1, elapsed_s: 10 * (i + 1),
    ...(i >= count ? { status: 'no_fix' } : { status: 'fix', lat_e6: 1230000, lon_e6: -2430000,
      utc: new Date((start + 10 * i + 9) * 1000).toISOString().slice(0, 19).replace(/\D/g, ''), hdop_x100: 110, sats_used: 8 }) }))
  return { samples, final: count >= 6 ? point(samples[0]) : failed('insufficient_samples') }
}
const mixed = windowOf(6), frozen = observation(mixed), digest = sha(frozen)
// Fixed peer vectors, not derived from the encoder being checked.
const golden = [
  '41334f31',
  '010a023230323631323136303130303039b0c41200d0ebdaff6e0008',
  '0214023230323631323136303130303139b0c41200d0ebdaff6e0008',
  '031e023230323631323136303130303239b0c41200d0ebdaff6e0008',
  '0428023230323631323136303130303339b0c41200d0ebdaff6e0008',
  '0532023230323631323136303130303439b0c41200d0ebdaff6e0008',
  '063c023230323631323136303130303539b0c41200d0ebdaff6e0008',
  ...['0746', '0850', '095a', '0a64', '0b6e', '0c78'].map(x => x + '01' + '00'.repeat(25)),
  '0000023230323631323136303130303039b0c41200d0ebdaff6e0008'
].join('')
assert.equal(hex(frozen), golden)
const vectors = [
  ['fix6', mixed, '01a36985af1ca4119288aa7c38e3b92ed54794b89955fb81fdcf8a3bb684ec39'],
  ['fix12', windowOf(12), '49684736d4bf5e5f4041dec23657273e52db1007a20df68c41466d83d04e0144'],
  ['insufficient5', windowOf(5), '87590b1732b0877d703d962793d69e26d154c2af671ae5cfff8b3e91996cbff5'],
  ['insufficient0', windowOf(0), 'bd72087ce5b96eb812c991449e77d2a3ba5884d0f4b68c0bf10d28774b3566e2'],
  ['timeout', { samples: [], final: failed('timeout') }, 'ca011bc627b66af08953b3000c19abde54a40f5450d9af6002955d070d52a5aa'],
  ['gnss_error', { samples: [], final: failed('gnss_error') }, 'b030de87fd90ea7e08732410bec6f18cfd36d9af60b8733ec490f271bbbaffdd']
]
console.log('A3O1 fix6 hex', golden)
for (const [label, data, expected] of vectors) {
  assert.equal(hex(sha(observation(data))), expected)
  console.log('A3O1 SHA256', label, expected)
}

// Check boundaries, ties, real point selection and invalid combinations before hashing.
const edges = windowOf(6)
Object.assign(edges.samples[0], { utc: '00010101000000', lat_e6: -90000000, lon_e6: -180000000, hdop_x100: 9990, sats_used: 4 })
Object.assign(edges.samples[5], { utc: '99991231235959', lat_e6: 90000000, lon_e6: 180000000, sats_used: 99 })
Object.assign(edges.samples[1], { utc: '20240229235959', hdop_x100: 1 })
edges.final = point(edges.samples[1])
assert.equal(observation(edges).length, 368)
const dateline = windowOf(6)
for (const [i, x] of [0, 179999999, -179999999, 180000000, -180000000, 179999998].entries()) dateline.samples[i].lon_e6 = x
dateline.final = point(dateline.samples[1])
assert.equal(observation(dateline).length, 368)
const altered = windowOf(6)
altered.samples[3].sats_used++
assert.notDeepEqual(sha(observation(altered)), digest)
for (const change of [
  x => x.samples.pop(), x => { delete x.samples[5] }, x => { x.samples[6].index = 6 }, x => { x.samples[11].elapsed_s = 119 },
  x => { x.samples[1].utc = x.samples[0].utc }, x => { x.samples[3].utc = '20260229010039' },
  x => { x.samples[7].reason = 'timeout' }, x => { x.samples[8].utc = '20261216010129' },
  x => { x.final = point(x.samples[1]) }, x => { x.final.hdop_x100++ }, x => { x.final = failed('insufficient_samples') },
  x => { x.final = failed('timeout') }, x => { x.final = failed('other') }, x => { x.final = null },
  x => { x.samples[0].event_id = '000001ce-1' }, x => { x.samples = [] }, x => { x.samples = windowOf(5).samples }
]) {
  const x = windowOf(6); change(x); assert.throws(() => observation(x), /SLOT|UTC|FIELDS|FINAL|INCOMPLETE|TOO_FEW/)
}
for (const [k, values] of Object.entries({ utc: ['00000101000000', '20261216010060', '20261216010009.0', 20261216010009],
  lat_e6: [-90000001, 90000001, 1.2], lon_e6: [-180000001, 180000001], hdop_x100: [0, 9991], sats_used: [3, 100, '8'] })) {
  for (const v of values) {
    const x = windowOf(6); x.samples[0][k] = v
    assert.throws(() => observation(x), /UTC|FIX_RANGE/)
  }
}
assert.throws(() => observation({ samples: [], final: failed('insufficient_samples') }), /FINAL_REASON/)
assert.throws(() => observation({ samples: [], final: failed(['timeout']) }), /FINAL_REASON/)
assert.throws(() => observation({ samples: windowOf(1).samples, final: failed('gnss_error') }), /FINAL_REASON/)
const reversedKeys = o => Object.fromEntries(Object.entries(o).reverse())
assert.deepEqual(observation({ final: reversedKeys(mixed.final), samples: mixed.samples.map(reversedKeys) }), frozen)
console.log('PASS G2.1 window, quality, UTC, representative, missing/closed and failure consistency')

// Project stored G2.1 fields back onto the same byte contract. The current Store
// validates individual frames only. This post-collection comparison is lab code.
function roundTripStore () {
  const store = new Store(':memory:')
  let frames = 0
  try {
    for (const [i, [, { samples, final }, expected]] of vectors.entries()) {
      const event_id = (462 + i).toString(16).padStart(8, '0') + '-1'
      const record = item => {
        const type = item.index ? 'location_sample' : 'location'
        const payload = JSON.stringify({ v: 1, type, device_id: device, event_id, ...item })
        assert.ok(Buffer.byteLength(payload) <= 320)
        return store.record({ deviceId: device, direction: 'up', clientId: 'fixture', topic: 'lab/up',
          qos: 1, receivedAt: (now + frames) * 1000, dup: false, payload })
      }
      for (const f of [...samples, final]) {
        const result = record(f)
        assert.equal(result.kind, f.index ? 'location_sample' : 'location')
        assert.equal(result.eventId, event_id)
        assert.equal(record(f).kind, result.kind + '_duplicate')
        frames++
      }
      const task = store.latestLocationTask(device)
      assert.equal(task.event_id, event_id)
      assert.equal(task.received_count, samples.length)
      const saved = { samples: task.samples.map(s => ({ index: s.index, elapsed_s: s.elapsed_s,
        ...(s.status === 'fix' ? point(s) : { status: s.status }) })),
      final: task.final.status === 'fix' ? point(task.final) : failed(task.final.reason) }
      assert.equal(hex(sha(observation(saved))), expected)
      if (!i) {
        assert.equal(record({ ...samples[6], reason: 'timeout' }), 'raw')
        assert.equal(record({ ...final, n: 462 }), 'raw')
        assert.equal(record({ ...samples[3], sats_used: 9 }), 'location_sample_conflict')
      }
    }
    assert.equal(frames, 54)
    console.log('PASS Store 54 originals + 54 duplicates, 6 reconstructed digests, extra fields/conflict blocked')
  } finally { store.close() }
}

// Unchanged G v1. UTC fields in this header are uint32 Unix seconds. Waiting
// jobs never put a later observation in G. Immediate capture is local opt-in.
const wait = { local: 457, requested: now }
const offline = { local: 456, requested: start, capture: { trusted: true, at: start, data: mixed, digest } }
function request (verb, { local, requested, cmd = 0, n = 0, capture }) {
  check(Object.values(op).includes(verb) && integer(local, 1, MAX - 1) && integer(requested, 0, MAX) &&
    integer(cmd, 0, MAX) && integer(n, verb === op.confirm ? 1 : 0, MAX), 'G_FIELDS')
  const b = Buffer.alloc(73)
  b.set([0x47, 1, verb, capture ? 1 : 0, cmd ? 3 : 1]); b.write(epoch, 5, 'hex')
  for (const [i, v] of [local, cmd, n, requested].entries()) b.writeUInt32LE(v, 21 + i * 4)
  if (capture) {
    check(!cmd && capture.trusted === true && integer(capture.at, 1, MAX), 'CAPTURE')
    const actual = sha(observation(capture.data))
    check(actual.equals(capture.digest) && actual.some(Boolean), 'DIGEST')
    b.writeUInt32LE(capture.at, 37); b.set(actual, 41)
  }
  return b
}

// Independent failure frame e, NOT a fifth state of g. Only for an authenticated,
// negotiated, well-formed G. Echo the request's n (even zero), never a suggested n.
// Malformed, uncorrelated, unknown, stale and unauthenticated input cannot grant.
const errors = {
  QUERY_FIRST:       [1, 'QUERY_ORIGINAL'],
  IDENTITY_CONFLICT: [2, 'HOLD_REVIEW'],
  NUMBER_MISMATCH:   [3, 'HOLD_REVIEW'],
  COMMAND_CONFLICT:  [4, 'HOLD_REVIEW'],
  NO_SENT_L:         [5, 'HOLD_REVIEW'],
  NO_GRANT:          [6, 'HOLD_QUERY'],
  TOO_LATE:          [7, 'NO_CANCEL_QUERY'],
  REVIEW:            [8, 'HOLD_REVIEW'],
  EXPIRED:           [9, 'NO_NEW_ADMISSION'],
  EXHAUSTED:        [10, 'STOP_ALLOCATION'],
  CLOCK:            [11, 'WAIT_CLOCK_QUERY']
}
function refusal (reason, g, seq) {
  if (!Object.hasOwn(errors, reason)) throw new Error(reason)
  const b = Buffer.alloc(20)
  b.set([0x65, 1, g[2], errors[reason][0]])
  g.copy(b, 4, 21, 33); b.writeUInt32LE(seq, 16)
  return b
}
function match (reply, g, seq) {
  check(reply.length === 20 && reply[1] === 1 && reply[2] === g[2] && reply.readUInt32LE(16) === seq &&
    reply.subarray(4, 12).equals(g.subarray(21, 29)), 'STALE')
  const code = reply[3], n = reply.readUInt32LE(12), known = g.readUInt32LE(29)
  if (reply[0] === 0x65) {
    const entry = Object.entries(errors).find(([, spec]) => spec[0] === code)
    check(entry && n === known, 'BAD_ERROR')
    return { reason: entry[0], action: entry[1][1] } // never overwrite a grant on error
  }
  check(reply[0] === 0x67 && (!known || known === n), 'BAD_GRANT')
  const allowed = { [op.reserve]: [1, 2, 3], [op.query]: [0, 1, 2, 3], [op.confirm]: [2], [op.cancel]: [3] }
  check(allowed[g[2]].includes(code) && (code === state.absent ? !n : code === state.cancelled || n) &&
    (g[2] !== op.confirm || known), 'BAD_GRANT')
  return { status: code, n }
}

// Dedicated V/v after S/B/S/K, enabled only on explicitly migrated, inventoried
// peers. Byte 1 negotiation version 1, byte 2 suite 1, byte 3 bit0 G/g+e required,
// bit1 optional A3O1. Bytes 4..19 epoch, v adds ack_up_seq u32le at 20.
function negotiateReply (offer, available, seq) {
  check(offer.length === 20 && offer[0] === 0x56 && offer[1] === 1 && offer[2] === 1 &&
    [1, 3].includes(offer[3]) && [1, 3].includes(available) && offer.toString('hex', 4) === epoch, 'NO_SUITE')
  const v = Buffer.alloc(24)
  v.set(offer); v[0] = 0x76; v[3] &= available; v.writeUInt32LE(seq, 20)
  return v
}
function selected (v, offer, seq) {
  check(v.length === 24 && v[0] === 0x76 && v[1] === 1 && v[2] === 1 && [1, 3].includes(v[3]) &&
    !(v[3] & ~offer[3]) && v.toString('hex', 4, 20) === epoch && v.readUInt32LE(20) === seq, 'NO_SUITE')
  return v[3]
}

// Exercise real seal/open with a single counter per direction, across types. This
// harness replaces dispatch, not the codecs. PermitLab alone cannot enforce S/V seq.
let sessionId = 0
const sizes = new Map(), seenErrors = new Set()
class Link {
  constructor (lab, policy = 'migrated') {
    this.lab = lab; this.policy = policy; this.salt = bytes(120 + ++sessionId)
    this.peer = lab.connect(device, epoch, false)
    this.up = this.dn = this.rxUp = this.rxDn = this.features = 0
    this.trace = []
  }
  receive (wire, up) {
    const m = open(device, key, wire, up ? null : this.salt)
    const counter = up ? 'rxUp' : 'rxDn'
    check(m.salt.equals(this.salt) && m.seq > this[counter], 'STALE_FRAME')
    this[counter] = m.seq
    return m
  }
  send (body, up = false) {
    check(this.up < MAX && this.dn < MAX, 'NEW_SALT')
    const seq = up ? ++this.up : ++this.dn
    const wire = seal(device, key, this.salt, seq, body, up)
    assert.ok(wire.length <= (up ? 320 : 63))
    const m = this.receive(wire, up)
    assert.deepEqual(m.plain, body); assert.equal(m.seq, seq)
    const tag = String.fromCharCode(body[0])
    sizes.set(tag, `${body.length}/${wire.length}`)
    this.trace.push(`${tag}#${seq}`)
    return { ...m, wire }
  }
  handshake () {
    const challenge = bytes(64)
    const s = () => statusBody({ state_epoch: epoch, utc: now, challenge: this.up ? hex(challenge) : null })
    parseStatus(this.send(s(), true).plain)
    const b = this.send(down({ op: 'B', challenge, server_utc: now })).plain
    const echo = this.send(s(), true)
    const status = parseStatus(echo.plain)
    assert.equal(status.challenge, b.toString('hex', 2, 18))
    const k = this.send(down({ op: 'K', ack_up_seq: echo.seq, actual_version: status.config.version, command_id: 0 })).plain
    this.ready = k.readUInt32LE(1) === echo.seq && k.readUInt32LE(5) === status.config.version && !k.readUInt32LE(9)
  }
  negotiate (offered = 1, available = 1) {
    check(this.policy === 'migrated' && this.ready && !this.features && [1, 3].includes(offered), 'NO_OFFER')
    const offer = this.send(Buffer.concat([Buffer.of(0x56, 1, 1, offered), Buffer.from(epoch, 'hex')]), true)
    if (!available) return // no v: remain blocked, never switch to the legacy allocator
    const v = this.send(negotiateReply(offer.plain, available, offer.seq))
    this.features = selected(v.plain, offer.plain, offer.seq)
    this.peer.negotiated = true
    return { offer, v }
  }
  exchange (verb, job, at = now) {
    check(this.features & 1 && (!job.capture || this.features & 2), 'NO_PERMIT')
    const g = this.send(request(verb, job), true)
    let answer
    try { answer = this.lab.exchange(this.peer, g.seq, g.plain, at) } catch (err) {
      answer = refusal(err.message, g.plain, g.seq)
    }
    const reply = this.send(answer)
    this.cache = { request: g.wire, reply: reply.wire }
    const result = match(reply.plain, g.plain, g.seq)
    if (result.reason) seenErrors.add(result.reason)
    return { g, reply, result }
  }
  // As in rc1, only the last identical uplink on the active session may
  // replay an already sealed answer. No new seq, seal or ledger transaction.
  redeliver (wire) {
    check(this.lab.links.get(device) === this.peer && this.cache?.request === wire &&
      open(device, key, wire).seq === this.rxUp, 'STALE_FRAME')
    return this.cache.reply
  }
}

const lab = new PermitLab()
try {
  lab.provision(device, epoch, 456, [456, 457, 458, 459, 460])
  for (const policy of ['legacy', 'unreviewed', 'migrated_old_peer']) {
    const old = new Link(lab, policy); old.handshake()
    assert.throws(() => old.negotiate(), /NO_OFFER/)
    assert.throws(() => old.exchange(op.reserve, wait), /NO_PERMIT/)
    assert.throws(() => lab.exchange(old.peer, 3, request(op.reserve, wait), now), /NO_SESSION/)
    assert.equal(old.trace.join(' '), 'S#1 B#1 S#2 K#2')
  }
  const lost = new Link(lab)
  assert.throws(() => lost.negotiate(), /NO_OFFER/)
  lost.handshake()
  assert.throws(() => lost.negotiate(0x40, 1), /NO_OFFER/)
  lost.negotiate(3, 0)
  assert.throws(() => lost.exchange(op.reserve, wait), /NO_PERMIT/)
  const minimal = new Link(lab); minimal.handshake()
  const minimalOffer = minimal.negotiate(3, 1)
  assert.equal(minimal.features, 1)
  assert.throws(() => minimal.exchange(op.reserve, offline), /NO_PERMIT/)
  assert.equal(lab.get('SELECT count(*) c FROM grants').c, 0)
  const link = new Link(lab); link.handshake()
  const { offer, v } = link.negotiate(3, 3)
  assert.equal(hex(v.plain), '76010103' + epoch + '03000000')
  assert.throws(() => parseStatus(offer.plain))
  assert.throws(() => statusBody({ caps: 0x40 }))
  const reserved = statusBody(); reserved[96] = 1; assert.throws(() => parseStatus(reserved))
  for (const i of [0, 1, 2, 3, 4, 20]) {
    const bad = Buffer.from(v.plain); bad[i] ^= 1
    assert.throws(() => selected(bad, offer.plain, offer.seq), /NO_SUITE/)
  }
  const noOptIn = Buffer.from(offer.plain); noOptIn[3] = 1
  assert.throws(() => selected(v.plain, noOptIn, offer.seq), /NO_SUITE/)
  assert.throws(() => negotiateReply(offer.plain, 5, offer.seq), /NO_SUITE/)
  assert.throws(() => link.receive(minimalOffer.v.wire, false), /A3_AUTH/)
  const granted = link.exchange(op.reserve, wait)
  assert.deepEqual(granted.result, { status: state.reserved, n: 461 })
  assert.equal(hex(granted.g.plain), '4701010001' + epoch + 'c9010000000000000000000058e3216b' + '00'.repeat(36))
  assert.throws(() => parseStatus(granted.g.plain))
  assert.deepEqual(link.exchange(op.confirm, { ...wait, n: 461 }).result, { status: state.bound, n: 461 })
  const grant = link.exchange(op.reserve, offline)
  assert.equal(hex(grant.g.plain), '4701010101' + epoch + 'c8010000000000000000000090e2216b90e2216b' + hex(digest))
  assert.equal(hex(grant.reply.plain), '67010101c801000000000000ce01000006000000')
  assert.equal(link.redeliver(grant.g.wire), grant.reply.wire)
  assert.deepEqual([link.up, link.dn, link.peer.seq], [6, 6, 6])
  assert.throws(() => link.redeliver(granted.g.wire), /STALE_FRAME/)
  const held = { ...offline, n: 462 }
  assert.deepEqual(link.exchange(op.confirm, held).result, { status: state.bound, n: 462 })
  const error = link.exchange(op.cancel, held)
  assert.equal(hex(error.reply.plain), '65010407c801000000000000ce01000008000000')
  assert.equal(link.redeliver(error.g.wire), error.reply.wire)
  assert.deepEqual(error.result, { reason: 'TOO_LATE', action: 'NO_CANCEL_QUERY' })
  for (const [label, packet] of [['V', offer], ['v', v], ['G', grant.g], ['g', grant.reply], ['e', error.reply]]) {
    console.log(label, 'plain', hex(packet.plain), 'bytes', packet.plain.length, 'wire', packet.wire.length)
  }
  for (const i of [0, 1, 2, 3, 4, 8, 12, 16]) {
    const bad = Buffer.from(error.reply.plain); bad[i] ^= 0x80
    assert.throws(() => match(bad, error.g.plain, error.g.seq), /STALE|BAD/)
  }
  assert.throws(() => match(grant.reply.plain, error.g.plain, error.g.seq), /STALE/)
  const bogus = Buffer.from(grant.reply.plain); bogus.fill(0, 12, 16)
  assert.throws(() => match(bogus, grant.g.plain, grant.g.seq), /BAD_GRANT/)
  assert.throws(() => link.receive(error.reply.wire, false), /STALE_FRAME/)
  assert.throws(() => link.receive(grant.g.wire, true), /STALE_FRAME/)
  assert.throws(() => open('other_fixture', key, grant.g.wire), /A3_AUTH/)
  for (const invalid of ['NO_SESSION', 'SEQUENCE', 'G_FORMAT', 'G_IDENTITY', 'G_OBSERVATION', 'UNKNOWN']) {
    assert.throws(() => refusal(invalid, grant.g.plain, grant.g.seq), { message: invalid })
  }
  link.send(down({ op: 'Q', command_id: 0 }))
  const s = link.send(statusBody({ state_epoch: epoch, challenge: hex(bytes(64)), utc: now }), true)
  link.send(down({ op: 'K', ack_up_seq: s.seq, actual_version: parseStatus(s.plain).config.version, command_id: 0 }))
  const query = link.exchange(op.query, held)
  assert.equal(query.reply.plain.readUInt32LE(16), 10); assert.equal(query.reply.seq, 11)
  assert.deepEqual(query.result, { status: state.bound, n: 462 })
  const absent = Buffer.from(query.reply.plain); absent[3] = state.absent; absent.fill(0, 12, 16)
  assert.throws(() => match(absent, query.g.plain, query.g.seq), /BAD_GRANT/)
  const wrong = Buffer.from(query.reply.plain); wrong.writeUInt32LE(463, 12)
  assert.throws(() => match(wrong, query.g.plain, query.g.seq), /BAD_GRANT/)
  assert.throws(() => match(error.reply.plain, query.g.plain, query.g.seq), /STALE/)
  // Codec-only downlink size/sequence probes. No dispatch, command execution or admission.
  for (const action of ['C', 'L', '1', '4']) link.send(down({ op: action, command_id: 100 + link.dn,
    expiry: now + 30, base_version: 7, config: { sample_s: 30, upload_min: 20, minute: [] } }))
  assert.equal(link.trace.join(' '), 'S#1 B#1 S#2 K#2 V#3 v#3 G#4 g#4 G#5 g#5 G#6 g#6 G#7 g#7 G#8 e#8 Q#9 S#9 K#10 G#10 g#11 C#12 L#13 1#14 4#15')
  console.log('PASS shared counters', link.trace.join(' '))
  for (const [tag, expected] of Object.entries({ S: '100/185', C: '25/63', V: '20/78', v: '24/62', G: '73/149', g: '20/57', e: '20/57' })) {
    assert.equal(sizes.get(tag), expected)
  }
  console.log('PASS A3 plain/wire bytes', Object.fromEntries(sizes))
  assert.equal(link.send(Buffer.alloc(200), true).wire.length, 318)
  assert.throws(() => link.send(Buffer.alloc(26)), { code: 'BAD_ARGUMENT' })
  assert.throws(() => link.send(Buffer.alloc(201), true), { code: 'BAD_ARGUMENT' })
  assert.throws(() => open(device, key, 'A3.' + 'x'.repeat(61), link.salt))
  link.up = MAX; assert.throws(() => link.send(grant.g.plain, true), /NEW_SALT/)
  const next = new Link(lab); next.handshake()
  assert.throws(() => next.exchange(op.query, held), /NO_PERMIT/)
  assert.throws(() => next.receive(query.reply.wire, false), /A3_AUTH/)
  assert.throws(() => next.receive(offer.wire, true), /STALE_FRAME/)
  assert.throws(() => link.redeliver(query.g.wire), /STALE_FRAME/)
  next.negotiate(3, 3)
  const expectError = (verb, job, reason, at) => {
    const r = next.exchange(verb, job, at)
    assert.deepEqual(r.result, { reason, action: errors[reason][1] })
    assert.equal(r.reply.plain[0], 0x65); assert.equal(r.reply.plain[3], errors[reason][0])
  }
  expectError(op.reserve, held, 'QUERY_FIRST')
  assert.deepEqual(next.exchange(op.query, held).result, { status: state.bound, n: 462 })
  expectError(op.query, { ...held, n: 461 }, 'NUMBER_MISMATCH')
  expectError(op.query, { ...held, requested: now }, 'IDENTITY_CONFLICT')
  expectError(op.query, { ...held, capture: { ...held.capture, data: altered, digest: sha(observation(altered)) } }, 'IDENTITY_CONFLICT')
  expectError(op.query, held, 'CLOCK', 0)
  lab.run('UPDATE station SET reviewed=0'); expectError(op.query, held, 'REVIEW'); lab.run('UPDATE station SET reviewed=1')
  for (const patch of [{ trusted: false }, { at: 0 }, { at: MAX + 1 }]) {
    assert.throws(() => request(op.reserve, { ...offline, capture: { ...offline.capture, ...patch } }), /CAPTURE/)
  }
  assert.throws(() => request(op.reserve, { ...offline, cmd: 105 }), /CAPTURE/)
  assert.throws(() => request(op.reserve, { ...offline, capture: { ...offline.capture, data: altered } }), /DIGEST/)
  assert.throws(() => request(op.reserve, { ...wait, local: MAX }), /G_FIELDS/)
  const empty = { ...wait, local: 458 }
  assert.deepEqual(next.exchange(op.query, empty).result, { status: state.absent, n: 0 })
  assert.deepEqual(next.exchange(op.cancel, empty).result, { status: state.cancelled, n: 0 })
  assert.throws(() => request(op.confirm, empty), /G_FIELDS/)
  const cancelling = { ...wait, local: 460 }
  const beforeCancel = next.exchange(op.reserve, cancelling)
  const known = { ...cancelling, n: beforeCancel.result.n }
  const cancelled = next.exchange(op.cancel, known)
  assert.deepEqual(cancelled.result, { status: state.cancelled, n: 463 })
  assert.throws(() => match(beforeCancel.reply.plain, cancelled.g.plain, cancelled.g.seq), /STALE/)
  expectError(op.confirm, known, 'NO_GRANT')
  const remote = { ...wait, local: 459, cmd: 105 }
  expectError(op.reserve, remote, 'NO_SENT_L')
  lab.sentL(device, epoch, 105, now + 30); lab.sentL(device, epoch, 106, now + 30)
  assert.equal(next.exchange(op.reserve, remote).result.n, 464)
  expectError(op.reserve, { ...remote, local: 463 }, 'COMMAND_CONFLICT')
  expectError(op.reserve, { ...remote, local: 464, cmd: 106 }, 'EXPIRED', now + 30)
  lab.run('UPDATE station SET cursor=?', MAX)
  assert.equal(next.exchange(op.reserve, { ...wait, local: 461 }).result.n, MAX)
  expectError(op.reserve, { ...wait, local: 462 }, 'EXHAUSTED')
  assert.deepEqual(next.exchange(op.query, held).result, { status: state.bound, n: 462 })
  assert.deepEqual([...seenErrors].sort(), Object.keys(errors).sort())
  next.dn = MAX; assert.throws(() => next.send(query.reply.plain), /NEW_SALT/)
  console.log('PASS legacy, no v, opt-in, new salt, stale/wrong replies and size guards')
  for (const [name, [code, action]] of Object.entries(errors)) console.log('PASS e', code, name, action)
  roundTripStore()
  console.log('LIMIT candidate bytes only, simulated negotiation and error routing, no deployed allocator, persistence or L admission')
} finally { lab.close() }
