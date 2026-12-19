// Offline reconstruction of the public trace. No imports from the cloud.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { configBytes, open, seal } from '../../Bridge/codec.mjs'

assert.equal(process.permission?.has('net'), false, 'run node --permission without networking')
assert.equal(process.permission.has('fs.write'), false, 'require read-only Node')
const data = readFileSync(new URL('../../../../../验证记录/云端_R2_第五次联调_20261216/gnss-selection-vectors.json', import.meta.url))
const digest = hash('sha256', data)
assert.equal(digest, 'b02f7a9399d4af95b1a50e6907ba9ec56c7c6b2e050e3a7bc40a6961c9626750')
const trace = JSON.parse(data)
const station = 'ws_dev_demo', key = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
const salts = ['926597872fc3fe102ab91263668abc05', '29120b28b78333f9db7f026c76d564d5'].map(h => Buffer.from(h, 'hex'))
const epoch = Buffer.alloc(16, 0x11), challenge = Buffer.from(Array.from({ length: 16 }, (_, i) => 64 + i))
const utc = 1797383000, cmd = 105, local = 459, n = 464, probe = 0xffffffff
assert.deepEqual([trace.synthetic, trace.transport, trace.timing, trace.station, trace.epoch],
  [true, 'in-process', 'logical test clock', station, epoch.toString('hex')])
assert.deepEqual([trace.start, trace.command, trace.expiry, trace.local, trace.permit], [utc, cmd, utc + 30, local, n])
assert.deepEqual([trace.starts, trace.audit.sent, trace.audit.accepted, trace.audit.interrupted, trace.audit.selection_confirmed],
  [1, 1, 1, 1, 2]) // archive metadata only
console.log('PASS synthetic selection trace SHA-256', digest, 'station', station)

// Generate expected plaintext solely from the common interface and test scenario.
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b }
const packet = (op, ...fields) => Buffer.concat([Buffer.from(op), ...fields.map(b => typeof b === 'number' ? u32(b) : Buffer.from(b))])
const config = configBytes({ version: 7, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, minute: [480, 960] })
function status (boot, delta, id = 0, code = 0, high = 104, echo = true) {
  const task = code === 1 || code === 7
  const b = Buffer.alloc(100)
  b.set(packet('S', [1, 15, 0, 1, 3], utc + delta, boot, epoch, config, id,
    [task ? 'L'.charCodeAt(0) : 0, code, code === 7 ? 10 : 0], task ? n : 0))
  if (echo) b.set(challenge, 72)
  b.set(u32(high), 88)
  b.set(u32(90), 92)
  return b
}
const k = (seq, id = 0) => packet('K', seq, 7, id)
const hello = (boot, delta) => [
  status(boot, delta, 0, 0, 104, false), packet('B', [1], challenge, utc + delta),
  status(boot, delta), k(2)
]
const offer = (...refs) => packet('V', [1, 1, 3], epoch, ...refs)
const choice = seq => packet('v', [1, 1, 3], epoch, seq)
const request = op => packet('G', [1, op, 0, 3], epoch, local, cmd, op === 1 ? 0 : n, utc, 0, Buffer.alloc(32))
const grant = (op, seq) => packet('g', [1, op, op === 1 ? 1 : 2], local, cmd, n, seq)
const sessions = [
  [
    ...hello(1, 0), offer(), choice(3), packet('Q', probe), status(1, 0, probe, 12), k(4, probe),
    offer(3, 3), choice(5), packet('L', utc + 30, cmd), offer(3, 3), choice(6),
    request(1), grant(1, 7), request(3), grant(3, 8), packet('Q', cmd), status(1, 10, cmd, 12), k(9, cmd)
  ],
  [
    ...hello(2, 10), packet('Q', cmd), status(2, 10, cmd, 12), k(3, cmd),
    offer(), choice(4), offer(4, 5), choice(5), request(2), grant(2, 6),
    status(2, 10, cmd, 1, cmd), k(7, cmd), status(2, 10, cmd, 7, cmd), k(8, cmd),
    packet('Q', 0), status(2, 11, 0, 0, cmd), k(9)
  ]
]

// Check the envelope, AAD, and each byte position including salt, seq, body and tag.
// Change no plaintext and never issue a different plaintext under a reused nonce.
let mutations = 0
function rejectAltered (wire, salt, up) {
  const side = up ? null : salt
  assert.throws(() => open('ws_alt_demo', key, wire, side), { code: 'auth' })
  assert.throws(() => open(station, Buffer.alloc(32, 42), wire, side), { code: 'auth' })
  assert.throws(() => open(station, key, wire, up ? salt : null))
  if (!up) assert.throws(() => open(station, key, wire, salt === salts[0] ? salts[1] : salts[0]), { code: 'auth' })
  const raw = Buffer.from(wire.slice(3), 'base64url')
  // Reflect the frame with the other direction's header shape, keeping seq and tag intact.
  const reflected = up ? raw.subarray(16) : Buffer.concat([salt, raw])
  assert.throws(() => open(station, key, 'A3.' + reflected.toString('base64url'), up ? salt : null),
    { code: up && reflected.length > 45 ? 'format' : 'auth' })
  for (let j = 0; j < raw.length; ++j) {
    raw[j] ^= 0x80
    assert.throws(() => open(station, key, 'A3.' + raw.toString('base64url'), side), { code: 'auth' })
    raw[j] ^= 0x80
    ++mutations
  }
}

