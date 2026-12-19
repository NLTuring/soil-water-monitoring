// Offline, public fixtures only. Run with node --permission '--allow-fs-read=*'.
// --c-input reserves stdout for the stdin fixture used by gnss_vectors.cmd.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { configBytes, open, seal } from '../Bridge/codec.mjs'
import { observation } from './gnss_observation.mjs'

assert.equal(process.permission?.has('net'), false, 'require --permission without network access')
assert.equal(process.permission.has('fs.write'), false, 'read-only Node required')
const forC = process.argv[2] === '--c-input'
assert.equal(process.argv.length, forC ? 3 : 2)
const report = forC ? console.error : console.log
const sha = b => hash('sha256', b, 'buffer')
const hex = b => b.toString('hex')
function archive (file, fingerprint) {
  const b = readFileSync(new URL(`../../../../验证记录/${file}`, import.meta.url))
  assert.equal(hex(sha(b)), fingerprint, `fourth-round archive changed: ${file}`)
  return b.toString('utf8')
}
const vectors = JSON.parse(archive('云端_R2_第四次联调_20261216/gnss-wire-vectors.json',
  '462fac0957f45210f8f55dd294c2dbc58b5893eddc5a0a5ab29bdd943b98ed66'))
const deviceLog = archive('A3_R2_第四次联调_20261216/gnss_permit_wire-final.log',
  '07e867c35de16c318e636951e888b234b70077bd0eb2a0cbebb8cf7682c7491d').split(/\r?\n/)
const { station, capture, now, frames, observations, reasons } = vectors
assert.deepEqual([vectors.synthetic, station, vectors.lastFourCodecOnly, capture, now],
  [true, 'ws_dev_demo', true, 1797382800, 1797383000])
const salt = Buffer.from(vectors.salt, 'hex'), epoch = Buffer.alloc(16, 0x11)
assert.equal(vectors.epoch, hex(epoch))
const sequence = (start, length) => Buffer.from(Array.from({ length }, (_, i) => start + i))
const key = sequence(0, 32), challenge = sequence(64, 16)

// Compare all bytes, including absent-slot coordinates and binary zero tails.
const names = ['fix6', 'fix12', 'insufficient5', 'insufficient0', 'timeout', 'gnss_error']
assert.deepEqual(observations.map(x => x.name), names)
for (const [i, x] of observations.entries()) {
  const b = observation(x)
  assert.equal(b.length, 368)
  assert.equal(hex(b), x.preimage, x.name)
  assert.equal(hex(sha(b)), x.sha256, x.name)
  assert.ok(deviceLog.includes(`A3O1 SHA256 ${x.name} ${x.sha256}`))
  assert.equal(x.samples.length, i < 4 ? 12 : 0)
  for (let slot = 1; slot <= 13; slot++) {
    const p = 4 + (slot - 1) * 28, index = slot % 13
    const tag = !index ? [2, 2, 5, 5, 3, 4][i] : i >= 4 ? 0 : slot <= [6, 12, 5, 0][i] ? 2 : 1
    assert.deepEqual([...b.subarray(p, p + 3)], [index, index * 10, tag])
    if (tag !== 2) assert.deepEqual(b.subarray(p + 3, p + 28), Buffer.alloc(25))
  }
  report('PASS A3O1 368 B', x.name, x.sha256)
}
const [fix6, fix12, insufficient5, zero, timeout] = observations
const digest = sha(observation(fix6))
assert.ok(deviceLog.includes(`A3O1 fix6 hex ${fix6.preimage}`))
assert.equal(new Set(observations.map(x => x.sha256)).size, 6)