assert.equal(trace.frames.length, 41)
let row = 0
const delivered = new Map()
for (const [index, expected] of sessions.entries()) {
  const salt = salts[index], seqs = { up: 0, down: 0 }, labels = []
  for (const plain of expected) {
    const f = trace.frames[row++], op = String.fromCharCode(plain[0]), up = 'SVG'.includes(op)
    const direction = up ? 'up' : 'down', seq = ++seqs[direction]
    const elapsed = row <= 12 ? 0 : row <= 18 ? 701 : row <= 38 ? 10701 : 11501
    const label = '#' + row + ' ' + op + '/' + seq
    assert.deepEqual([f.salt, f.direction, f.seq, f.elapsed_ms, f.lost, f.op],
      [salt.toString('hex'), direction, seq, elapsed, row === 11, op], label)
    const m = open(station, key, f.wire, up ? null : salt)
    assert.deepEqual(m, { salt, seq, plain }, label)
    assert.equal(plain.toString('hex'), f.plain_hex, label)
    assert.equal(seal(station, key, salt, seq, plain, up), f.wire, label)
    assert.equal(Buffer.byteLength(f.wire), f.bytes, label)
    assert.ok(f.bytes <= (up ? 320 : 63), label)
    rejectAltered(f.wire, salt, up)
    labels.push(op + seq + (f.lost ? '(lost)' : ''))
    if (!f.lost) delivered.set(row, m)
  }
  assert.deepEqual(seqs, { up: 9, down: 12 - index })
  console.log('PASS boot', index + 1, 'salt', salt.toString('hex'), 'up', seqs.up, 'down', seqs.down, labels.join(' '))
}
assert.equal(row, 41)
assert.equal(delivered.size, 40)
assert.ok(!delivered.has(11))
console.log('PASS JS 41/41 independent plaintext + authenticated open + reseal, 18 up 23 down, 40 delivered')
console.log('PASS JS wrong station/key/direction, reflected header, cross-session downlink and', mutations, 'single-byte corruptions rejected')

// Check the association independently from authentication. A valid signature
// on a different request or session is not enough. Frame 11 is never delivered.
function matches (sent, received) {
  const a = delivered.get(sent), b = delivered.get(received)
  if (!a || !b || sent >= received || !a.salt.equals(b.salt)) return false
  const p = a.plain, q = b.plain, op = String.fromCharCode(q[0])
  switch (String.fromCharCode(p[0])) {
    case 'V':
      return op === 'v' && q.length === 24 && q.readUInt32LE(20) === a.seq && q.subarray(1, 20).equals(p.subarray(1, 20))
    case 'S':
      return op === 'K' && q.length === 13 && q.readUInt32LE(1) === a.seq &&
        q.readUInt32LE(5) === p.readUInt32LE(30) && q.readUInt32LE(9) === p.readUInt32LE(50)
    case 'G':
      return op === 'g' && q.length === 20 && q[1] === p[1] && q[2] === p[2] && q[3] === (p[2] === 1 ? 1 : 2) &&
        q.subarray(4, 12).equals(p.subarray(21, 29)) && q.readUInt32LE(12) === (p.readUInt32LE(29) || n) &&
        q.readUInt32LE(16) === a.seq
    default: return false
  }
}
const accepted = [3, 5, 8, 13, 15, 17, 20, 24, 27, 29, 31, 33, 35, 37, 40]
for (const id of accepted) assert.ok(matches(id, id + 1), 'missing ack for frame ' + id)
// Both boots use P=5, so v#6 has the same plaintext. Reject it across salts.
assert.equal(trace.frames[10].plain_hex, trace.frames[31].plain_hex)
assert.notEqual(trace.frames[10].wire, trace.frames[31].wire)
for (const pair of [[10, 11], [10, 14], [10, 32], [15, 18], [17, 34], [20, 28], [35, 38]]) {
  assert.equal(matches(...pair), false)
}
console.log('PASS JS 15 reply pairs, 7 missing/mismatched pairs. U/D/P=3/3/5 then retry P=6 and 4/5/5 after reboot')
console.log('PASS JS L=105 once, local=459 n=464, UNKNOWN twice at waterline 104, ACCEPTED then INTERRUPTED, Q(0) after 800 ms')
console.log('LIMIT Reconstructed synthetic logical trace only. No business execution, hardware, storage, network or physical timing proof.')