// Independently assemble the entire trace. Bridge provides only the envelope
// and the common 20-byte config, not its legacy 47-byte status parser.
function u32 (n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const body = (op, ...parts) => Buffer.concat([Buffer.from(op), ...parts.map(p => typeof p === 'number' ? u32(p) : Buffer.from(p))])
function status (echo, query = 0) {
  const b = Buffer.alloc(100)
  b.set(body('S', [1, 15, 0, 1, 3], now, 0x12345678, epoch))
  b.set(configBytes({ version: 7, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, minute: [480, 960] }), 30)
  b.set(u32(query), 50); b[55] = query ? 12 : 0
  if (echo) b.set(challenge, 72)
  b.set(u32(100), 88); b.set(u32(90), 92)
  return b
}
function request (verb, local, n, cmd = 0) {
  const instant = local === 456 // only this synthetic observation is attached to a G
  return body('G', [1, verb, Number(instant), cmd ? 3 : 1], epoch, local, cmd, n,
    instant ? capture : now, instant ? capture : 0, instant ? digest : Buffer.alloc(32))
}
const response = (op, verb, code, local, n, ack, cmd = 0) => body(op, [1, verb, code], local, cmd, n, ack)
const probe = 0xffffffff
const trace = [
  status(false), body('B', [1], challenge, now), status(true), body('K', 2, 7, 0),
  body('V', [1, 1, 3], epoch), body('v', [1, 1, 3], epoch, 3),
  request(1, 457, 0), response('g', 1, 1, 457, 461, 4),
  request(3, 457, 461), response('g', 3, 2, 457, 461, 5),
  request(1, 456, 0), response('g', 1, 1, 456, 462, 6),
  request(3, 456, 462), response('g', 3, 2, 456, 462, 7),
  request(4, 456, 462), response('e', 4, 7, 456, 462, 8),
  body('Q', probe), status(true, probe), body('K', 9, 7, probe),
  request(2, 456, 462), response('g', 2, 2, 456, 462, 10),
  body('C', now + 30, 101, 7, [10, 0, 1, 0, 0xe0, 1, 0xc0, 3, 255, 255, 255, 255]),
  ...['L', '1', '4'].map((op, i) => body(op, now + 30, 102 + i))
]

// g and e are distinct. A failure must echo n, including zero. A known
// number cannot be replaced or treated as an absent record by a reply.
function match (g, upSeq, r) {
  assert.ok(r.length === 20 && r[1] === 1 && r[2] === g[2] && r.readUInt32LE(16) === upSeq &&
    r.subarray(4, 12).equals(g.subarray(21, 29)), 'association')
  const n = r.readUInt32LE(12), known = g.readUInt32LE(29), code = r[3]
  if (r[0] === 0x65) {
    assert.ok(Object.hasOwn(reasons, code) && n === known, 'invalid e')
    return { reason: reasons[code] }
  }
  assert.ok(r[0] === 0x67 && (!known || n === known) && [null, [1, 2, 3], [0, 1, 2, 3], [2], [3]][g[2]].includes(code) &&
    (code === 0 ? !n : code === 3 || n), 'invalid g')
  return { state: code, n }
}
const counters = { up: 0, down: 0 }, opened = new Map(), published = []
assert.equal(frames.length, 25)
assert.equal(trace.length, frames.length)
for (const [i, plain] of trace.entries()) {
  const f = frames[i], op = String.fromCharCode(plain[0]), up = 'SVG'.includes(op)
  const direction = up ? 'up' : 'down', seq = ++counters[direction], label = `${op}#${seq}`
  const m = open(station, key, f.wire, up ? null : salt)
  assert.deepEqual([f.direction, f.seq, f.op, m.seq, m.salt], [direction, seq, op, seq, salt], label)
  assert.deepEqual(m.plain, plain, label)
  assert.equal(hex(m.plain), f.plain_hex, label)
  assert.equal(seal(station, key, salt, seq, plain, up), f.wire, label)
  assert.equal(f.bytes, Buffer.byteLength(f.wire), label)
  assert.ok(f.bytes <= (up ? 320 : 63))
  const raw = Buffer.from(f.wire.slice(3), 'base64url')
  raw[raw.length - 1] ^= 1
  assert.throws(() => open(station, key, 'A3.' + raw.toString('base64url'), up ? null : salt), { code: 'auth' })
  assert.throws(() => open('ws_demo_other', key, f.wire, up ? null : salt), { code: 'auth' })
  assert.throws(() => open(station, key, f.wire, up ? salt : null))
  if (!up) assert.throws(() => open(station, key, f.wire, Buffer.alloc(16, 42)), { code: 'auth' })
  if (['V#3', 'v#3', 'G#6', 'g#6', 'e#8'].includes(label)) {
    assert.ok(deviceLog.includes(`${op} plain ${hex(m.plain)} bytes ${plain.length} wire ${f.bytes}`), label)
    published.push(`${label}=${plain.length}/${f.bytes}`)
  }
  if (op === 'g' || op === 'e') {
    const g = opened.get(`G#${counters.up}`)
    const result = match(g, counters.up, m.plain)
    if (op === 'e') assert.deepEqual(result, { reason: 'TOO_LATE' })
    for (const offset of [0, 1, 2, 4, 8, 16, ...(g.readUInt32LE(29) ? [12] : [])]) {
      const wrong = Buffer.from(m.plain); wrong[offset] ^= 128
      assert.throws(() => match(g, counters.up, wrong), /association|invalid/)
    }
  }
  opened.set(label, m.plain)
}
assert.deepEqual(counters, { up: 10, down: 15 })
assert.ok(deviceLog.includes('PASS shared counters ' + [...opened.keys()].join(' ')))
assert.equal(published.length, 5)
assert.throws(() => match(opened.get('G#10'), 11, opened.get('g#11')), /association/)
assert.throws(() => match(opened.get('G#10'), 10, response('g', 2, 0, 456, 0, 10)), /invalid g/)
assert.throws(() => match(opened.get('G#8'), 8, opened.get('g#6')), /association/)
report('PASS Bridge 25/25 original open + reseal, up=10 down=15, wrong station/direction/salt/tag rejected')
report('PASS public plain/wire bytes', published.join(' '), 'g#11 acknowledges G#10')

// The archive has only e#8. Exercise all 11 mappings on a separate synthetic
// salt, without executing any server or suggesting that it issued these errors.
const extraSalt = sha('StationA3 GNSS offline e examples').subarray(0, 16)
assert.notDeepEqual(extraSalt, salt)
const cases = [
  ['QUERY_FIRST', 1, 456, 462], ['IDENTITY_CONFLICT', 2, 456, 462], ['NUMBER_MISMATCH', 2, 456, 461],
  ['COMMAND_CONFLICT', 1, 463, 0, 105], ['NO_SENT_L', 1, 459, 0, 105], ['NO_GRANT', 3, 460, 463],
  ['TOO_LATE', 4, 456, 462], ['REVIEW', 2, 456, 462], ['EXPIRED', 1, 464, 0, 106],
  ['EXHAUSTED', 1, 465, 0], ['CLOCK', 2, 456, 462]
]
assert.deepEqual(reasons, Object.fromEntries(cases.map(([name], i) => [i + 1, name])))
const synthetic = cases.map(([name, verb, local, n, cmd = 0], i) => {
  const code = i + 1, ack = 20 + code
  assert.ok(deviceLog.some(line => line.startsWith(`PASS e ${code} ${name} `)))
  const g = request(verb, local, n, cmd), e = response('e', verb, code, local, n, ack, cmd)
  const wire = seal(station, key, extraSalt, code, e)
  const m = open(station, key, wire, extraSalt)
  assert.deepEqual([e.length, wire.length, m.seq, m.plain], [20, 57, code, e])
  assert.deepEqual(match(g, ack, m.plain), { reason: name })
  const wrong = Buffer.from(e); wrong[12] ^= 1
  assert.throws(() => match(g, ack, wrong), /invalid e/)
  for (const invalid of [0, 12, 255]) {
    wrong.set(e); wrong[3] = invalid
    assert.throws(() => match(g, ack, wrong), /invalid e/)
  }
  return [hex(e), wire]
})
report('PASS e 11/11 name + code + synthetic 20/57 B, including unknown n=0. Original e#8 only covers 7')

// Incomplete windows cannot be padded, even when the missing row is no_fix.
for (let count = 1; count < 12; count++) {
  assert.throws(() => observation({ samples: fix6.samples.slice(0, count), final: fix6.final }), /INCOMPLETE/)
}
for (const [samples, final, error] of [[[], zero.final, /FINAL_REASON/], [zero.samples, timeout.final, /FINAL_REASON/],
  [insufficient5.samples, fix6.final, /TOO_FEW/], [fix6.samples, zero.final, /FINAL_REASON/], [fix6.samples, null, /INCOMPLETE/]]) {
  assert.throws(() => observation({ samples, final }), error)
}
for (const [patch, error] of [[{ index: 1 }, /SLOT/], [{ elapsed_s: 19 }, /SLOT/],
  [{ utc: fix6.samples[0].utc }, /UTC_ORDER/], [{ utc: '20260229010019' }, /UTC/], [{ event_id: '000001ce-1' }, /FIELDS/]]) {
  const x = structuredClone(fix6); Object.assign(x.samples[1], patch)
  assert.throws(() => observation(x), error)
}
function geometry (longitudes, winner, betterHdop, polar = false) {
  const samples = structuredClone(fix6.samples)
  longitudes.forEach((lon, i) => {
    samples[i].lon_e6 = lon
    if (polar) samples[i].lat_e6 = 90000000
    if (i + 1 === betterHdop) samples[i].hdop_x100 = 80
  })
  const point = ({ index, elapsed_s, ...fix }) => fix
  const final = point(samples[winner - 1])
  assert.equal(observation({ samples, final }).length, 368)
  for (const s of samples.slice(0, 6)) {
    if (s.index !== winner) assert.throws(() => observation({ samples, final: point(s) }), /FINAL_POINT/)
  }
  return { samples, final }
}
const across = [0, 179999999, -179999999, 180000000, -180000000, 179999998]
const edges = [geometry(across, 2), geometry(across, 5, 5),
  geometry([-120000000, -120000000, 0, 0, 120000000, 120000000], 3), geometry(across, 6, 6, true)]
report('PASS unopened vs closed zero, partial 1..11, slot/UTC/final, dateline + HDOP + tied arcs + pole')

// In-memory G2.1 replay only. Numbers beyond 462 are test labels. Identity is
// external to the digest. Never pick an event by arrival order or UTC alone.
const event = n => n.toString(16).padStart(8, '0') + '-1'
function payload (n, row, id = station) {
  const text = JSON.stringify({ v: 1, type: row.index ? 'location_sample' : 'location', device_id: id, event_id: event(n), ...row })
  assert.ok(Buffer.byteLength(text) <= 320)
  return text
}
function rebuild (messages, id, n) {
  const slots = new Map()
  for (const text of messages) {
    const { v, type, device_id, event_id, ...row } = JSON.parse(text)
    if (device_id !== id || event_id !== event(n)) continue
    assert.equal(v, 1)
    assert.equal(type, row.index ? 'location_sample' : 'location')
    const k = row.index ?? 0
    if (slots.has(k)) assert.deepEqual(row, slots.get(k), 'conflicting replay')
    else slots.set(k, row)
  }
  const final = slots.get(0); slots.delete(0)
  return observation({ samples: [...slots.values()].sort((a, b) => a.index - b.index), final })
}
const rows = observations.flatMap(({ samples, final }, i) => [...samples, final].reverse().map(row => payload(462 + i, row)))
assert.equal(rows.length, 54)
const replays = [...rows, ...rows.toReversed()]
assert.equal(fix6.final.utc, fix12.final.utc)
for (const [i, x] of observations.entries()) {
  const b = rebuild(replays, station, 462 + i)
  assert.equal(hex(b), x.preimage)
  assert.equal(hex(sha(b)), x.sha256)
}
// §7.6 fixture expectation only. Different events may share an observation
// second. Preserve the first final on a tie, but rebuild each by its own ID.
const shifted = structuredClone(fix6)
for (const s of [...shifted.samples, shifted.final]) if (s.status === 'fix') s.lat_e6++
const shiftedRows = [...shifted.samples, shifted.final].map(row => payload(480, row))
const firstRows = rows.slice(0, 13)
for (const [first, second, expected] of [[firstRows, shiftedRows, 462], [shiftedRows, firstRows, 480]]) {
  const mixed = [...first, ...second, ...first.toReversed()]
  const finals = mixed.map(text => JSON.parse(text)).filter(r => r.type === 'location' && r.status === 'fix')
  const selected = finals.reduce((best, f) => f.utc > best.utc ? f : best)
  assert.equal(selected.event_id, event(expected))
  assert.deepEqual(rebuild(mixed, station, 480), observation(shifted))
  assert.deepEqual(rebuild(mixed, station, 462), observation(fix6))
}
report('PASS same-second fixture rule: distinct fixes, both arrival orders, first final retained on replay')

const original = opened.get('G#6'), bound = opened.get('G#10')
const boundN = match(original, 6, opened.get('g#6')).n
assert.equal(event(boundN), '000001ce-1')
function reconcile (messages, id, g) {
  assert.ok(id === station && g.subarray(3, 29).equals(original.subarray(3, 29)) && g.readUInt32LE(29) === boundN &&
    g.subarray(33).equals(original.subarray(33)), 'wrong binding')
  const actual = sha(rebuild(messages, id, boundN))
  assert.deepEqual(actual, g.subarray(41), 'observation mismatch')
}
const other = [...fix12.samples, fix12.final].map(row => payload(boundN, row, 'ws_demo_other'))
reconcile([...other, ...replays], station, bound)
assert.equal(hex(sha(rebuild([...replays, ...other], 'ws_demo_other', boundN))), fix12.sha256)
assert.throws(() => reconcile(other, 'ws_demo_other', bound), /wrong binding/)
for (const offset of [3, 4, 5, 21, 25, 29, 33, 37, 41]) {
  const wrong = Buffer.from(bound); wrong[offset] ^= 1
  assert.throws(() => reconcile(replays, station, wrong), /wrong binding/)
}
assert.throws(() => reconcile(rows.slice(1), station, bound), /INCOMPLETE/)
assert.throws(() => reconcile(rows.toSpliced(1, 1), station, bound), /INCOMPLETE/)
const changed = payload(boundN, { ...fix6.samples[3], sats_used: 9 })
assert.throws(() => reconcile([...rows, changed], station, bound), /conflicting replay/)
assert.throws(() => reconcile(rows.toSpliced(rows.indexOf(payload(boundN, fix6.samples[3])), 1, changed), station, bound), /observation mismatch/)
report('PASS G2.1 54 originals + 54 replays, final first + reverse slots, 6/6 reconciled. Same UTC, cross-station, wrong binding, missing/conflicting/changed rows checked')
report('LIMIT offline fixtures only. No cloud code, storage, action execution, delivery proof or hardware')

if (forC) {
  // ASCII lines only: archive salt + 25 plain/wire pairs, extra salt + 11
  // synthetic e pairs, then modem observations and expected G2.1 payloads.
  const lines = [hex(salt), ...frames.flatMap(f => [f.plain_hex, f.wire]), hex(extraSalt), ...synthetic.flat()]
  for (const [i, { samples, final }] of [...observations, ...edges].entries()) {
    const n = 462 + i
    lines.push(event(n).slice(0, 8), samples.length ? 'W' : final.reason === 'timeout' ? 'T' : 'E')
    for (const s of samples) {
      const fields = Array(21).fill('')
      fields[0] = '1'; fields[1] = s.status === 'fix' ? '1' : '0'
      if (s.status === 'fix') {
        fields[2] = s.utc + '.000'; fields[3] = (s.lat_e6 / 1e6).toFixed(6); fields[4] = (s.lon_e6 / 1e6).toFixed(6)
        fields[8] = '3'; fields[10] = (s.hdop_x100 / 100).toFixed(2); fields[15] = String(s.sats_used)
      }
      lines.push(fields.join(','), payload(n, s))
    }
    lines.push(payload(n, final))
  }
  process.stdout.write(lines.join('\n') + '\n')
}
